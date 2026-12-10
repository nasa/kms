#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib'

import { CmrEventProcessingStack } from '../app/lib/CmrEventProcessingStack'
import { KmsStack, KmsStackProps } from '../app/lib/KmsStack'
import { MetadataCorrectionAuditStack } from '../app/lib/MetadataCorrectionAuditStack'
import { RedisStack } from '../app/lib/RedisStack'
import { EbsStack } from '../rdfdb/lib/EbsStack'
import { EcsStack } from '../rdfdb/lib/EcsStack'
import { IamStack } from '../rdfdb/lib/IamStack'
import { LoadBalancerStack } from '../rdfdb/lib/LoadBalancerStack'
import { SnapshotStack } from '../rdfdb/lib/SnapshotStack'

/**
 * This script sets up and deploys multiple AWS CDK stacks for a cloud infrastructure.
 * It includes stacks for IAM, Load Balancer, EBS, ECS, Snapshot, and KMS.
 *
 * @requires aws-cdk-lib
 * @requires ../app/lib/KmsStack
 * @requires ../rdbdb/lib/EbsStack
 * @requires ../rdbdb/lib/EcsStack
 * @requires ../rdbdb/lib/IamStack
 * @requires ../rdbdb/lib/LoadBalancerStack
 * @requires ../rdbdb/lib/SnapshotStack
 *
 * @description
 * The main function performs the following tasks:
 * 1. Sets up environment variables and CDK app context
 * 2. Creates IAM, Load Balancer, EBS, ECS, and Snapshot stacks
 * 3. Establishes dependencies between stacks
 * 4. Creates and configures a KMS stack
 * 5. Synthesizes the CDK app
 *
 * @throws {Error} If required environment variables are not set
 *
 * @example
 * To run the script:
 * ```
 * ./main.ts
 * ```
 */
async function main() {
  /**
   * Reads a required environment variable and throws when it is absent.
   *
   * @param {string} name - Environment variable name.
   * @returns {string} Environment variable value.
   * @throws {Error} If the variable is not set.
   */
  const requireEnv = (name: string) => {
    const value = process.env[name]

    if (!value) {
      throw new Error(`${name} environment variable is not set`)
    }

    return value
  }

  const prefix = process.env.STACK_PREFIX || 'kms'
  const stage = process.env.STAGE_NAME || 'dev'
  const existingApiId = process.env.EXISTING_API_ID
  const rootResourceId = process.env.ROOT_RESOURCE_ID
  let logDestinationArn = process.env.LOG_DESTINATION_ARN
  const keywordSyncAlarmEmails = (process.env.KEYWORD_SYNC_ALARM_EMAILS || '')
    .split(',')
    .map((email) => email.trim())
    .filter(Boolean)

  const app = new cdk.App({
    context: {
      '@aws-cdk/aws-ecs:enableImdsBlockingDeprecatedFeature': true
    }
  })

  const useLocalstack = app.node.tryGetContext('useLocalstack') === 'true'

  const env: cdk.Environment = useLocalstack
    ? {
      account: '000000000000',
      region: 'us-east-1'
    }
    : {
      account: process.env.CDK_DEFAULT_ACCOUNT,
      region: process.env.CDK_DEFAULT_REGION
    }

  const vpcId = useLocalstack ? 'dummy-vpc-id' : process.env.VPC_ID
  const cmrBaseUrl = useLocalstack
    ? process.env.CMR_BASE_URL || ''
    : requireEnv('CMR_BASE_URL')

  if (!vpcId) {
    throw new Error('VPC_ID environment variable is not set')
  }

  // Validate required logging parameters for non-localstack deployments
  if (!useLocalstack && !logDestinationArn) {
    throw new Error(
      'LOG_DESTINATION_ARN environment variable is required for log forwarding. '
      + 'Please set bamboo_LOG_DESTINATION_ARN in your Bamboo deployment configuration.'
    )
  }

  // Set dummy ARN for localstack since log forwarding is skipped
  if (useLocalstack && !logDestinationArn) {
    logDestinationArn = 'arn:aws:logs:us-east-1:000000000000:destination:localstack-dummy'
  }

  let iamStack: IamStack | undefined
  let lbStack: LoadBalancerStack | undefined
  let ebsStack: EbsStack | undefined
  let ecsStack: EcsStack | undefined
  let snapshotStack: SnapshotStack | undefined
  let redisStack: RedisStack | undefined
  const redisEnabled = !useLocalstack && process.env.KMS_REDIS_ENABLED !== 'false'
  if (!useLocalstack) {
    // Create IAM Stack
    iamStack = new IamStack(app, 'rdf4jIamStack', {
      env,
      vpcId,
      stackName: 'rdf4jIamStack'
    })

    // Create Load Balancer Stack
    lbStack = new LoadBalancerStack(app, 'rdf4jLoadBalancerStack', {
      env,
      vpcId,
      stackName: 'rdf4jLoadBalancerStack'
    })

    // Create EBS Stack
    ebsStack = new EbsStack(app, 'rdf4jEbsStack', {
      env,
      vpcId,
      stackName: 'rdf4jEbsStack'
    })

    // Create ECS Stack
    ecsStack = new EcsStack(app, 'rdf4jEcsStack', {
      env,
      vpcId,
      roleArn: iamStack.role.roleArn,
      lbStack,
      ebsStack,
      stackName: 'rdf4jEcsStack'
    })

    // Create Snapshot Stack
    snapshotStack = new SnapshotStack(app, 'rdf4jSnapshotStack', {
      env,
      ebsVolumeId: ebsStack.volume.volumeId,
      stackName: 'rdf4jSnapshotStack'
    })

    if (redisEnabled) {
      redisStack = new RedisStack(app, `${prefix}-RedisStack`, {
        env,
        vpcId,
        prefix,
        stage,
        stackName: `${prefix}-RedisStack`,
        nodeType: process.env.KMS_REDIS_NODE_TYPE || 'cache.t3.micro'
      })
    }

    // Add dependencies
    ebsStack.addDependency(iamStack)
    lbStack.addDependency(iamStack)
    ecsStack.addDependency(iamStack)
    ecsStack.addDependency(ebsStack)
    ecsStack.addDependency(lbStack)
    snapshotStack.addDependency(ebsStack)
  }

  const redisConfigured = redisEnabled && Boolean(redisStack)
  const localRedisEnabled = process.env.REDIS_ENABLED === 'true'
  const localRedisHost = process.env.REDIS_HOST
  const localRedisPort = process.env.REDIS_PORT
  const redisEnabledValue = useLocalstack
    ? String(localRedisEnabled)
    : String(redisConfigured)

  const metadataCorrectionAuditStack = new MetadataCorrectionAuditStack(
    app, // CDK application scope
    'MetadataCorrectionAuditStack', // Construct ID
    {
      env, // Target AWS account and region
      localUri: useLocalstack
        ? process.env.DOCUMENTDB_URI
          || 'mongodb://kms-documentdb-local:27017/?directConnection=true'
        : undefined, // Local MongoDB URI; unused in AWS
      maxCapacity: Number(process.env.DOCUMENTDB_MAX_CAPACITY || 4), // Maximum serverless capacity
      minCapacity: Number(process.env.DOCUMENTDB_MIN_CAPACITY || 0.5), // Minimum serverless capacity
      prefix, // Resource naming prefix
      stage, // Deployment environment
      stackName: `${prefix}-MetadataCorrectionAuditStack`, // CloudFormation stack name
      useLocalstack, // Whether to use local service substitutes
      vpcId // VPC containing the deployed cluster
    }
  )

  // Create KmsStack
  const kmsStackProps: KmsStackProps = {
    cmrSystemTokenParameterName: process.env.CMR_SYSTEM_TOKEN_PARAMETER_NAME || '',
    cmrWritebackTimeoutMs: process.env.CMR_WRITEBACK_TIMEOUT_MS || '',
    cmrWriterToken: process.env.CMR_WRITER_TOKEN || '',
    cmrWritebackProviders: process.env.CMR_WRITEBACK_PROVIDERS || '',
    cmrWritebackValidateKeywords: process.env.CMR_WRITEBACK_VALIDATE_KEYWORDS || '',
    cmrWritebackValidateUmmC: process.env.CMR_WRITEBACK_VALIDATE_UMM_C || '',
    metadataCorrectionAuditClientSecurityGroup:
      metadataCorrectionAuditStack.clientSecurityGroup,
    metadataCorrectionAuditEnvironment: metadataCorrectionAuditStack.connectionEnvironment,
    metadataCorrectionAuditSecret: metadataCorrectionAuditStack.secret,
    metadataCorrectionMaxCollectionsPerRequest:
      process.env.METADATA_CORRECTION_MAX_COLLECTIONS_PER_REQUEST,
    prefix,
    env,
    vpcId,
    stackName: `${prefix}-KmsStack`,
    stage,
    existingApiId,
    rootResourceId,
    keywordSyncAlarmEmails,
    logDestinationArn: logDestinationArn!,
    environment: {
      RDF4J_SERVICE_URL: useLocalstack
        ? 'http://rdf4j-server:8080'
        : (lbStack?.rdf4jServiceUrl || process.env.RDF4J_SERVICE_URL || 'http://localhost:8081'),
      RDF4J_USER_NAME: process.env.RDF4J_USER_NAME || 'rdf4j',
      RDF4J_PASSWORD: process.env.RDF4J_PASSWORD || 'rdf4j',
      RDF_MIRROR_SOURCE_ENV: process.env.RDF_MIRROR_SOURCE_ENV || '',
      RDF_BUCKET_NAME: process.env.RDF_BUCKET_NAME || 'kms-rdf-backup',
      CMR_BASE_URL: cmrBaseUrl,
      CMR_GET_TIMEOUT_MS: process.env.CMR_GET_TIMEOUT_MS || '25000',
      EDL_PASSWORD: process.env.EDL_PASSWORD || '',
      EDL_CLIENT_ID: process.env.EDL_CLIENT_ID || '',
      BLOCK_PUBLISH_ON_KEYWORD_DIFF_FAILURE: process.env.BLOCK_PUBLISH_ON_KEYWORD_DIFF_FAILURE,
      LOG_LEVEL: process.env.LOG_LEVEL || 'INFO',
      REDIS_ENABLED: redisEnabledValue,
      REDIS_HOST: useLocalstack ? localRedisHost : redisStack?.endpointAddress,
      REDIS_PORT: useLocalstack ? localRedisPort : redisStack?.endpointPort,
      // Local-only SDK endpoint override so SAM Lambda containers talk to LocalStack SNS/SQS.
      AWS_ENDPOINT_URL: useLocalstack
        ? process.env.AWS_ENDPOINT_URL || 'http://localstack:4566'
        : undefined
    }
  }

  const kmsStack = new KmsStack(app, 'KmsStack', kmsStackProps)
  // Add dependency only if ecsStack is defined
  if (!useLocalstack && ecsStack) {
    kmsStack.addDependency(ecsStack)
  }

  if (!useLocalstack && redisStack) {
    kmsStack.addDependency(redisStack)
  }

  kmsStack.addDependency(metadataCorrectionAuditStack)

  const cmrEventProcessingStack = new CmrEventProcessingStack(app, 'CmrEventProcessingStack', {
    cmrBaseUrl,
    cmrGetTimeoutMs: process.env.CMR_GET_TIMEOUT_MS || '25000',
    cmrSystemTokenParameterName: process.env.CMR_SYSTEM_TOKEN_PARAMETER_NAME || '',
    cmrWritebackTimeoutMs: process.env.CMR_WRITEBACK_TIMEOUT_MS || '',
    metadataCorrectionRequestDelayMs: process.env.METADATA_CORRECTION_REQUEST_DELAY_MS || '',
    metadataCorrectionRunsPerMinute:
      process.env.METADATA_CORRECTION_RUNS_PER_MINUTE || '',
    metadataCorrectionServiceReservedConcurrency:
      process.env.METADATA_CORRECTION_SERVICE_RESERVED_CONCURRENCY || '',
    cmrWriterToken: process.env.CMR_WRITER_TOKEN || '',
    cmrWritebackProviders: process.env.CMR_WRITEBACK_PROVIDERS || '',
    cmrWritebackValidateKeywords: process.env.CMR_WRITEBACK_VALIDATE_KEYWORDS || '',
    cmrWritebackValidateUmmC: process.env.CMR_WRITEBACK_VALIDATE_UMM_C || '',
    metadataCorrectionAuditClientSecurityGroup:
      metadataCorrectionAuditStack.clientSecurityGroup,
    metadataCorrectionAuditEnvironment: metadataCorrectionAuditStack.connectionEnvironment,
    metadataCorrectionAuditSecret: metadataCorrectionAuditStack.secret,
    env,
    prefix,
    redisEnabled: redisEnabledValue,
    redisHost: useLocalstack ? localRedisHost : redisStack?.endpointAddress,
    redisPort: useLocalstack ? localRedisPort : redisStack?.endpointPort,
    stage,
    stackName: `${prefix}-CmrEventProcessingStack`,
    topicArn: kmsStack.keywordEventsTopic.topicArn,
    logDestinationArn: logDestinationArn!,
    vpcId
  })

  cmrEventProcessingStack.addDependency(kmsStack)
  cmrEventProcessingStack.addDependency(metadataCorrectionAuditStack)

  app.synth()
}

main().catch((error) => {
  console.error('An error occurred:', error)
  process.exit(1)
})
