import {
  beforeEach,
  describe,
  expect,
  test,
  vi
} from 'vitest'

import { claimMetadataCorrectionUpdate } from '@/shared/claimMetadataCorrectionUpdate'
import { getCmrCollectionConceptIds } from '@/shared/getCmrCollectionConceptIds'
import { logger } from '@/shared/logger'
import persistMetadataCorrectionAuditLog from '@/shared/persistMetadataCorrectionAuditLog'
import {
  persistMetadataCorrectionNoOpAuditLog
} from '@/shared/persistMetadataCorrectionNoOpAuditLog'
import {
  persistMetadataCorrectionWorkflowFailureAuditLog
} from '@/shared/persistMetadataCorrectionWorkflowFailureAuditLog'
import { publishMetadataCorrectionRequest } from '@/shared/publishMetadataCorrectionRequest'

import { cmrKeywordEventsListener } from '../handler'

const OLD_SCIENCE_KEYWORD_OBJECT = {
  Category: 'Old',
  Topic: 'Keyword',
  Term: '',
  VariableLevel1: '',
  VariableLevel2: '',
  VariableLevel3: '',
  DetailedVariable: ''
}

const NEW_SCIENCE_KEYWORD_OBJECT = {
  Category: 'New',
  Topic: 'Keyword',
  Term: '',
  VariableLevel1: '',
  VariableLevel2: '',
  VariableLevel3: '',
  DetailedVariable: ''
}

const NEW_SCIENCE_KEYWORD_OBJECT_LOG = JSON.stringify(NEW_SCIENCE_KEYWORD_OBJECT)
const OLD_PROJECT_KEYWORD_OBJECT = {
  ShortName: 'Legacy Climate Study'
}
const OLD_PROJECT_KEYWORD_OBJECT_LOG = JSON.stringify(OLD_PROJECT_KEYWORD_OBJECT)
const SHORT_NAME_FALLBACK_KEYWORD_OBJECT = {
  Aliases: ['   '],
  ShortName: 'Fallback Short Name'
}
const SHORT_NAME_FALLBACK_KEYWORD_OBJECT_LOG = JSON.stringify(SHORT_NAME_FALLBACK_KEYWORD_OBJECT)

vi.mock('@/shared/logger', () => ({
  logger: {
    debug: vi.fn(),
    info: vi.fn(),
    error: vi.fn()
  }
}))

vi.mock('@/shared/getCmrCollectionConceptIds', () => ({
  getCmrCollectionConceptIds: vi.fn()
}))

vi.mock('@/shared/claimMetadataCorrectionUpdate', () => ({
  claimMetadataCorrectionUpdate: vi.fn()
}))

vi.mock('@/shared/publishMetadataCorrectionRequest', () => ({
  publishMetadataCorrectionRequest: vi.fn()
}))

vi.mock('@/shared/persistMetadataCorrectionNoOpAuditLog', () => ({
  persistMetadataCorrectionNoOpAuditLog: vi.fn()
}))

vi.mock('@/shared/persistMetadataCorrectionAuditLog', () => ({
  default: vi.fn()
}))

vi.mock('@/shared/persistMetadataCorrectionWorkflowFailureAuditLog', () => ({
  persistMetadataCorrectionWorkflowFailureAuditLog: vi.fn()
}))

describe('when the CMR keyword events processor is invoked', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(claimMetadataCorrectionUpdate).mockReset().mockResolvedValue(true)
    process.env.CMR_WRITEBACK_PROVIDERS = 'ALL'
    vi.mocked(getCmrCollectionConceptIds).mockResolvedValue([
      'C1000000000-PROV',
      'C2000000000-PROV'
    ])

    vi.mocked(publishMetadataCorrectionRequest).mockResolvedValue({
      messageId: 'metadata-correction-message-123',
      message: '{}',
      topicArn: 'arn:aws:sns:us-east-1:000000000000:kms-dev-metadata-correction-requests.fifo'
    })

    vi.mocked(persistMetadataCorrectionNoOpAuditLog).mockResolvedValue({
      runId: 'f3351653-dfc3-47d8-9176-294ea90bc118',
      status: 'checked',
      created: true
    })

    vi.mocked(persistMetadataCorrectionAuditLog).mockResolvedValue({
      runId: '60b2e692-a63a-42af-9e09-b4a5e39a1746',
      status: 'failed',
      created: true
    })

    vi.mocked(persistMetadataCorrectionWorkflowFailureAuditLog).mockResolvedValue({
      runId: 'workflow-failure-run',
      status: 'failed',
      created: true
    })
  })

  describe('when multiple keywords from a publish affect the same collection', () => {
    const recordFor = (uuid, eventType = 'UPDATED', publishId = 'publish-1') => ({
      messageId: uuid,
      body: JSON.stringify({
        Message: JSON.stringify({
          UUID: uuid,
          Scheme: 'sciencekeywords',
          EventType: eventType,
          VersionName: '20.1',
          PublishId: publishId
        })
      })
    })

    beforeEach(() => {
      const claims = new Set()
      vi.mocked(claimMetadataCorrectionUpdate).mockImplementation(async (publishId, id) => {
        const key = JSON.stringify([publishId, id])
        if (claims.has(key)) return false
        claims.add(key)

        return true
      })
    })

    test('should queue overlapping updates once across concurrent listener invocations', async () => {
      vi.mocked(getCmrCollectionConceptIds).mockImplementation(async ({ uuid }) => (
        uuid === 'keyword-a' ? ['C1-PROV', 'C2-PROV'] : ['C2-PROV', 'C3-PROV']
      ))

      await Promise.all([
        cmrKeywordEventsListener({ Records: [recordFor('keyword-a')] }),
        cmrKeywordEventsListener({ Records: [recordFor('keyword-b')] })
      ])

      expect(publishMetadataCorrectionRequest.mock.calls.map(([request]) => (
        request.collectionConceptId
      )).sort()).toEqual(['C1-PROV', 'C2-PROV', 'C3-PROV'])
    })

    test('should log the collection and publish IDs when skipping an already claimed update', async () => {
      claimMetadataCorrectionUpdate.mockResolvedValue(false)

      await cmrKeywordEventsListener({ Records: [recordFor('keyword-a')] })

      expect(logger.info).toHaveBeenCalledWith(
        '[consumer] Skipping collection update already claimed for publish',
        {
          publishId: 'publish-1',
          collectionConceptId: 'C1000000000-PROV'
        }
      )

      expect(publishMetadataCorrectionRequest).not.toHaveBeenCalled()
    })

    test('should allow the same collection in a later publish with the same version name', async () => {
      await cmrKeywordEventsListener({ Records: [recordFor('keyword-a')] })
      await cmrKeywordEventsListener({ Records: [recordFor('keyword-a', 'UPDATED', 'publish-2')] })

      expect(publishMetadataCorrectionRequest).toHaveBeenCalledTimes(4)
    })

    test('should retain separate deletion requests after an update has claimed the collections', async () => {
      await cmrKeywordEventsListener({ Records: [recordFor('keyword-a')] })
      await cmrKeywordEventsListener({
        Records: [recordFor('keyword-b', 'DELETED'), recordFor('keyword-c', 'DELETED')]
      })

      expect(claimMetadataCorrectionUpdate).toHaveBeenCalledTimes(2)
      expect(publishMetadataCorrectionRequest).toHaveBeenCalledTimes(6)
      expect(publishMetadataCorrectionRequest).toHaveBeenCalledWith(expect.objectContaining({
        keywordEvent: expect.objectContaining({
          eventType: 'DELETED',
          uuid: 'keyword-c'
        })
      }))
    })

    test('should keep legacy events without a publish ID working without deduplication', async () => {
      await cmrKeywordEventsListener({
        Records: [recordFor('keyword-a', 'UPDATED', null), recordFor('keyword-b', 'UPDATED', null)]
      })

      expect(claimMetadataCorrectionUpdate).not.toHaveBeenCalled()
      expect(publishMetadataCorrectionRequest).toHaveBeenCalledTimes(4)
    })

    test('should audit an enqueue failure without retrying it for another update', async () => {
      publishMetadataCorrectionRequest.mockRejectedValueOnce(new Error('SNS unavailable'))

      await cmrKeywordEventsListener({ Records: [recordFor('keyword-a')] })
      await cmrKeywordEventsListener({ Records: [recordFor('keyword-b')] })

      expect(publishMetadataCorrectionRequest).toHaveBeenCalledTimes(2)
      expect(persistMetadataCorrectionAuditLog).toHaveBeenCalledWith(expect.objectContaining({
        collectionConceptId: 'C1000000000-PROV',
        outcome: 'correction-request-publish-failed',
        error: expect.objectContaining({ message: 'SNS unavailable' })
      }))
    })

    test('should audit a claim failure and continue queuing other collections', async () => {
      claimMetadataCorrectionUpdate.mockRejectedValueOnce(new Error('Database unavailable'))

      await cmrKeywordEventsListener({ Records: [recordFor('keyword-a')] })

      expect(publishMetadataCorrectionRequest).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ collectionConceptId: 'C2000000000-PROV' })
      )

      expect(persistMetadataCorrectionAuditLog).toHaveBeenCalledWith(expect.objectContaining({
        collectionConceptId: 'C1000000000-PROV',
        error: expect.objectContaining({ message: 'Database unavailable' })
      }))
    })

    test('should log recovery identifiers when an enqueue fails', async () => {
      publishMetadataCorrectionRequest.mockRejectedValueOnce(new Error('SNS unavailable'))

      await cmrKeywordEventsListener({ Records: [recordFor('keyword-a')] })

      expect(logger.error).toHaveBeenCalledWith(
        '[consumer] Failed to publish metadata correction request',
        expect.objectContaining({
          collectionConceptId: 'C1000000000-PROV',
          publishId: 'publish-1',
          publishedVersionName: '20.1',
          error: expect.objectContaining({ message: 'SNS unavailable' })
        })
      )
    })

    test('should log recovery identifiers when both the claim and failure audit fail', async () => {
      claimMetadataCorrectionUpdate.mockRejectedValueOnce(new Error('Database unavailable'))
      vi.mocked(persistMetadataCorrectionAuditLog).mockRejectedValueOnce(new Error('Audit unavailable'))

      await cmrKeywordEventsListener({ Records: [recordFor('keyword-a')] })

      const recoveryIdentifiers = {
        collectionConceptId: 'C1000000000-PROV',
        publishId: 'publish-1',
        publishedVersionName: '20.1'
      }

      expect(logger.error).toHaveBeenCalledWith(
        '[consumer] Failed to publish metadata correction request',
        expect.objectContaining({
          ...recoveryIdentifiers,
          error: expect.objectContaining({ message: 'Database unavailable' })
        })
      )

      expect(logger.error).toHaveBeenCalledWith(
        '[consumer] Failed to persist correction request publish failure',
        expect.objectContaining({
          ...recoveryIdentifiers,
          error: expect.objectContaining({ message: 'Audit unavailable' })
        })
      )

      expect(publishMetadataCorrectionRequest).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ collectionConceptId: 'C2000000000-PROV' })
      )
    })

    test('should not claim collections belonging to disabled providers', async () => {
      process.env.CMR_WRITEBACK_PROVIDERS = 'OTHER'

      await cmrKeywordEventsListener({ Records: [recordFor('keyword-a')] })

      expect(claimMetadataCorrectionUpdate).not.toHaveBeenCalled()
      expect(publishMetadataCorrectionRequest).not.toHaveBeenCalled()
    })
  })

  describe('when the invocation is successful', () => {
    describe('when the queue record contains a valid SNS notification', () => {
      test('should discover collection concept ids, publish one request per concept id, and acknowledge the batch', async () => {
        const result = await cmrKeywordEventsListener({
          Records: [
            {
              messageId: 'message-123',
              body: JSON.stringify({
                Type: 'Notification',
                Message: JSON.stringify({
                  EventType: 'UPDATED',
                  Scheme: 'sciencekeywords',
                  UUID: '1234',
                  VersionName: '20.1',
                  OldKeywordObject: OLD_SCIENCE_KEYWORD_OBJECT,
                  NewKeywordObject: NEW_SCIENCE_KEYWORD_OBJECT,
                  Timestamp: '2026-04-21T00:00:00.000Z'
                })
              })
            }
          ]
        })

        expect(getCmrCollectionConceptIds).toHaveBeenCalledWith({
          scheme: 'sciencekeywords',
          uuid: '1234',
          keywordObject: NEW_SCIENCE_KEYWORD_OBJECT
        })

        expect(logger.info).toHaveBeenCalledWith(
          expect.stringContaining(
            '[consumer] Received keyword event for CMR listener '
          )
        )

        expect(logger.info).toHaveBeenCalledWith(
          expect.stringContaining('messageId=message-123')
        )

        expect(logger.info).toHaveBeenCalledWith(
          expect.stringContaining('eventType=UPDATED')
        )

        expect(logger.info).toHaveBeenCalledWith(
          expect.stringContaining('scheme=sciencekeywords')
        )

        expect(logger.info).toHaveBeenCalledWith(
          expect.stringContaining('uuid=1234')
        )

        expect(logger.info).toHaveBeenCalledWith(
          expect.stringContaining(`keywordObject=${NEW_SCIENCE_KEYWORD_OBJECT_LOG}`)
        )

        expect(logger.info).toHaveBeenCalledWith(
          expect.stringContaining('[consumer] Found collection concept ids for metadata correction ')
        )

        expect(logger.info).toHaveBeenCalledWith(
          expect.stringContaining('count=2')
        )

        expect(publishMetadataCorrectionRequest).toHaveBeenNthCalledWith(1, {
          source: 'cmrKeywordEventsListener',
          collectionConceptId: 'C1000000000-PROV',
          publishedVersionName: '20.1',
          keywordEvent: {
            eventType: 'UPDATED',
            scheme: 'sciencekeywords',
            uuid: '1234',
            oldKeywordObject: OLD_SCIENCE_KEYWORD_OBJECT,
            newKeywordObject: NEW_SCIENCE_KEYWORD_OBJECT,
            timestamp: '2026-04-21T00:00:00.000Z'
          }
        })

        expect(publishMetadataCorrectionRequest).toHaveBeenNthCalledWith(2, {
          source: 'cmrKeywordEventsListener',
          collectionConceptId: 'C2000000000-PROV',
          publishedVersionName: '20.1',
          keywordEvent: {
            eventType: 'UPDATED',
            scheme: 'sciencekeywords',
            uuid: '1234',
            oldKeywordObject: OLD_SCIENCE_KEYWORD_OBJECT,
            newKeywordObject: NEW_SCIENCE_KEYWORD_OBJECT,
            timestamp: '2026-04-21T00:00:00.000Z'
          }
        })

        expect(logger.info).toHaveBeenCalledWith(
          expect.stringContaining('[consumer] Published metadata correction request ')
        )

        expect(logger.info).toHaveBeenCalledWith(
          expect.stringContaining('collectionConceptId=C1000000000-PROV')
        )

        expect(logger.info).toHaveBeenCalledWith(
          expect.stringContaining('uuid=1234')
        )

        expect(logger.info).toHaveBeenCalledWith(
          expect.stringContaining('eventTimestamp=2026-04-21T00:00:00.000Z')
        )

        expect(logger.info).toHaveBeenCalledWith(
          expect.stringContaining('messageId=metadata-correction-message-123')
        )

        expect(result).toEqual({
          batchItemFailures: []
        })
      })

      test('should skip publish when no affected collection concept ids are found', async () => {
        vi.mocked(getCmrCollectionConceptIds).mockResolvedValue([])

        const result = await cmrKeywordEventsListener({
          Records: [
            {
              messageId: 'message-123',
              body: JSON.stringify({
                Type: 'Notification',
                Message: JSON.stringify({
                  EventType: 'UPDATED',
                  Scheme: 'sciencekeywords',
                  UUID: '1234'
                })
              })
            }
          ]
        })

        expect(logger.info).toHaveBeenCalledWith(
          expect.stringContaining('[consumer] No affected collection concept ids found for keyword event ')
        )

        expect(logger.info).toHaveBeenCalledWith(
          expect.stringContaining('scheme=sciencekeywords')
        )

        expect(logger.info).toHaveBeenCalledWith(
          expect.stringContaining('uuid=1234')
        )

        expect(logger.info).toHaveBeenCalledWith(
          expect.stringContaining('keywordObject=n/a')
        )

        expect(publishMetadataCorrectionRequest).not.toHaveBeenCalled()
        expect(persistMetadataCorrectionNoOpAuditLog).toHaveBeenCalledWith({
          keywordEvent: {
            EventType: 'UPDATED',
            Scheme: 'sciencekeywords',
            UUID: '1234'
          },
          messageId: 'message-123',
          publisherMessageId: undefined
        })

        expect(result).toEqual({
          batchItemFailures: []
        })
      })

      test('should skip concept-id lookup for inserted keyword events', async () => {
        const result = await cmrKeywordEventsListener({
          Records: [
            {
              messageId: 'message-123',
              body: JSON.stringify({
                Type: 'Notification',
                Message: JSON.stringify({
                  EventType: 'INSERTED',
                  Scheme: 'sciencekeywords',
                  UUID: '1234',
                  NewKeywordObject: NEW_SCIENCE_KEYWORD_OBJECT
                })
              })
            }
          ]
        })

        expect(logger.info).toHaveBeenCalledWith(
          expect.stringContaining('[consumer] Skipping metadata correction concept-id lookup for event type ')
        )

        expect(logger.info).toHaveBeenCalledWith(
          expect.stringContaining('eventType=INSERTED')
        )

        expect(logger.info).toHaveBeenCalledWith(
          expect.stringContaining(`keywordObject=${NEW_SCIENCE_KEYWORD_OBJECT_LOG}`)
        )

        expect(getCmrCollectionConceptIds).not.toHaveBeenCalled()
        expect(publishMetadataCorrectionRequest).not.toHaveBeenCalled()
        expect(persistMetadataCorrectionNoOpAuditLog).not.toHaveBeenCalled()
        expect(result).toEqual({
          batchItemFailures: []
        })
      })

      test('should prefer the old keyword object for deleted events when no replacement object exists', async () => {
        vi.mocked(getCmrCollectionConceptIds).mockResolvedValue(['C1000000000-PROV'])

        const result = await cmrKeywordEventsListener({
          Records: [
            {
              messageId: 'message-delete-123',
              body: JSON.stringify({
                Type: 'Notification',
                Message: JSON.stringify({
                  EventType: 'DELETED',
                  Scheme: 'projects',
                  UUID: 'project-1234',
                  OldKeywordObject: OLD_PROJECT_KEYWORD_OBJECT,
                  Timestamp: '2026-04-22T00:00:00.000Z'
                })
              })
            }
          ]
        })

        expect(getCmrCollectionConceptIds).toHaveBeenCalledWith({
          scheme: 'projects',
          uuid: 'project-1234',
          keywordObject: OLD_PROJECT_KEYWORD_OBJECT
        })

        expect(logger.info).toHaveBeenCalledWith(
          expect.stringContaining(`keywordObject=${OLD_PROJECT_KEYWORD_OBJECT_LOG}`)
        )

        expect(publishMetadataCorrectionRequest).toHaveBeenCalledWith({
          source: 'cmrKeywordEventsListener',
          collectionConceptId: 'C1000000000-PROV',
          keywordEvent: {
            eventType: 'DELETED',
            scheme: 'projects',
            uuid: 'project-1234',
            oldKeywordObject: OLD_PROJECT_KEYWORD_OBJECT,
            newKeywordObject: undefined,
            timestamp: '2026-04-22T00:00:00.000Z'
          }
        })

        expect(result).toEqual({
          batchItemFailures: []
        })
      })

      test('should treat a scalar keyword field as meaningful even when another array field is blank', async () => {
        vi.mocked(getCmrCollectionConceptIds).mockResolvedValue(['C1000000000-PROV'])

        const result = await cmrKeywordEventsListener({
          Records: [
            {
              body: JSON.stringify({
                Type: 'Notification',
                Message: JSON.stringify({
                  EventType: 'UPDATED',
                  Scheme: 'projects',
                  UUID: 'project-5678',
                  NewKeywordObject: SHORT_NAME_FALLBACK_KEYWORD_OBJECT
                })
              })
            }
          ]
        })

        expect(getCmrCollectionConceptIds).toHaveBeenCalledWith({
          scheme: 'projects',
          uuid: 'project-5678',
          keywordObject: SHORT_NAME_FALLBACK_KEYWORD_OBJECT
        })

        expect(logger.info).toHaveBeenCalledWith(
          expect.stringContaining(`keywordObject=${SHORT_NAME_FALLBACK_KEYWORD_OBJECT_LOG}`)
        )

        expect(result).toEqual({
          batchItemFailures: []
        })
      })

      test('should not fall back to the old keyword object for updated events', async () => {
        vi.mocked(getCmrCollectionConceptIds).mockResolvedValue(['C1000000000-PROV'])

        const result = await cmrKeywordEventsListener({
          Records: [
            {
              body: JSON.stringify({
                Type: 'Notification',
                Message: JSON.stringify({
                  EventType: 'UPDATED',
                  Scheme: 'projects',
                  UUID: 'project-9012',
                  OldKeywordObject: OLD_PROJECT_KEYWORD_OBJECT
                })
              })
            }
          ]
        })

        expect(getCmrCollectionConceptIds).toHaveBeenCalledWith({
          scheme: 'projects',
          uuid: 'project-9012',
          keywordObject: undefined
        })

        expect(logger.info).toHaveBeenCalledWith(
          expect.stringContaining('keywordObject=n/a')
        )

        expect(result).toEqual({
          batchItemFailures: []
        })
      })

      test('should keep publish logging safe when the publish helper returns a partial result object', async () => {
        vi.mocked(getCmrCollectionConceptIds).mockResolvedValue(['C1000000000-PROV'])
        vi.mocked(publishMetadataCorrectionRequest).mockResolvedValue({})

        await cmrKeywordEventsListener({
          Records: [
            {
              body: JSON.stringify({
                Type: 'Notification',
                Message: JSON.stringify({
                  EventType: 'UPDATED',
                  Scheme: 'sciencekeywords',
                  UUID: '1234'
                })
              })
            }
          ]
        })

        expect(logger.info).toHaveBeenCalledWith(
          expect.stringContaining('messageId=n/a')
        )

        expect(logger.info).toHaveBeenCalledWith(
          expect.stringContaining('topicArn=n/a')
        )
      })

      test('should serialize an undefined error payload without failing in the logger path', async () => {
        vi.mocked(getCmrCollectionConceptIds).mockRejectedValueOnce(undefined)

        await expect(cmrKeywordEventsListener({
          Records: [
            {
              messageId: 'message-123',
              body: JSON.stringify({
                Type: 'Notification',
                Message: JSON.stringify({
                  EventType: 'UPDATED',
                  Scheme: 'sciencekeywords',
                  UUID: '1234',
                  NewKeywordObject: NEW_SCIENCE_KEYWORD_OBJECT
                })
              })
            }
          ]
        })).resolves.toEqual({
          batchItemFailures: []
        })

        expect(logger.error).toHaveBeenCalledWith('Failed to process keyword event record', {
          messageId: 'message-123',
          eventType: 'UPDATED',
          scheme: 'sciencekeywords',
          uuid: '1234',
          keywordObject: NEW_SCIENCE_KEYWORD_OBJECT,
          error: undefined
        })
      })

      test('should log n/a event details when a keyword event body is present but empty', async () => {
        const result = await cmrKeywordEventsListener({
          Records: [
            {
              body: JSON.stringify({
                Type: 'Notification',
                Message: JSON.stringify({})
              })
            }
          ]
        })

        expect(logger.info).toHaveBeenCalledWith(
          expect.stringContaining('eventType=n/a')
        )

        expect(logger.info).toHaveBeenCalledWith(
          expect.stringContaining('scheme=n/a')
        )

        expect(logger.info).toHaveBeenCalledWith(
          expect.stringContaining('uuid=n/a')
        )

        expect(logger.info).toHaveBeenCalledWith(
          expect.stringContaining('keywordObject=n/a')
        )

        expect(getCmrCollectionConceptIds).not.toHaveBeenCalled()
        expect(publishMetadataCorrectionRequest).not.toHaveBeenCalled()
        expect(result).toEqual({
          batchItemFailures: []
        })
      })
    })

    describe('when the SNS notification does not include a message payload', () => {
      test('should log a null keyword event and acknowledge the batch', async () => {
        const result = await cmrKeywordEventsListener({
          Records: [
            {
              messageId: 'message-456',
              body: JSON.stringify({
                Type: 'Notification'
              })
            }
          ]
        })

        expect(logger.info).toHaveBeenCalledWith(
          expect.stringContaining('messageId=message-456')
        )

        expect(result).toEqual({
          batchItemFailures: []
        })

        expect(getCmrCollectionConceptIds).not.toHaveBeenCalled()
        expect(publishMetadataCorrectionRequest).not.toHaveBeenCalled()
      })
    })

    describe('when the queue record body is missing', () => {
      test('should treat the payload as an empty SNS envelope and acknowledge the batch', async () => {
        const result = await cmrKeywordEventsListener({
          Records: [
            {
              messageId: 'message-789'
            }
          ]
        })

        expect(logger.info).toHaveBeenCalledWith(
          expect.stringContaining('messageId=message-789')
        )

        expect(result).toEqual({
          batchItemFailures: []
        })

        expect(getCmrCollectionConceptIds).not.toHaveBeenCalled()
        expect(publishMetadataCorrectionRequest).not.toHaveBeenCalled()
      })
    })
  })

  describe('when the invocation is unsuccessful', () => {
    describe('when there are no queue records', () => {
      test('should acknowledge the empty batch', async () => {
        await expect(cmrKeywordEventsListener()).resolves.toEqual({
          batchItemFailures: []
        })
      })
    })

    describe('when the queue record cannot be parsed', () => {
      test('should audit the error and acknowledge the record', async () => {
        await expect(cmrKeywordEventsListener({
          Records: [
            {
              messageId: 'message-123',
              body: 'not-json'
            }
          ]
        })).resolves.toEqual({
          batchItemFailures: []
        })

        expect(logger.error).toHaveBeenCalled()
        expect(persistMetadataCorrectionWorkflowFailureAuditLog).toHaveBeenCalledWith({
          source: 'cmrKeywordEventsListener',
          outcome: 'keyword-event-processing-failed',
          error: expect.any(SyntaxError),
          keywordEvent: undefined,
          messageId: 'message-123',
          publisherMessageId: undefined
        })
      })

      test('should log n/a as the message id when parsing fails before a message id is available', async () => {
        await expect(cmrKeywordEventsListener({
          Records: [
            {
              body: 'not-json'
            }
          ]
        })).resolves.toEqual({
          batchItemFailures: []
        })

        expect(logger.error).toHaveBeenCalledWith('Failed to process keyword event record', {
          messageId: 'n/a',
          eventType: 'n/a',
          scheme: 'n/a',
          uuid: 'n/a',
          keywordObject: 'n/a',
          error: expect.any(Object)
        })
      })
    })

    describe('when concept-id lookup fails', () => {
      test('should audit the lookup error and acknowledge the record', async () => {
        const error = new TypeError('fetch failed')

        error.cmrRequest = {
          method: 'GET',
          endpoint: 'https://cmr.sit.earthdata.nasa.gov',
          path: '/search/collections.umm_json?keyword=1234&page_size=2000&page_num=1',
          fullUrl: 'https://cmr.sit.earthdata.nasa.gov/search/collections.umm_json?keyword=1234&page_size=2000&page_num=1'
        }

        error.cmrCause = {
          name: 'Error',
          message: 'connect ETIMEDOUT 10.0.0.15:443',
          code: 'ETIMEDOUT',
          errno: -60,
          syscall: 'connect',
          address: '10.0.0.15',
          port: 443
        }

        vi.mocked(getCmrCollectionConceptIds).mockRejectedValue(error)

        await expect(cmrKeywordEventsListener({
          Records: [
            {
              messageId: 'message-123',
              body: JSON.stringify({
                Type: 'Notification',
                Message: JSON.stringify({
                  EventType: 'UPDATED',
                  Scheme: 'sciencekeywords',
                  UUID: '1234'
                })
              })
            }
          ]
        })).resolves.toEqual({
          batchItemFailures: []
        })

        expect(logger.error).toHaveBeenCalledWith('Failed to process keyword event record', {
          messageId: 'message-123',
          eventType: 'UPDATED',
          scheme: 'sciencekeywords',
          uuid: '1234',
          keywordObject: 'n/a',
          error: expect.objectContaining({
            name: 'TypeError',
            message: 'fetch failed',
            cmrRequest: {
              method: 'GET',
              endpoint: 'https://cmr.sit.earthdata.nasa.gov',
              path: '/search/collections.umm_json?keyword=1234&page_size=2000&page_num=1',
              fullUrl: 'https://cmr.sit.earthdata.nasa.gov/search/collections.umm_json?keyword=1234&page_size=2000&page_num=1'
            },
            cmrCause: {
              name: 'Error',
              message: 'connect ETIMEDOUT 10.0.0.15:443',
              code: 'ETIMEDOUT',
              errno: -60,
              syscall: 'connect',
              address: '10.0.0.15',
              port: 443
            }
          })
        })

        expect(persistMetadataCorrectionNoOpAuditLog).not.toHaveBeenCalled()
        expect(persistMetadataCorrectionWorkflowFailureAuditLog).toHaveBeenCalledWith({
          source: 'cmrKeywordEventsListener',
          outcome: 'keyword-event-processing-failed',
          error,
          keywordEvent: expect.objectContaining({
            EventType: 'UPDATED',
            Scheme: 'sciencekeywords',
            UUID: '1234'
          }),
          messageId: 'message-123',
          publisherMessageId: undefined
        })
      })
    })

    describe('when publishing the metadata correction request fails', () => {
      test('should audit the failed collection, continue publishing, and acknowledge the batch', async () => {
        const error = new Error('SNS unavailable')

        vi.mocked(publishMetadataCorrectionRequest)
          .mockRejectedValueOnce(error)
          .mockResolvedValueOnce({
            messageId: 'metadata-correction-message-456',
            message: '{}',
            topicArn: 'arn:aws:sns:us-east-1:000000000000:kms-dev-metadata-correction-requests.fifo'
          })

        const result = await cmrKeywordEventsListener({
          Records: [
            {
              messageId: 'message-123',
              body: JSON.stringify({
                Type: 'Notification',
                Message: JSON.stringify({
                  EventType: 'UPDATED',
                  Scheme: 'sciencekeywords',
                  UUID: '1234',
                  VersionName: '20.1',
                  OldKeywordObject: OLD_SCIENCE_KEYWORD_OBJECT,
                  NewKeywordObject: NEW_SCIENCE_KEYWORD_OBJECT,
                  Timestamp: '2026-04-21T00:00:00.000Z'
                })
              })
            }
          ]
        })

        expect(publishMetadataCorrectionRequest).toHaveBeenCalledTimes(2)
        expect(persistMetadataCorrectionAuditLog).toHaveBeenCalledWith({
          status: 'failed',
          collectionConceptId: 'C1000000000-PROV',
          publishedVersionName: '20.1',
          source: 'cmrKeywordEventsListener',
          messageId: 'message-123',
          keywordEvent: {
            eventType: 'UPDATED',
            scheme: 'sciencekeywords',
            uuid: '1234',
            oldKeywordObject: OLD_SCIENCE_KEYWORD_OBJECT,
            newKeywordObject: NEW_SCIENCE_KEYWORD_OBJECT,
            timestamp: '2026-04-21T00:00:00.000Z'
          },
          outcome: 'correction-request-publish-failed',
          error
        })

        expect(logger.error).toHaveBeenCalledWith(
          '[consumer] Failed to publish metadata correction request',
          expect.objectContaining({
            collectionConceptId: 'C1000000000-PROV',
            messageId: 'message-123',
            eventType: 'UPDATED',
            scheme: 'sciencekeywords',
            uuid: '1234',
            error: expect.objectContaining({
              message: 'SNS unavailable'
            })
          })
        )

        expect(persistMetadataCorrectionNoOpAuditLog).not.toHaveBeenCalled()
        expect(result).toEqual({
          batchItemFailures: []
        })
      })

      test('should acknowledge a malformed event even when its failure audit cannot be saved', async () => {
        vi.mocked(persistMetadataCorrectionWorkflowFailureAuditLog).mockRejectedValueOnce(
          new Error('Audit unavailable')
        )

        const result = await cmrKeywordEventsListener({
          Records: [{
            messageId: 'malformed-event',
            body: 'not-json'
          }]
        })

        expect(result).toEqual({ batchItemFailures: [] })
        expect(publishMetadataCorrectionRequest).not.toHaveBeenCalled()
        expect(logger.error).toHaveBeenCalledWith(
          'Failed to persist keyword event processing failure',
          expect.objectContaining({
            messageId: 'malformed-event',
            error: expect.objectContaining({ message: 'Audit unavailable' })
          })
        )
      })

      test('should log an audit failure without retrying the keyword event', async () => {
        vi.mocked(publishMetadataCorrectionRequest).mockRejectedValue(new Error('SNS unavailable'))
        vi.mocked(persistMetadataCorrectionAuditLog).mockRejectedValue(
          new Error('Audit unavailable')
        )

        const result = await cmrKeywordEventsListener({
          Records: [
            {
              messageId: 'message-123',
              body: JSON.stringify({
                Type: 'Notification',
                Message: JSON.stringify({
                  EventType: 'UPDATED',
                  Scheme: 'sciencekeywords',
                  UUID: '1234'
                })
              })
            }
          ]
        })

        expect(logger.error).toHaveBeenCalledWith(
          '[consumer] Failed to persist correction request publish failure',
          {
            collectionConceptId: expect.any(String),
            publishId: 'n/a',
            publishedVersionName: 'n/a',
            messageId: 'message-123',
            error: expect.objectContaining({
              message: 'Audit unavailable'
            })
          }
        )

        expect(result).toEqual({
          batchItemFailures: []
        })
      })
    })
  })

  describe('when a discovered collection concept id belongs to a provider that is not enabled', () => {
    test('skips publishing it and logs a debug message, while still publishing for enabled providers', async () => {
      process.env.CMR_WRITEBACK_PROVIDERS = 'PROV'
      vi.mocked(getCmrCollectionConceptIds).mockResolvedValue([
        'C1000000000-PROV',
        'C2000000000-OTHER'
      ])

      const result = await cmrKeywordEventsListener({
        Records: [
          {
            messageId: 'message-123',
            body: JSON.stringify({
              Type: 'Notification',
              Message: JSON.stringify({
                EventType: 'UPDATED',
                Scheme: 'sciencekeywords',
                UUID: '1234',
                VersionName: '20.1'
              })
            })
          }
        ]
      })

      expect(publishMetadataCorrectionRequest).toHaveBeenCalledTimes(1)
      expect(publishMetadataCorrectionRequest).toHaveBeenCalledWith(
        expect.objectContaining({ collectionConceptId: 'C1000000000-PROV' })
      )

      expect(logger.debug).toHaveBeenCalledWith(
        expect.stringContaining('collectionConceptId=C2000000000-OTHER providerId=OTHER')
      )

      expect(result).toEqual({
        batchItemFailures: []
      })
    })

    test('drops the event entirely when no discovered collection belongs to an enabled provider', async () => {
      process.env.CMR_WRITEBACK_PROVIDERS = 'OTHER'

      const result = await cmrKeywordEventsListener({
        Records: [
          {
            messageId: 'message-123',
            body: JSON.stringify({
              Type: 'Notification',
              Message: JSON.stringify({
                EventType: 'UPDATED',
                Scheme: 'sciencekeywords',
                UUID: '1234'
              })
            })
          }
        ]
      })

      expect(publishMetadataCorrectionRequest).not.toHaveBeenCalled()
      // Collections were found for the keyword, so this is not the "no collections found"
      // no-op case -- it's dropped purely because neither provider is enabled.
      expect(persistMetadataCorrectionNoOpAuditLog).not.toHaveBeenCalled()
      expect(result).toEqual({
        batchItemFailures: []
      })
    })
  })
})
