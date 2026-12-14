import * as core from '@actions/core'
import { getOctokit } from '@actions/github'
import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { AttemptNotAuthorized, assertAttemptAuthorized, currentRunAttempt } from './v2/attempt-guard.js'
import { shaFromTags } from './flightdeck-release-event.js'
import {
  HotfixRefusal,
  PIPELINE_WORKFLOW,
  REASONS,
  appWorkflowRuns,
  basicCredential,
  candidateKind,
  cutHotfix,
  gitIn,
  hotfixPromoteCheck,
  lockedBranchNote,
  oneLine,
  pickedWayOut,
  readProductionLedger,
  short,
  verifyHotfixRef
} from './v2/hotfix.js'

// hotfix: the pipeline v2 hotfix steps, one action with five modes. The logic
// and the reasons behind it are in src/v2/hotfix.js.
//
//   verify        build-candidate.yml, on a hotfix ref: refuse the build
//                 unless the branch holds the release production runs now
//                 plus clean cherry-picks of default-branch commits, whether
//                 the cut made them or a person did by hand.
//   cut           hotfix.yml: cut or extend hotfix/<release>, cherry-pick the
//                 fix and push the branch. Refuses unless the authorize-actor
//                 check passed earlier in the same job, because the push is
//                 made with a token that can write to every app repo, or
//                 with a GitHub App's token (push-token) when the caller
//                 named one. With start-fresh, it starts the branch again
//                 from the commit production runs and says what it dropped.
//   report        hotfix.yml, after the build is dispatched: say in the run
//                 summary whether the app's own CI ran on the hotfix branch.
//                 Never fails the run.
//   release-kind  promote.yml, before the deploy: "hotfix" when the promoted
//                 commit came from a hotfix branch, otherwise "deploy", and
//                 whether a hotfix is for the release production runs now
//                 (`check`), which promote's next step reads. Never fails
//                 the step; anything GitHub cannot answer in 30 seconds is
//                 an ordinary deploy.
//   candidate-kind
//                 deploy-candidate.yml, after the deploy: the same "hotfix"
//                 or "deploy" for the candidate, plus a line naming the fixes
//                 it adds to the live release, for the stage Slack message.
//                 Never fails the step; no token, an error or no answer in
//                 about 25 seconds leaves the ordinary message.
//
// The entry point is src/entry/hotfix.js, which always runs the action. This
// module never runs anything on import, so tests can load it.

export const MODES = ['verify', 'cut', 'report', 'release-kind', 'candidate-kind']

// Fail the step with an error titled `title`, the way core.setFailed does
// plus the title, so automation can read a fixed reason word.
function refuse (message, title) {
  process.exitCode = core.ExitCode.Failure
  core.error(oneLine(message), { title })
}

async function writeSummary (lines) {
  try {
    await core.summary.addRaw(lines.join('\n') + '\n').write()
  } catch (error) {
    core.info(`could not write the run summary (${error.message})`)
  }
}

const repoPath = (input) => path.resolve(process.env.GITHUB_WORKSPACE || '.', input || '.')

// build-candidate's refusal for every ref but the default branch, kept word
// for word, with the reason this hotfix branch does not pass added. A
// merge-driver refusal ends with its own way out instead of the usual advice:
// the hotfix workflow refuses a workflow fix, so "cut the hotfix branch with
// the hotfix workflow" would send the person in a circle. `wayOut` is what
// that refusal found (see pickedWayOut); without it the way out stays general.
// When the way out does not work as it stands, the refusal ends by saying a
// person needs to look at the branch. Either way it ends with what a repo
// that locks its hotfix branches to a GitHub App means for those steps.
export function buildRefusal ({ ref, defaultBranch, why, reason = '', wayOut = {} }) {
  const opening = `candidates build from the default branch only -- ${oneLine(ref)} is not refs/heads/${oneLine(defaultBranch)}, and it is not a hotfix branch this pipeline can build: ${oneLine(why)}.`
  if (reason === REASONS.mergeDriver) {
    const person = wayOut?.blocked?.length > 0 ? ' A person needs to look at it.' : ''
    return `${opening} ${oneLine(pickedWayOut({ ...wayOut, defaultBranch: oneLine(defaultBranch) }))}${person} ${lockedBranchNote(oneLine(defaultBranch))}`
  }
  return `${opening} Merge the change to ${oneLine(defaultBranch)}, then dispatch, or cut the hotfix branch with the hotfix workflow.`
}

async function runVerify ({ readLedger }) {
  const ref = core.getInput('ref')
  const defaultBranch = core.getInput('default-branch')
  try {
    const { release, base, commits } = await verifyHotfixRef({
      git: gitIn(repoPath(core.getInput('path'))),
      ref,
      sha: core.getInput('sha'),
      defaultBranch,
      project: core.getInput('project-name'),
      readLedger
    })
    const picks = commits.map(({ sha, source }) => `${short(sha)} (from ${short(source)})`).join(', ')
    core.notice(`${ref.replace(/^refs\/heads\//, '')} starts at ${short(base)}, the commit production ran for ${release}, and every commit after it is a clean cherry-pick of a ${defaultBranch} commit${commits.length ? `: ${picks}` : ' (there are none yet)'}`, { title: 'Hotfix build' })
  } catch (error) {
    const refusal = error instanceof HotfixRefusal
    const why = refusal ? error.message : `the check could not finish (${error.message})`
    refuse(buildRefusal({ ref, defaultBranch, why, reason: refusal ? error.reason : '', wayOut: refusal ? error.wayOut : undefined }), 'Build Candidate')
  }
}

// Which token the cut pushes with. push-token, when given, is the only one.
// push-as-app "true" says hotfix.yml set the caller's GitHub App up to push,
// so its token must be here: without it, the push would fall back to the
// checkout's token, the identity the caller chose to replace. Returns
// { token } or { refusal }, before anything is read or pushed.
export function pushCredential ({ asApp, token }) {
  const flag = String(asApp ?? '').trim().toLowerCase()
  if (!['', 'true', 'false'].includes(flag)) {
    return { refusal: `push-as-app must be true or false, not '${oneLine(asApp)}'; refusing to cut a hotfix. Nothing was pushed` }
  }
  if (flag === 'true' && !token) {
    return { refusal: "push-as-app is true, but no push-token was given, so there is no GitHub App token to push with, and the run does not fall back to the checkout's token; refusing to cut a hotfix. Nothing was pushed" }
  }
  return { token }
}

// start-fresh as hotfix.yml passes it, from a boolean input: "true" or
// "false", or empty from a caller that does not pass it. Anything else is
// refused before anything is read, rather than read as false, which would
// quietly add the fix on top of a branch the caller asked to start again.
export function startFreshFlag (value) {
  const flag = String(value ?? '').trim().toLowerCase()
  if (flag === 'true') return { startFresh: true }
  if (flag === '' || flag === 'false') return { startFresh: false }
  return { refusal: `start-fresh must be true or false, not '${oneLine(value)}'; refusing to cut a hotfix. Nothing was pushed` }
}

// The run summary is Markdown, and a commit subject is text anyone who can
// push to the app repo wrote, so every ASCII punctuation mark Markdown could
// read is escaped with a backslash, which Markdown shows as the mark itself.
const markdownText = (text) => String(text ?? '').replace(/[\\`*_{}[\]()<>#+\-.!|~&]/g, (mark) => `\\${mark}`)

// How many dropped commits the notice names, and the summary lists, before
// "and N more". The log lists every one.
const NOTICE_DROPPED = 10
const SUMMARY_DROPPED = 50

const commits = (count) => `${count} ${count === 1 ? 'commit' : 'commits'}`

// The first few of `list` ({ sha, subject }) for a notice, by short sha and
// subject, then how many more.
function noticeList (list) {
  const listed = list.slice(0, NOTICE_DROPPED).map(({ sha, subject }) => `${short(sha)} ${subject}`).join('; ')
  return list.length > NOTICE_DROPPED ? `${listed}; and ${list.length - NOTICE_DROPPED} more (see the log)` : listed
}

// The same for the run summary, as Markdown list items under a line.
function summaryList (list) {
  const more = list.length > SUMMARY_DROPPED ? [`  - and ${list.length - SUMMARY_DROPPED} more (see the log)`] : []
  return [...list.slice(0, SUMMARY_DROPPED).map(({ sha, subject }) => `  - \`${short(sha)}\` ${markdownText(subject)}`), ...more]
}

// What start-fresh cannot undo, said wherever it says what it dropped.
const OLDER_CANDIDATE = "A candidate already built from a dropped commit can still be promoted until this hotfix's candidate replaces it on release-candidate, and if this hotfix's build fails, nothing replaces it. Don't promote a candidate built before this run"

// What start-fresh did, in one line for the notice, or '' when it was not
// asked for.
export function startFreshNotice ({ release, branch, base, commit, startFresh }) {
  if (!startFresh) return ''
  const at = `${short(base)}, the commit production runs for ${release}`
  switch (startFresh.outcome) {
    case 'no_branch':
      return `start-fresh: ${branch} did not exist, so there was nothing to drop; it was cut from ${at}, as usual`
    case 'at_base':
      return `start-fresh: ${branch} was already at ${at}, so there was nothing to drop`
    case 'only_this_fix':
      return `start-fresh: ${branch} already held only a cherry-pick of ${short(commit)} on top of ${at}, so there was nothing to drop`
    case 'rerun_kept': {
      const { later } = startFresh
      const them = later.length === 1 ? 'it' : 'them'
      return `start-fresh: this is a re-run, and ${branch} already starts with a cherry-pick of ${short(commit)} on top of ${at}, as an earlier attempt of this run leaves it. So it was not started again, and the ${commits(later.length)} after that pick, which another run may have added since, ${later.length === 1 ? 'was' : 'were'} kept: ${noticeList(later)}. To drop ${them}, start a new run with start-fresh; a re-run keeps ${them}`
    }
    default: {
      const { dropped } = startFresh
      if (dropped.length === 0) {
        return `start-fresh: ${branch} was at ${short(startFresh.from)}, which holds no commit that ${release} does not, and was started again from ${at}`
      }
      return `start-fresh: ${branch} was at ${short(startFresh.from)} and was started again from ${at}, dropping ${commits(dropped.length)}: ${noticeList(dropped)}. ${OLDER_CANDIDATE}`
    }
  }
}

// A warning when start-fresh dropped a commit with a release tag, which
// production ran at some point, or could not tell; '' otherwise. A rollback
// past that release is what start-fresh is for, so this never refuses: it
// only says what it means if the ledger is wrong.
export function startFreshWarning ({ release, startFresh }) {
  if (startFresh?.outcome !== 'replaced' || startFresh.dropped.length === 0) return ''
  if (startFresh.releasedUnknown) {
    return `start-fresh could not read the app repo's release tags (${startFresh.releasedUnknown}), so it could not tell whether production ever ran a commit it dropped. If one has a release-* tag and the deployment ledger missed a write, production may run that release now, and then the next promote takes that fix out of production`
  }
  const { released } = startFresh
  if (released.length === 0) return ''
  const tags = released.flatMap(({ tags }) => tags)
  const one = tags.length === 1
  const those = one ? tags[0] : 'those releases'
  const named = released.map(({ sha, tags }) => `${short(sha)} (${tags.join(', ')})`).join(', ')
  return `start-fresh dropped ${released.length === 1 ? 'a commit' : 'commits'} with a release tag, so production ran ${one ? 'that release' : 'those releases'} at some point: ${named}. The deployment ledger says production runs ${release} now. After a rollback past ${those}, dropping ${released.length === 1 ? 'it' : 'them'} is what start-fresh is for. But if the ledger missed a write, production may run ${those} now, and then the next promote takes ${released.length === 1 ? 'that fix' : 'those fixes'} out of production`
}

// The run summary's lines for start-fresh, or none when it was not asked
// for.
function startFreshSummary ({ startFresh }) {
  if (!startFresh) return []
  if (startFresh.outcome === 'rerun_kept') {
    const { later } = startFresh
    const them = later.length === 1 ? 'it' : 'them'
    return [
      `- start-fresh: this is a re-run, and the branch already starts with a cherry-pick of this fix on top of the commit production runs, so it was not started again. The ${commits(later.length)} after that pick ${later.length === 1 ? 'was' : 'were'} kept. To drop ${them}, start a new run with start-fresh; a re-run keeps ${them}:`,
      ...summaryList(later)
    ]
  }
  if (startFresh.outcome !== 'replaced') return ['- start-fresh: there was nothing on the branch to drop.']
  const { dropped } = startFresh
  if (dropped.length === 0) return [`- start-fresh: the branch was at \`${short(startFresh.from)}\`, which holds nothing the release does not. It was started again from the commit production runs.`]
  return [
    `- start-fresh: the branch was at \`${short(startFresh.from)}\`. It was started again from the commit production runs, dropping ${commits(dropped.length)}:`,
    ...summaryList(dropped),
    `- ${OLDER_CANDIDATE}.`
  ]
}

// Log lines that hold commit subjects, which anyone who can push to the app
// repo wrote. A plain log line is not a workflow command's data, and the
// runner's older command parser acts on "##[" anywhere in one, so a subject
// could mask text, set an output or stop commands. The lines go out with
// workflow commands stopped, under a token no subject can know, and
// commands start again after them.
function logUntrusted (lines) {
  if (lines.length === 0) return
  const token = `hotfix-${randomUUID()}`
  core.info(`::stop-commands::${token}`)
  try {
    for (const line of lines) core.info(line)
  } finally {
    core.info(`::${token}::`)
  }
}

async function runCut ({ env, readLedger }) {
  try {
    assertAttemptAuthorized('push a hotfix branch', env)
  } catch (error) {
    if (!(error instanceof AttemptNotAuthorized)) throw error
    refuse(error.message, 'actor_not_allowed')
    return
  }
  const { token: pushToken, refusal } = pushCredential({ asApp: core.getInput('push-as-app'), token: core.getInput('push-token') })
  if (refusal) {
    refuse(refusal, 'push_app_failed')
    return
  }
  const fresh = startFreshFlag(core.getInput('start-fresh'))
  if (fresh.refusal) {
    refuse(fresh.refusal, REASONS.invalidInput)
    return
  }
  if (pushToken) {
    // hotfix.yml masks the token, and this base64 form of it, when it mints
    // it. Both are masked again here, should git ever print what it sends,
    // in case push-token comes from some other caller.
    core.setSecret(pushToken)
    core.setSecret(basicCredential(pushToken))
  }
  const pushedAs = pushToken ? " with push-token, the GitHub App's token" : ''
  try {
    const result = await cutHotfix({
      git: gitIn(repoPath(core.getInput('path'))),
      project: core.getInput('project-name'),
      commit: core.getInput('commit'),
      expectedRelease: core.getInput('expected-release'),
      readLedger,
      pushToken,
      startFresh: fresh.startFresh,
      // start-fresh keeps what an earlier attempt of this run pushed (see
      // startFreshPlan in src/v2/hotfix.js).
      rerun: Number(currentRunAttempt(env)) > 1
    })
    core.setOutput('release', result.release)
    core.setOutput('branch', result.branch)
    core.setOutput('base-sha', result.base)
    core.setOutput('commit-sha', result.commit)
    core.setOutput('head-sha', result.head)
    core.setOutput('pushed', String(result.pushed))
    core.setOutput('already-applied', String(result.alreadyApplied))
    for (const warning of result.warnings) core.warning(warning, { title: 'Hotfix build may not run' })
    // Every commit start-fresh dropped, or a re-run kept, goes in the log;
    // the notice names the first few.
    logUntrusted([
      ...(result.startFresh?.dropped ?? []).map(({ sha, subject }) => `start-fresh dropped ${sha} ${subject}`),
      ...(result.startFresh?.later ?? []).map(({ sha, subject }) => `start-fresh kept ${sha} ${subject}`)
    ])
    const freshNotice = startFreshNotice(result)
    if (freshNotice) core.notice(freshNotice, { title: 'Hotfix start-fresh' })
    const freshWarning = startFreshWarning(result)
    if (freshWarning) core.warning(freshWarning, { title: 'Hotfix start-fresh dropped a release' })

    // "Already has a cherry-pick of" is what the run knows: the pick is on
    // the branch. A later pick of a revert could have undone its change.
    const what = result.alreadyApplied
      ? `${result.branch} already has a cherry-pick of ${short(result.commit)} (${short(result.appliedAs)}), so nothing new was pushed. The build is dispatched again; it reuses the candidate when this commit was already built`
      : `cherry-picked ${short(result.commit)} from ${result.defaultBranch} onto ${result.branch} as ${short(result.head)} and pushed the branch${pushedAs}${result.startFresh?.outcome === 'replaced' ? ', replacing it with a force push (start-fresh)' : ''}`
    core.notice(what, { title: 'Hotfix branch' })
    await writeSummary([
      `## Hotfix for ${result.release}`,
      '',
      `- Production runs \`${result.release}\`, commit \`${short(result.base)}\`. The hotfix branch starts there, not at the tip of \`${result.defaultBranch}\`.`,
      `- Fix: \`${short(result.commit)}\` from \`${result.defaultBranch}\`, cherry-picked with \`-x\`.`,
      ...startFreshSummary(result),
      result.alreadyApplied
        ? `- \`${result.branch}\` already has a cherry-pick of this fix (\`${short(result.appliedAs)}\`). Nothing new was pushed.`
        : `- Pushed \`${result.branch}\` at \`${short(result.head)}\`${pushedAs}.`,
      ...result.warnings.map((warning) => `- :warning: ${warning}`),
      // It can hold the git error text from reading the tags.
      ...(freshWarning ? [`- :warning: ${markdownText(freshWarning)}`] : [])
    ])
  } catch (error) {
    if (error instanceof HotfixRefusal) {
      refuse(error.message, error.reason)
      return
    }
    core.setFailed(`the hotfix run could not finish (${oneLine(error.message)}). If the error came after the push, re-run it: a re-run finds the fix already on the branch and only dispatches the build`)
  }
}

async function runReport ({ sleep }) {
  const repository = core.getInput('repository')
  const branch = core.getInput('branch')
  const sha = core.getInput('sha')
  const pushed = core.getInput('pushed') === 'true'
  const dispatched = core.getInput('dispatch-outcome') === 'success'
  const buildsUrl = `https://github.com/${repository}/actions/workflows/${PIPELINE_WORKFLOW}?query=${encodeURIComponent(`branch:${branch}`)}`
  const lines = ['', `### Build and CI for \`${branch}\``, '']
  lines.push(dispatched
    ? `- Build: dispatched \`${PIPELINE_WORKFLOW}\` on \`${branch}\` ([runs](${buildsUrl})). It builds a candidate and sends it to release-candidate; promote it from there as usual.`
    : `- Build: :x: \`${PIPELINE_WORKFLOW}\` was not dispatched on \`${branch}\`; see the run's errors. Run it on the branch by hand once the cause is fixed ([runs](${buildsUrl})).`)
  try {
    const runs = await appWorkflowRuns({
      octokit: getOctokit(core.getInput('github-token')),
      repository,
      sha,
      // Only a push made by this run can still be starting runs.
      attempts: pushed ? 4 : 1,
      sleep
    })
    if (runs.length > 0) {
      core.setOutput('ci-ran', 'true')
      lines.push(`- The app's own CI ran on \`${short(sha)}\`:`)
      for (const run of runs) {
        lines.push(`  - [${run.name}](${run.url}) (${run.event}, ${run.conclusion || run.status || 'started'})`)
      }
      core.notice(`the app's own CI ran on ${branch}: ${runs.map((run) => run.name).join(', ')}`, { title: 'App CI' })
    } else {
      core.setOutput('ci-ran', 'false')
      lines.push(`- The app's own CI did not run on \`${branch}\`: no workflow run for \`${short(sha)}\` besides the build. Most apps run CI only on pull requests and the default branch, which is accepted for now. The fix itself passed its checks on the default branch before it was cherry-picked.`)
      core.notice(`the app's own CI did not run on ${branch}; the fix passed its checks on the default branch`, { title: 'App CI' })
    }
  } catch (error) {
    core.setOutput('ci-ran', 'unknown')
    lines.push(`- Could not tell whether the app's own CI ran on \`${branch}\` (${oneLine(error.message)}).`)
    core.warning(`could not tell whether the app's own CI ran on ${branch} (${oneLine(error.message)})`)
  }
  await writeSummary(lines)
}

// Never fails the step. The kind labels the release event; `check` is read
// by promote's next step, which refuses a stale or unconfirmed hotfix and a
// hotfix whose release the ledger could not confirm.
async function runReleaseKind ({ readLedger, request }) {
  let result
  try {
    result = await hotfixPromoteCheck({
      octokit: getOctokit(core.getInput('github-token')),
      repository: core.getInput('repository'),
      sha: core.getInput('sha'),
      project: core.getInput('project-name'),
      readLedger,
      request
    })
  } catch (error) {
    const why = `the hotfix check could not run (${oneLine(error.message)})`
    result = { kind: 'deploy', why, check: 'skipped', checkWhy: why, warning: `${why}, so this promote goes on as an ordinary one` }
  }
  core.setOutput('kind', result.kind)
  core.setOutput('branch', result.branch ?? '')
  core.setOutput('release', result.release ?? '')
  core.setOutput('check', result.check)
  core.setOutput('check-why', oneLine(result.checkWhy))
  // The warning says what happened to this promote, which depends on where
  // GitHub stopped answering: before it knew a hotfix (an ordinary promote),
  // or during a confirmed hotfix's check (refused by the next step).
  if (result.warning) core.warning(oneLine(result.warning))
  core.info(`release kind ${result.kind}: ${oneLine(result.why)}; hotfix check ${result.check}: ${oneLine(result.checkWhy)}`)
}

// Never fails the step, and never warns about a missing token: a caller that
// passes none is an older wrapper, and its message stays the ordinary one.
// The outputs only change deploy-candidate's Slack message.
async function runCandidateKind ({ readLedger, request }) {
  const token = core.getInput('github-token')
  let result
  const unchecked = { fixes: '', fixesWhy: 'not checked', promotable: '', promotableWhy: 'not checked', productionRelease: '' }
  if (!token) {
    result = { kind: 'deploy', why: 'no github-token was given, so the candidate was not checked', ...unchecked }
  } else {
    try {
      result = await candidateKind({
        octokit: getOctokit(token),
        repository: core.getInput('repository'),
        sha: shaFromTags(core.getInput('image-tags')),
        project: core.getInput('project-name'),
        readLedger,
        request
      })
    } catch (error) {
      const why = `could not tell whether this candidate is a hotfix (${oneLine(error.message)})`
      result = { kind: 'deploy', why, ...unchecked }
      core.warning(`${why}, so the stage message is the ordinary one`, { title: 'Hotfix label' })
    }
  }
  core.setOutput('kind', result.kind)
  core.setOutput('branch', result.branch ?? '')
  core.setOutput('release', result.release ?? '')
  core.setOutput('fixes-mrkdwn', oneLine(result.fixes))
  core.setOutput('promotable', result.promotable)
  core.setOutput('production-release', oneLine(result.productionRelease))
  core.info(`candidate kind ${result.kind}: ${oneLine(result.why)}; fixes: ${oneLine(result.fixesWhy)}; promotable ${result.promotable || 'n/a'}: ${oneLine(result.promotableWhy)}`)
}

export async function run ({ env = process.env, readLedger = readProductionLedger, sleep, request } = {}) {
  const mode = core.getInput('mode').trim()
  try {
    switch (mode) {
      case 'verify': return await runVerify({ readLedger })
      case 'cut': return await runCut({ env, readLedger })
      case 'report': return await runReport({ sleep })
      case 'release-kind': return await runReleaseKind({ readLedger, request })
      case 'candidate-kind': return await runCandidateKind({ readLedger, request })
      default: core.setFailed(`unknown mode '${oneLine(mode)}'; expected one of ${MODES.join(', ')}`)
    }
  } catch (error) {
    core.setFailed(oneLine(error?.message ?? error))
  }
}
