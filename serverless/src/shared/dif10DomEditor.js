import {
  CONTROLLED_LOCATION_KEYWORD_FIELDS,
  CONTROLLED_SCIENCE_KEYWORD_FIELDS,
  CSV_FIELDS,
  DIF10_FIELDS
} from './redis-path-store/helpers/constants'
import XmlMetadataPathEditor, { sequentialValueReplace } from './XmlMetadataPathEditor'
import { trimString } from './XmlUtils'

// Wrap a block-style scheme config in the shared editor contract used by the DIF10 delegate.
const blockScheme = (config) => (editor, correction) => editor.updateBlockNode(correction, config)
// Wrap a leaf-value scheme config in the shared editor contract used by the DIF10 delegate.
const leafScheme = (config) => (editor, correction) => editor.updateLeafNode(correction, config)
// Wrap a scalar/root-field scheme config in the shared editor contract used by the DIF10 delegate.
const scalarScheme = (config) => (editor, correction) => editor.updateScalarNode(correction, config)

// Keyword replacements are not requests to add optional descriptive names. The shared
// XML setter appends missing children, which can put Long_Name after Instrument (or
// other later siblings) and violate DIF10's sequence. Only update names already present.
const existingField = (fieldPath) => ({ editor, targetNode }) => (
  Boolean(editor.getNestedElement(targetNode, fieldPath))
)

// PlatformTypeEnum in UmmCommon_1.2.xsd, included by CMR's dif_v10.2.xsd.
// Keep the exact schema spelling even when the published keyword is uppercase.
const platformTypes = new Map([
  'Not provided',
  'Not applicable',
  'Aircraft',
  'Balloons/Rockets',
  'Earth Observation Satellites',
  'In Situ Land-based Platforms',
  'In Situ Ocean-based Platforms',
  'Interplanetary Spacecraft',
  'Maps/Charts/Photographs',
  'Models/Analyses',
  'Navigation Platforms',
  'Solar/Space Observation Satellites',
  'Space Stations/Manned Spacecraft',
  'Space Stations/Crewed Spacecraft'
].map((type) => [type.toLowerCase(), type]))

const resolvePlatformType = ({ correction, editor, targetNode }) => {
  const basis = trimString(correction.newKeywordObject?.Basis).toLowerCase()
  const category = trimString(correction.newKeywordObject?.Category).toLowerCase()

  if (basis === 'water-based platforms' && category === 'vessels') {
    return 'In Situ Ocean-based Platforms'
  }

  if (basis === 'air-based platforms' && category === 'propeller') {
    return 'Aircraft'
  }

  // Unmapped and empty categories must never overwrite or remove a valid native Type.
  const currentType = editor.getNestedText(targetNode, DIF10_FIELDS.platformType)
  const type = platformTypes.get(category) ?? platformTypes.get(currentType.toLowerCase())

  if (!type) {
    throw new Error(`Cannot resolve required DIF10 Platform Type for ${correction.oldKeywordObject.ShortName}`)
  }

  return type
}

const ensurePlatformTypeFirst = (editor, platform) => {
  // The shared setter appends missing fields. DIF10 requires Type before Short_Name.
  const type = editor.getDirectChildElement(platform, DIF10_FIELDS.platformType)
  const [first] = editor.getElementChildren(platform)
  if (type !== first) platform.insertBefore(type, first)
}

/**
 * DIF10 scheme configuration for the shared XML path editor.
 *
 * The object keys here are the incoming KMS scheme names from `correction.scheme`
 * (for example `sciencekeywords`, `platforms`, or `providers`). The DIF10 delegate
 * lowercases `correction.scheme` and uses it to look up the matching function in
 * this map, so these keys are dispatch identifiers, not DIF10 XML tag names.
 *
 * Each scheme describes:
 * - the XPath used to find candidate DIF10 nodes
 * - how to match the current normalized keyword object from XML content
 * - how replacement values map back into DIF10 fields
 *
 * @type {Object.<string, Function>}
 */
export const DIF10_SCHEME_EDITORS = {
  sciencekeywords: blockScheme({
    nodeXPath: '//DIF/Science_Keywords',
    // Detailed_Variable is provider-owned text, not a field to match or rewrite from KMS.
    find: {
      fieldPaths: DIF10_FIELDS.sciencekeywords,
      valueKeys: CONTROLLED_SCIENCE_KEYWORD_FIELDS
    },
    // Example correction input:
    // {
    //   scheme: 'sciencekeywords',
    //   action: 'replace',
    //   oldKeywordObject: {
    //     Category: 'EARTH SCIENCE',
    //     Topic: 'ATMOSPHERE',
    //     Term: 'AEROSOLS'
    //   },
    //   newKeywordObject: {
    //     Category: 'EARTH SCIENCE',
    //     Topic: 'OCEANS',
    //     Term: 'MARINE SEDIMENTS'
    //   }
    // }
    //
    // sequentialValueReplace(...) maps the canonical keyword-object values back into the
    // ordered DIF10 XML fields:
    // - Category <- 'EARTH SCIENCE'
    // - Topic <- 'OCEANS'
    // - Term <- 'MARINE SEDIMENTS'
    replace: sequentialValueReplace(
      DIF10_FIELDS.sciencekeywords,
      CONTROLLED_SCIENCE_KEYWORD_FIELDS
    )
  }),
  locations: blockScheme({
    nodeXPath: '//DIF/Location',
    // Comparing Detailed_Location with empty LocationSubregion4 blocked otherwise valid renames.
    // Match/write only the controlled hierarchy so provider-owned detail is preserved unchanged.
    find: {
      fieldPaths: DIF10_FIELDS.locations,
      valueKeys: CONTROLLED_LOCATION_KEYWORD_FIELDS
    },
    replace: sequentialValueReplace(
      DIF10_FIELDS.locations,
      CONTROLLED_LOCATION_KEYWORD_FIELDS
    )
  }),
  chronounits: blockScheme({
    nodeXPath: '//DIF/Temporal_Coverage/Paleo_DateTime/Chronostratigraphic_Unit',
    find: {
      fieldPaths: DIF10_FIELDS.chronounits,
      valueKeys: CSV_FIELDS.chronounits
    },
    replace: sequentialValueReplace(
      DIF10_FIELDS.chronounits,
      CSV_FIELDS.chronounits
    )
  }),
  platforms: blockScheme({
    nodeXPath: '//DIF/Platform',
    find: {
      // Two platforms can have the same short name after a case correction.
      getPreferredIndex: ({ action, ummPath }) => (
        action === 'replace' && ummPath?.[0] === 'Platforms' ? ummPath[1] : undefined
      ),
      fieldPaths: [DIF10_FIELDS.shortName],
      valueKeys: [CSV_FIELDS.shortName]
    },
    replace: [
      {
        fieldPath: DIF10_FIELDS.platformType,
        source: {
          type: 'computed',
          getValue: resolvePlatformType
        }
      },
      {
        // XML field to write to
        fieldPath: DIF10_FIELDS.shortName,
        source: {
          // Key from newKeywordObject to read from
          type: 'value',
          key: CSV_FIELDS.shortName
        }
      },
      {
        // XML field to write to
        fieldPath: DIF10_FIELDS.longName,
        condition: existingField(DIF10_FIELDS.longName),
        source: {
          // Example correction input:
          // {
          //   scheme: 'platforms',
          //   action: 'replace',
          //   oldKeywordObject: {
          //     Basis: 'Space-based Platforms',
          //     Category: 'Earth Observation Satellites',
          //     SubCategory: '',
          //     ShortName: 'SPOT-4'
          //   },
          //   newKeywordObject: {
          //     Basis: 'Space-based Platforms',
          //     Category: 'Earth Observation Satellites',
          //     SubCategory: '',
          //     ShortName: 'SPOT-4-UPDATED'
          //   },
          //   newLongName: 'Systeme Observation de la Terre-4 Updated'
          // }
          //
          // This reads the replacement value directly from correction.newLongName
          // instead of taking it from the normalized keyword object.
          // Correction param to read from
          type: 'param',
          key: 'newLongName'
        }
      }
    ],
    afterReplace: ensurePlatformTypeFirst
  }),
  instruments: blockScheme({
    nodeXPath: '//DIF/Platform/Instrument',
    find: {
      fieldPaths: [DIF10_FIELDS.shortName],
      valueKeys: [
        // Keys from oldKeywordObject to compare against
        CSV_FIELDS.shortName
      ]
    },
    replace: [
      {
        // XML field to write to
        fieldPath: DIF10_FIELDS.shortName,
        source: {
          // Key from newKeywordObject to read from
          type: 'value',
          key: CSV_FIELDS.shortName
        }
      },
      {
        // XML field to write to
        fieldPath: DIF10_FIELDS.longName,
        condition: existingField(DIF10_FIELDS.longName),
        source: {
          // Correction param to read from
          type: 'param',
          key: 'newLongName'
        }
      }
    ]
  }),
  projects: blockScheme({
    nodeXPath: '//DIF/Project',
    find: {
      fieldPaths: [DIF10_FIELDS.shortName],
      valueKeys: [
        // Keys from oldKeywordObject to compare against
        CSV_FIELDS.shortName
      ]
    },
    replace: [
      {
        // XML field to write to
        fieldPath: DIF10_FIELDS.shortName,
        source: {
          // Key from newKeywordObject to read from
          type: 'value',
          key: CSV_FIELDS.shortName
        }
      },
      {
        // XML field to write to
        fieldPath: DIF10_FIELDS.longName,
        condition: existingField(DIF10_FIELDS.longName),
        source: {
          // Correction param to read from
          type: 'param',
          key: 'newLongName'
        }
      }
    ]
  }),
  providers: blockScheme({
    nodeXPath: '//DIF/Organization',
    find: {
      fieldPaths: [DIF10_FIELDS.providerShortName],
      valueKeys: [
        // Keys from oldKeywordObject to compare against
        CSV_FIELDS.shortName
      ]
    },
    replace: [
      {
        // XML field to write to
        fieldPath: DIF10_FIELDS.providerShortName,
        source: {
          // Key from newKeywordObject to read from
          type: 'value',
          key: CSV_FIELDS.shortName
        }
      },
      {
        // XML field to write to
        fieldPath: DIF10_FIELDS.providerLongName,
        condition: existingField(DIF10_FIELDS.providerLongName),
        source: {
          // Correction param to read from
          type: 'param',
          key: 'newLongName'
        }
      }
    ]
  }),
  rucontenttype: blockScheme({
    nodeXPath: '//DIF/Related_URL/URL_Content_Type',
    find: {
      fieldPaths: DIF10_FIELDS.rucontenttype,
      valueKeys: [
        // Keys from oldKeywordObject to compare against
        CSV_FIELDS.type,
        CSV_FIELDS.subtype
      ]
    },
    replace: sequentialValueReplace(
      DIF10_FIELDS.rucontenttype,
      CSV_FIELDS.rucontenttype.slice(1)
    ),
    removeNodeIfEmptyAfterReplace: true
  }),
  idnnode: blockScheme({
    nodeXPath: '//DIF/IDN_Node',
    find: {
      fieldPaths: [DIF10_FIELDS.shortName],
      valueKeys: [
        // Keys from oldKeywordObject to compare against
        CSV_FIELDS.shortName
      ]
    },
    replace: [
      {
        // XML field to write to
        fieldPath: DIF10_FIELDS.shortName,
        source: {
          // Example correction input:
          // {
          //   scheme: 'idnnode',
          //   action: 'replace',
          //   oldKeywordObject: {
          //     ShortName: 'CEOS'
          //   },
          //   newKeywordObject: {
          //     ShortName: 'AMD/NZ'
          //   },
          //   newLongName: 'Antarctic Master Directory/New Zealand'
          // }
          //
          // IDN nodes are modeled as a single free-form keyword value, so the normalized
          // correction object carries the replacement in `newKeywordObject.ShortName`.
          // Key from newKeywordObject to read from
          type: 'value',
          key: CSV_FIELDS.shortName
        }
      },
      {
        // XML field to write to
        fieldPath: DIF10_FIELDS.longName,
        condition: existingField(DIF10_FIELDS.longName),
        source: {
          // Correction param to read from
          type: 'param',
          key: 'newLongName'
        }
      }
    ]
  }),
  isotopiccategory: leafScheme({
    nodeXPath: '//DIF/ISO_Topic_Category'
  }),
  verticalresolutionrange: leafScheme({
    nodeXPath: '//DIF/Data_Resolution/Vertical_Resolution_Range',
    removeEmptyParent: true
  }),
  horizontalresolutionrange: leafScheme({
    nodeXPath: '//DIF/Data_Resolution/Horizontal_Resolution_Range',
    removeEmptyParent: true
  }),
  productlevelid: scalarScheme({
    // Example correction input:
    // {
    //   scheme: 'productlevelid',
    //   action: 'replace',
    //   oldKeywordObject: {
    //     ProductLevelId: 'NA'
    //   },
    //   newKeywordObject: {
    //     ProductLevelId: '1A'
    //   }
    // }
    //
    // Scalar schemes only update an existing node matching oldKeywordObject when supplied.
    nodeXPath: '//DIF/Product_Level_Id'
  })
}

/**
 * Creates a DOM-backed editor for a raw DIF10 XML payload.
 *
 * @param {string} metadataPayload Raw DIF10 XML string.
 * @returns {XmlMetadataPathEditor} Shared XML path editor instance.
 */
export const createDif10Editor = (metadataPayload) => new XmlMetadataPathEditor(metadataPayload)

export default DIF10_SCHEME_EDITORS
