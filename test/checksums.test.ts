import { describe, expect, it } from 'vitest'

import { decodeAwsChunkedBody } from '../src/s3/aws-chunked.js'
import {
  crc32Base64,
  crc64NvmeBase64,
} from '../src/s3/checksums.js'
import type { AuthContext } from '../src/s3/sigv4.js'

const encoder = new TextEncoder()
const unsignedAuth: AuthContext = {
  accessKey: 'test',
  ownerId: 'root',
  payloadHash: 'STREAMING-UNSIGNED-PAYLOAD-TRAILER',
  requestSignature: '0'.repeat(64),
  amzDate: '20260719T000000Z',
  credentialScope: '20260719/us-east-1/s3/aws4_request',
  signingKey: Buffer.alloc(32),
  signedHeaders: ['host'],
  presigned: false,
}

describe('S3 checksums', () => {
  it('matches the standard CRC32 and CRC64NVME check vectors', async () => {
    const input = encoder.encode('123456789')
    expect(crc32Base64(input)).toBe('y/Q5Jg==')
    expect(await crc64NvmeBase64(input)).toBe('rosUhgp5mIg=')
  })

  it('validates an unsigned aws-chunked CRC64NVME trailer', async () => {
    const payload = Buffer.from('crc64 trailer payload')
    const checksum = await crc64NvmeBase64(payload)
    const wireBody = Buffer.concat([
      Buffer.from(`${payload.byteLength.toString(16)}\r\n`),
      payload,
      Buffer.from(
        `\r\n0\r\nx-amz-checksum-crc64nvme:${checksum}\r\n\r\n`,
      ),
    ])
    const decoded = decodeAwsChunkedBody(
      awsChunkedRequest(wireBody, payload.byteLength, 'x-amz-checksum-crc64nvme'),
      unsignedAuth,
    )

    expect(Buffer.from(await readAll(decoded.body!))).toEqual(payload)
  })

  it('rejects a bad CRC64NVME trailer', async () => {
    const payload = Buffer.from('bad trailer')
    const wireBody = Buffer.concat([
      Buffer.from(`${payload.byteLength.toString(16)}\r\n`),
      payload,
      Buffer.from(
        '\r\n0\r\nx-amz-checksum-crc64nvme:AAAAAAAAAAA=\r\n\r\n',
      ),
    ])
    const decoded = decodeAwsChunkedBody(
      awsChunkedRequest(wireBody, payload.byteLength, 'x-amz-checksum-crc64nvme'),
      unsignedAuth,
    )

    await expect(readAll(decoded.body!)).rejects.toMatchObject({
      code: 'BadDigest',
    })
  })

  it('rejects an oversized wire chunk before allocating its declared size', async () => {
    const request = awsChunkedRequest(
      Buffer.from('4000001\r\n'),
      64 * 1024 * 1024 + 1,
      'x-amz-checksum-crc32',
    )
    const decoded = decodeAwsChunkedBody(request, unsignedAuth)

    await expect(readAll(decoded.body!)).rejects.toMatchObject({
      code: 'InvalidRequest',
    })
  })

  it('cancels the source request body when a decoded stream is abandoned', async () => {
    let cancelled = false
    let sent = false
    const source = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (!sent) {
          controller.enqueue(Buffer.from('3\r\nabc\r\n'))
          sent = true
        }
      },
      cancel() {
        cancelled = true
      },
    })
    const request = awsChunkedRequest(
      source,
      3,
      'x-amz-checksum-crc32',
    )
    const decoded = decodeAwsChunkedBody(request, unsignedAuth)
    const reader = decoded.body!.getReader()

    expect(Buffer.from((await reader.read()).value!)).toEqual(Buffer.from('abc'))
    await reader.cancel()
    expect(cancelled).toBe(true)
  })
})

function awsChunkedRequest(
  body: BodyInit,
  decodedLength: number,
  trailer: string,
): Request {
  return new Request('http://localhost/bucket/key', {
    method: 'PUT',
    headers: {
      'content-encoding': 'aws-chunked',
      'x-amz-decoded-content-length': String(decodedLength),
      'x-amz-trailer': trailer,
    },
    body,
    ...(body instanceof ReadableStream
      ? ({ duplex: 'half' } as unknown as RequestInit)
      : {}),
  })
}

async function readAll(body: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  const chunks: Uint8Array[] = []
  let length = 0
  const reader = body.getReader()
  try {
    while (true) {
      const result = await reader.read()
      if (result.done) {
        break
      }
      chunks.push(result.value)
      length += result.value.byteLength
    }
  } finally {
    reader.releaseLock()
  }
  const output = new Uint8Array(length)
  let offset = 0
  for (const chunk of chunks) {
    output.set(chunk, offset)
    offset += chunk.byteLength
  }
  return output
}
