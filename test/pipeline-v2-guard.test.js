import { describe, it, expect, beforeEach, vi } from 'vitest'

const { appInfoPipelineVersion } = vi.hoisted(() => ({
  appInfoPipelineVersion: vi.fn()
}))
vi.mock('../src/aws.js', () => ({
  appInfoPipelineVersion,
  ecrGetImageDigest: vi.fn(),
  ssmParameters: vi.fn()
}))

import { assertNotPipelineV2, pipelineV2Environment } from '../src/ecs-config.js'

beforeEach(() => {
  appInfoPipelineVersion.mockReset()
})

describe('pipelineV2Environment', () => {
  it.each([
    ['production', 'production'],
    ['prod', 'production'],
    ['staging', 'staging'],
    ['stage', 'staging']
  ])('maps %s -> %s', (environment, expected) => {
    expect(pipelineV2Environment(environment)).toBe(expected)
  })

  it.each(['lab', 'development', 'dev', 'integration'])('does not check %s', environment => {
    expect(pipelineV2Environment(environment)).toBeNull()
  })
})

describe('assertNotPipelineV2', () => {
  it.each([
    ['production', 'production'],
    ['prod', 'production'],
    ['staging', 'staging'],
    ['stage', 'staging']
  ])('refuses an app on pipeline v2 in %s', async (environment, appInfoEnvironment) => {
    appInfoPipelineVersion.mockResolvedValue('2')
    await expect(assertNotPipelineV2('example-app', environment))
      .rejects.toThrow(`example-app deploys through pipeline v2 in ${appInfoEnvironment}`)
    expect(appInfoPipelineVersion).toHaveBeenCalledWith('example-app', appInfoEnvironment)
  })

  it.each([
    ['no PipelineVersion', undefined],
    ['another PipelineVersion', '1']
  ])('lets an app with %s deploy', async (_, version) => {
    appInfoPipelineVersion.mockResolvedValue(version)
    await expect(assertNotPipelineV2('example-app', 'production')).resolves.toBeUndefined()
  })

  it('does not read app info for an environment pipeline v2 never deploys', async () => {
    await expect(assertNotPipelineV2('example-app', 'lab')).resolves.toBeUndefined()
    expect(appInfoPipelineVersion).not.toHaveBeenCalled()
  })

  it('stops the deploy when app info cannot be read', async () => {
    appInfoPipelineVersion.mockRejectedValue(new Error('AccessDeniedException'))
    await expect(assertNotPipelineV2('example-app', 'production'))
      .rejects.toThrow(/Could not read the CruApplicationInfo row for example-app \(production\).*AccessDeniedException.*Nothing was deployed/)
  })
})
