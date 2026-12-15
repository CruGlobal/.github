import { describe, it, expect, beforeEach, vi } from 'vitest'

const { dynamoState } = vi.hoisted(() => ({
  dynamoState: { response: {}, error: null, inputs: [] }
}))
vi.mock('@aws-sdk/client-dynamodb', () => ({
  DynamoDBClient: class {
    async send (command) {
      dynamoState.inputs.push(command.input)
      if (dynamoState.error) throw dynamoState.error
      return dynamoState.response
    }
  },
  GetItemCommand: class { constructor (input) { this.input = input } },
  UpdateItemCommand: class { constructor (input) { this.input = input } }
}))

import { appInfoPipelineVersion } from '../src/aws.js'

beforeEach(() => {
  dynamoState.response = {}
  dynamoState.error = null
  dynamoState.inputs = []
})

describe('appInfoPipelineVersion', () => {
  it('reads only PipelineVersion from the app info row for the project and environment', async () => {
    await appInfoPipelineVersion('example-app', 'production')
    expect(dynamoState.inputs).toEqual([{
      TableName: 'CruApplicationInfo',
      Key: { Project: { S: 'example-app' }, Environment: { S: 'production' } },
      ProjectionExpression: 'PipelineVersion'
    }])
  })

  it('returns the string PipelineVersion', async () => {
    dynamoState.response = { Item: { PipelineVersion: { S: '2' } } }
    expect(await appInfoPipelineVersion('example-app', 'production')).toBe('2')
  })

  it.each([
    ['no row', {}],
    ['a row without PipelineVersion', { Item: {} }],
    ['a PipelineVersion that is not a string', { Item: { PipelineVersion: { N: '2' } } }]
  ])('returns undefined for %s', async (_, response) => {
    dynamoState.response = response
    expect(await appInfoPipelineVersion('example-app', 'production')).toBeUndefined()
  })

  it('lets a failed read throw', async () => {
    dynamoState.error = new Error('AccessDeniedException')
    await expect(appInfoPipelineVersion('example-app', 'production')).rejects.toThrow('AccessDeniedException')
  })
})
