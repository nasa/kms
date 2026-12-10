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

/**
 * KMS-737: every confirmed extra-column row, keyed by scheme.
 *
 * Each of these concepts sat one level deeper in the hierarchy than its scheme has CSV columns, so
 * the legacy export wrote one value too many and pushed the UUID out from under the UUID header.
 * A repair only applies when the whole row matches `from` exactly (every value and the UUID); it is
 * then replaced by `to`. Nothing is inferred, so an unrecognised malformed row stops the run rather
 * than being guessed at.
 *
 * How each `to` row was confirmed against the public API:
 * - MUSES: 15.5 through 16.3 nested it under ISS. Every archive from 16.4 on, and the live concept
 *   (broader: "Space Station"), has it directly under Space Station, so the extra value is ISS.
 * - CONUS-Soil: only exists in 8.1 through 8.5.9, nested under the "Soil Characteristics" node.
 *   Platforms are looked up by Short_Name, so the leaf name stays in Short_Name and the node that
 *   was occupying that column is dropped, the same shape as the MUSES repair.
 * - Projects NOT APPLICABLE: a NOT APPLICABLE leaf under a NOT APPLICABLE parent under the
 *   NOT APPLICABLE bucket. The three values are identical, so dropping one loses nothing, and the
 *   result is exactly what the current exporter writes for this UUID (25.0 and later).
 * - Measurement Name cloud_top rows: a Quantity nested under an existing
 *   Context_Medium/Object/Quantity path. The repaired row is what the current exporter writes for
 *   the same UUIDs (25.0 and later). Moving the leaf into Quantity instead was rejected because
 *   "atmosphere","cloud_top","temperature" already belongs to a different concept.
 */
export const REPAIRS = {
  platforms: {
    header: ['Basis', 'Category', 'Sub_Category', 'Short_Name', 'Long_Name', 'UUID'],
    rows: [{
      from: ['Space-based Platforms', 'Space Stations/Crewed Spacecraft', 'Space Station', 'ISS', 'MUSES', 'Multiple-User System for Earth Sensing', 'cf915b86-38c0-4450-827c-6640c54a555b'],
      to: ['Space-based Platforms', 'Space Stations/Crewed Spacecraft', 'Space Station', 'MUSES', 'Multiple-User System for Earth Sensing', 'cf915b86-38c0-4450-827c-6640c54a555b']
    }, {
      from: ['Models/Analyses', 'Data Analysis', 'Environmental Modeling', 'Soil Characteristics', 'CONUS-Soil', 'Conterminous United States Soil Characteristics Data', 'e798b5b2-e34b-41bf-97f8-f1efd6a93300'],
      to: ['Models/Analyses', 'Data Analysis', 'Environmental Modeling', 'CONUS-Soil', 'Conterminous United States Soil Characteristics Data', 'e798b5b2-e34b-41bf-97f8-f1efd6a93300']
    }]
  },
  projects: {
    header: ['Bucket', 'Short_Name', 'Long_Name', 'UUID'],
    rows: [{
      from: ['NOT APPLICABLE', 'NOT APPLICABLE', 'NOT APPLICABLE', '', 'f8ba1e6c-675d-40e0-97c2-ca2b69081e97'],
      to: ['NOT APPLICABLE', 'NOT APPLICABLE', '', 'f8ba1e6c-675d-40e0-97c2-ca2b69081e97']
    }]
  },
  measurementname: {
    header: ['Context_Medium', 'Object', 'Quantity', 'UUID'],
    rows: [{
      from: ['atmosphere', 'cloud_top', 'air', 'temperature', 'f721be74-a590-4147-8af4-f2804aea4c0b'],
      to: ['atmosphere', 'cloud_top', 'air', 'f721be74-a590-4147-8af4-f2804aea4c0b']
    }, {
      from: ['atmosphere', 'cloud_top', 'frozen_water_particle', 'size', 'a0d8392c-e0e8-4884-950d-29162dccb14b'],
      to: ['atmosphere', 'cloud_top', 'frozen_water_particle', 'a0d8392c-e0e8-4884-950d-29162dccb14b']
    }, {
      from: ['atmosphere', 'cloud_top', 'liquid_water_particle', 'size', 'f4f7a865-befc-439b-8b6d-bb43ba772ba9'],
      to: ['atmosphere', 'cloud_top', 'liquid_water_particle', 'f4f7a865-befc-439b-8b6d-bb43ba772ba9']
    }]
  }
}

// Matches <version>/<scheme>.csv for the three schemes above; the scheme is captured for lookup.
const ARCHIVE_KEY_PATTERN = new RegExp(`^[a-z\\d][a-z\\d._-]*/(${Object.keys(REPAIRS).join('|')})\\.csv$`, 'i')

export const patchExtraColumnCsv = (csv, scheme) => {
  const repair = REPAIRS[String(scheme).toLowerCase()]
  if (!repair) throw new Error(`Unsupported scheme: ${scheme}`)

  // Parse CSV records rather than split on commas: quoted names may contain commas or newlines.
  const rows = parse(csv, {
    bom: true, // Strip an optional invisible byte order mark so it does not become part of the first field.
    relax_column_count: true // Allow the over-long legacy rows so they can be matched and replaced below.
  })
  if (JSON.stringify(rows[1]) !== JSON.stringify(repair.header)) {
    throw new Error(`Unexpected ${scheme} CSV header`)
  }

  const replacements = new Map(repair.rows.map(({ from, to }) => [JSON.stringify(from), to]))
  let patchedRows = 0
  // Skip the version metadata and column headers; patch only keyword data rows.
  rows.slice(2).forEach((row, index) => {
    const replacement = replacements.get(JSON.stringify(row))
    if (replacement) {
      rows[index + 2] = [...replacement]
      patchedRows += 1
    } else if (row.length !== repair.header.length || !isUuid(row.at(-1).trim())) {
      throw new Error(`Unexpected ${scheme} row: ${JSON.stringify(row)}`)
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

export const patchExtraColumnArchives = async ({
  s3,
  bucket,
  apply = false,
  outputDirectory = 'tmp/kms-737-extra-column-patch',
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
    // Key is the object's path within the S3 bucket, for example "15.5/platforms.csv".
    for (const { Key: key } of page.Contents || []) {
      // Only process the three affected schemes (case-insensitive); skip Draft and all other S3 objects.
      const [, scheme] = key.match(ARCHIVE_KEY_PATTERN) || []
      if (!scheme || /^draft\//i.test(key)) continue
      const source = await s3.send(new GetObjectCommand({
        Bucket: bucket,
        Key: key
      }))
      const original = await source.Body.transformToString()
      let patched
      try {
        patched = patchExtraColumnCsv(original, scheme)
      } catch (error) {
        // Name the archive so an unrecognised row can be found and reviewed.
        throw new Error(`${key}: ${error.message}`)
      }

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
    console.error('Usage: S3_BUCKET_NAME=<bucket> node archive-processor/scripts/patch-extra-column-csv.mjs [--apply]')
    process.exitCode = 1
  } else {
    patchExtraColumnArchives({
      s3: new S3Client({ maxAttempts: 1 }),
      bucket: process.env.S3_BUCKET_NAME,
      apply: args.includes('--apply')
    }).catch((error) => {
      console.error(`Extra-column patch stopped: ${error.message}`)
      process.exitCode = 1
    })
  }
}
