import * as path from 'path'

import { Duration, Stack } from 'aws-cdk-lib'
import * as apigateway from 'aws-cdk-lib/aws-apigateway'
import * as ec2 from 'aws-cdk-lib/aws-ec2'
import * as events from 'aws-cdk-lib/aws-events'
import * as targets from 'aws-cdk-lib/aws-events-targets'
import * as iam from 'aws-cdk-lib/aws-iam'
import * as lambda from 'aws-cdk-lib/aws-lambda'
import { NodejsFunction, NodejsFunctionProps } from 'aws-cdk-lib/aws-lambda-nodejs'
import { Construct } from 'constructs'

import { ApiResources } from './ApiResources'
import {
  getDocumentDbCertificateBundling,
  getDocumentDbLambdaSecurityGroups
} from './DocumentDbLambdaConfig'
import { NODE_LAMBDA_RUNTIME } from './NodeLambdaRuntime'

/**
 * Interface for LambdaFunctions constructor properties
 */
interface LambdaFunctionsProps {
  api: apigateway.IRestApi;
  apiResources: ApiResources;
  lambdaRole: iam.Role;
  metadataCorrectionAuditClientSecurityGroup?: ec2.ISecurityGroup;
  metadataCorrectionMaxCollectionsPerRequest?: number;
  metadataCorrectionEnvironment?: {
    CMR_SYSTEM_TOKEN_PARAMETER_NAME?: string;
    CMR_WRITEBACK_TIMEOUT_MS?: string;
    CMR_WRITER_TOKEN: string;
    CMR_WRITEBACK_PROVIDERS: string;
    CMR_WRITEBACK_VALIDATE_KEYWORDS: string;
    CMR_WRITEBACK_VALIDATE_UMM_C: string;
    DOCUMENTDB_AUDIT_COLLECTION_NAME?: string;
    DOCUMENTDB_DATABASE_NAME?: string;
    DOCUMENTDB_HOST?: string;
    DOCUMENTDB_MAX_POOL_SIZE?: string;
    DOCUMENTDB_PORT?: string;
    DOCUMENTDB_SECRET_ARN?: string;
    DOCUMENTDB_TLS_CA_FILE?: string;
    DOCUMENTDB_URI?: string;
    METADATA_CORRECTION_REQUESTS_TOPIC_ARN?: string;
  };
  prefix: string;
  securityGroup: ec2.SecurityGroup;
  stage: string;
  vpc: ec2.IVpc;
  useLocalstack: boolean;
  environment: {
    CMR_BASE_URL: string;
    CMR_GET_TIMEOUT_MS?: string;
    EDL_CLIENT_ID: string;
    EDL_PASSWORD: string;
    BLOCK_PUBLISH_ON_KEYWORD_DIFF_FAILURE?: string;
    REDIS_ENABLED?: string;
    REDIS_HOST?: string;
    REDIS_PORT?: string;
    AWS_ENDPOINT_URL?: string;
    LOG_LEVEL?: string;
    RDF_BUCKET_NAME: string,
    RDF4J_PASSWORD: string;
    RDF_MIRROR_SOURCE_ENV?: string;
    RDF4J_SERVICE_URL: string;
    RDF4J_USER_NAME: string;
    KEYWORD_EVENTS_TOPIC_ARN?: string;
  };
}

/**
 * Class for managing Lambda functions and their API Gateway integrations
 */
export class LambdaFunctions {
  /** API Gateway authorizer */
  public authorizer: apigateway.IAuthorizer

  /** Lambda function used as the API Gateway authorizer */
  public authorizerLambda: lambda.Function

  /** All created API Gateway methods (real methods + CORS OPTIONS) */
  private methods: apigateway.Method[] = []

  /**
   * Map of Lambda functions.
   *
   * Important: do NOT key only by handlerPath. Multiple API routes can share the same handler file,
   * and caching by handlerPath causes route-order dependent behavior (and unexpected CFN replacements).
   */
  private lambdas: { [key: string]: lambda.Function } = {}

  /** Flag if use local stack */
  private useLocalstack: boolean

  /**
   * Constructs a new instance of LambdaFunctions
   * @param {Construct} scope - The scope in which to define this construct
   * @param {LambdaFunctionsProps} props - The properties for configuring the Lambda functions
   */
  constructor(scope: Construct, private props: LambdaFunctionsProps) {
    const { useLocalstack } = props
    this.useLocalstack = useLocalstack
    this.authorizerLambda = this.createAuthorizerLambda(scope)
    this.authorizer = this.createAuthorizer(scope, this.authorizerLambda)

    this.createApiLambdas(scope)
    this.configureKeywordEventsPermissions()
  }

  /**
   * Creates an API Gateway authorizer
   * @param {Construct} scope - The scope in which to define this construct
   * @param {lambda.Function} authorizerLambda - The Lambda function to use as the authorizer
   * @returns {apigateway.IAuthorizer} The created API Gateway authorizer
   * @private
   */
  private createAuthorizer(
    scope: Construct,
    authorizerLambda: lambda.Function
  ): apigateway.IAuthorizer {
    if (this.useLocalstack) {
      // Return a dummy authorizer for Localstack
      return {
        authorizerId: 'dummy-authorizer-id',
        authorizationType: apigateway.AuthorizationType.CUSTOM
      } as apigateway.IAuthorizer
    }

    const authorizer = new apigateway.TokenAuthorizer(scope, `${this.props.prefix}-EdlAuthorizer`, {
      handler: authorizerLambda,
      identitySource: apigateway.IdentitySource.header('Authorization')
    })

    return authorizer
  }

  /**
   * Creates the Lambda function to be used as the API Gateway authorizer
   * @param {Construct} scope - The scope in which to define this construct
   * @returns {lambda.Function} The created Lambda function
   * @private
   */
  private createAuthorizerLambda(scope: Construct): lambda.Function {
    return this.createLambdaFunction(
      scope,
      'edlAuthorizer/handler.js',
      'edl-authorizer',
      'edlAuthorizer',
      Duration.seconds(30),
      1024
    )
  }

  /**
   * Creates all API Lambda functions
   * @param {Construct} scope - The scope in which to define these constructs
   * @private
   */
  private createApiLambdas(scope: Construct) {
    this.createReadApiLambdas(scope)
    this.createTreeOperationApiLambdas(scope)
    this.createNightlyCachePrimeCron(scope)
    this.createCrudOperationApiLambdas(scope)
    this.createRdfMirrorApiAndCron(scope)
    this.createPublishEventBridgeWiring(scope)
  }

  /**
   * Creates Lambda functions for read API operations
   * @param {Construct} scope - The scope in which to define these constructs
   * @private
   */
  private createReadApiLambdas(scope: Construct) {
    this.createApiLambda(
      scope,
      'getCapabilities/handler.js',
      'get-capabilities',
      'getCapabilities',
      '/',
      'GET'
    )

    this.createApiLambda(
      scope,
      'getConcept/handler.js',
      'get-concept-by-alt-label',
      'getConcept',
      '/concept/alt_label/{altLabel}',
      'GET'
    )

    this.createApiLambda(
      scope,
      'getConcept/handler.js',
      'get-concept-by-short-name',
      'getConcept',
      '/concept/short_name/{shortName}',
      'GET'
    )

    this.createApiLambda(
      scope,
      'getConcept/handler.js',
      'get-concept-by-full-path',
      'getConcept',
      '/concept/full_path/{fullPath+}',
      'GET'
    )

    this.createApiLambda(
      scope,
      'getConcept/handler.js',
      'get-concept',
      'getConcept',
      '/concept/{conceptId}',
      'GET'
    )

    this.createApiLambda(
      scope,
      'getConcepts/handler.js',
      'get-concepts',
      'getConcepts',
      '/concepts',
      'GET'
    )

    this.createApiLambda(
      scope,
      'getConcepts/handler.js',
      'get-concepts-by-pattern',
      'getConcepts',
      '/concepts/pattern/{pattern}',
      'GET'
    )

    this.createApiLambda(
      scope,
      'getConcepts/handler.js',
      'get-concepts-by-scheme',
      'getConcepts',
      '/concepts/concept_scheme/{conceptScheme}',
      'GET'
    )

    this.createApiLambda(
      scope,
      'getConcepts/handler.js',
      'get-concepts-by-scheme-and-pattern',
      'getConcepts',
      '/concepts/concept_scheme/{conceptScheme}/pattern/{pattern}',
      'GET'
    )

    this.createApiLambda(
      scope,
      'getHistoricalConceptsInScheme/handler.js',
      'get-historical-concepts-in-scheme',
      'getHistoricalConceptsInScheme',
      '/concepts/historical/concept_scheme/{conceptScheme}',
      'GET'
    )

    this.createApiLambda(
      scope,
      'getConcepts/handler.js',
      'get-concepts-root',
      'getConcepts',
      '/concepts/root',
      'GET'
    )

    this.createApiLambda(
      scope,
      'getConceptScheme/handler.js',
      'get-concept-scheme',
      'getConceptScheme',
      '/concept_scheme/{schemeId}',
      'GET'
    )

    this.createApiLambda(
      scope,
      'getConceptSchemes/handler.js',
      'get-concept-schemes',
      'getConceptSchemes',
      '/concept_schemes',
      'GET'
    )

    this.createApiLambda(
      scope,
      'getConceptUpdatesReport/handler.js',
      'get-concept-updates-report',
      'getConceptUpdatesReport',
      '/concepts/operations/update_report',
      'GET'
    )

    this.createApiLambda(
      scope,
      'getConceptVersions/handler.js',
      'get-concept-versions',
      'getConceptVersions',
      '/concept_versions/version_type/{versionType}',
      'GET'
    )

    this.createApiLambda(
      scope,
      'getHistoricalConceptVersions/handler.js',
      'get-historical-concept-versions',
      'getHistoricalConceptVersions',
      '/concept_versions/historical',
      'GET'
    )

    this.createApiLambda(
      scope,
      'getFullPath/handler.js',
      'get-full-path',
      'getFullPath',
      '/concept_fullpaths/concept_uuid/{conceptId}',
      'GET'
    )

    this.createApiLambda(
      scope,
      'getHistoricalConceptByFullPath/handler.js',
      'get-historical-concept-by-full-path',
      'getHistoricalConceptByFullPath',
      '/concept/historical/full_path/{fullPath+}',
      'GET'
    )

    this.createApiLambda(
      scope,
      'getHistoricalConceptByShortName/handler.js',
      'get-historical-concept-by-short-name',
      'getHistoricalConceptByShortName',
      '/concept/historical/short_name/{shortName+}',
      'GET'
    )

    this.createApiLambda(
      scope, // CDK construct scope
      'getMetadataCorrectionAudit/handler.js', // Lambda handler path
      'get-metadata-correction-audit', // Lambda function name
      'getMetadataCorrectionAudit', // Exported handler name
      '/metadata_correction_audit', // API resource path
      'GET', // HTTP method
      false, // Do not use the EDL authorizer
      Duration.seconds(30), // Lambda timeout
      1024, // Lambda memory in MB
      this.props.metadataCorrectionEnvironment || {} // Additional Lambda environment variables
    )

    this.createApiLambda(
      scope, // CDK construct scope
      'getMetadataCorrectionAudit/handler.js', // Lambda handler path
      'get-metadata-correction-audit', // Reuse the audit Lambda
      'getMetadataCorrectionAudit', // Exported handler name
      '/metadata_correction_audit/published', // All published versions
      'GET', // HTTP method
      false, // Do not use the EDL authorizer
      Duration.seconds(30), // Lambda timeout
      1024, // Lambda memory in MB
      this.props.metadataCorrectionEnvironment || {} // Additional Lambda environment variables
    )

    this.createApiLambda(
      scope, // CDK construct scope
      'getMetadataCorrectionAudit/handler.js', // Lambda handler path
      'get-metadata-correction-audit', // Reuse the audit Lambda
      'getMetadataCorrectionAudit', // Exported handler name
      '/metadata_correction_audit/published/{versionName}', // One published KMS version
      'GET', // HTTP method
      false, // Do not use the EDL authorizer
      Duration.seconds(30), // Lambda timeout
      1024, // Lambda memory in MB
      this.props.metadataCorrectionEnvironment || {} // Additional Lambda environment variables
    )

    this.createApiLambda(
      scope, // CDK construct scope
      'getMetadataCorrectionAudit/handler.js', // Lambda handler path
      'get-metadata-correction-audit', // Reuse the audit Lambda
      'getMetadataCorrectionAudit', // Exported handler name
      '/metadata_correction_audit/{runId}', // Detailed audit resource path
      'GET', // HTTP method
      false, // Do not use the EDL authorizer
      Duration.seconds(30), // Lambda timeout
      1024, // Lambda memory in MB
      this.props.metadataCorrectionEnvironment || {} // Additional Lambda environment variables
    )

    this.createApiLambda(
      scope,
      'getKeywordFullPathHistory/handler.js',
      'get-keyword-full-path-history',
      'getKeywordFullPathHistory',
      '/keyword_version_report/{uuid}',
      'GET'
    )

    this.createApiLambda(
      scope,
      'status/handler.js',
      'status',
      'status',
      '/status',
      'GET'
    )
  }

  /**
   * Creates Lambda functions for tree operation APIs
   * @param {Construct} scope - The scope in which to define these constructs
   * @private
   */
  private createTreeOperationApiLambdas(scope: Construct) {
    this.createApiLambda(
      scope,
      'getKeywordsTree/handler.js',
      'get-keywords-tree',
      'getKeywordsTree',
      '/tree/concept_scheme/{conceptScheme}',
      'GET'
    )

    this.createApiLambda(
      scope,
      'getKeyword/handler.js',
      'get-keyword',
      'getKeyword',
      '/keyword/{conceptId}',
      'GET'
    )
  }

  /**
   * Creates Lambda functions for CRUD operation APIs
   * @param {Construct} scope - The scope in which to define these constructs
   * @private
   */
  private createCrudOperationApiLambdas(scope: Construct) {
    this.createApiLambda(
      scope,
      'createConcept/handler.js',
      'create-concept',
      'createConcept',
      '/concept',
      'POST',
      true
    )

    this.createApiLambda(
      scope,
      'deleteConcept/handler.js',
      'delete-concept',
      'deleteConcept',
      '/concept/{conceptId}',
      'DELETE',
      true
    )

    this.createApiLambda(
      scope,
      'updateConcept/handler.js',
      'update-concept',
      'updateConcept',
      '/concept',
      'PUT',
      true
    )

    this.createApiLambda(
      scope,
      'publish/handler.js',
      'publish',
      'publish',
      '/publish',
      'POST',
      true
    )

    this.createApiLambda(
      scope,
      'exportRdf/handler.js',
      'export-rdf',
      'exportRdf',
      '/rdf/export',
      'POST',
      false
    )

    this.createApiLambda(
      scope,
      'rebuildRedisCache/handler.js',
      'rebuild-redis-cache',
      'requestRebuildRedisCache',
      '/cache/rebuild',
      'POST',
      true,
      Duration.seconds(30),
      2048
    )

    this.createApiLambda(
      scope,
      'requestMetadataCorrection/handler.js',
      'request-metadata-correction',
      'requestMetadataCorrection',
      '/metadata_correction',
      'POST',
      true,
      Duration.seconds(30),
      1024,
      {
        ...this.props.metadataCorrectionEnvironment,
        // This protects the batch API only, not publish fanout or synchronous correction.
        METADATA_CORRECTION_MAX_COLLECTIONS_PER_REQUEST:
          String(this.props.metadataCorrectionMaxCollectionsPerRequest ?? 100)
      }
    )

    this.createApiLambda(
      scope,
      'runMetadataCorrection/handler.js',
      'run-metadata-correction',
      'runMetadataCorrection',
      '/metadata_correction/{collectionConceptId}',
      'PUT',
      true,
      Duration.seconds(30),
      1024,
      this.props.metadataCorrectionEnvironment || {}
    )

    this.createApiLambda(
      scope,
      'createConceptScheme/handler.js',
      'create-concept-scheme',
      'createConceptScheme',
      '/concept_scheme',
      'POST',
      true
    )

    this.createApiLambda(
      scope,
      'deleteConceptScheme/handler.js',
      'delete-concept-scheme',
      'deleteConceptScheme',
      '/concept_scheme/{schemeId}',
      'DELETE',
      true
    )

    this.createApiLambda(
      scope,
      'updateConceptScheme/handler.js',
      'update-concept-scheme',
      'updateConceptScheme',
      '/concept_scheme',
      'PUT',
      true
    )
  }

  /**
   * Creates EventBridge wiring for publish events, cache-prime execution, and manual cache
   * rebuild requests.
   *
   * This method sets up a two-stage event pipeline:
   * 1. publish Lambda emits 'kms.published.version.changed' → triggers publisher Lambda
   * 2. publisher Lambda emits 'kms.publisher.analysis.completed' → triggers cache-prime Lambda
   * 3. cache rebuild API emits 'kms.redis.cache.rebuild.requested' → triggers rebuild worker Lambda
   *
   * @param {Construct} scope - Construct scope.
   * @private
   */
  private createPublishEventBridgeWiring(scope: Construct) {
    const publishLambdaKey = 'publish/handler.js::publish'
    const publishLambda = this.lambdas[publishLambdaKey]
    if (!publishLambda) {
      throw new Error(`Expected publish lambda to exist in map for key=${publishLambdaKey}`)
    }

    const rebuildRedisCacheLambdaKey = 'rebuildRedisCache/handler.js::rebuild-redis-cache'
    const rebuildRedisCacheLambda = this.lambdas[rebuildRedisCacheLambdaKey]
    if (!rebuildRedisCacheLambda) {
      throw new Error(`Expected rebuild cache lambda to exist in map for key=${rebuildRedisCacheLambdaKey}`)
    }

    const publisherLambda = this.createPublisherLambda(scope)
    const cachePrimeLambda = this.createCachePrimeLambda(scope)
    const rebuildRedisCacheWorkerLambda = this.createRebuildRedisCacheWorkerLambda(scope)

    const defaultEventBusArn = Stack.of(scope).formatArn({
      service: 'events',
      resource: 'event-bus',
      resourceName: 'default'
    })

    // Grant publish Lambda permission to emit events
    publishLambda.addToRolePolicy(new iam.PolicyStatement({
      actions: ['events:PutEvents'],
      resources: [defaultEventBusArn]
    }))

    rebuildRedisCacheLambda.addToRolePolicy(new iam.PolicyStatement({
      actions: ['events:PutEvents'],
      resources: [defaultEventBusArn]
    }))

    // Grant publisher Lambda permission to emit events
    publisherLambda.addToRolePolicy(new iam.PolicyStatement({
      actions: ['events:PutEvents'],
      resources: [defaultEventBusArn]
    }))

    // Rule 1: publish → publisher
    const publishToPublisherRule = new events.Rule(scope, `${this.props.prefix}-PublishToPublisherRule`, {
      eventPattern: {
        source: ['kms.publish'],
        detailType: ['kms.published.version.changed']
      }
    })
    // Reinvoking the publisher can emit duplicate keyword events for work that already succeeded.
    publishToPublisherRule.addTarget(new targets.LambdaFunction(publisherLambda, {
      retryAttempts: 0
    }))

    // Rule 2: publisher → cache-prime
    const publisherToPrimeCacheRule = new events.Rule(scope, `${this.props.prefix}-PublisherToPrimeCacheRule`, {
      eventPattern: {
        source: ['kms.publisher'],
        detailType: ['kms.publisher.analysis.completed']
      }
    })
    publisherToPrimeCacheRule.addTarget(new targets.LambdaFunction(cachePrimeLambda))

    const rebuildCacheRule = new events.Rule(scope, `${this.props.prefix}-RebuildCacheRule`, {
      eventPattern: {
        source: ['kms.cache'],
        detailType: ['kms.redis.cache.rebuild.requested']
      }
    })
    rebuildCacheRule.addTarget(new targets.LambdaFunction(rebuildRedisCacheWorkerLambda))
  }

  /**
   * Grants the shared Lambda role permission to publish to the configured keyword events topic.
   * @private
   */
  private configureKeywordEventsPermissions() {
    const topicArn = this.props.environment.KEYWORD_EVENTS_TOPIC_ARN

    if (!topicArn) {
      throw new Error('Missing KEYWORD_EVENTS_TOPIC_ARN for Lambda permissions')
    }

    this.props.lambdaRole.addToPolicy(new iam.PolicyStatement({
      actions: ['sns:Publish'],
      resources: [topicArn]
    }))

    // The async metadata-correction API publishes one request per collection id to the
    // shared FIFO topic owned by the processing stack, so the shared Lambda role also
    // needs explicit publish permission to that topic when the ARN is configured.
    const metadataCorrectionTopicArn = this.props
      .metadataCorrectionEnvironment
      ?.METADATA_CORRECTION_REQUESTS_TOPIC_ARN

    if (metadataCorrectionTopicArn) {
      this.props.lambdaRole.addToPolicy(new iam.PolicyStatement({
        actions: ['sns:Publish'],
        resources: [metadataCorrectionTopicArn]
      }))
    }
  }

  /**
   * Creates the publisher Lambda that analyzes keyword changes.
   * This Lambda consumes publish events and emits publisher events.
   * @param {Construct} scope - The scope in which to define these constructs
   * @private
   */
  private createPublisherLambda(scope: Construct): lambda.Function {
    const auditEnvironment = this.props.metadataCorrectionEnvironment
    const publisherLambda = this.createLambdaFunction(
      scope,
      'publisher/handler.js',
      'publisher',
      'publisher',
      Duration.minutes(15),
      2048,
      {
        // The publisher needs audit database settings to record failures, without CMR write credentials.
        DOCUMENTDB_AUDIT_COLLECTION_NAME: auditEnvironment?.DOCUMENTDB_AUDIT_COLLECTION_NAME ?? '',
        DOCUMENTDB_DATABASE_NAME: auditEnvironment?.DOCUMENTDB_DATABASE_NAME ?? '',
        DOCUMENTDB_HOST: auditEnvironment?.DOCUMENTDB_HOST ?? '',
        DOCUMENTDB_MAX_POOL_SIZE: auditEnvironment?.DOCUMENTDB_MAX_POOL_SIZE ?? '',
        DOCUMENTDB_PORT: auditEnvironment?.DOCUMENTDB_PORT ?? '',
        DOCUMENTDB_SECRET_ARN: auditEnvironment?.DOCUMENTDB_SECRET_ARN ?? '',
        DOCUMENTDB_TLS_CA_FILE: auditEnvironment?.DOCUMENTDB_TLS_CA_FILE ?? '',
        DOCUMENTDB_URI: auditEnvironment?.DOCUMENTDB_URI ?? ''
      }
    )

    // Also disable Lambda's own asynchronous error retries for non-EventBridge invocations.
    publisherLambda.configureAsyncInvoke({
      retryAttempts: 0
    })

    return publisherLambda
  }

  /**
   * Creates the Lambda used to refresh Redis cache for published concepts.
   * It is intentionally not exposed as an API route.
   * @param {Construct} scope - The scope in which to define these constructs
   * @private
   */
  private createCachePrimeLambda(scope: Construct): lambda.Function {
    const cachePrimeLambda = this.createLambdaFunction(
      scope,
      'primeConceptsCache/handler.js',
      'prime-concepts-cache',
      'primeConceptsCache',
      Duration.minutes(15),
      2048
    )

    return cachePrimeLambda
  }

  /**
   * Creates the worker Lambda that flushes and rebuilds Redis after a rebuild request event.
   * It is intentionally not exposed as an API route.
   * @param {Construct} scope - The scope in which to define these constructs
   * @private
   */
  private createRebuildRedisCacheWorkerLambda(scope: Construct): lambda.Function {
    const rebuildRedisCacheWorkerLambda = this.createLambdaFunction(
      scope,
      'rebuildRedisCache/handler.js',
      'rebuild-redis-cache-worker',
      'rebuildRedisCache',
      Duration.minutes(15),
      2048
    )

    return rebuildRedisCacheWorkerLambda
  }

  /**
   * Schedules a nightly cache-prime invocation for published cache refresh.
   * @param {Construct} scope - Construct scope.
   * @param {lambda.Function} cachePrimeLambda - Cache-prime Lambda target.
   * @private
   */
  private createNightlyCachePrimeCron(
    scope: Construct
  ) {
    const cachePrimeLambda = this.createCachePrimeLambda(scope)
    this.setupCronJob(
      scope,
      cachePrimeLambda,
      // EventBridge cron is UTC; 06:00 UTC is 01:00 EST (New York, standard time).
      'cron(0 6 * * ? *)',
      { version: 'published' },
      'NightlyConceptsCachePrime'
    )
  }

  /**
   * Creates the manually invokable RDF mirror endpoint and its optional nightly schedule.
   * The schedule is omitted when no source environment is configured.
   * @param {Construct} scope Construct scope.
   * @private
   */
  private createRdfMirrorApiAndCron(scope: Construct) {
    const mirrorLambda = this.createApiLambda(
      scope,
      'mirrorRdf/handler.js',
      'mirror-rdf',
      'mirrorRdf',
      '/rdf/mirror',
      'POST',
      true,
      Duration.minutes(15),
      2048
    )

    if (!this.props.environment.RDF_MIRROR_SOURCE_ENV) return

    this.setupCronJob(
      scope,
      mirrorLambda,
      // EventBridge cron is UTC; 05:00 UTC is midnight EST (01:00 EDT).
      'cron(0 5 * * ? *)',
      {},
      'NightlyRdfMirror'
    )
  }

  /**
   * Sets up a CloudWatch Events Rule to trigger a Lambda function on a schedule.
   *
   * @param {Construct} scope - The construct scope in which to create the CloudWatch Events Rule.
   * @param {lambda.Function} lambdaFunction - The Lambda function to be triggered by the cron job.
   * @param {string} cronExpression - The cron expression defining the schedule for the job.
   * @param {Object} input - The input to be passed to the Lambda function when triggered.
   * @param {('published'|'draft')} input[key] - The version of the data to be processed, either 'published' or 'draft'.
   * @private
   */
  private setupCronJob(
    scope: Construct,
    lambdaFunction: lambda.Function,
    cronExpression: string,
    input: { [key: string]: string },
    ruleSuffix: string
  ) {
    const ruleId = `${this.props.prefix}-${lambdaFunction.node.id}-${ruleSuffix}-CronRule`
    const rule = new events.Rule(scope, ruleId, {
      schedule: events.Schedule.expression(cronExpression)
    })

    rule.addTarget(new targets.LambdaFunction(lambdaFunction, {
      event: events.RuleTargetInput.fromObject(input)
    }))
  }

  /**
   * Creates a Lambda function
   * @param {Construct} scope - The scope in which to define this construct
   * @param {string} handlerPath - The path to the Lambda handler file
   * @param {string} functionName - The name of the Lambda function
   * @param {string} handlerName - The name of the handler function within the file
   * @returns {lambda.Function} The created Lambda function
   * @private
   */
  private createLambdaFunction(
    scope: Construct,
    handlerPath: string,
    functionName: string,
    handlerName: string,
    timeout: Duration,
    memorySize: number,
    additionalEnvironment: Record<string, string> = {}
  ): lambda.Function {
    const lambdaKey = `${handlerPath}::${functionName}`
    let lambdaFunction = this.lambdas[lambdaKey]
    if (!lambdaFunction) {
      const nodejsFunctionProps: NodejsFunctionProps = {
        functionName: `${this.props.prefix}-${this.props.stage}-${functionName}`,
        entry: path.join(__dirname, '../../../../serverless/src', handlerPath),
        handler: handlerName,
        runtime: NODE_LAMBDA_RUNTIME,
        timeout,
        memorySize,
        role: this.props.lambdaRole,
        depsLockFilePath: path.join(__dirname, '../../../../package-lock.json'),
        projectRoot: path.join(__dirname, '../../../..'),
        environment: {
          ...this.props.environment,
          ...additionalEnvironment
        },
        ...getDocumentDbCertificateBundling(additionalEnvironment),
        // Conditionally add VPC configuration
        ...(this.useLocalstack ? {} : {
          vpc: this.props.vpc,
          vpcSubnets: {
            subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS
          },
          securityGroups: getDocumentDbLambdaSecurityGroups({
            clientSecurityGroup: this.props.metadataCorrectionAuditClientSecurityGroup,
            environment: additionalEnvironment,
            securityGroup: this.props.securityGroup
          })
        })
      }

      lambdaFunction = new NodejsFunction(scope, `${this.props.prefix}-${functionName}`, nodejsFunctionProps)

      this.lambdas[lambdaKey] = lambdaFunction
    }

    return lambdaFunction
  }

  private createApiLambda(
    scope: Construct,
    handlerPath: string,
    functionName: string,
    handlerName: string,
    resourcePath: string,
    httpMethod: string,
    useAuthorizer: boolean = false,
    timeout: Duration = Duration.seconds(30),
    memorySize: number = 1024,
    additionalEnvironment: Record<string, string> = {}

  ) {
    const lambdaFunction = this.createLambdaFunction(
      scope,
      handlerPath,
      functionName,
      handlerName,
      timeout,
      memorySize,
      additionalEnvironment
    )

    let resource = this.props.api.root
    if (resourcePath !== '/') {
      const pathParts = resourcePath.split('/').filter((p) => p)
      pathParts.forEach((part) => {
        resource = resource.getResource(part) || resource.addResource(part)
      })
    }

    const integrationOptions: apigateway.LambdaIntegrationOptions = {
      proxy: true
    }

    let methodOptions: apigateway.MethodOptions = {}

    if (!this.useLocalstack) {
      if (useAuthorizer) {
        methodOptions = {
          authorizer: this.authorizer,
          authorizationType: apigateway.AuthorizationType.CUSTOM
        }
      }
    }

    const method = resource.addMethod(
      httpMethod,
      new apigateway.LambdaIntegration(lambdaFunction, integrationOptions),
      methodOptions
    )
    this.methods.push(method)

    // Add CORS options to this resource
    const corsOptionsMethod = this.props.apiResources.addCorsOptionsToResource(resource)
    if (corsOptionsMethod) this.methods.push(corsOptionsMethod)

    return lambdaFunction
  }

  /**
   * Retrieves all Lambda functions
   * @returns {{ [handlerPath: string]: lambda.Function }} An object containing all Lambda functions, keyed by handler path
   */
  public getAllLambdas(): { [handlerPath: string]: lambda.Function } {
    return this.lambdas
  }

  /**
   * Retrieves all API Gateway methods created by this helper.
   */
  public getAllMethods(): apigateway.Method[] {
    return this.methods
  }
}
