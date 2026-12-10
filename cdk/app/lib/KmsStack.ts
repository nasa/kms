/* eslint-disable no-new */
import * as cdk from 'aws-cdk-lib'
import * as apigateway from 'aws-cdk-lib/aws-apigateway'
import * as ec2 from 'aws-cdk-lib/aws-ec2'
import * as iam from 'aws-cdk-lib/aws-iam'
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager'
import * as sns from 'aws-cdk-lib/aws-sns'
import { Construct } from 'constructs'

import { ApiResources } from './helper/ApiResources'
import { IamSetup } from './helper/IamSetup'
import { KeywordSyncMonitoringSetup } from './helper/KeywordSyncMonitoringSetup'
import { LambdaFunctions } from './helper/KmsLambdaFunctions'
import { LogForwardingSetup } from './helper/LogForwardingSetup'
import { VpcSetup } from './helper/VpcSetup'

/**
 * Interface for KmsStack properties.
 * @interface
 */
export interface KmsStackProps extends cdk.StackProps {
  cmrSystemTokenParameterName?: string
  cmrWritebackTimeoutMs?: string
  cmrWritebackProviders?: string
  cmrWritebackValidateKeywords?: string
  cmrWritebackValidateUmmC?: string
  cmrWriterToken?: string
  existingApiId: string | undefined
  keywordSyncAlarmEmails?: string[]
  metadataCorrectionMaxCollectionsPerRequest?: string
  metadataCorrectionAuditClientSecurityGroup?: ec2.ISecurityGroup
  metadataCorrectionAuditEnvironment: Record<string, string>
  metadataCorrectionAuditSecret?: secretsmanager.ISecret
  prefix: string
  rootResourceId: string | undefined
  stage: string
  vpcId: string
  logDestinationArn: string
  environment: {
    CMR_BASE_URL: string
    CMR_GET_TIMEOUT_MS?: string
    EDL_CLIENT_ID: string
    EDL_PASSWORD: string
    BLOCK_PUBLISH_ON_KEYWORD_DIFF_FAILURE?: string
    LOG_LEVEL: string
    REDIS_ENABLED?: string
    REDIS_HOST?: string
    REDIS_PORT?: string
    AWS_ENDPOINT_URL?: string
    RDF_BUCKET_NAME: string
    RDF4J_PASSWORD: string
    RDF_MIRROR_SOURCE_ENV?: string
    RDF4J_SERVICE_URL: string
    RDF4J_USER_NAME: string
  }
}

/**
 * Represents a CDK stack for KMS, API Gateway, and Lambda resources.
 * @extends cdk.Stack
 */
export class KmsStack extends cdk.Stack {
  private readonly stage: string

  public vpc: ec2.IVpc

  public securityGroup: ec2.SecurityGroup

  public lambdaRole: iam.Role

  public api: apigateway.IRestApi

  private readonly lambdaFunctions: LambdaFunctions

  public readonly keywordEventsTopic: sns.Topic

  /**
   * Represents a CDK stack for KMS (Keyword Management System), API Gateway, and Lambda resources.
   * This stack sets up the infrastructure for a serverless keyword management system, including:
   *
   * 1. VPC and Security Group configuration for Lambda functions
   * 2. IAM roles and policies for secure access
   * 3. Integration with an existing API Gateway
   * 4. Creation and configuration of multiple Lambda functions for various operations:
   *    - Read operations (e.g., get concepts, get schemes)
   *    - Tree operations (e.g., get keyword tree)
   *    - CRUD operations (e.g., create, update, delete concepts)
   *    - Scheduled operations (e.g., export RDF to S3)
   * 5. API Gateway deployment
   * 6. CloudFormation outputs for important resources
   *
   * The stack is designed to work with an existing VPC and API Gateway, extending their
   * functionality to support a comprehensive keyword management system.
   *
   * @extends cdk.Stack
   */
  constructor(scope: Construct, id: string, props: KmsStackProps) {
    super(scope, id, props)
    const configuredBatchLimit = (props.metadataCorrectionMaxCollectionsPerRequest ?? '100').trim()
    const batchLimit = Number(configuredBatchLimit)

    // Fail synthesis instead of deploying an invalid or effectively unlimited manual batch size.
    if (!/^\d+$/.test(configuredBatchLimit) || !Number.isSafeInteger(batchLimit) || batchLimit <= 0) {
      throw new Error('METADATA_CORRECTION_MAX_COLLECTIONS_PER_REQUEST must be a positive integer')
    }

    const {
      environment,
      existingApiId,
      keywordSyncAlarmEmails,
      logDestinationArn,
      prefix,
      rootResourceId,
      stage,
      vpcId
    } = props
    this.stage = stage

    const useLocalstack = this.node.tryGetContext('useLocalstack') === 'true'
    const keywordEventsTopicName = `${prefix}-${stage}-keyword-events`
    const metadataCorrectionRequestsTopicName = `${prefix}-${stage}-metadata-correction-requests.fifo`
    const localTopicArn = `arn:aws:sns:${this.region}:${this.account}:${keywordEventsTopicName}`
    const metadataCorrectionRequestsTopicArn = `arn:aws:sns:${this.region}:${this.account}:${metadataCorrectionRequestsTopicName}`

    // Set up VPC and Security Group
    const vpcSetup = new VpcSetup(this, prefix, vpcId, useLocalstack)
    this.vpc = vpcSetup.vpc
    this.securityGroup = vpcSetup.securityGroup

    // Set up IAM roles
    const iamSetup = new IamSetup(
      this,
      'IamSetup',
      this.stage,
      this.account,
      this.region,
      this.stackName,
      environment.RDF_BUCKET_NAME
    )
    this.lambdaRole = iamSetup.lambdaRole

    props.metadataCorrectionAuditSecret?.grantRead(this.lambdaRole)

    this.keywordEventsTopic = new sns.Topic(this, 'KeywordEventsTopic', {
      topicName: keywordEventsTopicName
    })

    if (existingApiId && rootResourceId) {
      // Import existing API Gateway
      this.api = apigateway.RestApi.fromRestApiAttributes(
        this,
        'ApiGatewayRestApi',
        {
          restApiId: existingApiId,
          rootResourceId
        }
      )
    } else {
      // Create a new API Gateway
      this.api = new apigateway.RestApi(this, 'ApiGatewayRestApi', {
        restApiName: `${prefix}-api`,
        description: 'API Gateway for KMS',
        endpointTypes: [apigateway.EndpointType.PRIVATE],
        deploy: true,
        deployOptions: {
          stageName: stage
        },
        policy: iamSetup.createApiGatewayPolicy()
      })
    }

    const apiResources = new ApiResources({
      api: this.api,
      prefix: props.prefix
    })
    // Configure CORS for the entire API
    apiResources.configureCors(this, prefix)
    // Use a concrete ARN string during local synth so SAM can inject it into the Lambda env.
    const keywordEventsTopicArn = useLocalstack ? localTopicArn : this.keywordEventsTopic.topicArn
    // SNS keyword event publishing needs the topic ARN at runtime.
    const lambdaEnvironment = {
      ...environment,
      CMR_SYSTEM_TOKEN_PARAMETER_NAME: props.cmrSystemTokenParameterName || '',
      KEYWORD_EVENTS_TOPIC_ARN: keywordEventsTopicArn
    }

    // Set up Lambda functions
    this.lambdaFunctions = new LambdaFunctions(this, {
      api: this.api,
      apiResources,
      environment: lambdaEnvironment,
      lambdaRole: this.lambdaRole,
      metadataCorrectionMaxCollectionsPerRequest: batchLimit,
      metadataCorrectionEnvironment: {
        CMR_SYSTEM_TOKEN_PARAMETER_NAME: props.cmrSystemTokenParameterName || '',
        CMR_WRITEBACK_TIMEOUT_MS: props.cmrWritebackTimeoutMs || '',
        CMR_WRITER_TOKEN: props.cmrWriterToken || '',
        CMR_WRITEBACK_PROVIDERS: props.cmrWritebackProviders || '',
        CMR_WRITEBACK_VALIDATE_KEYWORDS: props.cmrWritebackValidateKeywords || '',
        CMR_WRITEBACK_VALIDATE_UMM_C: props.cmrWritebackValidateUmmC || '',
        METADATA_CORRECTION_REQUESTS_TOPIC_ARN: metadataCorrectionRequestsTopicArn,
        ...props.metadataCorrectionAuditEnvironment
      },
      metadataCorrectionAuditClientSecurityGroup:
        props.metadataCorrectionAuditClientSecurityGroup,
      prefix,
      securityGroup: this.securityGroup,
      stage: this.stage,
      vpc: this.vpc,
      useLocalstack
    })

    if (props.cmrSystemTokenParameterName) {
      const systemTokenParameterArn = cdk.Stack.of(this).formatArn({
        service: 'ssm',
        resource: 'parameter',
        resourceName: props.cmrSystemTokenParameterName.replace(/^\//, '')
      })

      this.lambdaRole.addToPolicy(new iam.PolicyStatement({
        actions: ['ssm:GetParameter'],
        resources: [systemTokenParameterArn]
      }))
    }

    new KeywordSyncMonitoringSetup(this, {
      prefix,
      stage: this.stage,
      notificationEmails: keywordSyncAlarmEmails || []
    })

    const lambdas = this.lambdaFunctions.getAllLambdas()
    const methods = this.lambdaFunctions.getAllMethods()

    // Set up CloudWatch Logs forwarding to Splunk via NGAP SecLog account
    // Skip log forwarding for localstack deployments
    if (!useLocalstack) {
      // Create log forwarding setup - no reference needed as it registers itself
      // eslint-disable-next-line no-new
      new LogForwardingSetup(this, 'LogForwarding', {
        prefix,
        stage,
        logDestinationArn,
        lambdas
      })
    }

    // Create a new deployment
    const deployment = new apigateway.Deployment(
      this,
      `ApiDeployment-${Date.now().toString()}`,
      {
        api: this.api,
        retainDeployments: false,
        description: `Deployment for ${stage} at ${new Date().toISOString()}`
      }
    )

    // Ensure deployment happens after all routes/methods/integrations exist
    if (lambdas) {
      Object.values(lambdas).forEach((lambda) => {
        deployment.node.addDependency(lambda)
      })
    }

    if (methods.length) {
      methods.forEach((method) => deployment.node.addDependency(method))
    }

    // Create Stage for the deployment
    if (existingApiId) {
      // For existing API, create a new Stage managed by CDK
      new apigateway.Stage(this, 'ApiStage', {
        deployment,
        stageName: stage,
        description: `${stage} stage name for KMS API`
      })
    } else {
      // For new API, stage is auto-created
      this.api.deploymentStage?.node.addDependency(deployment)
    }

    // Output the new deployment ID
    new cdk.CfnOutput(this, 'NewDeploymentId', {
      value: deployment.deploymentId,
      description: 'ID of the new API Gateway deployment',
      exportName: `${prefix}-NewApiDeploymentId`
    })

    this.addOutputs(prefix)
  }

  /**
   * Adds CloudFormation outputs to the stack.
   * @private
   * @param {string} prefix - Prefix for the output names.
   */
  private addOutputs(prefix: string) {
    const { region } = cdk.Stack.of(this)
    const urlSuffix = cdk.Aws.URL_SUFFIX
    const apiUrl = `https://${this.api.restApiId}.execute-api.${region}.${urlSuffix}/${this.stage}`

    new cdk.CfnOutput(this, 'ApiRootResourceId', {
      description: 'The ID of the API Gateway root resource',
      exportName: `${prefix}-KmsApiRootResourceId`,
      value: this.api.restApiRootResourceId
    })

    new cdk.CfnOutput(this, 'ApiGatewayUrl', {
      description: 'The URL of the API Gateway',
      exportName: `${prefix}-KmsApiGatewayUrl`,
      value: apiUrl
    })

    new cdk.CfnOutput(this, 'ApiId', {
      description: 'The ID of the API Gateway',
      exportName: `${prefix}-KmsApiId`,
      value: this.api.restApiId
    })

    new cdk.CfnOutput(this, 'KeywordEventsTopicArn', {
      description: 'ARN of the SNS topic used for keyword events',
      exportName: `${prefix}-KeywordEventsTopicArn`,
      value: this.keywordEventsTopic.topicArn
    })

    new cdk.CfnOutput(this, 'AuthorizerId', {
      description: 'The ID of the API Gateway Authorizer',
      exportName: `${prefix}-KmsAuthorizerId`,
      value: this.lambdaFunctions.authorizer.authorizerId
    })

    new cdk.CfnOutput(this, 'KMSLambdaSecurityGroup', {
      exportName: `${this.stage}-kms-LambdaSecurityGroup`,
      value: this.securityGroup.securityGroupId
    })

    new cdk.CfnOutput(this, 'KMSServerlessAppRoleArn', {
      description:
        'Role used to execute commands across the serverless application',
      exportName: `${this.stage}-KMSServerlessCdkAppRole`,
      value: this.lambdaRole.roleArn
    })
  }
}
