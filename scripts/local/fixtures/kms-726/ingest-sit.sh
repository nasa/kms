#!/usr/bin/env bash
# REQUIRED HEADER: set your full SIT Authorization value here, or export it before running.
# Example for an EDL bearer token: CMR_AUTHORIZATION='Bearer YOUR_SIT_TOKEN'
# For Launchpad, use the token value in the form accepted by your usual CMR workflow.
CMR_AUTHORIZATION="${CMR_AUTHORIZATION:-}"

# Other headers are already supplied by curl below; no edits needed:
# Client-Id: kms-726-test-collection
# Content-Type: application/vnd.nasa.cmr.umm+json;version=1.17.3
# Accept: application/json
# Cmr-Validate-Keywords: false
# Cmr-Validate-Umm-C: false
# Cmr-Send-Kms-Metadata-Fixer: false
#
# Keep sit-test-collection.umm.json beside this script when copying it.
# Creates/resets only the dedicated KMS-726 test record in SIT / MMT_1.
# Prints CMR's response, including the new concept ID and revision on success.
set -euo pipefail

: "${CMR_AUTHORIZATION:?Set CMR_AUTHORIZATION to your full SIT Authorization header}"
fixture_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"

curl --silent --show-error --fail-with-body \
  --connect-timeout 15 --max-time 60 \
  --request PUT \
  --header "Authorization: ${CMR_AUTHORIZATION}" \
  --header 'Client-Id: kms-726-test-collection' \
  --header 'Content-Type: application/vnd.nasa.cmr.umm+json;version=1.17.3' \
  --header 'Accept: application/json' \
  --header 'Cmr-Validate-Keywords: false' \
  --header 'Cmr-Validate-Umm-C: false' \
  --header 'Cmr-Send-Kms-Metadata-Fixer: false' \
  --data-binary "@${fixture_dir}/sit-test-collection.umm.json" \
  'https://cmr.sit.earthdata.nasa.gov/ingest/providers/MMT_1/collections/KMS_726_DETAIL_PRESERVATION_TEST'
