import { describe, expect, it } from 'vitest'

import {
  parseCompleteMultipartXml,
  parseCreateBucketRegion,
  parseDeleteObjectsXml,
} from '../src/s3/xml.js'

describe('S3 control XML parsing', () => {
  it('preserves object-key whitespace and decodes built-in XML entities', () => {
    const parsed = parseDeleteObjectsXml(
      '<?xml version="1.0" encoding="UTF-8"?>' +
        '<Delete xmlns="http://s3.amazonaws.com/doc/2006-03-01/">' +
        '<Object><Key>  a&amp;b  </Key></Object><Quiet> false </Quiet>' +
        '</Delete>',
    )

    expect(parsed).toEqual({ keys: ['  a&b  '], quiet: false })
  })

  it('rejects malformed XML, declarations with entities, and wrong roots', () => {
    expect(() =>
      parseDeleteObjectsXml('<Delete><Object><Key>a</Delete>'),
    ).toThrowError(expect.objectContaining({ code: 'MalformedXML' }))
    expect(() =>
      parseDeleteObjectsXml(
        '<!DOCTYPE Delete [<!ENTITY x "target">]>' +
          '<Delete><Object><Key>&x;</Key></Object></Delete>',
      ),
    ).toThrowError(expect.objectContaining({ code: 'MalformedXML' }))
    expect(() => parseCreateBucketRegion('<Other/>')).toThrowError(
      expect.objectContaining({ code: 'MalformedXML' }),
    )
  })

  it('trims multipart numeric and ETag fields without changing object keys', () => {
    expect(
      parseCompleteMultipartXml(
        '<CompleteMultipartUpload><Part>' +
          '<PartNumber> 1 </PartNumber><ETag> "abc" </ETag>' +
          '</Part></CompleteMultipartUpload>',
      ),
    ).toEqual([{ partNumber: 1, etag: '"abc"' }])
  })
})
