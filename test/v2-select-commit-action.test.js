import { describe, it, expect, beforeEach, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import * as yaml from 'js-yaml'
import { root } from './support/workflow-steps.js'

// The select-commit action through run(): which inputs it reads, what it
// outputs, and how it fails. @actions/core and @actions/github are mocked,
// and octokit answers from a made-up repository. The rules themselves are
// tested in v2-select-commit.test.js.

const { core, inputs, outputs, summary, octokit } = vi.hoisted(() => {
  const summary = { text: '', addRaw: null, write: null, fails: false }
  summary.addRaw = (text) => { summary.text += text; return summary }
  summary.write = async () => { if (summary.fails) throw new Error('no summary file'); return summary }
  return {
    core: { notice: vi.fn(), info: vi.fn(), setFailed: vi.fn() },
    inputs: {},
    outputs: {},
    summary,
    octokit: { current: null, token: null }
  }
})

vi.mock('@actions/core', () => ({
  getInput: (name) => inputs[name] ?? '',
  setOutput: (name, value) => { outputs[name] = value },
  notice: core.notice,
  info: core.info,
  setFailed: core.setFailed,
  summary
}))

vi.mock('@actions/github', () => ({
  getOctokit: (token) => { octokit.token = token; return octokit.current }
}))

import { run, DEADLINE_MS, REQUEST_TIMEOUT_MS } from '../src/select-commit.js'

const sha = (n) => String(n).repeat(40)
const greenJob = (name) => ({ name, status: 'completed', conclusion: 'success', started_at: '2026-01-02T03:01:00Z', labels: ['ubuntu-latest'], runner_id: 7, runner_name: 'r', steps: [{}] })
const pushRun = (id, headSha, extra = {}) => ({ id, head_sha: headSha, event: 'push', head_branch: 'main', status: 'completed', conclusion: 'success', created_at: '2026-01-02T03:00:00Z', run_attempt: 1, head_repository: { full_name: 'example-org/example-app' }, ...extra })

// octokit over { runs: { sha: [run] }, jobs: { runId: [job] } }, with
// sha(1) the branch head and sha(2) its parent.
function fakeOctokit ({ runs = {}, jobs = {}, fail = null } = {}) {
  const routes = { runs: Symbol('runs'), jobs: Symbol('jobs'), pulls: Symbol('pulls') }
  const seen = []
  return {
    seen,
    rest: {
      repos: {
        getBranch: async (params) => { seen.push(['getBranch', params]); if (fail) throw fail; return { data: { commit: { sha: sha(1) } } } },
        compareCommitsWithBasehead: async () => ({ data: { status: 'ahead' } }),
        listCommits: async () => ({ data: [{ sha: sha(1), parents: [{ sha: sha(2) }] }, { sha: sha(2), parents: [] }] }),
        listPullRequestsAssociatedWithCommit: routes.pulls
      },
      actions: { listWorkflowRuns: routes.runs, listJobsForWorkflowRun: routes.jobs },
      pulls: { get: async () => ({ data: {} }) }
    },
    paginate: async (route, params) => {
      seen.push([route === routes.runs ? 'runs' : route === routes.jobs ? 'jobs' : 'pulls', params])
      if (route === routes.runs) return runs[params.head_sha] ?? []
      if (route === routes.jobs) return jobs[params.run_id] ?? []
      return []
    }
  }
}

beforeEach(() => {
  for (const key of Object.keys(inputs)) delete inputs[key]
  for (const key of Object.keys(outputs)) delete outputs[key]
  Object.assign(inputs, {
    'required-checks': 'lint\ntest',
    workflow: 'ci.yml',
    'max-commits': '20',
    branch: 'main',
    'head-sha': sha(1),
    repository: 'example-org/example-app',
    'github-token': 'token'
  })
  summary.text = ''
  summary.fails = false
  vi.clearAllMocks()
  octokit.current = fakeOctokit()
})

describe('select-commit action', () => {
  it('outputs the commit to build', async () => {
    octokit.current = fakeOctokit({ runs: { [sha(1)]: [pushRun(10, sha(1))] }, jobs: { 10: [greenJob('lint'), greenJob('test')] } })
    await run()
    expect(core.setFailed).not.toHaveBeenCalled()
    expect(outputs).toEqual({ ready: 'true', sha: sha(1) })
    expect(octokit.token).toBe('token')
    expect(core.notice).toHaveBeenCalledWith('Building 111111111111, the newest commit: every required check passed in CI run 10.', { title: 'Commit to build' })
    expect(summary.text).toContain('- 111111111111: passed. every required check passed in CI run 10.')
    const runsCall = octokit.current.seen.find(([name]) => name === 'runs')[1]
    expect(runsCall).toMatchObject({ owner: 'example-org', repo: 'example-app', workflow_id: 'ci.yml', head_sha: sha(1), event: 'push', branch: 'main' })
    expect(runsCall.request.signal).toBeInstanceOf(AbortSignal)
  })

  it('walks back and says what it walked past', async () => {
    octokit.current = fakeOctokit({
      runs: { [sha(1)]: [pushRun(10, sha(1), { status: 'in_progress', conclusion: null })], [sha(2)]: [pushRun(20, sha(2))] },
      jobs: { 10: [greenJob('lint')], 20: [greenJob('lint'), greenJob('test')] }
    })
    await run()
    expect(outputs).toEqual({ ready: 'true', sha: sha(2) })
    expect(summary.text).toContain("- 111111111111: still running. CI run 10 is still running (in_progress).\n  - 'lint' passed (success)\n  - 'test' has no job")
  })

  it('passes with ready=false when CI is still running everywhere', async () => {
    const going = (id, commit) => pushRun(id, commit, { status: 'queued', conclusion: null })
    octokit.current = fakeOctokit({ runs: { [sha(1)]: [going(10, sha(1))], [sha(2)]: [going(20, sha(2))] } })
    await run()
    expect(core.setFailed).not.toHaveBeenCalled()
    expect(outputs).toEqual({ ready: 'false', sha: '' })
    expect(core.notice.mock.calls[0][1]).toEqual({ title: 'Nothing to build yet' })
  })

  it('fails, with no outputs, when the newest finished commit failed', async () => {
    octokit.current = fakeOctokit({ runs: { [sha(1)]: [pushRun(10, sha(1), { conclusion: 'failure' })] }, jobs: { 10: [greenJob('lint'), { ...greenJob('test'), conclusion: 'failure' }] } })
    await run()
    expect(outputs).toEqual({})
    expect(core.setFailed).toHaveBeenCalledTimes(1)
    expect(core.setFailed.mock.calls[0][0]).toMatch(/^Refusing to build: 111111111111 is the newest commit whose CI has finished, and required CI did not pass in CI run 10\./)
    expect(summary.text).toContain("  - 'test' did not pass (failure)")
  })

  it('reads the sha input as the one commit to build', async () => {
    inputs.sha = ` ${sha(2)}\n`
    octokit.current = fakeOctokit({ runs: { [sha(1)]: [pushRun(10, sha(1))], [sha(2)]: [pushRun(20, sha(2))] }, jobs: { 10: [greenJob('lint'), greenJob('test')], 20: [greenJob('lint'), greenJob('test')] } })
    await run()
    expect(outputs).toEqual({ ready: 'true', sha: sha(2) })
    expect(octokit.current.seen.filter(([name]) => name === 'runs').map(([, params]) => params.head_sha)).toEqual([sha(2)])
  })

  it('reads workflow and fallback-must-run', async () => {
    inputs.workflow = 'checks.yml'
    inputs['fallback-must-run'] = 'tests'
    await run()
    expect(core.setFailed.mock.calls[0][0]).toBe("Refusing to build: fallback-must-run names 'tests', which is not a required check.")
    inputs['fallback-must-run'] = 'test'
    octokit.current = fakeOctokit({ runs: { [sha(1)]: [pushRun(10, sha(1))] }, jobs: { 10: [greenJob('lint'), greenJob('test')] } })
    await run()
    expect(octokit.current.seen.find(([name]) => name === 'runs')[1].workflow_id).toBe('checks.yml')
  })

  it.each([
    ['required-checks', '', /no required checks were named/],
    ['required-checks', ' \n ', /no required checks were named/],
    ['github-token', '', /no github-token was given/],
    ['branch', '', /no branch was given/],
    ['repository', 'example-app', /repository must be owner\/name/],
    ['repository', 'a/b/c', /repository must be owner\/name/],
    ['max-commits', 'many', /max-commits must be a whole number from 1 to 100/],
    ['max-commits', '0', /max-commits must be a whole number from 1 to 100/],
    ['head-sha', 'main', /not a 40-character commit sha/],
    ['sha', 'abc123', /the commit asked for is not a 40-character commit sha/]
  ])('fails on %s = %j', async (name, value, message) => {
    inputs[name] = value
    // GITHUB_SHA and GITHUB_REPOSITORY stand in for an empty input, so an
    // empty one here is tested without them.
    const saved = { sha: process.env.GITHUB_SHA, repository: process.env.GITHUB_REPOSITORY }
    delete process.env.GITHUB_SHA
    delete process.env.GITHUB_REPOSITORY
    try {
      await run()
    } finally {
      if (saved.sha !== undefined) process.env.GITHUB_SHA = saved.sha
      if (saved.repository !== undefined) process.env.GITHUB_REPOSITORY = saved.repository
    }
    expect(outputs).toEqual({})
    expect(core.setFailed.mock.calls[0][0]).toMatch(message)
  })

  it('fails, and names the permissions, when GitHub refuses a read', async () => {
    octokit.current = fakeOctokit({ fail: Object.assign(new Error('Resource not accessible by integration'), { status: 403 }) })
    await run()
    expect(outputs).toEqual({})
    expect(core.setFailed.mock.calls[0][0]).toBe('Refusing to build: the commit to build could not be picked (Resource not accessible by integration). If GitHub said the resource is not accessible, the job needs permissions contents: read, actions: read and pull-requests: read.')
    expect(octokit.current.seen.filter(([name]) => name === 'getBranch')).toHaveLength(1)
  })

  it('still answers when the run summary cannot be written', async () => {
    summary.fails = true
    octokit.current = fakeOctokit({ runs: { [sha(1)]: [pushRun(10, sha(1))] }, jobs: { 10: [greenJob('lint'), greenJob('test')] } })
    await run()
    expect(core.setFailed).not.toHaveBeenCalled()
    expect(outputs.ready).toBe('true')
  })

  it('gives every read a limit that fits a short job', () => {
    expect(REQUEST_TIMEOUT_MS).toBeLessThan(DEADLINE_MS)
    expect(DEADLINE_MS).toBeLessThanOrEqual(5 * 60 * 1000)
  })
})

describe('actions/select-commit/action.yml', () => {
  const action = yaml.load(readFileSync(path.join(root, 'actions/select-commit/action.yml'), 'utf8'))
  const source = readFileSync(path.join(root, 'src/select-commit.js'), 'utf8')

  it('declares every input the code reads, and reads every input it declares', () => {
    const read = [...source.matchAll(/core\.getInput\('([^']+)'\)/g)].map((match) => match[1]).sort()
    expect([...new Set(read)]).toEqual(Object.keys(action.inputs).sort())
  })

  it('needs only the checks to be named', () => {
    const required = Object.entries(action.inputs).filter(([, input]) => input.required).map(([name]) => name)
    expect(required).toEqual(['required-checks'])
    expect(action.inputs['github-token'].default).toBe('${{ github.token }}')
    expect(action.inputs['head-sha'].default).toBe('${{ github.sha }}')
    expect(action.inputs.branch.default).toBe('${{ github.event.repository.default_branch }}')
    expect(action.inputs.repository.default).toBe('${{ github.repository }}')
    expect(action.inputs.sha.default).toBe('')
  })

  it('declares the outputs the code sets', () => {
    const set = [...source.matchAll(/core\.setOutput\('([^']+)'/g)].map((match) => match[1]).sort()
    expect(set).toEqual(Object.keys(action.outputs).sort())
  })
})
