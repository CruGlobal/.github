import * as core from '@actions/core'
import { getOctokit } from '@actions/github'
import { deadlineRequests } from './v2/deadline.js'
import {
  DEFAULT_MAX_COMMITS,
  SelectRefusal,
  describeChecks,
  githubReads,
  parseNames,
  selectCommit,
  short
} from './v2/select-commit.js'

// select-commit: pick the commit a pipeline v2 run builds, the newest one on
// the default branch whose required CI checks have finished. The rules and
// the reasons behind them are in src/v2/select-commit.js.
//
// The entry point is src/entry/select-commit.js, which always runs the
// action. This module never runs anything on import, so tests can load it.

// All the reads together get this long, and each one this long. The walk
// reads a few times per commit, so a slow GitHub ends the step here rather
// than at the job's time limit.
export const DEADLINE_MS = 4 * 60 * 1000
export const REQUEST_TIMEOUT_MS = 20 * 1000

const KIND_TEXT = { passed: 'passed', failed: 'failed', running: 'still running', skipped: 'no result of its own' }

// The commits looked at, newest first, for the log and the run summary.
// Every value in it was checked before it got here (see the note on printed
// text in src/v2/select-commit.js).
function report (walked) {
  const lines = []
  for (const commit of walked ?? []) {
    lines.push(`- ${short(commit.sha)}: ${KIND_TEXT[commit.kind]}. ${commit.why}.`)
    if (commit.kind === 'failed' || commit.kind === 'running') {
      for (const line of describeChecks(commit.checks ?? [])) lines.push(`  - ${line}`)
    }
  }
  return lines
}

async function summarize (headline, walked) {
  const lines = report(walked)
  for (const line of lines) core.info(line)
  try {
    await core.summary.addRaw([headline, '', ...lines, ''].join('\n')).write()
  } catch (error) {
    // The summary is for people. Not being able to write it changes nothing.
    core.info(`could not write the run summary: ${error.message}`)
  }
}

export async function run () {
  try {
    const repository = core.getInput('repository') || process.env.GITHUB_REPOSITORY || ''
    const [owner, repo, ...rest] = repository.split('/')
    if (!owner || !repo || rest.length > 0) throw new SelectRefusal('repository must be owner/name')
    const token = core.getInput('github-token')
    if (!token) throw new SelectRefusal('no github-token was given, so no CI run can be read')
    const branch = core.getInput('branch')
    if (!branch) throw new SelectRefusal('no branch was given, and the event that started this run names no default branch')
    const maxInput = core.getInput('max-commits')
    const maxCommits = maxInput === '' ? DEFAULT_MAX_COMMITS : Number(maxInput)

    const reads = githubReads({
      octokit: getOctokit(token),
      owner,
      repo,
      workflow: core.getInput('workflow') || 'ci.yml',
      request: deadlineRequests({ deadlineMs: DEADLINE_MS, timeoutMs: REQUEST_TIMEOUT_MS })
    })
    const result = await selectCommit({
      reads,
      repository,
      branch,
      required: parseNames(core.getInput('required-checks')),
      mustRun: parseNames(core.getInput('fallback-must-run')),
      headSha: core.getInput('head-sha') || process.env.GITHUB_SHA || '',
      pinned: core.getInput('sha').trim(),
      maxCommits
    })

    core.setOutput('ready', result.ready ? 'true' : 'false')
    core.setOutput('sha', result.sha)
    core.notice(result.message, { title: result.ready ? 'Commit to build' : 'Nothing to build yet' })
    await summarize(result.message, result.walked)
  } catch (error) {
    const message = error instanceof SelectRefusal
      ? `Refusing to build: ${error.message}.`
      : `Refusing to build: the commit to build could not be picked (${error.message}). If GitHub said the resource is not accessible, the job needs permissions contents: read, actions: read and pull-requests: read.`
    await summarize(message, error?.walked)
    core.setFailed(message)
  }
}
