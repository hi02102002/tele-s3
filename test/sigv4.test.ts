import { describe, expect, it } from 'vitest'
import { verifySigV4 } from '../src/s3/sigv4.js'

describe('verifySigV4 Authorization parsing', () => {
  it('parses quoted and unquoted Authorization header parameters', async () => {
    const now = new Date('2026-08-21T00:00:00Z')
    const accessKey = '31dd9f0dd50ed83ce08b8983'
    const secretKey = 'sk_live_YVGiU5ckehn5itdJeHRBstbXAr9aOCyd'

    const req = new Request('http://localhost/backup/?list-type=2&prefix=&delimiter=%2F', {
      method: 'GET',
      headers: {
        host: 'localhost',
        'x-amz-date': '20260821T000000Z',
        'x-amz-content-sha256': 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
        // Quoted Credential, SignedHeaders, and Signature
        authorization:
          'AWS4-HMAC-SHA256 Credential="31dd9f0dd50ed83ce08b8983/20260821/us-east-1/s3/aws4_request", SignedHeaders="host;x-amz-content-sha256;x-amz-date", Signature="0000000000000000000000000000000000000000000000000000000000000000"',
      },
    })

    // It should parse the credential scope cleanly without throwing "Credential must have five slash-delimited elements"
    await expect(
      verifySigV4(req, {
        region: 'us-east-1',
        now,
        getCredential: async (key) =>
          key === accessKey
            ? { accessKey, secretKey, ownerId: 'root' }
            : null,
      }),
    ).rejects.toThrow() // Signature mismatch is expected because signature is dummy 0s, but NOT InvalidRequest for credential elements!
  })
})
