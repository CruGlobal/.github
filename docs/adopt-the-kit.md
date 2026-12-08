# Adopt the guardrails kit in a day

The guardrails kit is this repo's pull request checks plus a set of repo files:
git hooks, CODEOWNERS, a branch ruleset, a PR template, CLAUDE.md, Claude Code
skills and an AI reviewer. Together they let safe changes merge on their own and
make risky ones wait for a person.

This page is for a team that wants the kit on its own repo. Plan on
one working day for a typical Node web app. A repo that moves money, or has no
stage environment, takes longer. See [When a day isn't enough](#when-a-day-isnt-enough).

> **Draft.** A kit update is planned. It will stop an implementer agent from
> changing test files and will tune the PR size limits. This page will change
> when that update ships.

## The idea

Every change is one of two kinds:

- **Two-way door.** Easy to undo. It merges on its own once the checks pass and
  the AI review approves. Nobody has to read the code.
- **One-way door.** Hard to undo: money, card or bank data, login, secrets, and
  the guardrail files themselves. A person from the owning team must approve it.

The kit makes that split real. Hooks catch problems on your laptop, CI checks
catch them on the PR, the AI review approves the safe PRs, CODEOWNERS holds back
the risky ones, and safety nets catch what still gets through.

## Before you start

You need all of these, or the day stalls:

- [ ] Admin on the repo, or a person with admin who can be around for an hour.
- [ ] A GitHub team that owns the repo, is **visible** (not secret) and has
      **write access** to the repo. CODEOWNERS ignores any other team without an
      error you'd notice, and then nobody has to approve the risky PRs.
- [ ] `lint-staged` set up in `package.json` to lint and format staged files.
- [ ] A lockfile in the repo (`package-lock.json`, `yarn.lock` or
      `pnpm-lock.yaml`) and a `.tool-versions` with the Node version.
- [ ] ESLint 9.24 or newer, if you want to baseline old lint errors. Older ESLint
      means an upgrade first, which can take most of a day on its own.
- [ ] `brew install gitleaks` (8.19 or newer) on every developer's machine.
- [ ] Claude Code, with the [agent-review](https://github.com/CruGlobal/agent-review)
      plugin installed.
- [ ] Know where the repo's branch protection lives. If it is managed in an
      infrastructure repo (Terraform or similar), make the changes in Step 4 there,
      or they get reverted on the next apply.

## The day at a glance

| When | Step | About |
| --- | --- | --- |
| Morning | 1. Audit | 30 min |
| Morning | 2. Hooks | 45 min |
| Morning | 3. CI checks | 1 hour |
| Midday | 4. Guardrails | 2 hours |
| Afternoon | 5. Safety nets | 1 to 2 hours |
| Afternoon | 6. Dry run | 1 hour |
| End of day | 7. Sign off | 15 min |

Open one PR per step. Small PRs are easier to review and easier to back out.

The day is the hands-on work. Merging can take longer, because the guardrail PRs
need a person to approve them. Line up a reviewer before you start.

## Step 1. Audit

1. Check the repo against the [sign-off list](#step-7-sign-off). Write down what's
   missing.
2. List your one-way-door paths. Keep the list **thin**: only code where a mistake
   moves money, touches card or bank data, breaks login, or leaks secrets. If
   every folder is on the list, nothing auto-merges and the kit buys you nothing.
3. Check that the people your error alerts go to still work on the app, and note
   any config files that exist but never run (an old lint config with no linter
   installed, say).
4. Add the guardrail files to the list. Every repo has these:

```
/.github/
/.husky/
/.claude/
**/CLAUDE.md
**/AGENTS.md
/.gitleaks*
/.semgrepignore
/eslint.config.*
**/.eslintrc*
/eslint-suppressions.json
/jest.config.*
/vitest.config.*
/.yarnrc.yml
/.yarn/releases/
```

The test config and the lint baseline are on the list because changing them is
an easy way to make a check pass without fixing anything.

Tests follow their folder. A test next to card code is a one-way door. Every
other test is a two-way door.

## Step 2. Hooks

The examples use Yarn. Swap in `npm run` or `pnpm` if that's what your repo uses.

1. `.husky/pre-commit`:

```bash
yarn lint-staged
yarn tsc --noEmit   # TypeScript repos only
```

2. `.husky/pre-push`. It runs the tests for the files you changed, scans only
   the commits you are pushing, and skips the scan with a warning if gitleaks
   isn't installed. The test line is for Jest, so use your runner's equivalent,
   and change `origin/main` if your default branch has another name:

```bash
yarn jest --silent --changedSince=origin/main --passWithNoTests

if command -v gitleaks >/dev/null 2>&1; then
  zero=0000000000000000000000000000000000000000
  while read -r local_ref local_sha remote_ref remote_sha; do
    [ "$local_sha" = "$zero" ] && continue
    if [ "$remote_sha" = "$zero" ]; then
      range="$local_sha --not --remotes"
    else
      range="$remote_sha..$local_sha"
    fi
    gitleaks git --no-banner --redact --log-opts="$range" . || exit 1
  done
else
  echo "gitleaks not installed, skipping secrets scan (brew install gitleaks)"
fi
```

3. Don't fix old lint errors today. Save them as a baseline:
   `npx eslint . --suppress-all`. New code still has to be clean, and a stale
   entry in the baseline fails lint, so the list can only shrink.
4. Expect gitleaks to find a few old "secrets" (test keys, sample tokens). Check
   each one, then add the false alarms to `.gitleaksignore`.
5. Keep pre-push fast and leave the full suite to CI. If one shared helper pulls
   in thousands of related tests, narrow it to the test file next to each changed
   file. If your tests call a live outside service, leave them out of pre-push
   altogether.
6. On Yarn 4, Husky's `prepare` script never runs. Install the hooks from
   `postinstall` instead, or nobody gets them.
7. Tell the team to run the install once after pulling, and to install gitleaks.

Hooks are easy to skip (`--no-verify`, edits made on github.com), so anything the
hooks check must also run in CI. That includes formatting.

**Done when** a commit and a push on a clean checkout run the hooks with no errors.

## Step 3. CI checks

Call the shared workflows from your repo. Pin them to `@v2`.

`.github/workflows/pr-checks.yml`:

```yaml
name: Pull request checks

on: pull_request

concurrency:
  group: pr-checks-${{ github.event.pull_request.number }}
  cancel-in-progress: true

permissions:
  contents: read

jobs:
  ci:
    uses: CruGlobal/.github/.github/workflows/node-ci.yml@v2
    with:
      workflow-ref: v2
      typecheck-script: typecheck   # your package.json script, or '' to skip
      # Optional: coverage on changed files, report-only until min-coverage is set.
      # coverage-command: npx jest --coverage --coverageReporters=json-summary

  security:
    uses: CruGlobal/.github/.github/workflows/node-security.yml@v2
```

`.github/workflows/pr-guard.yml`, in its own file so editing the PR description
re-runs only the guard:

```yaml
name: PR guard

on:
  pull_request:
    types: [opened, edited, synchronize, reopened, labeled, unlabeled]

concurrency:
  group: pr-guard-${{ github.event.pull_request.number }}
  cancel-in-progress: true

jobs:
  pr-guard:
    permissions:
      contents: read
      pull-requests: write
      issues: write
    uses: CruGlobal/.github/.github/workflows/pr-guard.yml@v2
    with:
      workflow-ref: v2
```

Every input is listed at the top of each workflow file.

Things to know:

- Keep the triggers open to every PR. A repo that limited them to PRs into
  `main` found that stacked PRs showed no checks until they were retargeted. A PR stacked on another branch shows
  no checks until you retarget it to `main`.
- The dependency audit fails on `high` by default, and it will likely block your
  first PR. Fix the findings, or ignore known ones in your package manager's
  config. Yarn 4 and pnpm can ignore a single finding. npm and Yarn 1 can't, so
  there you'd have to raise `audit-level` for now and file the cleanup. Don't leave a check
  red, people learn to ignore it.
- Start coverage as report-only. Set `min-coverage` once real PRs show what's
  reasonable.
- Once checks are required, older open PRs are blocked until they are pushed
  again or their checks re-run. Warn the people who own them first.
- Semgrep and gitleaks fail only on what the PR adds. Old findings don't block.
- Required check names must match exactly. Open a PR first, then copy the names
  from its checks list.

**Done when** a PR shows all the checks, and they pass.

## Step 4. Guardrails

Do these in order.

1. **CLAUDE.md.** Cover the stack and commands, the agent workflow, the
   one-way-door paths from Step 1, and a do-not-touch list (lockfiles, built
   output, the secrets-scan allowlist).
2. **Skills.** Add four skills under `.claude/skills/`: `spec` (turns a work item
   into a spec with acceptance criteria), `answer-key` (a separate agent writes
   tests from the spec without seeing the code), `implement` (makes the tests pass
   and never edits them) and `pr` (opens the PR from the template and turns on
   auto-merge for two-way doors). The kit doesn't ship these files yet. Until it
   does, write them from these descriptions or get a copy from a team that has
   adopted the kit, then fix the commands and paths for your repo.
3. **agent-review.** Run `/agent-review:init`. It proposes the review config and
   the approve workflow, and writes nothing until you say yes. Fill in
   `human_approval` in `.claude/review/config.yml` with your one-way-door paths, so
   the bot refuses to approve them.
4. **PR template.** `.github/PULL_REQUEST_TEMPLATE.md` with testing steps, the AI
   review findings you didn't fix and why, and these two lines. pr-guard fails
   unless each line has a full URL:

   ```markdown
   - Work item: https://...
   - Spec: https://...
   ```

   A spec that lives in the repo can be linked by its GitHub URL. If your team
   doesn't write specs, set `require-spec: false` on pr-guard.
5. **CODEOWNERS.** `.github/CODEOWNERS`, one line per one-way-door path, owned by
   your visible team with write access. Leave out a `*` line, so the rest of the repo doesn't need a
   person. pr-guard reads this file to set the `one-way-door` label.
6. **Ruleset.** Import a branch ruleset on your default branch (Settings, Rules, Rulesets,
   Import). Start from the example below and swap in your check names from Step 3.
7. **Auto-merge.** `gh api -X PATCH repos/<owner>/<repo> -F allow_auto_merge=true`
8. **Let the bot approve.** Settings, Actions, General: turn on "Allow GitHub
   Actions to create and approve pull requests". Without it the AI review can't
   approve anything. If it's greyed out, an org owner has to allow it first.

**Keep three lists the same.** The one-way-door paths live in three places:
CODEOWNERS, `human_approval` in the review config, and CLAUDE.md. If they drift,
a risky PR can merge on the bot's approval. Change all three in the same PR, and
say so at the top of CLAUDE.md.

Example ruleset:

```json
{
  "name": "default-branch",
  "target": "branch",
  "enforcement": "active",
  "conditions": { "ref_name": { "include": ["~DEFAULT_BRANCH"], "exclude": [] } },
  "bypass_actors": [
    { "actor_id": 5, "actor_type": "RepositoryRole", "bypass_mode": "pull_request" }
  ],
  "rules": [
    { "type": "deletion" },
    { "type": "non_fast_forward" },
    { "type": "required_linear_history" },
    {
      "type": "pull_request",
      "parameters": {
        "required_approving_review_count": 1,
        "dismiss_stale_reviews_on_push": false,
        "require_code_owner_review": true,
        "require_last_push_approval": false,
        "required_review_thread_resolution": false,
        "allowed_merge_methods": ["squash", "rebase"]
      }
    },
    {
      "type": "required_status_checks",
      "parameters": {
        "strict_required_status_checks_policy": false,
        "required_status_checks": [
          { "context": "ci / Lint, typecheck and test" },
          { "context": "security / Secrets scan" },
          { "context": "security / Dependency audit" },
          { "context": "security / Static security scan" },
          { "context": "pr-guard / PR guard" }
        ]
      }
    }
  ]
}
```

The bypass entry lets repo admins merge without the other rules, but only
through a PR. That includes skipping the code owner review, so drop it if you
don't want that.

If the repo still has classic branch protection, the classic rules still apply on
top of the ruleset. Leftovers there (old check names, a higher review count) can
quietly block auto-merge. Remove the classic rules once the ruleset is on.

The code owners may want a shorter one-way-door list than you proposed. Plan a
round of review with them.

**Done when** a two-way-door PR auto-merges on green and a one-way-door PR waits
for a person. The guardrail files are read from `main`, so you can only test this
after the Step 4 PR merges.

## Step 5. Safety nets

1. **Errors reach a named person.** Throw a test error on stage. In the browser
   console:

   ```js
   setTimeout(() => { throw new Error('Safety net test') })
   ```

   It should reach the owner within 5 minutes. A general "any error on stage"
   alert is usually too noisy to keep. An alert on that one test message works.
2. **Pick who turns errors into work.** The default: a developer looks through new
   errors and makes work items for the ones worth fixing. An agent that does it
   for you is possible, but turn it on only after the guardrails are in, and keep
   people picking for anything that moves money.
3. **Roll back once on stage.** Write the steps down, run them, and time it. Put
   the doc in the repo. Some deploy tools can only roll back prod, so on stage a
   rollback may be a revert PR and a fresh build. Use a throwaway change, then
   revert the revert so `main` ends where it started. Expect about 10 minutes
   each way.
4. **Smoke test.** Add a check that runs after each stage deploy and walks the
   main happy path.

Static sites (S3 and CloudFront) work on the shared deploy pipeline too, even
where an onboarding guide or tool doesn't list them yet.

## Step 6. Dry run

Take one real two-way-door work item all the way through. Nobody reads the code.

```
/spec <work item>
/answer-key <spec path>
/implement <spec path>
/pr
```

A separate agent writes the tests in `/answer-key`, and each test should be seen
to fail on broken code before `/implement` starts.

Then: `gh pr merge --auto --squash`, if your `/pr` skill doesn't turn on
auto-merge for two-way-door PRs itself. Check your copy of the skill.

Things that came up in dry runs:

- pr-guard counts the spec, plan and test files the workflow writes toward the
  size limit. Add their folders to `size-ignore`. Setting it replaces the default
  list, so keep the defaults too:

  ```yaml
  size-ignore: |
    package-lock.json
    yarn.lock
    pnpm-lock.yaml
    /dist/
    __snapshots__/
    /docs/specs/
  ```
- Every fix pushed after the AI review takes back the bot's approval. Run
  `/agent-review:re-review` and post it to get the approval back.
- A PR only links and closes its work item if the repo is connected to the same
  tracker project as the work item.

Write down what the kit missed. That list is the most useful thing you'll make
today.

## Step 7. Sign off

One real work item has gone from claim to merged `main` with nobody reading the
code, and:

- [ ] Branch rules: required checks, no direct push, auto-merge on, linear history
- [ ] Required checks: lint, typecheck, unit tests, secrets scan, dependency audit,
      static security scan, PR size check. The AI review counts through the
      required approval, since a review run on a laptop can't be a status check.
- [ ] One-way-door paths need a person. Everything else merges on the AI review and
      green checks.
- [ ] CODEOWNERS, `human_approval` and CLAUDE.md list the same one-way-door paths
- [ ] CLAUDE.md covers stack, commands, agent workflow and one-way-door paths
- [ ] Tests are written by a new agent, never the one that wrote the code
- [ ] Every PR links its work item and spec, and has a tier label
- [ ] Hooks run lint, format, typecheck and the secrets scan
- [ ] Errors reach a named person
- [ ] Rollback done once on stage, and a smoke test runs on stage
- [ ] Anything left over is filed as work items

## When a day isn't enough

- **Money code.** A site that takes payments needed people to approve its money
  code, property tests on the money math, and a plan to check its charges
  against the payment processor's daily report. Budget a few extra days.
- **A library with no deploy.** Step 5 doesn't fit as written. Errors show up in
  the apps that use it. Write down how to pull a bad release instead of a stage
  rollback, and let the apps' smoke tests cover it.
- **No stage environment.** You can't drill a rollback or run a stage smoke test
  until one exists. Setting one up is its own project.
- **Old tooling.** An ESLint or package manager upgrade can eat the whole day. Do
  it the day before.

## Gotchas

- A secret team, or a team without write access, in CODEOWNERS shows as "Unknown
  owner" and nobody is asked to review. Use a visible team with write access. `gh api repos/<owner>/<repo>/codeowners/errors`
  lists the problems.
- If you limit the PR checks to PRs into `main`, stacked PRs get no checks.
- If branch protection or repo settings live in an infrastructure repo, a setting
  changed by hand in GitHub (like auto-merge) gets reverted on the next apply. Put
  it in code.
- The approve workflow and CODEOWNERS are read from `main`. Nothing works until
  they merge.
- agent-review writes feedback logs under `.claude/review/learnings/feedback/`.
  Take just those out of the one-way-door list with an owner-less line at the end
  of CODEOWNERS, and leave the rest of `.claude/` (including the learned rules)
  protected:

  ```
  /.claude/review/learnings/feedback/*.jsonl
  ```
