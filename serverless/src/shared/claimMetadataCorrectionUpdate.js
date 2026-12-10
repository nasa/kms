import { getMetadataCorrectionPublishCollection } from '@/shared/documentDbClient'

/**
 * Claims one update-triggered enqueue attempt per collection and publication.
 * The stored IDs represent attempts, not successful writebacks. Failed enqueues remain
 * claimed and are audited by the listener instead of retried by another keyword event.
 */
export const claimMetadataCorrectionUpdate = async (publishId, collectionConceptId) => {
  const collection = await getMetadataCorrectionPublishCollection()
  // Store the publish ID in _id to use DocumentDB's automatic index; no extra index is needed.
  const filter = { _id: publishId }
  const update = { $addToSet: { collectionConceptIds: collectionConceptId } }

  try {
    // $addToSet checks membership and adds atomically. An existing ID makes no change,
    // so modifiedCount tells us whether this listener won the enqueue attempt.
    const result = await collection.updateOne(filter, update, { upsert: true })

    return result.upsertedCount === 1 || result.modifiedCount === 1
  } catch (error) {
    if (error.code !== 11000) throw error

    // Another listener may create the publish document first. Retry only the atomic
    // claim without inserting; this does not retry a correction or an SNS publish.
    const result = await collection.updateOne(filter, update)

    return result.modifiedCount === 1
  }
}
