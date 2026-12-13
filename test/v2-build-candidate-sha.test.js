import { describe, it, expect, afterAll } from 'vitest'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { loadYaml, findStep, runShellStep, removeFakes, root } from './support/workflow-steps.js'

// build-candidate's `sha` input: the setup step that settles the commit to
// build, and that every build step uses that commit and no other.

afterAll(removeFakes)

const FILE = '.github/workflows/build-candidate.yml'
const workflow = loadYaml(FILE)
const BUILD_JOBS = ['build-cloudrun', 'build-ecs', 'build-lambda']
const RESOLVE = 'Resolve the commit to build'
const HEAD = 'a'.repeat(40)
const OLDER = 'b'.repeat(40)

const resolve = ({ sha = '', hotfix = '', ...options } = {}) => runShellStep(findStep(workflow, 'setup', RESOLVE), {
  context: { 'github.token': 'token', 'inputs.sha': sha, 'steps.ref.outputs.hotfix': hotfix },
  runnerEnv: { GITHUB_SHA: HEAD, GITHUB_REPOSITORY: 'example-org/example-app' },
  ...options
})

describe('build-candidate sha input', () => {
  it('is optional and empty by default, so a caller without it builds as before', () => {
    const input = workflow.on.workflow_call.inputs.sha
    expect(input.required).toBe(false)
    expect(input.default).toBe('')
    expect(input.type).toBe('string')
  })

  it('builds the triggering commit, and asks GitHub nothing, when no sha is given', async () => {
    const result = await resolve()
    expect(result.status).toBe(0)
    expect(result.outputs).toEqual({ sha: HEAD })
    expect(result.comparePath).toBeNull()
  })

  it('asks GitHub nothing when the sha is the triggering commit', async () => {
    const result = await resolve({ sha: HEAD, ghCompareFails: true })
    expect(result.status).toBe(0)
    expect(result.outputs).toEqual({ sha: HEAD })
    expect(result.comparePath).toBeNull()
  })

  it.each(['ahead', 'identical'])('builds an older commit the triggering commit holds (%s)', async (status) => {
    const result = await resolve({ sha: OLDER, ghCompare: { status } })
    expect(result.status).toBe(0)
    expect(result.outputs).toEqual({ sha: OLDER })
    expect(result.comparePath).toBe(`repos/example-org/example-app/compare/${OLDER}...${HEAD}?per_page=1`)
    expect(result.stdout).toContain(`::notice title=Build Candidate::building ${OLDER}, a commit before ${HEAD} on the default branch.`)
  })

  it.each(['behind', 'diverged'])('refuses a commit that is not on the triggering commit\'s history (%s)', async (status) => {
    const result = await resolve({ sha: OLDER, ghCompare: { status } })
    expect(result.status).toBe(1)
    expect(result.outputs).toEqual({})
    expect(result.stdout).toContain(`candidates build from the default branch only -- ${OLDER} is not on the history of ${HEAD}`)
  })

  it.each([
    ['fails', { ghCompareFails: true }],
    ['answers an error body', { ghCompare: { message: 'Not Found', status: '404' } }],
    ['answers nothing', { ghCompare: '' }],
    ['answers something that is not JSON', { ghCompare: '<html>' }],
    ['answers no status', { ghCompare: {} }]
  ])('refuses when the comparison %s', async (_name, options) => {
    const result = await resolve({ sha: OLDER, ...options })
    expect(result.status).toBe(1)
    expect(result.outputs).toEqual({})
    expect(result.stdout).toContain(`could not check that ${OLDER} is on the history of ${HEAD}`)
  })

  it.each(['main', 'abc1234', `${OLDER}x`, OLDER.toUpperCase(), `${OLDER}/../../pulls`, `${OLDER} `, '$(id)'])('refuses %j before it reaches a URL', async (sha) => {
    const result = await resolve({ sha, ghCompare: { status: 'ahead' } })
    expect(result.status).toBe(1)
    expect(result.outputs).toEqual({})
    expect(result.comparePath).toBeNull()
    expect(result.stdout).toContain('the sha input is not a 40-character commit sha')
  })

  it('refuses any other commit on a hotfix branch', async () => {
    const result = await resolve({ sha: OLDER, hotfix: 'true', ghCompare: { status: 'ahead' } })
    expect(result.status).toBe(1)
    expect(result.outputs).toEqual({})
    expect(result.comparePath).toBeNull()
    expect(result.stdout).toContain('a hotfix branch builds its own head only')
    // Its own head is still fine.
    expect((await resolve({ sha: HEAD, hotfix: 'true' })).outputs).toEqual({ sha: HEAD })
  })

  it('settles the commit before the hotfix check and hands it to the build jobs', () => {
    const steps = workflow.jobs.setup.steps.map((step) => step.name)
    expect(steps.indexOf(RESOLVE)).toBeGreaterThan(steps.indexOf('Assert the calling ref is the default branch'))
    expect(steps.indexOf(RESOLVE)).toBeLessThan(steps.indexOf('Checkout Cru Actions & Workflows (hotfix check)'))
    expect(workflow.jobs.setup.outputs.sha).toBe('${{ steps.commit.outputs.sha }}')
    expect(findStep(workflow, 'setup', RESOLVE).step.id).toBe('commit')
    expect(workflow.on.workflow_call.outputs.sha.value).toBe('${{ jobs.setup.outputs.sha }}')
  })

  it.each(BUILD_JOBS)('%s checks out, tags and resolves the settled commit only', (id) => {
    const job = workflow.jobs[id]
    const text = JSON.stringify(job)
    // No step reads the triggering commit: one that did would build or tag
    // a different commit from the one the caller's check picked.
    expect(text).not.toContain('github.sha')
    expect(text).not.toContain('GITHUB_SHA')

    const SHA = '${{ needs.setup.outputs.sha }}'
    const step = (name) => findStep(workflow, id, name).step
    expect(step('No-change guard (resolve existing sha)').with.tag).toBe(`sha-${SHA}`)
    expect(step('Checkout project').with.ref).toBe(SHA)
    expect(step('Resolve pushed digest').with.tag).toBe(`sha-${SHA}`)
    expect(step('Reuse existing candidate').env.BUILD_SHA).toBe(SHA)
    const args = step('Run build.sh').env.DOCKER_ARGS
    expect(args).toContain(`--build-arg GIT_SHA=${SHA}`)
    expect(args).toContain(`:sha-${SHA}\n`)
  })

  it('reads the triggering commit only in setup', () => {
    const text = readFileSync(path.join(root, FILE), 'utf8')
    const [setup, builds] = text.split('\n  build-cloudrun:\n')
    expect(setup).toContain('github.sha')
    expect(builds).not.toMatch(/github\.sha|GITHUB_SHA/)
  })
})
