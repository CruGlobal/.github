import { describe, it, expect, beforeEach, vi } from 'vitest'

// Mock the v1 gcp module so no real Cloud Run / Secret Manager calls happen.
// DEFAULT_REGION is re-exported so src/v2/gcp.js loads under the mock, and the
// two pure error helpers the rollout wait reads stay real. The wait itself is
// covered by test/v2-cloudrun-rollout.test.js.
vi.mock('../src/gcp.js', async importOriginal => {
  const { OperationWaitExpired, isReadinessDeadline } = await importOriginal()
  return {
    DEFAULT_REGION: 'us-central1',
    OperationWaitExpired,
    isReadinessDeadline,
    accessSecret: vi.fn(),
    cloudrunGetRevision: vi.fn(),
    cloudrunGetService: vi.fn(),
    cloudrunListServices: vi.fn(),
    cloudrunListJobs: vi.fn(),
    listSecrets: vi.fn(),
    pinServiceTraffic: vi.fn(),
    runJob: vi.fn(),
    updateJob: vi.fn(),
    updateService: vi.fn()
  }
})

// No registry reads: openImage is covered by test/v2-oci.test.js. Mocked here
// so the gate tests can assert it is NOT called.
vi.mock('../src/v2/oci.js', () => ({ openImage: vi.fn() }))

// Every Google REST call, a storage upload included, gets its credentials from
// authClient. Mocked so a test can show the deploy makes no such call itself.
vi.mock('../src/v2/gcp.js', async importOriginal => ({
  ...(await importOriginal()),
  authClient: vi.fn()
}))

// Same treatment for source maps: publishSourceMaps is stubbed, while
// sourceMapsEndpoint stays real so the ROLLBAR_ENDPOINT detection path is
// exercised here too. Covered in depth by test/v2-sourcemaps.test.js.
vi.mock('../src/v2/sourcemaps.js', async importOriginal => ({
  ...(await importOriginal()),
  publishSourceMaps: vi.fn()
}))

// The two gateway phases are stubbed. Covered in depth by
// test/v2-apigateway.test.js.
vi.mock('../src/v2/apigateway.js', async importOriginal => ({
  ...(await importOriginal()),
  prepareApiConfig: vi.fn(),
  pointGateway: vi.fn()
}))

import * as gcp from '../src/gcp.js'
import { openImage } from '../src/v2/oci.js'
import { authClient } from '../src/v2/gcp.js'
import { publishSourceMaps } from '../src/v2/sourcemaps.js'
import { pointGateway, prepareApiConfig } from '../src/v2/apigateway.js'
import { deployCloudRun } from '../src/v2/deploy-cloudrun.js'

const HOST = 'us-central1-docker.pkg.dev'
const REPO = `${HOST}/cru-shared-artifacts/example-app/example-app`
const IMAGE = `${REPO}@sha256:new`
const SECRETS = [{ name: 'projects/p/secrets/DATABASE_URL' }]

function service () {
  return {
    name: 'projects/p/locations/us-central1/services/example-app-web',
    template: {
      containers: [
        {
          image: `${REPO}@sha256:old`,
          ports: [{ containerPort: 8080 }],
          env: [{ name: 'FOO', value: 'bar' }]
        },
        { name: 'datadog', image: 'gcr.io/datadoghq/agent:latest' }
      ]
    }
  }
}

function jobs () {
  return [
    { name: 'projects/p/locations/us-central1/jobs/db-migrate', template: { template: { containers: [{ image: 'old', env: [] }] } } },
    { name: 'projects/p/locations/us-central1/jobs/scheduled', template: { template: { containers: [{ image: 'old', env: [] }] } } }
  ]
}

// A service whose app container still carries IAP_SIGNIN_BUCKET, which
// Terraform set while the deploy published a sign-in page.
function serviceWithSigninBucket () {
  const svc = service()
  svc.template.containers[0].env.push({ name: 'IAP_SIGNIN_BUCKET', value: 'example-app-stage-1234-iap-signin' })
  return svc
}

const APP_URL = 'https://example-app.example.org'
const TOKEN = 'server-scope-token'

// The RUNTIME secret whose presence says this environment is wired for error
// tracking. listSecrets returns names, so the gate costs no extra call.
const SECRETS_WITH_TOKEN = [...SECRETS, { name: 'projects/p/secrets/ROLLBAR_ACCESS_TOKEN' }]

const IMAGE_HANDLE = { labels: {}, readFile: vi.fn(), readDir: vi.fn() }

const UPLOADED = { status: 'uploaded', uploaded: 3, failed: 0, skipped: 0, failures: [] }

// How a service reads: right before its update, and once the update has
// landed. Each service is read before its update, and every update is checked
// against the service, including one whose operation succeeded.
function serving (name, generation, revision) {
  return {
    name,
    generation,
    latestCreatedRevision: `${name}/revisions/${revision}`,
    latestReadyRevision: `${name}/revisions/${revision}`,
    trafficStatuses: [{ type: 'TRAFFIC_TARGET_ALLOCATION_TYPE_LATEST', revision, percent: 100 }],
    terminalCondition: { state: 'CONDITION_SUCCEEDED' },
    reconciling: false
  }
}
const readBack = async name => gcp.updateService.mock.calls.some(([updated]) => updated === name)
  ? serving(name, '2', 'new')
  : serving(name, '1', 'old')

beforeEach(() => {
  for (const fn of Object.values(gcp)) fn.mockReset?.()
  openImage.mockReset()
  openImage.mockResolvedValue(IMAGE_HANDLE)
  authClient.mockReset()
  publishSourceMaps.mockReset()
  publishSourceMaps.mockResolvedValue(UPLOADED)
  prepareApiConfig.mockReset()
  prepareApiConfig.mockResolvedValue(null)
  pointGateway.mockReset()
  gcp.accessSecret.mockResolvedValue(TOKEN)
  gcp.cloudrunGetService.mockImplementation(readBack)
  gcp.cloudrunGetRevision.mockResolvedValue({ conditions: [{ type: 'Ready', state: 'CONDITION_SUCCEEDED' }] })
})

describe('deployCloudRun digest invariant', () => {
  it('rejects a tag reference before touching infrastructure', async () => {
    await expect(
      deployCloudRun({ image: `${REPO}:candidate-10012`, runtimeProject: 'p' })
    ).rejects.toThrow(/digest-pinned/)
    expect(gcp.cloudrunListServices).not.toHaveBeenCalled()
  })

  it('requires a runtime-project', async () => {
    await expect(deployCloudRun({ image: IMAGE })).rejects.toThrow(/runtime-project is required/)
  })
})

describe('deployCloudRun orchestration', () => {
  it('runs the migrate job first, refreshes other jobs, then updates services', async () => {
    gcp.cloudrunListServices.mockResolvedValue([service()])
    gcp.cloudrunListJobs.mockResolvedValue(jobs())
    gcp.listSecrets.mockResolvedValue(SECRETS)
    gcp.runJob.mockResolvedValue({})
    gcp.updateJob.mockResolvedValue({})
    gcp.updateService.mockResolvedValue({})

    const result = await deployCloudRun({ image: IMAGE, runtimeProject: 'example-app-prod-1234' })

    // db-migrate is executed to completion, and before any service update.
    expect(gcp.runJob).toHaveBeenCalledTimes(1)
    expect(gcp.runJob).toHaveBeenCalledWith('projects/p/locations/us-central1/jobs/db-migrate')
    expect(gcp.runJob.mock.invocationCallOrder[0]).toBeLessThan(gcp.updateService.mock.invocationCallOrder[0])

    // Both jobs get their image/secrets refreshed.
    expect(gcp.updateJob).toHaveBeenCalledTimes(2)
    for (const [job] of gcp.updateJob.mock.calls) {
      expect(job.template.template.containers[0].image).toBe(IMAGE)
    }

    // Exactly the app container is rewritten; the datadog sidecar is preserved.
    expect(gcp.updateService).toHaveBeenCalledTimes(1)
    const [name, containers] = gcp.updateService.mock.calls[0]
    expect(name).toBe('projects/p/locations/us-central1/services/example-app-web')
    expect(containers[0].image).toBe(IMAGE)
    expect(containers[0].env).toEqual([
      { name: 'FOO', value: 'bar' },
      { name: 'DATABASE_URL', valueSource: { secretKeyRef: { secret: 'projects/p/secrets/DATABASE_URL', version: 'latest' } } }
    ])
    expect(containers[1]).toEqual({ name: 'datadog', image: 'gcr.io/datadoghq/agent:latest' })

    expect(result).toEqual({
      deployedImage: IMAGE,
      services: ['example-app-web'],
      // No ROLLBAR_ACCESS_TOKEN secret -> not wired for error tracking.
      sourcemaps: { status: 'skipped', uploaded: 0, failed: 0 },
      // No API_GATEWAY_GATEWAY_ID either -> no gateway.
      apig: { status: 'skipped' }
    })
  })

  it('aborts the deploy without touching services when the migrate job fails', async () => {
    gcp.cloudrunListServices.mockResolvedValue([service()])
    gcp.cloudrunListJobs.mockResolvedValue(jobs())
    gcp.listSecrets.mockResolvedValue(SECRETS)
    gcp.updateJob.mockResolvedValue({})
    gcp.runJob.mockRejectedValue(new Error('Job execution did not succeed'))

    await expect(deployCloudRun({ image: IMAGE, runtimeProject: 'p' })).rejects.toThrow(/did not succeed/)
    expect(gcp.updateService).not.toHaveBeenCalled()
  })

  it('deploys services when there is no migrate job', async () => {
    gcp.cloudrunListServices.mockResolvedValue([service()])
    gcp.cloudrunListJobs.mockResolvedValue([])
    gcp.listSecrets.mockResolvedValue(SECRETS)
    gcp.updateService.mockResolvedValue({})

    const result = await deployCloudRun({ image: IMAGE, runtimeProject: 'p' })

    expect(gcp.runJob).not.toHaveBeenCalled()
    expect(gcp.updateJob).not.toHaveBeenCalled()
    expect(gcp.updateService).toHaveBeenCalledTimes(1)
    expect(result.services).toEqual(['example-app-web'])
  })
})

describe('deployCloudRun ignores the retired IAP sign-in page', () => {
  // Images built while the deploy published the page still carry its label and
  // file, and Terraform may still set IAP_SIGNIN_BUCKET. A promote or rollback
  // of such an image has to deploy like any other.
  const OLD_IMAGE = {
    labels: { 'org.cru.iap-signin': 'signin' },
    readFile: vi.fn(async () => Buffer.from('<html>sign in</html>')),
    readDir: vi.fn()
  }

  beforeEach(() => {
    gcp.cloudrunListServices.mockResolvedValue([serviceWithSigninBucket()])
    gcp.cloudrunListJobs.mockResolvedValue([])
    gcp.listSecrets.mockResolvedValue(SECRETS)
    gcp.updateService.mockResolvedValue({})
    OLD_IMAGE.readFile.mockClear()
    openImage.mockResolvedValue(OLD_IMAGE)
  })

  it.each([
    ['a deploy', {}],
    ['a rollback', { stopRolloutOnFailure: false }]
  ])('%s succeeds and makes no registry read or storage call', async (_, args) => {
    const result = await deployCloudRun({ image: IMAGE, runtimeProject: 'p', ...args })

    expect(result).toEqual({
      deployedImage: IMAGE,
      services: ['example-app-web'],
      sourcemaps: { status: 'skipped', uploaded: 0, failed: 0 },
      apig: { status: 'skipped' }
    })
    expect(openImage).not.toHaveBeenCalled()
    expect(authClient).not.toHaveBeenCalled()
  })

  it('never reads the page out of an image it opens for source maps', async () => {
    gcp.listSecrets.mockResolvedValue(SECRETS_WITH_TOKEN)

    const result = await deployCloudRun({ image: IMAGE, runtimeProject: 'p', appUrl: APP_URL })

    expect(openImage).toHaveBeenCalledTimes(1)
    expect(publishSourceMaps).toHaveBeenCalledWith(expect.objectContaining({ oci: OLD_IMAGE }))
    expect(OLD_IMAGE.readFile).not.toHaveBeenCalled()
    expect(authClient).not.toHaveBeenCalled()
    expect(result.services).toEqual(['example-app-web'])
  })

  it('leaves IAP_SIGNIN_BUCKET on the app container for Terraform to remove', async () => {
    await deployCloudRun({ image: IMAGE, runtimeProject: 'p' })

    const [, containers] = gcp.updateService.mock.calls[0]
    expect(containers[0].env).toContainEqual({ name: 'IAP_SIGNIN_BUCKET', value: 'example-app-stage-1234-iap-signin' })
  })
})

describe('deployCloudRun api gateway config', () => {
  const PLAN = { status: 'created', gatewayId: 'gw', configId: 'cfg-111111111111', previousConfigId: 'cfg-000000000000' }

  beforeEach(() => {
    gcp.cloudrunListServices.mockResolvedValue([service()])
    gcp.cloudrunListJobs.mockResolvedValue(jobs())
    gcp.listSecrets.mockResolvedValue(SECRETS)
    gcp.runJob.mockResolvedValue({})
    gcp.updateJob.mockResolvedValue({})
    gcp.updateService.mockResolvedValue({})
    prepareApiConfig.mockResolvedValue(PLAN)
    pointGateway.mockResolvedValue({ ...PLAN, deletedConfigIds: [] })
  })

  it('prepares the config before anything changes, and points the gateway after the rollout', async () => {
    const result = await deployCloudRun({ image: IMAGE, runtimeProject: 'p' })

    expect(prepareApiConfig).toHaveBeenCalledWith(expect.objectContaining({
      image: IMAGE,
      services: [service()],
      repo: REPO,
      runtimeProject: 'p'
    }))
    const prepared = prepareApiConfig.mock.invocationCallOrder[0]
    expect(prepared).toBeLessThan(gcp.updateJob.mock.invocationCallOrder[0])
    expect(pointGateway).toHaveBeenCalledWith(PLAN)
    expect(pointGateway.mock.invocationCallOrder[0]).toBeGreaterThan(gcp.updateService.mock.invocationCallOrder[0])
    expect(result.apig).toEqual({ ...PLAN, deletedConfigIds: [] })
  })

  it('fails with nothing changed when the config cannot be prepared', async () => {
    prepareApiConfig.mockRejectedValue(new Error('API gateway spec has unresolved placeholder(s): OAUTH_ISSUER.'))

    await expect(deployCloudRun({ image: IMAGE, runtimeProject: 'p' })).rejects.toThrow(/OAUTH_ISSUER/)
    expect(gcp.updateJob).not.toHaveBeenCalled()
    expect(gcp.runJob).not.toHaveBeenCalled()
    expect(gcp.updateService).not.toHaveBeenCalled()
  })

  it('fails, saying the services moved, when the gateway cannot be pointed', async () => {
    pointGateway.mockRejectedValue(new Error('gateway gw update failed: boom'))

    await expect(deployCloudRun({ image: IMAGE, runtimeProject: 'p' })).rejects.toThrow(
      'The services run the new image, but api gateway gw is not confirmed on cfg-111111111111 (it served cfg-000000000000 before): gateway gw update failed: boom'
    )
    expect(gcp.updateService).toHaveBeenCalledTimes(1)
  })

  describe('on a rollback', () => {
    it('rolls the services back and leaves the gateway when the config cannot be prepared', async () => {
      prepareApiConfig.mockRejectedValue(new Error('no org.cru.api-gateway label'))

      const result = await deployCloudRun({ image: IMAGE, runtimeProject: 'p', stopRolloutOnFailure: false })

      expect(gcp.updateService).toHaveBeenCalledTimes(1)
      expect(pointGateway).not.toHaveBeenCalled()
      expect(result.apig).toEqual({ status: 'left' })
    })

    it('prepares the config only after the services are back', async () => {
      await deployCloudRun({ image: IMAGE, runtimeProject: 'p', stopRolloutOnFailure: false })

      expect(prepareApiConfig.mock.invocationCallOrder[0]).toBeGreaterThan(gcp.updateService.mock.invocationCallOrder[0])
      expect(pointGateway).toHaveBeenCalledWith(PLAN)
    })

    it('only warns when the gateway cannot be pointed', async () => {
      pointGateway.mockRejectedValue(new Error('boom'))

      const result = await deployCloudRun({ image: IMAGE, runtimeProject: 'p', stopRolloutOnFailure: false })

      expect(result.apig).toEqual({ status: 'left', gatewayId: 'gw', configId: 'cfg-000000000000' })
    })
  })
})

describe('deployCloudRun ignores version (Terraform owns Cloud Run env)', () => {
  beforeEach(() => {
    gcp.listSecrets.mockResolvedValue(SECRETS)
    gcp.updateService.mockResolvedValue({})
    gcp.updateJob.mockResolvedValue({})
    gcp.runJob.mockResolvedValue({})
  })

  // Unlike ECS (task_definition wholly ignored by Terraform), the Cloud Run
  // service's app-container env is Terraform-managed with ignore_changes on
  // the image only -- an injected DD_VERSION would drift on every plan and be
  // removed by every apply. Version telemetry rides the deployment events.
  it('never injects DD_VERSION, even when version is set', async () => {
    gcp.cloudrunListServices.mockResolvedValue([service()])
    gcp.cloudrunListJobs.mockResolvedValue(jobs())

    await deployCloudRun({ image: IMAGE, runtimeProject: 'p', version: 'release-2026-07-23-10057' })

    const [, containers] = gcp.updateService.mock.calls[0]
    expect(containers[0].env.some(e => e.name === 'DD_VERSION')).toBe(false)
    // datadog sidecar is not the app container -> unchanged
    expect(containers[1]).toEqual({ name: 'datadog', image: 'gcr.io/datadoghq/agent:latest' })
    for (const [job] of gcp.updateJob.mock.calls) {
      expect(job.template.template.containers[0].env.some(e => e.name === 'DD_VERSION')).toBe(false)
    }
  })

  it('preserves a pre-existing DD_VERSION env entry untouched (it belongs to Terraform)', async () => {
    const svc = service()
    svc.template.containers[0].env = [{ name: 'DD_VERSION', value: 'tf-owned' }, { name: 'FOO', value: 'bar' }]
    gcp.cloudrunListServices.mockResolvedValue([svc])
    gcp.cloudrunListJobs.mockResolvedValue([])

    await deployCloudRun({ image: IMAGE, runtimeProject: 'p', version: 'release-new' })

    const [, containers] = gcp.updateService.mock.calls[0]
    expect(containers[0].env).toContainEqual({ name: 'DD_VERSION', value: 'tf-owned' })
    expect(containers[0].env).toContainEqual({ name: 'FOO', value: 'bar' })
  })
})

describe('deployCloudRun uploads browser source maps', () => {
  // A service whose app container names a non-default ingestion endpoint.
  function serviceWithEndpoint (endpoint) {
    const svc = service()
    svc.template.containers[0].env.push({ name: 'ROLLBAR_ENDPOINT', value: endpoint })
    return svc
  }

  beforeEach(() => {
    gcp.cloudrunListServices.mockResolvedValue([service()])
    gcp.cloudrunListJobs.mockResolvedValue(jobs())
    gcp.listSecrets.mockResolvedValue(SECRETS_WITH_TOKEN)
    gcp.runJob.mockResolvedValue({})
    gcp.updateJob.mockResolvedValue({})
    gcp.updateService.mockResolvedValue({})
  })

  it('does nothing — and reads nothing — when the environment has no token secret', async () => {
    // The gate is cheapest-first on purpose: listSecrets already told us the
    // secret NAMES, so an app with no error tracking pays no call at all.
    gcp.listSecrets.mockResolvedValue(SECRETS)

    const result = await deployCloudRun({ image: IMAGE, runtimeProject: 'p', appUrl: APP_URL })

    expect(gcp.accessSecret).not.toHaveBeenCalled()
    expect(openImage).not.toHaveBeenCalled()
    expect(publishSourceMaps).not.toHaveBeenCalled()
    expect(result.sourcemaps).toEqual({ status: 'skipped', uploaded: 0, failed: 0 })
  })

  it('reads labels but no directory when the image carries no source-map label', async () => {
    // publishSourceMaps owns the label gate; what matters here is that the
    // handle is opened (config blob = labels) and nothing pulls a layer.
    publishSourceMaps.mockResolvedValue({ status: 'skipped', uploaded: 0, failed: 0, reason: 'no-label' })

    const result = await deployCloudRun({ image: IMAGE, runtimeProject: 'p', appUrl: APP_URL })

    expect(openImage).toHaveBeenCalledTimes(1)
    expect(IMAGE_HANDLE.readDir).not.toHaveBeenCalled()
    expect(result.sourcemaps.status).toBe('skipped')
  })

  it('uploads with the environment token, app URL and shared image handle', async () => {
    const result = await deployCloudRun({ image: IMAGE, runtimeProject: 'example-app-prod-1234', appUrl: APP_URL })

    expect(gcp.accessSecret).toHaveBeenCalledWith('example-app-prod-1234', 'ROLLBAR_ACCESS_TOKEN')
    expect(publishSourceMaps).toHaveBeenCalledWith({
      oci: IMAGE_HANDLE,
      appUrl: APP_URL,
      token: TOKEN,
      endpoint: 'https://flightdeck.cru.org/api/1/sourcemap'
    })
    expect(result.sourcemaps).toEqual(UPLOADED)
  })

  it('honours the app container ROLLBAR_ENDPOINT origin', async () => {
    gcp.cloudrunListServices.mockResolvedValue([serviceWithEndpoint('https://errors.example.org/api/1/item')])

    await deployCloudRun({ image: IMAGE, runtimeProject: 'p', appUrl: APP_URL })

    expect(publishSourceMaps.mock.calls[0][0].endpoint).toBe('https://errors.example.org/api/1/sourcemap')
  })

  it('uploads AFTER the migration job and BEFORE the first service update', async () => {
    await deployCloudRun({ image: IMAGE, runtimeProject: 'p', appUrl: APP_URL })

    // Load bearing. Occurrences that arrive before their maps land are never
    // re-processed, so a new revision's first seconds of errors would stay
    // unresolved forever if this ran last. Migrations still go first: a failed
    // migration must upload nothing at all.
    expect(gcp.runJob.mock.invocationCallOrder[0])
      .toBeLessThan(publishSourceMaps.mock.invocationCallOrder[0])
    expect(publishSourceMaps.mock.invocationCallOrder[0])
      .toBeLessThan(gcp.updateService.mock.invocationCallOrder[0])
  })

  it('uploads nothing when the migration job fails', async () => {
    gcp.runJob.mockRejectedValue(new Error('Job execution did not succeed'))

    await expect(deployCloudRun({ image: IMAGE, runtimeProject: 'p', appUrl: APP_URL }))
      .rejects.toThrow(/did not succeed/)
    expect(publishSourceMaps).not.toHaveBeenCalled()
  })

  it('does not fail the deploy when the upload throws', async () => {
    publishSourceMaps.mockRejectedValue(new Error('registry unreachable'))

    const result = await deployCloudRun({ image: IMAGE, runtimeProject: 'p', appUrl: APP_URL })

    expect(result.deployedImage).toBe(IMAGE)
    expect(result.services).toEqual(['example-app-web'])
    expect(gcp.updateService).toHaveBeenCalledTimes(1)
    expect(result.sourcemaps).toEqual({ status: 'failed', uploaded: 0, failed: 0 })
  })

  it('does not fail the deploy when the token cannot be read', async () => {
    gcp.accessSecret.mockRejectedValue(new Error('7 PERMISSION_DENIED'))

    const result = await deployCloudRun({ image: IMAGE, runtimeProject: 'p', appUrl: APP_URL })

    expect(result.services).toEqual(['example-app-web'])
    expect(result.sourcemaps.status).toBe('failed')
    expect(publishSourceMaps).not.toHaveBeenCalled()
  })

  it('skips silently when the secret exists but has no value', async () => {
    gcp.accessSecret.mockResolvedValue(null)

    const result = await deployCloudRun({ image: IMAGE, runtimeProject: 'p', appUrl: APP_URL })

    expect(publishSourceMaps).not.toHaveBeenCalled()
    expect(result.sourcemaps).toEqual({ status: 'skipped', uploaded: 0, failed: 0 })
  })

  it('opens the image ONCE and shares the handle with the gateway spec read', async () => {
    const plan = { status: 'created', gatewayId: 'gw', configId: 'cfg-111111111111', previousConfigId: 'cfg-000000000000' }
    prepareApiConfig.mockImplementation(async ({ oci }) => {
      expect(await oci()).toBe(IMAGE_HANDLE)
      return plan
    })
    pointGateway.mockResolvedValue({ ...plan, deletedConfigIds: [] })

    await deployCloudRun({ image: IMAGE, runtimeProject: 'p', appUrl: APP_URL })

    // One handle, so one set of layer fetches for both readers.
    expect(openImage).toHaveBeenCalledTimes(1)
    expect(prepareApiConfig).toHaveBeenCalledTimes(1)
    expect(publishSourceMaps).toHaveBeenCalledWith(expect.objectContaining({ oci: IMAGE_HANDLE }))
  })
})
