# Cru Actions and Workflows

This repository defines the [Workflow Templates](https://docs.github.com/en/actions/using-workflows/creating-starter-workflows-for-your-organization), [Reusable Workflows](https://docs.github.com/en/actions/using-workflows/reusing-workflows) and [Actions](https://docs.github.com/en/actions/creating-actions/about-custom-actions) used by other CruGlobal applications and repositories. 

## Workflow Templates
Workflows that repositories can use when creating a new workflow. These will appear in the list of available Workflows
when using the GitHub `New Workflow` (https://github.com/CruGlobal/{repo-name}/actions/new) button in a repo.
Repositories will only see Workflow Templates that match specific filePatterns of the template.

Example: `Build & Deploy ECS` [requires a file](https://github.com/CruGlobal/.github/blob/main/workflow-templates/build-deploy-ecs.properties.json#L5) named `build.sh` in the root of the project.

### Build and Deploy to ECS [link](https://github.com/CruGlobal/.github/blob/main/workflow-templates/build-deploy-ecs.yml)
Basic Build and Deploy of docker containers to ECS. This template requires an executable file named `build.sh` in the
root of the repo. This file is executed during the build process and is expected to run docker build and push. Any
`BUILD` type secrets are provided as environment variables. Applications Built and deployed to ECS must have an
implementation of `aws/ecs/app` module in [cru-terraform](https://github.com/CruGlobal/cru-terraform/tree/master/applications).

Example `build.sh` using `buildx` and `--build-arg` to pass environment variables to the builder.
```shell
#!/bin/bash
docker buildx build $DOCKER_ARGS \
  --build-arg DD_API_KEY=$DD_API_KEY \
  --build-arg SIDEKIQ_CREDS=$SIDEKIQ_CREDS \
  .
```
`$DOCKER_ARGS` includes builder name (`--builder`), cache arguments (`--cache-from`, `--cache-to`), tag (`--tag`) and push (`--push`) to automatically push the container to ECR.

## Reusable Workflows
Reusable workflows must be public and reside in the `.github/workflows` folder. Reusable workflows use the
[`workflow_call`]() event.  

### Build & Push to ECR [link](https://github.com/CruGlobal/.github/blob/main/.github/workflows/build-ecs.yml)
This reusable actions performs the bulk of building a docker container using the `build.sh` file. This workflow is
primarily used by Workflow Templates. This workflow requires that GitHub has access to assume the application TaskRole.
These permissions are usually provided by terraform.

#### Inputs
| Name         | Required | Description                                            |
|--------------|----------|--------------------------------------------------------|
| workflow-ref | [ ]      | Branch, tag or commit used when calling the workflow. Required if calling the workflow from non default 'v1' tag. |
| cache-mode   | [ ]      | BuildKit layer cache mode, `min` (default) or `max`. `max` also caches the earlier stages of a multi-stage Dockerfile, so their dependency install doesn't run on every build. Those layers are saved in the repository's Actions cache, which any workflow run in the repository can restore, including a pull request from a fork of a public repository. Only use `max` when no build stage writes a credential into its layers. Passing `SIDEKIQ_CREDS` with `--build-arg` and saving it with `bundle config`, as in the example above, does; instead pass it with `--secret id=sidekiq_creds,env=SIDEKIQ_CREDS` in `build.sh` and read it in the one `RUN` that needs it: `RUN --mount=type=secret,id=sidekiq_creds,env=BUNDLE_GEMS__CONTRIBSYS__COM bundle install`. The same input exists on the Cloud Run and Lambda build workflows. |

#### Outputs
| Name          | Description                                  |
|---------------|----------------------------------------------|
| project-name  | Project Name, defaults to GitHub repo name.  |
| environment   | Environment (staging/production)             |
| build-number  | Build Number/Tag                             |

### Deploy to ECS [link](https://github.com/CruGlobal/.github/blob/main/.github/workflows/deploy-ecs.yml) 
This workflow updates an ECS Service with the latest SSM Parameter Store secrets and ECR container image. This workflow
should only be run in the [cru-deploy](https://github.com/CruGlobal/cru-deploy) repo which has the necessary IAM permissions to deploy/update ECS services.

#### Inputs
| Name         | Required | Description                                                                                                       |
|--------------|----------|-------------------------------------------------------------------------------------------------------------------|
| workflow-ref | [ ]      | Branch, tag or commit used when calling the workflow. Required if calling the workflow from non default 'v1' tag. |
| project-name | [x]      | Project Name, defaults to GitHub repo name.                                                                       |
| environment  | [x]      | Environment (staging/production)                                                                                  |
| build-number | [x]      | Build Number/Tag                                                                                                  |

### Pull request checks
Three reusable workflows that check a pull request before it merges. Each job shows as its own check, so a repo can
make any of them a required status check. Every input is listed at the top of each workflow file. Workflows named
`node-*` are for Node apps; the others work for any language.

| Workflow | Checks |
|----------|--------|
| [node-ci.yml](.github/workflows/node-ci.yml) | Lint, typecheck and unit tests for a Node app (npm, yarn or pnpm). With `coverage-command`, line coverage for the changed files only, report-only unless `min-coverage` is set. |
| [node-security.yml](.github/workflows/node-security.yml) | gitleaks on the new commits, a dependency audit that fails at `audit-level` (default `high`), and Semgrep (default `p/owasp-top-ten`, less the rules in `semgrep-exclude-rules`, by default the one that wants every action pinned to a commit SHA) that fails only on findings the pull request adds. |
| [pr-guard.yml](.github/workflows/pr-guard.yml) | The description links a work item and a spec. A warning over 300 changed lines, a failure over 800 unless the `size-override` label is set. A `one-way-door` or `two-way-door` label from CODEOWNERS on the base branch. |

A pull request that touches a file CODEOWNERS gives an owner is one-way-door. As in GitHub, the last matching line
decides, and a line with no owner takes a path back out. Catch-all default-owner lines (`*`, `**`, `/**`) are skipped,
so a file only they cover is two-way-door even though it still needs its owner's review. pr-guard reads `.github/CODEOWNERS`, then `CODEOWNERS`, then
`docs/CODEOWNERS`, or the file set in `tier-paths-file`. Without one, it sets no tier label.

pr-guard goes in its own file, so editing the description or a label re-runs only the guard. `concurrency` cancels a
run when a newer push comes in. The tier is also a `tier` output of pr-guard.yml, for a later job to read.

```yaml
# .github/workflows/pr-checks.yml
name: Pull request checks
on: pull_request
concurrency:
  group: pr-checks-${{ github.event.pull_request.number }}
  cancel-in-progress: true

jobs:
  ci:
    uses: CruGlobal/.github/.github/workflows/node-ci.yml@v2
    with:
      workflow-ref: v2
      typecheck-script: typecheck
      coverage-command: npx jest --coverage --coverageReporters=json-summary

  security:
    uses: CruGlobal/.github/.github/workflows/node-security.yml@v2
```

```yaml
# .github/workflows/pr-guard.yml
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

To set up these checks along with hooks, CODEOWNERS, branch rules and AI review in one day, follow
[Adopt the guardrails kit in a day](docs/adopt-the-kit.md).

## Actions
The following actions are primarily used to build and deploy CruGlobal apps, but may be beneficial elsewhere.
Actions must be public to be called from other repo workflows.

### build-number [link](https://github.com/CruGlobal/.github/tree/main/actions/build-number)
Increments a build-number per project name key. If project name does not have an build-number number, `10000` is
returned instead. This action is atomic, meaning multiple calls will all result sequentially incrementing new
build-numbers.

#### Inputs
| Name         | Required | Description                                                        |
|--------------|----------|--------------------------------------------------------------------|
| project-name | [ ]      | Project name. Defaults to PROJECT_NAME from environment variable.  |

#### Outputs
| Name         | Description                                                       |
|--------------|-------------------------------------------------------------------|
| build-number | Build number. Also exported to BUILD_NUMBER environment variable. |

#### Example
```yaml
...
  steps:
    - name: Increment Build Number
      uses: CruGlobal/.github/actions/build-number@v1
      with:
        project-name: Name
```


### secrets [link](https://github.com/CruGlobal/.github/tree/main/actions/secrets)
Exports application AWS SSM Parameter Store secrets to GitHub Actions environment variables. This requires
that the job is already configured for AWS access and that the IAM Role allows access to SSM Parameter Store.

#### Inputs
| Name         | Required | Description                                                                     |
|--------------|----------|---------------------------------------------------------------------------------|
| project-name | [ ]      | Project name. Defaults to PROJECT_NAME from environment variable.               |
| environment  | [ ]      | Environment (staging/production). Defaults to ENVIRONMENT environment variable. |
| type         | [ ]      | Parameter Type (BUILD, RUNTIME, ALL)                                            |

#### Outputs
Secrets are exported to the environment.

#### Example
```yaml
...
  steps:
    - name: Configure AWS credentials
      uses: aws-actions/configure-aws-credentials@v2
      with:
        aws-region: us-east-1
        role-to-assume: role_arn
    - name: Build Secrets
      uses: CruGlobal/.github/actions/secrets@v1
      with:
        project-name: Name
        environment: staging
        type: BUILD
```


### dispatch [link](https://github.com/CruGlobal/.github/tree/main/actions/dispatch)
Starts a workflow in another repo with a `workflow_dispatch` event (pipeline v2). An app's pipeline uses it to start
the deploy repo's `deploy-candidate.yml`, and `build-candidate.yml` uses it to announce a failed build.

With `gate-url` set, `deploy-candidate.yml` and `notify-build-failure.yml` go through the deploy gate instead: the
action posts to `<gate-url>/pipeline` with the job's GitHub OIDC token, made for the audience `<gate-url>/pipeline`,
so the app repo doesn't need a token that can dispatch in the deploy repo. The job needs `permissions: id-token: write`.

The gate starts only `deploy-candidate.yml` and `notify-build-failure.yml` on the default `repo` and `ref`, so only
those go to it; other workflows, repos and refs still use `github-token`. For those two, the gate accepts:
- Exactly these inputs, each a string: `project-name` and `tag` for `deploy-candidate.yml`, and `project-name` and
  `run-url` (the calling run's own page) for `notify-build-failure.yml`. No other key, so no `force`.
- `deploy-candidate.yml` only from a job written in the app's own `.github/workflows/pipeline-v2.yml` (not in a
  reusable workflow it calls), running on the app's default branch or a `hotfix/release-…` branch.
- `notify-build-failure.yml` only from a job of this repo's `build-candidate.yml`.

The gate refuses anything else, and a refusal never falls back to `github-token`.

When `gate-url` is set:
- The job has no OIDC token (no `id-token: write`): a warning, then `github-token`. Without one, the step fails.
- The gate starts the workflow: it answers HTTP 202 with JSON naming the workflow, and the step prints the run link.
- The gate refuses (a 3xx, or a 4xx other than 408 and 429, whatever its code): the step fails with the gate's code
  and message. It never falls back, because a refusal means the request isn't allowed.
- The gate can't be reached, doesn't answer in time, or answers 5xx (`not_configured` comes as a 503), 408 or 429:
  three tries in all, each with a fresh token (the gate takes each token once), waiting as long as a `Retry-After`
  asks when that fits in the 7 seconds the tries wait in all, then a warning and `github-token`. Without one, the
  step fails. A try that got no answer may still have started the workflow, so a fallback can start it twice.
- Any other 2xx, a 202 that doesn't name the workflow, or a 2xx whose body doesn't arrive: the step fails, and it
  never tries again or falls back, because something answered yes and the workflow may have started. A `gate-url`
  that points at another site can do this. Check the deploy repo's runs before starting the workflow again.

`build-candidate.yml` takes the gate's base URL as `deploy-gate-url` and passes it on for its failure notice. That
input needs a `workflow-ref` at or after the release that added it, like `v2`.

#### Inputs
| Name         | Required | Description                                                                                                       |
|--------------|----------|-------------------------------------------------------------------------------------------------------------------|
| github-token | [ ]      | Token that can dispatch workflows on `repo`. Required without `gate-url`; with it, only for other workflows and as the fallback. |
| repo         | [ ]      | Target repo, `owner/name`. Defaults to `CruGlobal/cru-deploy`.                                                    |
| workflow     | [x]      | Workflow file name, e.g. `deploy-candidate.yml`.                                                                  |
| ref          | [ ]      | Branch, tag or commit of `repo` to run the workflow on. Defaults to `main`.                                      |
| inputs-json  | [ ]      | JSON object of the workflow's inputs. Through the gate, every value must be a string.                            |
| gate-url     | [ ]      | The deploy gate's base URL, e.g. `https://gate.example.com/gate`. Empty dispatches with `github-token`, as before. |

#### Example
```yaml
# .github/workflows/pipeline-v2.yml
...
  build:
    uses: CruGlobal/.github/.github/workflows/build-candidate.yml@v2
    permissions:
      id-token: write
      contents: read
    with:
      workflow-ref: v2
      type: ecs
      deploy-gate-url: https://gate.example.com/gate # a failed build is announced through the gate
    secrets: inherit

  deploy-release-candidate:
    runs-on: ubuntu-latest
    needs: build
    permissions:
      id-token: write
    steps:
      - uses: CruGlobal/.github/actions/dispatch@v2
        with:
          gate-url: https://gate.example.com/gate
          workflow: deploy-candidate.yml
          inputs-json: >-
            {"project-name": "${{ needs.build.outputs.project-name }}",
             "tag": "${{ needs.build.outputs.candidate }}"}
```


### select-commit [link](https://github.com/CruGlobal/.github/tree/main/actions/select-commit)
Picks the commit a pipeline v2 run builds, so a build never starts on a commit whose CI is still running. It walks
back from the commit the run started on, along the default branch's first-parent history, and judges each commit by
its own push run of the CI workflow:

- **Passed** (every required check passed): this is the commit to build. `ready` is `true` and `sha` names it.
- **Failed** (a required check ran and did not pass, or the run finished without it, or the run was cancelled after
  a job started): the step fails. It never steps back past a failed commit to an older one that passed.
- **Still running**: walked past.
- **No result of its own** (its CI run was cancelled before any job reached a runner, which is what GitHub leaves
  when a newer commit replaces a run that was waiting its turn, or it never had a run): walked past. Its code is
  tested as part of a newer commit.

So the answer is the newest commit whose CI has finished. If nothing it reaches has finished and CI is still running,
the step passes with `ready` `false` and nothing should be built. If nothing it reaches has a CI run at all, the step
fails, because that means CI isn't running on the branch under the `workflow` name.

Commits that land after the run started aren't looked at. Pass `sha` to `build-candidate.yml`'s `sha` input and the
whole run builds that one commit. A commit that was already built is reused, so a run with no newer passing commit
changes nothing.

A commit GitHub auto-merge pushed as `github-actions[bot]` has no push run, because a push made with the built-in
token starts no workflow. It is judged by the pull request's own CI run instead: the one merged pull request whose
merge made that commit. `fallback-must-run` names checks that must have really run there, not been skipped.

Only jobs with `runs-on` count as checks, matched by exact name:
- A required check that calls a reusable workflow is never found and fails the build.
- A matrix leg is named `job (value)`, so the job's bare name is never found either. Point `required-checks` at a
  plain job that `needs` the matrix and fails when a leg did (`if: always()` plus a check of `needs.*.result`).
- When several jobs share a name, every one of them has to pass.
- A skipped job passes, as it does for a branch ruleset, but only in a run where no job failed or was cancelled.
  GitHub also skips a job when one it `needs` failed, and that skip must not pass.

Hotfix branches: the action judges the default branch only, and fails on any other ref. An app whose pipeline also
runs on `hotfix/release-…` branches has to leave this step out there and decide for itself what such a build needs.
`build-candidate.yml` still makes its own check of a hotfix branch.

The job needs `permissions: contents: read, actions: read, pull-requests: read`. It needs no checkout and no cloud
credentials.

One push run at a time: to stop paying for a full CI run on every commit of a busy branch, an app can put its push
runs in one concurrency group with `cancel-in-progress: false`. A run that started always finishes, one more waits,
and a newer commit replaces the waiting one. Change the app's pipeline to this action first: a check that reads only
the newest commit would fail on a replaced run.

#### Inputs
| Name              | Required | Description                                                                                              |
|-------------------|----------|----------------------------------------------------------------------------------------------------------|
| required-checks   | [x]      | The CI jobs that must pass, by name, one per line or separated by commas.                                 |
| workflow          | [ ]      | File name of the workflow that runs CI on a push to the branch. Defaults to `ci.yml`.                     |
| sha               | [ ]      | Build exactly this commit instead. It must be on the branch's history and have passed, or the step fails. |
| fallback-must-run | [ ]      | Required checks that must have really run when a commit is judged by its pull request's CI run.           |
| max-commits       | [ ]      | How many commits to walk back at most, 1 to 100. Defaults to `20`.                                        |
| branch            | [ ]      | The branch the pipeline builds from. Defaults to the repository's default branch.                         |
| head-sha          | [ ]      | The commit to start from. Defaults to the commit the run started on.                                      |
| repository        | [ ]      | The app repo, `owner/name`. Defaults to the repo the workflow runs in.                                    |
| github-token      | [ ]      | Token that can read the repo's commits, workflow runs and pull requests. Defaults to the job's token.     |

#### Outputs
| Name  | Description                                                                                     |
|-------|-------------------------------------------------------------------------------------------------|
| ready | `true` when a commit was picked, `false` when CI hasn't finished anywhere yet. Unset on failure. |
| sha   | The commit to build. Empty unless `ready` is `true`.                                            |

#### Example
```yaml
# .github/workflows/pipeline-v2.yml
on:
  schedule:
    - cron: '0 5 * * *'
  workflow_dispatch:
    inputs:
      sha:
        description: Build this commit instead of the newest one that passed CI.
        required: false
...
  select:
    runs-on: ubuntu-latest
    timeout-minutes: 10
    permissions:
      contents: read
      actions: read
      pull-requests: read
    outputs:
      ready: ${{ steps.select.outputs.ready }}
      sha: ${{ steps.select.outputs.sha }}
    steps:
      - uses: CruGlobal/.github/actions/select-commit@v2
        id: select
        with:
          sha: ${{ inputs.sha }}
          required-checks: |
            lint
            test

  build:
    needs: select
    if: needs.select.outputs.ready == 'true'
    uses: CruGlobal/.github/.github/workflows/build-candidate.yml@v2
    permissions:
      id-token: write
      contents: read
    with:
      workflow-ref: v2
      type: ecs
      sha: ${{ needs.select.outputs.sha }}
    secrets: inherit
```


### flightdeck-sourcemaps [link](https://github.com/CruGlobal/.github/tree/main/actions/flightdeck-sourcemaps)
Uploads the browser source maps in a directory of built files to Flightdeck, so a minified stack frame from the
browser shows the original source. It is for apps that build and deploy in their own workflow, for example a build
that is synced to an S3 bucket. Pipeline v2 apps don't need it: their deploy already uploads the maps their image
carries.

How it works:
- Each `.js` and `.mjs` file is paired with its map through the `//# sourceMappingURL=` comment at the end of
  the file, read relative to that file. The map's file name is never used to guess the pair, because some bundlers
  (Turbopack, for one) hash a file and its map separately, and a map uploaded under the wrong URL fails silently.
- Each map is uploaded under its `.js` file's public URL: `base-url` plus the file's path in `directory`.
- `sourcesContent` is removed before upload, the same way every time, so a re-run sends the same bytes and
  Flightdeck counts the map as `unchanged`.
- A file with an inline `data:` map, or with no comment at all, is skipped and logged.
- When it is done, every map in `directory` is deleted, whether the upload worked or not. That is every file
  ending in `.map` (in any case) or in `.map.gz`, `.map.br` or `.map.zst`, and any other file a `.js` file names
  that reads as a source map.

**Keep maps off the public site.** Run this action after the build and before the step that publishes the
directory. A build that writes source maps, followed by `aws s3 sync dist s3://<bucket>`, publishes every `.map`
file, and the source code inside it, to anyone who asks. This action deletes them first unless `delete-maps` is
`false`. Maps that an earlier deploy already published stay in the bucket unless the sync runs with `--delete`.
The `.js` files keep their `sourceMappingURL` comment, which then points at a missing file; that is harmless.

The action never reaches outside `directory`. A folder inside it that is a symbolic link is not followed, but
`aws s3 sync` follows links by default, so the action warns that any map under such a folder will be published.
It also warns when a folder cannot be read, when any map is left behind, and when `directory` holds
`node_modules` or `.git`, which means it is probably set too high.

**Have the bundler write separate `.map` files and keep the comment.** A "hidden" source map setting leaves the
comment out, and then nothing can be paired or uploaded. An inline map is not uploaded, and it publishes the source
with the `.js` file.

**A clean upload is not proof the maps work.** Flightdeck accepts a well-formed map under any URL and version. Once
errors arrive, check each map's `applied_count` in the Flightdeck project's source map settings. If it stays at 0,
the map matched nothing, which means `base-url` or `version` does not match what the browser reports.

Telemetry never blocks a deploy, so this action never fails the job. A missing token or directory is a warning and
no upload, and every other problem is a warning too. The outputs count what happened.

#### Inputs
| Name        | Required | Description                                                                                                                      |
|-------------|----------|----------------------------------------------------------------------------------------------------------------------------------|
| directory   | [x]      | Directory of built files, laid out the way they are served.                                                                      |
| base-url    | [x]      | Public URL the directory is served from, e.g. `https://example-app.example.org/`.                                                |
| version     | [x]      | Code version the app's browser SDK reports (`code_version`), exactly.                                                            |
| token       | [ ]      | The app's server-scope Flightdeck ingestion token, not the client token in the browser bundle. Unset skips the upload.          |
| endpoint    | [ ]      | Flightdeck base URL, or any https URL on it. Only its origin is kept, and maps go to `/api/1/sourcemap` there.                   |
| delete-maps | [ ]      | Delete every map in the directory after the upload, as described above. Defaults to `true`.                                     |

#### Outputs
| Name      | Description                                                                                                          |
|-----------|----------------------------------------------------------------------------------------------------------------------|
| uploaded  | Maps Flightdeck stored, new or replacing different bytes.                                                            |
| unchanged | Maps Flightdeck already had byte for byte, as on a re-run of the same build.                                        |
| failed    | Maps a `.js` file names that did not land: the upload failed or was stopped, or the map is missing or unusable.     |

#### Example
```yaml
...
  steps:
    - name: Build
      run: npm run build # writes dist/, with source maps
    - name: Upload source maps
      uses: CruGlobal/.github/actions/flightdeck-sourcemaps@v2
      with:
        directory: dist
        base-url: https://example-app.example.org/
        version: ${{ github.sha }} # the same value the build gives the browser SDK
        token: ${{ secrets.ROLLBAR_ACCESS_TOKEN }}
    - name: Publish
      run: aws s3 sync dist s3://example-app-bucket --delete
```
