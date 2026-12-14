import {
  beforeEach,
  describe,
  expect,
  test,
  vi
} from 'vitest'

import { getMetadataCorrectionPublishCollection } from '@/shared/documentDbClient'

import { claimMetadataCorrectionUpdate } from '../claimMetadataCorrectionUpdate'

vi.mock('@/shared/documentDbClient', () => ({
  getMetadataCorrectionPublishCollection: vi.fn()
}))

describe('when claiming a collection update for a publish', () => {
  const updateOne = vi.fn()
  const filter = { _id: 'publish-1' }
  const update = { $addToSet: { collectionConceptIds: 'C1-PROV' } }

  beforeEach(() => {
    vi.resetAllMocks()
    vi.mocked(getMetadataCorrectionPublishCollection).mockResolvedValue({ updateOne })
  })

  test('should claim the first collection while creating the publish document', async () => {
    updateOne.mockResolvedValue({
      upsertedCount: 1,
      modifiedCount: 0
    })

    await expect(claimMetadataCorrectionUpdate('publish-1', 'C1-PROV')).resolves.toBe(true)
    expect(updateOne).toHaveBeenCalledExactlyOnceWith(filter, update, { upsert: true })
  })

  test('should claim another collection in an existing publish', async () => {
    updateOne.mockResolvedValue({
      upsertedCount: 0,
      modifiedCount: 1
    })

    await expect(claimMetadataCorrectionUpdate('publish-1', 'C1-PROV')).resolves.toBe(true)
  })

  test('should skip a collection already claimed by another keyword event', async () => {
    updateOne.mockResolvedValue({
      modifiedCount: 0,
      upsertedCount: 0
    })

    await expect(claimMetadataCorrectionUpdate('publish-1', 'C1-PROV')).resolves.toBe(false)
  })

  test('should skip the same collection after concurrent document creation', async () => {
    updateOne.mockRejectedValueOnce({ code: 11000 })
      .mockResolvedValueOnce({ modifiedCount: 0 })

    await expect(claimMetadataCorrectionUpdate('publish-1', 'C1-PROV')).resolves.toBe(false)
    expect(updateOne).toHaveBeenNthCalledWith(2, filter, update)
  })

  test('should still claim a different collection after concurrent document creation', async () => {
    updateOne.mockRejectedValueOnce({ code: 11000 })
      .mockResolvedValueOnce({ modifiedCount: 1 })

    await expect(claimMetadataCorrectionUpdate('publish-1', 'C1-PROV')).resolves.toBe(true)
    expect(updateOne).toHaveBeenCalledTimes(2)
  })

  test('should propagate database failures rather than queue without a claim', async () => {
    updateOne.mockRejectedValue(new Error('Database unavailable'))

    await expect(claimMetadataCorrectionUpdate('publish-1', 'C1-PROV'))
      .rejects.toThrow('Database unavailable')

    expect(updateOne).toHaveBeenCalledTimes(1)
  })

  test('should propagate a failed concurrency recheck', async () => {
    updateOne.mockRejectedValueOnce({ code: 11000 })
      .mockRejectedValueOnce(new Error('Recheck failed'))

    await expect(claimMetadataCorrectionUpdate('publish-1', 'C1-PROV'))
      .rejects.toThrow('Recheck failed')
  })
})
