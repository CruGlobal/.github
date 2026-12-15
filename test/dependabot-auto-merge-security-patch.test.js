import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { loadYaml, findStep, runShellStep, removeFakes } from './support/workflow-steps.js'

// The strict Dependabot gate approves and arms auto-merge straight to the
// default branch, so these pin what keeps it from acting on the wrong run or
// the wrong commit, and run its steps for real: the shell steps against a
// fake gh, and the lockfile comparison against fixture lockfiles.

// Each test starts many short processes (bash, gh, jq, python3), which can
// take more than the default five seconds when the whole suite runs at once.
vi.setConfig({ testTimeout: 60000 })

const workflow = loadYaml('.github/workflows/dependabot-auto-merge-security-patch.yml')
const job = workflow.jobs['auto-merge']
const step = (name) => findStep(workflow, 'auto-merge', name)

const REPO = 'example-org/example-app'
const PR = '7'
const BASE = 'b'.repeat(40)
const HEAD = 'a'.repeat(40)
const NEWER = 'c'.repeat(40)
const PR_URL = `https://github.com/${REPO}/pull/${PR}`

const CONTEXT = {
  'github.repository': REPO,
  'github.event.pull_request.number': PR,
  'github.event.pull_request.base.sha': BASE,
  'github.event.pull_request.head.sha': HEAD,
  'github.event.pull_request.html_url': PR_URL,
  'secrets.GITHUB_TOKEN': 'fake-token'
}

// Fake gh: records each call's arguments, one line per call. `gh api`
// answers from the JSON file FAKE_GH_ROUTES, keyed "METHOD path", each
// { status, body }: a string body is sent as it is, anything else as JSON,
// and a path with no route answers 404 the way gh fails on one. --jq is
// applied the way gh applies it. `gh pr merge` fails the way gh does on a
// moved head when FAKE_GH_MERGE_FAILS is set.
const FAKE_GH = `#!/bin/bash
printf '%s\\n' "$*" >> "$FAKE_GH_OUT/calls"
if [ "$1" = pr ]; then
  if [ -n "$FAKE_GH_MERGE_FAILS" ]; then
    echo "GraphQL: Head sha didn't match expected head sha (mergePullRequest)" >&2
    exit 1
  fi
  exit 0
fi
shift
method=GET; target=""; filter=""
while [ $# -gt 0 ]; do
  case "$1" in
    -X|--method) method="$2"; shift 2 ;;
    -q|--jq) filter="$2"; shift 2 ;;
    -f|-F|--field|--raw-field|-H|--header) shift 2 ;;
    -*) shift ;;
    *) target="$1"; shift ;;
  esac
done
route=$(jq -c --arg key "$method $target" '.[$key] // {status: 404, body: {message: "Not Found"}}' "$FAKE_GH_ROUTES")
status=$(jq -r '.status // 200' <<< "$route")
body () { jq -j 'if (.body | type) == "string" then .body else (.body | tojson) end' <<< "$route"; }
if [ "$status" -ge 400 ]; then
  body
  echo "gh: HTTP $status" >&2
  exit 1
fi
if [ -n "$filter" ]; then body | jq -r "$filter"; else body; fi
`

let bin
beforeAll(() => {
  bin = mkdtempSync(path.join(tmpdir(), 'security-patch-fakes-'))
  writeFileSync(path.join(bin, 'gh'), FAKE_GH)
  chmodSync(path.join(bin, 'gh'), 0o755)
})

afterAll(() => {
  rmSync(bin, { recursive: true, force: true })
  removeFakes()
})

// Run one step with the fake gh. `temp` is the runner's temp directory; the
// caller owns it when given, so it can look at what the step left there.
async function run (name, { context = {}, routes = {}, env = {}, temp } = {}) {
  const own = !temp
  const runnerTemp = temp ?? mkdtempSync(path.join(tmpdir(), 'security-patch-temp-'))
  const out = mkdtempSync(path.join(tmpdir(), 'security-patch-out-'))
  try {
    writeFileSync(path.join(out, 'routes.json'), JSON.stringify(routes))
    const result = await runShellStep(step(name), {
      context: { ...CONTEXT, ...context },
      runnerEnv: {
        PATH: `${bin}:${process.env.PATH}`,
        RUNNER_TEMP: runnerTemp,
        FAKE_GH_OUT: out,
        FAKE_GH_ROUTES: path.join(out, 'routes.json'),
        ...env
      }
    })
    const calls = path.join(out, 'calls')
    result.calls = existsSync(calls) ? readFileSync(calls, 'utf8').split('\n').filter(Boolean) : []
    return result
  } finally {
    rmSync(out, { recursive: true, force: true })
    if (own) rmSync(runnerTemp, { recursive: true, force: true })
  }
}

// A Gemfile.lock in the shape Bundler writes. Each spec is "name (version)",
// or an array of that line and the spec's own dependencies.
function lockfile (specs, { git = null, platforms = ['arm64-darwin', 'x86_64-linux'] } = {}) {
  const lines = []
  if (git) {
    lines.push('GIT', `  remote: ${git.remote}`, `  revision: ${git.revision}`, '  specs:')
    for (const spec of git.specs) lines.push(`    ${spec}`)
    lines.push('')
  }
  lines.push('GEM', '  remote: https://rubygems.org/', '  specs:')
  for (const spec of specs) {
    const [line, ...dependencies] = [].concat(spec)
    lines.push(`    ${line}`, ...dependencies.map((dependency) => `      ${dependency}`))
  }
  lines.push('', 'PLATFORMS', ...platforms.map((platform) => `  ${platform}`), '',
    'DEPENDENCIES', '  example-framework (~> 7.1)', '  demo-parser', '',
    'BUNDLED WITH', '   2.5.6', '')
  return lines.join('\n')
}

const SPECS = [
  ['example-framework (7.1.3.4)', 'example-support (= 7.1.3.4)', 'sample-rack (>= 2.2.4)'],
  'example-support (7.1.3.4)',
  'sample-rack (2.2.8)',
  ['demo-parser (1.16.0-arm64-darwin)', 'demo-racc (~> 1.4)'],
  ['demo-parser (1.16.0-x86_64-linux)', 'demo-racc (~> 1.4)'],
  'demo-racc (1.7.3)',
  'tiny-json (2.7.1)'
]

// SPECS with some spec lines replaced: { 'old line': 'new line' }, where a
// new line of null drops the spec.
function changed (replacements, specs = SPECS) {
  return specs.flatMap((spec) => {
    const [line, ...dependencies] = [].concat(spec)
    if (!(line in replacements)) return [spec]
    const next = replacements[line]
    return next === null ? [] : [[next, ...dependencies]]
  })
}

const BASE_LOCK = lockfile(SPECS)

// A directory laid out the way the fetch step leaves it.
function lockDir (entries) {
  const dir = mkdtempSync(path.join(tmpdir(), 'security-patch-locks-'))
  entries.forEach((entry, index) => {
    const here = path.join(dir, String(index + 1))
    mkdirSync(here)
    writeFileSync(path.join(here, 'path'), entry.path ?? 'Gemfile.lock')
    writeFileSync(path.join(here, 'status'), entry.status ?? 'modified')
    if (entry.base !== undefined) writeFileSync(path.join(here, 'base'), entry.base)
    if (entry.head !== undefined) writeFileSync(path.join(here, 'head'), entry.head)
  })
  return dir
}

async function compareIn (dir) {
  return run('Compare Gemfile.lock versions', { context: { 'steps.lockfiles.outputs.dir': dir } })
}

async function compare (entries) {
  const dir = lockDir(entries)
  try {
    return await compareIn(dir)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

describe('which runs may act', () => {
  it('acts only on runs Dependabot both triggered and started, on its own PRs', () => {
    expect(job.if).toContain("github.actor == 'dependabot[bot]'")
    expect(job.if).toContain("github.triggering_actor == 'dependabot[bot]'")
    expect(job.if).toContain("github.event.pull_request.user.login == 'dependabot[bot]'")
    expect(job.if).not.toContain('||')
  })

  it('lets a newer run for the same PR replace an older one', () => {
    expect(job.concurrency.group).toMatch(/\$\{\{\s*github\.event\.pull_request\.number\s*\}\}/)
    expect(job.concurrency.group).toMatch(/^dependabot-auto-merge-security-patch-/)
    expect(job.concurrency['cancel-in-progress']).toBe(true)
  })

  it('checks the lockfiles and labels before it decides, and decides before it acts', () => {
    const names = job.steps.map((s) => s.name)
    const at = (name) => names.indexOf(name)
    expect(at('Fetch changed Gemfile.lock files')).toBeGreaterThan(at('Count open Dependabot alerts for the updated dependencies'))
    expect(at('Compare Gemfile.lock versions')).toBe(at('Fetch changed Gemfile.lock files') + 1)
    expect(at('Evaluate eligibility')).toBe(at('Compare Gemfile.lock versions') + 1)
    expect(at('Approve PR')).toBe(at('Evaluate eligibility') + 1)
    expect(at('Enable squash auto-merge')).toBe(at('Approve PR') + 1)
    expect(step('Fetch changed Gemfile.lock files').step.id).toBe('lockfiles')
    expect(step('Compare Gemfile.lock versions').step.id).toBe('lockfile-versions')
  })

  it('approves and arms only on an eligible decision', () => {
    expect(step('Approve PR').step.if).toBe("${{ steps.gate.outputs.eligible == 'true' }}")
    expect(step('Enable squash auto-merge').step.if).toBe("${{ steps.gate.outputs.eligible == 'true' }}")
  })

  it('disarms on an ineligible decision or a failed run, but not a cancelled one', () => {
    const condition = step('Disarm ineligible PR').step.if
    expect(condition).toContain('!cancelled()')
    expect(condition).toContain('failure()')
    expect(condition).toContain("steps.gate.outputs.eligible == 'false'")
  })
})

describe('Compare Gemfile.lock versions', () => {
  it('passes a patch-level change', async () => {
    const result = await compare([{ base: BASE_LOCK, head: lockfile(changed({ 'sample-rack (2.2.8)': 'sample-rack (2.2.9)' })) }])
    expect(result.status, result.stdout + result.stderr).toBe(0)
    expect(result.outputs).toEqual({ 'patch-only': 'true' })
  })

  it('passes when no Gemfile.lock changed', async () => {
    const result = await compare([])
    expect(result.status, result.stdout + result.stderr).toBe(0)
    expect(result.outputs).toEqual({ 'patch-only': 'true' })
    expect(result.stdout).toContain('no Gemfile.lock changed')
  })

  it('refuses a gem the update dragged up a minor version', async () => {
    const result = await compare([{
      base: BASE_LOCK,
      head: lockfile(changed({ 'sample-rack (2.2.8)': 'sample-rack (2.2.9)', 'tiny-json (2.7.1)': 'tiny-json (2.8.0)' }))
    }])
    expect(result.status, result.stdout + result.stderr).toBe(0)
    expect(result.outputs).toEqual({ 'patch-only': 'false' })
    expect(result.stdout).toContain('"Gemfile.lock": tiny-json 2.7.1 -> 2.8.0 moves more than the patch level')
    expect(result.stdout).not.toContain('sample-rack')
  })

  it('refuses a major version change', async () => {
    const result = await compare([{ base: BASE_LOCK, head: lockfile(changed({ 'tiny-json (2.7.1)': 'tiny-json (3.0.0)' })) }])
    expect(result.outputs).toEqual({ 'patch-only': 'false' })
    expect(result.stdout).toContain('tiny-json 2.7.1 -> 3.0.0')
  })

  it('refuses a gem that was added', async () => {
    const result = await compare([{ base: BASE_LOCK, head: lockfile([...SPECS, 'fresh-helper (0.1.0)']) }])
    expect(result.outputs).toEqual({ 'patch-only': 'false' })
    expect(result.stdout).toContain('fresh-helper 0.1.0 was added')
  })

  it('refuses a gem that was removed', async () => {
    const result = await compare([{ base: BASE_LOCK, head: lockfile(changed({ 'tiny-json (2.7.1)': null })) }])
    expect(result.outputs).toEqual({ 'patch-only': 'false' })
    expect(result.stdout).toContain('tiny-json 2.7.1 was removed')
  })

  it('passes a patch change to a gem listed once per platform', async () => {
    const head = lockfile(changed({
      'demo-parser (1.16.0-arm64-darwin)': 'demo-parser (1.16.2-arm64-darwin)',
      'demo-parser (1.16.0-x86_64-linux)': 'demo-parser (1.16.2-x86_64-linux)'
    }))
    const result = await compare([{ base: BASE_LOCK, head }])
    expect(result.status, result.stdout + result.stderr).toBe(0)
    expect(result.outputs).toEqual({ 'patch-only': 'true' })
  })

  it('refuses a minor change on one platform', async () => {
    const head = lockfile(changed({
      'demo-parser (1.16.0-arm64-darwin)': 'demo-parser (1.16.2-arm64-darwin)',
      'demo-parser (1.16.0-x86_64-linux)': 'demo-parser (1.17.0-x86_64-linux)'
    }))
    const result = await compare([{ base: BASE_LOCK, head }])
    expect(result.outputs).toEqual({ 'patch-only': 'false' })
    expect(result.stdout).toContain('demo-parser (x86_64-linux) 1.16.0 -> 1.17.0')
  })

  it('refuses a gem that appears for a new platform', async () => {
    const head = lockfile([...SPECS, 'demo-parser (1.16.0-x86_64-linux-musl)'])
    const result = await compare([{ base: BASE_LOCK, head }])
    expect(result.outputs).toEqual({ 'patch-only': 'false' })
    expect(result.stdout).toContain('demo-parser (x86_64-linux-musl) 1.16.0 was added')
  })

  it('refuses a prerelease version', async () => {
    const result = await compare([{ base: BASE_LOCK, head: lockfile(changed({ 'sample-rack (2.2.8)': 'sample-rack (2.2.9.rc1)' })) }])
    expect(result.outputs).toEqual({ 'patch-only': 'false' })
    expect(result.stdout).toContain('sample-rack 2.2.8 -> 2.2.9.rc1 is not a plain numeric version')
  })

  it('refuses moving off a prerelease, even to a plain version', async () => {
    const base = lockfile(changed({ 'sample-rack (2.2.8)': 'sample-rack (2.2.9.pre.1)' }))
    const result = await compare([{ base, head: lockfile(changed({ 'sample-rack (2.2.8)': 'sample-rack (2.2.9)' })) }])
    expect(result.outputs).toEqual({ 'patch-only': 'false' })
  })

  it('passes a patch change to a four-part version', async () => {
    const head = lockfile(changed({
      'example-framework (7.1.3.4)': 'example-framework (7.1.3.5)',
      'example-support (7.1.3.4)': 'example-support (7.1.3.5)'
    }).map((spec) => [].concat(spec).map((line) => line.replace('(= 7.1.3.4)', '(= 7.1.3.5)'))))
    expect(head).toContain('      example-support (= 7.1.3.5)')
    const result = await compare([{ base: BASE_LOCK, head }])
    expect(result.status, result.stdout + result.stderr).toBe(0)
    expect(result.outputs).toEqual({ 'patch-only': 'true' })
  })

  it('refuses a git source moving to another revision, though the version stays', async () => {
    const git = { remote: 'https://git.example.test/example/forked-gem.git', revision: '1'.repeat(40), specs: ['forked-gem (0.4.0)'] }
    const base = lockfile(SPECS, { git })
    const head = lockfile(SPECS, { git: { ...git, revision: '2'.repeat(40) } })
    const result = await compare([{ base, head }])
    expect(result.outputs).toEqual({ 'patch-only': 'false' })
    expect(result.stdout).toContain('forked-gem 0.4.0 was removed')
    expect(result.stdout).toContain('forked-gem 0.4.0 was added')
  })

  it('checks every changed lockfile, not just the first', async () => {
    const result = await compare([
      { path: 'Gemfile.lock', base: BASE_LOCK, head: lockfile(changed({ 'sample-rack (2.2.8)': 'sample-rack (2.2.9)' })) },
      { path: 'engines/example-engine/Gemfile.lock', base: BASE_LOCK, head: lockfile(changed({ 'tiny-json (2.7.1)': 'tiny-json (2.8.0)' })) }
    ])
    expect(result.outputs).toEqual({ 'patch-only': 'false' })
    expect(result.stdout).toContain('"engines/example-engine/Gemfile.lock": tiny-json 2.7.1 -> 2.8.0')
  })

  it.each(['added', 'removed', 'renamed'])('refuses a lockfile that was %s', async (status) => {
    const entry = status === 'added' ? { status, head: BASE_LOCK } : status === 'removed' ? { status, base: BASE_LOCK } : { status }
    const result = await compare([entry])
    expect(result.status, result.stdout + result.stderr).toBe(0)
    expect(result.outputs).toEqual({ 'patch-only': 'false' })
    expect(result.stdout).toContain(`"Gemfile.lock": ${status}`)
  })

  it.each([
    ['text that is not a lockfile', 'this is not a lockfile\n'],
    ['an empty file', ''],
    ['a spec line without a version', BASE_LOCK.replace('    tiny-json (2.7.1)', '    tiny-json 2.7.1')],
    ['a spec line indented oddly', BASE_LOCK.replace('    tiny-json (2.7.1)', '     tiny-json (2.7.1)')],
    ['the same spec twice', BASE_LOCK.replace('    tiny-json (2.7.1)', '    tiny-json (2.7.1)\n    tiny-json (2.7.2)')]
  ])('fails on %s', async (_name, broken) => {
    for (const entry of [{ base: broken, head: BASE_LOCK }, { base: BASE_LOCK, head: broken }]) {
      const result = await compare([entry])
      expect(result.status).not.toBe(0)
      expect(result.stdout).toContain('::error::Could not compare Gemfile.lock versions')
      expect(result.outputs).toEqual({})
    }
  })

  it('fails when the fetch step left no directory', async () => {
    for (const dir of ['', path.join(tmpdir(), 'security-patch-no-such-dir')]) {
      const result = await compareIn(dir)
      expect(result.status).not.toBe(0)
      expect(result.outputs).toEqual({})
    }
  })
})

describe('Fetch changed Gemfile.lock files', () => {
  const FILES = `GET repos/${REPO}/pulls/${PR}/files?per_page=100`
  const PULL = `GET repos/${REPO}/pulls/${PR}`
  const content = (file, sha) => `GET repos/${REPO}/contents/${file}?ref=${sha}`
  const NEW_LOCK = lockfile(changed({ 'sample-rack (2.2.8)': 'sample-rack (2.2.9)' }))

  // Run the fetch step, then the comparison on what it fetched.
  async function fetchThenCompare (routes) {
    const temp = mkdtempSync(path.join(tmpdir(), 'security-patch-temp-'))
    try {
      const fetched = await run('Fetch changed Gemfile.lock files', { routes, temp })
      const dir = fetched.outputs.dir
      const entries = dir && existsSync(dir)
        ? readdirSync(dir).sort().map((entry) => Object.fromEntries(readdirSync(path.join(dir, entry)).map((name) => [name, readFileSync(path.join(dir, entry, name), 'utf8')])))
        : null
      const compared = fetched.status === 0 ? await compareIn(dir) : null
      return { fetched, entries, compared }
    } finally {
      rmSync(temp, { recursive: true, force: true })
    }
  }

  it('fetches each modified Gemfile.lock at the base and at the checked commit', async () => {
    const { fetched, entries, compared } = await fetchThenCompare({
      [FILES]: { body: [
        { filename: 'Gemfile.lock', status: 'modified' },
        { filename: 'Gemfile', status: 'modified' },
        { filename: 'apps/demo site/Gemfile.lock', status: 'modified' },
        { filename: 'package-lock.json', status: 'modified' }
      ] },
      [PULL]: { body: { head: { sha: HEAD }, labels: [] } },
      [content('Gemfile.lock', BASE)]: { body: BASE_LOCK },
      [content('Gemfile.lock', HEAD)]: { body: NEW_LOCK },
      [content('apps/demo%20site/Gemfile.lock', BASE)]: { body: BASE_LOCK },
      [content('apps/demo%20site/Gemfile.lock', HEAD)]: { body: BASE_LOCK }
    })
    expect(fetched.status, fetched.stdout + fetched.stderr).toBe(0)
    expect(entries).toEqual([
      { path: 'Gemfile.lock', status: 'modified', base: BASE_LOCK, head: NEW_LOCK },
      { path: 'apps/demo site/Gemfile.lock', status: 'modified', base: BASE_LOCK, head: BASE_LOCK }
    ])
    for (const call of fetched.calls.filter((c) => c.includes('/contents/'))) {
      expect(call).toContain('Accept: application/vnd.github.raw+json')
    }
    expect(compared.outputs).toEqual({ 'patch-only': 'true' })
  })

  it('reads the file list before it confirms the head, so the list is for the checked commit', async () => {
    const { fetched } = await fetchThenCompare({
      [FILES]: { body: [] },
      [PULL]: { body: { head: { sha: HEAD }, labels: [] } }
    })
    expect(fetched.status, fetched.stdout + fetched.stderr).toBe(0)
    expect(fetched.calls[0]).toContain('/files?per_page=100')
    expect(fetched.calls[0]).toContain('--paginate')
    expect(fetched.calls[1]).toContain(`repos/${REPO}/pulls/${PR} --jq`)
  })

  it('fetches nothing for a lockfile that was added or renamed away, and the comparison refuses it', async () => {
    const { fetched, entries, compared } = await fetchThenCompare({
      [FILES]: { body: [
        { filename: 'engines/example-engine/Gemfile.lock', status: 'added' },
        { filename: 'old/Gemfile.lock.bak', previous_filename: 'old/Gemfile.lock', status: 'renamed' }
      ] },
      [PULL]: { body: { head: { sha: HEAD }, labels: [] } }
    })
    expect(fetched.status, fetched.stdout + fetched.stderr).toBe(0)
    expect(entries).toEqual([
      { path: 'engines/example-engine/Gemfile.lock', status: 'added' },
      { path: 'old/Gemfile.lock.bak', status: 'renamed' }
    ])
    expect(fetched.calls.filter((c) => c.includes('/contents/'))).toEqual([])
    expect(compared.outputs).toEqual({ 'patch-only': 'false' })
  })

  it('passes a PR that changes no Gemfile.lock', async () => {
    const { fetched, entries, compared } = await fetchThenCompare({
      [FILES]: { body: [{ filename: 'Gemfile', status: 'modified' }] },
      [PULL]: { body: { head: { sha: HEAD }, labels: [] } }
    })
    expect(fetched.status, fetched.stdout + fetched.stderr).toBe(0)
    expect(entries).toEqual([])
    expect(compared.outputs).toEqual({ 'patch-only': 'true' })
  })

  it('fails when the head has moved past the commit this run checks', async () => {
    const { fetched } = await fetchThenCompare({
      [FILES]: { body: [{ filename: 'Gemfile.lock', status: 'modified' }] },
      [PULL]: { body: { head: { sha: NEWER }, labels: [] } },
      [content('Gemfile.lock', BASE)]: { body: BASE_LOCK },
      [content('Gemfile.lock', HEAD)]: { body: NEW_LOCK }
    })
    expect(fetched.status).not.toBe(0)
    expect(fetched.stdout).toContain(`head is now ${NEWER}`)
    expect(fetched.outputs).toEqual({})
    expect(fetched.calls.filter((c) => c.includes('/contents/'))).toEqual([])
  })

  it('fails when a lockfile cannot be read', async () => {
    const { fetched } = await fetchThenCompare({
      [FILES]: { body: [{ filename: 'Gemfile.lock', status: 'modified' }] },
      [PULL]: { body: { head: { sha: HEAD }, labels: [] } },
      [content('Gemfile.lock', BASE)]: { body: BASE_LOCK }
    })
    expect(fetched.status).not.toBe(0)
    expect(fetched.outputs).toEqual({})
  })

  it('fails when the file list cannot be read', async () => {
    const { fetched } = await fetchThenCompare({ [FILES]: { status: 500, body: { message: 'Server Error' } } })
    expect(fetched.status).not.toBe(0)
    expect(fetched.outputs).toEqual({})
  })

  it('fails when the file list is too long to be complete', async () => {
    const files = Array.from({ length: 3000 }, (_, i) => ({ filename: `generated/file-${i}.txt`, status: 'added' }))
    const { fetched } = await fetchThenCompare({
      [FILES]: { body: files },
      [PULL]: { body: { head: { sha: HEAD }, labels: [] } }
    })
    expect(fetched.status).not.toBe(0)
    expect(fetched.stdout).toContain('too many files')
    expect(fetched.outputs).toEqual({})
  })
})

describe('Evaluate eligibility', () => {
  const PULL = `GET repos/${REPO}/pulls/${PR}`
  const pull = (labels = [], sha = HEAD) => ({ [PULL]: { body: { head: { sha }, labels: labels.map((name) => ({ name })) } } })

  async function gate ({ alerts = '2', updateType = 'version-update:semver-patch', patchOnly = 'true', routes = pull() } = {}) {
    return run('Evaluate eligibility', {
      routes,
      context: {
        'steps.alerts.outputs.open-count': alerts,
        'steps.meta.outputs.update-type': updateType,
        'steps.lockfile-versions.outputs.patch-only': patchOnly
      }
    })
  }

  it('is eligible with an open alert, a patch update, patch-level lockfiles and no hold label', async () => {
    const result = await gate({ routes: pull(['dependencies', 'security']) })
    expect(result.status, result.stdout + result.stderr).toBe(0)
    expect(result.outputs).toEqual({ eligible: 'true' })
  })

  it('reads the labels from the PR as it is now', async () => {
    const result = await gate({ routes: pull(['dependencies', 'needs-human-approval']) })
    expect(result.status, result.stdout + result.stderr).toBe(0)
    expect(result.outputs).toEqual({ eligible: 'false' })
    expect(result.stdout).toContain('needs-human-approval=true')
    expect(result.calls).toEqual([`api repos/${REPO}/pulls/${PR}`])
  })

  it.each([
    ['a lockfile change that is not patch-level', { patchOnly: 'false' }],
    ['no lockfile result', { patchOnly: '' }],
    ['no open alert', { alerts: '0' }],
    ['no alert count', { alerts: '' }],
    ['a minor update', { updateType: 'version-update:semver-minor' }]
  ])('is not eligible with %s', async (_name, inputs) => {
    const result = await gate(inputs)
    expect(result.status, result.stdout + result.stderr).toBe(0)
    expect(result.outputs).toEqual({ eligible: 'false' })
  })

  it('fails when the head has moved past the commit this run checked', async () => {
    const result = await gate({ routes: pull([], NEWER) })
    expect(result.status).not.toBe(0)
    expect(result.outputs).toEqual({})
  })

  it('fails when the PR cannot be read', async () => {
    const result = await gate({ routes: {} })
    expect(result.status).not.toBe(0)
    expect(result.outputs).toEqual({})
  })
})

describe('Approve PR', () => {
  const REVIEWS = `GET repos/${REPO}/pulls/${PR}/reviews?per_page=100`
  const APPROVE = `api -X POST repos/${REPO}/pulls/${PR}/reviews -f commit_id=${HEAD} -f event=APPROVE`
  const review = (login, state, sha) => ({ user: { login }, state, commit_id: sha })

  async function approve (reviews) {
    return run('Approve PR', {
      routes: {
        [REVIEWS]: { body: reviews },
        [`POST repos/${REPO}/pulls/${PR}/reviews`]: { body: { id: 1 } }
      }
    })
  }

  it('approves the commit this run checked, by its sha', async () => {
    const result = await approve([])
    expect(result.status, result.stdout + result.stderr).toBe(0)
    expect(result.calls).toContain(APPROVE)
  })

  it('does not approve again a commit the bot already approved', async () => {
    const result = await approve([review('github-actions[bot]', 'APPROVED', HEAD)])
    expect(result.status, result.stdout + result.stderr).toBe(0)
    expect(result.calls.filter((c) => c.includes('-X POST'))).toEqual([])
  })

  it.each([
    ['the bot approved an older commit', [review('github-actions[bot]', 'APPROVED', BASE)]],
    ['the bot approval of this commit was dismissed', [review('github-actions[bot]', 'DISMISSED', HEAD)]],
    ['someone else approved this commit', [review('example-maintainer', 'APPROVED', HEAD)]]
  ])('approves when %s', async (_name, reviews) => {
    const result = await approve(reviews)
    expect(result.status, result.stdout + result.stderr).toBe(0)
    expect(result.calls).toContain(APPROVE)
  })

  it('fails, approving nothing, when the reviews cannot be read', async () => {
    const result = await run('Approve PR', { routes: {} })
    expect(result.status).not.toBe(0)
    expect(result.calls.filter((c) => c.includes('-X POST'))).toEqual([])
  })
})

describe('Enable squash auto-merge', () => {
  it('arms auto-merge only for the commit this run checked', async () => {
    const result = await run('Enable squash auto-merge')
    expect(result.status, result.stdout + result.stderr).toBe(0)
    expect(result.calls).toEqual([`pr merge --squash --auto --match-head-commit ${HEAD} ${PR_URL}`])
  })

  it('fails when GitHub refuses because the head moved', async () => {
    const result = await run('Enable squash auto-merge', { env: { FAKE_GH_MERGE_FAILS: '1' } })
    expect(result.status).not.toBe(0)
  })
})
