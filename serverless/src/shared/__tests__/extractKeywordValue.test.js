import {
  describe,
  expect,
  test
} from 'vitest'

import { extractKeywordValue } from '../extractKeywordValue'

describe('extractKeywordValue', () => {
  test('should extract only controlled science levels without mutating DetailedVariable', () => {
    const scienceKeyword = {
      Category: 'EARTH SCIENCE',
      Topic: 'OCEANS',
      Term: 'OCEAN TEMPERATURE',
      VariableLevel1: 'SEA SURFACE TEMPERATURE',
      VariableLevel2: 'SKIN TEMPERATURE',
      VariableLevel3: 'MEASURED TEMPERATURE',
      DetailedVariable: 'Sub-skin Sea Surface Temperature'
    }

    expect(extractKeywordValue({
      scheme: 'ScienceKeywords',
      path: ['ScienceKeywords', 0],
      umm: { ScienceKeywords: [scienceKeyword] }
    })).toEqual({
      Category: 'EARTH SCIENCE',
      Topic: 'OCEANS',
      Term: 'OCEAN TEMPERATURE',
      VariableLevel1: 'SEA SURFACE TEMPERATURE',
      VariableLevel2: 'SKIN TEMPERATURE',
      VariableLevel3: 'MEASURED TEMPERATURE'
    })

    expect(scienceKeyword.DetailedVariable).toBe('Sub-skin Sea Surface Temperature')
  })

  test('should normalize controlled UMM-C location fields without mapping DetailedLocation', () => {
    expect(extractKeywordValue({
      scheme: 'locations',
      path: ['LocationKeywords', 0],
      umm: {
        LocationKeywords: [
          {
            Category: 'CONTINENT',
            Type: 'NORTH AMERICA',
            Subregion1: 'CANADA',
            Subregion2: 'ALBERTA',
            Subregion3: 'CALGARY',
            DetailedLocation: 'DOWNTOWN'
          }
        ]
      }
    })).toEqual({
      LocationCategory: 'CONTINENT',
      LocationType: 'NORTH AMERICA',
      LocationSubregion1: 'CANADA',
      LocationSubregion2: 'ALBERTA',
      LocationSubregion3: 'CALGARY',
      LocationSubregion4: ''
    })
  })

  test('should normalize chronounits from UMM-C field names to KMS field names', () => {
    expect(extractKeywordValue({
      scheme: 'chronounits',
      path: ['PaleoTemporalCoverages', 0, 'ChronostratigraphicUnits', 0],
      umm: {
        PaleoTemporalCoverages: [
          {
            ChronostratigraphicUnits: [
              {
                Eon: 'PHANEROZOIC',
                Era: 'CENOZOIC',
                Period: 'QUATERNARY',
                Epoch: 'HOLOCENE',
                Stage: 'MEGHALAYAN',
                DetailedClassification: 'LATE'
              }
            ]
          }
        ]
      }
    })).toEqual({
      Eon: 'PHANEROZOIC',
      Era: 'CENOZOIC',
      Period: 'QUATERNARY',
      Epoch: 'HOLOCENE',
      Age: 'MEGHALAYAN',
      SubAge: 'LATE'
    })
  })

  test('should normalize related URL content type fields into the expected lookup shape', () => {
    expect(extractKeywordValue({
      scheme: 'rucontenttype',
      path: ['RelatedUrls', 0],
      umm: {
        RelatedUrls: [
          {
            URLContentType: 'DistributionURL',
            Type: 'GET DATA',
            Subtype: 'DIRECT DOWNLOAD'
          }
        ]
      }
    })).toEqual({
      URLContentType: 'DistributionURL',
      Type: 'GET DATA',
      Subtype: 'DIRECT DOWNLOAD'
    })
  })

  test('should normalize ISO topic category validation paths before reading UMM-C', () => {
    expect(extractKeywordValue({
      scheme: 'isotopiccategory',
      path: ['IsoTopicCategories', 0],
      umm: {
        ISOTopicCategories: ['BOUNDARIES']
      }
    })).toBe('BOUNDARIES')
  })

  test('should unwrap ProductLevelId when the scheme is normalized to lowercase', () => {
    expect(extractKeywordValue({
      scheme: 'productlevelid',
      path: ['ProcessingLevel'],
      umm: {
        ProcessingLevel: {
          Id: '2'
        }
      }
    })).toBe('2')
  })

  test('should unwrap format strings for DataFormat and GranuleDataFormat', () => {
    expect(extractKeywordValue({
      scheme: 'DataFormat',
      path: ['ArchiveAndDistributionInformation', 'FileArchiveInformation', 0],
      umm: {
        ArchiveAndDistributionInformation: {
          FileArchiveInformation: [
            {
              Format: 'Binary'
            }
          ]
        }
      }
    })).toBe('Binary')

    expect(extractKeywordValue({
      scheme: 'GranuleDataFormat',
      path: ['RelatedUrls', 0, 'GetData'],
      umm: {
        RelatedUrls: [
          {
            GetData: {
              Format: 'xml'
            }
          }
        ]
      }
    })).toBe('xml')
  })

  test('should unwrap a data format when the validator supplies a normalized scheme name', () => {
    expect(extractKeywordValue({
      scheme: 'dataformat',
      path: ['ArchiveAndDistributionInformation', 'FileArchiveInformation', 0],
      umm: {
        ArchiveAndDistributionInformation: {
          FileArchiveInformation: [
            {
              Format: 'Binary'
            }
          ]
        }
      }
    })).toBe('Binary')
  })

  test('should return the raw value for schemes without special normalization', () => {
    const scienceKeyword = {
      Category: 'EARTH SCIENCE',
      Topic: 'ATMOSPHERE'
    }

    expect(extractKeywordValue({
      scheme: 'sciencekeywords',
      path: ['ScienceKeywords', 0],
      umm: {
        ScienceKeywords: [scienceKeyword]
      }
    })).toEqual(scienceKeyword)
  })

  test('should fall back to an empty path when one is not provided', () => {
    expect(extractKeywordValue({
      scheme: 'DataFormat',
      umm: {
        Format: 'Binary'
      }
    })).toBe('Binary')
  })
})
