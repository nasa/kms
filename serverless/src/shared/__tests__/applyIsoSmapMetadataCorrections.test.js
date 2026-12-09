import { readFileSync } from 'fs'
import { join } from 'path'

import { describe, expect } from 'vitest'

import { applyIsoSmapMetadataCorrections } from '../applyIsoSmapMetadataCorrections'
import { ISO_19115_SCHEME_EDITORS } from '../Iso19115DomEditor'
import Iso19115MetadataPathEditor from '../Iso19115MetadataPathEditor'

const mockIsoSmap = readFileSync(
  join(__dirname, '../__mocks__/iso-smap.xml'),
  'utf-8'
)

describe('when applying isotopiccategory ISO-SMAP corrections', () => {
  test('should replace existing isotopiccategory correctly', () => {
    const editor = new Iso19115MetadataPathEditor(mockIsoSmap)

    const correction = {
      scheme: 'isotopiccategory',
      action: 'replace',
      newKeywordObject: { ISOTopicCategory: 'oceans' },
      oldKeywordObject: { ISOTopicCategory: 'climatology' }
    }

    const config = ISO_19115_SCHEME_EDITORS.isotopiccategory
    const success = config(editor, correction)

    expect(success).toBe(true)

    const updatedXml = editor.serialize()
    expect(updatedXml).toContain('<gmd:MD_TopicCategoryCode>oceans</gmd:MD_TopicCategoryCode>')
  })

  test('should delete existing isotopiccategory correctly', () => {
    const editor = new Iso19115MetadataPathEditor(mockIsoSmap)

    const correction = {
      scheme: 'isotopiccategory',
      action: 'delete',
      oldKeywordObject: { ISOTopicCategory: 'water' }
    }

    const config = ISO_19115_SCHEME_EDITORS.isotopiccategory
    const success = config(editor, correction)

    expect(success).toBe(true)

    const updatedXml = editor.serialize()
    expect(updatedXml).not.toContain('<gmd:MD_TopicCategoryCode>water</gmd:MD_TopicCategoryCode>')
  })

  test('should leave valid topic categories unchanged when replacement text is identical', async () => {
    const metadataPayload = '<?xml version="1.0" encoding="UTF-8"?>\n'
      + '<gmd:DS_Series xmlns:gmi="http://www.isotc211.org/2005/gmi" xmlns:gmd="http://www.isotc211.org/2005/gmd">'
      + '<gmd:seriesMetadata><gmi:MI_Metadata><gmd:identificationInfo><gmd:MD_DataIdentification>'
      + '<gmd:topicCategory><gmd:MD_TopicCategoryCode>environment</gmd:MD_TopicCategoryCode></gmd:topicCategory>'
      + '<gmd:topicCategory><gmd:MD_TopicCategoryCode>economy</gmd:MD_TopicCategoryCode></gmd:topicCategory>'
      + '</gmd:MD_DataIdentification></gmd:identificationInfo></gmi:MI_Metadata></gmd:seriesMetadata></gmd:DS_Series>'

    const result = await applyIsoSmapMetadataCorrections({
      metadataPayload,
      corrections: ['environment', 'economy'].map((value) => ({
        scheme: 'isotopiccategory',
        action: 'replace',
        oldKeywordObject: { ISOTopicCategory: value },
        newKeywordObject: { ISOTopicCategory: value }
      }))
    })

    expect(result.correctedMetadata).toBe(metadataPayload)
  })
})

describe('when applying productlevelid ISO-SMAP corrections', () => {
  test('should replace existing productlevelid correctly', () => {
    const editor = new Iso19115MetadataPathEditor(mockIsoSmap)

    const correction = {
      scheme: 'productlevelid',
      action: 'replace',
      oldKeywordObject: { ProductLevelId: '3' },
      newKeywordObject: { ProductLevelId: '5' }
    }

    const config = ISO_19115_SCHEME_EDITORS.productlevelid
    const success = config(editor, correction)

    expect(success).toBe(true)

    const updatedXml = editor.serialize()
    // 1. Data Identification location
    expect(updatedXml).toMatch(/<gmd:processingLevel>.*<gco:CharacterString>5<\/gco:CharacterString>/s)
    // 2. Image Description location
    expect(updatedXml).toMatch(/<gmd:contentInfo>.*<gco:CharacterString>5<\/gco:CharacterString>/s)
    expect(updatedXml).not.toContain('<gco:CharacterString>3</gco:CharacterString>')
  })

  test('should delete existing productlevelid correctly', () => {
    const editor = new Iso19115MetadataPathEditor(mockIsoSmap)

    const correction = {
      scheme: 'productlevelid',
      action: 'delete',
      oldKeywordObject: { ProductLevelId: '3' }
    }

    const config = ISO_19115_SCHEME_EDITORS.productlevelid
    const success = config(editor, correction)

    expect(success).toBe(true)

    const updatedXml = editor.serialize()

    // Verify that the Identifier block is completely gone from both expected locations
    expect(updatedXml).not.toContain('gov.nasa.esdis.umm.processinglevelid')
    expect(updatedXml).not.toContain('<gco:CharacterString>3</gco:CharacterString>')

    // Verify that parent wrappers are also removed
    expect(updatedXml).not.toContain('<gmd:processingLevel>')
    expect(updatedXml).not.toContain('<gmd:processingLevelCode>')
  })
})

describe('when applying sciencekeywords ISO-SMAP corrections', () => {
  test('should replace existing science keyword correctly', () => {
    const editor = new Iso19115MetadataPathEditor(mockIsoSmap)
    const correction = {
      scheme: 'sciencekeywords',
      action: 'replace',
      oldKeywordObject: {
        Category: 'EARTH SCIENCE',
        Topic: 'ATMOSPHERE',
        Term: 'AEROSOLS',
        VariableLevel1: '',
        VariableLevel2: '',
        VariableLevel3: '',
        DetailedVariable: ''
      },
      newKeywordObject: {
        Category: 'EARTH SCIENCE',
        Topic: 'OCEANS',
        Term: 'MARINE SEDIMENTS',
        VariableLevel1: 'PARTICLE SIZE',
        VariableLevel2: '',
        VariableLevel3: '',
        DetailedVariable: ''
      }
    }

    const config = ISO_19115_SCHEME_EDITORS.sciencekeywords
    const success = config(editor, correction)

    expect(success).toBe(true)

    // Verify the XML was updated
    const updatedXml = editor.serialize()
    expect(updatedXml).toContain('EARTH SCIENCE &gt; OCEANS &gt; MARINE SEDIMENTS &gt; PARTICLE SIZE')
    expect(updatedXml).not.toContain('EARTH SCIENCE &gt; ATMOSPHERE &gt; AEROSOLS')
  })

  test('should delete existing science keyword block correctly', () => {
    const editor = new Iso19115MetadataPathEditor(mockIsoSmap)
    const correction = {
      scheme: 'sciencekeywords',
      action: 'delete',
      oldKeywordObject: {
        Category: 'EARTH SCIENCE',
        Topic: 'ATMOSPHERE',
        Term: 'AEROSOLS',
        VariableLevel1: '',
        VariableLevel2: '',
        VariableLevel3: '',
        DetailedVariable: ''
      }
    }

    const config = ISO_19115_SCHEME_EDITORS.sciencekeywords

    const success = config(editor, correction)

    expect(success).toBe(true)

    // Verify the XML no longer contains the MD_Keywords block
    const updatedXml = editor.serialize()
    expect(updatedXml).not.toContain('EARTH SCIENCE &gt; ATMOSPHERE &gt; AEROSOLS')
  })
})

describe('when applying platforms ISO-SMAP corrections', () => {
  test('should replace existing platform keyword correctly', () => {
    const editor = new Iso19115MetadataPathEditor(mockIsoSmap)

    const correction = {
      scheme: 'platforms',
      action: 'replace',
      oldKeywordObject: { ShortName: 'AQUA' },
      newKeywordObject: {
        ShortName: 'AQUA'
      },
      newLongName: 'New Platform Description'
    }

    const config = ISO_19115_SCHEME_EDITORS.platforms
    const success = config(editor, correction)

    expect(success).toBe(true)

    const updatedXml = editor.serialize()
    expect(updatedXml).toContain('AQUA &gt; New Platform Description')
    expect(updatedXml).not.toContain('AQUA &gt; Earth Observing System')
  })

  test('should delete existing platform keyword block correctly', () => {
    const editor = new Iso19115MetadataPathEditor(mockIsoSmap)
    const correction = {
      scheme: 'platforms',
      action: 'delete',
      oldKeywordObject: { ShortName: 'AQUA' }
    }

    const config = ISO_19115_SCHEME_EDITORS.platforms
    const success = config(editor, correction)

    expect(success).toBe(true)

    // Verify the specific keyword is gone
    const updatedXml = editor.serialize()
    expect(updatedXml).not.toContain('AQUA &gt; Earth Observing System, AQUA')
    expect(updatedXml).toContain('TERRA &gt; Earth Observing System, TERRA (AM-1)')
  })
})

describe('when applying instruments ISO-SMAP corrections', () => {
  test('should replace existing instrument keyword correctly', () => {
    const editor = new Iso19115MetadataPathEditor(mockIsoSmap)

    // Example: Replace "MODIS > Earth Observing System"
    const correction = {
      scheme: 'instruments',
      action: 'replace',
      oldKeywordObject: { ShortName: 'MODIS' },
      newKeywordObject: {
        ShortName: 'MODIS-1'
      },
      newLongName: 'New Instrument Description'
    }

    const config = ISO_19115_SCHEME_EDITORS.instruments
    const success = config(editor, correction)

    expect(success).toBe(true)

    const updatedXml = editor.serialize()
    expect(updatedXml).toContain('MODIS-1 &gt; New Instrument Description')
    expect(updatedXml).not.toContain('MODIS &gt; Moderate-Resolution Imaging Spectroradiometer')
  })

  test('should delete existing instrument keyword block correctly', () => {
    const editor = new Iso19115MetadataPathEditor(mockIsoSmap)
    const correction = {
      scheme: 'instruments',
      action: 'delete',
      oldKeywordObject: { ShortName: 'ATLAS' }
    }

    const config = ISO_19115_SCHEME_EDITORS.instruments
    const success = config(editor, correction)

    expect(success).toBe(true)

    // Verify the specific keyword is gone
    const updatedXml = editor.serialize()
    expect(updatedXml).not.toContain('ATLAS &gt; Advanced Topographic Laser Altimeter System')
    expect(updatedXml).toContain('MODIS &gt; Moderate-Resolution Imaging Spectroradiometer')
  })
})

describe('when applying locations ISO-SMAP corrections', () => {
  test('should replace existing location correctly', () => {
    const editor = new Iso19115MetadataPathEditor(mockIsoSmap)
    const correction = {
      scheme: 'locations',
      action: 'replace',
      oldKeywordObject: {
        LocationCategory: 'CONTINENT',
        LocationType: 'NORTH AMERICA',
        LocationSubregion1: 'CANADA',
        LocationSubregion2: 'ALBERTA',
        LocationSubregion3: '',
        LocationSubregion4: ''
      },
      newKeywordObject: {
        LocationCategory: 'CONTINENT',
        LocationType: 'NORTH AMERICA',
        LocationSubregion1: 'MEXICO',
        LocationSubregion2: '',
        LocationSubregion3: '',
        LocationSubregion4: ''
      }
    }

    const config = ISO_19115_SCHEME_EDITORS.locations
    const success = config(editor, correction)

    expect(success).toBe(true)

    // Verify the XML was updated
    const updatedXml = editor.serialize()
    expect(updatedXml).toContain('CONTINENT &gt; NORTH AMERICA &gt; MEXICO')
    expect(updatedXml).not.toContain('Continent &gt; North America &gt; Canada &gt; Alberta')
  })

  test('should delete existing locations block correctly', () => {
    const editor = new Iso19115MetadataPathEditor(mockIsoSmap)
    const correction = {
      scheme: 'locations',
      action: 'delete',
      oldKeywordObject: {
        LocationCategory: 'Continent',
        LocationType: 'North America',
        LocationSubregion1: 'Greenland',
        LocationSubregion2: '',
        LocationSubregion3: '',
        LocationSubregion4: ''
      }
    }

    const config = ISO_19115_SCHEME_EDITORS.locations

    const success = config(editor, correction)

    expect(success).toBe(true)

    // Verify the XML no longer contains the MD_Keywords block
    const updatedXml = editor.serialize()
    expect(updatedXml).not.toContain('Continent &gt; North America &gt; Greenland')
  })
})

describe('when applying projects ISO-SMAP corrections', () => {
  test('should replace existing projects in descriptive keyword list correctly', () => {
    const editor = new Iso19115MetadataPathEditor(mockIsoSmap)

    const correction = {
      scheme: 'projects',
      action: 'replace',
      oldKeywordObject: { ShortName: 'MEASURES' },
      newKeywordObject: {
        ShortName: 'MEASURES-1'
      },
      newLongName: 'New Project Description'
    }

    const config = ISO_19115_SCHEME_EDITORS.projects
    const success = config(editor, correction)

    expect(success).toBe(true)

    const updatedXml = editor.serialize()
    expect(updatedXml).toContain('MEASURES-1 &gt; New Project Description')
    expect(updatedXml).not.toContain('MEASURES &gt; Making Earth System Data Records for Use in Research Environments')
  })

  test('should delete existing project keyword block correctly', () => {
    const editor = new Iso19115MetadataPathEditor(mockIsoSmap)
    const correction = {
      scheme: 'projects',
      action: 'delete',
      oldKeywordObject: { ShortName: 'MEASURES' }
    }

    const config = ISO_19115_SCHEME_EDITORS.projects
    const success = config(editor, correction)

    expect(success).toBe(true)

    // Verify the specific keyword is gone
    const updatedXml = editor.serialize()
    expect(updatedXml).not.toContain('MEASURES &gt; Making Earth System Data Records for Use in Research Environments')
    expect(updatedXml).toContain('MAGIA &gt; Structure, Stratigraphy, and Sedimentology North of the Antarctic Peninsula')
  })
})

describe('when applying dataformat ISO-19115 corrections', () => {
  test('should replace existing dataformat correctly', () => {
    const editor = new Iso19115MetadataPathEditor(mockIsoSmap)

    const correction = {
      scheme: 'dataformat',
      action: 'replace',
      oldKeywordObject: { ShortName: 'HDF5' },
      newKeywordObject: { ShortName: 'NetCDF-4' }
    }

    const config = ISO_19115_SCHEME_EDITORS.dataformat
    const success = config(editor, correction)

    expect(success).toBe(true)

    const updatedXml = editor.serialize()
    // Verify the value was updated within the gco:CharacterString element
    expect(updatedXml).toContain('<gco:CharacterString>NetCDF-4</gco:CharacterString>')
    expect(updatedXml).not.toContain('<gco:CharacterString>HDF5</gco:CharacterString>')
  })

  test('should delete existing dataformat correctly', () => {
    const editor = new Iso19115MetadataPathEditor(mockIsoSmap)

    const correction = {
      scheme: 'dataformat',
      action: 'delete',
      oldKeywordObject: { ShortName: 'HDF5' }
    }

    const config = ISO_19115_SCHEME_EDITORS.dataformat
    const success = config(editor, correction)

    expect(success).toBe(true)

    const updatedXml = editor.serialize()

    expect(updatedXml).not.toContain('<gco:CharacterString>HDF5</gco:CharacterString>')
  })
})

describe('applyIsoSmapMetadataCorrections coverage', () => {
  test('should gracefully handle an unknown scheme in corrections', async () => {
    const params = {
      metadataPayload: '<gmi:MI_Metadata xmlns:gmi="http://www.isotc211.org/2005/gmi"></gmi:MI_Metadata>',
      corrections: [
        {
          scheme: 'unknownScheme', // This will trigger the !delegate check on line 38
          action: 'replace'
        }
      ]
    }

    const result = await applyIsoSmapMetadataCorrections(params)

    // Ensure it processed without crashing
    expect(result.correctionCount).toBe(0)
    expect(result.correctionsApplied).toEqual([])
  })

  test('should return stubbed response when metadataPayload is missing', async () => {
    const params = {
      metadataPayload: null, // Triggers line 27-32
      corrections: []
    }

    const result = await applyIsoSmapMetadataCorrections(params)

    expect(result.correctedMetadata).toBeUndefined()
    expect(result.correctionCount).toBe(0)
  })

  test('should push to correctionsApplied when a correction is successfully applied', async () => {
    const params = {
      metadataPayload: mockIsoSmap,
      corrections: [
        {
          scheme: 'projects',
          action: 'delete',
          oldKeywordObject: { ShortName: 'MEASURES' }
        }
      ]
    }

    const result = await applyIsoSmapMetadataCorrections(params)

    // Now result.correctionCount will be 1
    expect(result.correctionCount).toBe(1)
    expect(result.correctionsApplied).toHaveLength(1)
    expect(result.correctionsApplied[0].scheme).toBe('projects')

    // Verify metadata was updated
    expect(result.correctedMetadata).not.toContain('MEASURES')
  })
})
