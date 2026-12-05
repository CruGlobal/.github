import { describe, it, expect, afterAll } from 'vitest'
import { loadYaml, findStep, runShellStep, removeFakes } from './support/workflow-steps.js'

// An app can name a workflow to start after each stage deploy (app-info's
// PostDeployDispatch), such as an end-to-end suite that tests the candidate
// on stage. These run the real lookup and plan steps under bash (see
// support/workflow-steps.js). The rules they pin: nothing about it can fail a
// deploy (a bad setting or a missing token is a warning), an app with no
// setting sees no change at all, and only a repository on the caller's
// POST_DEPLOY_REPOS list can be started, at the ref that list gives.

afterAll(removeFakes)

const deployCandidate = loadYaml('.github/workflows/deploy-candidate.yml')
const STAGE_JOBS = ['deploy-candidate-gcp', 'deploy-candidate-aws']
const PROJECT = 'example-app'
const TAG = 'candidate-2026-12-05-10001'
const SHA = '0123456789abcdef0123456789abcdef01234567'
const APP_URL = 'https://example-app.example.test'

const v2Row = { Provider: { S: 'aws' }, Type: { S: 'ecs' }, PipelineVersion: { S: '2' }, ProjectId: { S: '' } }
const setting = (fields) => ({
  PostDeployDispatch: {
    M: {
      Repository: { S: 'example-org/e2e-tests' },
      Workflow: { S: 'example-app-tests.yml' },
      Inputs: { M: { base_url: { S: '{app-url}' }, tags: { S: '@core' }, triggered_by_sha: { S: '{sha}' } } },
      ...fields
    }
  }
})

const lookup = (item) => runShellStep(findStep(deployCandidate, 'lookup', 'Look up app info'), {
  context: { 'inputs.project-name': PROJECT },
  aws: { Item: item }
})

describe('lookup', () => {
  it('outputs nothing for an app with no PostDeployDispatch', async () => {
    const result = await lookup(v2Row)
    expect(result.status, result.stdout + result.stderr).toBe(0)
    expect(result.outputs['post-deploy-dispatch']).toBe('')
  })

  it('flattens PostDeployDispatch to plain JSON', async () => {
    const result = await lookup({ ...v2Row, ...setting({}) })
    expect(result.status, result.stdout + result.stderr).toBe(0)
    expect(JSON.parse(result.outputs['post-deploy-dispatch'])).toEqual({
      repository: 'example-org/e2e-tests',
      workflow: 'example-app-tests.yml',
      inputs: { base_url: '{app-url}', tags: '@core', triggered_by_sha: '{sha}' }
    })
  })

  it.each([
    ['a setting that is not a map', { PostDeployDispatch: { S: 'not a map' } }],
    ['an input that is not a string', setting({ Inputs: { M: { retries: { N: '3' } } } })],
    ['a repository that is not a string', setting({ Repository: { N: '1' } })]
  ])('ignores %s with a warning, and does not fail the lookup', async (_label, extra) => {
    const result = await lookup({ ...v2Row, ...extra })
    expect(result.status, result.stdout + result.stderr).toBe(0)
    expect(result.outputs.provider).toBe('aws')
    expect(result.outputs['post-deploy-dispatch']).toBe('')
    expect(result.stdout).toContain('::warning title=PostDeployDispatch ignored::')
  })
})

const ALLOWED = 'example-org/e2e-tests, example-org/other-tests@release'

const plan = (jobId, dispatch, { token = true, allowed = ALLOWED, tags = `${TAG},sha-${SHA}`, tag = TAG } = {}) =>
  runShellStep(findStep(deployCandidate, jobId, 'Plan the post-deploy dispatch'), {
    runnerEnv: { GITHUB_REPOSITORY: 'example-org/deploy-wrappers' },
    context: {
      'inputs.project-name': PROJECT,
      'inputs.tag': tag,
      'secrets.datadog-api-key': 'dd-test',
      "secrets.slack-bot-token != ''": 'true',
      'needs.lookup.outputs.post-deploy-dispatch': JSON.stringify(dispatch),
      "secrets.post-deploy-token != ''": token ? 'true' : 'false',
      'vars.POST_DEPLOY_REPOS': allowed,
      'steps.resolve.outputs.tags': tags,
      'needs.lookup.outputs.app-url': APP_URL
    }
  })

const good = {
  repository: 'example-org/e2e-tests',
  workflow: 'example-app-tests.yml',
  inputs: { base_url: '{app-url}', tags: '@core', triggered_by_sha: '{sha}', note: '{project} {tag}' }
}

describe.each(STAGE_JOBS)('%s', (jobId) => {
  const { step } = findStep(deployCandidate, jobId, 'Plan the post-deploy dispatch')
  const start = findStep(deployCandidate, jobId, 'Start the post-deploy workflow').step

  it('runs only after a real deploy of an app that has a setting, and never fails the job', () => {
    expect(step.if).toBe("steps.noop.outputs.skip != 'true' && needs.lookup.outputs.post-deploy-dispatch != ''")
    expect(step['continue-on-error']).toBe(true)
    expect(step['timeout-minutes']).toBe(1)
    expect(start.if).toBe("steps.noop.outputs.skip != 'true' && steps.post-deploy.outputs.workflow != ''")
    expect(start['continue-on-error']).toBe(true)
    expect(start['timeout-minutes']).toBe(2)
    expect(start.with['github-token']).toBe('${{ secrets.post-deploy-token }}')
    const refused = findStep(deployCandidate, jobId, 'Say a refused post-deploy dispatch did not affect the deploy').step
    expect(refused.if).toBe("steps.noop.outputs.skip != 'true' && steps.post-deploy-start.outcome == 'failure'")
  })

  it('fills in this deploy\'s values and defaults the ref to main', async () => {
    const result = await plan(jobId, good)
    expect(result.status, result.stdout + result.stderr).toBe(0)
    expect(result.outputs.repo).toBe('example-org/e2e-tests')
    expect(result.outputs.workflow).toBe('example-app-tests.yml')
    expect(result.outputs.ref).toBe('main')
    expect(JSON.parse(result.outputs['inputs-json'])).toEqual({
      base_url: APP_URL,
      tags: '@core',
      triggered_by_sha: SHA,
      note: `${PROJECT} ${TAG}`
    })
  })

  it('takes the ref from the POST_DEPLOY_REPOS list, matching names without regard to case', async () => {
    const result = await plan(jobId, { ...good, repository: 'Example-Org/Other-Tests' })
    expect(result.status, result.stdout + result.stderr).toBe(0)
    expect(result.outputs.ref).toBe('release')
  })

  it('fills each placeholder once, so a value that holds a placeholder is not expanded again', async () => {
    const result = await plan(jobId, { ...good, inputs: { note: '{tag}' } }, { tag: '{project}' })
    expect(JSON.parse(result.outputs['inputs-json'])).toEqual({ note: '{project}' })
  })

  it.each([
    ['no sha- tag', TAG],
    ['two sha- tags', `${TAG},sha-${SHA},sha-${'f'.repeat(40)}`]
  ])('skips when an input uses {sha} and the image has %s', async (_label, tags) => {
    const result = await plan(jobId, good, { tags })
    expect(result.status).toBe(0)
    expect(result.stdout).toContain('does not name exactly one commit')
    expect(result.outputs.workflow).toBeUndefined()
  })

  it('does not need a commit when no input uses {sha}', async () => {
    const result = await plan(jobId, { ...good, inputs: { tags: '@core' } }, { tags: TAG })
    expect(result.outputs.workflow).toBe('example-app-tests.yml')
  })

  it.each([
    ['a repository not on the POST_DEPLOY_REPOS list', { ...good, repository: 'example-org/anything-else' }, {}, 'not on the POST_DEPLOY_REPOS list'],
    ['any repository when the list is empty', good, { allowed: '' }, 'not on the POST_DEPLOY_REPOS list'],
    ['the repository that runs deploys, even when listed', { ...good, repository: 'Example-Org/deploy-wrappers' }, { allowed: 'example-org/deploy-wrappers' }, 'the repository that runs deploys'],
    ['a listed ref git would refuse', good, { allowed: 'example-org/e2e-tests@bad..ref' }, 'not a valid branch or tag']
  ])('skips %s with a warning, starting nothing', async (_label, dispatch, options, says) => {
    const result = await plan(jobId, dispatch, options)
    expect(result.status, result.stdout + result.stderr).toBe(0)
    expect(result.stdout).toContain('::warning title=Post-deploy dispatch skipped::')
    expect(result.stdout).toContain(says)
    expect(result.outputs.workflow).toBeUndefined()
  })

  it.each([
    ['a repository that is not owner/name', { ...good, repository: 'e2e-tests' }, 'owner/name form'],
    ['a workflow that is not a file name', { ...good, workflow: '../other.yml' }, 'workflow file name'],
    ['a value with a line break', { ...good, repository: 'example-org/e2e\n::notice::injected' }, 'owner/name form']
  ])('skips %s with a warning, starting nothing', async (_label, dispatch, says) => {
    const result = await plan(jobId, dispatch)
    expect(result.status, result.stdout + result.stderr).toBe(0)
    expect(result.stdout).toContain('::warning title=Post-deploy dispatch skipped::')
    expect(result.stdout).toContain(says)
    expect(result.stdout).not.toMatch(/^::notice::injected/m)
    expect(result.outputs.workflow).toBeUndefined()
  })

  it('skips with a warning when the caller passed no token', async () => {
    const result = await plan(jobId, good, { token: false })
    expect(result.status).toBe(0)
    expect(result.stdout).toContain('No post-deploy-token was passed')
    expect(result.outputs.workflow).toBeUndefined()
  })
})
