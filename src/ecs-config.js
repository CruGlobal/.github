import {
  appInfoPipelineVersion,
  ecrGetImageDigest,
  ssmParameters
} from './aws'

const ACCOUNTS = {
  'cruds': '056154071827',
  'great-lakes': '149713003610',
  'snowplow': '699385956789',
  'oracle-dr': '831196674197',
  'r-and-d': '972493202329',
  'cru-prod': '151451362611',
  'user-bastion': '725722162525'
}
export const DEFAULT_ACCOUNT = 'cruds'

export const PARAM_TYPES = ['BUILD', 'RUNTIME', 'ALL']
export const BUILD_PARAM_TYPES = ['BUILD', 'ALL']
export const RUNTIME_PARAM_TYPES = ['RUNTIME', 'ALL']

export function environmentNickname (environment) {
  switch (environment) {
    case 'production':
      return 'prod'
    case 'staging':
      return 'stage'
    case 'development':
      return 'dev'
    case 'lab':
      return 'lab'
    default:
      return environment
  }
}

export function environmentFromBranch (branch) {
  switch (branch) {
    case 'main':
    case 'master':
    case 'production':
      return 'production'
    case branch.match(/^lab-.+/)?.input:
      return 'lab'
    case 'staging':
    default:
      return 'staging'
  }
}

export function ecsCluster (environment) {
  switch (environment) {
    case 'production':
    case 'prod':
      return 'prod'
    case 'development':
    case 'dev':
    case 'lab':
      return 'lab'
    default:
      return 'stage'
  }
}

// Pipeline v2 deploys only staging and production, and app info is keyed by
// their long names. Any other environment stays with v1, so it is not checked.
export function pipelineV2Environment (environment) {
  switch (environment) {
    case 'production':
    case 'prod':
      return 'production'
    case 'staging':
    case 'stage':
      return 'staging'
    default:
      return null
  }
}

// An app's v2 module writes PipelineVersion "2" on its app info row. A row
// without it, or no row at all, is an app v1 still deploys.
export async function assertNotPipelineV2 (projectName, environment) {
  const appInfoEnvironment = pipelineV2Environment(environment)
  if (!appInfoEnvironment) return

  let version
  try {
    version = await appInfoPipelineVersion(projectName, appInfoEnvironment)
  } catch (error) {
    throw new Error(`Could not read the CruApplicationInfo row for ${projectName} (${appInfoEnvironment}), so this deploy cannot tell whether pipeline v2 deploys the app: ${error.message}. Nothing was deployed. Re-run the job, and if it fails again, check that the deploy role can read that table.`, { cause: error })
  }
  if (version === '2') {
    throw new Error(`${projectName} deploys through pipeline v2 in ${appInfoEnvironment}, so the v1 deploy refuses it. Nothing was deployed. Deploy it through pipeline v2.`)
  }
}

export function awsAccountNumber (awsAccount = DEFAULT_ACCOUNT) {
  // If account is 12+ digits, return it
  if (/^\d{12,}$/.test(awsAccount))
    return awsAccount

  if (!Object.prototype.hasOwnProperty.call(ACCOUNTS, awsAccount))
    throw new TypeError(`Unknown AWS account alias: ${awsAccount}`)

  // Otherwise, lookup account number
  return ACCOUNTS[awsAccount]
}

export function taskRoleARN (projectName, environment, roleSuffix, awsAccount = DEFAULT_ACCOUNT) {
  const env = environmentNickname(environment)
  return `arn:aws:iam::${awsAccountNumber(awsAccount)}:role/${projectName}-${env}-${roleSuffix}`
}

export function ecrRegistry (account, region = 'us-east-1') {
  const accountNumber = awsAccountNumber(account)
  return `${accountNumber}.dkr.ecr.${region}.amazonaws.com`
}

export function ecrImageTag (projectName, environment, buildNumber) {
  return `${ecrRegistry(DEFAULT_ACCOUNT)}/${projectName}:${environment}-${buildNumber}`
}

export async function ecrImageDigest (projectName, environment, buildNumber) {
  const digest = await ecrGetImageDigest(projectName, environment, buildNumber)
  return `${ecrRegistry(DEFAULT_ACCOUNT)}/${projectName}@${digest}`
}

export async function secrets (projectName, environment, types = PARAM_TYPES) {
  const env = environmentNickname(environment)
  return (await ssmParameters(`/ecs/${projectName}/${env}/`))
    .filter(param => types.includes(param.tags['param_type']))
    .reduce((acc, key) => ({ ...acc, [key.name.split('/').pop()]: key.value }), {})
}

export async function runtimeSecrets (projectName, environment) {
  const env = environmentNickname(environment)
  return (await ssmParameters(`/ecs/${projectName}/${env}/`, false))
    .filter(param => RUNTIME_PARAM_TYPES.includes(param.tags['param_type']))
    .reduce((acc, key) => [...acc, { name: key.name.split('/').pop(), valueFrom: key.name }], [])
}
