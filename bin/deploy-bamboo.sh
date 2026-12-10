#!/bin/bash

# Bail on unset variables, errors and trace execution
set -eux

# Deployment configuration/variables
####################################

# read in static.config.json
config="`cat static.config.json`"

# update keys for deployment
config="`jq '.application.version = $newValue' --arg newValue ${RELEASE_VERSION} <<< $config`"
config="`jq '.application.env = $newValue' --arg newValue $bamboo_STAGE_NAME <<< $config`"
config="`jq '.edl.host = $newValue' --arg newValue $bamboo_EDL_HOST <<< $config`"
config="`jq '.edl.uid = $newValue' --arg newValue $bamboo_EDL_UID <<< $config`"

# overwrite static.config.json with new values
echo $config > tmp.$$.json && mv tmp.$$.json static.config.json

# Download the current public AWS CA bundle before it is packaged with the Lambdas.
documentDbCaBundleUrl='https://truststore.pki.rds.amazonaws.com/us-east-1/us-east-1-bundle.pem'
documentDbCaBundlePath='serverless/certs/us-east-1-bundle.pem'
mkdir -p "$(dirname "$documentDbCaBundlePath")"
curl --fail --silent --show-error --location \
  "$documentDbCaBundleUrl" \
  --output "$documentDbCaBundlePath"

# Set up Docker image
#####################

cat <<EOF > .dockerignore
.DS_Store
.git
.github
.serverless
.webpack
cypress
dist
node_modules
tmp
EOF

cat <<EOF > Dockerfile
FROM node:24
COPY . /build
WORKDIR /build
RUN npm ci
EOF

dockerTag=kms-$bamboo_STAGE_NAME
stageOpts="--stage $bamboo_STAGE_NAME "

docker build -t $dockerTag .

# Convenience function to invoke `docker run` with appropriate env vars instead of baking them into image
dockerRun() {
  docker run \
        --rm \
        --env "AWS_ACCESS_KEY_ID=$bamboo_AWS_ACCESS_KEY_ID" \
        --env "AWS_SECRET_ACCESS_KEY=$bamboo_AWS_SECRET_ACCESS_KEY" \
        --env "AWS_SESSION_TOKEN=$bamboo_AWS_SESSION_TOKEN" \
        --env "STAGE_NAME=$bamboo_STAGE_NAME" \
        --env "NODE_ENV=$bamboo_STAGE_NAME" \
        --env "NODE_OPTIONS=--max_old_space_size=4096" \
        --env "SUBNET_ID_A=$bamboo_SUBNET_ID_A" \
        --env "SUBNET_ID_B=$bamboo_SUBNET_ID_B" \
        --env "SUBNET_ID_C=$bamboo_SUBNET_ID_C" \
        --env "VPC_ID=$bamboo_VPC_ID" \
        --env "RDF4J_USER_NAME=$bamboo_RDF4J_USER_NAME" \
        --env "RDF4J_PASSWORD=$bamboo_RDF4J_PASSWORD" \
        --env "RDF_MIRROR_SOURCE_ENV=${bamboo_RDF_MIRROR_SOURCE_ENV:-}" \
        --env "EDL_PASSWORD=$bamboo_EDL_PASSWORD" \
        --env "EDL_CLIENT_ID=$bamboo_EDL_CLIENT_ID" \
        --env "CMR_BASE_URL=$bamboo_CMR_BASE_URL" \
        --env "CMR_GET_TIMEOUT_MS=${bamboo_CMR_GET_TIMEOUT_MS:-25000}" \
        --env "CMR_SYSTEM_TOKEN_PARAMETER_NAME=${bamboo_CMR_SYSTEM_TOKEN_PARAMETER_NAME}" \
        --env "CMR_WRITER_TOKEN=${bamboo_CMR_WRITER_TOKEN:-}" \
        --env "CMR_WRITEBACK_PROVIDERS=${bamboo_CMR_WRITEBACK_PROVIDERS:-}" \
        --env "CMR_WRITEBACK_VALIDATE_KEYWORDS=${bamboo_CMR_WRITEBACK_VALIDATE_KEYWORDS:-false}" \
        --env "CMR_WRITEBACK_VALIDATE_UMM_C=${bamboo_CMR_WRITEBACK_VALIDATE_UMM_C:-false}" \
        --env "CMR_WRITEBACK_TIMEOUT_MS=${bamboo_CMR_WRITEBACK_TIMEOUT_MS:-25000}" \
        --env "METADATA_CORRECTION_RUNS_PER_MINUTE=${bamboo_METADATA_CORRECTION_RUNS_PER_MINUTE:-}" \
        --env "METADATA_CORRECTION_MAX_COLLECTIONS_PER_REQUEST=${bamboo_METADATA_CORRECTION_MAX_COLLECTIONS_PER_REQUEST-100}" \
        --env "METADATA_CORRECTION_SERVICE_RESERVED_CONCURRENCY=${bamboo_METADATA_CORRECTION_SERVICE_RESERVED_CONCURRENCY:-5}" \
        --env "BLOCK_PUBLISH_ON_KEYWORD_DIFF_FAILURE=${bamboo_BLOCK_PUBLISH_ON_KEYWORD_DIFF_FAILURE:-false}" \
        --env "KEYWORD_SYNC_ALARM_EMAILS=${bamboo_KEYWORD_SYNC_ALARM_EMAILS:-}" \
        --env "CORS_ORIGIN=$bamboo_CORS_ORIGIN" \
        --env "RDF4J_INSTANCE_TYPE=$bamboo_RDF4J_INSTANCE_TYPE" \
        --env "RDF4J_CONTAINER_MEMORY_LIMIT=$bamboo_RDF4J_CONTAINER_MEMORY_LIMIT" \
        --env "RDF4J_BACKUP_VAULT_NAME=${bamboo_RDF4J_BACKUP_VAULT_NAME:-}" \
        --env "RDF_BUCKET_NAME=$bamboo_RDF_BUCKET_NAME" \
        --env "EXISTING_API_ID=$bamboo_EXISTING_API_ID" \
        --env "ROOT_RESOURCE_ID=$bamboo_ROOT_RESOURCE_ID" \
        --env "LOG_LEVEL=$bamboo_LOG_LEVEL" \
        --env "KMS_REDIS_ENABLED=$bamboo_KMS_REDIS_ENABLED" \
        --env "KMS_REDIS_NODE_TYPE=$bamboo_KMS_REDIS_NODE_TYPE" \
        --env "LOG_DESTINATION_ARN=$bamboo_LOG_DESTINATION_ARN" \
    $dockerTag "$@"
}

# Execute deployment commands in Docker
#######################################

# Deploy to AWS
echo 'Deploying to AWS Resources...'
dockerRun npm run deploy-application
