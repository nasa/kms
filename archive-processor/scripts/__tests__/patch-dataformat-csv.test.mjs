import assert from 'node:assert/strict'
import {
  mkdtemp,
  readFile,
  rm
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { parse } from 'csv/sync'

import { patchDataFormatArchives, patchDataFormatCsv } from '../patch-dataformat-csv.mjs'

const UUID = 'f7fd0224-feaa-4a30-b5c1-0af088017f76'
const HEADER = '"Short_Name","Long_Name","UUID"'
// Actual row shapes and UUIDs from the UAT 24.8 archive.
const BEFORE = [
  '"Keyword Version: 24.8"', HEADER,
  `"NetCDF","${UUID}"`,
  '"Not Provided","c7c7819e-4805-4b0a-819e-82b453e8fdd0"',
  '"Multiple","2e5c9035-16fc-438d-85a4-d7e26e233516"'
].join('\n')
const AFTER = [
  '"Keyword Version: 24.8"', HEADER,
  `"NetCDF","","${UUID}"`,
  '"Not Provided","","c7c7819e-4805-4b0a-819e-82b453e8fdd0"',
  '"Multiple","","2e5c9035-16fc-438d-85a4-d7e26e233516"', ''
].join('\n')

test('inserts the missing field without changing keyword values or UUIDs', () => {
  assert.deepEqual(patchDataFormatCsv(BEFORE), {
    csv: AFTER,
    patchedRows: 3
  })

  assert.deepEqual(parse(AFTER, {
    columns: true,
    from_line: 2
  })[0], {
    Short_Name: 'NetCDF',
    Long_Name: '',
    UUID
  })
})

test('leaves valid files unchanged and repeated runs do not patch them again', () => {
  assert.deepEqual(patchDataFormatCsv(AFTER), {
    csv: AFTER,
    patchedRows: 0
  })

  const valid = `"Current","Keep long name","${UUID}"\n`
  assert.equal(patchDataFormatCsv(`${BEFORE}\n${valid}`).csv, `${AFTER}${valid}`)
})

test('handles quoted commas, escaped quotes, multiline values, and CRLF', () => {
  const csv = `"Version"\r\n${HEADER}\r\n"Format, ""example""\r\ncontinued","${UUID}"\r\n`
  const patched = patchDataFormatCsv(csv)
  assert.equal(patched.patchedRows, 1)
  assert.deepEqual(parse(patched.csv, { from_line: 2 })[1], ['Format, "example"\r\ncontinued', '', UUID])
})

test('rejects unknown headers, extra columns, and missing or invalid UUIDs', () => {
  const invalidRows = ['"Name","Long name"', '"Name","",""', `"Name","","${UUID}","extra"`]
  invalidRows.forEach((row) => {
    assert.throws(() => patchDataFormatCsv(`"Version"\n${HEADER}\n${row}`), /Unexpected/)
  })

  assert.throws(() => patchDataFormatCsv(BEFORE.replace(HEADER, '"Short_Name","UUID"')), /header/)
})

const setup = async (t, apply = false, failUpload = false) => {
  const outputDirectory = await mkdtemp(join(tmpdir(), 'kms-736-'))
  t.after(() => rm(outputDirectory, {
    recursive: true,
    force: true
  }))

  const requests = []
  const s3 = {
    send: async (command) => {
      requests.push(command)
      if (command.constructor.name === 'ListObjectsV2Command') {
        return command.input.ContinuationToken
          ? { Contents: [{ Key: '24.9/dataformat.csv' }] }
          : {
            Contents: [{ Key: '24.8/DataFormat.csv' }, { Key: '24.8/platforms.csv' }, { Key: 'draft/DataFormat.csv' }],
            IsTruncated: true,
            NextContinuationToken: 'next'
          }
      }

      if (command.constructor.name === 'GetObjectCommand') {
        return {
          Body: { transformToString: async () => (command.input.Key.startsWith('24.8/') ? BEFORE : AFTER) },
          ETag: '"original-etag"',
          Metadata: { source: 'archive' }
        }
      }

      if (failUpload) throw new Error('PreconditionFailed')

      return {}
    }
  }

  return {
    requests,
    outputDirectory,
    run: () => patchDataFormatArchives({
      s3,
      bucket: 'test-bucket',
      apply,
      outputDirectory,
      log: () => {}
    })
  }
}

test('default dry-run downloads across pages, writes a preview, and never uploads', async (t) => {
  const { run, requests, outputDirectory } = await setup(t)
  assert.deepEqual(await run(), {
    changedFiles: 1,
    patchedRows: 3
  })

  assert.equal(await readFile(join(outputDirectory, '24.8/DataFormat.csv'), 'utf8'), AFTER)
  assert.equal(requests.filter((r) => r.constructor.name === 'PutObjectCommand').length, 0)
  assert.deepEqual(requests.filter((r) => r.constructor.name === 'GetObjectCommand').map((r) => r.input.Key), [
    '24.8/DataFormat.csv', '24.9/dataformat.csv'
  ])
})

test('apply uploads only changed Data Format CSVs to the exact original key', async (t) => {
  const { run, requests } = await setup(t, true)
  await run()
  assert.deepEqual(requests.filter((r) => r.constructor.name === 'PutObjectCommand').map((r) => r.input), [{
    Bucket: 'test-bucket',
    Key: '24.8/DataFormat.csv',
    Body: AFTER,
    ContentType: 'text/csv',
    Metadata: { source: 'archive' },
    IfMatch: '"original-etag"'
  }])
})

test('stops on upload failure without retrying or advancing to another file', async (t) => {
  const { run, requests } = await setup(t, true, true)
  await assert.rejects(run(), /PreconditionFailed/)
  assert.equal(requests.filter((r) => r.constructor.name === 'PutObjectCommand').length, 1)
  assert.equal(requests.filter((r) => r.constructor.name === 'GetObjectCommand').length, 1)
})

test('requires an explicit bucket', async () => {
  await assert.rejects(patchDataFormatArchives({ s3: {} }), /S3_BUCKET_NAME/)
})
