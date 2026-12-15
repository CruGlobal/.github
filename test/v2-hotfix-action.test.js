import { describe, it, expect, beforeAll, beforeEach, afterAll, afterEach, vi } from 'vitest'
import { chmodSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { GitFixture, NEWER_RELEASE, PIPELINE, PROJECT, RELEASE, fakeLedger, isolateGitConfig, ledgerRow, standardApp } from './support/git-fixture.js'

// The hotfix action's four modes, through run(): which inputs each reads,
// what it outputs, and how it fails. @actions/core and @actions/github are
// mocked; git runs for real against the fixtures in support/git-fixture.js.

const { core, inputs, outputs, summary, octokit } = vi.hoisted(() => {
  const summary = { text: '', addRaw: null, write: null }
  summary.addRaw = (text) => { summary.text += text; return summary }
  summary.write = async () => summary
  return {
    core: { notice: vi.fn(), warning: vi.fn(), info: vi.fn(), error: vi.fn(), setFailed: vi.fn(), exportVariable: vi.fn(), setSecret: vi.fn() },
    inputs: {},
    outputs: {},
    summary,
    octokit: { current: null }
  }
})

vi.mock('@actions/core', () => ({
  getInput: (name) => inputs[name] ?? '',
  setOutput: (name, value) => { outputs[name] = value },
  notice: core.notice,
  warning: core.warning,
  info: core.info,
  error: core.error,
  setFailed: core.setFailed,
  exportVariable: core.exportVariable,
  setSecret: core.setSecret,
  summary,
  ExitCode: { Success: 0, Failure: 1 }
}))

vi.mock('@actions/github', () => ({
  getOctokit: () => octokit.current
}))

import { run, buildRefusal, pushCredential, startFreshFlag, startFreshNotice, startFreshWarning } from '../src/hotfix.js'
import { lockedBranchNote } from '../src/v2/hotfix.js'
import { AUTHORIZED_ATTEMPT_MARKER } from '../src/v2/attempt-guard.js'

vi.setConfig({ testTimeout: 60000 })
beforeAll(isolateGitConfig)

const fixtures = []
afterAll(() => { for (const fx of fixtures) fx.cleanup() })
function app () {
  const fx = standardApp()
  fixtures.push(fx)
  return fx
}

beforeEach(() => {
  for (const fn of Object.values(core)) fn.mockReset()
  for (const key of Object.keys(inputs)) delete inputs[key]
  for (const key of Object.keys(outputs)) delete outputs[key]
  summary.text = ''
  octokit.current = null
})
afterEach(() => { process.exitCode = undefined })

const errors = () => core.error.mock.calls.map(([message, props]) => ({ message, title: props?.title }))
const authorized = { GITHUB_RUN_ATTEMPT: '1', [AUTHORIZED_ATTEMPT_MARKER]: '1' }
// What the cut logged, and the token it stopped workflow commands with.
const infos = () => core.info.mock.calls.map(([line]) => line)
const stopToken = () => infos()[0]?.match(/^::stop-commands::(hotfix-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/)?.[1]
// What start-fresh says it cannot stop, wherever it lists what it dropped.
const OLDER_CANDIDATE = "A candidate already built from a dropped commit can still be promoted until this hotfix's candidate replaces it on release-candidate, and if this hotfix's build fails, nothing replaces it. Don't promote a candidate built before this run"

describe('mode verify (build-candidate)', () => {
  it('passes a branch this pipeline cut, and says so', async () => {
    const fx = app()
    fx.git(['checkout', '--quiet', '-b', 'hand', fx.release])
    fx.git(['cherry-pick', '-x', fx.fix])
    fx.push(`hand:refs/heads/hotfix/${RELEASE}`)
    Object.assign(inputs, { mode: 'verify', 'project-name': PROJECT, path: fx.clone(), ref: `refs/heads/hotfix/${RELEASE}`, sha: fx.originGit(['rev-parse', `hotfix/${RELEASE}`]), 'default-branch': 'main' })
    await run({ readLedger: fakeLedger([ledgerRow(RELEASE, fx.release)]).readLedger })
    expect(errors()).toEqual([])
    expect(process.exitCode).toBeUndefined()
    expect(core.notice).toHaveBeenCalledWith(expect.stringContaining('every commit after it is a clean cherry-pick of a main commit'), { title: 'Hotfix build' })
  })

  it('passes a branch a person pushed by hand whose cherry-pick changes a workflow file', async () => {
    const fx = app()
    const ci = fx.commit('ci: tweak', { '.github/workflows/ci.yml': 'on: push\n' })
    fx.push('main')
    fx.git(['checkout', '--quiet', '-b', 'hand', fx.release])
    fx.git(['cherry-pick', '-x', ci])
    fx.push(`hand:refs/heads/hotfix/${RELEASE}`)
    Object.assign(inputs, { mode: 'verify', 'project-name': PROJECT, path: fx.clone(), ref: `refs/heads/hotfix/${RELEASE}`, sha: fx.originGit(['rev-parse', `hotfix/${RELEASE}`]), 'default-branch': 'main' })
    await run({ readLedger: fakeLedger([ledgerRow(RELEASE, fx.release)]).readLedger })
    expect(errors()).toEqual([])
    expect(process.exitCode).toBeUndefined()
    expect(core.notice).toHaveBeenCalledWith(expect.stringContaining(`(from ${ci.slice(0, 12)})`), { title: 'Hotfix build' })
  })

  it('refuses a hand-pushed branch with today\'s default-branch refusal, plus the reason', async () => {
    const fx = app()
    fx.git(['checkout', '--quiet', '-b', 'hand', fx.release])
    fx.commit('quick fix', { 'app.js': 'anything\n' })
    fx.push(`hand:refs/heads/hotfix/${RELEASE}`)
    Object.assign(inputs, { mode: 'verify', 'project-name': PROJECT, path: fx.clone(), ref: `refs/heads/hotfix/${RELEASE}`, sha: fx.originGit(['rev-parse', `hotfix/${RELEASE}`]), 'default-branch': 'main' })
    await run({ readLedger: fakeLedger([ledgerRow(RELEASE, fx.release)]).readLedger })
    expect(process.exitCode).toBe(1)
    const [error] = errors()
    expect(error.title).toBe('Build Candidate')
    expect(error.message).toMatch(new RegExp(`^candidates build from the default branch only -- refs/heads/hotfix/${RELEASE} is not refs/heads/main, and it is not a hotfix branch this pipeline can build: [0-9a-f]{12} is not a cherry-pick: .*\\. Merge the change to main, then dispatch, or cut the hotfix branch with the hotfix workflow\\.$`))
  })

  it('fails closed when the check itself breaks', async () => {
    Object.assign(inputs, { mode: 'verify', 'project-name': PROJECT, path: '/nonexistent/hotfix-check', ref: `refs/heads/hotfix/${RELEASE}`, sha: 'a'.repeat(40), 'default-branch': 'main' })
    await run({ readLedger: fakeLedger([ledgerRow(RELEASE, 'b'.repeat(40))]).readLedger })
    expect(process.exitCode).toBe(1)
    expect(errors()[0]).toMatchObject({ title: 'Build Candidate', message: expect.stringMatching(/^candidates build from the default branch only -- .*the check could not finish/) })
  })

  // A release whose .gitattributes files (`attributes`, path to content) give
  // workflow files the union driver, and a workflow fix a person picked onto
  // it by hand, run through build-candidate's check.
  async function verifyUnionPick (attributes) {
    const fx = new GitFixture()
    fixtures.push(fx)
    const CI = '.github/workflows/ci.yml'
    fx.commit('initial', { 'app.js': 'a\n', '.github/workflows/pipeline-v2.yml': PIPELINE, [CI]: 'on: pull_request\n', ...attributes })
    fx.release = fx.commit('feature', { 'app.js': 'b\n' })
    const ci = fx.commit('ci: run on push', { [CI]: 'on: push\n' })
    fx.push('main')
    fx.git(['checkout', '--quiet', '-b', 'hand', fx.release])
    fx.git(['cherry-pick', '-x', ci])
    fx.push(`hand:refs/heads/hotfix/${RELEASE}`)
    Object.assign(inputs, { mode: 'verify', 'project-name': PROJECT, path: fx.clone(), ref: `refs/heads/hotfix/${RELEASE}`, sha: fx.originGit(['rev-parse', `hotfix/${RELEASE}`]), 'default-branch': 'main' })
    await run({ readLedger: fakeLedger([ledgerRow(RELEASE, fx.release)]).readLedger })
    expect(process.exitCode).toBe(1)
    const [error] = errors()
    expect(error.title).toBe('Build Candidate')
    expect(error.message).toMatch(new RegExp(`^candidates build from the default branch only -- refs/heads/hotfix/${RELEASE} is not refs/heads/main, and it is not a hotfix branch this pipeline can build: [0-9a-f]{12} says it was cherry-picked from ${ci.slice(0, 12)} and changes a workflow file, but the \\.gitattributes of the commit it was picked onto \\([0-9a-f]{12}\\) give \\.github/workflows/ci\\.yml \\(merge attribute: union\\)\\. `))
    expect(error.message).not.toContain('or cut the hotfix branch with the hotfix workflow')
    return { fx, ci, message: error.message }
  }

  it('ends a merge-driver refusal with the way past it, not the usual advice', async () => {
    const { fx, ci, message } = await verifyUnionPick({ '.gitattributes': '* merge=union\n' })
    // Moving the branch back is a force push, and it drops the picks after
    // the refused one, so the message says both.
    expect(message.endsWith(`To build it, move the branch back to ${fx.release.slice(0, 12)}, the commit that pick was made on. That takes a force push, and it also drops every pick made after that one. Then land a commit on main that gives workflow files git's own merge. The driver is set in .gitattributes, so add a \`.github/workflows/** merge\` line at the end of .gitattributes. Cut that commit onto the branch with the hotfix workflow, then check out the branch, run git cherry-pick -x ${ci}, push the branch with a token that has the workflow scope, and run the app's pipeline-v2.yml on it. Pick again any later fixes the force push dropped. ${lockedBranchNote('main')}`)).toBe(true)
  })

  it('says a driver set under .github/workflows needs its own commit picked by hand too, with -x, and pushed', async () => {
    const { ci, message } = await verifyUnionPick({ '.github/workflows/.gitattributes': '*.yml merge=union\n' })
    // A pick without -x is refused as not a cherry-pick, and that commit
    // changes a workflow file, so the push needs the workflow scope.
    expect(message).toContain(`Then land a commit on main that gives workflow files git's own merge. The driver is set in .github/workflows/.gitattributes, so add a \`* merge\` line at the end of .github/workflows/.gitattributes. That commit changes a file under .github/workflows too, so the hotfix workflow refuses it as well: check out the branch, run git cherry-pick -x <that commit>, then git cherry-pick -x ${ci}, push the branch with a token that has the workflow scope, and run the app's pipeline-v2.yml on it. Pick again any later fixes the force push dropped.`)
    expect(message).not.toContain('with the hotfix workflow,')
  })

  it('explains the usual way out before saying it does not work, and asks for a person once', async () => {
    const { message } = await verifyUnionPick({ '.gitattributes': '* merge=union\n', '.github/workflows/.gitattributes': '*.yml merge=union\n' })
    expect(message.endsWith(`The way past a merge driver is to move the branch back to before that pick and give workflow files git's own merge first, but as it stands that does not work: the driver is set in .github/workflows/.gitattributes, which is under .github/workflows too, and the .gitattributes there give it a driver as well (merge attribute: union), so build-candidate would refuse a pick that changes it for the same reason. A person needs to look at it. ${lockedBranchNote('main')}`)).toBe(true)
    expect(message.match(/A person needs to look at it/g)).toHaveLength(1)
  })

  it('keeps the usual advice on every other refusal', () => {
    expect(buildRefusal({ ref: 'refs/heads/hotfix/release-1', defaultBranch: 'main', why: 'x', reason: 'branch_not_clean' })).toMatch(/\. Merge the change to main, then dispatch, or cut the hotfix branch with the hotfix workflow\.$/)
  })

  it('keeps the refusal on one line whatever the ref holds', () => {
    expect(buildRefusal({ ref: 'refs/heads/hotfix/x\n::error::y', defaultBranch: 'main', why: 'a\nb' })).not.toMatch(/\n/)
  })
})

describe('mode cut (hotfix.yml)', () => {
  it('refuses unless authorize-actor passed earlier in this job, before reading anything', async () => {
    const ledger = fakeLedger(new Error('must not be read'))
    Object.assign(inputs, { mode: 'cut', 'project-name': PROJECT, path: '/nonexistent', commit: 'a'.repeat(40), 'expected-release': RELEASE })
    await run({ env: { GITHUB_RUN_ATTEMPT: '1' }, readLedger: ledger.readLedger })
    expect(process.exitCode).toBe(1)
    expect(errors()).toEqual([{ title: 'actor_not_allowed', message: expect.stringMatching(/^refusing to push a hotfix branch: no authorize-actor check passed earlier in this job/) }])
    expect(ledger.calls).toEqual([])
  })

  it('cuts and pushes the branch, sets its outputs and writes the summary', async () => {
    const fx = app()
    Object.assign(inputs, { mode: 'cut', 'project-name': PROJECT, path: fx.clone(), commit: fx.fix, 'expected-release': RELEASE })
    await run({ env: authorized, readLedger: fakeLedger([ledgerRow(RELEASE, fx.release)]).readLedger })
    expect(errors()).toEqual([])
    expect(core.setFailed).not.toHaveBeenCalled()
    const head = fx.originGit(['rev-parse', `hotfix/${RELEASE}`])
    expect(outputs).toEqual({
      release: RELEASE,
      branch: `hotfix/${RELEASE}`,
      'base-sha': fx.release,
      'commit-sha': fx.fix,
      'head-sha': head,
      pushed: 'true',
      'already-applied': 'false'
    })
    expect(summary.text).toContain(`## Hotfix for ${RELEASE}`)
    expect(summary.text).toContain(`Pushed \`hotfix/${RELEASE}\` at \`${head.slice(0, 12)}\``)
    // Without start-fresh, nothing about it.
    expect(core.notice.mock.calls.map(([, props]) => props?.title)).toEqual(['Hotfix branch'])
    expect(summary.text).not.toContain('start-fresh')
  })

  it('starts the branch again with start-fresh, naming what it dropped in a notice, the log and the summary', async () => {
    const fx = app()
    const readLedger = fakeLedger([ledgerRow(RELEASE, fx.release)]).readLedger
    const other = fx.commit('fix: line 11 [see *notes*]', { 'app.js': fx.appWith({ 3: 'const line3 = 33', 6: 'const line6 = 66', 8: 'const line8 = 8 + 1', 11: 'const line11 = 0' }) })
    fx.push('main')
    Object.assign(inputs, { mode: 'cut', 'project-name': PROJECT, path: fx.clone(), commit: other, 'expected-release': RELEASE })
    await run({ env: authorized, readLedger })
    const dropped = fx.originGit(['rev-parse', `hotfix/${RELEASE}`])
    summary.text = ''
    core.notice.mockReset()
    Object.assign(inputs, { path: fx.clone(), commit: fx.fix, 'start-fresh': 'true' })
    await run({ env: authorized, readLedger })
    expect(errors()).toEqual([])
    expect(core.setFailed).not.toHaveBeenCalled()
    const head = fx.originGit(['rev-parse', `hotfix/${RELEASE}`])
    expect(fx.originGit(['rev-parse', `${head}^`])).toBe(fx.release)
    expect(outputs).toMatchObject({ pushed: 'true', 'already-applied': 'false', 'head-sha': head })
    const short = (sha) => sha.slice(0, 12)
    expect(core.notice).toHaveBeenCalledWith(`start-fresh: hotfix/${RELEASE} was at ${short(dropped)} and was started again from ${short(fx.release)}, the commit production runs for ${RELEASE}, dropping 1 commit: ${short(dropped)} fix: line 11 [see *notes*]. ${OLDER_CANDIDATE}`, { title: 'Hotfix start-fresh' })
    expect(core.notice).toHaveBeenCalledWith(expect.stringMatching(/and pushed the branch, replacing it with a force push \(start-fresh\)$/), { title: 'Hotfix branch' })
    const token = stopToken()
    expect(infos()).toEqual([`::stop-commands::${token}`, `start-fresh dropped ${dropped} fix: line 11 [see *notes*]`, `::${token}::`])
    expect(summary.text).toContain(`- start-fresh: the branch was at \`${short(dropped)}\`. It was started again from the commit production runs, dropping 1 commit:\n  - \`${short(dropped)}\` fix: line 11 \\[see \\*notes\\*\\]\n- ${OLDER_CANDIDATE}.\n`)
    // No release tag is on what it dropped.
    expect(core.warning).not.toHaveBeenCalled()
  })

  // The runner's older command parser acts on "##[" anywhere in a plain log
  // line, and a subject is text anyone who can push to the app repo wrote.
  it('logs commit subjects only while workflow commands are stopped, under a token no subject can know', async () => {
    const fx = app()
    const readLedger = fakeLedger([ledgerRow(RELEASE, fx.release)]).readLedger
    const subject = '##[add-mask]example ##[stop-commands]x ::error::y ::warning title=z::w'
    const other = fx.commit(subject, { 'app.js': fx.appWith({ 3: 'const line3 = 33', 6: 'const line6 = 66', 8: 'const line8 = 8 + 1', 11: 'const line11 = 0' }) })
    fx.push('main')
    Object.assign(inputs, { mode: 'cut', 'project-name': PROJECT, path: fx.clone(), commit: other, 'expected-release': RELEASE })
    await run({ env: authorized, readLedger })
    const dropped = fx.originGit(['rev-parse', `hotfix/${RELEASE}`])
    Object.assign(inputs, { path: fx.clone(), commit: fx.fix, 'start-fresh': 'true' })
    await run({ env: authorized, readLedger })
    expect(errors()).toEqual([])
    const token = stopToken()
    expect(infos()).toEqual([`::stop-commands::${token}`, `start-fresh dropped ${dropped} ${subject}`, `::${token}::`])
    expect(token).not.toBe('x')
    // A token for each run, so no earlier log tells the next one.
    core.info.mockReset()
    fx.commit('fix: line 12', { 'app.js': fx.appWith({ 3: 'const line3 = 33', 6: 'const line6 = 66', 8: 'const line8 = 8 + 1', 11: 'const line11 = 0', 12: 'const line12 = 0' }) })
    fx.push('main')
    Object.assign(inputs, { path: fx.clone(), commit: other, 'start-fresh': 'true' })
    await run({ env: authorized, readLedger })
    expect(errors()).toEqual([])
    expect(stopToken()).not.toBe(token)
  })

  // Run 1 (start-fresh, this fix) pushed and then failed at the build
  // dispatch; run 2 (another fix) added its pick on top since. The re-run
  // cannot tell that from a branch that already held both, so it refuses.
  it('refuses a re-run of a start-fresh run that would drop commits as start_fresh_rerun, and changes nothing', async () => {
    const fx = app()
    const readLedger = fakeLedger([ledgerRow(RELEASE, fx.release)]).readLedger
    const other = fx.commit('fix: line 11', { 'app.js': fx.appWith({ 3: 'const line3 = 33', 6: 'const line6 = 66', 8: 'const line8 = 8 + 1', 11: 'const line11 = 0' }) })
    fx.push('main')
    Object.assign(inputs, { mode: 'cut', 'project-name': PROJECT, path: fx.clone(), commit: fx.fix, 'expected-release': RELEASE, 'start-fresh': 'true' })
    await run({ env: authorized, readLedger })
    const picked = fx.originGit(['rev-parse', `hotfix/${RELEASE}`])
    Object.assign(inputs, { path: fx.clone(), commit: other, 'start-fresh': 'false' })
    await run({ env: authorized, readLedger })
    const later = fx.originGit(['rev-parse', `hotfix/${RELEASE}`])
    core.notice.mockReset()
    core.info.mockReset()
    summary.text = ''
    for (const key of Object.keys(outputs)) delete outputs[key]
    Object.assign(inputs, { path: fx.clone(), commit: fx.fix, 'start-fresh': 'true' })
    await run({ env: { GITHUB_RUN_ATTEMPT: '2', [AUTHORIZED_ATTEMPT_MARKER]: '2' }, readLedger })
    const short = (sha) => sha.slice(0, 12)
    expect(errors()).toEqual([{ title: 'start_fresh_rerun', message: `this is a re-run of a start-fresh run, and hotfix/${RELEASE} holds 2 commits the release does not (${short(picked)}, ${short(later)}). A re-run cannot tell whether they are what this run was asked to drop, or fixes other runs added after its first attempt pushed, so it neither drops them nor keeps them. It was left as it is, nothing was pushed, and no build was dispatched. Start a new run of this workflow: with start-fresh to drop them (give the branch's head as expected-head to drop only what you looked at), or without it to keep them and add the fix on top` }])
    expect(process.exitCode).toBe(1)
    expect(fx.originGit(['rev-parse', `hotfix/${RELEASE}`])).toBe(later)
    // No branch output, so hotfix.yml dispatches no build.
    expect(outputs).toEqual({})
    expect(core.notice).not.toHaveBeenCalled()
    expect(infos()).toEqual([])
    // With expected-head at the branch's head, the same re-run starts it again.
    Object.assign(inputs, { path: fx.clone(), 'expected-head': later })
    core.error.mockReset()
    process.exitCode = undefined
    await run({ env: { GITHUB_RUN_ATTEMPT: '3', [AUTHORIZED_ATTEMPT_MARKER]: '3' }, readLedger })
    expect(errors()).toEqual([])
    const head = fx.originGit(['rev-parse', `hotfix/${RELEASE}`])
    expect(fx.originGit(['rev-parse', `${head}^`])).toBe(fx.release)
    expect(outputs).toMatchObject({ pushed: 'true', 'head-sha': head })
    expect(core.notice).toHaveBeenCalledWith(expect.stringMatching(new RegExp(`^start-fresh: hotfix/${RELEASE} was at ${short(later)} and was started again from ${short(fx.release)}, the commit production runs for ${RELEASE}, dropping 2 commits: `)), { title: 'Hotfix start-fresh' })
  })

  // A ledger outage right before the push is "try again later", and for a
  // start-fresh run without expected-head that has to be a new run: a re-run
  // would refuse as start_fresh_rerun.
  it.each([
    ['start-fresh without expected-head', { 'start-fresh': 'true' }, true],
    ['start-fresh with expected-head', { 'start-fresh': 'true', 'expected-head': 'HEAD' }, false],
    ['no start-fresh', { 'start-fresh': 'false' }, false]
  ])('says to start a new run rather than re-run after a ledger outage only for %s', async (_label, extra, note) => {
    const fx = app()
    const row = [ledgerRow(RELEASE, fx.release)]
    const other = fx.commit('fix: line 11', { 'app.js': fx.appWith({ 3: 'const line3 = 33', 6: 'const line6 = 66', 8: 'const line8 = 8 + 1', 11: 'const line11 = 0' }) })
    fx.push('main')
    Object.assign(inputs, { mode: 'cut', 'project-name': PROJECT, path: fx.clone(), commit: other, 'expected-release': RELEASE })
    await run({ env: authorized, readLedger: fakeLedger(row).readLedger })
    const tip = fx.originGit(['rev-parse', `hotfix/${RELEASE}`])
    for (const key of Object.keys(outputs)) delete outputs[key]
    core.error.mockReset()
    Object.assign(inputs, { path: fx.clone(), commit: fx.fix, ...extra, ...(extra['expected-head'] ? { 'expected-head': tip } : {}) })
    await run({ env: authorized, readLedger: fakeLedger(row, new Error('timeout')).readLedger })
    const [error] = errors()
    expect(error.title).toBe('ledger_unavailable')
    const advice = 'This run had start-fresh, so try again with a new run of this workflow, not a re-run: a re-run cannot tell whether this attempt pushed, so it refuses (start_fresh_rerun) when it would drop commits'
    if (note) expect(error.message.endsWith(`Nothing was pushed. ${advice}`)).toBe(true)
    else expect(error.message).not.toContain('start_fresh_rerun')
    expect(fx.originGit(['rev-parse', `hotfix/${RELEASE}`])).toBe(tip)
  })

  it('passes expected-head to the cut, which refuses a branch that moved since as branch_moved', async () => {
    const fx = app()
    const readLedger = fakeLedger([ledgerRow(RELEASE, fx.release)]).readLedger
    const other = fx.commit('fix: line 11', { 'app.js': fx.appWith({ 3: 'const line3 = 33', 6: 'const line6 = 66', 8: 'const line8 = 8 + 1', 11: 'const line11 = 0' }) })
    fx.push('main')
    Object.assign(inputs, { mode: 'cut', 'project-name': PROJECT, path: fx.clone(), commit: other, 'expected-release': RELEASE })
    await run({ env: authorized, readLedger })
    const seen = fx.originGit(['rev-parse', `hotfix/${RELEASE}`])
    fx.commit('fix: line 12', { 'app.js': fx.appWith({ 3: 'const line3 = 33', 6: 'const line6 = 66', 8: 'const line8 = 8 + 1', 11: 'const line11 = 0', 12: 'const line12 = 0' }) })
    fx.push('main')
    Object.assign(inputs, { path: fx.clone(), commit: fx.git(['rev-parse', 'HEAD']) })
    await run({ env: authorized, readLedger })
    const landed = fx.originGit(['rev-parse', `hotfix/${RELEASE}`])
    for (const key of Object.keys(outputs)) delete outputs[key]
    Object.assign(inputs, { path: fx.clone(), commit: fx.fix, 'start-fresh': 'true', 'expected-head': seen })
    await run({ env: authorized, readLedger })
    expect(errors()).toEqual([{ title: 'branch_moved', message: expect.stringMatching(new RegExp(`^hotfix/${RELEASE} is at ${landed.slice(0, 12)}, not at ${seen.slice(0, 12)}, the head expected-head names`)) }])
    expect(fx.originGit(['rev-parse', `hotfix/${RELEASE}`])).toBe(landed)
    expect(outputs).toEqual({})
  })

  it('warns, and still pushes, when a commit it drops has a release tag', async () => {
    const fx = app()
    const readLedger = fakeLedger([ledgerRow(RELEASE, fx.release)]).readLedger
    const other = fx.commit('fix: line 11', { 'app.js': fx.appWith({ 3: 'const line3 = 33', 6: 'const line6 = 66', 8: 'const line8 = 8 + 1', 11: 'const line11 = 0' }) })
    fx.push('main')
    Object.assign(inputs, { mode: 'cut', 'project-name': PROJECT, path: fx.clone(), commit: other, 'expected-release': RELEASE })
    await run({ env: authorized, readLedger })
    const dropped = fx.originGit(['rev-parse', `hotfix/${RELEASE}`])
    // Promote's GitHub Release tagged it: production ran it, and was rolled
    // back to RELEASE since, or the ledger missed a write.
    fx.originGit(['tag', NEWER_RELEASE, dropped])
    Object.assign(inputs, { path: fx.clone(), commit: fx.fix, 'start-fresh': 'true' })
    await run({ env: authorized, readLedger })
    expect(errors()).toEqual([])
    expect(outputs).toMatchObject({ pushed: 'true' })
    const warning = `start-fresh dropped a commit with a release tag, so production ran that release at some point: ${dropped.slice(0, 12)} (${NEWER_RELEASE}). The deployment ledger says production runs ${RELEASE} now. After a rollback past ${NEWER_RELEASE}, dropping it is what start-fresh is for. But if the ledger missed a write, production may run ${NEWER_RELEASE} now, and then the next promote takes that fix out of production`
    expect(core.warning.mock.calls).toEqual([[warning, { title: 'Hotfix start-fresh dropped a release' }]])
    expect(summary.text).toContain(`- :warning: start\\-fresh dropped a commit with a release tag`)
  })

  it('says start-fresh had nothing to drop when the branch does not exist', async () => {
    const fx = app()
    Object.assign(inputs, { mode: 'cut', 'project-name': PROJECT, path: fx.clone(), commit: fx.fix, 'expected-release': RELEASE, 'start-fresh': 'true' })
    await run({ env: authorized, readLedger: fakeLedger([ledgerRow(RELEASE, fx.release)]).readLedger })
    expect(errors()).toEqual([])
    expect(outputs).toMatchObject({ pushed: 'true' })
    expect(core.notice).toHaveBeenCalledWith(`start-fresh: hotfix/${RELEASE} did not exist, so there was nothing to drop; it was cut from ${fx.release.slice(0, 12)}, the commit production runs for ${RELEASE}, as usual`, { title: 'Hotfix start-fresh' })
    expect(summary.text).toContain('- start-fresh: there was nothing on the branch to drop.')
  })

  it.each(['yes', '1', 'true\nfalse'])('refuses start-fresh %j as invalid_input, before reading anything', async (value) => {
    const ledger = fakeLedger(new Error('must not be read'))
    Object.assign(inputs, { mode: 'cut', 'project-name': PROJECT, path: '/nonexistent', commit: 'a'.repeat(40), 'expected-release': RELEASE, 'start-fresh': value })
    await run({ env: authorized, readLedger: ledger.readLedger })
    expect(process.exitCode).toBe(1)
    expect(errors()).toEqual([{ title: 'invalid_input', message: expect.stringMatching(/^start-fresh must be true or false, not '.*'; refusing to cut a hotfix\. Nothing was pushed$/) }])
    expect(ledger.calls).toEqual([])
    expect(outputs).toEqual({})
  })

  it('says a re-run found a cherry-pick of the fix on the branch, not that the fix is still there', async () => {
    const fx = app()
    const readLedger = fakeLedger([ledgerRow(RELEASE, fx.release)]).readLedger
    Object.assign(inputs, { mode: 'cut', 'project-name': PROJECT, path: fx.clone(), commit: fx.fix, 'expected-release': RELEASE })
    await run({ env: authorized, readLedger })
    const head = fx.originGit(['rev-parse', `hotfix/${RELEASE}`])
    summary.text = ''
    core.notice.mockReset()
    Object.assign(inputs, { path: fx.clone() })
    await run({ env: authorized, readLedger })
    expect(errors()).toEqual([])
    expect(outputs).toMatchObject({ pushed: 'false', 'already-applied': 'true' })
    expect(core.notice).toHaveBeenCalledWith(`hotfix/${RELEASE} already has a cherry-pick of ${fx.fix.slice(0, 12)} (${head.slice(0, 12)}), so nothing new was pushed. The build is dispatched again; it reuses the candidate when this commit was already built`, { title: 'Hotfix branch' })
    expect(summary.text).toContain(`- \`hotfix/${RELEASE}\` already has a cherry-pick of this fix (\`${head.slice(0, 12)}\`). Nothing new was pushed.`)
  })

  it('titles a refusal with its reason word and sets no outputs', async () => {
    const fx = app()
    Object.assign(inputs, { mode: 'cut', 'project-name': PROJECT, path: fx.clone(), commit: fx.fix, 'expected-release': RELEASE })
    await run({ env: authorized, readLedger: fakeLedger([ledgerRow(NEWER_RELEASE, fx.fix)]).readLedger })
    expect(process.exitCode).toBe(1)
    expect(errors()).toEqual([{ title: 'production_moved', message: expect.stringMatching(/^production is now running release-2026-10-22-10150/) }])
    expect(outputs).toEqual({})
  })

  it('titles a push a ruleset refuses push_refused, without asking for a re-run', async () => {
    const fx = app()
    writeFileSync(path.join(fx.origin, 'hooks', 'pre-receive'), '#!/bin/sh\necho "error: GH013: Repository rule violations found for refs/heads/hotfix/x." >&2\nexit 1\n')
    chmodSync(path.join(fx.origin, 'hooks', 'pre-receive'), 0o755)
    const before = fx.refs()
    Object.assign(inputs, { mode: 'cut', 'project-name': PROJECT, path: fx.clone(), commit: fx.fix, 'expected-release': RELEASE })
    await run({ env: authorized, readLedger: fakeLedger([ledgerRow(RELEASE, fx.release)]).readLedger })
    expect(process.exitCode).toBe(1)
    expect(errors()).toEqual([{ title: 'push_refused', message: expect.stringMatching(new RegExp(`^the app repo refused the push of hotfix/${RELEASE} \\(.*\\)\\. Nothing was pushed, and running the hotfix again won't help until the cause is fixed\\. When a ruleset on the app repo lets only a GitHub App create or update hotfix/\\* branches, push as that App \\(set push-app-client-id, push-app-key-secret-id and push-app-key-role-arn\\), or lift that ruleset for this repo\\.`)) }])
    expect(core.setFailed).not.toHaveBeenCalled()
    expect(outputs).toEqual({})
    expect(fx.refs()).toEqual(before)
  })

  // The push with push-token itself, against a server that checks who
  // pushes, is in v2-hotfix-push-token.test.js.
  it('pushes with push-token, masking it and the credential git sends, and says so', async () => {
    const fx = app()
    const token = 'example-app-token-0001'
    Object.assign(inputs, { mode: 'cut', 'project-name': PROJECT, path: fx.clone(), commit: fx.fix, 'expected-release': RELEASE, 'push-as-app': 'true', 'push-token': token })
    await run({ env: authorized, readLedger: fakeLedger([ledgerRow(RELEASE, fx.release)]).readLedger })
    expect(errors()).toEqual([])
    expect(core.setFailed).not.toHaveBeenCalled()
    expect(core.setSecret.mock.calls).toEqual([[token], [Buffer.from(`x-access-token:${token}`).toString('base64')]])
    const head = fx.originGit(['rev-parse', `hotfix/${RELEASE}`])
    expect(outputs).toMatchObject({ pushed: 'true', 'head-sha': head })
    expect(core.notice).toHaveBeenCalledWith(expect.stringMatching(/and pushed the branch with push-token, the GitHub App's token$/), { title: 'Hotfix branch' })
    expect(summary.text).toContain(`- Pushed \`hotfix/${RELEASE}\` at \`${head.slice(0, 12)}\` with push-token, the GitHub App's token.`)
  })

  it('refuses to push without the App\'s token when push-as-app is true, before reading anything', async () => {
    const ledger = fakeLedger(new Error('must not be read'))
    Object.assign(inputs, { mode: 'cut', 'project-name': PROJECT, path: '/nonexistent', commit: 'a'.repeat(40), 'expected-release': RELEASE, 'push-as-app': 'true' })
    await run({ env: authorized, readLedger: ledger.readLedger })
    expect(process.exitCode).toBe(1)
    expect(errors()).toEqual([{ title: 'push_app_failed', message: "push-as-app is true, but no push-token was given, so there is no GitHub App token to push with, and the run does not fall back to the checkout's token; refusing to cut a hotfix. Nothing was pushed" }])
    expect(ledger.calls).toEqual([])
    expect(outputs).toEqual({})
  })

  it('still checks authorize-actor first', async () => {
    Object.assign(inputs, { mode: 'cut', 'project-name': PROJECT, path: '/nonexistent', commit: 'a'.repeat(40), 'expected-release': RELEASE, 'push-as-app': 'true' })
    await run({ env: { GITHUB_RUN_ATTEMPT: '1' }, readLedger: fakeLedger(new Error('must not be read')).readLedger })
    expect(errors().map(({ title }) => title)).toEqual(['actor_not_allowed'])
    expect(core.setSecret).not.toHaveBeenCalled()
  })
})

describe('startFreshFlag', () => {
  it.each([
    ['', false],
    ['false', false],
    [' FALSE ', false],
    ['true', true],
    ['True\n', true]
  ])('reads %j as %s', (value, startFresh) => {
    expect(startFreshFlag(value)).toEqual({ startFresh })
  })
})

describe('startFreshNotice', () => {
  const base = { release: RELEASE, branch: `hotfix/${RELEASE}`, base: 'b'.repeat(40), commit: 'c'.repeat(40) }
  const at = `bbbbbbbbbbbb, the commit production runs for ${RELEASE}`

  it('says nothing without start-fresh', () => {
    expect(startFreshNotice({ ...base, startFresh: null })).toBe('')
  })

  it('says there was nothing to drop when the branch was at the release or held only this fix', () => {
    expect(startFreshNotice({ ...base, startFresh: { outcome: 'at_base', from: base.base, dropped: [] } })).toBe(`start-fresh: hotfix/${RELEASE} was already at ${at}, so there was nothing to drop`)
    expect(startFreshNotice({ ...base, startFresh: { outcome: 'only_this_fix', from: 'd'.repeat(40), dropped: [] } })).toBe(`start-fresh: hotfix/${RELEASE} already held only a cherry-pick of cccccccccccc on top of ${at}, so there was nothing to drop`)
  })

  it('names the first ten dropped commits, then how many more', () => {
    const dropped = Array.from({ length: 12 }, (_, i) => ({ sha: String(i).padStart(2, '0').repeat(20), subject: `fix ${i}` }))
    const notice = startFreshNotice({ ...base, startFresh: { outcome: 'replaced', from: 'e'.repeat(40), dropped } })
    expect(notice).toMatch(new RegExp(`^start-fresh: hotfix/${RELEASE} was at eeeeeeeeeeee and was started again from ${at}, dropping 12 commits: 000000000000 fix 0; `))
    expect(notice.endsWith(`; 090909090909 fix 9; and 2 more (see the log). ${OLDER_CANDIDATE}`)).toBe(true)
    expect(notice).not.toContain('fix 10')
  })

  it('says so when the branch it replaced held nothing the release does not', () => {
    expect(startFreshNotice({ ...base, startFresh: { outcome: 'replaced', from: 'e'.repeat(40), dropped: [] } })).toBe(`start-fresh: hotfix/${RELEASE} was at eeeeeeeeeeee, which holds no commit that ${RELEASE} does not, and was started again from ${at}`)
  })

})

describe('startFreshWarning', () => {
  const base = { release: RELEASE }
  const dropped = [{ sha: 'd'.repeat(40), subject: 'fix: one' }, { sha: 'e'.repeat(40), subject: 'fix: two' }]
  const replaced = (extra) => ({ ...base, startFresh: { outcome: 'replaced', from: 'e'.repeat(40), dropped, released: [], releasedUnknown: '', ...extra } })

  it('says nothing without start-fresh, when nothing was dropped, or when nothing dropped has a release tag', () => {
    expect(startFreshWarning({ ...base, startFresh: null })).toBe('')
    expect(startFreshWarning({ ...base, startFresh: { outcome: 'only_this_fix', from: 'e'.repeat(40), dropped: [], released: [], releasedUnknown: '' } })).toBe('')
    expect(startFreshWarning(replaced({ dropped: [] }))).toBe('')
    expect(startFreshWarning(replaced())).toBe('')
  })

  it('names the release a dropped commit was, and what it means if the ledger missed a write', () => {
    expect(startFreshWarning(replaced({ released: [{ sha: 'd'.repeat(40), tags: [NEWER_RELEASE] }] }))).toBe(`start-fresh dropped a commit with a release tag, so production ran that release at some point: dddddddddddd (${NEWER_RELEASE}). The deployment ledger says production runs ${RELEASE} now. After a rollback past ${NEWER_RELEASE}, dropping it is what start-fresh is for. But if the ledger missed a write, production may run ${NEWER_RELEASE} now, and then the next promote takes that fix out of production`)
  })

  it('names every release when there are more', () => {
    const released = [{ sha: 'd'.repeat(40), tags: ['release-10150', NEWER_RELEASE] }, { sha: 'e'.repeat(40), tags: ['release-10160'] }]
    expect(startFreshWarning(replaced({ released }))).toBe(`start-fresh dropped commits with a release tag, so production ran those releases at some point: dddddddddddd (release-10150, ${NEWER_RELEASE}), eeeeeeeeeeee (release-10160). The deployment ledger says production runs ${RELEASE} now. After a rollback past those releases, dropping them is what start-fresh is for. But if the ledger missed a write, production may run those releases now, and then the next promote takes those fixes out of production`)
  })

  it('says it could not tell when the release tags could not be read', () => {
    expect(startFreshWarning(replaced({ releasedUnknown: 'listing the release tags failed (git exit 128)' }))).toBe("start-fresh could not read the app repo's release tags (listing the release tags failed (git exit 128)), so it could not tell whether production ever ran a commit it dropped. If one has a release-* tag and the deployment ledger missed a write, production may run that release now, and then the next promote takes that fix out of production")
  })
})

describe('pushCredential', () => {
  it.each([
    [{ asApp: '', token: '' }, { token: '' }],
    [{ asApp: 'false', token: '' }, { token: '' }],
    [{ asApp: ' TRUE ', token: 'example-token' }, { token: 'example-token' }],
    // The token decides; push-as-app only makes it required.
    [{ asApp: 'false', token: 'example-token' }, { token: 'example-token' }]
  ])('%j pushes with %j', (given, expected) => {
    expect(pushCredential(given)).toEqual(expected)
  })

  it.each(['yes', '1', 'true\nfalse'])('refuses push-as-app %j', (asApp) => {
    expect(pushCredential({ asApp, token: 'example-token' })).toEqual({ refusal: `push-as-app must be true or false, not '${asApp.replace('\n', ' ')}'; refusing to cut a hotfix. Nothing was pushed` })
  })
})

describe('mode report (hotfix.yml)', () => {
  const runsApi = (impl) => ({ rest: { actions: { listWorkflowRunsForRepo: vi.fn(impl) } } })
  const reportInputs = (extra = {}) => Object.assign(inputs, { mode: 'report', 'github-token': 'tok', repository: 'example-org/example-app', branch: `hotfix/${RELEASE}`, sha: 'a'.repeat(40), pushed: 'false', 'dispatch-outcome': 'success', ...extra })

  it('says the app\'s own CI ran, with links', async () => {
    octokit.current = runsApi(async () => ({ data: { workflow_runs: [{ path: '.github/workflows/ci.yml', name: 'CI', event: 'push', status: 'in_progress', conclusion: null, html_url: 'https://github.example.test/run/1' }] } }))
    reportInputs()
    await run()
    expect(outputs).toEqual({ 'ci-ran': 'true' })
    expect(summary.text).toContain("The app's own CI ran on `aaaaaaaaaaaa`")
    expect(summary.text).toContain('[CI](https://github.example.test/run/1) (push, in_progress)')
    expect(summary.text).toContain('dispatched `pipeline-v2.yml` on `hotfix/release-2026-10-20-10140`')
  })

  it('says the app\'s own CI did not run, and that this is accepted for now', async () => {
    octokit.current = runsApi(async () => ({ data: { workflow_runs: [] } }))
    reportInputs({ 'dispatch-outcome': 'failure' })
    await run()
    expect(outputs).toEqual({ 'ci-ran': 'false' })
    expect(summary.text).toContain("The app's own CI did not run on `hotfix/release-2026-10-20-10140`")
    expect(summary.text).toContain('accepted for now')
    expect(summary.text).toContain('was not dispatched')
    expect(core.setFailed).not.toHaveBeenCalled()
  })

  it('never fails the run when GitHub cannot answer', async () => {
    octokit.current = runsApi(async () => { throw Object.assign(new Error('Bad credentials'), { status: 401 }) })
    reportInputs()
    await run()
    expect(outputs).toEqual({ 'ci-ran': 'unknown' })
    expect(core.warning).toHaveBeenCalledWith(expect.stringContaining('Bad credentials'))
    expect(core.setFailed).not.toHaveBeenCalled()
    expect(process.exitCode).toBeUndefined()
  })
})

describe('mode release-kind (promote)', () => {
  const SHA = 'a'.repeat(40)
  it('outputs hotfix for a commit on a hotfix branch only', async () => {
    octokit.current = {
      rest: {
        repos: {
          get: async () => ({ data: { default_branch: 'main' } }),
          getBranch: async () => ({ data: { commit: { sha: 'b'.repeat(40) } } }),
          compareCommitsWithBasehead: async () => ({ data: { status: 'diverged' } })
        },
        git: { listMatchingRefs: async () => ({ data: [{ ref: `refs/heads/hotfix/${RELEASE}`, object: { type: 'commit', sha: SHA } }] }) }
      }
    }
    Object.assign(inputs, { mode: 'release-kind', 'github-token': 'tok', repository: 'example-org/example-app', 'project-name': PROJECT, sha: SHA })
    const ledger = fakeLedger([ledgerRow(RELEASE, 'c'.repeat(40))])
    await run({ readLedger: ledger.readLedger })
    expect(outputs).toEqual({ kind: 'hotfix', branch: `hotfix/${RELEASE}`, release: RELEASE, check: 'live', 'check-why': `aaaaaaaaaaaa is a hotfix for ${RELEASE}, the release production runs` })
    expect(ledger.calls).toEqual([{ project: PROJECT, limit: 1, attempts: 2, timeoutMs: 10000 }])
    expect(core.setFailed).not.toHaveBeenCalled()
  })

  it('outputs stale for a hotfix of a release production no longer runs, still without failing the step', async () => {
    octokit.current = {
      rest: {
        repos: {
          get: async () => ({ data: { default_branch: 'main' } }),
          getBranch: async () => ({ data: { commit: { sha: 'b'.repeat(40) } } }),
          compareCommitsWithBasehead: async () => ({ data: { status: 'diverged' } })
        },
        git: { listMatchingRefs: async () => ({ data: [{ ref: `refs/heads/hotfix/${RELEASE}`, object: { type: 'commit', sha: SHA } }] }) }
      }
    }
    Object.assign(inputs, { mode: 'release-kind', 'github-token': 'tok', repository: 'example-org/example-app', 'project-name': PROJECT, sha: SHA })
    await run({ readLedger: fakeLedger([ledgerRow(NEWER_RELEASE, 'c'.repeat(40))]).readLedger })
    expect(outputs).toMatchObject({ kind: 'hotfix', check: 'stale', 'check-why': expect.stringMatching(/production now runs release-2026-10-22-10150/) })
    expect(core.setFailed).not.toHaveBeenCalled()
    expect(process.exitCode).toBeUndefined()
  })

  it('warns that a confirmed hotfix will be refused, not that it goes on, when GitHub stops answering', async () => {
    octokit.current = {
      rest: {
        repos: {
          get: async () => ({ data: { default_branch: 'main' } }),
          getBranch: async () => ({ data: { commit: { sha: 'b'.repeat(40) } } }),
          compareCommitsWithBasehead: async ({ basehead }) => {
            if (basehead.startsWith('c'.repeat(40))) throw new Error('timeout')
            return { data: { status: 'diverged' } }
          }
        },
        git: { listMatchingRefs: async () => ({ data: [{ ref: `refs/heads/hotfix/${RELEASE}`, object: { type: 'commit', sha: SHA } }] }) }
      }
    }
    Object.assign(inputs, { mode: 'release-kind', 'github-token': 'tok', repository: 'example-org/example-app', 'project-name': PROJECT, sha: SHA })
    await run({ readLedger: fakeLedger([ledgerRow(NEWER_RELEASE, 'c'.repeat(40))]).readLedger })
    expect(outputs).toMatchObject({ kind: 'hotfix', check: 'unconfirmed' })
    const [warning] = core.warning.mock.calls[0]
    expect(warning).toMatch(/GitHub did not answer whether aaaaaaaaaaaa builds on release-2026-10-22-10150/)
    expect(warning).not.toMatch(/ordinary promote/)
  })

  // The workflow's path: run() passes no `request`, so promote's deadline
  // is hotfixPromoteCheck's default, 30 seconds. A first read that takes all
  // 30 leaves none for the next, and the warning names the deadline, so a
  // different default fails here: a shorter one names another number, a
  // longer one lets the next read through.
  it('gives GitHub 30 seconds in all on the workflow\'s path', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      vi.setSystemTime(new Date('2026-11-05T12:00:00Z'))
      octokit.current = {
        rest: {
          repos: {
            get: async () => {
              vi.setSystemTime(Date.now() + 30 * 1000)
              return { data: { default_branch: 'main' } }
            },
            getBranch: async () => { throw new Error('asked after the deadline') }
          }
        }
      }
      Object.assign(inputs, { mode: 'release-kind', 'github-token': 'tok', repository: 'example-org/example-app', 'project-name': PROJECT, sha: SHA })
      await run({ readLedger: fakeLedger(new Error('must not be read')).readLedger })
      expect(outputs).toMatchObject({ kind: 'deploy', check: 'skipped' })
      expect(core.warning).toHaveBeenCalledWith('could not tell whether this promote is a hotfix (gave up after 30 seconds), so it goes on as an ordinary promote')
      expect(core.setFailed).not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
    }
  })

  it('outputs deploy and skips the check, with a warning, when GitHub cannot answer, and never fails', async () => {
    octokit.current = { rest: { repos: { get: async () => { throw new Error('Not Found') } } } }
    Object.assign(inputs, { mode: 'release-kind', 'github-token': 'tok', repository: 'example-org/example-app', 'project-name': PROJECT, sha: SHA })
    await run({ readLedger: fakeLedger(new Error('must not be read')).readLedger })
    expect(outputs).toEqual({ kind: 'deploy', branch: '', release: '', check: 'skipped', 'check-why': 'GitHub did not answer, so this promote is treated as an ordinary one' })
    expect(core.warning).toHaveBeenCalledWith('could not tell whether this promote is a hotfix (Not Found), so it goes on as an ordinary promote')
    expect(core.setFailed).not.toHaveBeenCalled()
  })
})

describe('mode candidate-kind (deploy-candidate)', () => {
  const SHA = 'a'.repeat(40)
  const LIVE_SHA = 'c'.repeat(40)
  const TAGS = `candidate-2026-10-21-10151,sha-${SHA}`
  function github ({ subject = 'Fix the login redirect', getRepo } = {}) {
    return {
      rest: {
        repos: {
          get: getRepo ?? (async () => ({ data: { default_branch: 'main' } })),
          getBranch: async () => ({ data: { commit: { sha: 'b'.repeat(40) } } }),
          compareCommitsWithBasehead: async ({ basehead }) => basehead.startsWith(LIVE_SHA)
            ? { data: { status: 'ahead', total_commits: 1, commits: [{ commit: { message: `${subject}\n\n(cherry picked from commit ${'d'.repeat(40)})` } }] } }
            : { data: { status: 'diverged' } }
        },
        git: { listMatchingRefs: async () => ({ data: [{ ref: `refs/heads/hotfix/${RELEASE}`, object: { type: 'commit', sha: SHA } }] }) }
      }
    }
  }
  const labelInputs = (extra = {}) => Object.assign(inputs, { mode: 'candidate-kind', 'github-token': 'tok', repository: 'example-org/example-app', 'project-name': PROJECT, 'image-tags': TAGS, ...extra })

  it('outputs hotfix, the release it fixes and the escaped fixes line, reading the commit from the sha- tag', async () => {
    octokit.current = github()
    labelInputs()
    await run({ readLedger: fakeLedger([ledgerRow(RELEASE, LIVE_SHA)]).readLedger })
    expect(outputs).toEqual({ kind: 'hotfix', branch: `hotfix/${RELEASE}`, release: RELEASE, 'fixes-mrkdwn': 'The live release plus 1 fix: Fix the login redirect', promotable: 'yes', 'production-release': RELEASE })
    expect(core.warning).not.toHaveBeenCalled()
    expect(core.setFailed).not.toHaveBeenCalled()
    expect(process.exitCode).toBeUndefined()
  })

  it('escapes a hostile subject', async () => {
    octokit.current = github({ subject: '<!channel> urgent: <https://evil.example.test|see fix> & <@U0123>' })
    labelInputs()
    await run({ readLedger: fakeLedger([ledgerRow(RELEASE, LIVE_SHA)]).readLedger })
    expect(outputs['fixes-mrkdwn']).toBe('The live release plus 1 fix: &lt;!channel&gt; urgent: &lt;https://evil.example.test|see fix&gt; &amp; &lt;@U0123&gt;')
  })

  it('outputs deploy without asking anything, and without a warning, when no token is given', async () => {
    octokit.current = { rest: {} }
    const ledger = fakeLedger(new Error('must not be read'))
    labelInputs({ 'github-token': '' })
    await run({ readLedger: ledger.readLedger })
    expect(outputs).toEqual({ kind: 'deploy', branch: '', release: '', 'fixes-mrkdwn': '', promotable: '', 'production-release': '' })
    expect(core.warning).not.toHaveBeenCalled()
    expect(core.info).toHaveBeenCalledWith(expect.stringContaining('no github-token was given'))
    expect(core.setFailed).not.toHaveBeenCalled()
    expect(ledger.calls).toEqual([])
  })

  it('outputs deploy with a warning, and never fails, when GitHub cannot answer', async () => {
    octokit.current = github({ getRepo: async () => { throw new Error('Bad credentials') } })
    labelInputs()
    await run({ readLedger: fakeLedger(new Error('must not be read')).readLedger })
    expect(outputs).toEqual({ kind: 'deploy', branch: '', release: '', 'fixes-mrkdwn': '', promotable: '', 'production-release': '' })
    expect(core.warning).toHaveBeenCalledWith('could not tell whether this candidate is a hotfix (Bad credentials), so the stage message is the ordinary one', { title: 'Hotfix label' })
    expect(core.setFailed).not.toHaveBeenCalled()
    expect(process.exitCode).toBeUndefined()
  })

  it('outputs deploy without asking GitHub when the image has no sha- tag', async () => {
    octokit.current = github({ getRepo: async () => { throw new Error('must not be asked') } })
    labelInputs({ 'image-tags': 'candidate-2026-10-21-10151' })
    await run({ readLedger: fakeLedger(new Error('must not be read')).readLedger })
    expect(outputs).toMatchObject({ kind: 'deploy', 'fixes-mrkdwn': '', promotable: '' })
    expect(core.warning).not.toHaveBeenCalled()
    expect(core.info).toHaveBeenCalledWith(expect.stringContaining('the candidate image has no sha- tag naming its commit'))
  })

  it('outputs promotable no, and the release production runs, for a hotfix promote would refuse', async () => {
    octokit.current = github()
    labelInputs()
    await run({ readLedger: fakeLedger([ledgerRow(NEWER_RELEASE, 'e'.repeat(40))]).readLedger })
    expect(outputs).toEqual({ kind: 'hotfix', branch: `hotfix/${RELEASE}`, release: RELEASE, 'fixes-mrkdwn': '', promotable: 'no', 'production-release': NEWER_RELEASE })
    expect(core.warning).not.toHaveBeenCalled()
    expect(core.setFailed).not.toHaveBeenCalled()
  })
})

it('fails on an unknown mode', async () => {
  inputs.mode = 'deploy'
  await run()
  expect(core.setFailed).toHaveBeenCalledWith("unknown mode 'deploy'; expected one of verify, cut, report, release-kind, candidate-kind")
})
