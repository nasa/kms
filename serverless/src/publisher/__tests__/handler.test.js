import { EventBridgeClient, PutEventsCommand } from '@aws-sdk/client-eventbridge'
import { mockClient } from 'aws-sdk-client-mock'
import {
  beforeEach,
  describe,
  expect,
  test,
  vi
} from 'vitest'

import { primeConceptsCache } from '@/primeConceptsCache/handler'
import { emitPublisherMetrics, PUBLISHER_METRIC_NAMES } from '@/shared/emitPublisherMetrics'
import { exportRdfToS3 } from '@/shared/exportRdfToS3'
import { logger } from '@/shared/logger'
import { getPublishUpdateQuery } from '@/shared/operations/updates/getPublishUpdateQuery'
import {
  persistMetadataCorrectionWorkflowFailureAuditLog
} from '@/shared/persistMetadataCorrectionWorkflowFailureAuditLog'
import { publishKeywordEvent } from '@/shared/publishKeywordEvent'
import { getPublishKeywordEvents } from '@/shared/redis-path-store/getPublishKeywordEvents'
import {
  rebuildHistoricalConceptCache
} from '@/shared/redis-path-store/rebuildHistoricalConceptCache'
import { writePublishedConceptCaches } from '@/shared/redis-path-store/writePublishedConceptCaches'
import { refreshCmrKeywordSchemes } from '@/shared/refreshCmrKeywordSchemes'
import { sparqlRequest } from '@/shared/sparqlRequest'

import { publisher } from '../handler'

const SCIENCE_PATH_KEYWORD = {
  Category: 'PATH',
  Topic: '',
  Term: '',
  VariableLevel1: '',
  VariableLevel2: '',
  VariableLevel3: '',
  DetailedVariable: ''
}

const SCIENCE_PATH_ONE_KEYWORD = {
  Category: 'PATH 1',
  Topic: '',
  Term: '',
  VariableLevel1: '',
  VariableLevel2: '',
  VariableLevel3: '',
  DetailedVariable: ''
}

const SCIENCE_PATH_TWO_KEYWORD = {
  Category: 'PATH 2',
  Topic: '',
  Term: '',
  VariableLevel1: '',
  VariableLevel2: '',
  VariableLevel3: '',
  DetailedVariable: ''
}

const eventBridgeMock = mockClient(EventBridgeClient)

const createInsertedScienceKeywordEvent = ({
  uuid,
  keywordObject
}) => ({
  EventType: 'INSERTED',
  Scheme: 'sciencekeywords',
  UUID: uuid,
  NewKeywordObject: keywordObject,
  Timestamp: '2023-06-01T00:00:00.000Z',
  MetadataSpecification: {
    URL: 'https://cdn.earthdata.nasa.gov/kms-keyword-event/v1.0',
    Name: 'Kms-Keyword-Event',
    Version: '1.0'
  }
})

const buildPublishKeywordEventsResult = ({
  keywordEvents = [],
  keywordChangesMap = new Map(),
  failedSchemes = [],
  totalSchemeCount = 0
} = {}) => {
  const keywordChangeSummary = keywordEvents.reduce((summary, keywordEvent) => {
    if (keywordEvent.EventType === 'INSERTED') {
      return {
        ...summary,
        addedCount: summary.addedCount + 1
      }
    }

    if (keywordEvent.EventType === 'DELETED') {
      return {
        ...summary,
        removedCount: summary.removedCount + 1
      }
    }

    return {
      ...summary,
      changedCount: summary.changedCount + 1
    }
  }, {
    addedCount: 0,
    removedCount: 0,
    changedCount: 0
  })

  return {
    keywordChangesMap,
    keywordEvents,
    keywordChangeSummary,
    failedSchemes,
    totalSchemeCount,
    keywordChangeCount: (
      keywordChangeSummary.addedCount
      + keywordChangeSummary.removedCount
      + keywordChangeSummary.changedCount
    )
  }
}

const mockPublishKeywordEvents = (keywordEvents = []) => {
  vi.mocked(getPublishKeywordEvents).mockResolvedValue(
    buildPublishKeywordEventsResult({
      keywordEvents
    })
  )
}

vi.mock('@/shared/emitPublisherMetrics')
vi.mock('@/shared/exportRdfToS3')
vi.mock('@/shared/operations/updates/getPublishUpdateQuery')
vi.mock('@/shared/publishKeywordEvent')
vi.mock('@/primeConceptsCache/handler', () => ({ primeConceptsCache: vi.fn() }))
vi.mock('@/shared/refreshCmrKeywordSchemes', async (importOriginal) => ({
  ...await importOriginal(),
  refreshCmrKeywordSchemes: vi.fn()
}))

vi.mock('@/shared/persistMetadataCorrectionWorkflowFailureAuditLog', () => ({
  persistMetadataCorrectionWorkflowFailureAuditLog: vi.fn()
}))

vi.mock('@/shared/redis-path-store/getPublishKeywordEvents', () => ({
  getPublishKeywordEvents: vi.fn()
}))

vi.mock('@/shared/redis-path-store/rebuildHistoricalConceptCache', () => ({
  rebuildHistoricalConceptCache: vi.fn()
}))

vi.mock('@/shared/redis-path-store/writePublishedConceptCaches', () => ({
  writePublishedConceptCaches: vi.fn()
}))

vi.mock('@/shared/sparqlRequest')

describe('publisher handler', () => {
  const mockEvent = {
    id: 'publish-1',
    detail: {
      versionName: 'v1.0.0',
      publishDate: '2023-06-01T12:00:00.000Z'
    }
  }

  beforeEach(() => {
    vi.resetAllMocks()
    vi.mocked(refreshCmrKeywordSchemes).mockResolvedValue({
      schemes: [],
      refreshed: true
    })

    vi.mocked(primeConceptsCache).mockResolvedValue({
      statusCode: 200,
      body: JSON.stringify({
        versionMarker: 'v1.0.0|2023-06-01T12:00:00.000Z',
        failed: 0
      })
    })

    eventBridgeMock.reset()

    delete process.env.BLOCK_PUBLISH_ON_KEYWORD_DIFF_FAILURE

    vi.mocked(getPublishKeywordEvents).mockResolvedValue(
      buildPublishKeywordEventsResult()
    )

    vi.mocked(rebuildHistoricalConceptCache).mockResolvedValue({
      cacheReady: true
    })

    vi.mocked(writePublishedConceptCaches).mockResolvedValue({
      cacheReady: true
    })

    emitPublisherMetrics.mockResolvedValue()
    exportRdfToS3.mockResolvedValue({ s3Key: 'test/rdf.xml' })
    getPublishUpdateQuery.mockReturnValue('mock query')
    publishKeywordEvent.mockResolvedValue({
      messageId: 'message-1',
      message: '{}',
      topicArn: 'arn:aws:sns:us-east-1:123456789012:keyword-events'
    })

    vi.mocked(persistMetadataCorrectionWorkflowFailureAuditLog).mockResolvedValue({
      runId: 'workflow-failure-run',
      status: 'failed',
      created: true
    })

    eventBridgeMock.on(PutEventsCommand).resolves({ FailedEntryCount: 0 })

    sparqlRequest.mockResolvedValue({ ok: true })

    vi.spyOn(logger, 'debug').mockImplementation(() => {})
    vi.spyOn(logger, 'error').mockImplementation(() => {})
    vi.spyOn(logger, 'info').mockImplementation(() => {})
    vi.spyOn(logger, 'warn').mockImplementation(() => {})
  })

  describe('when identifying a publication for update deduplication', () => {
    beforeEach(() => {
      mockPublishKeywordEvents([
        createInsertedScienceKeywordEvent({
          uuid: 'uuid1',
          keywordObject: SCIENCE_PATH_ONE_KEYWORD
        }),
        createInsertedScienceKeywordEvent({
          uuid: 'uuid2',
          keywordObject: SCIENCE_PATH_TWO_KEYWORD
        })
      ])
    })

    test('should give every keyword event the same EventBridge publish ID', async () => {
      await publisher({
        ...mockEvent,
        id: 'publish-1'
      })

      expect(publishKeywordEvent.mock.calls.map(([event]) => event.PublishId))
        .toEqual(['publish-1', 'publish-1'])
    })

    test('should distinguish publications with the same version name and timestamp', async () => {
      await publisher(mockEvent)
      await publisher({
        ...mockEvent,
        id: 'publish-2'
      })

      const ids = publishKeywordEvent.mock.calls.map(([event]) => event.PublishId)
      expect(ids).toEqual(['publish-1', 'publish-1', 'publish-2', 'publish-2'])
    })

    test('should reject a missing EventBridge ID before changing the published version', async () => {
      await expect(publisher({ detail: mockEvent.detail }))
        .rejects.toThrow('EventBridge event.id is required')

      expect(sparqlRequest).not.toHaveBeenCalled()
      expect(publishKeywordEvent).not.toHaveBeenCalled()
    })

    test('should reject a blank EventBridge ID before changing the published version', async () => {
      await expect(publisher({
        ...mockEvent,
        id: ' '
      }))
        .rejects.toThrow('EventBridge event.id is required')

      expect(sparqlRequest).not.toHaveBeenCalled()
      expect(publishKeywordEvent).not.toHaveBeenCalled()
    })
  })

  test('successfully processes publish events with generated keyword events', async () => {
    mockPublishKeywordEvents([
      createInsertedScienceKeywordEvent({
        uuid: 'uuid1',
        keywordObject: SCIENCE_PATH_KEYWORD
      })
    ])

    const result = await publisher(mockEvent)

    expect(getPublishUpdateQuery).toHaveBeenCalledWith('v1.0.0', expect.any(String))
    expect(sparqlRequest).toHaveBeenCalledWith({
      method: 'POST',
      contentType: 'application/sparql-update',
      accept: 'application/sparql-results+json',
      body: 'mock query'
    })

    expect(writePublishedConceptCaches).toHaveBeenCalledTimes(1)
    expect(rebuildHistoricalConceptCache).toHaveBeenCalledTimes(1)
    expect(exportRdfToS3).toHaveBeenCalledWith({ version: 'published' })
    expect(exportRdfToS3).toHaveBeenCalledWith({ version: 'draft' })
    expect(publishKeywordEvent).toHaveBeenCalledTimes(1)
    expect(publishKeywordEvent).toHaveBeenCalledWith(expect.objectContaining({
      EventType: 'INSERTED',
      Scheme: 'sciencekeywords',
      UUID: 'uuid1',
      VersionName: 'v1.0.0',
      NewKeywordObject: SCIENCE_PATH_KEYWORD
    }))

    expect(logger.info).toHaveBeenCalledWith('[publisher] Published keyword event', {
      versionName: 'v1.0.0',
      messageId: 'message-1',
      eventType: 'INSERTED',
      scheme: 'sciencekeywords',
      uuid: 'uuid1',
      timestamp: '2023-06-01T00:00:00.000Z',
      oldKeywordObject: undefined,
      newKeywordObject: SCIENCE_PATH_KEYWORD
    })

    expect(eventBridgeMock.commandCalls(PutEventsCommand).length).toBe(1)

    expect(result).toEqual({
      status: 'success',
      versionName: 'v1.0.0',
      publishDate: mockEvent.detail.publishDate,
      published: true,
      keywordChangesDetected: 1,
      keywordEventsGenerated: 1,
      keywordEventsPublished: 1,
      keywordEventPublishFailures: 0,
      cachePrimeEventEmitted: true,
      keywordEventsCount: 1,
      postPublishFailures: []
    })

    expect(emitPublisherMetrics).toHaveBeenCalledWith({
      metrics: [
        {
          metricName: PUBLISHER_METRIC_NAMES.KEYWORD_CHANGES_DETECTED,
          value: 1
        },
        {
          metricName: PUBLISHER_METRIC_NAMES.KEYWORD_EVENTS_GENERATED,
          value: 1
        },
        {
          metricName: PUBLISHER_METRIC_NAMES.KEYWORD_EVENTS_PUBLISHED,
          value: 1
        },
        {
          metricName: PUBLISHER_METRIC_NAMES.KEYWORD_EVENT_PUBLISH_FAILURES,
          value: 0
        }
      ]
    })
  })

  test('awaits API cache warming before CMR refresh and keyword events', async () => {
    const keywordEvents = [createInsertedScienceKeywordEvent({
      uuid: 'new-uuid',
      keywordObject: SCIENCE_PATH_KEYWORD
    })]
    mockPublishKeywordEvents(keywordEvents)
    let finishPrime
    vi.mocked(primeConceptsCache).mockImplementationOnce(() => new Promise((resolve) => {
      finishPrime = resolve
    }))

    const pending = publisher(mockEvent)
    await vi.waitFor(() => expect(primeConceptsCache).toHaveBeenCalledTimes(1))
    expect(primeConceptsCache).toHaveBeenCalledWith({
      detail: {
        ...mockEvent.detail,
        keywordEvents
      }
    })

    expect(rebuildHistoricalConceptCache.mock.invocationCallOrder[0])
      .toBeLessThan(primeConceptsCache.mock.invocationCallOrder[0])

    expect(refreshCmrKeywordSchemes).not.toHaveBeenCalled()
    expect(publishKeywordEvent).not.toHaveBeenCalled()
    finishPrime({
      statusCode: 200,
      body: JSON.stringify({
        versionMarker: 'ready',
        failed: 0
      })
    })

    await expect(pending).resolves.toMatchObject({ status: 'success' })
    expect(refreshCmrKeywordSchemes).toHaveBeenCalledTimes(1)
    expect(publishKeywordEvent).toHaveBeenCalledTimes(1)
  })

  test.each([
    {
      statusCode: 500,
      body: JSON.stringify({
        versionMarker: 'failed',
        failed: 1
      })
    },
    {
      statusCode: 200,
      body: JSON.stringify({ message: 'Redis not configured; cache priming skipped' })
    }
  ])('blocks CMR and events when API warming fails or is skipped (%#)', async (primeResult) => {
    mockPublishKeywordEvents([createInsertedScienceKeywordEvent({
      uuid: 'new-uuid',
      keywordObject: SCIENCE_PATH_KEYWORD
    })])

    vi.mocked(primeConceptsCache).mockResolvedValueOnce(primeResult)

    await expect(publisher(mockEvent)).resolves.toMatchObject({ status: 'partial_success' })
    expect(refreshCmrKeywordSchemes).not.toHaveBeenCalled()
    expect(publishKeywordEvent).not.toHaveBeenCalled()
    expect(eventBridgeMock.commandCalls(PutEventsCommand)).toHaveLength(0)
    expect(persistMetadataCorrectionWorkflowFailureAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({ outcome: 'kms-api-cache-prime-failed' })
    )
  })

  test('primes API responses even when publication generates no keyword events', async () => {
    await expect(publisher(mockEvent)).resolves.toMatchObject({ status: 'success' })
    expect(primeConceptsCache).toHaveBeenCalledTimes(1)
    expect(refreshCmrKeywordSchemes).not.toHaveBeenCalled()
  })

  test('waits for CMR refresh after KMS publication and caches, before emitting any keyword event', async () => {
    const keywordEvents = [createInsertedScienceKeywordEvent({
      uuid: 'new-uuid',
      keywordObject: SCIENCE_PATH_KEYWORD
    })]
    mockPublishKeywordEvents(keywordEvents)
    let completeRefresh
    vi.mocked(refreshCmrKeywordSchemes).mockImplementationOnce(() => new Promise((resolve) => {
      completeRefresh = resolve
    }))

    const context = { getRemainingTimeInMillis: () => 800000 }
    const pending = publisher(mockEvent, context)
    await vi.waitFor(() => expect(refreshCmrKeywordSchemes).toHaveBeenCalledTimes(1))
    expect(publishKeywordEvent).not.toHaveBeenCalled()
    expect(refreshCmrKeywordSchemes).toHaveBeenCalledWith({
      keywordEvents,
      remainingTimeMs: 800000
    })

    expect(sparqlRequest.mock.invocationCallOrder[0])
      .toBeLessThan(refreshCmrKeywordSchemes.mock.invocationCallOrder[0])

    expect(writePublishedConceptCaches.mock.invocationCallOrder[0])
      .toBeLessThan(refreshCmrKeywordSchemes.mock.invocationCallOrder[0])

    expect(rebuildHistoricalConceptCache.mock.invocationCallOrder[0])
      .toBeLessThan(refreshCmrKeywordSchemes.mock.invocationCallOrder[0])

    expect(primeConceptsCache).toHaveBeenCalledTimes(1)
    expect(primeConceptsCache.mock.invocationCallOrder[0])
      .toBeLessThan(refreshCmrKeywordSchemes.mock.invocationCallOrder[0])

    completeRefresh({
      schemes: ['science_keywords'],
      refreshed: true
    })

    await expect(pending).resolves.toMatchObject({
      status: 'success',
      keywordEventsPublished: 1
    })
  })

  test('audits a refresh failure and skips the whole event batch without undoing publication or retrying', async () => {
    const error = Object.assign(new Error('CMR unavailable'), { status: 503 })
    mockPublishKeywordEvents([
      createInsertedScienceKeywordEvent({
        uuid: 'one',
        keywordObject: SCIENCE_PATH_ONE_KEYWORD
      }),
      createInsertedScienceKeywordEvent({
        uuid: 'two',
        keywordObject: SCIENCE_PATH_TWO_KEYWORD
      })
    ])

    vi.mocked(refreshCmrKeywordSchemes).mockRejectedValue(error)
    const result = await publisher(mockEvent)
    expect(result).toMatchObject({
      status: 'partial_success',
      published: true,
      keywordEventsGenerated: 2,
      keywordEventsPublished: 0,
      keywordEventPublishFailures: 0
    })

    expect(result.postPublishFailures).toEqual([
      expect.stringContaining('Published, but CMR keyword refresh failed; correction events were not emitted')
    ])

    expect(refreshCmrKeywordSchemes).toHaveBeenCalledTimes(1)
    expect(sparqlRequest).toHaveBeenCalledTimes(1)
    expect(publishKeywordEvent).not.toHaveBeenCalled()
    expect(exportRdfToS3).toHaveBeenCalledTimes(2)
    expect(persistMetadataCorrectionWorkflowFailureAuditLog).toHaveBeenCalledExactlyOnceWith({
      source: 'publisher',
      outcome: 'cmr-keyword-refresh-failed',
      error,
      messageId: mockEvent.id,
      publishedVersionName: 'v1.0.0',
      workflowContext: {
        schemes: ['science_keywords'],
        blockedEventCount: 2,
        refreshCompletionUnknown: false
      }
    })
  })

  test('records an uncertain refresh timeout without changing keyword validation configuration', async () => {
    const error = Object.assign(new Error('Refresh timed out; completion unknown'), {
      cmrRequest: { timedOut: true }
    })
    mockPublishKeywordEvents([createInsertedScienceKeywordEvent({
      uuid: 'one',
      keywordObject: SCIENCE_PATH_KEYWORD
    })])

    vi.mocked(refreshCmrKeywordSchemes).mockRejectedValue(error)
    vi.stubEnv('CMR_WRITEBACK_VALIDATE_KEYWORDS', 'true')
    try {
      await expect(publisher(mockEvent)).resolves.toMatchObject({
        status: 'partial_success',
        published: true
      })

      expect(persistMetadataCorrectionWorkflowFailureAuditLog).toHaveBeenCalledWith(
        expect.objectContaining({
          workflowContext: expect.objectContaining({ refreshCompletionUnknown: true })
        })
      )

      expect(process.env.CMR_WRITEBACK_VALIDATE_KEYWORDS).toBe('true')
      expect(publishKeywordEvent).not.toHaveBeenCalled()
    } finally {
      vi.unstubAllEnvs()
    }
  })

  test('does not release events when both CMR refresh and failure auditing fail', async () => {
    mockPublishKeywordEvents([createInsertedScienceKeywordEvent({
      uuid: 'one',
      keywordObject: SCIENCE_PATH_KEYWORD
    })])

    vi.mocked(refreshCmrKeywordSchemes).mockRejectedValue(new Error('CMR unavailable'))
    vi.mocked(persistMetadataCorrectionWorkflowFailureAuditLog).mockRejectedValue(new Error('Audit unavailable'))
    await expect(publisher(mockEvent)).resolves.toMatchObject({
      status: 'partial_success',
      published: true
    })

    expect(publishKeywordEvent).not.toHaveBeenCalled()
    expect(refreshCmrKeywordSchemes).toHaveBeenCalledTimes(1)
    expect(logger.error).toHaveBeenCalledWith(
      '[publisher] Failed to audit CMR keyword refresh failure',
      expect.objectContaining({ error: 'Audit unavailable' })
    )
  })

  test('skips CMR refresh for an unchanged publish or incomplete KMS caches', async () => {
    await publisher(mockEvent)
    expect(refreshCmrKeywordSchemes).not.toHaveBeenCalled()
    mockPublishKeywordEvents([createInsertedScienceKeywordEvent({
      uuid: 'one',
      keywordObject: SCIENCE_PATH_KEYWORD
    })])

    vi.mocked(writePublishedConceptCaches).mockResolvedValue({ cacheReady: false })
    await expect(publisher(mockEvent)).resolves.toMatchObject({ status: 'partial_success' })
    expect(refreshCmrKeywordSchemes).not.toHaveBeenCalled()
    expect(publishKeywordEvent).not.toHaveBeenCalled()
  })

  test('audits an API cache preparation failure without refreshing CMR or sending events', async () => {
    mockPublishKeywordEvents([createInsertedScienceKeywordEvent({
      uuid: 'one',
      keywordObject: SCIENCE_PATH_KEYWORD
    })])

    vi.mocked(primeConceptsCache).mockRejectedValue(new Error('Redis invalidation failed'))
    await expect(publisher(mockEvent)).resolves.toMatchObject({
      status: 'partial_success',
      published: true
    })

    expect(refreshCmrKeywordSchemes).not.toHaveBeenCalled()
    expect(publishKeywordEvent).not.toHaveBeenCalled()
    expect(persistMetadataCorrectionWorkflowFailureAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        outcome: 'kms-api-cache-prime-failed',
        error: expect.objectContaining({ message: 'Redis invalidation failed' })
      })
    )
  })

  test('fails before publish when keyword event generation fails', async () => {
    vi.mocked(getPublishKeywordEvents).mockRejectedValue(
      new Error('Scheme lookup failed')
    )

    await expect(publisher(mockEvent)).rejects.toThrow('Scheme lookup failed')

    expect(sparqlRequest).not.toHaveBeenCalled()
    expect(publishKeywordEvent).not.toHaveBeenCalled()
    expect(eventBridgeMock.commandCalls(PutEventsCommand).length).toBe(0)
  })

  test('returns partial_success when published CSV export fails', async () => {
    mockPublishKeywordEvents([
      createInsertedScienceKeywordEvent({
        uuid: 'uuid1',
        keywordObject: SCIENCE_PATH_KEYWORD
      })
    ])

    vi.mocked(writePublishedConceptCaches).mockRejectedValue(new Error('S3 CSV export failed'))

    const result = await publisher(mockEvent)

    expect(rebuildHistoricalConceptCache).not.toHaveBeenCalled()
    expect(publishKeywordEvent).not.toHaveBeenCalled()
    expect(result.status).toBe('partial_success')
    expect(result.postPublishFailures).toContain('Failed to export Published Scheme CSVs to S3: S3 CSV export failed')
    expect(result.postPublishFailures).toContain('Skipped Historical Concept cache build because CSV export failed')
    expect(result.postPublishFailures).toContain('Skipped keyword event publish because keyword caches were not fully prepared')
  })

  test('returns partial_success when historical cache rebuild fails', async () => {
    mockPublishKeywordEvents([
      createInsertedScienceKeywordEvent({
        uuid: 'uuid1',
        keywordObject: SCIENCE_PATH_KEYWORD
      })
    ])

    vi.mocked(rebuildHistoricalConceptCache).mockRejectedValue(
      new Error('Cache build failed')
    )

    const result = await publisher(mockEvent)

    expect(publishKeywordEvent).not.toHaveBeenCalled()
    expect(result.status).toBe('partial_success')
    expect(result.postPublishFailures).toContain('Failed to build Historical Concept cache from S3: Cache build failed')
    expect(result.postPublishFailures).toContain('Skipped keyword event publish because keyword caches were not fully prepared')
  })

  test('completes successfully without SNS publish when no keyword events are generated', async () => {
    const result = await publisher(mockEvent)

    expect(publishKeywordEvent).not.toHaveBeenCalled()
    expect(logger.info).toHaveBeenCalledWith(
      '[publisher] No keyword events generated, skipping SNS publish'
    )

    expect(result).toEqual({
      status: 'success',
      versionName: 'v1.0.0',
      publishDate: mockEvent.detail.publishDate,
      published: true,
      keywordChangesDetected: 0,
      keywordEventsGenerated: 0,
      keywordEventsPublished: 0,
      keywordEventPublishFailures: 0,
      cachePrimeEventEmitted: true,
      keywordEventsCount: 0,
      postPublishFailures: []
    })
  })

  test('throws when the SPARQL publish update fails', async () => {
    mockPublishKeywordEvents([
      createInsertedScienceKeywordEvent({
        uuid: 'uuid1',
        keywordObject: SCIENCE_PATH_KEYWORD
      })
    ])

    sparqlRequest.mockResolvedValue({
      ok: false,
      status: 500,
      statusText: 'Internal Server Error'
    })

    await expect(publisher(mockEvent)).rejects.toThrow(
      'Failed to execute publish update: 500 Internal Server Error'
    )

    expect(publishKeywordEvent).not.toHaveBeenCalled()
    expect(eventBridgeMock.commandCalls(PutEventsCommand).length).toBe(0)
  })

  test('returns partial_success when EventBridge emit fails after SNS publish succeeds', async () => {
    mockPublishKeywordEvents([
      createInsertedScienceKeywordEvent({
        uuid: 'uuid1',
        keywordObject: SCIENCE_PATH_KEYWORD
      })
    ])

    eventBridgeMock.on(PutEventsCommand).resolves({ FailedEntryCount: 1 })

    const result = await publisher(mockEvent)

    expect(publishKeywordEvent).toHaveBeenCalledTimes(1)
    expect(eventBridgeMock.commandCalls(PutEventsCommand).length).toBe(1)
    expect(result).toEqual({
      status: 'partial_success',
      versionName: 'v1.0.0',
      publishDate: mockEvent.detail.publishDate,
      published: true,
      keywordChangesDetected: 1,
      keywordEventsGenerated: 1,
      keywordEventsPublished: 1,
      keywordEventPublishFailures: 0,
      cachePrimeEventEmitted: false,
      keywordEventsCount: 1,
      postPublishFailures: ['Publish completed, but failed to emit cache-prime event']
    })
  })

  test('audits one failed keyword event and continues with the remaining events', async () => {
    mockPublishKeywordEvents([
      createInsertedScienceKeywordEvent({
        uuid: 'uuid1',
        keywordObject: SCIENCE_PATH_ONE_KEYWORD
      }),
      createInsertedScienceKeywordEvent({
        uuid: 'uuid2',
        keywordObject: SCIENCE_PATH_TWO_KEYWORD
      })
    ])

    publishKeywordEvent
      .mockRejectedValueOnce(new Error('SNS unavailable'))
      .mockResolvedValueOnce({
        messageId: 'message-2',
        message: '{}',
        topicArn: 'arn:aws:sns:us-east-1:123456789012:keyword-events'
      })

    const result = await publisher(mockEvent)

    expect(publishKeywordEvent).toHaveBeenCalledTimes(2)
    expect(publishKeywordEvent).toHaveBeenNthCalledWith(1, expect.objectContaining({ UUID: 'uuid1' }))
    expect(publishKeywordEvent).toHaveBeenNthCalledWith(2, expect.objectContaining({ UUID: 'uuid2' }))
    expect(persistMetadataCorrectionWorkflowFailureAuditLog).toHaveBeenCalledWith({
      source: 'publisher',
      outcome: 'keyword-event-publish-failed',
      error: expect.any(Error),
      keywordEvent: expect.objectContaining({ UUID: 'uuid1' }),
      publishedVersionName: 'v1.0.0'
    })

    expect(result).toEqual({
      status: 'partial_success',
      versionName: 'v1.0.0',
      publishDate: mockEvent.detail.publishDate,
      published: true,
      keywordChangesDetected: 2,
      keywordEventsGenerated: 2,
      keywordEventsPublished: 1,
      keywordEventPublishFailures: 1,
      cachePrimeEventEmitted: true,
      keywordEventsCount: 2,
      postPublishFailures: ['Publish completed, but 1 keyword event publishes failed']
    })
  })

  test('continues publishing remaining events when both an SNS publish and its failure audit fail', async () => {
    mockPublishKeywordEvents([
      createInsertedScienceKeywordEvent({
        uuid: 'uuid1',
        keywordObject: SCIENCE_PATH_ONE_KEYWORD
      }),
      createInsertedScienceKeywordEvent({
        uuid: 'uuid2',
        keywordObject: SCIENCE_PATH_TWO_KEYWORD
      })
    ])

    publishKeywordEvent.mockRejectedValueOnce(new Error('SNS unavailable'))
    vi.mocked(persistMetadataCorrectionWorkflowFailureAuditLog).mockRejectedValueOnce(
      new Error('Audit unavailable')
    )

    const result = await publisher(mockEvent)

    expect(publishKeywordEvent).toHaveBeenCalledTimes(2)
    expect(result).toEqual(expect.objectContaining({
      status: 'partial_success',
      keywordEventsPublished: 1,
      keywordEventPublishFailures: 1
    }))

    expect(logger.error).toHaveBeenCalledWith(
      '[publisher] Failed to persist keyword event publish failure',
      expect.objectContaining({
        uuid: 'uuid1',
        error: 'Audit unavailable'
      })
    )
  })

  test('preserves the original publisher error when its failure audit cannot be saved', async () => {
    const error = new Error('RDF database unavailable')
    sparqlRequest.mockRejectedValueOnce(error)
    vi.mocked(persistMetadataCorrectionWorkflowFailureAuditLog).mockRejectedValueOnce(
      new Error('Audit unavailable')
    )

    await expect(publisher(mockEvent)).rejects.toBe(error)

    expect(publishKeywordEvent).not.toHaveBeenCalled()
    expect(persistMetadataCorrectionWorkflowFailureAuditLog).toHaveBeenCalledWith({
      source: 'publisher',
      outcome: 'publisher-failed',
      error,
      messageId: mockEvent.id,
      publishedVersionName: 'v1.0.0'
    })

    expect(logger.error).toHaveBeenCalledWith(
      '[publisher] Failed to persist publisher failure',
      { error: 'Audit unavailable' }
    )
  })

  test('throws when versionName is missing', async () => {
    await expect(publisher({ detail: {} })).rejects.toThrow(
      'versionName is required in event.detail'
    )
  })

  test('throws when event.detail is missing entirely', async () => {
    await expect(publisher({})).rejects.toThrow(
      'versionName is required in event.detail'
    )
  })

  test('throws when publishDate is missing', async () => {
    await expect(publisher({
      detail: {
        versionName: 'v1.0.0'
      }
    })).rejects.toThrow('publishDate is required in event.detail')
  })

  test('returns partial_success when published RDF export fails', async () => {
    exportRdfToS3
      .mockRejectedValueOnce(new Error('published rdf failed'))
      .mockResolvedValueOnce({ s3Key: 'draft/rdf.xml' })

    const result = await publisher(mockEvent)

    expect(result.status).toBe('partial_success')
    expect(result.postPublishFailures).toContain(
      'Failed to export Published RDF to S3: published rdf failed'
    )
  })

  test('returns partial_success when draft RDF export fails', async () => {
    exportRdfToS3
      .mockResolvedValueOnce({ s3Key: 'published/rdf.xml' })
      .mockRejectedValueOnce(new Error('draft rdf failed'))

    const result = await publisher(mockEvent)

    expect(result.status).toBe('partial_success')
    expect(result.postPublishFailures).toContain(
      'Failed to export Draft RDF to S3: draft rdf failed'
    )
  })

  test('logs and continues when publisher metrics emission fails', async () => {
    emitPublisherMetrics.mockRejectedValue(new Error('metrics offline'))

    const result = await publisher(mockEvent)

    expect(result.status).toBe('success')
    expect(logger.error).toHaveBeenCalledWith(
      '[publisher] Failed to emit keyword sync metrics for keyword sync summary. Error: metrics offline'
    )
  })
})
