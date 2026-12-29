import * as core from '@actions/core'
import { getOctokit } from '@actions/github'

export async function run () {
  try {
    const projectName = core.getInput('project-name', { required: true })
    const environment = core.getInput('environment', { required: true })
    const buildNumber = core.getInput('build-number', { required: true })
    const githubToken = core.getInput('github-token', { required: true })
    const deployType = core.getInput('deploy-type', { required: false }) || 'ecs'
    const workflowRef = core.getInput('workflow-ref', { required: false }) || 'main'

    const octokit = getOctokit(githubToken)

    let workflowId
    switch (deployType) {
      case 'ecs':
        workflowId = 'promote-ecs.yml'
        break
      case 'lambda':
        workflowId = 'deploy-lambda.yml'
        break
      case 'cloudrun':
        // A workflow with its own build job, or a re-run of an old deploy job,
        // can still ask for this, so say what replaced it.
        throw new Error('The v1 Cloud Run deploy has been removed. Cloud Run apps build and deploy with pipeline v2 (.github/workflows/pipeline-v2.yml in the app repo). Delete the old workflow file from this branch.')
      default:
          throw new Error(`Unknown deploy type: ${deployType}. Supported types are: ecs, lambda.`)
    }

    await octokit.rest.actions.createWorkflowDispatch({
        owner: 'CruGlobal',
        repo: 'cru-deploy',
        ref: workflowRef,
        workflow_id: workflowId,
        inputs: {
          'project-name': projectName,
          'environment': environment,
          'build-number': buildNumber,
        }
    })
    core.notice(`Successfully triggered a deployment at https://github.com/CruGlobal/cru-deploy/actions/workflows/${workflowId}.`)
  } catch (error) {
    core.setFailed(error.message)
  }
}

run()
