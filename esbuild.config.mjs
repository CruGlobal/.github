import { rmSync } from 'node:fs'
import * as esbuild from 'esbuild'
import esbuildPluginLicense from 'esbuild-plugin-license'

const handlerMap = {
    './src/build-number.js': 'build-number',
    './src/deploy-ecs.js': 'deploy-ecs',
    './src/deploy-lambda.js': 'deploy-lambda',
    './src/docker-network.js': 'docker-network',
    './src/gcp-secrets.js': 'gcp-secrets',
    './src/secrets.js': 'secrets',
    './src/setup-env.js': 'setup-env',
    './src/trigger-deploy.js': 'trigger-deploy',
    // pipeline v2
    './src/resolve-image.js': 'resolve-image',
    './src/entry/deploy.js': 'deploy',
    './src/dispatch.js': 'dispatch',
    './src/entry/tag-image.js': 'tag-image',
    './src/entry/flightdeck-sourcemaps.js': 'flightdeck-sourcemaps',
    './src/classify-rollback-safety.js': 'classify-rollback-safety',
    './src/entry/flightdeck-release-event.js': 'flightdeck-release-event',
    './src/entry/authorize-actor.js': 'authorize-actor',
    './src/entry/verify-deploy-run.js': 'verify-deploy-run',
    './src/entry/hotfix.js': 'hotfix',
    './src/entry/select-commit.js': 'select-commit',
    // pull request checks
    './src/entry/pr-guard.js': 'pr-guard',
    './src/entry/changed-coverage.js': 'changed-coverage'
}

// esbuild only writes files, so without this the bundle of an action that was
// removed would stay in dist/ for good.
rmSync('dist', { recursive: true, force: true })

// Build each action as a separate bundle with flat output
for (const [input, output] of Object.entries(handlerMap)) {
    esbuild.build({
        entryPoints: [input],
        bundle: true,
        platform: 'node',
        target: 'node24',
        outfile: `dist/${output}.js`,
        sourcemap: true,
        plugins: [
            esbuildPluginLicense({
                thirdParty: {
                    output: {
                        file: `dist/${output}.licenses.txt`,
                    }
                }
            })
        ]
    })
}

console.log(`Built ${Object.keys(handlerMap).length} actions`)
