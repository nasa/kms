import { mkdir, writeFile } from 'node:fs/promises'
import {
  dirname,
  join,
  resolve
} from 'node:path'
import { pathToFileURL } from 'node:url'

import {
  GetObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client
} from '@aws-sdk/client-s3'
import { parse, stringify } from 'csv/sync'
import { validate as isUuid } from 'uuid'

export const patchDataFormatCsv = (csv) => {
  // Parse CSV records rather than split on commas: quoted names may contain commas or newlines.
  const rows = parse(csv, {
    bom: true, // Strip an optional invisible byte order mark so it does not become part of the first field.
    relax_column_count: true // Allow two-value legacy rows so we can insert the missing Long_Name field below.
  })
  if (JSON.stringify(rows[1]) !== JSON.stringify(['Short_Name', 'Long_Name', 'UUID'])) {
    throw new Error('Unexpected Data Format CSV header')
  }

  let patchedRows = 0
  // Skip the version metadata and column headers; patch only keyword data rows.
  rows.slice(2).forEach((row) => {
    // KMS-736: these legacy rows omitted Long_Name, leaving Short_Name followed by UUID.
    if (row.length === 2 && row[0].trim() && isUuid(row[1].trim())) {
      row.splice(1, 0, '')
      patchedRows += 1
    } else if (row.length !== 3 || !row[0].trim() || !isUuid(row[2].trim())) {
      throw new Error(`Unexpected Data Format row: ${JSON.stringify(row)}`)
    }
  })

  return {
    patchedRows,
    csv: patchedRows ? stringify(rows, {
      quoted: true,
      quoted_empty: true,
      record_delimiter: csv.includes('\r\n') ? '\r\n' : '\n'
    }) : csv
  }
}

export const patchDataFormatArchives = async ({
  s3,
  bucket,
  apply = false,
  outputDirectory = 'tmp/kms-736-dataformat-patch',
  log = console.log
}) => {
  if (!bucket) throw new Error('Set S3_BUCKET_NAME to the target archive bucket')
  let continuationToken
  let changedFiles = 0
  let patchedRows = 0
  // Process sequentially; preserve exact S3 key casing and never touch other schemes or Draft.
  /* eslint-disable no-await-in-loop, no-restricted-syntax, no-continue */
  do {
    const page = await s3.send(new ListObjectsV2Command({
      Bucket: bucket,
      ContinuationToken: continuationToken
    }))
    // Key is the object's path within the S3 bucket, for example "24.8/DataFormat.csv".
    for (const { Key: key } of page.Contents || []) {
      // Only process <version>/DataFormat.csv (case-insensitive); skip Draft and all other S3 objects.
      if (!/^[a-z\d][a-z\d._-]*\/dataformat\.csv$/i.test(key) || /^draft\//i.test(key)) continue
      const source = await s3.send(new GetObjectCommand({
        Bucket: bucket,
        Key: key
      }))
      const original = await source.Body.transformToString()
      const patched = patchDataFormatCsv(original)
      if (!patched.patchedRows) continue

      const previewPath = join(outputDirectory, key)
      await mkdir(dirname(previewPath), { recursive: true })
      await writeFile(previewPath, patched.csv)
      if (apply) {
        // Do not overwrite an archive changed by another process after this download.
        if (!source.ETag) throw new Error(`Missing ETag for ${key}`)
        await s3.send(new PutObjectCommand({
          Bucket: bucket,
          Key: key,
          Body: patched.csv,
          ContentType: source.ContentType || 'text/csv',
          Metadata: source.Metadata,
          IfMatch: source.ETag
        }))
      }

      changedFiles += 1
      patchedRows += patched.patchedRows
      log(`${apply ? 'UPLOADED' : 'PREVIEW'} ${key}: ${patched.patchedRows} rows; local copy: ${previewPath}`)
    }

    continuationToken = page.IsTruncated ? page.NextContinuationToken : undefined
  } while (continuationToken)

  /* eslint-enable no-await-in-loop, no-restricted-syntax, no-continue */
  log(`${changedFiles} files; ${patchedRows} rows ${apply ? 'patched in S3' : 'would be patched; no uploads performed'}.`)

  return {
    changedFiles,
    patchedRows
  }
}

// Run S3 operations only when launched as a script, not when tests import the functions above.
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const args = process.argv.slice(2)
  if (args.some((arg) => arg !== '--apply')) {
    console.error('Usage: S3_BUCKET_NAME=<bucket> node archive-processor/scripts/patch-dataformat-csv.mjs [--apply]')
    process.exitCode = 1
  } else {
    patchDataFormatArchives({
      s3: new S3Client({ maxAttempts: 1 }),
      bucket: process.env.S3_BUCKET_NAME,
      apply: args.includes('--apply')
    }).catch((error) => {
      console.error(`Data Format patch stopped: ${error.message}`)
      process.exitCode = 1
    })
  }
}
