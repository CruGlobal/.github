import { beforeEach, describe, expect, it, vi } from 'vitest'

const { inputs, core, createWorkflowDispatch } = vi.hoisted(() => ({
  inputs: {},
  core: { getInput: vi.fn(), notice: vi.fn(), setFailed: vi.fn() },
  createWorkflowDispatch: vi.fn()
}))

vi.mock('@actions/core', () => core)
vi.mock('@actions/github', () => ({
  getOctokit: () => ({ rest: { actions: { createWorkflowDispatch } } })
}))

// The action runs when its file loads, so each test loads a fresh copy.
async function trigger (values) {
  Object.assign(inputs, {
    'project-name': 'example-app',
    environment: 'staging',
    'build-number': '42',
    'github-token': 'example-token',
    ...values
  })
  vi.resetModules()
  await import('../src/trigger-deploy.js')
  await vi.waitFor(() => {
    if (!core.notice.mock.calls.length && !core.setFailed.mock.calls.length) throw new Error('still running')
  })
}

beforeEach(() => {
  vi.clearAllMocks()
  for (const name of Object.keys(inputs)) delete inputs[name]
  core.getInput.mockImplementation((name, { required } = {}) => {
    if (required && !inputs[name]) throw new Error(`Input required and not supplied: ${name}`)
    return inputs[name] ?? ''
  })
})

describe('trigger-deploy', () => {
  it.each([
    [undefined, 'promote-ecs.yml'],
    ['ecs', 'promote-ecs.yml'],
    ['lambda', 'deploy-lambda.yml']
  ])('starts the deploy for type %s', async (type, workflow) => {
    await trigger({ 'deploy-type': type })

    expect(core.setFailed).not.toHaveBeenCalled()
    expect(createWorkflowDispatch).toHaveBeenCalledExactlyOnceWith({
      owner: 'CruGlobal',
      repo: 'cru-deploy',
      ref: 'main',
      workflow_id: workflow,
      inputs: { 'project-name': 'example-app', environment: 'staging', 'build-number': '42' }
    })
  })

  it('sends the deploy to the ref it is given, and leaves an unused project out', async () => {
    await trigger({ 'deploy-type': 'lambda', 'workflow-ref': 'example-branch', project: 'example-app-stage-0000' })

    expect(core.setFailed).not.toHaveBeenCalled()
    expect(createWorkflowDispatch).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      ref: 'example-branch',
      inputs: { 'project-name': 'example-app', environment: 'staging', 'build-number': '42' }
    }))
  })

  it.each([
    ['with a project', { project: 'example-app-stage-0000' }],
    ['without a project', {}]
  ])('says where to go when an old workflow asks for a Cloud Run deploy %s', async (_, values) => {
    await trigger({ 'deploy-type': 'cloudrun', ...values })

    expect(core.setFailed).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('pipeline v2'))
    expect(createWorkflowDispatch).not.toHaveBeenCalled()
  })

  it('refuses a type it does not know', async () => {
    await trigger({ 'deploy-type': 'mainframe' })

    expect(core.setFailed).toHaveBeenCalledExactlyOnceWith('Unknown deploy type: mainframe. Supported types are: ecs, lambda.')
    expect(createWorkflowDispatch).not.toHaveBeenCalled()
  })
})
