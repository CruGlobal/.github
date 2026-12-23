import { describe, it, expect, afterAll } from 'vitest'
import { evaluateCondition, loadYaml, findStep, runShellStep, removeFakes } from './support/workflow-steps.js'
import { sharedRegistryImage } from '../src/v2/gcp.js'

// Stage-less apps (RcMode "verify"): the candidate image is checked instead
// of deployed to stage. These pin what differs between the providers: which
// job runs, whose identity reads the image, and where a Cloud Run app's
// Google project comes from. The lookup steps run under bash with a fake aws.

afterAll(removeFakes)

const candidate = loadYaml('.github/workflows/deploy-candidate.yml')
const promote = loadYaml('.github/workflows/promote.yml')

const evaluate = (expression, outputs) => evaluateCondition(expression, (name) => {
  if (!(name in outputs)) throw new Error(`test does not know ${name}`)
  return outputs[name]
})
const lookupOutputs = (provider, rcMode) => ({ 'needs.lookup.outputs.provider': provider, 'needs.lookup.outputs.rc-mode': rcMode })

describe('which candidate job runs', () => {
  it.each([
    ['gcp', 'deploy', 'deploy-candidate-gcp'],
    ['aws', 'deploy', 'deploy-candidate-aws'],
    ['gcp', 'verify', 'verify-candidate'],
    ['aws', 'verify', 'verify-candidate']
  ])('%s %s runs only %s', (provider, rcMode, expected) => {
    const running = Object.entries(candidate.jobs)
      .filter(([id]) => id !== 'lookup')
      .filter(([, job]) => evaluate(job.if, lookupOutputs(provider, rcMode)))
      .map(([id]) => id)
    expect(running).toEqual([expected])
  })
})

const CONTEXT = { 'inputs.project-name': 'example-app' }
const COMMAND = ['/app/server', '--version']
const stagingRow = {
  Provider: { S: 'gcp' },
  Type: { S: 'cloudrun' },
  PipelineVersion: { S: '2' },
  RcMode: { S: 'verify' },
  VerifyCommand: { L: COMMAND.map((S) => ({ S })) }
}
const productionRow = { Provider: { S: 'gcp' }, Type: { S: 'cloudrun' }, PipelineVersion: { S: '2' }, ProjectId: { S: 'example-app-prod-0000' } }

describe('deploy-candidate lookup of a stage-less Cloud Run app', () => {
  const lookup = (awsByEnvironment) => runShellStep(findStep(candidate, 'lookup', 'Look up app info'), { context: CONTEXT, awsByEnvironment })

  it('takes the Google project from the production row', async () => {
    const result = await lookup({ staging: { Item: stagingRow }, production: { Item: productionRow } })
    expect(result.status, result.stdout + result.stderr).toBe(0)
    expect(result.outputs).toMatchObject({ provider: 'gcp', type: 'cloudrun', 'rc-mode': 'verify', 'project-id': 'example-app-prod-0000' })
    expect(JSON.parse(result.outputs['verify-command'])).toEqual(COMMAND)
  })

  it('uses production\'s project even when the staging row names one', async () => {
    const result = await lookup({ staging: { Item: { ...stagingRow, ProjectId: { S: 'some-other-project' } } }, production: { Item: productionRow } })
    expect(result.outputs['project-id']).toBe('example-app-prod-0000')
  })

  it.each([
    ['has no production row', {}, 'is missing or has no ProjectId'],
    ['has a production row with no project', { Item: { ...productionRow, ProjectId: undefined } }, 'is missing or has no ProjectId'],
    ['cannot be read', 'FAIL', "could not read example-app's CruApplicationInfo row for 'production'"]
  ])('stops, handing on nothing, when it %s', async (_what, production, says) => {
    const result = await lookup({ staging: { Item: stagingRow }, production })
    expect(result.status).not.toBe(0)
    expect(result.stdout).toMatch(/^::error::.*Nothing was verified\.$/m)
    expect(result.stdout).toContain(says)
    expect(result.outputs).toEqual({})
  })

  it('still needs a verify command', async () => {
    const result = await lookup({ staging: { Item: { ...stagingRow, VerifyCommand: undefined } }, production: { Item: productionRow } })
    expect(result.status).not.toBe(0)
    expect(result.stdout).toContain("example-app has RcMode 'verify' but no VerifyCommand")
  })

  // An app with a stage environment is looked up as before: its own row's
  // project, and no second read that could fail its deploy.
  it('does not read production for an app that has a stage environment', async () => {
    const row = { ...productionRow, ProjectId: { S: 'example-app-stage-0000' } }
    const result = await lookup({ staging: { Item: row }, production: 'FAIL' })
    expect(result.status, result.stdout + result.stderr).toBe(0)
    expect(result.outputs).toMatchObject({ 'rc-mode': 'deploy', 'project-id': 'example-app-stage-0000' })
  })
})

describe('verify-candidate sign-in', () => {
  const { steps } = candidate.jobs['verify-candidate']
  const step = (name) => findStep(candidate, 'verify-candidate', name).step
  const at = (name) => steps.findIndex((s) => s.name === name)

  it('reads a Cloud Run image as the deploy identity of the project the lookup chose', () => {
    expect(step('Configure GCP credentials').if).toBe("needs.lookup.outputs.provider == 'gcp'")
    expect(step('Configure GCP credentials').with).toEqual({
      workload_identity_provider: '${{ vars.GCP_WORKLOAD_IDENTITY_PROVIDER }}',
      service_account: 'cru-deploy@${{ needs.lookup.outputs.project-id }}.iam.gserviceaccount.com',
      token_format: 'access_token'
    })
    expect(at('Configure GCP credentials')).toBeLessThan(at('Resolve candidate image'))
  })

  // The login has to use the token the sign-in made, on the host the image is
  // really on. Either one wrong is a pull that fails only on a real run.
  it('logs in to the shared registry with the token from that sign-in', () => {
    const { id } = step('Configure GCP credentials')
    expect(id).toBeTruthy()
    expect(step('Login to Artifact Registry').with).toEqual({
      registry: sharedRegistryImage('example-app').split('/')[0],
      username: 'oauth2accesstoken',
      password: `\${{ steps.${id}.outputs.access_token }}`
    })
  })

  it('resolves the tag for the app\'s own type, and pulls and checks the digest that came back', () => {
    const resolve = step('Resolve candidate image')
    expect(resolve.with).toEqual({
      type: '${{ needs.lookup.outputs.type }}',
      'project-name': '${{ inputs.project-name }}',
      mode: 'tag',
      tag: '${{ inputs.tag }}'
    })
    const image = `\${{ steps.${resolve.id}.outputs.image }}`
    expect(step('Pull the candidate image').env.IMAGE).toBe(image)
    expect(step('Pull the candidate image').run.trim()).toBe('docker pull --quiet "$IMAGE"')
    expect(step('Verify the candidate image').env.IMAGE).toBe(image)
  })

  it('logs in to the one registry the image is in, before pulling it', () => {
    const logins = { aws: 'Login to Amazon ECR', gcp: 'Login to Artifact Registry' }
    for (const provider of ['aws', 'gcp']) {
      const run = Object.values(logins).filter((name) => evaluate(step(name).if, { ...lookupOutputs(provider, 'verify'), 'steps.noop.outputs.skip': 'false' }))
      expect(run).toEqual([logins[provider]])
      expect(at(logins[provider])).toBeLessThan(at('Pull the candidate image'))
      expect(evaluate(step(logins[provider]).if, { ...lookupOutputs(provider, 'verify'), 'steps.noop.outputs.skip': 'true' })).toBe(false)
    }
  })

  it('gives the verify command no credentials', () => {
    const { env, run } = step('Verify the candidate image')
    expect(Object.keys(env).sort()).toEqual(['IMAGE', 'TAG', 'VERIFY_COMMAND'])
    // The whole command, with its continued lines joined: a flag that hands
    // the container an env, a mount or a docker config changes it, whichever
    // line the flag is on.
    const commands = run.replace(/\\\n\s*/g, '').split('\n').map((line) => line.trim()).filter((line) => line.includes('docker '))
    expect(commands).toEqual([
      'timeout --signal=TERM --kill-after=10s 120s docker run --rm --entrypoint "$entrypoint" "$IMAGE" "${args[@]}" || status=$?'
    ])
  })
})

describe('promote of a stage-less Cloud Run app', () => {
  it('is accepted by the release-candidate lookup', async () => {
    const result = await runShellStep(findStep(promote, 'lookup', 'Look up app info (release-candidate)'), { context: CONTEXT, aws: { Item: stagingRow } })
    expect(result.status, result.stdout + result.stderr).toBe(0)
    expect(result.outputs).toMatchObject({ provider: 'gcp', 'rc-mode': 'verify', 'project-id': '' })
  })

  it.each([
    ['verify', '', 'app-prod', 'app-prod'],
    ['deploy', 'app-stage', 'app-prod', 'app-stage'],
    // An AWS app names no Google project, whichever mode it uses.
    ['verify', '', '', '']
  ])('in %s mode reads the candidate with the right project', (mode, rc, prod, expected) => {
    expect(evaluate(promote.jobs.lookup.outputs['rc-project-id'], {
      'steps.app-info-rc.outputs.rc-mode': mode,
      'steps.app-info-rc.outputs.project-id': rc,
      'steps.app-info-prod.outputs.project-id': prod
    })).toBe(expected)
  })

  it.each([
    ['verify', { mode: 'tag', environment: '', tag: 'candidate-2026-10-21-10150' }],
    ['deploy', { mode: 'environment', environment: 'release-candidate', tag: '' }]
  ])('in %s mode resolves the candidate from the right place', (mode, expected) => {
    const { step } = findStep(promote, 'promote-gcp', 'Resolve release-candidate image')
    const outputs = { ...lookupOutputs('gcp', mode), 'steps.ledger-candidate.outputs.revision': mode === 'verify' ? 'candidate-2026-10-21-10150' : '' }
    expect(Object.fromEntries(Object.keys(expected).map((input) => [input, evaluate(step.with[input], outputs)]))).toEqual(expected)
  })

  it('reads the candidate as the deploy identity of the project the lookup chose', () => {
    expect(findStep(promote, 'promote-gcp', 'Configure GCP credentials (release-candidate SA)').step.with).toEqual({
      workload_identity_provider: '${{ vars.GCP_WORKLOAD_IDENTITY_PROVIDER }}',
      service_account: 'cru-deploy@${{ needs.lookup.outputs.rc-project-id }}.iam.gserviceaccount.com'
    })
  })

  // For a stage-less app the first sign-in is already the production
  // project's identity, so what keeps production safe until the digest is
  // checked is this order, not a missing credential.
  it('checks the account and then the digest before a release is named or deployed', () => {
    const names = promote.jobs['promote-gcp'].steps.map((step) => step.name)
    const order = ['Authorize the account that started this attempt', 'Configure GCP credentials (release-candidate SA)', 'Resolve candidate from ledger (stage-less)', 'Resolve release-candidate image', 'Confirm candidate digest is unchanged (stage-less)', 'Determine release number from candidate', 'Configure GCP credentials (production SA)', 'Deploy to production']
    const positions = order.map((name) => names.indexOf(name))
    expect(positions).not.toContain(-1)
    expect(positions).toEqual([...positions].sort((a, b) => a - b))
  })
})
