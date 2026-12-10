import {
  afterEach,
  beforeEach,
  describe,
  expect,
  test,
  vi
} from 'vitest'

import { getVersionMetadata } from '@/shared/getVersionMetadata'
import { logger } from '@/shared/logger'
import { persistMetadataCorrectionAuditLog } from '@/shared/persistMetadataCorrectionAuditLog'
import { publishMetadataCorrectionRequest } from '@/shared/publishMetadataCorrectionRequest'

import { requestMetadataCorrection } from '../handler'

vi.mock('@/shared/getConfig', () => ({
  getApplicationConfig: vi.fn(() => ({
    defaultResponseHeaders: { 'X-Custom-Header': 'CustomValue' }
  }))
}))

vi.mock('@/shared/logAnalyticsData', () => ({
  logAnalyticsData: vi.fn()
}))

vi.mock('@/shared/getVersionMetadata', () => ({
  getVersionMetadata: vi.fn()
}))

vi.mock('@/shared/logger', () => ({
  logger: {
    debug: vi.fn(),
    info: vi.fn(),
    error: vi.fn()
  }
}))

vi.mock('@/shared/publishMetadataCorrectionRequest', () => ({
  publishMetadataCorrectionRequest: vi.fn()
}))

vi.mock('@/shared/persistMetadataCorrectionAuditLog', () => ({
  persistMetadataCorrectionAuditLog: vi.fn()
}))

describe('requestMetadataCorrection', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(getVersionMetadata).mockResolvedValue({ versionName: '20.1' })
    vi.mocked(persistMetadataCorrectionAuditLog).mockResolvedValue({
      runId: 'audit-run',
      status: 'failed',
      created: true
    })

    process.env.CMR_WRITEBACK_PROVIDERS = 'ALL'
  })

  describe('when enforcing the manual batch limit', () => {
    const submitCollections = (collectionConceptIds) => requestMetadataCorrection({
      body: JSON.stringify({ collectionConceptIds })
    })

    beforeEach(() => {
      vi.stubEnv('METADATA_CORRECTION_MAX_COLLECTIONS_PER_REQUEST', undefined)
      vi.mocked(publishMetadataCorrectionRequest).mockReset()
        .mockResolvedValue({ messageId: 'message-1' })
    })

    afterEach(() => {
      vi.unstubAllEnvs()
      vi.mocked(publishMetadataCorrectionRequest).mockReset()
    })

    test('should accept 100 submitted collections when the limit is unset', async () => {
      const result = await submitCollections(Array.from({ length: 100 }, (_, index) => `C${index + 1}-PROV`))

      expect(result.statusCode).toBe(202)
      expect(publishMetadataCorrectionRequest).toHaveBeenCalledTimes(100)
      expect(JSON.parse(result.body)).toMatchObject({
        requestedCount: 100,
        acceptedCount: 100
      })
    })

    test('should reject 101 collections before looking up a version or publishing any requests', async () => {
      const result = await submitCollections(Array.from({ length: 101 }, (_, index) => `C${index + 1}-PROV`))

      expect(result.statusCode).toBe(400)
      expect(JSON.parse(result.body).error).toContain('A maximum of 100 collection IDs is allowed per request; received 101.')
      expect(getVersionMetadata).not.toHaveBeenCalled()
      expect(publishMetadataCorrectionRequest).not.toHaveBeenCalled()
      expect(persistMetadataCorrectionAuditLog).not.toHaveBeenCalled()
    })

    test('should accept exactly the configured limit', async () => {
      vi.stubEnv('METADATA_CORRECTION_MAX_COLLECTIONS_PER_REQUEST', '2')
      const result = await submitCollections(['C1-PROV', 'C2-PROV'])

      expect(result.statusCode).toBe(202)
      expect(publishMetadataCorrectionRequest).toHaveBeenCalledTimes(2)
    })

    test('should reject a batch above the configured limit even when all IDs are duplicates', async () => {
      vi.stubEnv('METADATA_CORRECTION_MAX_COLLECTIONS_PER_REQUEST', '2')
      const result = await submitCollections(['C1-PROV', ' C1-PROV ', 'C1-PROV'])

      expect(result.statusCode).toBe(400)
      expect(JSON.parse(result.body).error).toContain('A maximum of 2 collection IDs is allowed per request; received 3.')
      expect(getVersionMetadata).not.toHaveBeenCalled()
      expect(publishMetadataCorrectionRequest).not.toHaveBeenCalled()
    })

    test('should deduplicate accepted batches after checking the submitted count', async () => {
      vi.stubEnv('METADATA_CORRECTION_MAX_COLLECTIONS_PER_REQUEST', '2')
      const result = await submitCollections(['C1-PROV', ' C1-PROV '])

      expect(result.statusCode).toBe(202)
      expect(JSON.parse(result.body)).toMatchObject({
        requestedCount: 2,
        acceptedCount: 1
      })

      expect(publishMetadataCorrectionRequest).toHaveBeenCalledTimes(1)
    })

    test('should count disabled-provider collections before provider filtering', async () => {
      vi.stubEnv('METADATA_CORRECTION_MAX_COLLECTIONS_PER_REQUEST', '1')
      vi.stubEnv('CMR_WRITEBACK_PROVIDERS', 'PROV')
      const result = await submitCollections(['C1-PROV', 'C2-DISABLED'])

      expect(result.statusCode).toBe(400)
      expect(JSON.parse(result.body).error).toContain('A maximum of 1 collection IDs is allowed per request; received 2.')
      expect(publishMetadataCorrectionRequest).not.toHaveBeenCalled()
    })
  })

  test('returns 202 and publishes one deduplicated message per collection concept id', async () => {
    vi.mocked(publishMetadataCorrectionRequest)
      .mockResolvedValueOnce({
        messageId: 'message-1',
        messageGroupId: 'C123-PROV'
      })
      .mockResolvedValueOnce({
        messageId: 'message-2',
        messageGroupId: 'C456-PROV'
      })

    const result = await requestMetadataCorrection({
      body: JSON.stringify({
        collectionConceptIds: [
          'C123-PROV',
          ' C456-PROV ',
          'C123-PROV'
        ]
      })
    })

    expect(publishMetadataCorrectionRequest).toHaveBeenCalledTimes(2)
    expect(publishMetadataCorrectionRequest).toHaveBeenNthCalledWith(1, {
      source: 'metadataCorrectionApi',
      collectionConceptId: 'C123-PROV',
      publishedVersionName: '20.1',
      requestedAt: expect.any(String)
    })

    expect(publishMetadataCorrectionRequest).toHaveBeenNthCalledWith(2, {
      source: 'metadataCorrectionApi',
      collectionConceptId: 'C456-PROV',
      publishedVersionName: '20.1',
      requestedAt: expect.any(String)
    })

    expect(result.statusCode).toBe(202)
    expect(result.headers['Content-Type']).toBe('application/json')
    expect(result.headers['X-Custom-Header']).toBe('CustomValue')
    expect(JSON.parse(result.body)).toEqual({
      requestedCount: 3,
      acceptedCount: 2,
      failedCount: 0,
      skippedCount: 0,
      accepted: [
        {
          collectionConceptId: 'C123-PROV',
          messageId: 'message-1',
          messageGroupId: 'C123-PROV'
        },
        {
          collectionConceptId: 'C456-PROV',
          messageId: 'message-2',
          messageGroupId: 'C456-PROV'
        }
      ],
      failed: [],
      skipped: []
    })
  })

  test('returns 202 with accepted and failed publish results when only part of the batch publishes', async () => {
    vi.mocked(publishMetadataCorrectionRequest)
      .mockResolvedValueOnce({
        messageId: 'message-1',
        messageGroupId: 'C123-PROV'
      })
      .mockRejectedValueOnce(new Error('SNS unavailable'))

    const result = await requestMetadataCorrection({
      body: JSON.stringify({
        collectionConceptIds: [
          'C123-PROV',
          'C456-PROV'
        ]
      })
    }, {
      awsRequestId: 'api-request-1'
    })

    expect(result.statusCode).toBe(202)
    expect(JSON.parse(result.body)).toEqual({
      requestedCount: 2,
      acceptedCount: 1,
      failedCount: 1,
      skippedCount: 0,
      accepted: [
        {
          collectionConceptId: 'C123-PROV',
          messageId: 'message-1',
          messageGroupId: 'C123-PROV'
        }
      ],
      failed: [
        {
          collectionConceptId: 'C456-PROV',
          error: 'Error: SNS unavailable'
        }
      ],
      skipped: []
    })

    expect(logger.error).toHaveBeenCalledWith(
      '[metadata-correction] Partially failed asynchronous metadata correction request',
      expect.objectContaining({
        requestedCount: 2,
        acceptedCount: 1,
        failedCount: 1
      })
    )

    expect(persistMetadataCorrectionAuditLog).toHaveBeenCalledWith({
      status: 'failed',
      collectionConceptId: 'C456-PROV',
      publishedVersionName: '20.1',
      source: 'metadataCorrectionApi',
      messageId: 'api-request-1',
      outcome: 'correction-request-publish-failed',
      error: expect.any(Error)
    })
  })

  test('returns 202 and stringifies non-Error publish failures in partial batch results', async () => {
    vi.mocked(publishMetadataCorrectionRequest)
      .mockResolvedValueOnce({
        messageId: 'message-1',
        messageGroupId: 'C123-PROV'
      })
      .mockRejectedValueOnce('SNS unavailable')

    const result = await requestMetadataCorrection({
      body: JSON.stringify({
        collectionConceptIds: [
          'C123-PROV',
          'C456-PROV'
        ]
      })
    })

    expect(result.statusCode).toBe(202)
    expect(JSON.parse(result.body)).toEqual({
      requestedCount: 2,
      acceptedCount: 1,
      failedCount: 1,
      skippedCount: 0,
      accepted: [
        {
          collectionConceptId: 'C123-PROV',
          messageId: 'message-1',
          messageGroupId: 'C123-PROV'
        }
      ],
      failed: [
        {
          collectionConceptId: 'C456-PROV',
          error: 'SNS unavailable'
        }
      ],
      skipped: []
    })
  })

  test('returns 400 when collectionConceptIds is missing', async () => {
    const result = await requestMetadataCorrection({
      body: JSON.stringify({})
    })

    expect(result.statusCode).toBe(400)
    expect(JSON.parse(result.body)).toEqual({
      error: 'Error: Invalid metadata correction request: collectionConceptIds must be an array'
    })

    expect(publishMetadataCorrectionRequest).not.toHaveBeenCalled()
  })

  test('returns 400 when the request body is missing', async () => {
    const result = await requestMetadataCorrection({})

    expect(result.statusCode).toBe(400)
    expect(JSON.parse(result.body)).toEqual({
      error: 'Error: Invalid metadata correction request: missing request body'
    })

    expect(publishMetadataCorrectionRequest).not.toHaveBeenCalled()
  })

  test('returns 400 when the body is not valid json', async () => {
    const result = await requestMetadataCorrection({
      body: 'not-json'
    })

    expect(result.statusCode).toBe(400)
    expect(JSON.parse(result.body)).toEqual({
      error: 'Error: Invalid metadata correction request: body must be valid JSON'
    })

    expect(publishMetadataCorrectionRequest).not.toHaveBeenCalled()
  })

  test('returns 400 when the body is literal null', async () => {
    const result = await requestMetadataCorrection({
      body: 'null'
    })

    expect(result.statusCode).toBe(400)
    expect(JSON.parse(result.body)).toEqual({
      error: 'Error: Invalid metadata correction request: body must be a JSON object'
    })

    expect(publishMetadataCorrectionRequest).not.toHaveBeenCalled()
  })

  test('returns 400 when the body is a json array', async () => {
    const result = await requestMetadataCorrection({
      body: '[]'
    })

    expect(result.statusCode).toBe(400)
    expect(JSON.parse(result.body)).toEqual({
      error: 'Error: Invalid metadata correction request: body must be a JSON object'
    })

    expect(publishMetadataCorrectionRequest).not.toHaveBeenCalled()
  })

  test('returns 400 when collectionConceptIds is empty', async () => {
    const result = await requestMetadataCorrection({
      body: JSON.stringify({
        collectionConceptIds: []
      })
    })

    expect(result.statusCode).toBe(400)
    expect(JSON.parse(result.body)).toEqual({
      error: 'Error: Invalid metadata correction request: collectionConceptIds must contain at least one value'
    })

    expect(publishMetadataCorrectionRequest).not.toHaveBeenCalled()
  })

  test('returns 400 when a collectionConceptIds entry is blank', async () => {
    const result = await requestMetadataCorrection({
      body: JSON.stringify({
        collectionConceptIds: ['C123-PROV', '   ']
      })
    })

    expect(result.statusCode).toBe(400)
    expect(JSON.parse(result.body)).toEqual({
      error: 'Error: Invalid metadata correction request: collectionConceptIds[1] must be a non-empty string'
    })

    expect(publishMetadataCorrectionRequest).not.toHaveBeenCalled()
  })

  test('returns the original publish failure when its audit cannot be saved', async () => {
    vi.mocked(publishMetadataCorrectionRequest).mockRejectedValueOnce(new Error('SNS unavailable'))
    vi.mocked(persistMetadataCorrectionAuditLog).mockRejectedValueOnce(new Error('Audit unavailable'))

    const result = await requestMetadataCorrection({
      body: JSON.stringify({ collectionConceptIds: ['C123-PROV'] })
    }, { awsRequestId: 'api-request-1' })

    expect(result.statusCode).toBe(500)
    expect(JSON.parse(result.body)).toEqual({ error: 'Error: SNS unavailable' })
    expect(publishMetadataCorrectionRequest).toHaveBeenCalledTimes(1)
    expect(logger.error).toHaveBeenCalledWith(
      '[metadata-correction] Failed to persist manual request publish failure',
      {
        collectionConceptId: 'C123-PROV',
        messageId: 'api-request-1',
        error: 'Audit unavailable'
      }
    )
  })

  test('returns 500 when publish fails and logs the error', async () => {
    vi.mocked(publishMetadataCorrectionRequest).mockRejectedValue(new Error('SNS unavailable'))

    const result = await requestMetadataCorrection({
      body: JSON.stringify({
        collectionConceptIds: ['C123-PROV']
      })
    })

    expect(result.statusCode).toBe(500)
    expect(JSON.parse(result.body)).toEqual({
      error: 'Error: SNS unavailable'
    })

    expect(logger.error).toHaveBeenCalledWith(
      '[metadata-correction] Failed asynchronous metadata correction request',
      expect.any(Error)
    )
  })

  test('returns 500 when a non-validation error has an empty message', async () => {
    vi.mocked(publishMetadataCorrectionRequest).mockRejectedValue(new Error(''))

    const result = await requestMetadataCorrection({
      body: JSON.stringify({
        collectionConceptIds: ['C123-PROV']
      })
    })

    expect(result.statusCode).toBe(500)
    expect(JSON.parse(result.body)).toEqual({
      error: 'Error'
    })
  })

  describe('when a collection concept id belongs to a provider that is not enabled', () => {
    test('skips publishing it, logs a debug message, and reports it as skipped', async () => {
      process.env.CMR_WRITEBACK_PROVIDERS = 'PROV'
      vi.mocked(publishMetadataCorrectionRequest).mockResolvedValueOnce({
        messageId: 'message-1',
        messageGroupId: 'C123-PROV'
      })

      const result = await requestMetadataCorrection({
        body: JSON.stringify({
          collectionConceptIds: [
            'C123-PROV',
            'C456-OTHER'
          ]
        })
      })

      expect(publishMetadataCorrectionRequest).toHaveBeenCalledTimes(1)
      expect(publishMetadataCorrectionRequest).toHaveBeenCalledWith({
        source: 'metadataCorrectionApi',
        collectionConceptId: 'C123-PROV',
        publishedVersionName: '20.1',
        requestedAt: expect.any(String)
      })

      expect(logger.debug).toHaveBeenCalledWith(
        expect.stringContaining('collectionConceptId=C456-OTHER providerId=OTHER')
      )

      expect(result.statusCode).toBe(202)
      expect(JSON.parse(result.body)).toEqual({
        requestedCount: 2,
        acceptedCount: 1,
        failedCount: 0,
        skippedCount: 1,
        accepted: [
          {
            collectionConceptId: 'C123-PROV',
            messageId: 'message-1',
            messageGroupId: 'C123-PROV'
          }
        ],
        failed: [],
        skipped: [
          {
            collectionConceptId: 'C456-OTHER',
            providerId: 'OTHER'
          }
        ]
      })
    })

    test('returns 202 with every collection skipped when no provider is enabled', async () => {
      delete process.env.CMR_WRITEBACK_PROVIDERS

      const result = await requestMetadataCorrection({
        body: JSON.stringify({
          collectionConceptIds: ['C123-PROV']
        })
      })

      expect(getVersionMetadata).not.toHaveBeenCalled()
      expect(publishMetadataCorrectionRequest).not.toHaveBeenCalled()
      expect(result.statusCode).toBe(202)
      expect(JSON.parse(result.body)).toEqual({
        requestedCount: 1,
        acceptedCount: 0,
        failedCount: 0,
        skippedCount: 1,
        accepted: [],
        failed: [],
        skipped: [
          {
            collectionConceptId: 'C123-PROV',
            providerId: 'PROV'
          }
        ]
      })
    })
  })
})
