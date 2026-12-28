import { describe, it, expect, afterAll } from 'vitest'
import { loadYaml, findStep, runShellStep, removeFakes } from './support/workflow-steps.js'

// A failed candidate build is announced in the app's Slack channel, which
// app-info holds on the app's rows. These run the real lookup and post steps
// under bash (see support/workflow-steps.js). The rules they pin: an app that
// runs only on stage has no production row and is still told, an app with a
// production row is answered by that row alone, and nothing here can fail.

afterAll(removeFakes)

const workflow = loadYaml('.github/workflows/notify-build-failure.yml')
const PROJECT = 'example-app'
const RUN_URL = 'https://github.com/example-org/example-app/actions/runs/9001'
const NOT_ANNOUNCED = '::warning title=Build failure not announced::'

const row = (channel) => ({ Item: { Project: { S: PROJECT }, ...(channel ? { SlackChannel: { S: channel } } : {}) } })

const lookup = (awsByEnvironment) => runShellStep(findStep(workflow, 'notify', "Look up the app's Slack channel"), {
  context: { 'inputs.project-name': PROJECT },
  awsByEnvironment
})

const post = (channel) => runShellStep(findStep(workflow, 'notify', 'Notify Slack'), {
  context: {
    'steps.app-info.outputs.slack-channel': channel,
    'secrets.slack-bot-token': 'xoxb-test',
    'inputs.project-name': PROJECT,
    'inputs.run-url': RUN_URL
  }
})

const read = (environment) => ({ table: 'CruApplicationInfo', key: { Project: { S: PROJECT }, Environment: { S: environment } } })

describe("Look up the app's Slack channel", () => {
  it.each([
    ['the production row when the app has both', { production: row('C0000000001'), staging: row('C0000000002') }, 'C0000000001'],
    ['the production row when it is the only one', { production: row('C0000000001') }, 'C0000000001'],
    ['the staging row when the app runs only on stage', { staging: row('C0000000002') }, 'C0000000002'],
    ['nothing when the production row names no channel, whatever staging says', { production: row(), staging: row('C0000000002') }, ''],
    ['nothing when a stage-only app names no channel', { staging: row() }, '']
  ])('uses %s', async (_label, rows, channel) => {
    const result = await lookup(rows)
    expect(result.status, result.stdout + result.stderr).toBe(0)
    expect(result.outputs).toEqual({ 'slack-channel': channel })
    expect(result.stdout).not.toContain('::warning')
  })

  it('reads the staging row only when there is no production row', async () => {
    expect((await lookup({ production: row(), staging: row('C0000000002') })).getItems).toEqual([read('production')])
    expect((await lookup({ staging: row('C0000000002') })).getItems).toEqual([read('production'), read('staging')])
  })

  it('warns when the app has neither row', async () => {
    const result = await lookup({})
    expect(result.status, result.stderr).toBe(0)
    expect(result.outputs).toEqual({})
    expect(result.stdout).toContain(`${NOT_ANNOUNCED}no CruApplicationInfo row for project 'example-app' (production or staging)`)
  })

  // A failed read is not a missing row: the production row may name another
  // channel, so staging's is not used in its place.
  it.each([
    ['production', { production: 'FAIL', staging: row('C0000000002') }],
    ['staging', { staging: 'FAIL' }]
  ])('warns, and names no channel, when the %s row could not be read', async (environment, rows) => {
    const result = await lookup(rows)
    expect(result.status, result.stderr).toBe(0)
    expect(result.outputs).toEqual({})
    expect(result.stdout).toContain(`${NOT_ANNOUNCED}could not read the CruApplicationInfo row for project 'example-app' (${environment})`)
  })
})

describe('Notify Slack', () => {
  it('posts the failed build to the channel the lookup found', async () => {
    const { outputs } = await lookup({ staging: row('C0000000002') })
    const result = await post(outputs['slack-channel'])
    expect(result.status, result.stderr).toBe(0)
    expect(result.slack).toEqual({
      channel: 'C0000000002',
      text: `:x: *example-app candidate build FAILED*\n${RUN_URL}`
    })
  })

  it('posts nothing with no channel', async () => {
    const result = await post('')
    expect(result.status, result.stderr).toBe(0)
    expect(result.slack).toBeNull()
  })
})
