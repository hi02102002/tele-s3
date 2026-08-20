import { createHash, createHmac } from 'node:crypto'

import { Crc32Checksum, Crc64NvmeChecksum } from './checksums.js'
import { errors } from './errors.js'
import type { AuthContext } from './sigv4.js'

const EMPTY_SHA256 = createHash('sha256').update('').digest('hex')
const MAX_CHUNK_HEADER_BYTES = 8 * 1024
const MAX_AWS_CHUNK_BYTES = 64 * 1024 * 1024

export type DecodedAwsBody = {
  body: ReadableStream<Uint8Array> | null
  decodedLength?: number
  storedContentEncoding: string | null
}

export function decodeAwsChunkedBody(
  request: Request,
  auth: AuthContext,
): DecodedAwsBody {
  const encodings = (request.headers.get('content-encoding') ?? '')
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean)
  const awsChunked = encodings.some((value) => value.toLowerCase() === 'aws-chunked')
  const decodedLength = parseDecodedLength(request.headers.get('x-amz-decoded-content-length'))

  if (!awsChunked) {
    if (request.headers.has('x-amz-trailer')) {
      throw errors.invalidRequest(
        'x-amz-trailer is only valid with aws-chunked content encoding.',
      )
    }
    return {
      body: request.body,
      ...(request.headers.get('content-length') === null
        ? {}
        : { decodedLength: parseContentLength(request.headers.get('content-length')!) }),
      storedContentEncoding: request.headers.get('content-encoding'),
    }
  }
  if (request.body === null) {
    throw errors.invalidRequest('An aws-chunked request must contain a body.')
  }
  if (decodedLength === undefined) {
    throw errors.invalidRequest('x-amz-decoded-content-length is required for aws-chunked requests.')
  }

  const remainingEncodings = encodings.filter(
    (value) => value.toLowerCase() !== 'aws-chunked',
  )
  switch (auth.payloadHash) {
    case 'STREAMING-AWS4-HMAC-SHA256-PAYLOAD':
    case 'STREAMING-AWS4-HMAC-SHA256-PAYLOAD-TRAILER':
      return {
        body: toReadableStream(
          decodeSignedChunks(request.body, auth, decodedLength),
        ),
        decodedLength,
        storedContentEncoding:
          remainingEncodings.length === 0 ? null : remainingEncodings.join(', '),
      }
    case 'STREAMING-UNSIGNED-PAYLOAD-TRAILER':
      return {
        body: toReadableStream(
          decodeUnsignedTrailerChunks(request.body, request.headers, decodedLength),
        ),
        decodedLength,
        storedContentEncoding:
          remainingEncodings.length === 0 ? null : remainingEncodings.join(', '),
      }
    default:
      throw errors.invalidRequest(
        `Unsupported aws-chunked payload mode: ${auth.payloadHash}`,
      )
  }
}

async function* decodeSignedChunks(
  body: ReadableStream<Uint8Array>,
  auth: AuthContext,
  expectedLength: number,
): AsyncGenerator<Uint8Array> {
  const reader = new BodyReader(body)
  let completed = false

  try {
    let previousSignature = auth.requestSignature
    let emitted = 0

    while (true) {
      const header = await reader.readLine()
      const parsed = parseChunkHeader(header)
      assertChunkFits(parsed.size, emitted, expectedLength)
      if (parsed.signature === undefined) {
        throw errors.signatureMismatch()
      }

      const data = await reader.readExactly(parsed.size)
      await reader.expectCrlf()
      const stringToSign = [
        'AWS4-HMAC-SHA256-PAYLOAD',
        auth.amzDate,
        auth.credentialScope,
        previousSignature,
        EMPTY_SHA256,
        createHash('sha256').update(data).digest('hex'),
      ].join('\n')
      const expectedSignature = createHmac('sha256', auth.signingKey)
        .update(stringToSign)
        .digest('hex')
      if (expectedSignature !== parsed.signature.toLowerCase()) {
        throw errors.signatureMismatch()
      }
      previousSignature = parsed.signature.toLowerCase()

      if (parsed.size === 0) {
        while (true) {
          const trailerLine = await reader.readOptionalLine()
          if (trailerLine === null || trailerLine === '') {
            break
          }
        }
        break
      }
      emitted += data.byteLength
      yield data
    }

    if (emitted !== expectedLength) {
      throw errors.invalidRequest(
        `The decoded aws-chunked body was ${emitted} bytes; expected ${expectedLength}.`,
      )
    }
    await reader.expectEnd()
    completed = true
  } finally {
    if (!completed) {
      await reader.cancel()
    }
  }
}

async function* decodeUnsignedTrailerChunks(
  body: ReadableStream<Uint8Array>,
  headers: Headers,
  expectedLength: number,
): AsyncGenerator<Uint8Array> {
  const reader = new BodyReader(body)
  let completed = false

  try {
    const declaredTrailers = (headers.get('x-amz-trailer') ?? '')
      .split(',')
      .map((value) => value.trim().toLowerCase())
      .filter(Boolean)
    if (
      declaredTrailers.length !== 1 ||
      ![
        'x-amz-checksum-crc32',
        'x-amz-checksum-crc64nvme',
        'x-amz-checksum-sha256',
      ].includes(
        declaredTrailers[0]!,
      )
    ) {
      throw errors.invalidRequest(
        'Unsigned aws-chunked uploads require one supported CRC32, CRC64NVME, or SHA-256 trailer.',
      )
    }
    let emitted = 0
    const crc32 = new Crc32Checksum()
    const crc64 = new Crc64NvmeChecksum()
    const sha256 = createHash('sha256')

    while (true) {
      const parsed = parseChunkHeader(await reader.readLine())
      assertChunkFits(parsed.size, emitted, expectedLength)
      const data = await reader.readExactly(parsed.size)
      if (parsed.size === 0) {
        break
      }
      await reader.expectCrlf()
      emitted += data.byteLength
      crc32.update(data)
      crc64.update(data)
      sha256.update(data)
      yield data
    }

    const trailers = new Map<string, string>()
    while (true) {
      const line = await reader.readOptionalLine()
      if (line === null || line === '') {
        break
      }
      const colon = line.indexOf(':')
      if (colon <= 0) {
        throw errors.invalidRequest('The aws-chunked trailer is malformed.')
      }
      const name = line.slice(0, colon).trim().toLowerCase()
      if (trailers.has(name)) {
        throw errors.invalidRequest(`The aws-chunked trailer ${name} was repeated.`)
      }
      trailers.set(name, line.slice(colon + 1).trim())
    }
    await reader.expectEnd()

    if (emitted !== expectedLength) {
      throw errors.invalidRequest(
        `The decoded aws-chunked body was ${emitted} bytes; expected ${expectedLength}.`,
      )
    }

    for (const name of declaredTrailers) {
      if (!trailers.has(name)) {
        throw errors.invalidRequest(`The declared trailer ${name} was not provided.`)
      }
    }
    if (
      trailers.size !== declaredTrailers.length ||
      [...trailers.keys()].some((name) => !declaredTrailers.includes(name))
    ) {
      throw errors.invalidRequest('The aws-chunked request contained undeclared trailers.')
    }

    const expectedCrc32 = trailers.get('x-amz-checksum-crc32')
    if (expectedCrc32 !== undefined && crc32.digestBase64() !== expectedCrc32) {
      throw errors.badDigest()
    }

    const expectedSha256 = trailers.get('x-amz-checksum-sha256')
    if (
      expectedSha256 !== undefined &&
      sha256.digest().toString('base64') !== expectedSha256
    ) {
      throw errors.badDigest()
    }
    const expectedCrc64 = trailers.get('x-amz-checksum-crc64nvme')
    if (
      expectedCrc64 !== undefined &&
      (await crc64.digestBase64()) !== expectedCrc64
    ) {
      throw errors.badDigest()
    }
    completed = true
  } finally {
    if (!completed) {
      await reader.cancel()
    }
  }
}

class BodyReader {
  private readonly reader: ReadableStreamDefaultReader<Uint8Array>
  private buffer: Uint8Array<ArrayBufferLike> = new Uint8Array(0)
  private ended = false
  private released = false

  constructor(stream: ReadableStream<Uint8Array>) {
    this.reader = stream.getReader()
  }

  async readLine(): Promise<string> {
    const line = await this.readOptionalLine()
    if (line === null) {
      throw errors.invalidRequest('The aws-chunked body ended unexpectedly.')
    }
    return line
  }

  async readOptionalLine(): Promise<string | null> {
    while (true) {
      const delimiter = findCrlf(this.buffer)
      if (delimiter !== -1) {
        if (delimiter > MAX_CHUNK_HEADER_BYTES) {
          throw errors.invalidRequest('An aws-chunked header was too large.')
        }
        const line = this.buffer.slice(0, delimiter)
        this.buffer = this.buffer.slice(delimiter + 2)
        return new TextDecoder().decode(line)
      }
      if (this.buffer.byteLength > MAX_CHUNK_HEADER_BYTES) {
        throw errors.invalidRequest('An aws-chunked header was too large.')
      }
      if (!(await this.fill())) {
        if (this.buffer.byteLength === 0) {
          return null
        }
        throw errors.invalidRequest('The aws-chunked body ended in the middle of a header.')
      }
    }
  }

  async readExactly(length: number): Promise<Uint8Array> {
    const output = new Uint8Array(length)
    let offset = 0
    while (offset < length) {
      if (this.buffer.byteLength === 0 && !(await this.fill())) {
        throw errors.invalidRequest('The aws-chunked body ended in the middle of a chunk.')
      }
      const count = Math.min(length - offset, this.buffer.byteLength)
      output.set(this.buffer.subarray(0, count), offset)
      this.buffer = this.buffer.slice(count)
      offset += count
    }
    return output
  }

  async expectCrlf(): Promise<void> {
    const value = await this.readExactly(2)
    if (value[0] !== 13 || value[1] !== 10) {
      throw errors.invalidRequest('An aws-chunked data chunk was not terminated by CRLF.')
    }
  }

  async expectEnd(): Promise<void> {
    if (this.buffer.byteLength > 0 || (await this.fill())) {
      throw errors.invalidRequest('Unexpected bytes followed the aws-chunked body.')
    }
    this.release()
  }

  async cancel(): Promise<void> {
    if (this.released) {
      return
    }
    try {
      await this.reader.cancel()
    } catch {
      // Preserve the decoding error that caused cancellation.
    } finally {
      this.release()
    }
  }

  private async fill(): Promise<boolean> {
    if (this.ended) {
      return false
    }
    const result = await this.reader.read()
    if (result.done) {
      this.ended = true
      return false
    }
    this.buffer = concatBytes(this.buffer, result.value)
    return true
  }

  private release(): void {
    if (!this.released) {
      this.released = true
      this.reader.releaseLock()
    }
  }
}

function parseChunkHeader(value: string): { size: number; signature?: string } {
  const [sizeHex, ...extensions] = value.split(';')
  if (sizeHex === undefined || !/^[0-9a-fA-F]+$/.test(sizeHex)) {
    throw errors.invalidRequest('The aws-chunked body contained an invalid chunk size.')
  }
  const size = Number.parseInt(sizeHex, 16)
  if (!Number.isSafeInteger(size) || size < 0) {
    throw errors.invalidRequest('The aws-chunked body contained an invalid chunk size.')
  }

  const signature = extensions
    .map((extension) => extension.split('=', 2))
    .find(([name]) => name?.toLowerCase() === 'chunk-signature')?.[1]
  if (signature !== undefined && !/^[a-fA-F0-9]{64}$/.test(signature)) {
    throw errors.signatureMismatch()
  }
  return signature === undefined ? { size } : { size, signature }
}

function assertChunkFits(size: number, emitted: number, expectedLength: number): void {
  if (size > MAX_AWS_CHUNK_BYTES) {
    throw errors.invalidRequest(
      `An aws-chunked data chunk may not exceed ${MAX_AWS_CHUNK_BYTES} bytes.`,
    )
  }
  if (size > 0 && emitted + size > expectedLength) {
    throw errors.invalidRequest(
      'An aws-chunked data chunk exceeded x-amz-decoded-content-length.',
    )
  }
}

function parseDecodedLength(value: string | null): number | undefined {
  return value === null ? undefined : parseContentLength(value)
}

function parseContentLength(value: string): number {
  if (!/^\d+$/.test(value)) {
    throw errors.invalidRequest('Content-Length must be a non-negative integer.')
  }
  const length = Number(value)
  if (!Number.isSafeInteger(length)) {
    throw errors.invalidRequest('Content-Length is too large.')
  }
  return length
}

function findCrlf(value: Uint8Array): number {
  for (let index = 0; index + 1 < value.byteLength; index += 1) {
    if (value[index] === 13 && value[index + 1] === 10) {
      return index
    }
  }
  return -1
}

function concatBytes(left: Uint8Array, right: Uint8Array): Uint8Array {
  const output = new Uint8Array(left.byteLength + right.byteLength)
  output.set(left)
  output.set(right, left.byteLength)
  return output
}

function toReadableStream(iterable: AsyncIterable<Uint8Array>): ReadableStream<Uint8Array> {
  const iterator = iterable[Symbol.asyncIterator]()
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const result = await iterator.next()
        if (result.done) {
          controller.close()
        } else {
          controller.enqueue(result.value)
        }
      } catch (error) {
        controller.error(error)
      }
    },
    async cancel() {
      await iterator.return?.()
    },
  })
}
