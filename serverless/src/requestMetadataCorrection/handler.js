import { filterEnabledProviderCollectionConceptIds } from '@/shared/cmrWritebackProviders'
import { getApplicationConfig } from '@/shared/getConfig'
import { getVersionMetadata } from '@/shared/getVersionMetadata'
import { logAnalyticsData } from '@/shared/logAnalyticsData'
import { logger } from '@/shared/logger'
import { persistMetadataCorrectionAuditLog } from '@/shared/persistMetadataCorrectionAuditLog'
import { publishMetadataCorrectionRequest } from '@/shared/publishMetadataCorrectionRequest'

/**
 * Parses the API Gateway JSON request body.
 *
 * @param {string|undefined} body Raw API Gateway request body.
 * @returns {Object} Parsed request payload.
 * @throws {Error} When the body is missing, not valid JSON, or not a JSON object.
 */
const parseRequestBody = (body) => {
  if (typeof body !== 'string' || body.trim().length === 0) {
    throw new Error('Invalid metadata correction request: missing request body')
  }

  let parsedBody

  try {
    parsedBody = JSON.parse(body)
  } catch {
    throw new Error('Invalid metadata correction request: body must be valid JSON')
  }

  if (parsedBody === null || typeof parsedBody !== 'object' || Array.isArray(parsedBody)) {
    throw new Error('Invalid metadata correction request: body must be a JSON object')
  }

  return parsedBody
}

/**
 * Validates and deduplicates collection concept ids while preserving request order.
 *
 * @param {unknown} collectionConceptIds Raw request field value.
 * @returns {{ requestedCount: number, acceptedCollectionConceptIds: string[] }} Normalized request details.
 * @throws {Error} When the request does not contain one or more valid concept ids.
 */
const normalizeCollectionConceptIds = (collectionConceptIds) => {
  if (!Array.isArray(collectionConceptIds)) {
    throw new Error('Invalid metadata correction request: collectionConceptIds must be an array')
  }

  if (collectionConceptIds.length === 0) {
    throw new Error('Invalid metadata correction request: collectionConceptIds must contain at least one value')
  }

  const limit = Number(process.env.METADATA_CORRECTION_MAX_COLLECTIONS_PER_REQUEST ?? '100')

  // Count submitted IDs before deduplication or provider filtering, and reject the whole batch
  // before any work is queued. Worker pacing does not bound how much work a caller can submit.
  if (collectionConceptIds.length > limit) {
    throw new Error(
      `Invalid metadata correction request: A maximum of ${limit} collection IDs is allowed per request; `
      + `received ${collectionConceptIds.length}.`
    )
  }

  const acceptedCollectionConceptIds = []
  const seen = new Set()

  collectionConceptIds.forEach((value, index) => {
    if (typeof value !== 'string' || value.trim().length === 0) {
      throw new Error(
        `Invalid metadata correction request: collectionConceptIds[${index}] must be a non-empty string`
      )
    }

    const normalizedValue = value.trim()

    if (!seen.has(normalizedValue)) {
      seen.add(normalizedValue)
      acceptedCollectionConceptIds.push(normalizedValue)
    }
  })

  return {
    requestedCount: collectionConceptIds.length,
    acceptedCollectionConceptIds
  }
}

/**
 * Logs a debug line for a collection concept id dropped because its provider is not enabled.
 *
 * @param {{ collectionConceptId: string, providerId: string }} skippedEntry Skipped concept id.
 */
const logSkippedProvider = ({ collectionConceptId, providerId }) => {
  logger.debug(
    '[metadata-correction] Skipping metadata correction request for provider not enabled '
    + `collectionConceptId=${collectionConceptId} providerId=${providerId || 'n/a'}`
  )
}

/**
 * Maps handler validation failures to a client error and publish/runtime failures to server errors.
 *
 * @param {Error} error Thrown handler error.
 * @returns {number} HTTP status code.
 */
const getErrorStatusCode = (error) => {
  const message = String(error?.message || '')

  if (message.startsWith('Invalid metadata correction request:')) {
    return 400
  }

  return 500
}

/**
 * Queues metadata correction requests for one or more collection concept ids.
 *
 * This endpoint is intentionally fire-and-forget. It validates the request body, deduplicates
 * concept ids within that request, and publishes one FIFO message per collection so the existing
 * async correction worker can process them through the same queue contract.
 *
 * @param {object} event API Gateway event.
 * @param {string} [event.body] Raw JSON request body.
 * @param {object} context Lambda context.
 * @returns {Promise<object>} API Gateway response object.
 */
export const requestMetadataCorrection = async (event, context) => {
  const { defaultResponseHeaders } = getApplicationConfig()

  logAnalyticsData({
    event,
    context
  })

  try {
    const requestBody = parseRequestBody(event?.body)
    const {
      requestedCount,
      acceptedCollectionConceptIds
    } = normalizeCollectionConceptIds(requestBody.collectionConceptIds)
    const requestedAt = new Date().toISOString()

    const {
      eligibleCollectionConceptIds,
      skipped
    } = filterEnabledProviderCollectionConceptIds(acceptedCollectionConceptIds, logSkippedProvider)

    logger.info('[metadata-correction] Received asynchronous metadata correction request', {
      requestedCount,
      acceptedCount: acceptedCollectionConceptIds.length,
      skippedCount: skipped.length,
      collectionConceptIds: acceptedCollectionConceptIds
    })

    // Skip the SPARQL lookup entirely when every collection was filtered out -- nothing below
    // will use the published version name.
    const publishedVersionName = eligibleCollectionConceptIds.length > 0
      ? (await getVersionMetadata('published')).versionName
      : undefined

    const publishResults = await Promise.allSettled(
      eligibleCollectionConceptIds.map(async (collectionConceptId) => {
        try {
          const publishResult = await publishMetadataCorrectionRequest({
            source: 'metadataCorrectionApi',
            collectionConceptId,
            publishedVersionName,
            requestedAt
          })

          return {
            collectionConceptId,
            messageId: publishResult.messageId,
            messageGroupId: publishResult.messageGroupId
          }
        } catch (error) {
          // One failed collection must not prevent the remaining manual requests from publishing.
          // Record the failed collection in audit because this API does not retry it.
          try {
            await persistMetadataCorrectionAuditLog({
              status: 'failed',
              collectionConceptId,
              publishedVersionName,
              source: 'metadataCorrectionApi',
              messageId: context?.awsRequestId,
              outcome: 'correction-request-publish-failed',
              error
            })
          } catch (auditError) {
            logger.error('[metadata-correction] Failed to persist manual request publish failure', {
              collectionConceptId,
              messageId: context?.awsRequestId,
              error: auditError?.message || String(auditError)
            })
          }

          throw error
        }
      })
    )

    const accepted = []
    const failed = []

    publishResults.forEach((result, index) => {
      if (result.status === 'fulfilled') {
        accepted.push(result.value)

        return
      }

      failed.push({
        collectionConceptId: eligibleCollectionConceptIds[index],
        error: result.reason instanceof Error
          ? result.reason.toString()
          : String(result.reason)
      })
    })

    if (failed.length > 0 && accepted.length === 0) {
      const firstRejectedResultIndex = publishResults.findIndex(({ status }) => status === 'rejected')

      throw publishResults[firstRejectedResultIndex].reason
    }

    if (failed.length > 0) {
      logger.error('[metadata-correction] Partially failed asynchronous metadata correction request', {
        requestedCount,
        acceptedCount: accepted.length,
        failedCount: failed.length,
        accepted,
        failed
      })
    }

    return {
      statusCode: 202,
      headers: {
        ...defaultResponseHeaders,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        requestedCount,
        acceptedCount: accepted.length,
        failedCount: failed.length,
        skippedCount: skipped.length,
        accepted,
        failed,
        skipped
      }, null, 2)
    }
  } catch (error) {
    logger.error('[metadata-correction] Failed asynchronous metadata correction request', error)

    return {
      statusCode: getErrorStatusCode(error),
      headers: {
        ...defaultResponseHeaders,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        error: error.toString()
      })
    }
  }
}

export default requestMetadataCorrection
