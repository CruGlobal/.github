// select-commit: which commit a pipeline v2 run builds.
//
// The rule: a build never starts on a commit whose CI is still running. A run
// walks back from the commit it was started on, along the default branch's
// first-parent history, to the newest commit whose required CI checks have
// finished. If they passed, that commit is built. If they failed, the build
// fails: the walk never steps back past a failed commit to an older one that
// passed. Commits that land on the branch after the run started are not
// looked at, so the commit picked here is the one the whole run builds.
//
// Each commit the walk reaches is one of four things:
//
//   passed   every required check passed in the commit's own push run of the
//            CI workflow (or, for a commit GitHub auto-merge pushed with the
//            built-in token, in the pull request's run; see `fallback`).
//            The walk stops and this commit is built.
//   failed   a required check ran and did not pass, or the run finished
//            without it. The walk stops and the build fails.
//   running  the commit's CI run has not finished and nothing has failed.
//            The walk goes on to the commit before it.
//   skipped  the commit has no verdict of its own and none is coming: its CI
//            run was cancelled before any job reached a runner (an app that
//            runs one push run at a time replaces the waiting run when a
//            newer commit lands), or it never had one. Its code is tested as
//            part of a newer commit. The walk goes on to the commit before
//            it.
//
// Which way a mistake can go: the only commit ever built is one that reads
// `passed`, and that is decided by the strict rules in judgeJobs and ownRun.
// Reading a commit as `running` or `skipped` by mistake can only make the
// walk pick an older commit that passed on its own. So every unclear case
// about a commit's own verdict fails the build, and every unclear case about
// whether a commit can be walked past does too, except the ones named above.
//
// What is judged is the jobs of ONE workflow run, the commit's own push run
// of the CI workflow, never every check-run on the commit. A check-run's name
// proves nothing about who made it: another GitHub App, a workflow run that
// may write checks, or a pull request whose head is the same commit can each
// put a check-run with a required name on the commit. Only jobs that carry
// runner labels count, because a check-run made through the API can be
// attached to the CI run's own check suite, and the jobs API then lists it
// as a job of that run, but with no labels. A required job that calls a
// reusable workflow is listed with no labels either, so it reads as missing
// and fails the build: a required check has to be a job with `runs-on`.
//
// Text that comes from the API (job names, branch names, logins) is never
// printed. The runner reads a log line that starts with `::` as a command,
// and a pull request names its own jobs. Messages carry only commit shas,
// run ids and pull request numbers that were checked to be hex or digits,
// GitHub's own status words (see `word`), and the names the caller gave.

const SHA = /^[0-9a-f]{40}$/
const TIMESTAMP = /^[0-9]{4}-[0-9]{2}-[0-9]{2}T/

// Every status a workflow run can have before `completed`. A status this
// list does not know is treated as finished, which can only make a verdict
// stricter.
const ACTIVE_RUN = ['requested', 'queued', 'waiting', 'pending', 'in_progress']

// The login GitHub auto-merge pushes as when a workflow enabled it with the
// built-in token. Such a push starts no workflow.
const AUTO_MERGE_LOGIN = 'github-actions[bot]'

export const DEFAULT_MAX_COMMITS = 20
export const MAX_MAX_COMMITS = 100

// The action fails with this message. Anything else thrown is a bug or a
// failed read, and fails the action too.
export class SelectRefusal extends Error {}

export const isSha = (value) => typeof value === 'string' && SHA.test(value)
export const short = (sha) => String(sha).slice(0, 12)

// A status or conclusion as it may be printed: GitHub's are lower-case words.
export function word (value) {
  if (value === null || value === undefined || value === '') return 'none'
  return /^[a-z_]+$/.test(String(value)) ? String(value) : '(unrecognized)'
}

// The names in a `required-checks` or `fallback-must-run` input: one per
// line, or separated by commas. Not by spaces, because a job's name can hold
// one.
export function parseNames (text) {
  const names = String(text ?? '').split(/[\n,]/).map((name) => name.trim()).filter(Boolean)
  return [...new Set(names)]
}

// --- The required checks of one run -----------------------------------------

const PASSING = ['success', 'skipped', 'neutral']

function jobKind (job, strict, anyFailed) {
  const conclusion = job.conclusion ?? ''
  if (conclusion === 'success') return 'pass'
  if (conclusion === 'skipped' || conclusion === 'neutral') {
    // A must-run name passes only on a real run's `success`.
    if (strict) return 'notrun'
    // `skipped` passes, as it does for a branch ruleset: a job skipped
    // through its own `if:` satisfies a required check. But GitHub also
    // skips a job when a job it `needs` failed or was cancelled, and that
    // skip must not pass: a required job that gathers a matrix is skipped
    // exactly when a leg of the matrix fails. The API does not say which
    // kind of skip it was, so a skip counts only in a run where no job
    // failed.
    return anyFailed ? 'skippedbyfailure' : 'pass'
  }
  // The conclusion decides, not the status. GitHub can leave a job at
  // status=in_progress with conclusion=success after a sibling job is re-run,
  // and that record never changes again, so asking for `completed` first
  // would leave a green commit unbuildable. The status only ever makes a
  // verdict stricter: a job that says `completed` with no conclusion has
  // nothing left to give it one.
  if (conclusion === '') return job.status === 'completed' ? 'unconcluded' : 'pending'
  return 'fail'
}

// Judge the required checks against the jobs of one run.
//
// `jobs` is every job of the run's latest attempt, as the jobs API lists
// them. `ciActive` says whether that run is still going. Only then can the
// answer be `running`: a job alone, which can be left pending forever, never
// vouches for it. `mustRun` names required checks that must have really run.
//
// Returns { verdict, checks }, verdict one of:
//   passed   every required check passed.
//   failed   a job with a required check's name did not pass, or finished
//            with no conclusion; or was skipped in a run where another job
//            failed; or a must-run check was skipped; or, with the run
//            finished, a required check is pending or missing while others
//            ran.
//   running  nothing failed, the run is still going, and at least one
//            required check is pending or has no job yet.
//   none     the run is finished and no required check has any job.
export function judgeJobs (jobs, required, { ciActive = false, mustRun = [] } = {}) {
  const labelled = (jobs ?? []).filter((job) => Array.isArray(job.labels) && job.labels.length > 0)
  const anyFailed = labelled.some((job) => (job.conclusion ?? '') !== '' && !PASSING.includes(job.conclusion))
  // What a name's jobs add up to: the worst of them.
  const WORST_FIRST = ['fail', 'unconcluded', 'notrun', 'skippedbyfailure', 'pending', 'pass']
  const checks = required.map((name) => {
    const strict = mustRun.includes(name)
    // Exact match, so `test` never matches `test_shard (0)`.
    const rows = labelled.filter((job) => job.name === name)
    if (rows.length === 0) return { name, kind: 'missing' }
    // EVERY job with the name has to pass. The list holds one row per job of
    // the latest attempt, so two rows with one name are two jobs (a matrix
    // whose legs share a fixed name), not an old try and a new one. Letting
    // the newest decide would hide a failed leg behind one that started
    // later.
    const kinds = rows.map((job) => jobKind(job, strict, anyFailed))
    const kind = WORST_FIRST.find((candidate) => kinds.includes(candidate))
    const chosen = rows[kinds.indexOf(kind)]
    return { name, kind, status: chosen.status, conclusion: chosen.conclusion }
  })

  const count = (...kinds) => checks.filter((check) => kinds.includes(check.kind)).length
  const waiting = count('pending', 'missing')
  let verdict
  // A failure anywhere wins, so a failed check is never hidden behind one
  // that is still running.
  if (count('fail', 'unconcluded', 'notrun', 'skippedbyfailure') > 0) verdict = 'failed'
  else if (waiting > 0 && ciActive) verdict = 'running'
  else if (count('missing') === required.length) verdict = 'none'
  else if (waiting > 0) verdict = 'failed'
  else verdict = 'passed'
  return { verdict, checks }
}

const CHECK_TEXT = {
  pass: (check) => `passed (${word(check.conclusion)})`,
  fail: (check) => `did not pass (${word(check.conclusion)})`,
  notrun: (check) => `did not run (${word(check.conclusion)}), and here it must have run`,
  skippedbyfailure: () => 'was skipped in a run where another job failed, so the skip does not count as a pass',
  unconcluded: () => 'finished with no conclusion',
  pending: (check) => `has not finished (${word(check.status)})`,
  missing: () => 'has no job'
}

// One line per required check. The names come from the caller's input.
export const describeChecks = (checks) => checks.map((check) => `'${check.name}' ${CHECK_TEXT[check.kind](check)}`)

// Has no job of the run reached a runner? A job that never got one has no
// runner and no steps, whatever its conclusion says.
export function neverStarted (jobs) {
  return (jobs ?? []).every((job) => !job.runner_id && !job.runner_name && !(Array.isArray(job.steps) && job.steps.length > 0))
}

// --- Which run is the commit's own ------------------------------------------

// The newest run (by created_at) for exactly this commit, event and branch,
// from this repository. The API call already filters; this filters again,
// because the answer has to be right even when the API ignores a parameter.
// A re-run is the same run with a new attempt, so two rows are two runs: a
// commit pushed to the branch twice, or a pull request reopened on one head.
//
// Returns { run }, { run: null } when there is none, or { problem } when the
// newest cannot be told: a matching run has an id or created_at that cannot
// be used, or two different runs are equally new.
export function ownRun (runs, { sha, event, branch, repository }) {
  const matching = (runs ?? []).filter((run) =>
    run.head_sha === sha && run.event === event && run.head_branch === branch &&
    run.head_repository?.full_name === repository)
  if (matching.length === 0) return { run: null }
  if (matching.some((run) => !Number.isSafeInteger(run.id) || run.id <= 0 || typeof run.created_at !== 'string' || !TIMESTAMP.test(run.created_at))) {
    return { problem: 'a run has an id or creation time that cannot be used' }
  }
  const newest = matching.reduce((max, run) => (run.created_at > max ? run.created_at : max), '')
  // The same run can be listed twice when the list shifts between pages.
  const ids = [...new Set(matching.filter((run) => run.created_at === newest).map((run) => run.id))]
  if (ids.length > 1) return { problem: 'two runs were created at the same time' }
  return { run: matching.find((run) => run.id === ids[0]) }
}

// Judge a commit by its own push run and that run's jobs.
export function judgeRun (run, jobs, { required }) {
  const active = ACTIVE_RUN.includes(run.status)
  // A run cancelled before any job reached a runner tested nothing. That is
  // what GitHub leaves behind when a newer commit replaces a run waiting its
  // turn, so it is not a failure. Only a first attempt counts: a failed run
  // that was re-run and cancelled at once still failed. A run that started
  // and was then cancelled is judged by its jobs below, and fails.
  if (!active && run.conclusion === 'cancelled' && run.run_attempt === 1 && neverStarted(jobs)) {
    return { kind: 'skipped', why: `its CI run ${run.id} was cancelled before it started` }
  }
  const { verdict, checks } = judgeJobs(jobs, required, { ciActive: active })
  const base = { runId: run.id, checks }
  if (verdict === 'passed') return { ...base, kind: 'passed', why: `every required check passed in CI run ${run.id}` }
  if (verdict === 'running') return { ...base, kind: 'running', why: `CI run ${run.id} is still running (${word(run.status)})` }
  if (verdict === 'none') {
    return { ...base, kind: 'failed', why: `CI run ${run.id} finished (${word(run.conclusion)}) without running any required check` }
  }
  return { ...base, kind: 'failed', why: `required CI did not pass in CI run ${run.id}` }
}

// --- Reads -------------------------------------------------------------------

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

// One read, tried again when GitHub fails to answer or answers 5xx. A 4xx is
// an answer and is never tried again. Every failure in the end fails the
// action: evidence has to be known read before its absence may mean anything.
export async function withRetry (read, { tries = 3, sleep = wait } = {}) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await read()
    } catch (error) {
      const status = Number(error?.status)
      const answered = status >= 400 && status < 500
      if (answered || attempt >= tries) throw error
      await sleep(attempt * 1000)
    }
  }
}

// The reads the rules below need, over octokit. `request` gives each call
// its options (a signal with a time limit; see src/v2/deadline.js).
export function githubReads ({ octokit, owner, repo, workflow, request = () => ({}), sleep }) {
  const get = (read) => withRetry(read, { sleep })
  return {
    branchHead: async (branch) => {
      const { data } = await get(() => octokit.rest.repos.getBranch({ owner, repo, branch, request: request() }))
      return data?.commit?.sha
    },
    // `ahead` or `identical` when `head` holds `base`.
    compare: async (base, head) => {
      const { data } = await get(() => octokit.rest.repos.compareCommitsWithBasehead({ owner, repo, basehead: `${base}...${head}`, per_page: 1, request: request() }))
      return data?.status
    },
    // Commits reachable from `sha`, newest first, as { sha, parents: [sha] }.
    commitsFrom: async (sha, count) => {
      const { data } = await get(() => octokit.rest.repos.listCommits({ owner, repo, sha, per_page: count, request: request() }))
      return (data ?? []).map((commit) => ({ sha: commit.sha, parents: (commit.parents ?? []).map((parent) => parent.sha) }))
    },
    ciRuns: (query) => get(() => octokit.paginate(octokit.rest.actions.listWorkflowRuns, { owner, repo, workflow_id: workflow, per_page: 100, ...query, request: request() })),
    // `filter: latest` gives the attempt that ran last, with the jobs a
    // partial re-run did not repeat copied into it.
    runJobs: (runId) => get(() => octokit.paginate(octokit.rest.actions.listJobsForWorkflowRun, { owner, repo, run_id: runId, filter: 'latest', per_page: 100, request: request() })),
    commitPulls: (sha) => get(() => octokit.paginate(octokit.rest.repos.listPullRequestsAssociatedWithCommit, { owner, repo, commit_sha: sha, per_page: 100, request: request() })),
    pull: async (number) => {
      const { data } = await get(() => octokit.rest.pulls.get({ owner, repo, pull_number: number, request: request() }))
      return data
    }
  }
}

// --- One commit --------------------------------------------------------------

// A commit with no push run of its own. GitHub auto-merge, enabled by a
// workflow holding the built-in token, pushes its squash commit with that
// token, and such a push starts no workflow: the commit lands with no CI even
// though the pull request's checks all passed on its head. So the commit is
// judged by those: the ONE merged pull request into the branch whose merge
// made exactly this commit, merged by that bot, and the jobs of the pull
// request head's own pull_request run of the CI workflow.
//
// Only that bot's merges qualify. A person's merge did start a push run, so
// in the seconds before that run exists, or after someone deletes it, the
// pull request's checks must not vouch for the commit.
//
// Anything short of a pass leaves the commit `skipped`: it has no verdict of
// its own, so the walk goes past it. A pull request head still being tested
// does too: only the commit's own push run can make it `running`.
//
// Known gap, the same one a branch ruleset has without "require branches to
// be up to date": the pull request's checks ran on its head, which may be
// older than the base it merged onto.
async function fallback (sha, { reads, repository, branch, required, mustRun }) {
  const skipped = (why) => ({ kind: 'skipped', why })
  const pulls = (await reads.commitPulls(sha)).filter((pull) =>
    pull.merge_commit_sha === sha && pull.base?.ref === branch &&
    typeof pull.merged_at === 'string' && TIMESTAMP.test(pull.merged_at) &&
    Number.isSafeInteger(pull.number) && pull.number > 0 && isSha(pull.head?.sha))
  const numbers = [...new Set(pulls.map((pull) => pull.number))]
  if (numbers.length !== 1) return skipped('it has no CI run of its own')
  const number = numbers[0]
  const head = pulls[0].head.sha

  const pull = await reads.pull(number)
  if (pull?.merged_by?.login !== AUTO_MERGE_LOGIN) return skipped('it has no CI run of its own')
  const headBranch = pull?.head?.ref
  if (typeof headBranch !== 'string' || headBranch === '') return skipped(`it has no CI run of its own, and pull request #${number} names no head branch`)

  const runs = await reads.ciRuns({ head_sha: head, event: 'pull_request' })
  const own = ownRun(runs, { sha: head, event: 'pull_request', branch: headBranch, repository })
  if (!own.run) return skipped(`it has no CI run of its own, and pull request #${number}'s CI run could not be told`)
  const jobs = await reads.runJobs(own.run.id)
  const { verdict, checks } = judgeJobs(jobs, required, { ciActive: false, mustRun })
  if (verdict !== 'passed') {
    return { ...skipped(`it has no CI run of its own, and pull request #${number}'s CI run ${own.run.id} does not vouch for it`), checks }
  }
  return { kind: 'passed', why: `it was auto-merged from pull request #${number}, whose required checks passed in CI run ${own.run.id}`, checks, runId: own.run.id }
}

// Judge one commit: { kind, why, checks?, runId? }.
export async function judgeCommit (sha, options) {
  const { reads, repository, branch, required } = options
  const runs = await reads.ciRuns({ head_sha: sha, event: 'push', branch })
  const own = ownRun(runs, { sha, event: 'push', branch, repository })
  if (own.problem) throw new SelectRefusal(`could not tell which CI run is ${short(sha)}'s own: ${own.problem}`)
  if (!own.run) return fallback(sha, options)
  const jobs = await reads.runJobs(own.run.id)
  return judgeRun(own.run, jobs, { required })
}

// --- The walk ----------------------------------------------------------------

// Refuse unless `sha` is on the branch's history. Returns nothing.
async function assertOnBranch (sha, { reads, branch }, what) {
  const head = await reads.branchHead(branch)
  if (!isSha(head)) throw new SelectRefusal('could not read the head of the branch the pipeline builds from')
  if (head === sha) return
  const status = await reads.compare(sha, head)
  if (status !== 'ahead' && status !== 'identical') {
    throw new SelectRefusal(`${what} ${short(sha)} is not on the history of the branch the pipeline builds from, so nothing is built from it`)
  }
}

// Pick the commit to build.
//
//   headSha   the commit the run was started on. The walk starts here.
//   pinned    optional: build exactly this commit instead of walking. It has
//             to be on the branch's history and to read `passed`. Anything
//             else refuses, a commit still being tested included: a person
//             asked for this one, so a quiet "nothing built" would mislead.
//
// Returns { ready, sha, walked, message }. `ready` false means no commit has
// finished CI yet and one is still running: nothing is built and nothing is
// wrong. Throws SelectRefusal when the build must fail.
export async function selectCommit ({ headSha, pinned = '', maxCommits = DEFAULT_MAX_COMMITS, ...options }) {
  const { reads, required, mustRun = [] } = options
  if (!Array.isArray(required) || required.length === 0) throw new SelectRefusal('no required checks were named, so no commit can be judged')
  const unknown = mustRun.filter((name) => !required.includes(name))
  // A typo must not quietly check nothing.
  if (unknown.length > 0) throw new SelectRefusal(`fallback-must-run names ${unknown.map((name) => `'${name}'`).join(', ')}, which is not a required check`)
  if (!isSha(headSha)) throw new SelectRefusal('the commit the run started on is not a 40-character commit sha')
  if (!Number.isInteger(maxCommits) || maxCommits < 1 || maxCommits > MAX_MAX_COMMITS) {
    throw new SelectRefusal(`max-commits must be a whole number from 1 to ${MAX_MAX_COMMITS}`)
  }

  if (pinned !== '') {
    if (!isSha(pinned)) throw new SelectRefusal('the commit asked for is not a 40-character commit sha')
    await assertOnBranch(pinned, options, 'the commit asked for,')
    const result = await judgeCommit(pinned, options)
    const walked = [{ sha: pinned, ...result }]
    if (result.kind !== 'passed') {
      const error = new SelectRefusal(`${short(pinned)} was asked for, but it cannot be built: ${result.why}`)
      error.walked = walked
      throw error
    }
    return { ready: true, sha: pinned, walked, message: `Building ${short(pinned)}, the commit asked for: ${result.why}.` }
  }

  await assertOnBranch(headSha, options, 'the commit the run started on,')

  // First parents only. A commit that reached the branch inside a merge
  // commit never had a push run of its own.
  const known = new Map()
  const walked = []
  let sha = headSha
  let anyRunning = false
  for (let i = 0; i < maxCommits && sha; i++) {
    if (!known.has(sha)) {
      for (const commit of await reads.commitsFrom(sha, Math.min(100, maxCommits - i + 1))) known.set(commit.sha, commit)
    }
    const commit = known.get(sha)
    if (!commit || !isSha(commit.sha)) throw new SelectRefusal(`could not read commit ${short(sha)} from the branch's history`)

    const result = await judgeCommit(sha, options)
    walked.push({ sha, ...result })
    if (result.kind === 'passed') {
      const skippedOver = walked.length - 1
      const message = skippedOver === 0
        ? `Building ${short(sha)}, the newest commit: ${result.why}.`
        : `Building ${short(sha)}: ${result.why}. The ${skippedOver} newer ${skippedOver === 1 ? 'commit has' : 'commits have'} no finished CI result yet; the list says why for each.`
      return { ready: true, sha, walked, message }
    }
    if (result.kind === 'failed') {
      const error = new SelectRefusal(`${short(sha)} is the newest commit whose CI has finished, and ${result.why}. Nothing is built until a commit passes: fix it, or re-run its CI if the failure was a flake`)
      error.walked = walked
      throw error
    }
    if (result.kind === 'running') anyRunning = true
    const parent = commit.parents[0]
    sha = isSha(parent) ? parent : ''
  }

  if (anyRunning) {
    return { ready: false, sha: '', walked, message: `CI has not finished on any of the newest ${walked.length} ${walked.length === 1 ? 'commit' : 'commits'}, so nothing was built. Run the pipeline again when it finishes, or the next scheduled run will pick it up.` }
  }
  // Nothing passed, nothing failed and nothing is running: CI is not running
  // on this branch at all, or under another name. A green run here would hide
  // that for good.
  const error = new SelectRefusal(`none of the newest ${walked.length} ${walked.length === 1 ? 'commit has' : 'commits have'} a CI run that finished or is still running. Check that the workflow input names the workflow that runs on a push to this branch`)
  error.walked = walked
  throw error
}
