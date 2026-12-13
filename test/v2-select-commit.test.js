import { describe, it, expect, vi } from 'vitest'
import {
  SelectRefusal,
  describeChecks,
  githubReads,
  judgeCommit,
  judgeJobs,
  judgeRun,
  neverStarted,
  ownRun,
  parseNames,
  selectCommit,
  withRetry,
  word
} from '../src/v2/select-commit.js'

// The rules that pick the commit a pipeline v2 run builds. GitHub is a set
// of fake reads over a made-up history, so every case names the commits,
// runs and jobs it is about.

const REPO = 'example-org/example-app'
const REQUIRED = ['lint', 'test']
const sha = (n) => String(n).repeat(40).slice(0, 40)
const T = (minute) => `2026-01-02T03:${String(minute).padStart(2, '0')}:00Z`

const job = (name, conclusion, extra = {}) => ({
  name,
  status: conclusion ? 'completed' : 'in_progress',
  conclusion: conclusion ?? null,
  started_at: T(1),
  labels: ['ubuntu-latest'],
  runner_id: 7,
  runner_name: 'runner 7',
  steps: [{ name: 'Set up job' }],
  ...extra
})
const neverRan = (name) => job(name, 'cancelled', { runner_id: 0, runner_name: '', steps: [] })
const green = () => [job('lint', 'success'), job('test', 'success')]

const pushRun = (id, headSha, extra = {}) => ({
  id,
  head_sha: headSha,
  event: 'push',
  head_branch: 'main',
  status: 'completed',
  conclusion: 'success',
  created_at: T(0),
  run_attempt: 1,
  head_repository: { full_name: REPO },
  ...extra
})

describe('parseNames', () => {
  it('reads one name per line or comma, and keeps a space inside a name', () => {
    expect(parseNames('lint\n  test \n\nValidate PR Title')).toEqual(['lint', 'test', 'Validate PR Title'])
    expect(parseNames('lint, test,lint')).toEqual(['lint', 'test'])
    expect(parseNames('')).toEqual([])
    expect(parseNames(undefined)).toEqual([])
  })
})

describe('word', () => {
  it('prints only lower-case status words', () => {
    expect(word('in_progress')).toBe('in_progress')
    expect(word(null)).toBe('none')
    expect(word('::error::x')).toBe('(unrecognized)')
    expect(word('Success')).toBe('(unrecognized)')
  })
})

describe('judgeJobs', () => {
  const verdict = (jobs, options) => judgeJobs(jobs, REQUIRED, options).verdict

  it('passes when every required check passed', () => {
    expect(verdict(green())).toBe('passed')
  })

  it('counts skipped and neutral as passing', () => {
    expect(verdict([job('lint', 'skipped'), job('test', 'neutral')])).toBe('passed')
  })

  it('fails on a skip of a must-run check, and on a must-run tie between a success and a skip', () => {
    expect(verdict([job('lint', 'success'), job('test', 'skipped')], { mustRun: ['test'] })).toBe('failed')
    expect(verdict([job('lint', 'success'), job('test', 'success'), job('test', 'skipped')], { mustRun: ['test'] })).toBe('failed')
    expect(verdict(green(), { mustRun: ['test'] })).toBe('passed')
  })

  it.each(['failure', 'cancelled', 'timed_out', 'action_required', 'stale', 'startup_failure', 'something_new'])('fails on conclusion %s', (conclusion) => {
    expect(verdict([job('lint', 'success'), job('test', conclusion)])).toBe('failed')
    expect(verdict([job('lint', 'success'), job('test', conclusion)], { ciActive: true })).toBe('failed')
  })

  it('goes by the conclusion, not the status', () => {
    // A job left at in_progress with a passing conclusion after a sibling's re-run.
    expect(verdict([job('lint', 'success', { status: 'in_progress' }), job('test', 'success')])).toBe('passed')
  })

  it('fails a job that finished with no conclusion', () => {
    expect(verdict([job('lint', 'success'), job('test', null, { status: 'completed' })], { ciActive: true })).toBe('failed')
  })

  it('is running only while the run is going', () => {
    const pending = [job('lint', 'success'), job('test', null)]
    expect(verdict(pending, { ciActive: true })).toBe('running')
    expect(verdict(pending, { ciActive: false })).toBe('failed')
    // A check with no job yet is the same.
    expect(verdict([job('lint', 'success')], { ciActive: true })).toBe('running')
    expect(verdict([job('lint', 'success')], { ciActive: false })).toBe('failed')
    expect(verdict([], { ciActive: true })).toBe('running')
  })

  it('never hides a failure behind a check still running', () => {
    expect(verdict([job('lint', 'failure'), job('test', null)], { ciActive: true })).toBe('failed')
  })

  it('answers none when the run finished with no required job at all', () => {
    expect(verdict([job('other', 'success')])).toBe('none')
    expect(verdict([])).toBe('none')
    expect(verdict(null)).toBe('none')
  })

  it('ignores a job with no runner labels', () => {
    // A check-run made through the API and attached to the run's suite.
    const forged = job('test', 'success', { labels: [], started_at: T(9) })
    expect(verdict([job('lint', 'success'), job('test', 'failure'), forged])).toBe('failed')
    expect(verdict([job('lint', 'success'), forged])).toBe('failed')
    expect(verdict([job('lint', 'success'), { ...forged, labels: undefined }], { ciActive: true })).toBe('running')
  })

  it('matches names exactly', () => {
    expect(verdict([job('lint', 'success'), job('test (1)', 'success'), job('test_shard', 'success')])).toBe('failed')
  })

  it('needs every job with the name to pass, whichever started last', () => {
    // A matrix whose legs share one fixed name: one row per leg.
    const failedLeg = job('test', 'failure', { started_at: T(1) })
    const passedLeg = job('test', 'success', { started_at: T(5) })
    expect(verdict([job('lint', 'success'), failedLeg, passedLeg])).toBe('failed')
    expect(verdict([job('lint', 'success'), passedLeg, failedLeg])).toBe('failed')
    expect(verdict([job('lint', 'success'), passedLeg, job('test', 'success')])).toBe('passed')
    // One leg still going: running while the run is, never passed.
    expect(verdict([job('lint', 'success'), passedLeg, job('test', null)], { ciActive: true })).toBe('running')
    expect(verdict([job('lint', 'success'), passedLeg, job('test', null)])).toBe('failed')
    expect(verdict([job('lint', 'success'), failedLeg, job('test', null)], { ciActive: true })).toBe('failed')
  })

  it('does not need a start time', () => {
    for (const startedAt of [null, '', 'soon']) {
      expect(verdict([job('lint', 'success'), job('test', 'success', { started_at: startedAt })])).toBe('passed')
      expect(verdict([job('lint', 'success'), job('test', 'failure', { started_at: startedAt })])).toBe('failed')
    }
  })

  it('does not pass a skip in a run where another job failed', () => {
    // GitHub skips a job whose `needs` failed. A required job that gathers
    // a matrix is skipped exactly when a leg fails.
    for (const conclusion of ['failure', 'cancelled', 'timed_out']) {
      const result = judgeJobs([job('lint', 'success'), job('test_shard (1)', conclusion), job('test', 'skipped')], REQUIRED)
      expect(result.verdict).toBe('failed')
      expect(result.checks.find((check) => check.name === 'test').kind).toBe('skippedbyfailure')
      expect(verdict([job('lint', 'success'), job('test_shard (1)', conclusion), job('test', 'neutral')], { ciActive: true })).toBe('failed')
    }
    // The failed job can be a required one too.
    expect(judgeJobs([job('lint', 'failure'), job('test', 'skipped')], REQUIRED).checks.map((check) => check.kind)).toEqual(['fail', 'skippedbyfailure'])
    // A job with no labels cannot make a skip fail, and a job still going is not a failure.
    expect(verdict([job('lint', 'success'), job('forged', 'failure', { labels: [] }), job('test', 'skipped')])).toBe('passed')
    expect(verdict([job('lint', 'success'), job('other', null), job('test', 'skipped')], { ciActive: true })).toBe('passed')
  })

  it('describes each check without printing anything the API named', () => {
    const { checks } = judgeJobs([job('lint', '::error::pwned'), job('test', null, { status: '##[error]x' })], REQUIRED, { ciActive: true })
    expect(describeChecks(checks)).toEqual([
      "'lint' did not pass ((unrecognized))",
      "'test' has not finished ((unrecognized))"
    ])
  })
})

describe('neverStarted', () => {
  it('is true only when no job reached a runner', () => {
    expect(neverStarted([])).toBe(true)
    expect(neverStarted(null)).toBe(true)
    expect(neverStarted([neverRan('lint'), neverRan('test')])).toBe(true)
    expect(neverStarted([neverRan('lint'), job('test', 'cancelled')])).toBe(false)
    expect(neverStarted([neverRan('lint'), { ...neverRan('test'), steps: [{ name: 'x' }] }])).toBe(false)
    expect(neverStarted([{ ...neverRan('test'), runner_name: 'r' }])).toBe(false)
  })
})

describe('ownRun', () => {
  const want = { sha: sha(1), event: 'push', branch: 'main', repository: REPO }

  it('picks the newest run for the commit, event, branch and repository', () => {
    const runs = [
      pushRun(10, sha(1), { created_at: T(1) }),
      pushRun(11, sha(1), { created_at: T(2) }),
      pushRun(12, sha(2), { created_at: T(9) }),
      pushRun(13, sha(1), { created_at: T(9), event: 'pull_request' }),
      pushRun(14, sha(1), { created_at: T(9), head_branch: 'other' }),
      pushRun(15, sha(1), { created_at: T(9), head_repository: { full_name: 'someone/fork' } }),
      pushRun(16, sha(1), { created_at: T(9), head_repository: null })
    ]
    expect(ownRun(runs, want).run.id).toBe(11)
  })

  it('answers no run when none matches', () => {
    expect(ownRun([], want)).toEqual({ run: null })
    expect(ownRun(undefined, want)).toEqual({ run: null })
    expect(ownRun([pushRun(12, sha(2))], want)).toEqual({ run: null })
  })

  it('treats the same run listed twice as one run', () => {
    expect(ownRun([pushRun(10, sha(1)), pushRun(10, sha(1))], want).run.id).toBe(10)
  })

  it('cannot tell when two runs are equally new or one is unusable', () => {
    expect(ownRun([pushRun(10, sha(1)), pushRun(11, sha(1))], want).problem).toMatch(/same time/)
    expect(ownRun([pushRun(10, sha(1)), pushRun('11; rm', sha(1), { created_at: T(5) })], want).problem).toMatch(/cannot be used/)
    expect(ownRun([pushRun(10, sha(1), { created_at: null })], want).problem).toMatch(/cannot be used/)
  })
})

describe('judgeRun', () => {
  const kind = (run, jobs) => judgeRun(run, jobs, { required: REQUIRED }).kind

  it('passes a run whose required checks passed, finished or not', () => {
    expect(kind(pushRun(10, sha(1)), green())).toBe('passed')
    expect(kind(pushRun(10, sha(1), { status: 'in_progress', conclusion: null }), [...green(), job('deploy-docs', null)])).toBe('passed')
  })

  it.each(['requested', 'queued', 'waiting', 'pending', 'in_progress'])('is running while the run is %s', (status) => {
    expect(kind(pushRun(10, sha(1), { status, conclusion: null }), [job('lint', 'success')])).toBe('running')
    expect(kind(pushRun(10, sha(1), { status, conclusion: null }), [])).toBe('running')
  })

  it('fails a pending check once the run is not going, whatever its status says', () => {
    expect(kind(pushRun(10, sha(1), { conclusion: 'failure' }), [job('lint', 'success'), job('test', null)])).toBe('failed')
    expect(kind(pushRun(10, sha(1), { status: 'something_new', conclusion: null }), [job('lint', 'success'), job('test', null)])).toBe('failed')
  })

  it('skips a run cancelled before any job reached a runner', () => {
    const replaced = pushRun(10, sha(1), { conclusion: 'cancelled' })
    expect(kind(replaced, [])).toBe('skipped')
    expect(kind(replaced, [neverRan('lint'), neverRan('test')])).toBe('skipped')
  })

  it('fails a run that started and was then cancelled', () => {
    const cancelled = pushRun(10, sha(1), { conclusion: 'cancelled' })
    expect(kind(cancelled, [job('lint', 'success'), job('test', 'cancelled')])).toBe('failed')
    expect(kind(cancelled, [job('lint', 'success'), neverRan('test')])).toBe('failed')
    expect(kind(cancelled, [job('setup', 'success'), neverRan('lint'), neverRan('test')])).toBe('failed')
  })

  it('fails a re-run cancelled before it started: the first attempt still failed', () => {
    expect(kind(pushRun(10, sha(1), { conclusion: 'cancelled', run_attempt: 2 }), [neverRan('lint'), neverRan('test')])).toBe('failed')
    expect(kind(pushRun(10, sha(1), { conclusion: 'cancelled', run_attempt: undefined }), [])).toBe('failed')
  })

  it('fails a finished run that ran no required check', () => {
    const result = judgeRun(pushRun(10, sha(1), { conclusion: 'startup_failure' }), [], { required: REQUIRED })
    expect(result.kind).toBe('failed')
    expect(result.why).toBe('CI run 10 finished (startup_failure) without running any required check')
  })
})

// A made-up repository. `history` lists commits newest first; each one's
// first parent is the next. `runs` and `jobs` are keyed by commit and run.
function fakeGithub ({ history, runs = {}, jobs = {}, pulls = {}, pull = {}, head = history[0], compare = 'ahead', parents = {} }) {
  const calls = []
  const reads = {
    branchHead: async (branch) => { calls.push(['branchHead', branch]); return head },
    compare: async (base, to) => { calls.push(['compare', base, to]); return typeof compare === 'function' ? compare(base, to) : compare },
    commitsFrom: async (from, count) => {
      calls.push(['commitsFrom', from, count])
      const at = history.indexOf(from)
      if (at < 0) return []
      return history.slice(at, at + count).map((commit, i) => ({ sha: commit, parents: parents[commit] ?? (history[at + i + 1] ? [history[at + i + 1]] : []) }))
    },
    ciRuns: async (query) => { calls.push(['ciRuns', query]); return runs[query.head_sha] ?? [] },
    runJobs: async (id) => { calls.push(['runJobs', id]); return jobs[id] ?? [] },
    commitPulls: async (commit) => { calls.push(['commitPulls', commit]); return pulls[commit] ?? [] },
    pull: async (number) => { calls.push(['pull', number]); return pull[number] }
  }
  return { reads, calls }
}

const select = (github, extra = {}) => selectCommit({
  reads: github.reads,
  repository: REPO,
  branch: 'main',
  required: REQUIRED,
  headSha: sha(1),
  ...extra
})

const active = (id, commit) => pushRun(id, commit, { status: 'in_progress', conclusion: null })
const replaced = (id, commit) => pushRun(id, commit, { conclusion: 'cancelled' })

describe('selectCommit', () => {
  it('builds the head when its CI passed, and reads nothing older', async () => {
    const github = fakeGithub({ history: [sha(1), sha(2)], runs: { [sha(1)]: [pushRun(10, sha(1))] }, jobs: { 10: green() } })
    const result = await select(github)
    expect(result).toMatchObject({ ready: true, sha: sha(1) })
    expect(result.message).toBe(`Building ${sha(1).slice(0, 12)}, the newest commit: every required check passed in CI run 10.`)
    expect(github.calls.filter(([name]) => name === 'ciRuns')).toEqual([['ciRuns', { head_sha: sha(1), event: 'push', branch: 'main' }]])
    // The head is the branch's head, so there is nothing to compare.
    expect(github.calls.some(([name]) => name === 'compare')).toBe(false)
  })

  it('walks past commits still being tested to the newest one that passed', async () => {
    const github = fakeGithub({
      history: [sha(1), sha(2), sha(3), sha(4)],
      runs: { [sha(1)]: [active(10, sha(1))], [sha(2)]: [active(20, sha(2))], [sha(3)]: [pushRun(30, sha(3))], [sha(4)]: [pushRun(40, sha(4), { conclusion: 'failure' })] },
      jobs: { 10: [], 20: [job('lint', 'success'), job('test', null)], 30: green(), 40: [job('lint', 'failure')] }
    })
    const result = await select(github)
    expect(result).toMatchObject({ ready: true, sha: sha(3) })
    expect(result.walked.map((commit) => commit.kind)).toEqual(['running', 'running', 'passed'])
    expect(result.message).toContain('The 2 newer commits have no finished CI result yet; the list says why for each.')
    // It stopped at the commit it picked.
    expect(github.calls.some(([name, query]) => name === 'ciRuns' && query.head_sha === sha(4))).toBe(false)
  })

  it('walks past a run that was replaced while it waited', async () => {
    const github = fakeGithub({
      history: [sha(1), sha(2), sha(3)],
      runs: { [sha(1)]: [active(10, sha(1))], [sha(2)]: [replaced(20, sha(2))], [sha(3)]: [pushRun(30, sha(3))] },
      jobs: { 10: [], 20: [neverRan('lint'), neverRan('test')], 30: green() }
    })
    const result = await select(github)
    expect(result).toMatchObject({ ready: true, sha: sha(3) })
    expect(result.walked.map((commit) => commit.kind)).toEqual(['running', 'skipped', 'passed'])
  })

  it('fails when the newest finished commit failed, and never steps back past it', async () => {
    const github = fakeGithub({
      history: [sha(1), sha(2), sha(3)],
      runs: { [sha(1)]: [active(10, sha(1))], [sha(2)]: [pushRun(20, sha(2), { conclusion: 'failure' })], [sha(3)]: [pushRun(30, sha(3))] },
      jobs: { 10: [], 20: [job('lint', 'success'), job('test', 'failure')], 30: green() }
    })
    const error = await select(github).catch((e) => e)
    expect(error).toBeInstanceOf(SelectRefusal)
    expect(error.message).toContain(`${sha(2).slice(0, 12)} is the newest commit whose CI has finished, and required CI did not pass in CI run 20`)
    expect(error.walked.map((commit) => commit.kind)).toEqual(['running', 'failed'])
    expect(github.calls.some(([name, query]) => name === 'ciRuns' && query.head_sha === sha(3))).toBe(false)
  })

  it('fails on a run that started and was then cancelled', async () => {
    const github = fakeGithub({
      history: [sha(1), sha(2)],
      runs: { [sha(1)]: [pushRun(10, sha(1), { conclusion: 'cancelled' })], [sha(2)]: [pushRun(20, sha(2))] },
      jobs: { 10: [job('lint', 'success'), job('test', 'cancelled')], 20: green() }
    })
    await expect(select(github)).rejects.toThrow(/required CI did not pass in CI run 10/)
  })

  it('builds a newer commit that passed over an older one that failed', async () => {
    const github = fakeGithub({
      history: [sha(1), sha(2)],
      runs: { [sha(1)]: [pushRun(10, sha(1))], [sha(2)]: [pushRun(20, sha(2), { conclusion: 'failure' })] },
      jobs: { 10: green(), 20: [job('lint', 'failure')] }
    })
    expect(await select(github)).toMatchObject({ ready: true, sha: sha(1) })
  })

  it('is not ready, and does not fail, when everything it reached is still running', async () => {
    const github = fakeGithub({ history: [sha(1), sha(2)], runs: { [sha(1)]: [active(10, sha(1))], [sha(2)]: [active(20, sha(2))] } })
    const result = await select(github)
    expect(result).toMatchObject({ ready: false, sha: '' })
    expect(result.message).toMatch(/^CI has not finished on any of the newest 2 commits, so nothing was built\./)
  })

  it('stops at max-commits', async () => {
    const history = [sha(1), sha(2), sha(3), sha(4)]
    const github = fakeGithub({
      history,
      runs: { [sha(1)]: [active(10, sha(1))], [sha(2)]: [active(20, sha(2))], [sha(3)]: [pushRun(30, sha(3))] },
      jobs: { 30: green() }
    })
    const result = await select(github, { maxCommits: 2 })
    expect(result.ready).toBe(false)
    expect(result.walked.map((commit) => commit.sha)).toEqual([sha(1), sha(2)])
  })

  it('fails when no commit it reached has a CI run at all', async () => {
    const github = fakeGithub({ history: [sha(1), sha(2)] })
    const error = await select(github).catch((e) => e)
    expect(error).toBeInstanceOf(SelectRefusal)
    expect(error.message).toMatch(/none of the newest 2 commits have a CI run that finished or is still running/)
    expect(error.walked.map((commit) => commit.kind)).toEqual(['skipped', 'skipped'])
  })

  it('follows first parents only, and reads more history when it runs out', async () => {
    // sha(2) is a merge commit: its second parent, sha(9), came in on a
    // pull request branch and has a passing push run of some other kind.
    const github = fakeGithub({
      history: [sha(1), sha(2), sha(3)],
      parents: { [sha(2)]: [sha(3), sha(9)] },
      runs: { [sha(1)]: [active(10, sha(1))], [sha(2)]: [active(20, sha(2))], [sha(9)]: [pushRun(90, sha(9))], [sha(3)]: [pushRun(30, sha(3))] },
      jobs: { 90: green(), 30: green() }
    })
    const result = await select(github, { maxCommits: 3 })
    expect(result.sha).toBe(sha(3))
    expect(result.walked.map((commit) => commit.sha)).toEqual([sha(1), sha(2), sha(3)])
  })

  it('reads more history when what it read runs out, past commits from a merged side branch', async () => {
    // listCommits lists every commit the start reaches, side branches too,
    // so a page can end before the next first parent.
    const first = [sha(1), sha(2), sha(3), sha(4)]
    const github = fakeGithub({
      history: first,
      parents: { [sha(1)]: [sha(2), sha(8)] },
      runs: { [sha(1)]: [active(10, sha(1))], [sha(2)]: [active(20, sha(2))], [sha(3)]: [active(30, sha(3))], [sha(4)]: [pushRun(40, sha(4))], [sha(8)]: [pushRun(80, sha(8))] },
      jobs: { 40: green(), 80: green() }
    })
    const pages = { [sha(1)]: [sha(1), sha(8), sha(2)], [sha(3)]: [sha(3), sha(4)] }
    github.reads.commitsFrom = async (from) => {
      github.calls.push(['commitsFrom', from])
      return pages[from].map((commit) => ({ sha: commit, parents: commit === sha(1) ? [sha(2), sha(8)] : first[first.indexOf(commit) + 1] ? [first[first.indexOf(commit) + 1]] : [] }))
    }
    const result = await select(github)
    expect(result.sha).toBe(sha(4))
    expect(result.walked.map((commit) => commit.sha)).toEqual(first)
    expect(github.calls.filter(([name]) => name === 'commitsFrom')).toEqual([['commitsFrom', sha(1)], ['commitsFrom', sha(3)]])
  })

  it('refuses when the history it reads does not hold the commit it asked for', async () => {
    const github = fakeGithub({ history: [sha(1)] })
    github.reads.commitsFrom = async () => []
    await expect(select(github)).rejects.toThrow(/could not read commit 111111111111 from the branch's history/)
  })

  it('refuses a starting commit that is not on the branch', async () => {
    for (const compare of ['behind', 'diverged', () => undefined]) {
      const github = fakeGithub({ history: [sha(1)], head: sha(5), compare, runs: { [sha(1)]: [pushRun(10, sha(1))] }, jobs: { 10: green() } })
      await expect(select(github)).rejects.toThrow(/the commit the run started on, 111111111111 is not on the history of the branch/)
      expect(github.calls).toContainEqual(['compare', sha(1), sha(5)])
      expect(github.calls.some(([name]) => name === 'ciRuns')).toBe(false)
    }
  })

  it('starts from an older commit of the branch when the branch has moved on', async () => {
    const github = fakeGithub({ history: [sha(1), sha(2)], head: sha(5), compare: 'ahead', runs: { [sha(1)]: [pushRun(10, sha(1))] }, jobs: { 10: green() } })
    expect(await select(github)).toMatchObject({ ready: true, sha: sha(1) })
  })

  it('refuses when it cannot tell which run is the commit\'s own', async () => {
    const github = fakeGithub({ history: [sha(1)], runs: { [sha(1)]: [pushRun(10, sha(1)), pushRun(11, sha(1))] } })
    await expect(select(github)).rejects.toThrow(/could not tell which CI run is 111111111111's own: two runs were created at the same time/)
  })

  it('refuses bad arguments before reading anything', async () => {
    const github = fakeGithub({ history: [sha(1)] })
    await expect(select(github, { required: [] })).rejects.toThrow(/no required checks were named/)
    await expect(select(github, { mustRun: ['tset'] })).rejects.toThrow(/fallback-must-run names 'tset', which is not a required check/)
    await expect(select(github, { headSha: 'main' })).rejects.toThrow(/not a 40-character commit sha/)
    await expect(select(github, { pinned: 'HEAD~1' })).rejects.toThrow(/the commit asked for is not a 40-character commit sha/)
    for (const maxCommits of [0, 101, 2.5, NaN]) await expect(select(github, { maxCommits })).rejects.toThrow(/max-commits must be a whole number from 1 to 100/)
    expect(github.calls).toEqual([])
  })

  it('lets a failed read fail the whole pick', async () => {
    const github = fakeGithub({ history: [sha(1)], runs: { [sha(1)]: [pushRun(10, sha(1))] } })
    github.reads.runJobs = async () => { throw new Error('HttpError: 502') }
    const error = await select(github).catch((e) => e)
    expect(error).not.toBeInstanceOf(SelectRefusal)
    expect(error.message).toBe('HttpError: 502')
  })

  describe('a commit asked for by sha', () => {
    const history = [sha(1), sha(2), sha(3)]

    it('builds it when it is on the branch and passed, even with newer commits that passed', async () => {
      const github = fakeGithub({ history, runs: { [sha(1)]: [pushRun(10, sha(1))], [sha(3)]: [pushRun(30, sha(3))] }, jobs: { 10: green(), 30: green() } })
      const result = await select(github, { pinned: sha(3) })
      expect(result).toMatchObject({ ready: true, sha: sha(3) })
      expect(github.calls).toContainEqual(['compare', sha(3), sha(1)])
      expect(github.calls.some(([name, query]) => name === 'ciRuns' && query.head_sha === sha(1))).toBe(false)
    })

    it('refuses one that is not on the branch', async () => {
      const github = fakeGithub({ history, compare: 'diverged', runs: { [sha(7)]: [pushRun(70, sha(7))] }, jobs: { 70: green() } })
      await expect(select(github, { pinned: sha(7) })).rejects.toThrow(/the commit asked for, 777777777777 is not on the history/)
    })

    it.each([
      ['failed', { conclusion: 'failure' }, [job('lint', 'failure')], /required CI did not pass in CI run 30/],
      ['is still running', { status: 'in_progress', conclusion: null }, [], /CI run 30 is still running \(in_progress\)/],
      ['was replaced', { conclusion: 'cancelled' }, [], /its CI run 30 was cancelled before it started/]
    ])('refuses one whose CI %s', async (_name, run, jobs, message) => {
      const github = fakeGithub({ history, runs: { [sha(3)]: [pushRun(30, sha(3), run)] }, jobs: { 30: jobs } })
      const error = await select(github, { pinned: sha(3) }).catch((e) => e)
      expect(error).toBeInstanceOf(SelectRefusal)
      expect(error.message).toMatch(/^333333333333 was asked for, but it cannot be built: /)
      expect(error.message).toMatch(message)
    })

    it('refuses one with no CI run', async () => {
      const github = fakeGithub({ history })
      await expect(select(github, { pinned: sha(3) })).rejects.toThrow(/it has no CI run of its own/)
    })
  })
})

describe('a commit with no push run (the auto-merge fallback)', () => {
  const HEAD = sha('a')
  const merged = (extra = {}) => ({ number: 42, merged_at: T(3), merge_commit_sha: sha(1), base: { ref: 'main' }, head: { sha: HEAD }, ...extra })
  const prRun = (id, extra = {}) => pushRun(id, HEAD, { event: 'pull_request', head_branch: 'dependabot/npm/x', ...extra })
  const bot = { merged_by: { login: 'github-actions[bot]' }, head: { ref: 'dependabot/npm/x' } }
  const setup = (overrides = {}) => fakeGithub({
    history: [sha(1), sha(2)],
    pulls: { [sha(1)]: [merged()] },
    pull: { 42: bot },
    runs: { [HEAD]: [prRun(50)], [sha(2)]: [pushRun(20, sha(2))] },
    jobs: { 50: green(), 20: green() },
    ...overrides
  })
  const judge = (github, extra = {}) => judgeCommit(sha(1), { reads: github.reads, repository: REPO, branch: 'main', required: REQUIRED, mustRun: [], ...extra })

  it('passes on the pull request head\'s own run when github-actions[bot] merged it', async () => {
    const github = setup()
    const result = await judge(github)
    expect(result.kind).toBe('passed')
    expect(result.why).toBe('it was auto-merged from pull request #42, whose required checks passed in CI run 50')
    expect(github.calls).toContainEqual(['ciRuns', { head_sha: HEAD, event: 'pull_request' }])
    expect(await select(github)).toMatchObject({ ready: true, sha: sha(1) })
  })

  it.each([
    ['a person merged it', { pull: { 42: { ...bot, merged_by: { login: 'someone' } } } }],
    ['nobody is named as merging it', { pull: { 42: { ...bot, merged_by: null } } }],
    ['no pull request made the commit', { pulls: {} }],
    ['the pull request merged into another branch', { pulls: { [sha(1)]: [merged({ base: { ref: 'release' } })] } }],
    ['the pull request is not merged', { pulls: { [sha(1)]: [merged({ merged_at: null })] } }],
    ['the merge made another commit', { pulls: { [sha(1)]: [merged({ merge_commit_sha: sha(8) })] } }],
    ['two pull requests claim the commit', { pulls: { [sha(1)]: [merged(), merged({ number: 43 })] } }],
    ['the pull request number is not a number', { pulls: { [sha(1)]: [merged({ number: '42/../7' })] } }],
    ['the head sha is not a sha', { pulls: { [sha(1)]: [merged({ head: { sha: 'x' } })] } }],
    ['the pull request names no head branch', { pull: { 42: { ...bot, head: {} } } }],
    ['the head has no pull_request run', { runs: { [sha(2)]: [pushRun(20, sha(2))] } }],
    ['the head\'s run is from a fork', { runs: { [HEAD]: [prRun(50, { head_repository: { full_name: 'someone/fork' } })], [sha(2)]: [pushRun(20, sha(2))] } }],
    ['the head\'s run is on another branch', { runs: { [HEAD]: [prRun(50, { head_branch: 'main' })], [sha(2)]: [pushRun(20, sha(2))] } }],
    ['two head runs are equally new', { runs: { [HEAD]: [prRun(50), prRun(51)], [sha(2)]: [pushRun(20, sha(2))] } }],
    ['a required check failed on the head', { jobs: { 50: [job('lint', 'success'), job('test', 'failure')], 20: green() } }],
    ['a required check is still running on the head', { jobs: { 50: [job('lint', 'success'), job('test', null)], 20: green() } }],
    ['the head ran no required check', { jobs: { 50: [], 20: green() } }]
  ])('walks past the commit when %s', async (_name, overrides) => {
    const github = setup(overrides)
    expect((await judge(github)).kind).toBe('skipped')
    // The commit before it passed on its own, so that one is built.
    expect(await select(github)).toMatchObject({ ready: true, sha: sha(2) })
  })

  it('counts the same pull request listed twice as one', async () => {
    expect((await judge(setup({ pulls: { [sha(1)]: [merged(), merged()] } }))).kind).toBe('passed')
  })

  it('needs must-run checks to have really run on the head', async () => {
    const skippedTests = { jobs: { 50: [job('lint', 'success'), job('test', 'skipped')], 20: green() } }
    expect((await judge(setup(skippedTests))).kind).toBe('passed')
    expect((await judge(setup(skippedTests), { mustRun: ['test'] })).kind).toBe('skipped')
  })

  it('is never used for a commit that has a push run of its own', async () => {
    const github = setup({ runs: { [sha(1)]: [pushRun(10, sha(1), { conclusion: 'failure' })], [HEAD]: [prRun(50)] }, jobs: { 10: [job('lint', 'failure')], 50: green() } })
    expect((await judge(github)).kind).toBe('failed')
    expect(github.calls.some(([name]) => name === 'commitPulls')).toBe(false)
  })
})

describe('withRetry', () => {
  const sleep = vi.fn(async () => {})

  it('tries again after no answer or a 5xx, then gives the answer', async () => {
    const read = vi.fn()
      .mockRejectedValueOnce(Object.assign(new Error('bad gateway'), { status: 502 }))
      .mockRejectedValueOnce(new Error('socket hang up'))
      .mockResolvedValueOnce('ok')
    expect(await withRetry(read, { sleep })).toBe('ok')
    expect(read).toHaveBeenCalledTimes(3)
  })

  it('gives up after three tries', async () => {
    const read = vi.fn().mockRejectedValue(Object.assign(new Error('unavailable'), { status: 503 }))
    await expect(withRetry(read, { sleep })).rejects.toThrow('unavailable')
    expect(read).toHaveBeenCalledTimes(3)
  })

  it.each([401, 403, 404, 422])('does not try a %s again', async (status) => {
    const read = vi.fn().mockRejectedValue(Object.assign(new Error('no'), { status }))
    await expect(withRetry(read, { sleep })).rejects.toThrow('no')
    expect(read).toHaveBeenCalledTimes(1)
  })
})

describe('githubReads', () => {
  it('asks GitHub for what the rules need, each call with its time limit', async () => {
    const signal = AbortSignal.timeout(60000)
    const rest = {
      repos: {
        getBranch: vi.fn(async () => ({ data: { commit: { sha: sha(1) } } })),
        compareCommitsWithBasehead: vi.fn(async () => ({ data: { status: 'ahead' } })),
        listCommits: vi.fn(async () => ({ data: [{ sha: sha(1), parents: [{ sha: sha(2) }] }, { sha: sha(2) }] })),
        listPullRequestsAssociatedWithCommit: 'pulls-route'
      },
      actions: { listWorkflowRuns: 'runs-route', listJobsForWorkflowRun: 'jobs-route' },
      pulls: { get: vi.fn(async () => ({ data: { number: 42 } })) }
    }
    const paginate = vi.fn(async () => ['page'])
    const reads = githubReads({ octokit: { rest, paginate }, owner: 'example-org', repo: 'example-app', workflow: 'checks.yml', request: () => ({ signal }) })
    const base = { owner: 'example-org', repo: 'example-app', request: { signal } }

    expect(await reads.branchHead('main')).toBe(sha(1))
    expect(rest.repos.getBranch).toHaveBeenCalledWith({ ...base, branch: 'main' })
    expect(await reads.compare(sha(2), sha(1))).toBe('ahead')
    expect(rest.repos.compareCommitsWithBasehead).toHaveBeenCalledWith({ ...base, basehead: `${sha(2)}...${sha(1)}`, per_page: 1 })
    expect(await reads.commitsFrom(sha(1), 5)).toEqual([{ sha: sha(1), parents: [sha(2)] }, { sha: sha(2), parents: [] }])
    expect(rest.repos.listCommits).toHaveBeenCalledWith({ ...base, sha: sha(1), per_page: 5 })
    expect(await reads.pull(42)).toEqual({ number: 42 })
    expect(rest.pulls.get).toHaveBeenCalledWith({ ...base, pull_number: 42 })

    await reads.ciRuns({ head_sha: sha(1), event: 'push', branch: 'main' })
    expect(paginate).toHaveBeenLastCalledWith('runs-route', { ...base, workflow_id: 'checks.yml', per_page: 100, head_sha: sha(1), event: 'push', branch: 'main' })
    await reads.runJobs(10)
    expect(paginate).toHaveBeenLastCalledWith('jobs-route', { ...base, run_id: 10, filter: 'latest', per_page: 100 })
    await reads.commitPulls(sha(1))
    expect(paginate).toHaveBeenLastCalledWith('pulls-route', { ...base, commit_sha: sha(1), per_page: 100 })
  })
})
