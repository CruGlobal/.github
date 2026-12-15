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

const WITHDRAW_FIRST = 'Withdraw auto-merge an earlier run enabled'
const FETCH = 'Fetch changed Bundler lockfiles'
const COMPARE = 'Compare Bundler lockfile versions'
const GATE = 'Evaluate eligibility'
const APPROVE = 'Approve PR'
const ARM = 'Enable squash auto-merge'
const WITHDRAW = 'Withdraw auto-merge from ineligible PR'
const DISMISS = 'Dismiss bot approvals of ineligible PR'
const RETRY = 'Explain how to retry'

const REPO = 'example-org/example-app'
const PR = '7'
const BASE = 'b'.repeat(40)
const HEAD = 'a'.repeat(40)
const NEWER = 'c'.repeat(40)
const PR_URL = `https://github.com/${REPO}/pull/${PR}`
const PULL = `GET repos/${REPO}/pulls/${PR}`
const REVIEWS = `GET repos/${REPO}/pulls/${PR}/reviews?per_page=100`
const dismissal = (id) => `PUT repos/${REPO}/pulls/${PR}/reviews/${id}/dismissals`

const CONTEXT = {
  'github.repository': REPO,
  'github.event.pull_request.number': PR,
  'github.event.pull_request.base.sha': BASE,
  'github.event.pull_request.head.sha': HEAD,
  'github.event.pull_request.html_url': PR_URL,
  'secrets.GITHUB_TOKEN': 'fake-token'
}

// Fake gh. Every call's arguments are recorded, one line per call.
//
// `gh api` answers from the JSON file FAKE_GH_ROUTES, keyed "METHOD path".
// A route is { status, body } or { status, pages: [...] }: a string is sent
// as it is, anything else as JSON, and a path with no route answers 404 the
// way gh fails on one. Without --paginate only the first page comes back;
// with it every page does, one after another, each through --jq the way gh
// applies it per page.
//
// The PR's auto-merge state lives in $FAKE_GH_OUT/armed. `gh pr view --json
// autoMergeRequest` reads it, and `gh pr merge` records its flags as one JSON
// line in $FAKE_GH_OUT/merges and changes it: --disable-auto clears it (or
// fails with FAKE_GH_DISABLE_FAILS, or answers success without clearing it
// with FAKE_GH_DISABLE_IGNORED), and --auto sets it, keeping the
// --match-head-commit sha in $FAKE_GH_OUT/armed-head, unless
// FAKE_GH_MERGE_FAILS makes GitHub refuse.
const FAKE_GH = `#!/bin/bash
printf '%s\\n' "$*" >> "$FAKE_GH_OUT/calls"
state="$FAKE_GH_OUT/armed"
if [ "$1 $2" = "pr view" ]; then
  shift 2
  filter=""
  while [ $# -gt 0 ]; do
    case "$1" in
      -q|--jq) filter="$2"; shift 2 ;;
      --json) shift 2 ;;
      *) shift ;;
    esac
  done
  if [ -n "$FAKE_GH_VIEW_FAILS" ]; then echo "GraphQL: Could not resolve to a PullRequest" >&2; exit 1; fi
  if [ "$(cat "$state" 2>/dev/null)" = true ]; then
    body='{"autoMergeRequest":{"mergeMethod":"SQUASH"}}'
  else
    body='{"autoMergeRequest":null}'
  fi
  if [ -n "$filter" ]; then jq -r "$filter" <<< "$body"; else printf '%s\\n' "$body"; fi
  exit 0
fi
if [ "$1 $2" = "pr merge" ]; then
  shift 2
  auto=false; squash=false; disable=false; match=""; url=""
  while [ $# -gt 0 ]; do
    case "$1" in
      --auto) auto=true; shift ;;
      --squash) squash=true; shift ;;
      --disable-auto) disable=true; shift ;;
      --match-head-commit) match="$2"; shift 2 ;;
      -*) shift ;;
      *) url="$1"; shift ;;
    esac
  done
  jq -cn --argjson auto "$auto" --argjson squash "$squash" --argjson disable "$disable" --arg match "$match" --arg url "$url" \\
    '{auto: $auto, squash: $squash, disableAuto: $disable, matchHeadCommit: $match, url: $url}' >> "$FAKE_GH_OUT/merges"
  if [ "$disable" = true ]; then
    if [ -n "$FAKE_GH_DISABLE_FAILS" ]; then echo "GraphQL: Resource not accessible by integration (disablePullRequestAutoMerge)" >&2; exit 1; fi
    [ -n "$FAKE_GH_DISABLE_IGNORED" ] || echo false > "$state"
    exit 0
  fi
  if [ -n "$FAKE_GH_MERGE_FAILS" ]; then echo "GraphQL: Head sha didn't match expected head sha (enablePullRequestAutoMerge)" >&2; exit 1; fi
  echo true > "$state"
  printf '%s' "$match" > "$FAKE_GH_OUT/armed-head"
  exit 0
fi
shift
method=GET; target=""; filter=""; paginate=""
while [ $# -gt 0 ]; do
  case "$1" in
    -X|--method) method="$2"; shift 2 ;;
    -q|--jq) filter="$2"; shift 2 ;;
    --paginate) paginate=1; shift ;;
    -f|-F|--field|--raw-field|-H|--header) shift 2 ;;
    -*) shift ;;
    *) target="$1"; shift ;;
  esac
done
route=$(jq -c --arg key "$method $target" '.[$key] // {status: 404, body: {message: "Not Found"}}' "$FAKE_GH_ROUTES")
status=$(jq -r '.status // 200' <<< "$route")
pages=$(jq -c 'if has("pages") then .pages else [.body] end' <<< "$route")
emit () { jq -j 'if type == "string" then . else tojson end' <<< "$1"; }
if [ "$status" -ge 400 ]; then
  emit "$(jq -c '.[0]' <<< "$pages")"
  echo "gh: HTTP $status" >&2
  exit 1
fi
count=$(jq 'length' <<< "$pages")
[ -n "$paginate" ] || count=1
for ((i = 0; i < count; i++)); do
  page=$(jq -c --argjson i "$i" '.[$i]' <<< "$pages")
  if [ -n "$filter" ]; then emit "$page" | jq -r "$filter"; else emit "$page"; fi
done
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

const readLines = (file) => existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean) : []

// Where the fake gh keeps the PR's state. Steps run one after another on the
// same state see each other's changes, as the steps of one job do.
function freshState ({ armed = false } = {}) {
  const out = mkdtempSync(path.join(tmpdir(), 'security-patch-out-'))
  writeFileSync(path.join(out, 'armed'), armed ? 'true\n' : 'false\n')
  return out
}

const isArmed = (out) => readFileSync(path.join(out, 'armed'), 'utf8').trim() === 'true'

// Run one step with the fake gh. `temp` is the runner's temp directory and
// `state` the fake's; the caller owns each one it passes in, so it can look
// at what the step left there. The calls and merges are this step's only.
async function run (name, { context = {}, routes = {}, env = {}, temp, state, armed = false } = {}) {
  const runnerTemp = temp ?? mkdtempSync(path.join(tmpdir(), 'security-patch-temp-'))
  const out = state ?? freshState({ armed })
  for (const file of ['calls', 'merges']) rmSync(path.join(out, file), { force: true })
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
    result.calls = readLines(path.join(out, 'calls'))
    result.merges = readLines(path.join(out, 'merges')).map((line) => JSON.parse(line))
    result.armed = isArmed(out)
    return result
  } finally {
    if (!state) rmSync(out, { recursive: true, force: true })
    if (!temp) rmSync(runnerTemp, { recursive: true, force: true })
  }
}

const review = (id, login, state, sha) => ({ id, user: { login }, state, commit_id: sha })
const pull = ({ labels = [], sha = HEAD } = {}) => ({ [PULL]: { body: { head: { sha }, labels: labels.map((name) => ({ name })) } } })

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
  return run(COMPARE, { context: { 'steps.lockfiles.outputs.dir': dir } })
}

async function compare (entries) {
  const dir = lockDir(entries)
  try {
    return await compareIn(dir)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

async function gate ({ alerts = '2', updateType = 'version-update:semver-patch', patchOnly = 'true', routes = pull(), state } = {}) {
  return run(GATE, {
    routes,
    state,
    context: {
      'steps.alerts.outputs.open-count': alerts,
      'steps.meta.outputs.update-type': updateType,
      'steps.lockfile-versions.outputs.patch-only': patchOnly
    }
  })
}

describe('which runs may act', () => {
  const names = job.steps.map((s) => s.name)
  const at = (name) => names.indexOf(name)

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

  it('withdraws any earlier arming before anything else, on every run', () => {
    expect(at(WITHDRAW_FIRST)).toBe(0)
    expect(step(WITHDRAW_FIRST).step.if).toBeUndefined()
  })

  it('withdraws auto-merge the same way at the start and at the end', () => {
    expect(step(WITHDRAW_FIRST).step.run).toBe(step(WITHDRAW).step.run)
    expect(step(WITHDRAW_FIRST).step.env).toEqual(step(WITHDRAW).step.env)
  })

  it('checks the lockfiles and labels before it decides, and decides before it acts', () => {
    expect(at(FETCH)).toBeGreaterThan(at('Count open Dependabot alerts for the updated dependencies'))
    expect(at(COMPARE)).toBe(at(FETCH) + 1)
    expect(at(GATE)).toBe(at(COMPARE) + 1)
    expect(at(APPROVE)).toBe(at(GATE) + 1)
    expect(at(ARM)).toBe(at(APPROVE) + 1)
    expect(at(WITHDRAW)).toBe(at(ARM) + 1)
    expect(at(DISMISS)).toBe(at(WITHDRAW) + 1)
    expect(at(RETRY)).toBe(names.length - 1)
    expect(step(FETCH).step.id).toBe('lockfiles')
    expect(step(COMPARE).step.id).toBe('lockfile-versions')
    expect(step(ARM).step.id).toBe('arm')
  })

  it('approves only on an eligible decision, and arms only after an approve step that found no hold label', () => {
    expect(step(APPROVE).step.id).toBe('approve')
    expect(step(APPROVE).step.if).toBe("${{ steps.gate.outputs.eligible == 'true' }}")
    expect(step(ARM).step.if).toBe("${{ steps.gate.outputs.eligible == 'true' && steps.approve.outputs.held == 'false' }}")
  })

  it.each([WITHDRAW, DISMISS])('%s runs on an ineligible or held PR or a failed run, but not a cancelled one', (name) => {
    expect(step(name).step.if).toBe("${{ !cancelled() && (failure() || steps.gate.outputs.eligible == 'false' || steps.approve.outputs.held == 'true' || steps.arm.outputs.held == 'true') }}")
  })

  it(`${RETRY} runs only when the job failed`, () => {
    expect(step(RETRY).step.if).toBe('${{ failure() }}')
  })
})

describe(COMPARE, () => {
  it('passes a patch-level change', async () => {
    const result = await compare([{ base: BASE_LOCK, head: lockfile(changed({ 'sample-rack (2.2.8)': 'sample-rack (2.2.9)' })) }])
    expect(result.status, result.stdout + result.stderr).toBe(0)
    expect(result.outputs).toEqual({ 'patch-only': 'true' })
  })

  it('passes when no Bundler lockfile changed', async () => {
    const result = await compare([])
    expect(result.status, result.stdout + result.stderr).toBe(0)
    expect(result.outputs).toEqual({ 'patch-only': 'true' })
    expect(result.stdout).toContain('no Bundler lockfile changed')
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

  it.each([
    ['a patch downgrade', 'sample-rack (2.2.8)', 'sample-rack (2.2.7)', 'sample-rack 2.2.8 -> 2.2.7 is a downgrade'],
    ['a downgrade in the fourth part', 'example-support (7.1.3.4)', 'example-support (7.1.3.3)', 'example-support 7.1.3.4 -> 7.1.3.3 is a downgrade'],
    ['a downgrade compared by number, not by text', 'tiny-json (2.7.1)', 'tiny-json (2.7.0.10)', 'tiny-json 2.7.1 -> 2.7.0.10 is a downgrade']
  ])('refuses %s', async (_name, from, to, message) => {
    const result = await compare([{ base: BASE_LOCK, head: lockfile(changed({ [from]: to })) }])
    expect(result.status, result.stdout + result.stderr).toBe(0)
    expect(result.outputs).toEqual({ 'patch-only': 'false' })
    expect(result.stdout).toContain(message)
  })

  it('passes an upgrade that only looks lower as text', async () => {
    const result = await compare([{ base: BASE_LOCK, head: lockfile(changed({ 'sample-rack (2.2.8)': 'sample-rack (2.2.10)' })) }])
    expect(result.outputs).toEqual({ 'patch-only': 'true' })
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

  it('checks a gems.locked the same way', async () => {
    const pass = await compare([{ path: 'gems.locked', base: BASE_LOCK, head: lockfile(changed({ 'sample-rack (2.2.8)': 'sample-rack (2.2.9)' })) }])
    expect(pass.outputs).toEqual({ 'patch-only': 'true' })
    const refuse = await compare([{ path: 'gems.locked', base: BASE_LOCK, head: lockfile(changed({ 'tiny-json (2.7.1)': 'tiny-json (2.8.0)' })) }])
    expect(refuse.outputs).toEqual({ 'patch-only': 'false' })
    expect(refuse.stdout).toContain('"gems.locked": tiny-json 2.7.1 -> 2.8.0 moves more than the patch level')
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
      expect(result.stdout).toContain('::error::Could not compare Bundler lockfile versions')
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

describe(FETCH, () => {
  const FILES = `GET repos/${REPO}/pulls/${PR}/files?per_page=100`
  const content = (file, sha) => `GET repos/${REPO}/contents/${file}?ref=${sha}`
  const NEW_LOCK = lockfile(changed({ 'sample-rack (2.2.8)': 'sample-rack (2.2.9)' }))

  // Run the fetch step, then the comparison on what it fetched.
  async function fetchThenCompare (routes) {
    const temp = mkdtempSync(path.join(tmpdir(), 'security-patch-temp-'))
    try {
      const fetched = await run(FETCH, { routes, temp })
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

  it('fetches each modified Bundler lockfile at the base and at the checked commit', async () => {
    const { fetched, entries, compared } = await fetchThenCompare({
      [FILES]: { body: [
        { filename: 'Gemfile.lock', status: 'modified' },
        { filename: 'Gemfile', status: 'modified' },
        { filename: 'apps/demo site/Gemfile.lock', status: 'modified' },
        { filename: 'tools/gems.locked', status: 'modified' },
        { filename: 'package-lock.json', status: 'modified' }
      ] },
      ...pull(),
      [content('Gemfile.lock', BASE)]: { body: BASE_LOCK },
      [content('Gemfile.lock', HEAD)]: { body: NEW_LOCK },
      [content('apps/demo%20site/Gemfile.lock', BASE)]: { body: BASE_LOCK },
      [content('apps/demo%20site/Gemfile.lock', HEAD)]: { body: BASE_LOCK },
      [content('tools/gems.locked', BASE)]: { body: BASE_LOCK },
      [content('tools/gems.locked', HEAD)]: { body: NEW_LOCK }
    })
    expect(fetched.status, fetched.stdout + fetched.stderr).toBe(0)
    expect(entries).toEqual([
      { path: 'Gemfile.lock', status: 'modified', base: BASE_LOCK, head: NEW_LOCK },
      { path: 'apps/demo site/Gemfile.lock', status: 'modified', base: BASE_LOCK, head: BASE_LOCK },
      { path: 'tools/gems.locked', status: 'modified', base: BASE_LOCK, head: NEW_LOCK }
    ])
    for (const call of fetched.calls.filter((c) => c.includes('/contents/'))) {
      expect(call).toContain('Accept: application/vnd.github.raw+json')
    }
    expect(compared.outputs).toEqual({ 'patch-only': 'true' })
  })

  it('reads every page of the file list', async () => {
    const { fetched, entries, compared } = await fetchThenCompare({
      [FILES]: { pages: [
        [{ filename: 'Gemfile', status: 'modified' }],
        [{ filename: 'Gemfile.lock', status: 'modified' }]
      ] },
      ...pull(),
      [content('Gemfile.lock', BASE)]: { body: BASE_LOCK },
      [content('Gemfile.lock', HEAD)]: { body: lockfile(changed({ 'tiny-json (2.7.1)': 'tiny-json (2.8.0)' })) }
    })
    expect(fetched.status, fetched.stdout + fetched.stderr).toBe(0)
    expect(entries.map((entry) => entry.path)).toEqual(['Gemfile.lock'])
    expect(compared.outputs).toEqual({ 'patch-only': 'false' })
  })

  it('reads the file list before it confirms the head, so the list is for the checked commit', async () => {
    const { fetched } = await fetchThenCompare({ [FILES]: { body: [] }, ...pull() })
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
      ...pull()
    })
    expect(fetched.status, fetched.stdout + fetched.stderr).toBe(0)
    expect(entries).toEqual([
      { path: 'engines/example-engine/Gemfile.lock', status: 'added' },
      { path: 'old/Gemfile.lock.bak', status: 'renamed' }
    ])
    expect(fetched.calls.filter((c) => c.includes('/contents/'))).toEqual([])
    expect(compared.outputs).toEqual({ 'patch-only': 'false' })
  })

  it('passes a PR that changes no Bundler lockfile', async () => {
    const { fetched, entries, compared } = await fetchThenCompare({
      [FILES]: { body: [{ filename: 'Gemfile', status: 'modified' }] },
      ...pull()
    })
    expect(fetched.status, fetched.stdout + fetched.stderr).toBe(0)
    expect(entries).toEqual([])
    expect(compared.outputs).toEqual({ 'patch-only': 'true' })
  })

  it('fails when the head has moved past the commit this run checks', async () => {
    const { fetched } = await fetchThenCompare({
      [FILES]: { body: [{ filename: 'Gemfile.lock', status: 'modified' }] },
      ...pull({ sha: NEWER }),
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
      ...pull(),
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
    const { fetched } = await fetchThenCompare({ [FILES]: { body: files }, ...pull() })
    expect(fetched.status).not.toBe(0)
    expect(fetched.stdout).toContain('too many files')
    expect(fetched.outputs).toEqual({})
  })
})

describe(GATE, () => {
  it('is eligible with an open alert, a patch update, patch-level lockfiles and no hold label', async () => {
    const result = await gate({ routes: pull({ labels: ['dependencies', 'security'] }) })
    expect(result.status, result.stdout + result.stderr).toBe(0)
    expect(result.outputs).toEqual({ eligible: 'true' })
  })

  it.each(['needs-human-approval', 'Needs-Human-Approval', 'NEEDS-HUMAN-APPROVAL'])('is not eligible with the label %s, read from the PR as it is now', async (label) => {
    const result = await gate({ routes: pull({ labels: ['dependencies', label] }) })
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
    const result = await gate({ routes: pull({ sha: NEWER }) })
    expect(result.status).not.toBe(0)
    expect(result.outputs).toEqual({})
  })

  it('fails when the PR cannot be read', async () => {
    const result = await gate({ routes: {} })
    expect(result.status).not.toBe(0)
    expect(result.outputs).toEqual({})
  })
})

describe(APPROVE, () => {
  const POST = `POST repos/${REPO}/pulls/${PR}/reviews`
  const APPROVAL = `api -X POST repos/${REPO}/pulls/${PR}/reviews -f commit_id=${HEAD} -f event=APPROVE --jq .id`
  const posts = (result) => result.calls.filter((c) => c.includes('-X POST'))
  const dismissals = (result) => result.calls.filter((c) => c.includes('-X PUT'))

  async function approve (reviews, { head = HEAD, labels = ['dependencies'], posted = { id: 4242 }, dismissFails = false } = {}) {
    return run(APPROVE, {
      routes: {
        [REVIEWS]: Array.isArray(reviews) ? { body: reviews } : reviews,
        [POST]: { body: posted },
        ...pull({ sha: head, labels }),
        [dismissal(4242)]: dismissFails ? { status: 422, body: { message: 'Validation Failed' } } : { body: {} }
      }
    })
  }

  it('approves the commit this run checked, by its sha', async () => {
    const result = await approve([])
    expect(result.status, result.stdout + result.stderr).toBe(0)
    expect(result.outputs).toEqual({ held: 'false' })
    expect(posts(result)).toEqual([APPROVAL])
    expect(dismissals(result)).toEqual([])
  })

  it.each(['needs-human-approval', 'Needs-Human-Approval'])('posts no approval when the label %s was added after the gate', async (label) => {
    const result = await approve([], { labels: ['dependencies', label] })
    expect(result.status, result.stdout + result.stderr).toBe(0)
    expect(result.outputs).toEqual({ held: 'true' })
    expect(posts(result)).toEqual([])
    expect(result.calls).toEqual([`api repos/${REPO}/pulls/${PR} --jq any(.labels[]; .name | ascii_downcase == "needs-human-approval")`])
  })

  it('fails, approving nothing, when the labels cannot be read', async () => {
    const result = await run(APPROVE, { routes: { [REVIEWS]: { body: [] }, [POST]: { body: { id: 4242 } } } })
    expect(result.status).not.toBe(0)
    expect(posts(result)).toEqual([])
    expect(result.outputs).toEqual({})
  })

  it('does not approve again a commit the bot already approved', async () => {
    const result = await approve([review(1, 'github-actions[bot]', 'APPROVED', HEAD)])
    expect(result.status, result.stdout + result.stderr).toBe(0)
    expect(posts(result)).toEqual([])
  })

  it('finds the bot approval on a later page of reviews', async () => {
    const result = await approve({ pages: [
      [review(1, 'example-maintainer', 'COMMENTED', HEAD)],
      [review(2, 'github-actions[bot]', 'APPROVED', HEAD)]
    ] })
    expect(result.status, result.stdout + result.stderr).toBe(0)
    expect(posts(result)).toEqual([])
  })

  it.each([
    ['the bot approved an older commit', [review(1, 'github-actions[bot]', 'APPROVED', BASE)]],
    ['the bot approval of this commit was dismissed', [review(1, 'github-actions[bot]', 'DISMISSED', HEAD)]],
    ['someone else approved this commit', [review(1, 'example-maintainer', 'APPROVED', HEAD)]]
  ])('approves when %s', async (_name, reviews) => {
    const result = await approve(reviews)
    expect(result.status, result.stdout + result.stderr).toBe(0)
    expect(posts(result)).toEqual([APPROVAL])
  })

  it('dismisses the approval it just posted, and fails, when the head moved meanwhile', async () => {
    const result = await approve([], { head: NEWER })
    expect(result.status).not.toBe(0)
    expect(posts(result)).toEqual([APPROVAL])
    expect(dismissals(result)).toHaveLength(1)
    expect(dismissals(result)[0]).toContain(`api -X PUT repos/${REPO}/pulls/${PR}/reviews/4242/dismissals`)
    expect(dismissals(result)[0]).toContain('-f event=DISMISS')
    expect(result.stdout).toContain(`head moved to ${NEWER}`)
  })

  it('fails, posting nothing, when the head moved and the bot had already approved', async () => {
    const result = await approve([review(1, 'github-actions[bot]', 'APPROVED', HEAD)], { head: NEWER })
    expect(result.status).not.toBe(0)
    expect(posts(result)).toEqual([])
    expect(dismissals(result)).toEqual([])
  })

  it('fails when the approval it posted cannot be dismissed', async () => {
    const result = await approve([], { head: NEWER, dismissFails: true })
    expect(result.status).not.toBe(0)
  })

  it('fails when GitHub returns no id for the approval', async () => {
    const result = await approve([], { posted: {} })
    expect(result.status).not.toBe(0)
  })

  it('fails, approving nothing, when the reviews cannot be read', async () => {
    const result = await run(APPROVE, { routes: pull() })
    expect(result.status).not.toBe(0)
    expect(posts(result)).toEqual([])
  })
})

describe(ARM, () => {
  it('arms auto-merge only for the commit this run checked', async () => {
    const result = await run(ARM, { routes: pull({ labels: ['dependencies'] }) })
    expect(result.status, result.stdout + result.stderr).toBe(0)
    expect(result.outputs).toEqual({ held: 'false' })
    expect(result.merges).toEqual([{ auto: true, squash: true, disableAuto: false, matchHeadCommit: HEAD, url: PR_URL }])
    expect(result.armed).toBe(true)
  })

  it.each(['needs-human-approval', 'Needs-Human-Approval'])('does not arm when the label %s was added after the gate', async (label) => {
    const result = await run(ARM, { routes: pull({ labels: ['dependencies', label] }) })
    expect(result.status, result.stdout + result.stderr).toBe(0)
    expect(result.outputs).toEqual({ held: 'true' })
    expect(result.merges).toEqual([])
    expect(result.armed).toBe(false)
  })

  it('fails, arming nothing, when the labels cannot be read', async () => {
    const result = await run(ARM, { routes: {} })
    expect(result.status).not.toBe(0)
    expect(result.merges).toEqual([])
  })

  it('fails when GitHub refuses because the head moved', async () => {
    const result = await run(ARM, { routes: pull(), env: { FAKE_GH_MERGE_FAILS: '1' } })
    expect(result.status).not.toBe(0)
    expect(result.armed).toBe(false)
  })
})

describe.each([WITHDRAW_FIRST, WITHDRAW])('%s', (name) => {
  const disables = (result) => result.merges.filter((m) => m.disableAuto)

  it('disables an armed PR and checks that it took', async () => {
    const result = await run(name, { armed: true })
    expect(result.status, result.stdout + result.stderr).toBe(0)
    expect(disables(result)).toEqual([{ auto: false, squash: false, disableAuto: true, matchHeadCommit: '', url: PR_URL }])
    expect(result.calls.filter((c) => c.startsWith('pr view'))).toHaveLength(2)
    expect(result.armed).toBe(false)
  })

  it('does not call disable on a PR that is not armed', async () => {
    const result = await run(name, { armed: false })
    expect(result.status, result.stdout + result.stderr).toBe(0)
    expect(result.merges).toEqual([])
  })

  it('fails when the disable answers success but the PR is still armed', async () => {
    const result = await run(name, { armed: true, env: { FAKE_GH_DISABLE_IGNORED: '1' } })
    expect(result.status).not.toBe(0)
    expect(result.stdout).toContain('still enabled')
  })

  it('fails when the disable fails', async () => {
    const result = await run(name, { armed: true, env: { FAKE_GH_DISABLE_FAILS: '1' } })
    expect(result.status).not.toBe(0)
  })

  it('fails when the auto-merge state cannot be read', async () => {
    const result = await run(name, { armed: true, env: { FAKE_GH_VIEW_FAILS: '1' } })
    expect(result.status).not.toBe(0)
  })
})

describe(DISMISS, () => {
  const REVIEW_PAGES = { pages: [
    [
      review(11, 'github-actions[bot]', 'APPROVED', BASE),
      review(12, 'example-maintainer', 'APPROVED', HEAD),
      review(13, 'github-actions[bot]', 'COMMENTED', HEAD)
    ],
    [
      review(14, 'github-actions[bot]', 'DISMISSED', HEAD),
      review(15, 'github-actions[bot]', 'APPROVED', HEAD),
      review(16, 'dependabot[bot]', 'COMMENTED', HEAD)
    ]
  ] }
  const everyDismissal = Object.fromEntries([11, 12, 13, 14, 15, 16].map((id) => [dismissal(id), { body: {} }]))
  const dismissed = (result) => result.calls.filter((c) => c.includes('-X PUT')).map((c) => Number(c.match(/reviews\/(\d+)\/dismissals/)[1]))

  it("dismisses only the bot's own approvals, on every page", async () => {
    const result = await run(DISMISS, { routes: { [REVIEWS]: REVIEW_PAGES, ...everyDismissal } })
    expect(result.status, result.stdout + result.stderr).toBe(0)
    expect(dismissed(result)).toEqual([11, 15])
  })

  it('fails when a dismissal fails', async () => {
    const result = await run(DISMISS, { routes: { [REVIEWS]: REVIEW_PAGES, ...everyDismissal, [dismissal(11)]: { status: 422, body: { message: 'Validation Failed' } } } })
    expect(result.status).not.toBe(0)
  })

  it('fails when the reviews cannot be read', async () => {
    const result = await run(DISMISS, { routes: {} })
    expect(result.status).not.toBe(0)
  })
})

// A run for a new head, on a PR an earlier run armed for an older one.
describe('a new run on a PR an earlier run armed', () => {
  let state
  beforeAll(() => { state = freshState({ armed: true }) })
  afterAll(() => rmSync(state, { recursive: true, force: true }))

  it('withdraws the old arming first, and leaves it withdrawn when the PR is no longer eligible', async () => {
    const first = await run(WITHDRAW_FIRST, { state })
    expect(first.status, first.stdout + first.stderr).toBe(0)
    expect(first.armed).toBe(false)
    const decided = await gate({ state, patchOnly: 'false' })
    expect(decided.outputs).toEqual({ eligible: 'false' })
    const withdrawn = await run(WITHDRAW, { state })
    expect(withdrawn.status, withdrawn.stdout + withdrawn.stderr).toBe(0)
    expect(withdrawn.merges).toEqual([])
    expect(isArmed(state)).toBe(false)
  })

  it('arms again only for the new head when the PR is eligible', async () => {
    writeFileSync(path.join(state, 'armed'), 'true\n')
    writeFileSync(path.join(state, 'armed-head'), BASE)
    const first = await run(WITHDRAW_FIRST, { state })
    expect(first.armed).toBe(false)
    const decided = await gate({ state })
    expect(decided.outputs).toEqual({ eligible: 'true' })
    const approved = await run(APPROVE, { state, routes: { [REVIEWS]: { body: [] }, [`POST repos/${REPO}/pulls/${PR}/reviews`]: { body: { id: 5 } }, ...pull() } })
    expect(approved.status, approved.stdout + approved.stderr).toBe(0)
    const armed = await run(ARM, { state, routes: pull() })
    expect(armed.status, armed.stdout + armed.stderr).toBe(0)
    expect(isArmed(state)).toBe(true)
    expect(readFileSync(path.join(state, 'armed-head'), 'utf8')).toBe(HEAD)
  })
})

describe(RETRY, () => {
  it('says the commit was not armed, how to disarm by hand, and how to get a run that may act', async () => {
    const result = await run(RETRY)
    expect(result.status, result.stdout + result.stderr).toBe(0)
    expect(result.stdout.trim().split('\n')).toHaveLength(1)
    expect(result.stdout).toMatch(/^::error::This run failed, so the gate did not arm this commit\./)
    expect(result.stdout).toContain(`gh pr merge --disable-auto ${PR_URL}`)
    expect(result.stdout).toContain('Re-run is skipped by design')
    expect(result.stdout).toContain('"@dependabot rebase"')
    expect(result.stdout).toContain('"@dependabot recreate"')
    expect(result.stdout).not.toContain('left for a person')
  })
})
