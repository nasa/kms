# KMS 2.0

[![codecov](https://codecov.io/gh/nasa/mmt/graph/badge.svg?token=B8Qspgsjou)](https://codecov.io/gh/nasa/kms (https://codecov.io/gh/nasa/mmt/graph/badge.svg?token=B8Qspgsjou)%5D(https://codecov.io/gh/nasa/kms))

[![Known Vulnerabilities](https://snyk.io/test/github/nasa/kms/badge.svg)](https://snyk.io/test/github/nasa/kms (https://snyk.io/test/github/nasa/kms/badge.svg)%5D(https://snyk.io/test/github/nasa/kms))

Keyword Management System (KMS) is a application for maintaining keywords (science keywords, platforms, instruments, data centers, locations, projects, services, resolution, etc.) in the earthdata/IDN system.

## Links

## Getting Started

### Requirements

- [Node](https://nodejs.org/) (check .nvmrc for correct version)
- [nvm](https://github.com/nvm-sh/nvm) is highly recommended

### Setup

To install the necessary components, run:

```
npm install
```

### Usage

### Running local server

Prerequisites:
- Docker
- aws-sam-cli (`brew install aws-sam-cli`)

To start local server, first make sure to start LocalStack:
```
npm run localstack:start
```

By default, `start-local` enables Redis with the local container settings from `bin/env/local_env.sh`, so the normal local startup path is:
```bash
npm run redis:start
npm run documentdb:start
npm run start-local
```

The local MongoDB 8 container provides a DocumentDB-compatible metadata-correction audit store.
It listens on `localhost:27018` for host scripts and uses the shared KMS Docker network for SAM.
Starting it also creates or verifies the metadata-correction audit indexes used in AWS.
Stop it with `npm run documentdb:stop`.

If you do not need Redis for your local test, start local with Redis disabled:
```bash
REDIS_ENABLED=false npm run start-local
```

To run local server with SAM watch mode enabled
```
npm run start-local:watch
```

#### Unsupported `nodejs24.x` runtime

If local startup reports that `nodejs24.x` is unsupported, upgrade AWS SAM CLI. Local Lambdas are run by SAM, so rebuilding LocalStack will not resolve this error.

```bash
sam --version
brew update
brew upgrade aws-sam-cli
sam --version
```

After upgrading, rerun `npm run start-local`. SAM will download the Node.js 24 Lambda runtime image when it is first needed.

### Why local uses SAM and LocalStack

Local development intentionally splits responsibilities between SAM and LocalStack:

- SAM runs the API Gateway and Lambda side of KMS locally.
- LocalStack emulates AWS-managed services that SAM does not model end-to-end for this repo, especially SNS and SQS.
- RDF4J, Redis, and the MongoDB-compatible audit database remain separate local services because
  they are not modeled by SAM.

We do not run the entire application stack inside LocalStack because the existing SAM flow is simpler for day-to-day Lambda/API development, while LocalStack is most useful here for the managed messaging pieces. For keyword event processing, `npm run start-local` also starts `scripts/localstack/run_bridge.sh`, which runs `scripts/localstack/bridge.js`.

This bridge exists because `sam local start-api` does not emulate EventBridge targets or SQS event source mappings the way AWS does in deployed environments.

For bridge implementation details and extension guidance, see `scripts/localstack/README.md`

### Optional: Enable Redis cache in local SAM/LocalStack

By default, local `start-local` does not provision Redis in CDK. You can still test Redis caching by running Redis in Docker.
Local defaults are centralized in `bin/env/local_env.sh`.

1. Ensure the docker network exists:
```
npm run rdf4j:create-network
```

2. Start Redis on the same docker network used by SAM:
```
npm run redis:start
```

3. (Optional) override defaults in `bin/env/local_env.sh` or per-command, for example:
```
REDIS_ENABLED=true REDIS_HOST=kms-redis-local REDIS_PORT=6379 npm run start-local
```

4. Start local API:
```
npm run start-local
```

5. Verify cache behavior (published reads only):
- `GET /concepts?version=published`
- `GET /concepts/concept_scheme/{scheme}?version=published`

6. Check Redis cache memory usage:
```
npm run redis:memory_used
```

### Redis node types and memory (ElastiCache)

Common burstable node types for Redis/Valkey:

| Node type | Memory (GiB) |
| --- | --- |
| `cache.t4g.micro` | `0.5` |
| `cache.t4g.small` | `1.37` |
| `cache.t4g.medium` | `3.09` |
| `cache.t3.micro` | `0.5` |
| `cache.t3.small` | `1.37` |
| `cache.t3.medium` | `3.09` |

For full and latest node-family capacities (m/r/t and region support), see:
https://docs.aws.amazon.com/AmazonElastiCache/latest/dg/CacheNodes.SupportedTypes.html

To disable local Redis cache again:
```
REDIS_ENABLED=false npm run start-local
```

### Invoke cache-prime cron locally

Runs the same Lambda used by the scheduled EventBridge cache-prime target, locally via SAM.
The script re-synthesizes `cdk/cdk.out/KmsStack.template.json` each run so local Redis env settings are baked into the template.

```bash
npm run prime-cache:invoke-local
```

### Rebuild Redis cache with curl

KMS also exposes a `POST /cache/rebuild` endpoint that kicks off a full Redis cache rebuild.
This call is asynchronous:

- the API returns `202 Accepted` as soon as it successfully emits the rebuild request event
- the actual rebuild work happens in the background worker
- the worker flushes Redis, rebuilds the published concept lookup cache, rebuilds the historical
  concept lookup cache, and then primes the published API/tree response caches

Local SAM example:

```bash
curl -X POST http://127.0.0.1:3013/cache/rebuild
```

Expected response:

```json
{"message":"Redis cache rebuild initiated"}
```

Deployed environment example:

```bash
curl -X POST "$KMS_API_BASE_URL/cache/rebuild" \
  -H "Authorization: Bearer $EDL_LEVEL_5_TOKEN"
```

Notes:

- the deployed route is protected, so use a valid auth token
- a successful `202` means the rebuild was queued, not that the worker has already finished
- to verify completion, check the logs from the `rebuildRedisCache` worker Lambda
- if Redis is not configured, the background worker returns a `503` when it runs
- if `RDF_BUCKET_NAME` is missing, the background worker returns a `500` when it runs

### Redis cache namespaces and lifecycle

KMS uses Redis for two different jobs:

- published API response caching
- metadata-correction keyword lookups

Most Redis values are stored as serialized Lambda-style HTTP responses, not raw objects. A typical
cached value looks like:

```json
{
  "statusCode": 200,
  "headers": {
    "Content-Type": "application/json"
  },
  "body": "{\"uuid\":\"...\",\"fullPath\":\"...\"}"
}
```

For API response caches, `body` may instead be RDF/XML, JSON, XML, or CSV depending on the route.

#### Key families

##### Published API response caching

| Key family | Example key | Purpose | Typical body shape | Written by | Cleared when |
| --- | --- | --- | --- | --- | --- |
| `kms:concept:<version>:...` | `kms:concept:published:/concept/id/{conceptid}:/concept/id/123:rdf:123::::` | Published `/concept` response cache | Full Lambda response for one concept | `getConcept` | Cleared by `primeConceptsCache` when the published version marker changes |
| `kms:concepts:<version>:...` | `kms:concepts:published:/concepts:/concepts:::1:2000:json` | Published `/concepts` list/search response cache | Full Lambda response for one concepts/list request | `getConcepts` | Cleared by `primeConceptsCache` when the published version marker changes |
| `kms:tree:<version>:...` | `kms:tree:published:instruments:` | Published `/tree` response cache | Full Lambda response for one tree request | `getKeywordsTree` | Cleared by `primeConceptsCache` when the published version marker changes |
| `kms:concepts:published:version` | `kms:concepts:published:version` | Version marker used to decide whether published response caches need rewarming | Plain string: `<versionName>|<publishDate>` | `primeConceptsCache` | Rewritten on each successful cache-prime run; also falls under the `kms:concepts:*` clear sweep |

##### Metadata correction

| Key family | Example key | Purpose | Typical body shape | Written by | Cleared when |
| --- | --- | --- | --- | --- | --- |
| `kms:<scheme>:historical_concept:full_path:<encoded>` | `kms:sciencekeywords:historical_concept:full_path:earth%20science%20%3E%20atmosphere%20%3E%20aerosols` | Historical lookup for path-based schemes during metadata correction | `{"uuid","fullPath"}` wrapped in a cached HTTP response | `buildHistoricalConceptCache` | Not cleared during normal publish; updated only when a new historical version is processed |
| `kms:<scheme>:historical_concept:short_name:<encoded>` | `kms:platforms:historical_concept:short_name:aqua` | Historical lookup for short-name schemes during metadata correction | `{"uuid","fullPath","longName?"}` wrapped in a cached HTTP response | `buildHistoricalConceptCache` | Not cleared during normal publish; updated only when a new historical version is processed |
| `kms:historical_concept:versions:built:v1` | `kms:historical_concept:versions:built:v1` | Redis set of immutable historical version directories already processed from S3 | Redis set members like `3.19.22` | `buildHistoricalConceptCache` | Not cleared during normal publish; clear manually or bump the marker version in code to force a rebuild |
| `kms:<scheme>:published_concept:full_path:<encoded>` | `kms:sciencekeywords:published_concept:full_path:earth%20science%20%3E%20atmosphere%20%3E%20aerosols` | Current published validity lookup for path-based schemes | `{"uuid","fullPath"}` wrapped in a cached HTTP response | `primePublishedConceptCacheFromCsv` | Cleared per scheme immediately before that scheme is rewritten |
| `kms:<scheme>:published_concept:short_name:<encoded>` | `kms:platforms:published_concept:short_name:aqua` | Current published validity lookup for short-name schemes | `{"uuid","fullPath","longName?"}` wrapped in a cached HTTP response | `primePublishedConceptCacheFromCsv` | Cleared per scheme immediately before that scheme is rewritten |
| `kms:<scheme>:published_concept:uuid:<uuid>` | `kms:platforms:published_concept:uuid:ea7fd15d-190d-43f3-bdd3-75f5d88dc3f8` | Current published UUID-to-path lookup for metadata correction replacement resolution | Same body as the matching published full-path/short-name lookup | `primePublishedConceptCacheFromCsv` | Cleared per scheme immediately before that scheme is rewritten |

#### Important behavior

- Draft API response cache keys are intentionally skipped.
  Reads and writes through `getCachedJsonResponse` / `setCachedJsonResponse` do not populate the
  shared Redis response cache for `version=draft`.

- `primeConceptsCache` only manages published API response caches.
  When the published version marker changes, it clears:
  - `kms:concepts:*`
  - `kms:concept:*`
  - `kms:tree:*`

- `primePublishedConceptCacheFromCsv` manages the current published metadata-correction lookups.
  Before writing one scheme, it clears only:
  - `kms:<normalized-scheme>:published_concept:*`

- `buildHistoricalConceptCache` is intentionally incremental.
  Historical S3 version directories are treated as immutable. Once a version is fully written to
  Redis, its version name is added to `kms:historical_concept:versions:built:v1` and future runs
  skip it.

- Scheme names are normalized in Redis key namespaces.
  In particular, `granuledataformat` uses the `dataformat` namespace so both names resolve to the
  same lookup keys.

- Some callers intentionally bypass the published response cache.
  For example, publisher-owned reads can pass `bypassCache=true` so publish-time CSV export reads
  come from the source of truth instead of a stale published `/concepts` cache entry.

## Local Testing

To run the test suite, run:

```
npm run test
```

### Metadata correction smoke test

To run the local DIF10 metadata-correction smoke flow against the checked-in fixture:

```bash
npx vite-node --config vite.config.js scripts/local/run_metadata_correction_dif10_smoke.mjs
```

This:

- loads `scripts/local/fixtures/metadata_correction_service.dif10.example.json`
- applies the corrections locally through the DIF10 delegate
- writes the corrected XML to `tmp/metadata_correction_dif10_smoke_output.xml`

The final writeback step is still stubbed, so this is a local mutation/integration check rather
than a live CMR ingest test.

## XML Metadata Path Editor

`serverless/src/shared/XmlMetadataPathEditor.js` is the shared XML mutation engine used by XML-native metadata delegates. It exists so we can make targeted keyword updates against a DOM instead of converting the whole XML document into a generic JavaScript object and rebuilding it from scratch. The first consumer is DIF10 through `serverless/src/shared/dif10DomEditor.js`, but the editor is intentionally format-agnostic so later XML formats can reuse the same matching and mutation primitives.

At a high level, the flow is:

1. A delegate creates an editor from the raw XML payload.
2. A format-specific config chooses the right update mode for a scheme.
3. The editor uses XPath to find candidate XML nodes.
4. It matches the current XML content against the incoming normalized `oldKeywordObject`.
5. It applies a targeted `replace` or `delete`.
6. The delegate serializes the DOM back to XML once at the end.

Internally, the correction flow is now object-first:

- `redisPathStore.js` owns canonical keyword object <-> path conversion rules and Redis lookup
  key construction
- XML and UMM delegates work from `oldKeywordObject` / `newKeywordObject`
- joined `oldKeywordPath` / `newKeywordPath` strings are now primarily boundary values for Redis,
  logs, and audit documents

The important distinction is:

- `oldKeywordObject` is the current value we expect to find in the metadata
- `newKeywordObject` is the replacement value we want to write back
- delete-style corrections usually match on `oldKeywordObject` and remove the target node without
  needing `newKeywordObject`

### Reading An Existing Config

If you are trying to understand a config file like `serverless/src/shared/dif10DomEditor.js`, the easiest way to read it is from the outside in:

1. Start with the wrapper:
   - `blockScheme(...)`: repeated XML blocks such as `Science_Keywords`, `Location`, `Platform`, or `Organization`
   - `leafScheme(...)`: simple text nodes where the whole node value is the keyword
   - `scalarScheme(...)`: one-off root fields such as `Product_Level_Id`
2. Look at `nodeXPath`:
   - this tells you which XML nodes are candidates for the correction
3. Look at `find`:
   - `fieldPaths` says which XML fields are read from the candidate node
   - `valueKeys` says which `oldKeywordObject` keys those XML values are compared against
   - `find` is always about matching the current XML content to the correction's old/current value
4. Look at `replace`:
   - each entry says which XML field gets written
   - `sequentialValueReplace(...)` is the compact “XML field order on the left, keyword-object key order on the right” helper
   - `source.type: 'value'` means “take this value from `newKeywordObject`”
   - `source.type: 'param'` means “take this value from another correction property such as `newLongName`”
   - `source.type: 'computed'` uses a function that can consult the correction and the matched XML node
5. Look for cleanup hooks:
   - `removeNodeIfEmptyAfterReplace` removes the matched block if a replace clears all of its child fields
   - `removeEmptyParent` prunes an otherwise-empty parent container after a leaf delete
   - `afterReplace` and `afterDelete` are only for small format-specific cleanup steps after the main write/remove operation

Example, simplified from the DIF10 `platforms` config:

```js
platforms: blockScheme({
  nodeXPath: '//DIF/Platform',
  find: {
    fieldPaths: ['Short_Name'],
    valueKeys: ['ShortName']
  },
  replace: [
    {
      fieldPath: 'Type',
      source: { type: 'computed', getValue: resolvePlatformType }
    },
    {
      fieldPath: 'Short_Name',
      source: { type: 'value', key: 'ShortName' }
    },
    {
      fieldPath: 'Long_Name',
      condition: existingField('Long_Name'),
      source: { type: 'param', key: 'newLongName' }
    }
  ],
  afterReplace: ensurePlatformTypeFirst
})
```

That reads as:

- search all `<Platform>` nodes
- match the current `Short_Name` against `oldKeywordObject.ShortName`. For replacements, try the platform at the UMM index first so two platforms with the same name can be corrected independently. If the index is missing, out of range or points to a different name, search by short name as usual.
- on replace, write:
  - a schema-supported platform type into `<Type>` before `<Short_Name>`
  - `newKeywordObject.ShortName` into `<Short_Name>`
  - `newLongName` into an existing `<Long_Name>`, removing it when the replacement is empty or omitted

DIF10 restricts platform types to [PlatformTypeEnum](https://github.com/nasa/Common-Metadata-Repository/blob/b76199c548f3a1d95a968791cef55fafbb150b7b/umm-spec-lib/resources/xml-schemas/dif10/UmmCommon_1.2.xsd#L137-L161).
The editor uses the published category only when it matches an allowed type, ignoring case and
surrounding whitespace. Otherwise it keeps the collection's existing type, including `Not provided`.
For example, changing `SHIPS` to `Ships` leaves `In Situ Ocean-based Platforms` in place because
`Vessels` isn't a DIF10 type. The editor uses the schema's exact capitalization in either case.
If neither value resolves, the correction fails before writeback and the audit identifies the platform.

### Writing A New Config For Another XML Format

If you are creating a new format-specific config, treat `XmlMetadataPathEditor` as the reusable engine and keep the new file as a thin mapping layer.

Recommended approach:

1. Create a small format adapter file, similar to `dif10DomEditor.js`.
2. Keep matching object-based:
   - prefer matching by the current XML value compared to `oldKeywordObject`
   - do not rely on mutable positional indices inside the source XML
3. Choose the simplest update mode that fits:
   - repeated block: `blockScheme`
   - single text node: `leafScheme`
   - root scalar field: `scalarScheme`
4. Define `find.fieldPaths` in the XML order you want to read and `find.valueKeys` in the `oldKeywordObject` order you want to compare.
5. Define `replace` so each XML field clearly states where its new value comes from:
   - a `newKeywordObject` value
   - or a named correction parameter such as `newLongName`
6. Keep delete behavior conservative:
   - remove only the XML node that truly represents the controlled keyword value
   - avoid broader container deletes unless the format requires it
7. Add strong tests with the new config:
   - successful replace
   - successful delete
   - missing target is a no-op
   - optional field behavior
   - no-op preservation where unrelated XML content remains intact

Good rule of thumb:

- put reusable DOM/XPath behavior in `XmlMetadataPathEditor`
- put format-specific field mappings in the format adapter
- keep delegates thin, so adding the next XML format mostly means writing config and tests rather than building another XML engine

## Metadata Correction Service Contract

`serverless/src/metadataCorrectionService/handler.js` expects a collection-scoped correction request:

- `collectionConceptId`
- optional `keywordEvent`

When `keywordEvent` is present, it is now normalized into object form before it reaches the
service flow. In practice the useful event fields are:

- `eventType`
- `scheme`
- `uuid`
- `oldKeywordObject`
- `newKeywordObject`
- `timestamp`

The service then:

1. fetches the collection UMM/native metadata details from CMR
2. validates the collection against the published Redis cache
3. extracts invalid keyword values from UMM-C and normalizes them into keyword objects
4. resolves concrete corrections through `redisPathStore`, which converts keyword objects into the canonical Redis lookup keys
5. fetches the raw native metadata payload
6. invokes the native-format delegate
7. calls `serverless/src/shared/writeCorrectedMetadataToCmr.js`

`keywordEvent` is now optional and is used only as extra delete proof. Without delete-specific
event context, unresolved cache lookups are skipped rather than inferred as delete actions. At the
moment, runtime native-format support remains limited to `DIF10`.

Resolved corrections are also object-first now:

- `oldKeywordObject`
- `newKeywordObject`
- scheme-specific extras such as `newLongName`

Audit logging still derives `oldKeywordPath` / `newKeywordPath` strings for readability, but the
runtime correction and delegate flow works from normalized keyword objects.

Each collection-correction run is stored as one audit document. Its `statusHistory` records the
`checked`, `pending`, and terminal `applied` or `failed` transitions. The audit document also
links to the current CMR collection record, records the prior and resulting CMR revision IDs, and
stores a bounded unified diff between the original native metadata and the corrected writeback
payload.
When a publisher event finds no matching collections, the listener stores a no-op audit document
with the published KMS version, original keyword change, `collectionCount: 0`, and a
`no-collections-found` outcome. This keeps published-version audit queries complete without
changing the existing per-collection audit workflow.
The audit API is:

- `GET /metadata_correction_audit` for newest-first, token-paginated audit searches. Supported
  filters include collection, provider, keyword UUID, action, scheme, status, native format,
  source, and date range. Supplied actions and schemes must be recognized KMS values, limits must
  be integers from 1 through 250, and `startDate` must not be after `endDate`. List results contain
  compact collection, status, and old-to-new keyword path summaries. Add `?includeDiff=true` to
  include each available native-metadata diff in the list results.
  Use `providerId=SCIOPS` for one provider or `providerId=SCIOPS,EDF_DEV01` for a list.
  Provider IDs are trimmed, case-normalized, and matched exactly; `ALL` is not a wildcard.
  Filters use the stored provider ID directly. Collection audits derive it from the concept ID
  when CMR metadata is unavailable; workflow records with no collection have no provider.
- `GET /metadata_correction_audit/published` for audit documents across all published KMS
  versions, or `GET /metadata_correction_audit/published/{versionName}` for one published version.
  These are the official published-version reporting endpoints and use the same pagination and
  response formats and provider filter as the general audit search.
- `GET /metadata_correction_audit/{runId}` for the complete audit document. Add
  `?includeDiff=true` when the native-metadata diff is needed; it is omitted by default to keep
  routine responses small.
- Add `?format=html` to either endpoint for a self-contained browser view. The list is a compact
  status and keyword-change summary with links to each run; add `&includeDiff=true` if list-level
  native diffs are needed. The detail view includes run context, lifecycle history, diagnostics,
  and the colored side-by-side native metadata diff. HTML lists default to 10 records per page.
  Both the audit search and published reports include a provider filter in the HTML view.

Publisher events carry the published KMS version through the queue into this document. Manual
correction endpoints look up the current published version before starting the run, so the
metadata-correction consumer and audit API do not query RDF4J.

### CMR Keyword Cache Refresh On Publish

After publishing the vocabulary and preparing KMS's published/historical caches, the publisher
clears cached published concepts/CSV API responses so CMR cannot fetch the previous version.
It maps changed schemes to CMR scheme names and makes one synchronous, authenticated POST to
`${CMR_BASE_URL}/bootstrap/caches/refresh/kms?concept_scheme=<comma-separated-CMR-schemes>`.
The refresh uses the same CMR base URL as other CMR requests. The system token comes from
`CMR_SYSTEM_TOKEN_PARAMETER_NAME` and must have CMR ingest-management update permission.

Only HTTP 200 confirms completion. A refresh error or timeout leaves the KMS version published,
returns `partial_success`, and prevents the entire batch of SNS keyword events from being sent.
A `cmr-keyword-refresh-failed` workflow audit records the version, requested CMR schemes, blocked
event count, and available request/error details. A timeout means refresh completion is unknown.
No blocked event payloads are saved to S3 and nothing is automatically retried or replayed.
Other archival exports and KMS API cache priming continue independently.

The refresh deadline is set to 120 seconds in the refresh function and is shortened
when necessary to reserve 30 seconds of the publisher Lambda's remaining time for auditing.
Publishes without changes to CMR-cached schemes do not request a full CMR refresh.
The existing validation settings and defaults are unchanged. Set
`bamboo_CMR_WRITEBACK_VALIDATE_KEYWORDS=true` to enable keyword validation after verifying
the refresh route in the target environment. Operators can still override it; refresh failures
never change the setting automatically. UMM-C validation remains separately configurable.

Deployed Lambdas use the public AWS `us-east-1` CA bundle to validate DocumentDB TLS connections.
The Bamboo deployment downloads the current bundle from the
[AWS certificate trust store](https://truststore.pki.rds.amazonaws.com/us-east-1/us-east-1-bundle.pem)
before building the deployment image. For an AWS deployment outside Bamboo, download it manually:

```bash
curl --fail --location \
  https://truststore.pki.rds.amazonaws.com/us-east-1/us-east-1-bundle.pem \
  --output serverless/certs/us-east-1-bundle.pem
```

AWS documents the CA-bundle download requirement in
[Connecting programmatically to Amazon DocumentDB](https://docs.aws.amazon.com/documentdb/latest/developerguide/connect_programmatically.html).
That example uses the global bundle; KMS uses the equivalent regional bundle listed for
US East (N. Virginia) in the
[AWS regional certificate bundle table](https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/UsingWithRDS.SSL.html).

### Database Migrations

The audit deployment initializer calls `serverless/src/shared/migrations/runMigrations.js` after
creating indexes. That script directly calls each migration function in order. Each migration
has a document in the separate `migrations` collection in the
same database, keyed by its stable migration ID. Documents record `running`, `completed`, or
`failed` status, attempt count, timestamps, completion statistics, and failure details.
The collection is reusable for future database migrations and is not included in audit reports.

`2026-10-29-backfill-audit-provider-ids` fills missing, null, or empty audit `providerId` values
from valid collection concept IDs in batches of 500. It preserves existing providers and does not change
audit timestamps, history, or other fields. Unparseable IDs are skipped. New collection audits
store the provider ID at write time, including early failures, so queries need no suffix fallback.

Completed migrations are skipped on later deployments. Caught failures are recorded and fail
deployment; a later deployment can resume safely, including work interrupted by a hard timeout.
To add a migration, add another direct function call in `runMigrations.js` and bump the
`MigrationsVersion` property in `MetadataCorrectionAuditStack.ts` (currently `2026-10-29`).
That property triggers initialization even when indexes are unchanged. Each function checks
and updates its own status using a stable, dated ID. Do not reuse or edit an existing migration ID
to force a rerun, and avoid concurrent manual initializer invocations.

### Audit Provider Filter Smoke Test

With Docker running, AWS CLI and `zip` available, and project dependencies installed:

```bash
npx vite-node --config vite.config.js scripts/local/run_metadata_correction_audit_provider_filter_smoke.mjs
```

This creates isolated LocalStack API Gateway/Lambda and MongoDB containers. It bundles the
audit and deployment-initializer handlers with the production Node runtime and CSS loader settings,
seeds audits through the real persistence functions, and exercises all four audit routes over HTTP. Checks
cover single/list providers, write-time provider derivation, exact matching, combined filters, pagination,
HTML form submission and hidden filters, detail links, and error responses.
It also verifies that deployment backfills legacy providers, preserves unrelated audit fields,
records completion in `migrations`, and skips completed migrations on the next deployment.
The completed migration document is saved as `migration-status.json` in the output directory.

Results, HTML previews, and container logs are written to
`tmp/metadata-correction-audit-provider-filter-smoke/`. Disposable resources are removed after
the run; existing local services and deployed AWS resources are not used. MongoDB stands in for
DocumentDB, so this does not verify AWS VPC/TLS/IAM enforcement or the publish/consumer flow.
Optional image overrides are `SMOKE_LOCALSTACK_IMAGE`, `SMOKE_MONGO_IMAGE`, and
`SMOKE_LAMBDA_RUNTIME_IMAGE`.

## Setting up the RDF Database for local development
In order to run KMS locally, you first need to setup a RDF database.
### Prerequisites
RDF4J local defaults are in `bin/env/local_env.sh`.
If needed, override per command (for example: `RDF4J_USER_NAME=... RDF4J_PASSWORD=... npm run rdf4j:setup`).
### Building and Running the RDF Database
#### Build the docker image
```
npm run rdf4j:build
```
#### Create a docker network
```
npm run rdf4j:create-network
```
#### Run the docker image
```
npm run rdf4j:start
```
#### Pull latest concepts RDF files from CMR
```
npm run rdf4j:pull
```
#### Setup and load data into the RDF database
```
npm run rdf4j:setup
```

### At any time, you can stop the RDF database by issuing:
```
npm run rdf4j:stop
```

# Deployments
## Deploying KMS Application to AWS
### Prerequisites
#### Copy your AWS credentials and set these up as env variables
```
export RELEASE_VERSION=[app release version]
export bamboo_STAGE_NAME=[sit|uat|prod]
export bamboo_AWS_ACCESS_KEY_ID=${AWS_ACCESS_KEY_ID}
export bamboo_AWS_SECRET_ACCESS_KEY=${AWS_SECRET_ACCESS_KEY}
export bamboo_AWS_SESSION_TOKEN=${AWS_SESSION_TOKEN}
export bamboo_SUBNET_ID_A={subnet #1}
export bamboo_SUBNET_ID_B={subnet #2}
export bamboo_SUBNET_ID_C={subnet #3}
export bamboo_VPC_ID={your vpc id}
export bamboo_RDF4J_USER_NAME=[your rdfdb user name]
export bamboo_RDF4J_PASSWORD=[your rdfdb password]
export bamboo_RDF_MIRROR_SOURCE_ENV=[optional sit|uat|prod source for RDF mirroring]
export bamboo_EDL_HOST=[edl host name]
export bamboo_EDL_UID=[edl user id]
export bamboo_EDL_PASSWORD=[edl password]
export bamboo_EDL_CLIENT_ID=[edl oauth client id]
export bamboo_CMR_BASE_URL=[cmr base url]
export bamboo_CMR_GET_TIMEOUT_MS=[optional per-GET timeout in milliseconds; defaults to 25000]
export bamboo_CMR_SYSTEM_TOKEN_PARAMETER_NAME=[optional SSM parameter containing the CMR system token]
export bamboo_CMR_WRITER_TOKEN=[optional complete bearer authorization value used as fallback]
export bamboo_CMR_WRITEBACK_PROVIDERS=[optional provider id, comma-separated list, or ALL]
export bamboo_CMR_WRITEBACK_VALIDATE_KEYWORDS=[true|false; defaults to false]
export bamboo_CMR_WRITEBACK_VALIDATE_UMM_C=[true|false; defaults to false]
export bamboo_CMR_WRITEBACK_TIMEOUT_MS=[optional timeout in milliseconds; defaults to 25000]
export bamboo_METADATA_CORRECTION_RUNS_PER_MINUTE=[optional positive integer correction run rate]
export bamboo_METADATA_CORRECTION_MAX_COLLECTIONS_PER_REQUEST=[optional positive integer manual batch limit; defaults to 100]
export bamboo_METADATA_CORRECTION_SERVICE_RESERVED_CONCURRENCY=[optional; defaults to 5]
export bamboo_CORS_ORIGIN=[comma separated list of cors origins]
export bamboo_RDF4J_CONTAINER_MEMORY_LIMIT=[7168 for sit|uat, 14336 for prod]
export bamboo_RDF4J_INSTANCE_TYPE=["M5.LARGE" for sit|uat, "R5.LARGE" for prod]
export bamboo_RDF4J_BACKUP_VAULT_NAME=[optional existing vault name to import]
export bamboo_RDF_BUCKET_NAME=[name of bucket for storing archived versions]
export bamboo_EXISTING_API_ID=[api id if deploying this into an existing api gateway]
export bamboo_ROOT_RESOURCE_ID=[see CDK_MIGRATION.md for how to determine]
export bamboo_LOG_LEVEL=[INFO|DEBUG|WARN|ERROR]
export bamboo_KMS_REDIS_ENABLED=[true|false]
export bamboo_KMS_REDIS_NODE_TYPE=[for example cache.t3.micro]
```
Notes:
- `bamboo_CMR_BASE_URL` is required. KMS no longer falls back to `https://cmr.earthdata.nasa.gov` during deploy or synth.
- Confirm `${bamboo_CMR_BASE_URL}/bootstrap/caches/refresh/kms` is reachable by the publisher.
- `bamboo_CMR_GET_TIMEOUT_MS` bounds each CMR GET, including reading the response body.
  It defaults to 25000 milliseconds; caught failures are audited without retrying by the
  keyword-event listener and metadata-correction worker.
- When configured, `bamboo_CMR_SYSTEM_TOKEN_PARAMETER_NAME` is the primary source for the CMR
  authorization value. `bamboo_CMR_WRITER_TOKEN` is used only as a fallback and must include the
  `Bearer` prefix.
- Set `bamboo_RDF_MIRROR_SOURCE_ENV` to `sit`, `uat`, or `prod` to enable the nightly published
  and draft RDF mirror from that environment. Leave it empty to disable automatic imports; an
  authenticated `POST /rdf/mirror` can also run the configured mirror manually.
- Leave `bamboo_CMR_WRITEBACK_PROVIDERS` empty to disable provider rollout for CMR writeback.
- Set `bamboo_CMR_WRITEBACK_VALIDATE_KEYWORDS=true` in Bamboo to enable keyword validation
  once CMR refresh is verified. The existing default remains `false`, and the override remains
  available. No code change or refresh failure automatically changes this setting.
- Set `bamboo_CMR_WRITEBACK_VALIDATE_UMM_C=true` to enable the separate UMM-C validation check.
- `bamboo_CMR_WRITEBACK_TIMEOUT_MS` is capped at 45000 milliseconds so stalled writebacks
  leave time for failure auditing rather than consuming the worker's full processing budget.
- Setting `bamboo_METADATA_CORRECTION_RUNS_PER_MINUTE` enables queue pacing and forces the
  metadata-correction worker concurrency to `1`. When it is unset, pacing is disabled and
  `bamboo_METADATA_CORRECTION_SERVICE_RESERVED_CONCURRENCY` controls concurrency.
- `bamboo_METADATA_CORRECTION_MAX_COLLECTIONS_PER_REQUEST` limits the submitted array length
  for manual `POST /metadata_correction` requests, including duplicates, and defaults to 100.
  Over-limit requests return HTTP 400 with the limit and submitted count without queuing any
  work. Invalid configured values (including an explicitly empty value) fail CDK synthesis.
  This does not limit publish-triggered
  discovery or the single-collection synchronous endpoint.
- If you are not deploying into an existing API Gateway, set `bamboo_EXISTING_API_ID` and `bamboo_ROOT_RESOURCE_ID` to empty strings.
- If `bamboo_RDF4J_BACKUP_VAULT_NAME` is set, `SnapshotStack` imports that existing backup vault. This is useful when `rdf4jSnapshotStack` is being recreated after an RDF4J recovery event and you need the new stack to reuse an existing vault instead of trying to create the same vault name again.
- If `bamboo_RDF4J_BACKUP_VAULT_NAME` is not set, `SnapshotStack` creates the default `rdf4j-backup-vault`.

#### Refresh RDF4J AMI / ASG

Use this when the RDF4J EC2 instance needs a refresh, for example after an AMI update or when
we want to replace the current instance cleanly. The normal operational path for that has been to
run this script. In practice, if the EC2 AMIs are on a 90-day refresh cadence, this is the step
we use to roll RDF4J onto the refreshed instance.

1. In `cloud.earthdata.nasa.gov`, generate short-term AWS credentials for the target account.
2. Paste those credentials into the same terminal where you will run the refresh:

   ```bash
   export AWS_ACCESS_KEY_ID=[temporary access key id]
   export AWS_SECRET_ACCESS_KEY=[temporary secret access key]
   export AWS_SESSION_TOKEN=[temporary session token]
   ```

3. Run the refresh script:

   ```bash
   ./bin/refresh_asg.sh
   ```

This script fully drains the RDF4J Auto Scaling Group to `0`, waits for the old instance to
terminate, and then brings the group back to `1` so a fresh EC2 instance comes up and ECS
stabilizes.

#### Deploy KMS Application
```
./bin/deploy-bamboo.sh
```

### Recover a Deleted RDF4J EBS Volume

Use this flow when the RDF4J EBS volume has been deleted and you want to bring KMS/RDF4J back up
with a new empty CDK-managed volume.

1. Scale the RDF4J Auto Scaling Group down to `0` before deleting the stacks, so the running EC2 instance and ECS capacity do not block stack deletion:

   ```bash
   ./bin/scale_asg_down.sh
   ```

2. Delete the CloudFormation stacks (`rdf4jEcsStack`, `rdf4jEbsStack`, `rdf4jSnapshotStack`) via the AWS Console.
   CloudFormation often struggles to cleanly delete complex ECS clusters, Auto Scaling Groups, and Capacity Providers. If the stack deletion hangs or fails, manually remove the blocking resources in the AWS Console first:
   - **ECS Service & Tasks**: Go to ECS -> Clusters -> `rdf4jEcs`. Stop any running tasks. Under the Services tab, set the `rdf4jService` desired tasks to `0` and delete the service.
   - **Auto Scaling Group**: Go to EC2 -> Auto Scaling Groups. Find `rdf4jAutoScalingGroup`, set all capacities (Min/Max/Desired) to `0`, and delete it.
   - **Capacity Provider**: If CloudFormation throws a `ResourceInUseException`, you may need to manually delete the capacity provider from the ECS cluster.
   - **ECS Cluster**: Once the service and capacity providers are removed, you may also need to manually delete the `rdf4jEcs` cluster itself.
   - **Force Delete**: Go back to CloudFormation and click **Delete** on the failed stack again. A prompt will appear allowing you to "Retain" the failed resources. Check the boxes for the stubborn resources and click Delete to successfully clear the stack state.

3. Redeploy via Bamboo. CDK will recreate `rdf4jEbsStack` with a new blank RDF4J volume and bring
   RDF4J back up with an empty database.

### Restore Old RDF4J Data Later

AWS does not restore an EBS snapshot into an existing volume in place. The supported AWS flow is:

- restore the snapshot to a new EBS volume
- then either attach that restored volume separately and copy the data you need, or manually replace the current volume out of band

If you need to create that restored volume later, use this flow:

1. Set your AWS restore context and find where your current RDF4J instance is running:

   ```bash
   export AWS_PROFILE=[your aws profile]
   export AWS_REGION=${AWS_REGION:-us-east-1}
   export VAULT_NAME=${bamboo_RDF4J_BACKUP_VAULT_NAME:-rdf4j-backup-vault}

   # Dynamically find the running instance ID and its Availability Zone
   export INSTANCE_ID=$(aws ec2 describe-instances --region "$AWS_REGION" --filters "Name=tag:aws:autoscaling:groupName,Values=*rdf4jAutoScalingGroup*" "Name=instance-state-name,Values=running" --query 'Reservations[*].Instances[*].InstanceId' --output text)
   export RESTORE_AZ=$(aws ec2 describe-instances --region "$AWS_REGION" --instance-ids "$INSTANCE_ID" --query 'Reservations[*].Instances[*].Placement.AvailabilityZone' --output text)

   echo "Target Instance: $INSTANCE_ID in Zone: $RESTORE_AZ"
   ```

2. List the available EBS recovery points in the backup vault:

   ```bash
   aws backup list-recovery-points-by-backup-vault \
     --backup-vault-name "$VAULT_NAME" \
     --by-resource-type EBS \
     --query 'sort_by(RecoveryPoints,&CreationDate)[].{Created:CreationDate,RecoveryPointArn:RecoveryPointArn,Status:Status,SourceVolumeArn:ResourceArn}' \
     --output table
   ```

3. Capture the latest recovery point ARN and extract the snapshot ID:

   ```bash
   RECOVERY_POINT_ARN=$(aws backup list-recovery-points-by-backup-vault \
     --backup-vault-name "$VAULT_NAME" \
     --by-resource-type EBS \
     --query 'sort_by(RecoveryPoints,&CreationDate)[-1].RecoveryPointArn' \
     --output text)

   SNAPSHOT_ID=$(echo "$RECOVERY_POINT_ARN" | awk -F'/' '{print $2}')

   echo "Recovery Point ARN: $RECOVERY_POINT_ARN"
   echo "Snapshot ID: $SNAPSHOT_ID"
   ```

4. Restore the snapshot to a new EBS volume in `$RESTORE_AZ`:

   ```bash
   VOLUME_ID=$(aws ec2 create-volume \
     --availability-zone "$RESTORE_AZ" \
     --snapshot-id "$SNAPSHOT_ID" \
     --volume-type gp3 \
     --region "$AWS_REGION" \
     --query 'VolumeId' \
     --output text)

   echo "New Volume ID: $VOLUME_ID"
   ```

5. Verify the restored volume is available:

   ```bash
   aws ec2 describe-volumes \
     --volume-ids "$VOLUME_ID" \
     --region "$AWS_REGION" \
     --query 'Volumes[0].State' \
     --output text
   ```

6. To copy the restored data into the current CDK-managed RDF4J volume using Session Manager:
   1. Attach the restored volume to the running RDF4J EC2 instance from your local shell:

      ```bash
      export INSTANCE_ID=[running rdf4j ec2 instance id]

      aws ec2 attach-volume \
        --volume-id "$VOLUME_ID" \
        --instance-id "$INSTANCE_ID" \
        --device /dev/sdg \
        --region "$AWS_REGION"
      ```

   2. Connect to the instance with AWS Systems Manager Session Manager.

   3. On the instance, identify the restored device and mount it read-only at a temporary path.
      On Nitro instances, the volume may appear as `/dev/nvme...` instead of `/dev/sdg`, so use
      `lsblk -f` to find the unmounted filesystem device first:

      ```bash
      lsblk -f

      sudo mkdir -p /mnt/rdf4j-restore
      sudo mount -o ro [restored-device-from-lsblk] /mnt/rdf4j-restore
      ```

   4. Stop the running RDF4J container before copying data into `/mnt/rdf4j-data`:

      ```bash
      sudo docker ps -q | xargs -r sudo docker stop
      ```

   5. Install `rsync` if missing, then copy the restored data into the current CDK-managed RDF4J volume:

      ```bash
      sudo yum install -y rsync
      sudo rsync -aHAX --delete /mnt/rdf4j-restore/ /mnt/rdf4j-data/
      sudo chown -R 1000:1000 /mnt/rdf4j-data
      ```

   6. Remove stale lock and transaction files that may have been captured in the snapshot:

      ```bash
      sudo find /mnt/rdf4j-data -name "lock" -type f -delete
      sudo find /mnt/rdf4j-data -name "extx" -type f -delete
      sudo find /mnt/rdf4j-data -name "*.txn" -type f -delete
      sudo find /mnt/rdf4j-data -name "write.lock" -type f -delete
      ```

   7. Unmount the temporary restored volume and restart the EC2 instance to cleanly rebuild the ECS networking containers:

      ```bash
      sudo umount /mnt/rdf4j-restore
      sudo reboot
      ```

      _(Note: It may take 3-5 minutes for the instance to reboot and the API to become healthy. If the API consistently returns `Failed to fetch RDF4J status`, go to the AWS ECS Console -> select your service -> click **Update** -> check **Force new deployment** to force ECS to cycle the task)._

   8. Optional verification:

      ```bash
      mount | grep rdf4j
      sudo docker ps
      sudo docker logs --tail 100 $(sudo docker ps -q)
      ```

   9. Clean up the temporary restored volume from your local shell:
      ```bash
      aws ec2 detach-volume --volume-id "$VOLUME_ID"
      sleep 10
      aws ec2 delete-volume --volume-id "$VOLUME_ID"
      ```

7. Alternative: manually replace the current volume out of band using AWS’s documented snapshot
   replacement flow.

AWS references:

- `https://docs.aws.amazon.com/aws-backup/latest/devguide/restoring-ebs.html`
- `https://docs.aws.amazon.com/ebs/latest/userguide/ebs-restoring-volume.html`

### Troubleshooting: RDF4J 500 Errors After Restoring Snapshot Data

If you manually restore snapshot data and your API returns `500 Unable to get statements` or
`SailException` errors, the AWS Backup snapshot likely captured the database in a "dirty" state
(mid-transaction).

To fix this without losing data, you must clear the stale lock files left behind by the snapshot:

1. Connect to the running EC2 instance via AWS Systems Manager (Session Manager).
2. Run the following commands to safely remove the stale transaction logs and lock files:
   ```bash
   sudo find /mnt/rdf4j-data -name "lock" -type f -delete
   sudo find /mnt/rdf4j-data -name "extx" -type f -delete
   sudo find /mnt/rdf4j-data -name "*.txn" -type f -delete
   sudo find /mnt/rdf4j-data -name "write.lock" -type f -delete
   ```
3. Restart the Docker container so Tomcat/RDF4J cleanly rebuilds its indexes in memory:
   ```bash
   sudo docker restart $(sudo docker ps -q)
   ```
