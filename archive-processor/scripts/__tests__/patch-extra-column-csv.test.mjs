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

import { patchExtraColumnArchives, patchExtraColumnCsv } from '../patch-extra-column-csv.mjs'

const csvOf = (...lines) => lines.join('\n')

// Actual row shapes and UUIDs from the archives; the first and last rows are valid neighbours.
const CASES = {
  platforms: {
    header: '"Basis","Category","Sub_Category","Short_Name","Long_Name","UUID"',
    before: [
      '"Space-based Platforms","Space Stations/Crewed Spacecraft","Space Station","ISS","International Space Station","93c5d18c-be62-46c4-9545-42f73a854d85"',
      '"Space-based Platforms","Space Stations/Crewed Spacecraft","Space Station","ISS","MUSES","Multiple-User System for Earth Sensing","cf915b86-38c0-4450-827c-6640c54a555b"',
      '"Models/Analyses","Data Analysis","Environmental Modeling","Soil Characteristics","CONUS-Soil","Conterminous United States Soil Characteristics Data","e798b5b2-e34b-41bf-97f8-f1efd6a93300"',
      '"Models/Analyses","Data Analysis","Environmental Modeling","Soil Characteristics","","252a24e5-6f62-40df-86b3-59ef0d38283f"'
    ],
    after: [
      '"Space-based Platforms","Space Stations/Crewed Spacecraft","Space Station","ISS","International Space Station","93c5d18c-be62-46c4-9545-42f73a854d85"',
      '"Space-based Platforms","Space Stations/Crewed Spacecraft","Space Station","MUSES","Multiple-User System for Earth Sensing","cf915b86-38c0-4450-827c-6640c54a555b"',
      '"Models/Analyses","Data Analysis","Environmental Modeling","CONUS-Soil","Conterminous United States Soil Characteristics Data","e798b5b2-e34b-41bf-97f8-f1efd6a93300"',
      '"Models/Analyses","Data Analysis","Environmental Modeling","Soil Characteristics","","252a24e5-6f62-40df-86b3-59ef0d38283f"'
    ],
    patchedRows: 2
  },
  projects: {
    header: '"Bucket","Short_Name","Long_Name","UUID"',
    before: [
      '"NOT APPLICABLE","NOT APPLICABLE","","3a5acc8e-67d2-4466-93d0-3807757f5172"',
      '"NOT APPLICABLE","NOT APPLICABLE","NOT APPLICABLE","","f8ba1e6c-675d-40e0-97c2-ca2b69081e97"',
      '"A - C","AA","ARCATLAS","a30ac9a7-82b0-42b6-93db-2764bd7535ca"'
    ],
    after: [
      '"NOT APPLICABLE","NOT APPLICABLE","","3a5acc8e-67d2-4466-93d0-3807757f5172"',
      '"NOT APPLICABLE","NOT APPLICABLE","","f8ba1e6c-675d-40e0-97c2-ca2b69081e97"',
      '"A - C","AA","ARCATLAS","a30ac9a7-82b0-42b6-93db-2764bd7535ca"'
    ],
    patchedRows: 1
  },
  measurementname: {
    header: '"Context_Medium","Object","Quantity","UUID"',
    before: [
      '"atmosphere","cloud_top","air","ea2f6ff0-4ea2-4a85-af8a-fd29d7e5bf75"',
      '"atmosphere","cloud_top","air","temperature","f721be74-a590-4147-8af4-f2804aea4c0b"',
      '"atmosphere","cloud_top","frozen_water_particle","size","a0d8392c-e0e8-4884-950d-29162dccb14b"',
      '"atmosphere","cloud_top","liquid_water_particle","size","f4f7a865-befc-439b-8b6d-bb43ba772ba9"',
      '"atmosphere","cloud_top","temperature","968803f5-490d-41fd-8bdd-7fdd20428004"'
    ],
    after: [
      '"atmosphere","cloud_top","air","ea2f6ff0-4ea2-4a85-af8a-fd29d7e5bf75"',
      '"atmosphere","cloud_top","air","f721be74-a590-4147-8af4-f2804aea4c0b"',
      '"atmosphere","cloud_top","frozen_water_particle","a0d8392c-e0e8-4884-950d-29162dccb14b"',
      '"atmosphere","cloud_top","liquid_water_particle","f4f7a865-befc-439b-8b6d-bb43ba772ba9"',
      '"atmosphere","cloud_top","temperature","968803f5-490d-41fd-8bdd-7fdd20428004"'
    ],
    patchedRows: 3
  }
}

const VERSION = '"Keyword Version: 15.5","Revision: N/A"'
const before = (scheme) => csvOf(VERSION, CASES[scheme].header, ...CASES[scheme].before)
const after = (scheme) => csvOf(VERSION, CASES[scheme].header, ...CASES[scheme].after, '')

Object.keys(CASES).forEach((scheme) => {
  test(`${scheme}: repairs the extra-column rows and leaves valid rows unchanged`, () => {
    assert.deepEqual(patchExtraColumnCsv(before(scheme), scheme), {
      csv: after(scheme),
      patchedRows: CASES[scheme].patchedRows
    })
  })

  test(`${scheme}: a repaired file is not patched again`, () => {
    assert.deepEqual(patchExtraColumnCsv(after(scheme), scheme), {
      csv: after(scheme),
      patchedRows: 0
    })
  })
})

test('repaired rows keep the leaf name, hierarchy, and original UUID under the right headers', () => {
  const named = (scheme) => parse(after(scheme), {
    columns: true,
    from_line: 2
  })

  assert.deepEqual(named('platforms')[1], {
    Basis: 'Space-based Platforms',
    Category: 'Space Stations/Crewed Spacecraft',
    Sub_Category: 'Space Station',
    Short_Name: 'MUSES',
    Long_Name: 'Multiple-User System for Earth Sensing',
    UUID: 'cf915b86-38c0-4450-827c-6640c54a555b'
  })

  assert.deepEqual(named('platforms')[2], {
    Basis: 'Models/Analyses',
    Category: 'Data Analysis',
    Sub_Category: 'Environmental Modeling',
    Short_Name: 'CONUS-Soil',
    Long_Name: 'Conterminous United States Soil Characteristics Data',
    UUID: 'e798b5b2-e34b-41bf-97f8-f1efd6a93300'
  })

  assert.deepEqual(named('projects')[1], {
    Bucket: 'NOT APPLICABLE',
    Short_Name: 'NOT APPLICABLE',
    Long_Name: '',
    UUID: 'f8ba1e6c-675d-40e0-97c2-ca2b69081e97'
  })

  assert.deepEqual(named('measurementname')[1], {
    Context_Medium: 'atmosphere',
    Object: 'cloud_top',
    Quantity: 'air',
    UUID: 'f721be74-a590-4147-8af4-f2804aea4c0b'
  })
})

test('matches the scheme case-insensitively and preserves CRLF', () => {
  const crlf = before('projects').replaceAll('\n', '\r\n')
  assert.equal(patchExtraColumnCsv(crlf, 'Projects').csv, after('projects').replaceAll('\n', '\r\n'))
})

test('rejects unknown schemes, unknown headers, and malformed rows that are not a confirmed pattern', () => {
  const { header } = CASES.projects
  const invalidRows = [
    // Extra column, but not the confirmed NOT APPLICABLE row.
    '"A - C","A - C","AA","ARCATLAS","a30ac9a7-82b0-42b6-93db-2764bd7535ca"',
    // The confirmed values with a different UUID must not be repaired.
    '"NOT APPLICABLE","NOT APPLICABLE","NOT APPLICABLE","","3a5acc8e-67d2-4466-93d0-3807757f5172"',
    '"A - C","a30ac9a7-82b0-42b6-93db-2764bd7535ca"',
    '"A - C","AA","ARCATLAS",""'
  ]
  invalidRows.forEach((row) => {
    assert.throws(() => patchExtraColumnCsv(csvOf(VERSION, header, row), 'projects'), /Unexpected projects row/)
  })

  // A row that is confirmed for one scheme is not a known pattern in another.
  assert.throws(() => patchExtraColumnCsv(csvOf(VERSION, header, CASES.measurementname.before[1]), 'projects'), /Unexpected/)
  assert.throws(() => patchExtraColumnCsv(before('projects').replace(header, '"Bucket","Short_Name","UUID"'), 'projects'), /header/)
  assert.throws(() => patchExtraColumnCsv(before('projects'), 'dataformat'), /Unsupported scheme/)
})

const setup = async (t, apply = false, failUpload = false) => {
  const outputDirectory = await mkdtemp(join(tmpdir(), 'kms-737-'))
  t.after(() => rm(outputDirectory, {
    recursive: true,
    force: true
  }))

  const objects = {
    '15.5/platforms.csv': before('platforms'),
    '15.5/sciencekeywords.csv': 'not,a,target',
    '15.5/rdf.xml': '<rdf/>',
    'draft/projects.csv': before('projects'),
    '8.1/Projects.csv': before('projects'),
    '9.0/MeasurementName.csv': before('measurementname'),
    '25.4/projects.csv': after('projects')
  }
  const requests = []
  const s3 = {
    send: async (command) => {
      requests.push(command)
      if (command.constructor.name === 'ListObjectsV2Command') {
        const keys = Object.keys(objects)

        return command.input.ContinuationToken
          ? { Contents: keys.slice(4).map((Key) => ({ Key })) }
          : {
            Contents: keys.slice(0, 4).map((Key) => ({ Key })),
            IsTruncated: true,
            NextContinuationToken: 'next'
          }
      }

      if (command.constructor.name === 'GetObjectCommand') {
        return {
          Body: { transformToString: async () => objects[command.input.Key] },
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
    of: (name) => requests.filter((r) => r.constructor.name === name).map((r) => r.input),
    run: () => patchExtraColumnArchives({
      s3,
      bucket: 'test-bucket',
      apply,
      outputDirectory,
      log: () => {}
    })
  }
}

test('default dry-run downloads only the three schemes across pages, writes previews, and never uploads', async (t) => {
  const { run, of, outputDirectory } = await setup(t)
  assert.deepEqual(await run(), {
    changedFiles: 3,
    patchedRows: 6
  })

  assert.equal(await readFile(join(outputDirectory, '15.5/platforms.csv'), 'utf8'), after('platforms'))
  assert.equal(await readFile(join(outputDirectory, '9.0/MeasurementName.csv'), 'utf8'), after('measurementname'))
  assert.equal(of('PutObjectCommand').length, 0)
  assert.deepEqual(of('GetObjectCommand').map((input) => input.Key), [
    '15.5/platforms.csv', '8.1/Projects.csv', '9.0/MeasurementName.csv', '25.4/projects.csv'
  ])
})

test('apply uploads only changed archives to the exact original key', async (t) => {
  const { run, of } = await setup(t, true)
  await run()
  assert.deepEqual(of('PutObjectCommand'), [
    ['15.5/platforms.csv', after('platforms')],
    ['8.1/Projects.csv', after('projects')],
    ['9.0/MeasurementName.csv', after('measurementname')]
  ].map(([Key, Body]) => ({
    Bucket: 'test-bucket',
    Key,
    Body,
    ContentType: 'text/csv',
    Metadata: { source: 'archive' },
    IfMatch: '"original-etag"'
  })))
})

test('stops on upload failure without retrying or advancing to another file', async (t) => {
  const { run, of } = await setup(t, true, true)
  await assert.rejects(run(), /PreconditionFailed/)
  assert.equal(of('PutObjectCommand').length, 1)
  assert.equal(of('GetObjectCommand').length, 1)
})

test('names the archive when it stops on an unrecognised row', async () => {
  const s3 = {
    send: async (command) => (command.constructor.name === 'ListObjectsV2Command'
      ? { Contents: [{ Key: '8.1/projects.csv' }] }
      : { Body: { transformToString: async () => csvOf(VERSION, CASES.projects.header, '"A - C","AA"') } })
  }
  await assert.rejects(patchExtraColumnArchives({
    s3,
    bucket: 'test-bucket',
    log: () => {}
  }), /^Error: 8\.1\/projects\.csv: Unexpected projects row/)
})

test('requires an explicit bucket', async () => {
  await assert.rejects(patchExtraColumnArchives({ s3: {} }), /S3_BUCKET_NAME/)
})
