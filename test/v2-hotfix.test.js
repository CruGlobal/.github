import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import { execFileSync } from 'node:child_process'
import { chmodSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import {
  CANDIDATE_LEDGER_TIMEOUT_MS,
  COMMITTER,
  PIPELINE_PATH,
  REASONS,
  HotfixRefusal,
  appWorkflowRuns,
  candidateKind,
  cherryPickSource,
  commitSubject,
  currentProduction,
  cutHotfix,
  escapeMrkdwn,
  fixesLine,
  gitIn,
  hotfixBranch,
  hotfixPromoteCheck,
  lockedBranchNote,
  normalReleaseFirst,
  normalizeRelease,
  pickTree,
  readProductionLedger,
  releaseFromRef,
  releaseKind,
  verifyHotfixRef
} from '../src/v2/hotfix.js'
import { deadlineRequests } from '../src/v2/deadline.js'
import { GitFixture, NEWER_RELEASE, PIPELINE, PROJECT, RELEASE, fakeLedger, isolateGitConfig, ledgerRow, standardApp } from './support/git-fixture.js'

// The hotfix logic against real git repositories (see support/git-fixture.js):
// cutting the branch the way hotfix.yml does, and the helpers promote and the
// hotfix run's report use. The deployment ledger and the GitHub API are
// stand-ins. build-candidate's check of a hotfix branch is in
// v2-hotfix-guard.test.js; a cut branch is run through it here too.

// Each test builds its own repositories, and a cut runs a few dozen git
// commands, so these tests get more time than the default.
vi.setConfig({ testTimeout: 60000 })
beforeAll(isolateGitConfig)

const fixtures = []
function app (options) {
  const fx = standardApp(options)
  fixtures.push(fx)
  return fx
}
afterAll(() => { for (const fx of fixtures) fx.cleanup() })

const BRANCH = `hotfix/${RELEASE}`
const BRANCH_REF = `refs/heads/${BRANCH}`
// What every refusal that sends a person to the hotfix branch adds.
const LOCKED = lockedBranchNote('main')
// How every workflow_change refusal starts, after saying why: the normal
// release first, then the hotfix by hand.
const FIRST = (fix) => normalReleaseFirst({ fix, branch: BRANCH, defaultBranch: 'main' })
// What a branch_not_clean refusal of the cut offers before LOCKED: the way
// past it that needs no one to push by hand.
const FRESH_WAY = (fx) => `To drop what is on it instead and start it again from ${fx.release.slice(0, 12)}, the commit production runs, run this workflow again with start-fresh.`

// Run cutHotfix from a fresh full-history clone, as hotfix.yml does.
async function cut (fx, { commit = fx.fix, expectedRelease = RELEASE, ledger, startFresh = false, expectedHead = '', rerun = false, git } = {}) {
  const fake = ledger ?? fakeLedger([ledgerRow(RELEASE, fx.release)])
  const runner = fx.clone()
  const result = await cutHotfix({ git: (git ?? gitIn)(runner), project: PROJECT, commit, expectedRelease, readLedger: fake.readLedger, startFresh, expectedHead, rerun })
  return { result, runner, calls: fake.calls }
}

async function refusal (promise) {
  try {
    await promise
  } catch (error) {
    if (error instanceof HotfixRefusal) return error
    throw error
  }
  throw new Error('expected a refusal, but it passed')
}

// Run build-candidate's check from a fresh clone of the pushed state.
function verify (fx, { ref = BRANCH_REF, sha, rows } = {}) {
  const fake = fakeLedger(rows ?? [ledgerRow(RELEASE, fx.release)])
  const runner = fx.clone()
  const head = sha ?? fx.originGit(['rev-parse', ref])
  return verifyHotfixRef({ git: gitIn(runner), ref, sha: head, defaultBranch: 'main', project: PROJECT, readLedger: fake.readLedger })
}

const show = (fx, rev, file) => fx.originGit(['show', `${rev}:${file}`])
const filesAt = (fx, rev) => fx.originGit(['ls-tree', '-r', '--name-only', rev]).split('\n')

// A repository with no history yet, for the cases standardApp cannot make.
function emptyApp () {
  const fx = new GitFixture()
  fixtures.push(fx)
  return fx
}

// Ten numbered lines, with some replaced: { 5: 'main five' }.
const tenLines = (changes = {}) => Array.from({ length: 10 }, (_, i) => changes[i + 1] ?? `line ${i + 1}`).join('\n') + '\n'
const CI = '.github/workflows/ci.yml'

describe('release and ref helpers', () => {
  it.each([
    ['release-2026-10-20-10140', 'release-2026-10-20-10140'],
    ['2026-10-20-10140', 'release-2026-10-20-10140'],
    ['  release-10012 \n', 'release-10012'],
    ['10012', 'release-10012']
  ])('normalizes %j to %s', (value, tag) => {
    expect(normalizeRelease(value)).toBe(tag)
  })

  it.each(['', 'release-', 'release-abc', '2026-10-20-', '10140\nfoo', 'candidate-2026-10-20-10140', 'release-2026-10-20-10140 x'])('refuses %j', (value) => {
    expect(normalizeRelease(value)).toBe('')
  })

  it('names the branch after the release and reads the release back from the ref', () => {
    expect(hotfixBranch(RELEASE)).toBe(BRANCH)
    expect(releaseFromRef(BRANCH_REF)).toBe(RELEASE)
    expect(releaseFromRef('refs/heads/hotfix/release-10012')).toBe('release-10012')
    for (const ref of ['refs/heads/hotfix/foo', 'refs/heads/main', `refs/heads/hotfix/${RELEASE}/x`, `refs/tags/hotfix/${RELEASE}`, 'refs/heads/hotfix/release-2026-10-20-10140\n']) {
      expect(releaseFromRef(ref), ref).toBe('')
    }
    expect(() => hotfixBranch('main')).toThrow(/not a release tag/)
  })

  it('reads the last "(cherry picked from commit X)" line, and only a full sha', () => {
    const a = 'a'.repeat(40)
    const b = 'b'.repeat(40)
    expect(cherryPickSource(`fix\n\n(cherry picked from commit ${a})\n`)).toBe(a)
    expect(cherryPickSource(`fix\n\n(cherry picked from commit ${a})\n(cherry picked from commit ${b})`)).toBe(b)
    expect(cherryPickSource('fix\n\n(cherry picked from commit abc1234)')).toBe('')
    expect(cherryPickSource(`fix (cherry picked from commit ${a})`)).toBe('')
    expect(cherryPickSource('fix')).toBe('')
  })

  it('reads what production runs now from the newest production row, failing closed', async () => {
    const sha = 'c'.repeat(40)
    const read = (answer) => currentProduction({ readLedger: fakeLedger(answer).readLedger, project: PROJECT, unconfirmed: 'cannot tell' })
    expect(await read([ledgerRow(NEWER_RELEASE, sha), ledgerRow(RELEASE, 'd'.repeat(40))])).toEqual({ revision: NEWER_RELEASE, sha })
    expect(await read([ledgerRow(RELEASE, 'not-a-sha')])).toEqual({ revision: RELEASE, sha: '' })
    // An outage is "try again later", not "production moved".
    await expect(read(new Error('HTTP 503'))).rejects.toMatchObject({ reason: REASONS.ledgerUnavailable, message: 'could not read the deployment ledger for example-app (HTTP 503), so cannot tell' })
    await expect(read([])).rejects.toMatchObject({ reason: REASONS.productionMoved })
    await expect(read([{ Sha: sha }])).rejects.toMatchObject({ reason: REASONS.productionMoved })
  })
})

describe('a git too old for --attr-source', () => {
  const pick = (git) => pickTree(git, { parent: 'a'.repeat(40), commit: 'b'.repeat(40), onto: 'c'.repeat(40) })

  // git 2.40 and older refuse the option outright.
  it('refuses when git does not know --attr-source', async () => {
    const git = async () => ({ code: 129, signal: null, stdout: '', stderr: 'unknown option: --attr-source=cccccccc\nusage: git [-v | --version]' })
    await expect(pick(git)).rejects.toThrow("checking a cherry-pick needs git 2.43 or later (git 2.40 and older refuse --attr-source, and 2.41 and 2.42 crash using it in merge-tree), and this runner's git refused the command (unknown option: --attr-source=cccccccc); refusing rather than checking with the checkout's .gitattributes")
  })

  // A git on the PATH that runs the real one, except that it sends itself
  // `signal` when its arguments include `when` (every time, by default).
  // With `version`, `git version` answers with it instead.
  async function withSignalledGit (signal, when, run, { version = '' } = {}) {
    const real = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim()
    const bin = mkdtempSync(path.join(tmpdir(), 'signalled-git-'))
    const answer = version ? `if [ "$1" = "version" ]; then echo "git version ${version}"; exit 0; fi\n` : ''
    writeFileSync(path.join(bin, 'git'), `#!/bin/sh\n${answer}for a in "$@"; do if [ -z "${when}" ] || [ "$a" = "${when}" ]; then kill -${signal} $$; fi; done\n[ -z "${when}" ] && kill -${signal} $$\nexec "${real}" "$@"\n`)
    chmodSync(path.join(bin, 'git'), 0o755)
    const pathBefore = process.env.PATH
    process.env.PATH = `${bin}${path.delimiter}${pathBefore}`
    try {
      return await run(bin)
    } finally {
      process.env.PATH = pathBefore
      rmSync(bin, { recursive: true, force: true })
    }
  }

  // git 2.41 and 2.42 take the option, and merge-tree then segfaults. A real
  // git process stands in for one, ended the way a crash ends it.
  it.each(['SEGV', 'ABRT'])('refuses as too old a git older than 2.43 that crashes with SIG%s, and says which', async (signal) => {
    await withSignalledGit(signal, '', async (bin) => {
      await expect(pick(gitIn(bin))).rejects.toThrow(`checking a cherry-pick needs git 2.43 or later (git 2.40 and older refuse --attr-source, and 2.41 and 2.42 crash using it in merge-tree), and this runner's git 2.42.0 crashed with SIG${signal}; refusing rather than checking with the checkout's .gitattributes`)
    }, { version: '2.42.0' })
  })

  it('does not call a git of 2.43 or later too old when it crashes', async () => {
    await withSignalledGit('SEGV', '', async (bin) => {
      const error = await pick(gitIn(bin)).catch((e) => e)
      expect(error.message).toBe("checking a cherry-pick did not finish: this runner's git 2.54.0 crashed with SIGSEGV. It is not too old for the check (that needs 2.43 or later), so the crash has another cause; refusing rather than checking with the checkout's .gitattributes")
    }, { version: '2.54.0' })
  })

  it('says so when a crashed git cannot say its version either', async () => {
    await withSignalledGit('SEGV', '', async (bin) => {
      await expect(pick(gitIn(bin))).rejects.toThrow("checking a cherry-pick needs git 2.43 or later (git 2.40 and older refuse --attr-source, and 2.41 and 2.42 crash using it in merge-tree), and this runner's git crashed with SIGSEGV, and its version could not be read; refusing rather than checking with the checkout's .gitattributes")
    })
  })

  // A runner out of memory, a cancelled run, or a mapped file cut short ends
  // git from outside, whatever its version. The check still stops.
  it.each([
    ['KILL', ' (the runner may have run out of memory, or the run was cancelled)'],
    ['TERM', ' (the run was cancelled, or the runner is shutting down)'],
    ['INT', ' (the run was cancelled)'],
    ['BUS', '']
  ])('stops without blaming git\'s version when git is killed by SIG%s', async (signal, why) => {
    await withSignalledGit(signal, '', async (bin) => {
      const error = await pick(gitIn(bin)).catch((e) => e)
      expect(error).toBeInstanceOf(Error)
      expect(error.message).toBe(`checking a cherry-pick did not finish: this runner's git was killed by SIG${signal}${why}`)
    })
  })

  it('does not call a cherry-pick killed by a runner out of memory a conflict or an old git', async () => {
    const fx = app()
    const runner = fx.clone()
    const before = fx.refs()
    const error = await withSignalledGit('KILL', 'cherry-pick', () => cutHotfix({ git: gitIn(runner), project: PROJECT, commit: fx.fix, expectedRelease: RELEASE, readLedger: fakeLedger([ledgerRow(RELEASE, fx.release)]).readLedger }).catch((e) => e))
    expect(error).not.toBeInstanceOf(HotfixRefusal)
    expect(error.message).toBe("cherry-picking the fix did not finish: this runner's git was killed by SIGKILL (the runner may have run out of memory, or the run was cancelled)")
    expect(fx.refs()).toEqual(before)
  })
})

describe('readProductionLedger', () => {
  const ok = (body) => ({ ok: true, status: 200, json: async () => body })

  it('reads production rows for the project, newest first', async () => {
    const fetchImpl = vi.fn(async () => ok({ Items: [ledgerRow(RELEASE, 'a'.repeat(40))] }))
    const items = await readProductionLedger({ project: 'example app', limit: 100, fetchImpl })
    expect(items).toHaveLength(1)
    expect(fetchImpl.mock.calls[0][0]).toBe('https://deploys.cru.org/deployments?project=example%20app&environment=production&limit=100')
  })

  it('retries a 5xx or no answer, and fails closed on anything it cannot read', async () => {
    const sleep = async () => {}
    const flaky = vi.fn()
      .mockRejectedValueOnce(new Error('socket hang up'))
      .mockResolvedValueOnce({ ok: false, status: 503 })
      .mockResolvedValueOnce(ok({ Items: [] }))
    expect(await readProductionLedger({ project: PROJECT, fetchImpl: flaky, sleep })).toEqual([])
    expect(flaky).toHaveBeenCalledTimes(3)

    await expect(readProductionLedger({ project: PROJECT, fetchImpl: async () => ({ ok: false, status: 403 }), sleep })).rejects.toThrow(/HTTP 403/)
    await expect(readProductionLedger({ project: PROJECT, fetchImpl: async () => ok({ nope: 1 }), sleep })).rejects.toThrow(/no Items array/)
    await expect(readProductionLedger({ project: PROJECT, fetchImpl: async () => ({ ok: true, status: 200, json: async () => { throw new SyntaxError('bad') } }), sleep })).rejects.toThrow(/not JSON/)
    await expect(readProductionLedger({ project: PROJECT, fetchImpl: async () => { throw new Error('down') }, sleep })).rejects.toThrow(/no answer/)
  })
})

describe('lockedBranchNote', () => {
  it('says a locked repo takes a normal release, or the ruleset lifted first', () => {
    expect(lockedBranchNote('main')).toBe("If a ruleset on the app repo lets only a GitHub App write hotfix/* branches, a person can't push, force-push or delete this branch: ship the fix in a normal release from main instead, or lift that ruleset for this repo first and put it back after.")
  })
})

describe('normalReleaseFirst', () => {
  // The first way out a workflow_change refusal gives must work on a repo
  // that locks its hotfix branches, so it is the normal release; the hotfix
  // by hand comes after it, with what a locked repo needs first.
  it('leads with the normal release, then the hotfix by hand and the ruleset', () => {
    const fix = 'ab'.repeat(20)
    const text = normalReleaseFirst({ fix, branch: 'hotfix/release-7', defaultBranch: 'trunk' })
    expect(text).toBe('abababababab is already on trunk, so it ships in the next normal release from trunk, along with everything else there that production does not run yet. To ship it as a hotfix instead, a person does it by hand and pushes hotfix/release-7 themselves. If a ruleset on the app repo lets only a GitHub App write hotfix/* branches, that push is refused, so lift that ruleset for this repo first and put it back after.')
    expect(text.indexOf('normal release')).toBeLessThan(text.indexOf('by hand'))
  })
})

describe('cutHotfix', () => {
  it('cuts hotfix/<release> from the live release, cherry-picks only the fix with -x, and pushes it', async () => {
    const fx = app()
    const before = fx.refs()
    const { result, calls } = await cut(fx)

    expect(result).toMatchObject({ release: RELEASE, branch: BRANCH, base: fx.release, commit: fx.fix, pushed: true, alreadyApplied: false, defaultBranch: 'main', warnings: [] })
    // The only change on the remote is the new branch: main and everything
    // else are exactly as they were.
    expect(fx.refs()).toEqual({ ...before, [BRANCH_REF]: result.head })
    // One commit on top of the release: the fix.
    expect(fx.originGit(['rev-list', '--parents', '-n', '1', result.head]).split(' ')).toEqual([result.head, fx.release])
    const message = fx.originGit(['log', '-1', '--format=%B', result.head])
    expect(message).toContain('fix: line 8 is off by one')
    expect(message).toContain(`(cherry picked from commit ${fx.fix})`)
    expect(fx.originGit(['log', '-1', '--format=%an <%ae>|%cn <%ce>', result.head])).toBe(`Example Dev <dev@example.org>|${COMMITTER.name} <${COMMITTER.email}>`)
    // The fix is in; main's unreleased work is not.
    expect(show(fx, result.head, 'app.js')).toContain('const line8 = 8 + 1')
    expect(show(fx, result.head, 'app.js')).toContain('const line6 = 6\n')
    expect(filesAt(fx, result.head)).not.toContain('db/migrate/002_drop_name.sql')
    // Production was checked at the start and again right before the push.
    expect(calls).toEqual([{ project: PROJECT, limit: 1 }, { project: PROJECT, limit: 1 }])
  })

  it('cuts a branch that build-candidate accepts', async () => {
    const fx = app()
    const { result } = await cut(fx)
    const verified = await verify(fx)
    expect(verified).toEqual({ release: RELEASE, base: fx.release, commits: [{ sha: result.head, source: fx.fix }] })
  })

  it('accepts a short sha and the release without its prefix', async () => {
    const fx = app()
    const { result } = await cut(fx, { commit: fx.fix.slice(0, 10).toUpperCase(), expectedRelease: ` ${RELEASE.slice('release-'.length)} ` })
    expect(result).toMatchObject({ branch: BRANCH, commit: fx.fix, pushed: true })
  })

  it('pushes nothing on a re-run: the fix is already on the branch', async () => {
    const fx = app()
    const first = await cut(fx)
    const after = fx.refs()
    const again = await cut(fx)
    expect(again.result).toMatchObject({ pushed: false, alreadyApplied: true, head: first.result.head, appliedAs: first.result.head })
    expect(fx.refs()).toEqual(after)
    // Nothing to push, so production is read only once.
    expect(again.calls).toHaveLength(1)
  })

  it('adds a second fix for the same release on top of the first', async () => {
    const fx = app()
    const first = await cut(fx)
    const second = fx.commit('fix: line 11 too', { 'app.js': fx.appWith({ 3: 'const line3 = 33', 6: 'const line6 = 66', 8: 'const line8 = 8 + 1', 11: 'const line11 = 11 + 1' }) })
    fx.push('main')
    const { result } = await cut(fx, { commit: second })
    expect(result).toMatchObject({ pushed: true, alreadyApplied: false })
    expect(fx.originGit(['rev-parse', `${result.head}^`])).toBe(first.result.head)
    expect(show(fx, result.head, 'app.js')).toMatch(/line8 = 8 \+ 1[\s\S]*line11 = 11 \+ 1/)
    const verified = await verify(fx)
    expect(verified.commits.map((c) => c.source)).toEqual([fx.fix, second])
  })

  it('stops on a conflict and pushes nothing, leaving the checkout as it was', async () => {
    const fx = app()
    // Line 6 differs between main and the release, so this change cannot apply.
    const conflicting = fx.commit('fix: line 6', { 'app.js': fx.appWith({ 3: 'const line3 = 33', 6: 'const line6 = 666', 8: 'const line8 = 8 + 1' }) })
    fx.push('main')
    const before = fx.refs()
    const runner = fx.clone()
    const headBefore = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: runner, encoding: 'utf8' })
    const error = await refusal(cutHotfix({ git: gitIn(runner), project: PROJECT, commit: conflicting, expectedRelease: RELEASE, readLedger: fakeLedger([ledgerRow(RELEASE, fx.release)]).readLedger }))
    expect(error.reason).toBe(REASONS.conflict)
    expect(error.message).toMatch(/conflicts in app\.js/)
    expect(error.message).toMatch(/Nothing was pushed/)
    expect(fx.refs()).toEqual(before)
    expect(execFileSync('git', ['rev-parse', 'HEAD'], { cwd: runner, encoding: 'utf8' })).toBe(headBefore)
    expect(execFileSync('git', ['status', '--porcelain'], { cwd: runner, encoding: 'utf8' })).toBe('')
  })

  it('refuses a stale expected-release and pushes nothing', async () => {
    const fx = app()
    const before = fx.refs()
    const ledger = fakeLedger([ledgerRow(NEWER_RELEASE, fx.fix), ledgerRow(RELEASE, fx.release)])
    const error = await refusal(cut(fx, { ledger }))
    expect(error.reason).toBe(REASONS.productionMoved)
    expect(error.message).toBe(`production is now running ${NEWER_RELEASE}, not ${RELEASE}, so this hotfix was asked for against a release that is no longer live; refusing to cut a hotfix. Nothing was pushed. Start a new hotfix for ${NEWER_RELEASE} if the fix is still needed`)
    expect(fx.refs()).toEqual(before)
  })

  it('refuses a bare build number against a dated release, with the fix in the message', async () => {
    const fx = app()
    const error = await refusal(cut(fx, { expectedRelease: '10140' }))
    expect(error.reason).toBe(REASONS.productionMoved)
    expect(error.message).toMatch(/is a bare build number, but production's release tag is dated \(release-2026-10-20-10140\); pass the full tag/)
  })

  it('refuses when production moves between the check and the push, and pushes nothing', async () => {
    const fx = app()
    const before = fx.refs()
    const ledger = fakeLedger([ledgerRow(RELEASE, fx.release)], [ledgerRow(NEWER_RELEASE, fx.fix), ledgerRow(RELEASE, fx.release)])
    const error = await refusal(cut(fx, { ledger }))
    expect(error.reason).toBe(REASONS.productionMoved)
    expect(error.message).toMatch(/production is now running release-2026-10-22-10150, not release-2026-10-20-10140.*refusing to push the hotfix branch\. Nothing was pushed/)
    expect(ledger.calls).toHaveLength(2)
    expect(fx.refs()).toEqual(before)
  })

  it.each([
    ['an unreadable ledger', new Error('the deployment ledger answered HTTP 503'), REASONS.ledgerUnavailable, /could not read the deployment ledger for example-app \(the deployment ledger answered HTTP 503\), so cannot confirm production is still running/],
    ['no production rows', [], REASONS.productionMoved, /the deployment ledger has no production rows for example-app/],
    ['a row with no Revision', [{ Sha: 'a'.repeat(40) }], REASONS.productionMoved, /has no Revision/]
  ])('fails closed on %s', async (_label, answer, reason, message) => {
    const fx = app()
    const before = fx.refs()
    const error = await refusal(cut(fx, { ledger: fakeLedger(answer) }))
    expect(error.reason).toBe(reason)
    expect(error.message).toMatch(message)
    expect(fx.refs()).toEqual(before)
  })

  it('refuses as ledger_unavailable when the ledger goes away right before the push', async () => {
    const fx = app()
    const before = fx.refs()
    const error = await refusal(cut(fx, { ledger: fakeLedger([ledgerRow(RELEASE, fx.release)], new Error('no answer from the deployment ledger')) }))
    expect(error.reason).toBe(REASONS.ledgerUnavailable)
    expect(error.message).toMatch(/refusing to push the hotfix branch\. Nothing was pushed/)
    expect(fx.refs()).toEqual(before)
  })

  it('refuses when the ledger names no commit for the live release', async () => {
    const fx = app()
    const error = await refusal(cut(fx, { ledger: fakeLedger([ledgerRow(RELEASE, undefined)]) }))
    expect(error.reason).toBe(REASONS.releaseCommitUnknown)
  })

  it('refuses a commit that is not on the default branch', async () => {
    const fx = app()
    fx.git(['checkout', '--quiet', '-b', 'feature', fx.release])
    const feature = fx.commit('unreviewed', { 'app.js': fx.appWith({ 8: 'const line8 = 800' }) })
    fx.push('feature')
    const error = await refusal(cut(fx, { commit: feature }))
    expect(error.reason).toBe(REASONS.notOnDefaultBranch)
    expect(error.message).toMatch(/is not on main\. A fix lands on main first/)
    expect(fx.refs()[BRANCH_REF]).toBeUndefined()
  })

  it('reads a short sha as a commit, never as a branch named like one', async () => {
    const fx = app()
    // A branch whose name is hex, pointing at main's unreleased migration.
    fx.push(`${fx.unreleased}:refs/heads/deadbeefcafe`)
    const error = await refusal(cut(fx, { commit: 'deadbeefcafe' }))
    expect(error.reason).toBe(REASONS.notOnDefaultBranch)
    expect(error.message).toMatch(/commit deadbeefcafe is not in the app repo/)
  })

  it('refuses a commit the repo does not have', async () => {
    const fx = app()
    const error = await refusal(cut(fx, { commit: 'deadbeefdeadbeef' }))
    expect(error.reason).toBe(REASONS.notOnDefaultBranch)
    expect(error.message).toMatch(/is not in the app repo/)
  })

  it('refuses a merge commit', async () => {
    const fx = app()
    fx.git(['checkout', '--quiet', '-b', 'feature', fx.fix])
    fx.commit('fix: line 11', { 'app.js': fx.appWith({ 3: 'const line3 = 33', 6: 'const line6 = 66', 8: 'const line8 = 8 + 1', 11: 'const line11 = 0' }) })
    fx.git(['checkout', '--quiet', 'main'])
    fx.git(['merge', '--quiet', '--no-ff', '-m', 'Merge pull request from feature', 'feature'])
    const merge = fx.git(['rev-parse', 'HEAD'])
    fx.push('main')
    const error = await refusal(cut(fx, { commit: merge }))
    expect(error.reason).toBe(REASONS.mergeCommit)
    expect(error.message).toMatch(/is a merge commit\. A hotfix needs the pull request's squash commit: picking a merge, or some of the commits it brought in, would ship code nobody reviewed as a whole\. Merge the fix with squash \(the repo's squash-only merge setting does this\)/)
    expect(error.message).not.toMatch(/one hotfix per commit/)
  })

  it('refuses a commit main reached only inside a merged pull request', async () => {
    const fx = app()
    // "wip" breaks line 11 and "tidy" fixes it; main was only ever at the merge.
    fx.git(['checkout', '--quiet', '-b', 'pr', fx.fix])
    const wip = fx.commit('wip', { 'app.js': fx.appWith({ 3: 'const line3 = 33', 6: 'const line6 = 66', 8: 'const line8 = 8 + 1', 11: 'const line11 = BROKEN' }) })
    fx.commit('tidy', { 'app.js': fx.appWith({ 3: 'const line3 = 33', 6: 'const line6 = 66', 8: 'const line8 = 8 + 1', 11: 'const line11 = 0' }) })
    fx.git(['checkout', '--quiet', 'main'])
    fx.git(['merge', '--quiet', '--no-ff', '-m', 'Merge pull request', 'pr'])
    fx.push('main')
    const before = fx.refs()
    const error = await refusal(cut(fx, { commit: wip }))
    expect(error.reason).toBe(REASONS.notOnDefaultBranch)
    expect(error.message).toMatch(/is on main only inside a pull request that was merged with a merge commit, so main never had exactly the code it makes\. Hotfix the pull request's squash commit instead/)
    expect(fx.refs()).toEqual(before)
  })

  it('refuses a fix that changes a workflow file, before anything is pushed, and says how to ship it by hand', async () => {
    const fx = app()
    const ci = fx.commit('fix: ci and line 11', { '.github/workflows/ci.yml': 'on: push\n', 'app.js': fx.appWith({ 3: 'const line3 = 33', 6: 'const line6 = 66', 8: 'const line8 = 8 + 1', 11: 'const line11 = 0' }) })
    fx.push('main')
    const before = fx.refs()
    const error = await refusal(cut(fx, { commit: ci }))
    expect(error.reason).toBe(REASONS.workflowChange)
    expect(error.message).toBe(`cherry-picking ${ci.slice(0, 12)} onto ${RELEASE} changes .github/workflows/ci.yml. This workflow never pushes a change to a workflow file: that needs the workflow scope, which its token does not get. ${FIRST(ci)} By hand: create ${BRANCH} at ${fx.release} (the commit production runs for ${RELEASE}), run git cherry-pick -x ${ci}, push the branch with a token that has the workflow scope, then run the app's pipeline-v2.yml on ${BRANCH}; build-candidate builds it. Refusing to cut a hotfix. Nothing was pushed`)
    expect(fx.refs()).toEqual(before)
  })

  it('refuses a workflow-changing fix onto an existing branch too, and says to add it there', async () => {
    const fx = app()
    await cut(fx)
    const ci = fx.commit('ci: tweak', { '.github/workflows/ci.yml': 'on: push\n' })
    fx.push('main')
    const before = fx.refs()
    const error = await refusal(cut(fx, { commit: ci }))
    expect(error.reason).toBe(REASONS.workflowChange)
    expect(error.message).toContain(`${FIRST(ci)} By hand: check out ${BRANCH} (it already exists), run git cherry-pick -x ${ci},`)
    expect(fx.refs()).toEqual(before)
  })

  it('adds a fix to a hotfix branch that holds a workflow-changing cherry-pick a person pushed by hand', async () => {
    const fx = app()
    // The person's fix to the app's own pipeline workflow, which this
    // workflow refuses to push, cherry-picked and pushed by hand.
    const gated = show(fx, fx.release, '.github/workflows/pipeline-v2.yml').replace('jobs:', 'permissions:\n  contents: read\njobs:') + '\n'
    const gate = fx.commit('ci: let the build gate pass a hotfix branch', { '.github/workflows/pipeline-v2.yml': gated })
    fx.push('main')
    fx.git(['checkout', '--quiet', '-b', 'hand', fx.release])
    fx.git(['cherry-pick', '-x', gate])
    const handPick = fx.git(['rev-parse', 'HEAD'])
    fx.push(`hand:${BRANCH_REF}`)

    const { result } = await cut(fx)
    expect(result).toMatchObject({ pushed: true, alreadyApplied: false, warnings: [] })
    expect(fx.originGit(['rev-parse', `${result.head}^`])).toBe(handPick)
    // What this run pushed changes no workflow file, so its token still
    // needs no workflow scope.
    expect(fx.originGit(['diff-tree', '-r', '--name-only', '--no-commit-id', handPick, result.head])).toBe('app.js')
    expect((await verify(fx)).commits.map((c) => c.source)).toEqual([gate, fx.fix])
  })

  it('says a branch that needs a person is not clean before giving by-hand steps for a workflow-changing fix', async () => {
    const fx = app()
    // Following the by-hand steps on this branch would only add to a branch
    // build-candidate refuses, so the run says what is wrong with it instead.
    fx.git(['checkout', '--quiet', '-b', 'hand', fx.release])
    fx.commit('quick tweak', { 'app.js': fx.appWith({ 3: 'const line3 = 33', 12: 'const line12 = 0' }) })
    fx.push(`hand:${BRANCH_REF}`)
    fx.git(['checkout', '--quiet', 'main'])
    const ci = fx.commit('ci: tweak', { '.github/workflows/ci.yml': 'on: push\n' })
    fx.push('main')
    const before = fx.refs()
    const error = await refusal(cut(fx, { commit: ci }))
    expect(error.reason).toBe(REASONS.branchNotClean)
    expect(error.message).toMatch(/already exists and is not a branch this workflow would cut: .* is not a cherry-pick/)
    expect(error.message).not.toMatch(/ships it by hand/)
    expect(fx.refs()).toEqual(before)
  })

  it('refuses a fix whose change a rename lands on a workflow file, though the fix names none', async () => {
    const fx = emptyApp()
    const WORKFLOW = '.github/workflows/x.yml'
    // main moved x.yml out of workflows after the release, then fixed it
    // there. Picked onto the release, the merge follows the move back, so the
    // pick changes the release's workflow file.
    fx.commit('initial', { 'app.js': 'a\n', [PIPELINE_PATH]: PIPELINE, [WORKFLOW]: tenLines() })
    fx.release = fx.commit('feature: line 2', { [WORKFLOW]: tenLines({ 2: 'release two' }) })
    fx.remove(WORKFLOW)
    fx.commit('move x out of workflows', { 'old/x.yml': tenLines({ 2: 'release two' }) })
    const fix = fx.commit('fix: x line 8', { 'old/x.yml': tenLines({ 2: 'release two', 8: 'main eight' }) })
    fx.push('main')
    expect(fx.git(['diff-tree', '-r', '--name-only', '--no-commit-id', `${fix}^`, fix])).toBe('old/x.yml')
    const before = fx.refs()
    const error = await refusal(cut(fx, { commit: fix }))
    expect(error.reason).toBe(REASONS.workflowChange)
    expect(error.message).toMatch(new RegExp(`^cherry-picking ${fix.slice(0, 12)} onto ${RELEASE} changes \\.github/workflows/x\\.yml\\. This workflow never pushes a change to a workflow file`))
    expect(error.message).toContain(`${FIRST(fix)} By hand: `)
    expect(fx.refs()).toEqual(before)
  })

  it('names what the pick changes when a rename lands a workflow fix outside .github/workflows', async () => {
    const fx = emptyApp()
    const WORKFLOW = '.github/workflows/x.yml'
    // The release has the file at old/x.yml; main moved it into workflows and
    // then fixed it there. Picked onto the release, the change lands on
    // old/x.yml, though the fix names the workflow file.
    fx.commit('initial', { 'app.js': 'a\n', [PIPELINE_PATH]: PIPELINE, 'old/x.yml': tenLines() })
    fx.release = fx.commit('feature: line 2', { 'old/x.yml': tenLines({ 2: 'release two' }) })
    fx.remove('old/x.yml')
    fx.commit('move x into workflows', { [WORKFLOW]: tenLines({ 2: 'release two' }) })
    const fix = fx.commit('fix: x line 8', { [WORKFLOW]: tenLines({ 2: 'release two', 8: 'main eight' }) })
    fx.push('main')
    const before = fx.refs()
    const error = await refusal(cut(fx, { commit: fix }))
    expect(error.reason).toBe(REASONS.workflowChange)
    expect(error.message).toBe(`cherry-picking ${fix.slice(0, 12)} onto ${RELEASE} changes old/x.yml, but ${fix.slice(0, 12)} changes .github/workflows/x.yml on main. This workflow leaves every fix that changes a workflow file to a person, even one whose pick lands outside .github/workflows. ${FIRST(fix)} By hand: create ${BRANCH} at ${fx.release} (the commit production runs for ${RELEASE}), run git cherry-pick -x ${fix}, push the branch, then run the app's pipeline-v2.yml on ${BRANCH}; build-candidate builds it. Refusing to cut a hotfix. Nothing was pushed`)
    // The pick changes no workflow file, so its push needs no workflow scope.
    expect(error.message).not.toContain('workflow scope')
    expect(fx.refs()).toEqual(before)
  })

  it('says a workflow-changing fix conflicts, rather than giving by-hand steps that would fail', async () => {
    const fx = app()
    // main moves the pipeline's build-candidate line twice; the release still
    // has the first value, so the second move conflicts there.
    const pin = (ref) => show(fx, fx.release, PIPELINE_PATH).replace('build-candidate.yml@v2', `build-candidate.yml@${ref}`) + '\n'
    fx.commit('ci: pin build-candidate to v2.15', { [PIPELINE_PATH]: pin('v2.15') })
    const repin = fx.commit('ci: pin build-candidate to v2.16', { [PIPELINE_PATH]: pin('v2.16') })
    fx.push('main')
    const before = fx.refs()
    const error = await refusal(cut(fx, { commit: repin }))
    expect(error.reason).toBe(REASONS.conflict)
    expect(error.message).toMatch(/conflicts in \.github\/workflows\/pipeline-v2\.yml/)
    expect(error.message).not.toMatch(/by hand/)
    expect(fx.refs()).toEqual(before)
  })

  // The release's .gitattributes merge every file with union, so
  // build-candidate would refuse the workflow fix however it was picked.
  function unionApp () {
    const fx = emptyApp()
    fx.commit('initial', { 'app.js': 'a\n', [PIPELINE_PATH]: PIPELINE, [CI]: tenLines(), '.gitattributes': '* merge=union\n' })
    fx.release = fx.commit('feature', { 'app.js': 'b\n' })
    fx.fix = fx.commit('ci: line 9', { [CI]: tenLines({ 9: 'main nine' }) })
    fx.push('main')
    return fx
  }

  it('names the merge driver and the way past it, instead of by-hand steps build-candidate would refuse', async () => {
    const fx = unionApp()
    const before = fx.refs()
    const error = await refusal(cut(fx))
    expect(error.reason).toBe(REASONS.workflowChange)
    expect(error.message).toBe(`cherry-picking ${fx.fix.slice(0, 12)} onto ${RELEASE} changes ${CI}. This workflow never pushes a change to a workflow file: that needs the workflow scope, which its token does not get. ${FIRST(fx.fix)} Shipping it by hand would not build yet: the .gitattributes on ${RELEASE} give ${CI} (merge attribute: union), and build-candidate builds a workflow change only when it merges with git's own merge. To ship it by hand, land a commit on main that gives workflow files git's own merge. The driver is set in .gitattributes, so add a \`.github/workflows/** merge\` line at the end of .gitattributes. Then run this workflow for that commit, check out ${BRANCH}, run git cherry-pick -x ${fx.fix}, push the branch with a token that has the workflow scope, and run the app's pipeline-v2.yml on ${BRANCH}. Refusing to cut a hotfix. Nothing was pushed`)
    expect(fx.refs()).toEqual(before)
  })

  // A release whose .gitattributes give workflow files a driver from
  // `attributes` (a path to its content), and a workflow fix on main.
  function driverApp (attributes) {
    const fx = emptyApp()
    fx.commit('initial', { 'app.js': 'a\n', [PIPELINE_PATH]: PIPELINE, [CI]: tenLines(), ...attributes })
    fx.release = fx.commit('feature', { 'app.js': 'b\n' })
    fx.fix = fx.commit('ci: line 9', { [CI]: tenLines({ 9: 'main nine' }) })
    fx.push('main')
    return fx
  }

  // Add `line` at the end of `file` on main, as a person following the
  // refusal would.
  function addAtEnd (fx, file, line) {
    return fx.commit('chore: workflow files merge with git\'s own merge', { [file]: `${show(fx, 'main', file)}\n${line}\n` })
  }

  // The way out's attributes commit cut with this workflow, then the fix
  // picked on top by hand, and build-candidate's check of the result.
  async function cutThenPick (fx, attributes, fix = fx.fix) {
    expect((await cut(fx, { commit: attributes })).result.pushed).toBe(true)
    fx.git(['fetch', '--quiet', 'origin'])
    fx.git(['checkout', '--quiet', '-b', 'hand', `origin/${BRANCH}`])
    fx.git(['cherry-pick', '-x', fix])
    fx.push(`hand:${BRANCH_REF}`)
    return (await verify(fx)).commits.map((c) => c.source)
  }

  it('names .github/.gitattributes, with a line written for that folder, when the driver is set there', async () => {
    const fx = driverApp({ '.github/.gitattributes': 'workflows/*.yml merge=union\n' })
    const error = await refusal(cut(fx))
    expect(error.reason).toBe(REASONS.workflowChange)
    expect(error.message).toContain("To ship it by hand, land a commit on main that gives workflow files git's own merge. The driver is set in .github/.gitattributes, so add a `workflows/** merge` line at the end of .github/.gitattributes. Then run this workflow for that commit, check out ")
    // Following it, word for word, builds.
    const attributes = addAtEnd(fx, '.github/.gitattributes', 'workflows/** merge')
    fx.push('main')
    expect(await cutThenPick(fx, attributes)).toEqual([attributes, fx.fix])
  })

  it('names the top-level .gitattributes when it sets the driver, not a deeper one that sets something else', async () => {
    // A line in .github/workflows/.gitattributes would work too, being
    // deeper, but that file does not set the driver, and changing it would
    // be a workflow change the hotfix workflow cannot cut.
    const fx = driverApp({ '.gitattributes': '* merge=union\n', '.github/workflows/.gitattributes': '*.yml text eol=lf\n' })
    const error = await refusal(cut(fx))
    expect(error.reason).toBe(REASONS.workflowChange)
    expect(error.message).toContain('The driver is set in .gitattributes, so add a `.github/workflows/** merge` line at the end of .gitattributes. Then run this workflow for that commit,')
    const attributes = addAtEnd(fx, '.gitattributes', '.github/workflows/** merge')
    fx.push('main')
    expect(await cutThenPick(fx, attributes)).toEqual([attributes, fx.fix])
  })

  it('puts the line at the end of the file, past a later line that sets the driver again', async () => {
    const fx = driverApp({ '.gitattributes': '* merge=union\n*.md text\n*.yml merge=union\n' })
    const error = await refusal(cut(fx))
    expect(error.message).toContain('so add a `.github/workflows/** merge` line at the end of .gitattributes.')
    expect(error.message).not.toContain('after the line that sets')
    const attributes = addAtEnd(fx, '.gitattributes', '.github/workflows/** merge')
    fx.push('main')
    expect(await cutThenPick(fx, attributes)).toEqual([attributes, fx.fix])
  })

  it('says a driver set in .github/workflows/.gitattributes means that commit ships by hand too', async () => {
    const fx = driverApp({ '.github/workflows/.gitattributes': '*.yml merge=union\n' })
    const before = fx.refs()
    const error = await refusal(cut(fx))
    expect(error.reason).toBe(REASONS.workflowChange)
    expect(error.message).toContain(`To ship it by hand, land a commit on main that gives workflow files git's own merge. The driver is set in .github/workflows/.gitattributes, so add a \`* merge\` line at the end of .github/workflows/.gitattributes. That commit changes a file under .github/workflows as well, so it ships by hand too, before the fix: create ${BRANCH} at ${fx.release} (the commit production runs for ${RELEASE}), run git cherry-pick -x <that commit>, then git cherry-pick -x ${fx.fix}, push the branch with a token that has the workflow scope, and run the app's pipeline-v2.yml on ${BRANCH}. Refusing`)
    expect(error.message).not.toContain('run this workflow for that commit')
    expect(fx.refs()).toEqual(before)
    // Following it, word for word, builds.
    const attributes = addAtEnd(fx, '.github/workflows/.gitattributes', '* merge')
    fx.push('main')
    fx.git(['checkout', '--quiet', '-b', 'hand', fx.release])
    fx.git(['cherry-pick', '-x', attributes])
    fx.git(['cherry-pick', '-x', fx.fix])
    fx.push(`hand:${BRANCH_REF}`)
    expect((await verify(fx)).commits.map((c) => c.source)).toEqual([attributes, fx.fix])
  })

  it('gives no steps when the .gitattributes file that sets the driver is given a driver too', async () => {
    // The driver is set under .github/workflows, and the top level gives
    // that .gitattributes file union as well, so build-candidate would
    // refuse a pick that changes it, as things stand.
    const fx = driverApp({ '.gitattributes': '* merge=union\n', '.github/workflows/.gitattributes': '*.yml merge=union\n' })
    const before = fx.refs()
    const error = await refusal(cut(fx))
    expect(error.reason).toBe(REASONS.workflowChange)
    expect(error.message).toContain('Shipping it by hand would not build as it stands: ')
    expect(error.message).toContain(`Changing that is a workflow change too: the driver is set in .github/workflows/.gitattributes, which is under .github/workflows too, and the .gitattributes there give it a driver as well (merge attribute: union), so build-candidate would refuse a pick that changes it for the same reason. A person needs to look at it. Refusing to cut a hotfix. Nothing was pushed`)
    expect(error.message.startsWith(`cherry-picking ${fx.fix.slice(0, 12)} onto ${RELEASE} changes ${CI}. This workflow never pushes a change to a workflow file: that needs the workflow scope, which its token does not get. ${FIRST(fx.fix)} Shipping it by hand would not build as it stands: `)).toBe(true)
    expect(error.message).not.toMatch(/To ship it by hand|cherry-pick -x/)
    expect(fx.refs()).toEqual(before)
  })

  it('names no file when the driver comes from the runner\'s own git config', async () => {
    // A top-level .gitattributes exists but sets nothing for workflow files;
    // the runner's core.attributesFile gives them union. A line in the
    // top-level file would win, but that file does not set the driver.
    const fx = driverApp({ '.gitattributes': '*.png binary\n' })
    const runner = fx.clone()
    writeFileSync(path.join(fx.root, 'runner-attributes'), '.github/workflows/* merge=union\n')
    execFileSync('git', ['config', 'core.attributesFile', path.join(fx.root, 'runner-attributes')], { cwd: runner })
    const error = await refusal(cutHotfix({ git: gitIn(runner), project: PROJECT, commit: fx.fix, expectedRelease: RELEASE, readLedger: fakeLedger([ledgerRow(RELEASE, fx.release)]).readLedger }))
    expect(error.reason).toBe(REASONS.workflowChange)
    expect(error.message).toContain(`give ${CI} (merge attribute: union)`)
    expect(error.message).toContain("To ship it by hand, land a commit on main that gives workflow files git's own merge. That takes a `merge` line for them at the end of the .gitattributes file that sets the driver, with its pattern written from that file's folder (in the top-level .gitattributes, `.github/workflows/** merge`). Then run this workflow")
    expect(error.message).not.toContain('The driver is set in')
  })

  it('leaves no shared index file behind in a clone that splits its index', async () => {
    const fx = driverApp({ '.github/.gitattributes': 'workflows/*.yml merge=union\n' })
    const runner = fx.clone()
    execFileSync('git', ['config', 'core.splitIndex', 'true'], { cwd: runner })
    execFileSync('git', ['update-index', '--split-index'], { cwd: runner })
    const shared = () => readdirSync(path.join(runner, '.git')).filter((file) => file.startsWith('sharedindex.')).sort()
    const before = shared()
    const error = await refusal(cutHotfix({ git: gitIn(runner), project: PROJECT, commit: fx.fix, expectedRelease: RELEASE, readLedger: fakeLedger([ledgerRow(RELEASE, fx.release)]).readLedger }))
    expect(error.message).toContain('The driver is set in .github/.gitattributes')
    expect(shared()).toEqual(before)
  })

  // A union release, and a fix that changes line 5 of `workflow` a second
  // time on main, which conflicts with git's own merge on the release.
  function hiddenConflictApp (workflow, { app = false } = {}) {
    const fx = emptyApp()
    fx.commit('initial', { 'app.js': tenLines(), [PIPELINE_PATH]: PIPELINE, [workflow]: tenLines(), '.gitattributes': '* merge=union\n' })
    fx.release = fx.commit('feature', { 'app.js': tenLines({ 3: 'release three' }) })
    fx.commit('line 5 A', { [workflow]: tenLines({ 5: 'main five A' }), ...(app ? { 'app.js': tenLines({ 3: 'main three' }) } : {}) })
    fx.fix = fx.commit('line 5 B', { [workflow]: tenLines({ 5: 'main five B' }), ...(app ? { 'app.js': tenLines({ 3: 'main three again' }) } : {}) })
    fx.push('main')
    return fx
  }

  it('refuses as a conflict a workflow fix that only a merge driver lets apply, rather than offering a way out that conflicts', async () => {
    // Onto the release the second change conflicts with git's own merge;
    // union only hides that by keeping both lines, and the way out would give
    // the file git's own merge again.
    const fx = hiddenConflictApp(CI)
    const before = fx.refs()
    const error = await refusal(cut(fx))
    expect(error.reason).toBe(REASONS.conflict)
    expect(error.message).toBe(`cherry-picking ${fx.fix.slice(0, 12)} onto ${RELEASE} conflicts in ${CI} with git's own merge. The .gitattributes on ${RELEASE} give ${CI} (merge attribute: union), which hides that conflict, but build-candidate builds a workflow change only when it merges with git's own merge. The fix needs a version that applies to ${RELEASE}: land one on main and hotfix that commit instead; refusing to cut a hotfix. Nothing was pushed`)
    expect(fx.refs()).toEqual(before)
  })

  it('sees that conflict in a workflow file whose name git would quote', async () => {
    // Without -z, git prints this name quoted and escaped, and the quoted
    // name does not start with .github/workflows/.
    const WORKFLOW = '.github/workflows/café.yml'
    const fx = hiddenConflictApp(WORKFLOW)
    const before = fx.refs()
    const error = await refusal(cut(fx))
    expect(error.reason).toBe(REASONS.conflict)
    expect(error.message).toMatch(new RegExp(`^cherry-picking ${fx.fix.slice(0, 12)} onto ${RELEASE} conflicts in \\.github/workflows/café\\.yml with git's own merge\\. `))
    expect(fx.refs()).toEqual(before)
  })

  it('names only the workflow files in that conflict, not the files the way out leaves alone', async () => {
    // app.js conflicts with git's own merge too, but keeps union after the
    // way out, so it is not part of what stops the fix.
    const fx = hiddenConflictApp(CI, { app: true })
    const error = await refusal(cut(fx))
    expect(error.reason).toBe(REASONS.conflict)
    expect(error.message).toContain(`conflicts in ${CI} with git's own merge. `)
    expect(error.message).not.toContain('app.js')
  })

  it('still offers the way out when only a file the way out leaves alone conflicts with git\'s own merge', async () => {
    // The fix's workflow change is clean; its app.js change conflicts, and
    // union resolves that. The way out gives only workflow files git's own
    // merge, so app.js keeps union and the pick by hand applies.
    const fx = emptyApp()
    fx.commit('initial', { 'app.js': tenLines(), [PIPELINE_PATH]: PIPELINE, [CI]: tenLines(), '.gitattributes': '* merge=union\n' })
    fx.release = fx.commit('feature', { 'app.js': tenLines({ 3: 'release three' }) })
    fx.commit('app: line 3', { 'app.js': tenLines({ 3: 'main three' }) })
    const fix = fx.commit('ci: line 9, and line 3 again', { [CI]: tenLines({ 9: 'main nine' }), 'app.js': tenLines({ 3: 'main three again' }) })
    fx.push('main')
    const error = await refusal(cut(fx, { commit: fix }))
    expect(error.reason).toBe(REASONS.workflowChange)
    expect(error.message).toContain('The driver is set in .gitattributes, so add a `.github/workflows/** merge` line at the end of .gitattributes.')
    const attributes = addAtEnd(fx, '.gitattributes', '.github/workflows/** merge')
    fx.push('main')
    expect(await cutThenPick(fx, attributes, fix)).toEqual([attributes, fix])
  })

  it('gives a branch build-candidate refuses for a merge driver the same way out build-candidate gives', async () => {
    // A person picked a workflow fix onto a union release by hand, and the
    // cut is asked to add a code fix to that branch.
    const fx = driverApp({ '.gitattributes': '* merge=union\n' })
    fx.git(['checkout', '--quiet', '-b', 'hand', fx.release])
    fx.git(['cherry-pick', '-x', fx.fix])
    fx.push(`hand:${BRANCH_REF}`)
    fx.git(['checkout', '--quiet', 'main'])
    const code = fx.commit('fix: app', { 'app.js': 'c\n' })
    fx.push('main')
    const before = fx.refs()
    const error = await refusal(cut(fx, { commit: code }))
    expect(error.reason).toBe(REASONS.branchNotClean)
    expect(error.message).toMatch(/A person needs to look at it; build-candidate refuses to build it as it is\. To build it, /)
    expect(error.message.endsWith(`To build it, move the branch back to ${fx.release.slice(0, 12)}, the commit that pick was made on. That takes a force push, and it also drops every pick made after that one. Then land a commit on main that gives workflow files git's own merge. The driver is set in .gitattributes, so add a \`.github/workflows/** merge\` line at the end of .gitattributes. Cut that commit onto the branch with the hotfix workflow, then check out the branch, run git cherry-pick -x ${fx.fix}, push the branch with a token that has the workflow scope, and run the app's pipeline-v2.yml on it. Pick again any later fixes the force push dropped. Once the branch builds, run this workflow again for ${code.slice(0, 12)}. ${FRESH_WAY(fx)} ${LOCKED}`)).toBe(true)
    expect(fx.refs()).toEqual(before)
  })

  it('says a person needs to look at a branch once, when the way out does not work as it stands', async () => {
    const fx = driverApp({ '.gitattributes': '* merge=union\n', '.github/workflows/.gitattributes': '*.yml merge=union\n' })
    fx.git(['checkout', '--quiet', '-b', 'hand', fx.release])
    fx.git(['cherry-pick', '-x', fx.fix])
    fx.push(`hand:${BRANCH_REF}`)
    fx.git(['checkout', '--quiet', 'main'])
    const code = fx.commit('fix: app', { 'app.js': 'c\n' })
    fx.push('main')
    const error = await refusal(cut(fx, { commit: code }))
    expect(error.reason).toBe(REASONS.branchNotClean)
    expect(error.message.match(/A person needs to look at it/g)).toHaveLength(1)
    expect(error.message).toContain('build-candidate refuses to build it as it is. The way past a merge driver is to move the branch back to before that pick and give workflow files git\'s own merge first, but as it stands that does not work: the driver is set in .github/workflows/.gitattributes, which is under .github/workflows too, and the .gitattributes there give it a driver as well (merge attribute: union), so build-candidate would refuse a pick that changes it for the same reason.')
  })

  it('builds once the way past a merge driver is followed', async () => {
    const fx = unionApp()
    // The commit the refusal asks for, cut with this workflow...
    const attributes = fx.commit('chore: workflow files merge with git\'s own merge', { '.gitattributes': '* merge=union\n.github/workflows/** merge\n' })
    fx.push('main')
    expect((await cut(fx, { commit: attributes })).result.pushed).toBe(true)
    // ...then the workflow fix picked on top by hand.
    fx.git(['fetch', '--quiet', 'origin'])
    fx.git(['checkout', '--quiet', '-b', 'hand', `origin/${BRANCH}`])
    fx.git(['cherry-pick', '-x', fx.fix])
    fx.push(`hand:${BRANCH_REF}`)
    expect((await verify(fx)).commits.map((c) => c.source)).toEqual([attributes, fx.fix])
  })

  it('pushes nothing on a run for a workflow-changing fix a person already put on the branch, as on any re-run', async () => {
    const fx = app()
    const ci = fx.commit('ci: tweak', { '.github/workflows/ci.yml': 'on: push\n' })
    fx.push('main')
    fx.git(['checkout', '--quiet', '-b', 'hand', fx.release])
    fx.git(['cherry-pick', '-x', ci])
    const handPick = fx.git(['rev-parse', 'HEAD'])
    fx.push(`hand:${BRANCH_REF}`)
    const before = fx.refs()
    const { result, calls } = await cut(fx, { commit: ci })
    // hotfix.yml dispatches the build again; nothing new is pushed.
    expect(result).toMatchObject({ branch: BRANCH, commit: ci, head: handPick, pushed: false, alreadyApplied: true, appliedAs: handPick })
    expect(fx.refs()).toEqual(before)
    expect(calls).toHaveLength(1)
  })

  it('checks the pick with the release\'s .gitattributes, not the checkout\'s', async () => {
    const fx = app()
    // This fix conflicts with the release on line 6. A union merge driver in
    // the runner's checkout would make it merge cleanly, so the pre-check and
    // the cherry-pick would disagree with build-candidate's check.
    const conflicting = fx.commit('fix: line 6', { 'app.js': fx.appWith({ 3: 'const line3 = 33', 6: 'const line6 = 666', 8: 'const line8 = 8 + 1' }) })
    fx.push('main')
    const runner = fx.clone()
    writeFileSync(path.join(runner, '.gitattributes'), 'app.js merge=union\n')
    const before = fx.refs()
    const error = await refusal(cutHotfix({ git: gitIn(runner), project: PROJECT, commit: conflicting, expectedRelease: RELEASE, readLedger: fakeLedger([ledgerRow(RELEASE, fx.release)]).readLedger }))
    expect(error.reason).toBe(REASONS.conflict)
    expect(fx.refs()).toEqual(before)
  })

  it('refuses a commit that is already in the live release', async () => {
    const fx = app()
    const error = await refusal(cut(fx, { commit: fx.initial }))
    expect(error.reason).toBe(REASONS.alreadyInRelease)
  })

  it('refuses a fix whose change is already in the release', async () => {
    const fx = app()
    // The same change as the release commit's, made again on main after a revert.
    fx.commit('revert line 3', { 'app.js': fx.appWith({ 6: 'const line6 = 66', 8: 'const line8 = 8 + 1' }) })
    const again = fx.commit('line 3 again', { 'app.js': fx.appWith({ 3: 'const line3 = 33', 6: 'const line6 = 66', 8: 'const line8 = 8 + 1' }) })
    fx.push('main')
    const error = await refusal(cut(fx, { commit: again }))
    expect(error.reason).toBe(REASONS.alreadyInRelease)
    expect(error.message).toMatch(/changes nothing/)
  })

  it('refuses to add to a hotfix branch that holds someone else\'s commit, and leaves it alone', async () => {
    const fx = app()
    fx.git(['checkout', '--quiet', '-b', 'hand', fx.release])
    fx.commit('quick tweak', { 'app.js': fx.appWith({ 3: 'const line3 = 33', 12: 'const line12 = 0' }) })
    fx.push(`hand:${BRANCH_REF}`)
    const before = fx.refs()
    const error = await refusal(cut(fx))
    expect(error.reason).toBe(REASONS.branchNotClean)
    expect(error.message).toMatch(/already exists and is not a branch this workflow would cut: .* is not a cherry-pick/)
    expect(error.message).toMatch(/left as it is, and nothing was pushed/)
    // A person can't fix the branch on a repo that locks it to the App.
    expect(error.message.endsWith(`A person needs to look at it; build-candidate refuses to build it as it is. ${FRESH_WAY(fx)} ${LOCKED}`)).toBe(true)
    expect(fx.refs()).toEqual(before)
  })

  it('adds to a hotfix branch that holds a cherry-pick someone made by hand', async () => {
    const fx = app()
    const other = fx.commit('fix: line 11', { 'app.js': fx.appWith({ 3: 'const line3 = 33', 6: 'const line6 = 66', 8: 'const line8 = 8 + 1', 11: 'const line11 = 0' }) })
    fx.push('main')
    fx.git(['checkout', '--quiet', '-b', 'hand', fx.release])
    fx.git(['cherry-pick', '-x', other])
    fx.push(`hand:${BRANCH_REF}`)
    const { result } = await cut(fx)
    expect(result.pushed).toBe(true)
    expect((await verify(fx)).commits.map((c) => c.source)).toEqual([other, fx.fix])
  })

  it('refuses an existing hotfix branch cut from main instead of the release', async () => {
    const fx = app()
    fx.push(`${fx.nearby}:${BRANCH_REF}`)
    const error = await refusal(cut(fx))
    expect(error.reason).toBe(REASONS.branchNotClean)
    // main's unreleased commits are on it, and none of them is a cherry-pick.
    expect(error.message).toContain(`${fx.unreleased.slice(0, 12)} is not a cherry-pick`)
  })

  it('refuses an existing hotfix branch that does not start at the release', async () => {
    const fx = app()
    fx.git(['checkout', '--quiet', '-b', 'old', fx.initial])
    fx.git(['cherry-pick', '-x', fx.fix])
    fx.push(`old:${BRANCH_REF}`)
    const error = await refusal(cut(fx))
    expect(error.reason).toBe(REASONS.branchNotClean)
    expect(error.message).toMatch(/does not start at .*, the commit of the release it is named after/)
  })

  it('refuses as branch_moved when the branch changes during the run, and keeps the other change', async () => {
    const fx = app()
    const other = fx.commit('fix: line 11', { 'app.js': fx.appWith({ 3: 'const line3 = 33', 6: 'const line6 = 66', 8: 'const line8 = 8 + 1', 11: 'const line11 = 0' }) })
    fx.push('main')
    let raced = ''
    // Someone pushes a cherry-pick to the branch between the run's first read
    // and its push.
    const ledger = fakeLedger([ledgerRow(RELEASE, fx.release)], () => {
      fx.git(['checkout', '--quiet', '-b', 'racer', fx.release])
      fx.git(['cherry-pick', '-x', other])
      raced = fx.git(['rev-parse', 'HEAD'])
      fx.push(`racer:${BRANCH_REF}`)
      return [ledgerRow(RELEASE, fx.release)]
    })
    const error = await refusal(cut(fx, { ledger }))
    expect(error.reason).toBe(REASONS.branchMoved)
    expect(fx.refs()[BRANCH_REF]).toBe(raced)
  })

  // A re-run is refused the same way, so these are refusals with their own
  // reason word, not errors that ask for a re-run.
  it.each([
    ['a ruleset', 'error: GH013: Repository rule violations found for refs/heads/hotfix/x.'],
    ['a token that may not write', 'Permission to example-org/example-app.git denied to example-user.']
  ])('refuses as push_refused when %s refuses the push, and says to push as the App or lift the ruleset', async (_label, said) => {
    const fx = app()
    writeFileSync(path.join(fx.origin, 'hooks', 'pre-receive'), `#!/bin/sh\necho "${said}" >&2\nexit 1\n`)
    chmodSync(path.join(fx.origin, 'hooks', 'pre-receive'), 0o755)
    const before = fx.refs()
    const error = await refusal(cut(fx))
    expect(error.reason).toBe(REASONS.pushRefused)
    expect(REASONS.pushRefused).toBe('push_refused')
    expect(error.message).toMatch(new RegExp(`^the app repo refused the push of ${BRANCH} \\(.*\\)\\. Nothing was pushed, and running the hotfix again won't help until the cause is fixed\\. When a ruleset on the app repo lets only a GitHub App create or update hotfix/\\* branches, push as that App \\(set push-app-client-id, push-app-key-secret-id and push-app-key-role-arn\\), or lift that ruleset for this repo\\. Otherwise authz-token needs contents: write on the app repo, and no ruleset may block it creating or updating hotfix/\\* branches$`))
    expect(fx.refs()).toEqual(before)
    // A second run is refused the same way, and still pushes nothing.
    expect((await refusal(cut(fx))).reason).toBe(REASONS.pushRefused)
    expect(fx.refs()).toEqual(before)
  })

  it.each([
    ['release-abc', 'invalid expected-release'],
    ['10140\nrelease-1', 'invalid expected-release'],
    ['', 'invalid expected-release']
  ])('refuses expected-release %j without reading anything', async (expectedRelease, message) => {
    const fx = app()
    const ledger = fakeLedger(new Error('must not be read'))
    const error = await refusal(cut(fx, { expectedRelease, ledger }))
    expect(error.reason).toBe(REASONS.invalidInput)
    expect(error.message).toContain(message)
    expect(error.message).not.toMatch(/\n/)
    expect(ledger.calls).toEqual([])
  })

  it.each(['main', 'HEAD~1', 'abc', 'a'.repeat(41), '--all'])('refuses commit %j without reading anything', async (commit) => {
    const fx = app()
    const ledger = fakeLedger(new Error('must not be read'))
    const error = await refusal(cut(fx, { commit, ledger }))
    expect(error.reason).toBe(REASONS.invalidInput)
    expect(ledger.calls).toEqual([])
  })

  it('refuses before the push when the release has no pipeline-v2.yml', async () => {
    const fx = app({ pipeline: null })
    const before = fx.refs()
    const error = await refusal(cut(fx))
    expect(error.reason).toBe(REASONS.noPipeline)
    expect(fx.refs()).toEqual(before)
  })

  it('warns when the app pins an older build-candidate, and still pushes', async () => {
    const fx = app({ pipeline: 'on:\n  workflow_dispatch:\njobs:\n  build:\n    uses: CruGlobal/.github/.github/workflows/build-candidate.yml@v2.10.0\n' })
    const { result } = await cut(fx)
    expect(result.pushed).toBe(true)
    expect(result.warnings).toEqual([expect.stringMatching(/calls build-candidate\.yml@v2\.10\.0\. A build-candidate release older than the one that added hotfix builds refuses hotfix branches/)])
  })
})

describe('cutHotfix with start-fresh', () => {
  // A second fix on main, on a line the first fix does not touch, so it
  // picks cleanly onto the release with or without the first.
  function otherFix (fx) {
    const sha = fx.commit('fix: line 11', { 'app.js': fx.appWith({ 3: 'const line3 = 33', 6: 'const line6 = 66', 8: 'const line8 = 8 + 1', 11: 'const line11 = 0' }) })
    fx.push('main')
    return sha
  }
  const parentsOf = (fx, sha) => fx.originGit(['rev-list', '--parents', '-n', '1', sha]).split(' ').slice(1)

  it('changes nothing when the branch does not exist: the branch is cut from the release as usual', async () => {
    const fx = app()
    const before = fx.refs()
    const { result, calls } = await cut(fx, { startFresh: true })
    expect(result).toMatchObject({ branch: BRANCH, base: fx.release, commit: fx.fix, pushed: true, alreadyApplied: false, startFresh: { outcome: 'no_branch', from: '', dropped: [] } })
    expect(fx.refs()).toEqual({ ...before, [BRANCH_REF]: result.head })
    expect(parentsOf(fx, result.head)).toEqual([fx.release])
    expect(calls).toHaveLength(2)
  })

  it('has nothing to drop when the branch is at the commit production runs, and picks the fix onto it', async () => {
    const fx = app()
    fx.push(`${fx.release}:${BRANCH_REF}`)
    const { result } = await cut(fx, { startFresh: true })
    expect(result).toMatchObject({ pushed: true, alreadyApplied: false, startFresh: { outcome: 'at_base', from: fx.release, dropped: [] } })
    expect(fx.refs()[BRANCH_REF]).toBe(result.head)
    expect(parentsOf(fx, result.head)).toEqual([fx.release])
  })

  it('drops the picks already on the branch, says which, and starts it again from the commit production runs', async () => {
    const fx = app()
    const other = otherFix(fx)
    const first = await cut(fx, { commit: other })
    const { result, calls } = await cut(fx, { startFresh: true })
    expect(result).toMatchObject({ pushed: true, alreadyApplied: false, appliedAs: result.head })
    expect(result.startFresh).toEqual({ outcome: 'replaced', from: first.result.head, dropped: [{ sha: first.result.head, subject: 'fix: line 11' }], released: [], releasedUnknown: '' })
    // The branch is the release plus this fix, and nothing else.
    expect(fx.refs()[BRANCH_REF]).toBe(result.head)
    expect(parentsOf(fx, result.head)).toEqual([fx.release])
    expect(show(fx, result.head, 'app.js')).toContain('const line8 = 8 + 1')
    expect(show(fx, result.head, 'app.js')).toContain('const line11 = 11\n')
    expect((await verify(fx)).commits.map((c) => c.source)).toEqual([fx.fix])
    // Production was still read twice: at the start and right before the push.
    expect(calls).toHaveLength(2)
  })

  it('picks the fix again onto the release when it is on the branch among other picks', async () => {
    const fx = app()
    const first = await cut(fx)
    const other = otherFix(fx)
    const second = await cut(fx, { commit: other })
    const { result } = await cut(fx, { startFresh: true })
    expect(result).toMatchObject({ pushed: true, alreadyApplied: false })
    expect(result.startFresh.dropped.map(({ sha }) => sha)).toEqual([first.result.head, second.result.head])
    expect(parentsOf(fx, result.head)).toEqual([fx.release])
    expect((await verify(fx)).commits.map((c) => c.source)).toEqual([fx.fix])
  })

  it('adds the fix on top of the picks already there without start-fresh, as before', async () => {
    const fx = app()
    const other = otherFix(fx)
    const first = await cut(fx, { commit: other })
    const { result } = await cut(fx, { startFresh: false })
    expect(result).toMatchObject({ pushed: true, startFresh: null })
    expect(parentsOf(fx, result.head)).toEqual([first.result.head])
    expect((await verify(fx)).commits.map((c) => c.source)).toEqual([other, fx.fix])
  })

  it('pushes nothing on a re-run of a start-fresh run that pushed', async () => {
    const fx = app()
    await cut(fx, { commit: otherFix(fx) })
    const first = await cut(fx, { startFresh: true })
    const after = fx.refs()
    const again = await cut(fx, { startFresh: true, rerun: true })
    expect(again.result).toMatchObject({ pushed: false, alreadyApplied: true, head: first.result.head, appliedAs: first.result.head })
    expect(again.result.startFresh).toEqual({ outcome: 'only_this_fix', from: first.result.head, dropped: [], released: [], releasedUnknown: '' })
    expect(fx.refs()).toEqual(after)
    expect(again.calls).toHaveLength(1)
  })

  // What a start-fresh re-run that would drop commits is refused with.
  const RERUN = (held) => `this is a re-run of a start-fresh run, and ${BRANCH} holds ${held}. A re-run cannot tell whether they are what this run was asked to drop, or fixes other runs added after its first attempt pushed, so it neither drops them nor keeps them. It was left as it is, nothing was pushed, and no build was dispatched. Start a new run of this workflow: with start-fresh to drop them (give the branch's head as expected-head to drop only what you looked at), or without it to keep them and add the fix on top`
  const short12 = (sha) => sha.slice(0, 12)

  // Run 1 (start-fresh, this fix) pushes, then fails at the build dispatch.
  // Run 2 (another fix, without start-fresh) adds its pick on top. A re-run
  // of run 1 cannot tell that branch from one that already held both before
  // run 1 started (the next test), so it refuses rather than guess.
  it('refuses as start_fresh_rerun on a re-run whose branch holds this fix and more, and changes nothing', async () => {
    const fx = app()
    const other = otherFix(fx)
    await cut(fx, { commit: other })
    const first = await cut(fx, { startFresh: true })
    const second = await cut(fx, { commit: other })
    expect(parentsOf(fx, second.result.head)).toEqual([first.result.head])
    const before = fx.refs()
    const fake = fakeLedger([ledgerRow(RELEASE, fx.release)])
    const error = await refusal(cut(fx, { startFresh: true, rerun: true, ledger: fake }))
    expect(error.reason).toBe(REASONS.startFreshRerun)
    expect(REASONS.startFreshRerun).toBe('start_fresh_rerun')
    expect(error.message).toBe(RERUN(`2 commits the release does not (${short12(first.result.head)}, ${short12(second.result.head)})`))
    expect(fx.refs()).toEqual(before)
    // Refused before the second read, the one right before the push.
    expect(fake.calls).toHaveLength(1)
    // A new run without start-fresh keeps them: the fix is already there.
    const keep = await cut(fx)
    expect(keep.result).toMatchObject({ pushed: false, alreadyApplied: true, head: second.result.head })
    // A new run with start-fresh drops them.
    const fresh = await cut(fx, { startFresh: true })
    expect(fresh.result.startFresh.dropped.map(({ sha }) => sha)).toEqual([first.result.head, second.result.head])
    expect(parentsOf(fx, fresh.result.head)).toEqual([fx.release])
  })

  // The branch already held this fix and another before the run, and its
  // first attempt never pushed (cancelled while queued, or refused before the
  // push). A re-run must not keep what the person asked to drop.
  it('refuses as start_fresh_rerun when the first attempt never pushed, rather than keep what it was asked to drop', async () => {
    const fx = app()
    const first = await cut(fx)
    const second = await cut(fx, { commit: otherFix(fx) })
    const before = fx.refs()
    const error = await refusal(cut(fx, { startFresh: true, rerun: true }))
    expect(error.reason).toBe(REASONS.startFreshRerun)
    expect(error.message).toBe(RERUN(`2 commits the release does not (${short12(first.result.head)}, ${short12(second.result.head)})`))
    expect(fx.refs()).toEqual(before)
  })

  it('refuses as start_fresh_rerun on a re-run when the first commit on the branch is not a pick of this fix', async () => {
    const fx = app()
    const first = await cut(fx, { commit: otherFix(fx) })
    const before = fx.refs()
    const error = await refusal(cut(fx, { startFresh: true, rerun: true }))
    expect(error.reason).toBe(REASONS.startFreshRerun)
    expect(error.message).toBe(RERUN(`1 commit the release does not (${short12(first.result.head)})`))
    expect(fx.refs()).toEqual(before)
  })

  it('names ten commits by short sha in the refusal, then how many more, and never a subject', async () => {
    const fx = app()
    fx.git(['checkout', '--quiet', '-b', 'hand', fx.release])
    // One git call for all twelve: the fixture's clock moves a day for each
    // call it makes, and runs out of October.
    const date = '2026-10-28T12:00:00Z'
    execFileSync('sh', ['-c', 'for i in $(seq 0 11); do echo "$i" > "note-$i.txt" && git add "note-$i.txt" && git commit --quiet -m "##[error]tweak $i"; done'], {
      cwd: fx.dev,
      env: { ...process.env, GIT_AUTHOR_NAME: 'Example Dev', GIT_AUTHOR_EMAIL: 'dev@example.com', GIT_COMMITTER_NAME: 'Example Dev', GIT_COMMITTER_EMAIL: 'dev@example.com', GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date }
    })
    const made = fx.git(['rev-list', '--reverse', `${fx.release}..hand`]).split('\n')
    expect(made).toHaveLength(12)
    fx.push(`hand:${BRANCH_REF}`)
    const error = await refusal(cut(fx, { startFresh: true, rerun: true }))
    expect(error.message).toBe(RERUN(`12 commits the release does not (${made.slice(0, 10).map(short12).join(', ')}, and 2 more)`))
    expect(error.message).not.toContain('tweak')
  })

  // An earlier attempt's push would have moved the branch off the head the
  // person saw, so a branch still there was never pushed by this run.
  it('starts the branch again on a re-run when the branch is still at expected-head', async () => {
    const fx = app()
    const first = await cut(fx, { commit: otherFix(fx) })
    const second = await cut(fx)
    const { result } = await cut(fx, { startFresh: true, rerun: true, expectedHead: second.result.head })
    expect(result).toMatchObject({ pushed: true, alreadyApplied: false })
    expect(result.startFresh).toMatchObject({ outcome: 'replaced', from: second.result.head, dropped: [{ sha: first.result.head, subject: 'fix: line 11' }, { sha: second.result.head, subject: 'fix: line 8 is off by one' }] })
    expect(fx.refs()[BRANCH_REF]).toBe(result.head)
    expect(parentsOf(fx, result.head)).toEqual([fx.release])
  })

  it('replaces a branch at expected-head, read in any case and with spaces around it', async () => {
    const fx = app()
    const first = await cut(fx, { commit: otherFix(fx) })
    const { result } = await cut(fx, { startFresh: true, expectedHead: ` ${first.result.head.toUpperCase()}\n` })
    expect(result).toMatchObject({ pushed: true, startFresh: { outcome: 'replaced', from: first.result.head } })
    expect(parentsOf(fx, result.head)).toEqual([fx.release])
  })

  // Another person's hotfix landed after this one looked at the branch, and
  // before the run read it: the run's own lease would not catch that.
  it.each([false, true])('refuses as branch_moved when the branch is not at expected-head and start-fresh would drop from it (re-run: %s)', async (rerun) => {
    const fx = app()
    const other = otherFix(fx)
    const seen = (await cut(fx, { commit: other })).result.head
    const landed = (await cut(fx)).result.head
    const before = fx.refs()
    const error = await refusal(cut(fx, { startFresh: true, rerun, expectedHead: seen }))
    expect(error.reason).toBe(REASONS.branchMoved)
    expect(error.message).toBe(`${BRANCH} is at ${short12(landed)}, not at ${short12(seen)}, the head expected-head names, so it changed after it was looked at, and start-fresh would drop what nobody looked at. It holds 2 commits the release does not (${short12(seen)}, ${short12(landed)}). It was left as it is, and nothing was pushed. Look at the branch again, then run this workflow with start-fresh and its head now as expected-head, or without start-fresh to add the fix on top`)
    expect(fx.refs()).toEqual(before)
  })

  // start-fresh drops nothing from these, so a head that moved does not
  // matter.
  it('goes on when the branch moved from expected-head but start-fresh drops nothing from it', async () => {
    const elsewhere = 'a'.repeat(40)
    // No branch at all.
    const none = app()
    const cutNone = await cut(none, { startFresh: true, rerun: true, expectedHead: elsewhere })
    expect(cutNone.result).toMatchObject({ pushed: true, startFresh: { outcome: 'no_branch' } })
    // At the release.
    const atBase = app()
    atBase.push(`${atBase.release}:${BRANCH_REF}`)
    const cutAtBase = await cut(atBase, { startFresh: true, rerun: true, expectedHead: elsewhere })
    expect(cutAtBase.result).toMatchObject({ pushed: true, startFresh: { outcome: 'at_base' } })
    // Only this fix, as another start-fresh run for it leaves the branch.
    const only = app()
    const done = await cut(only, { startFresh: true })
    const cutOnly = await cut(only, { startFresh: true, rerun: true, expectedHead: elsewhere })
    expect(cutOnly.result).toMatchObject({ pushed: false, alreadyApplied: true, head: done.result.head, startFresh: { outcome: 'only_this_fix' } })
    // Behind the release: replaced, but nothing is dropped.
    const behind = app()
    behind.push(`${behind.initial}:${BRANCH_REF}`)
    const cutBehind = await cut(behind, { startFresh: true, rerun: true, expectedHead: elsewhere })
    expect(cutBehind.result).toMatchObject({ pushed: true, startFresh: { outcome: 'replaced', from: behind.initial, dropped: [] } })
  })

  it('starts a branch behind the release again on a re-run without expected-head, since it drops nothing', async () => {
    const fx = app()
    fx.push(`${fx.initial}:${BRANCH_REF}`)
    const { result } = await cut(fx, { startFresh: true, rerun: true })
    expect(result).toMatchObject({ pushed: true, startFresh: { outcome: 'replaced', from: fx.initial, dropped: [] } })
    expect(parentsOf(fx, result.head)).toEqual([fx.release])
  })

  it.each([
    ['a short sha', 'abc1234'],
    ['39 hex characters', 'a'.repeat(39)],
    ['41 hex characters', 'a'.repeat(41)],
    ['a sha that is not hex', 'g'.repeat(40)],
    ['a branch name', BRANCH]
  ])('refuses an expected-head that is %s as invalid_input, before reading anything', async (_label, value) => {
    const fx = app()
    const before = fx.refs()
    const fake = fakeLedger([ledgerRow(RELEASE, fx.release)])
    const error = await refusal(cut(fx, { startFresh: true, expectedHead: value, ledger: fake }))
    expect(error.reason).toBe(REASONS.invalidInput)
    expect(error.message).toBe(`invalid expected-head '${value}'; expected the full sha (40 hex characters) of the hotfix branch's head as it was looked at. Refusing to cut a hotfix. Nothing was pushed`)
    expect(fake.calls).toEqual([])
    expect(fx.refs()).toEqual(before)
  })

  it('refuses expected-head without start-fresh as invalid_input, before reading anything', async () => {
    const fx = app()
    const fake = fakeLedger([ledgerRow(RELEASE, fx.release)])
    const error = await refusal(cut(fx, { expectedHead: 'a'.repeat(40), ledger: fake }))
    expect(error.reason).toBe(REASONS.invalidInput)
    expect(error.message).toBe('expected-head is only read with start-fresh: it names the branch head start-fresh may drop, and without start-fresh the fix goes on top of the branch and drops nothing. Leave it empty, or set start-fresh. Refusing to cut a hotfix. Nothing was pushed')
    expect(fake.calls).toEqual([])
  })

  // Promote's GitHub Release tags the commit it promotes, so a release tag
  // on a dropped commit says production ran it once.
  it('names the release tags on the commits it drops, lightweight or annotated, and only those', async () => {
    const fx = app()
    const other = otherFix(fx)
    const first = await cut(fx)
    const second = await cut(fx, { commit: other })
    fx.git(['tag', '--annotate', '--message', 'a release', NEWER_RELEASE, first.result.head], fx.origin)
    fx.originGit(['tag', 'release-2026-10-23-10160', second.result.head])
    fx.originGit(['tag', 'release-10170', second.result.head])
    // Not a release tag, and a release tag on a commit it keeps.
    fx.originGit(['tag', 'v1.2.3', second.result.head])
    fx.originGit(['tag', RELEASE, fx.release])
    const { result } = await cut(fx, { startFresh: true })
    expect(result.pushed).toBe(true)
    expect(result.startFresh).toMatchObject({
      outcome: 'replaced',
      released: [{ sha: first.result.head, tags: [NEWER_RELEASE] }, { sha: second.result.head, tags: ['release-10170', 'release-2026-10-23-10160'] }],
      releasedUnknown: ''
    })
  })

  it('still pushes, saying why, when the release tags cannot be read', async () => {
    const fx = app()
    await cut(fx, { commit: otherFix(fx) })
    const noTags = (dir) => {
      const git = gitIn(dir)
      return (args, opts) => args[0] === 'ls-remote' && args.includes('--tags')
        ? Promise.resolve({ code: 128, stdout: '', stderr: 'fatal: unable to access the remote\n' })
        : git(args, opts)
    }
    const { result } = await cut(fx, { startFresh: true, git: noTags })
    expect(result.pushed).toBe(true)
    expect(result.startFresh).toMatchObject({ outcome: 'replaced', released: [], releasedUnknown: 'listing the release tags failed (git exit 128: fatal: unable to access the remote)' })
  })

  it('starts a branch behind the release again with a lease, dropping nothing', async () => {
    const fx = app()
    fx.push(`${fx.initial}:${BRANCH_REF}`)
    const { result } = await cut(fx, { startFresh: true })
    expect(result).toMatchObject({ pushed: true, startFresh: { outcome: 'replaced', from: fx.initial, dropped: [] } })
    expect(fx.refs()[BRANCH_REF]).toBe(result.head)
    expect(parentsOf(fx, result.head)).toEqual([fx.release])
  })

  it('drops a branch the cut refuses as branch_not_clean, which no one can reset by hand on a locked repo', async () => {
    const fx = app()
    fx.git(['checkout', '--quiet', '-b', 'hand', fx.release])
    const tweak = fx.commit('quick tweak', { 'app.js': fx.appWith({ 3: 'const line3 = 33', 12: 'const line12 = 0' }) })
    fx.push(`hand:${BRANCH_REF}`)
    expect((await refusal(cut(fx))).reason).toBe(REASONS.branchNotClean)
    const { result } = await cut(fx, { startFresh: true })
    expect(result.startFresh).toEqual({ outcome: 'replaced', from: tweak, dropped: [{ sha: tweak, subject: 'quick tweak' }], released: [], releasedUnknown: '' })
    expect((await verify(fx)).commits.map((c) => c.source)).toEqual([fx.fix])
  })

  // The lease is on the branch's head as the run read it, so a branch that
  // moved is refused even when the push would be a fast-forward of where it
  // went (back to the release).
  it.each([
    ['someone picks another fix onto it', (fx, other) => {
      fx.git(['checkout', '--quiet', '-b', 'racer', fx.release])
      fx.git(['cherry-pick', '-x', other])
      return fx.git(['rev-parse', 'HEAD'])
    }],
    ['someone moves it back to the release', (fx) => fx.release]
  ])('refuses as branch_moved when %s before the push, and keeps that change', async (_label, race) => {
    const fx = app()
    const other = otherFix(fx)
    await cut(fx, { commit: other })
    let raced = ''
    const ledger = fakeLedger([ledgerRow(RELEASE, fx.release)], () => {
      raced = race(fx, other)
      fx.push(`+${raced}:${BRANCH_REF}`)
      return [ledgerRow(RELEASE, fx.release)]
    })
    const error = await refusal(cut(fx, { ledger, startFresh: true }))
    expect(error.reason).toBe(REASONS.branchMoved)
    expect(error.message).toBe(`${BRANCH} changed on the remote while this run was cutting it, so the push was refused and nothing was pushed. Look at what is on it now, then start a new run of this workflow rather than a re-run of this one: with start-fresh and its head now as expected-head to drop what is there, or without start-fresh to add the fix on top of it`)
    expect(fx.refs()[BRANCH_REF]).toBe(raced)
  })

  it('refuses as branch_moved, and does not make the branch again, when it is deleted before the push', async () => {
    const fx = app()
    await cut(fx, { commit: otherFix(fx) })
    const ledger = fakeLedger([ledgerRow(RELEASE, fx.release)], () => {
      fx.push(`:${BRANCH_REF}`)
      return [ledgerRow(RELEASE, fx.release)]
    })
    const error = await refusal(cut(fx, { ledger, startFresh: true }))
    expect(error.reason).toBe(REASONS.branchMoved)
    expect(fx.refs()[BRANCH_REF]).toBeUndefined()
  })

  // The lease is on the sha the run read, not on what it fetched after.
  it('refuses as branch_moved when the branch is force-pushed between reading it and fetching it', async () => {
    const fx = app()
    await cut(fx, { commit: otherFix(fx) })
    let raced = ''
    const racing = (dir) => {
      const git = gitIn(dir)
      let done = false
      return async (args, opts) => {
        const result = await git(args, opts)
        if (!done && args[0] === 'ls-remote' && args.includes('--heads')) {
          done = true
          fx.git(['checkout', '--quiet', '-b', 'racer', fx.release])
          raced = fx.commit('someone else', { 'other.txt': 'x\n' })
          fx.push(`+racer:${BRANCH_REF}`)
        }
        return result
      }
    }
    const error = await refusal(cut(fx, { startFresh: true, git: racing }))
    expect(error.reason).toBe(REASONS.branchMoved)
    expect(fx.refs()[BRANCH_REF]).toBe(raced)
  })

  it('refuses as push_refused, naming force pushes, when a ruleset blocks the force push', async () => {
    const fx = app()
    await cut(fx, { commit: otherFix(fx) })
    // A ruleset that lets the branch be created and moved forward, but not
    // force-pushed.
    const hook = path.join(fx.origin, 'hooks', 'pre-receive')
    writeFileSync(hook, '#!/bin/sh\nwhile read old new ref; do\n  if [ "$old" != 0000000000000000000000000000000000000000 ] && ! git merge-base --is-ancestor "$old" "$new" 2>/dev/null; then\n    echo "error: GH013: Repository rule violations found for $ref. Cannot force-push to this branch" >&2\n    exit 1\n  fi\ndone\n')
    chmodSync(hook, 0o755)
    const before = fx.refs()
    const error = await refusal(cut(fx, { startFresh: true }))
    expect(error.reason).toBe(REASONS.pushRefused)
    expect(error.message).toMatch(/^the app repo refused the push of .*\. This run started the branch again \(start-fresh\), and that push is a force push, so no ruleset may block force pushes to hotfix\/\* branches for the App or account that pushes them$/)
    expect(fx.refs()).toEqual(before)
    // Without start-fresh the same fix goes on top, which that ruleset lets
    // through.
    expect((await cut(fx)).result.pushed).toBe(true)
  })

  it('gives by-hand steps for a workflow-changing fix that start the branch again too', async () => {
    const fx = app()
    await cut(fx)
    const ci = fx.commit('ci: tweak', { '.github/workflows/ci.yml': 'on: push\n' })
    fx.push('main')
    const before = fx.refs()
    const error = await refusal(cut(fx, { commit: ci, startFresh: true }))
    expect(error.reason).toBe(REASONS.workflowChange)
    expect(error.message).toContain(`cherry-picking ${ci.slice(0, 12)} onto ${RELEASE} changes .github/workflows/ci.yml.`)
    expect(error.message).toContain(`${FIRST(ci)} By hand: check out ${BRANCH} and reset it to ${fx.release} (the commit production runs for ${RELEASE}), dropping what is on it, as start-fresh asked, run git cherry-pick -x ${ci}, push the branch with a token that has the workflow scope as a force push, since it moved back, then run`)
    expect(fx.refs()).toEqual(before)
  })

  it('refuses a fix that conflicts with the release once the picks it builds on are dropped, and pushes nothing', async () => {
    const fx = app()
    const other = otherFix(fx)
    await cut(fx, { commit: other })
    // Changes the line the dropped pick changed, so it applies only on top of it.
    const onTop = fx.commit('fix: line 11 again', { 'app.js': fx.appWith({ 3: 'const line3 = 33', 6: 'const line6 = 66', 8: 'const line8 = 8 + 1', 11: 'const line11 = 1' }) })
    fx.push('main')
    const before = fx.refs()
    const error = await refusal(cut(fx, { commit: onTop, startFresh: true }))
    expect(error.reason).toBe(REASONS.conflict)
    expect(error.message).toContain(`cherry-picking ${onTop.slice(0, 12)} onto ${RELEASE} conflicts in app.js`)
    expect(fx.refs()).toEqual(before)
  })
})

describe('releaseKind (promote)', () => {
  const SHA = 'a'.repeat(40)
  const MAIN_TIP = 'b'.repeat(40)
  const HOTFIX_TIP = 'c'.repeat(40)

  function octokit ({ compare = {}, refs = [] } = {}) {
    return {
      rest: {
        repos: {
          get: vi.fn(async () => ({ data: { default_branch: 'main' } })),
          getBranch: vi.fn(async () => ({ data: { commit: { sha: MAIN_TIP } } })),
          compareCommitsWithBasehead: vi.fn(async ({ basehead }) => {
            if (!(basehead in compare)) throw Object.assign(new Error('Not Found'), { status: 404 })
            return { data: { status: compare[basehead] } }
          })
        },
        git: { listMatchingRefs: vi.fn(async () => ({ data: refs })) }
      }
    }
  }
  const ref = (name, sha) => ({ ref: `refs/heads/${name}`, object: { type: 'commit', sha } })

  it.each(['behind', 'identical'])('is deploy when the commit is on the default branch (%s)', async (status) => {
    const api = octokit({ compare: { [`${MAIN_TIP}...${SHA}`]: status } })
    expect(await releaseKind({ octokit: api, repository: 'example-org/example-app', sha: SHA })).toMatchObject({ kind: 'deploy' })
    expect(api.rest.git.listMatchingRefs).not.toHaveBeenCalled()
  })

  it('is hotfix when the commit is on a hotfix branch and not on the default branch', async () => {
    const api = octokit({
      compare: { [`${MAIN_TIP}...${SHA}`]: 'diverged', [`${HOTFIX_TIP}...${SHA}`]: 'behind' },
      refs: [ref('hotfix/release-2026-10-01-10100', 'd'.repeat(40)), ref(BRANCH, HOTFIX_TIP)]
    })
    api.rest.repos.compareCommitsWithBasehead.mockImplementation(async ({ basehead }) => ({
      data: { status: { [`${MAIN_TIP}...${SHA}`]: 'diverged', [`${HOTFIX_TIP}...${SHA}`]: 'behind' }[basehead] ?? 'diverged' }
    }))
    const kind = await releaseKind({ octokit: api, repository: 'example-org/example-app', sha: SHA })
    expect(kind).toMatchObject({ kind: 'hotfix', branch: BRANCH })
    expect(api.rest.git.listMatchingRefs).toHaveBeenCalledWith(expect.objectContaining({ owner: 'example-org', repo: 'example-app', ref: 'heads/hotfix/' }))
  })

  it('is hotfix when the commit is a hotfix branch\'s tip', async () => {
    const api = octokit({ compare: { [`${MAIN_TIP}...${SHA}`]: 'ahead' }, refs: [ref(BRANCH, SHA)] })
    expect(await releaseKind({ octokit: api, repository: 'example-org/example-app', sha: SHA })).toMatchObject({ kind: 'hotfix', branch: BRANCH })
  })

  it('is deploy when the commit is on neither, and says it is on no branch', async () => {
    const api = octokit({ compare: { [`${MAIN_TIP}...${SHA}`]: 'diverged', [`${HOTFIX_TIP}...${SHA}`]: 'diverged' }, refs: [ref(BRANCH, HOTFIX_TIP)] })
    expect(await releaseKind({ octokit: api, repository: 'example-org/example-app', sha: SHA })).toMatchObject({ kind: 'deploy', offBranch: true })
  })

  it('is deploy without asking GitHub when the image names no commit', async () => {
    const api = octokit()
    expect(await releaseKind({ octokit: api, repository: 'example-org/example-app', sha: '' })).toMatchObject({ kind: 'deploy' })
    expect(api.rest.repos.get).not.toHaveBeenCalled()
  })

  it('throws on an API error, for the caller to treat as deploy', async () => {
    const api = octokit()
    await expect(releaseKind({ octokit: api, repository: 'example-org/example-app', sha: SHA })).rejects.toThrow(/Not Found/)
  })

  it('ignores hotfix/* branches that are not named after a release', async () => {
    const api = octokit({ compare: { [`${MAIN_TIP}...${SHA}`]: 'diverged' }, refs: [ref('hotfix/urgent', SHA), ref('hotfix/Release-1', SHA)] })
    expect(await releaseKind({ octokit: api, repository: 'example-org/example-app', sha: SHA })).toMatchObject({ kind: 'deploy' })
  })

  it('gives up at one deadline for all its requests, so a slow GitHub cannot hold the production lock', async () => {
    // A clock that moves 12 seconds with every look: the third request
    // would start after the 30-second deadline.
    let clock = 0
    const now = () => { clock += 12000; return clock }
    const branches = Array.from({ length: 50 }, (_, i) => ref(`hotfix/release-2026-10-${String(i + 1).padStart(2, '0')}-1${i}`, 'e'.repeat(40)))
    const api = octokit({ compare: { [`${MAIN_TIP}...${SHA}`]: 'diverged', [`${'e'.repeat(40)}...${SHA}`]: 'diverged' }, refs: branches })
    await expect(releaseKind({ octokit: api, repository: 'example-org/example-app', sha: SHA, request: deadlineRequests({ deadlineMs: 30000, now }) })).rejects.toThrow(/gave up after 30 seconds/)
    expect(api.rest.repos.compareCommitsWithBasehead.mock.calls.length).toBeLessThan(3)
  })

  // With no `request` of its own, the deadline is releaseKind's default:
  // promote's 30 seconds. A first read that takes all 30 leaves none for the
  // next, and the error names the deadline, so a different default fails
  // here: a shorter one names another number, a longer one lets the read
  // through.
  it('gives GitHub 30 seconds in all when the caller passes no deadline', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      vi.setSystemTime(new Date('2026-11-05T12:00:00Z'))
      const api = octokit({ compare: { [`${MAIN_TIP}...${SHA}`]: 'diverged' } })
      api.rest.repos.get.mockImplementation(async () => {
        vi.setSystemTime(Date.now() + 30 * 1000)
        return { data: { default_branch: 'main' } }
      })
      await expect(releaseKind({ octokit: api, repository: 'example-org/example-app', sha: SHA })).rejects.toThrow('gave up after 30 seconds')
      expect(api.rest.repos.getBranch).not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('hotfixPromoteCheck (promote, before the deploy)', () => {
  const SHA = 'a'.repeat(40)
  const MAIN_TIP = 'b'.repeat(40)
  const LIVE_SHA = 'c'.repeat(40)
  const repository = 'example-org/example-app'

  // GitHub: the promoted commit is on hotfix/<release> and not on main (or,
  // with `branches: []`, on no branch at all). `fromLive` is what comparing
  // production's commit with it says.
  function github ({ release = RELEASE, fromLive = 'diverged', fails = false, branches } = {}) {
    return {
      rest: {
        repos: {
          get: vi.fn(async () => { if (fails) throw new Error('Bad gateway'); return { data: { default_branch: 'main' } } }),
          getBranch: vi.fn(async () => ({ data: { commit: { sha: MAIN_TIP } } })),
          compareCommitsWithBasehead: vi.fn(async ({ basehead }) => {
            if (basehead === `${MAIN_TIP}...${SHA}`) return { data: { status: 'diverged' } }
            if (basehead === `${LIVE_SHA}...${SHA}`) {
              if (fromLive instanceof Error) throw fromLive
              return { data: { status: fromLive } }
            }
            throw new Error(`unexpected compare ${basehead}`)
          })
        },
        git: { listMatchingRefs: vi.fn(async () => ({ data: branches ?? [{ ref: `refs/heads/hotfix/${release}`, object: { type: 'commit', sha: SHA } }] })) }
      }
    }
  }
  const check = (octokit, ledger, options = {}) => hotfixPromoteCheck({ octokit, repository, sha: SHA, project: PROJECT, readLedger: ledger.readLedger, ...options })

  it('passes a hotfix for the release production runs', async () => {
    const result = await check(github(), fakeLedger([ledgerRow(RELEASE, LIVE_SHA)]))
    expect(result).toMatchObject({ kind: 'hotfix', branch: BRANCH, release: RELEASE, check: 'live' })
  })

  it('refuses a hotfix for a release production no longer runs, saying what to do', async () => {
    const result = await check(github(), fakeLedger([ledgerRow(NEWER_RELEASE, LIVE_SHA)]))
    expect(result).toMatchObject({ kind: 'hotfix', check: 'stale' })
    expect(result.checkWhy).toBe(`${SHA.slice(0, 12)} is a hotfix for ${RELEASE} (from ${BRANCH}), but production now runs ${NEWER_RELEASE}, which it does not build on. Promoting it would take production backwards, and the rollback-safety check would not see what that undoes; refusing to promote it. Nothing in production was changed. Cut a new hotfix against ${NEWER_RELEASE}, the release production runs now`)
  })

  it('passes a hotfix that builds on what production runs (production moved forward along the branch)', async () => {
    const result = await check(github({ fromLive: 'ahead' }), fakeLedger([ledgerRow(NEWER_RELEASE, LIVE_SHA)]))
    expect(result).toMatchObject({ kind: 'hotfix', check: 'live' })
  })

  it('passes when production already runs this commit, without asking GitHub again', async () => {
    const api = github()
    const result = await check(api, fakeLedger([ledgerRow(NEWER_RELEASE, SHA)]))
    expect(result).toMatchObject({ check: 'live' })
    expect(api.rest.repos.compareCommitsWithBasehead).toHaveBeenCalledTimes(1)
  })

  it('stops a hotfix promote as ledger_unavailable when the ledger cannot be read', async () => {
    const result = await check(github(), fakeLedger(new Error('the deployment ledger answered HTTP 503')))
    expect(result).toMatchObject({ kind: 'hotfix', check: 'ledger_unavailable' })
    expect(result.checkWhy).toMatch(/could not read the deployment ledger for example-app \(the deployment ledger answered HTTP 503\).*Try again once the deployment ledger answers/)
  })

  it('stops a hotfix promote when the ledger names no commit for the live release', async () => {
    const result = await check(github(), fakeLedger([ledgerRow(NEWER_RELEASE, undefined)]))
    expect(result).toMatchObject({ kind: 'hotfix', check: 'unconfirmed' })
    expect(result.checkWhy).toMatch(/names no commit for release-2026-10-22-10150/)
  })

  it('skips the check, and says deploy, when GitHub cannot tell whether it is a hotfix', async () => {
    const ledger = fakeLedger(new Error('must not be read'))
    const result = await check(github({ fails: true }), ledger)
    expect(result).toMatchObject({ kind: 'deploy', check: 'skipped' })
    expect(result.warning).toMatch(/could not tell whether this promote is a hotfix \(Bad gateway\), so it goes on as an ordinary promote/)
    expect(ledger.calls).toEqual([])
  })

  it('stops a confirmed hotfix when GitHub cannot say whether it builds on production', async () => {
    const result = await check(github({ fromLive: new Error('timeout') }), fakeLedger([ledgerRow(NEWER_RELEASE, LIVE_SHA)]))
    expect(result).toMatchObject({ kind: 'hotfix', check: 'unconfirmed' })
    expect(result.checkWhy).toMatch(/GitHub did not answer whether aaaaaaaaaaaa builds on release-2026-10-22-10150.*refusing to promote it/)
    expect(result.warning).toMatch(/GitHub did not answer/)
  })

  it('gives the forward check its own timeout: a slow ledger cannot use up the deadline and let a stale hotfix through', async () => {
    // The reads that find the hotfix share a 300 ms deadline, and the ledger
    // answers after 400 ms with a newer release.
    const slowLedger = fakeLedger(async () => {
      await new Promise((resolve) => setTimeout(resolve, 400))
      return [ledgerRow(NEWER_RELEASE, LIVE_SHA)]
    })
    const result = await check(github(), slowLedger, { request: deadlineRequests({ deadlineMs: 300 }) })
    expect(result).toMatchObject({ kind: 'hotfix', check: 'stale' })
  })

  describe('a commit on no branch the pipeline builds from (its hotfix branch was deleted)', () => {
    it('passes when it builds on what production runs', async () => {
      const result = await check(github({ branches: [], fromLive: 'ahead' }), fakeLedger([ledgerRow(RELEASE, LIVE_SHA)]))
      expect(result).toMatchObject({ kind: 'deploy', offBranch: true, check: 'live' })
    })

    it.each(['behind', 'diverged'])('refuses it when GitHub says %s', async (fromLive) => {
      const result = await check(github({ branches: [], fromLive }), fakeLedger([ledgerRow(RELEASE, LIVE_SHA)]))
      expect(result).toMatchObject({ kind: 'deploy', check: 'stale' })
      expect(result.checkWhy).toMatch(/is not on the default branch or on any hotfix branch \(its hotfix branch may have been deleted\), but production now runs release-2026-10-20-10140, which it does not build on/)
    })

    it('skips the check, with a warning, only when GitHub cannot answer', async () => {
      const result = await check(github({ branches: [], fromLive: new Error('timeout') }), fakeLedger([ledgerRow(RELEASE, LIVE_SHA)]))
      expect(result).toMatchObject({ kind: 'deploy', check: 'skipped' })
      expect(result.warning).toMatch(/so this promote goes on without the check/)
    })

    it('stops it when the ledger cannot be read', async () => {
      const result = await check(github({ branches: [] }), fakeLedger(new Error('no answer')))
      expect(result).toMatchObject({ kind: 'deploy', check: 'ledger_unavailable' })
    })
  })

  it('does not read the ledger for an ordinary promote', async () => {
    const api = github()
    api.rest.repos.compareCommitsWithBasehead.mockResolvedValue({ data: { status: 'behind' } })
    const ledger = fakeLedger(new Error('must not be read'))
    expect(await check(api, ledger)).toMatchObject({ kind: 'deploy', check: 'skipped' })
    expect(ledger.calls).toEqual([])
  })
})

describe('appWorkflowRuns (the hotfix run\'s CI report)', () => {
  const run = (path, name, event = 'push') => ({ path, name, event, status: 'completed', conclusion: 'success', html_url: `https://github.example.test/${name}` })

  it('lists the app\'s own runs for the commit, leaving out the pipeline build', async () => {
    const listWorkflowRunsForRepo = vi.fn(async () => ({ data: { workflow_runs: [run('.github/workflows/pipeline-v2.yml', 'Pipeline v2', 'workflow_dispatch'), run('.github/workflows/ci.yml', 'CI')] } }))
    const runs = await appWorkflowRuns({ octokit: { rest: { actions: { listWorkflowRunsForRepo } } }, repository: 'example-org/example-app', sha: 'a'.repeat(40) })
    expect(runs).toEqual([{ name: 'CI', event: 'push', status: 'completed', conclusion: 'success', url: 'https://github.example.test/CI' }])
    expect(listWorkflowRunsForRepo).toHaveBeenCalledWith(expect.objectContaining({ owner: 'example-org', repo: 'example-app', head_sha: 'a'.repeat(40) }))
  })

  it('waits for runs to show up after a push, and gives up with none', async () => {
    const sleep = vi.fn(async () => {})
    const listWorkflowRunsForRepo = vi.fn()
      .mockResolvedValueOnce({ data: { workflow_runs: [] } })
      .mockResolvedValueOnce({ data: { workflow_runs: [run('.github/workflows/ci.yml', 'CI')] } })
    const api = { rest: { actions: { listWorkflowRunsForRepo } } }
    expect(await appWorkflowRuns({ octokit: api, repository: 'example-org/example-app', sha: 'a'.repeat(40), attempts: 4, sleep })).toHaveLength(1)
    expect(sleep).toHaveBeenCalledTimes(1)

    const none = vi.fn(async () => ({ data: { workflow_runs: [run('.github/workflows/pipeline-v2.yml', 'Pipeline v2')] } }))
    expect(await appWorkflowRuns({ octokit: { rest: { actions: { listWorkflowRunsForRepo: none } } }, repository: 'example-org/example-app', sha: 'a'.repeat(40), attempts: 3, sleep })).toEqual([])
    expect(none).toHaveBeenCalledTimes(3)
  })
})

describe('the stage message\'s fixes line', () => {
  it('escapes the three characters Slack reads as markup, & first', () => {
    expect(escapeMrkdwn('a & b < c > d')).toBe('a &amp; b &lt; c &gt; d')
    expect(escapeMrkdwn('&lt;')).toBe('&amp;lt;')
    expect(escapeMrkdwn(undefined)).toBe('')
  })

  it('takes the first line of a commit message, trimmed, and cuts a long one', () => {
    expect(commitSubject('  Fix the login redirect  \n\nLonger body\n(cherry picked from commit abc)')).toBe('Fix the login redirect')
    expect(commitSubject('Windows line end\r\nbody')).toBe('Windows line end')
    expect(commitSubject('')).toBe('(no commit message)')
    expect(commitSubject(null)).toBe('(no commit message)')
    const cut = commitSubject('x'.repeat(250))
    expect(cut).toHaveLength(100)
    expect(cut.endsWith('...')).toBe(true)
  })

  it('cuts by code points, so an emoji at the cut is kept whole', () => {
    // 106 code points; a cut by UTF-16 units would split the first emoji.
    const cut = commitSubject(`${'x'.repeat(96)}${'\u{1F600}'.repeat(10)}`)
    expect(cut).toBe(`${'x'.repeat(96)}\u{1F600}...`)
    expect(cut.isWellFormed()).toBe(true)
    expect(Array.from(cut)).toHaveLength(100)
    // A subject that fits is never cut, whatever its length in UTF-16 units.
    const fits = `${'x'.repeat(90)}${'\u{1F600}'.repeat(10)}`
    expect(commitSubject(fits)).toBe(fits)
  })

  it.each([
    ['NEL', '\u0085'], ['LINE SEPARATOR', '\u2028'], ['PARAGRAPH SEPARATOR', '\u2029'],
    ['LRE', '\u202a'], ['RLE', '\u202b'], ['PDF', '\u202c'], ['LRO', '\u202d'], ['RLO', '\u202e'],
    ['LRI', '\u2066'], ['RLI', '\u2067'], ['FSI', '\u2068'], ['PDI', '\u2069'],
    ['LRM', '\u200e'], ['RLM', '\u200f'], ['ALM', '\u061c'],
    ['NUL', '\u0000'], ['TAB', '\t'], ['ESC', '\u001b'], ['DEL', '\u007f']
  ])('turns %s into a space, so a subject cannot fake a line break or reorder its text', (_name, char) => {
    expect(commitSubject(`Fix A${char}Fix B`)).toBe('Fix A Fix B')
  })

  it('keeps an emoji joined with a zero-width joiner whole', () => {
    expect(commitSubject('\u{1F469}\u200D\u{1F4BB} Fix the build')).toBe('\u{1F469}\u200D\u{1F4BB} Fix the build')
  })

  it.each([
    [['Fix A'], 1, 'The live release plus 1 fix: Fix A'],
    [['Fix A', 'Fix B'], 2, 'The live release plus 2 fixes: Fix A; Fix B'],
    [['Fix A', 'Fix B', 'Fix C'], 3, 'The live release plus 3 fixes: Fix A; Fix B; Fix C'],
    [['Fix A', 'Fix B', 'Fix C', 'Fix D'], 4, 'The live release plus 4 fixes: Fix A; Fix B; Fix C; and 1 more'],
    [['Fix A', 'Fix B', 'Fix C', 'Fix D', 'Fix E'], 5, 'The live release plus 5 fixes: Fix A; Fix B; Fix C; and 2 more'],
    // GitHub sends at most one page of commits; the count is the total.
    [['Fix A', 'Fix B', 'Fix C'], 120, 'The live release plus 120 fixes: Fix A; Fix B; Fix C; and 117 more']
  ])('names up to three fixes, then how many more (%j, %i)', (subjects, count, line) => {
    expect(fixesLine(subjects, count)).toBe(line)
  })

  it('is empty when there is no fix to name', () => {
    expect(fixesLine([], 0)).toBe('')
    expect(fixesLine([])).toBe('')
    expect(fixesLine(['Fix A'], Number.NaN)).toBe('')
  })

  it('leaves nothing in a hostile subject that Slack would read as a link, a mention or a channel call', () => {
    const line = fixesLine(['<!channel> look <https://evil.example.test|the fix> & <@U0123> <#C0123>'])
    expect(line).toBe('The live release plus 1 fix: &lt;!channel&gt; look &lt;https://evil.example.test|the fix&gt; &amp; &lt;@U0123&gt; &lt;#C0123&gt;')
    expect(line).not.toMatch(/[<>]/)
    // A subject cut to length never ends in half an escape.
    const long = fixesLine([`${'x'.repeat(95)}<!here>`])
    expect(long).not.toMatch(/[<>]/)
    expect(long).toMatch(/x{95}&lt;!\.\.\.$/)
    // A line separator cannot push markup onto a line of its own.
    expect(fixesLine(['Fix A\u2028<!here>'])).toBe('The live release plus 1 fix: Fix A &lt;!here&gt;')
  })
})

describe('candidateKind (deploy-candidate\'s Slack label)', () => {
  const SHA = 'a'.repeat(40)
  const MAIN_TIP = 'b'.repeat(40)
  const LIVE_SHA = 'c'.repeat(40)
  const repository = 'example-org/example-app'
  const commit = (message) => ({ commit: { message } })

  // GitHub: the candidate's commit is on hotfix/<release> and not on main,
  // unless `onMain`. `fromLive` is the compare from production's commit.
  function github ({ onMain = false, fromLive = { status: 'ahead', total_commits: 1, commits: [commit('Fix the login redirect\n\n(cherry picked from commit 1234)')] }, fails = false } = {}) {
    return {
      rest: {
        repos: {
          get: vi.fn(async () => { if (fails) throw new Error('Bad credentials'); return { data: { default_branch: 'main' } } }),
          getBranch: vi.fn(async () => ({ data: { commit: { sha: MAIN_TIP } } })),
          compareCommitsWithBasehead: vi.fn(async ({ basehead }) => {
            if (basehead === `${MAIN_TIP}...${SHA}`) return { data: { status: onMain ? 'behind' : 'diverged' } }
            if (basehead === `${LIVE_SHA}...${SHA}`) {
              if (fromLive instanceof Error) throw fromLive
              return { data: fromLive }
            }
            throw new Error(`unexpected compare ${basehead}`)
          })
        },
        git: { listMatchingRefs: vi.fn(async () => ({ data: [{ ref: `refs/heads/${BRANCH}`, object: { type: 'commit', sha: SHA } }] })) }
      }
    }
  }
  const label = (octokit, ledger, options = {}) => candidateKind({ octokit, repository, sha: SHA, project: PROJECT, readLedger: ledger.readLedger, ...options })

  it('names a hotfix, the release it fixes, and the fix it adds to the live release', async () => {
    const api = github()
    const ledger = fakeLedger([ledgerRow(RELEASE, LIVE_SHA)])
    const result = await label(api, ledger)
    expect(result).toMatchObject({ kind: 'hotfix', branch: BRANCH, release: RELEASE, fixes: 'The live release plus 1 fix: Fix the login redirect' })
    // One quick ledger read, never the three tries promote's guards make.
    expect(ledger.calls).toEqual([{ project: PROJECT, limit: 1, attempts: 1, timeoutMs: CANDIDATE_LEDGER_TIMEOUT_MS }])
    expect(api.rest.repos.compareCommitsWithBasehead).toHaveBeenCalledWith(expect.objectContaining({ basehead: `${LIVE_SHA}...${SHA}`, per_page: 100 }))
  })

  it('counts every fix and lists the first three, oldest first as GitHub sends them', async () => {
    const commits = ['Fix A', 'Fix B', 'Fix C', 'Fix D'].map(commit)
    const result = await label(github({ fromLive: { status: 'ahead', total_commits: 4, commits } }), fakeLedger([ledgerRow(RELEASE, LIVE_SHA)]))
    expect(result.fixes).toBe('The live release plus 4 fixes: Fix A; Fix B; Fix C; and 1 more')
  })

  it('is deploy for a commit on the default branch, without reading the ledger', async () => {
    const ledger = fakeLedger(new Error('must not be read'))
    expect(await label(github({ onMain: true }), ledger)).toMatchObject({ kind: 'deploy', fixes: '' })
    expect(ledger.calls).toEqual([])
  })

  it('throws when GitHub cannot tell, for the caller to post the ordinary message', async () => {
    await expect(label(github({ fails: true }), fakeLedger(new Error('must not be read')))).rejects.toThrow(/Bad credentials/)
  })

  it('gives up at its own deadline, so a slow GitHub cannot hold the deploy job', async () => {
    let clock = 0
    const now = () => { clock += 15000; return clock }
    await expect(label(github(), fakeLedger([ledgerRow(RELEASE, LIVE_SHA)]), { request: deadlineRequests({ deadlineMs: 20000, now }) })).rejects.toThrow(/gave up after 20 seconds/)
  })

  // Once GitHub has said hotfix, the message says hotfix. What can still go
  // wrong only costs the line naming the fixes.
  it.each([
    ['the ledger cannot be read', {}, fakeLedger(new Error('the deployment ledger answered HTTP 503')), /could not read the deployment ledger/],
    ['production runs another release', {}, fakeLedger([ledgerRow(NEWER_RELEASE, LIVE_SHA)]), /production now runs release-2026-10-22-10150, not release-2026-10-20-10140/],
    ['the ledger names no commit', {}, fakeLedger([ledgerRow(RELEASE, undefined)]), /names no commit/],
    ['the candidate does not build on production', { fromLive: { status: 'diverged', total_commits: 2, commits: [] } }, fakeLedger([ledgerRow(RELEASE, LIVE_SHA)]), /GitHub says diverged/],
    ['GitHub does not list the commits', { fromLive: new Error('timeout') }, fakeLedger([ledgerRow(RELEASE, LIVE_SHA)]), /did not list the commits after cccccccccccc \(timeout\)/]
  ])('still says hotfix, without the fixes, when %s', async (_why, options, ledger, fixesWhy) => {
    const result = await label(github(options), ledger)
    expect(result).toMatchObject({ kind: 'hotfix', release: RELEASE, fixes: '' })
    expect(result.fixesWhy).toMatch(fixesWhy)
  })

  it('escapes a hostile subject', async () => {
    const result = await label(github({ fromLive: { status: 'ahead', total_commits: 1, commits: [commit('<!channel> <https://evil.example.test|fix>')] } }), fakeLedger([ledgerRow(RELEASE, LIVE_SHA)]))
    expect(result.fixes).toBe('The live release plus 1 fix: &lt;!channel&gt; &lt;https://evil.example.test|fix&gt;')
  })

  it('says deploy in its own words, without asking GitHub, when the image names no commit', async () => {
    const api = github()
    const result = await label(api, fakeLedger(new Error('must not be read')), { sha: '' })
    expect(result).toMatchObject({ kind: 'deploy', why: 'the candidate image has no sha- tag naming its commit, so it cannot be a hotfix build', promotable: '' })
    expect(api.rest.repos.get).not.toHaveBeenCalled()
  })

  describe('whether promote would take it', () => {
    it('is yes for a hotfix of the release production runs, without another compare', async () => {
      const api = github()
      const result = await label(api, fakeLedger([ledgerRow(RELEASE, LIVE_SHA)]))
      expect(result).toMatchObject({ promotable: 'yes', productionRelease: RELEASE })
      // The default-branch compare, then the one that lists the fixes.
      expect(api.rest.repos.compareCommitsWithBasehead).toHaveBeenCalledTimes(2)
    })

    it('is no, naming the release production runs, when production moved to one it does not build on', async () => {
      const result = await label(github({ fromLive: { status: 'diverged' } }), fakeLedger([ledgerRow(NEWER_RELEASE, LIVE_SHA)]))
      expect(result).toMatchObject({ kind: 'hotfix', promotable: 'no', productionRelease: NEWER_RELEASE, fixes: '' })
      expect(result.promotableWhy).toMatch(/production now runs release-2026-10-22-10150, which it does not build on/)
    })

    it('is yes when production moved forward along the same line', async () => {
      expect(await label(github({ fromLive: { status: 'ahead' } }), fakeLedger([ledgerRow(NEWER_RELEASE, LIVE_SHA)])))
        .toMatchObject({ promotable: 'yes', productionRelease: NEWER_RELEASE })
      expect(await label(github(), fakeLedger([ledgerRow(NEWER_RELEASE, SHA)])))
        .toMatchObject({ promotable: 'yes', productionRelease: NEWER_RELEASE })
    })

    // promote refuses this every time: the ledger names no commit for the
    // release production runs, so nothing can show the hotfix builds on it.
    it('is no, naming the release production runs, when the ledger names no commit for that other release', async () => {
      const api = github()
      const result = await label(api, fakeLedger([ledgerRow(NEWER_RELEASE, undefined)]))
      expect(result).toMatchObject({ kind: 'hotfix', promotable: 'no', productionRelease: NEWER_RELEASE, fixes: '' })
      expect(result.promotableWhy).toMatch(/the deployment ledger names no commit for release-2026-10-22-10150, the release production runs/)
      // Nothing to compare against: only the default-branch compare ran.
      expect(api.rest.repos.compareCommitsWithBasehead).toHaveBeenCalledTimes(1)
    })

    it('is yes when the ledger names no commit for the hotfix\'s own release, as promote lets that through', async () => {
      expect(await label(github(), fakeLedger([ledgerRow(RELEASE, undefined)])))
        .toMatchObject({ kind: 'hotfix', promotable: 'yes', productionRelease: RELEASE, fixes: '' })
    })

    // Each of these could clear by the time someone promotes.
    it.each([
      ['the ledger cannot be read', {}, fakeLedger(new Error('no answer')), ''],
      ['GitHub does not answer the forward compare', { fromLive: new Error('timeout') }, fakeLedger([ledgerRow(NEWER_RELEASE, LIVE_SHA)]), NEWER_RELEASE]
    ])('is unknown when %s', async (_why, options, ledger, productionRelease) => {
      expect(await label(github(options), ledger)).toMatchObject({ kind: 'hotfix', promotable: 'unknown', productionRelease })
    })

    it('runs out with the label\'s deadline, and is then unknown, not no', async () => {
      // The default-branch reads use up the deadline; the forward compare
      // starts after it.
      let clock = 0
      const now = () => { clock += 4000; return clock }
      const result = await label(github({ fromLive: { status: 'diverged' } }), fakeLedger([ledgerRow(NEWER_RELEASE, LIVE_SHA)]), { request: deadlineRequests({ deadlineMs: 20000, now }) })
      expect(result).toMatchObject({ kind: 'hotfix', promotable: 'unknown' })
      expect(result.promotableWhy).toMatch(/gave up after 20 seconds/)
    })

    // One copy of promote's logic: for every case, the label says yes when
    // promote's check passes, no when promote refuses it whatever happens
    // first, and unknown only when promote's answer could still change.
    it.each([
      ['for the release production runs', {}, [ledgerRow(RELEASE, LIVE_SHA)], 'live', 'yes'],
      ['for the release production runs, with no commit in the ledger', {}, [ledgerRow(RELEASE, undefined)], 'live', 'yes'],
      ['production moved, not built on', { fromLive: { status: 'diverged' } }, [ledgerRow(NEWER_RELEASE, LIVE_SHA)], 'stale', 'no'],
      ['production moved, behind it', { fromLive: { status: 'behind' } }, [ledgerRow(NEWER_RELEASE, LIVE_SHA)], 'stale', 'no'],
      ['production moved forward along it', { fromLive: { status: 'ahead' } }, [ledgerRow(NEWER_RELEASE, LIVE_SHA)], 'live', 'yes'],
      ['production runs it already', {}, [ledgerRow(NEWER_RELEASE, SHA)], 'live', 'yes'],
      ['production moved, with no commit in the ledger', {}, [ledgerRow(NEWER_RELEASE, undefined)], 'unconfirmed', 'no'],
      ['no answer to the forward compare', { fromLive: new Error('timeout') }, [ledgerRow(NEWER_RELEASE, LIVE_SHA)], 'unconfirmed', 'unknown'],
      ['no ledger', {}, new Error('no answer'), 'ledger_unavailable', 'unknown']
    ])('agrees with promote when %s', async (_why, options, rows, check, promotable) => {
      const promote = await hotfixPromoteCheck({ octokit: github(options), repository, sha: SHA, project: PROJECT, readLedger: fakeLedger(rows).readLedger })
      expect(promote.check).toBe(check)
      expect((await label(github(options), fakeLedger(rows))).promotable).toBe(promotable)
    })
  })
})
