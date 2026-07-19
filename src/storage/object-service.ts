import { createHash, randomUUID, timingSafeEqual } from 'node:crypto'

import type { ObjectChunkRow, ObjectRow } from '../db/schema.js'
import { Crc32Checksum, Crc64NvmeChecksum } from '../s3/checksums.js'
import { errors } from '../s3/errors.js'
import type { BlobStore } from '../telegram/blob-store.js'
import type { Catalog } from './catalog.js'
import type {
  CompletedPart,
  MultipartWrite,
  ObjectHeaders,
  ObjectWrite,
  StoredMultipartPart,
  StoredObject,
  TelegramChunk,
  WriteConditions,
} from './types.js'

export type UploadChecks = {
  contentLength?: number
  contentMd5?: string
  sha256?: string
  crc32?: string
  crc64Nvme?: string
  checksumSha256?: string
}

export type UploadResult = {
  etag: string
  size: number
}

export type ObjectRead = {
  object: ObjectRow
  body: ReadableStream<Uint8Array>
  start: number
  end: number
  contentLength: number
}

type IngestedBody = {
  chunks: TelegramChunk[]
  size: number
  md5Hex: string
}

export class ObjectService {
  private readonly activeFileReads = new Map<string, number>()

  constructor(
    private readonly catalog: Catalog,
    private readonly blobs: BlobStore,
    private readonly chunkSize: number,
  ) {}

  async putObject(
    write: Omit<ObjectWrite, 'size' | 'etag'>,
    body: ReadableStream<Uint8Array> | null,
    checks: UploadChecks,
    conditions: WriteConditions = {},
  ): Promise<UploadResult> {
    const ingested = await this.ingest(body, checks)
    try {
      await this.catalog.putObject(
        {
          ...write,
          size: ingested.size,
          etag: ingested.md5Hex,
        },
        ingested.chunks,
        conditions,
      )
    } catch (error) {
      await this.deleteChunks(ingested.chunks)
      throw error
    }
    return {
      etag: ingested.md5Hex,
      size: ingested.size,
    }
  }

  async getObject(
    bucketId: string,
    bucketName: string,
    key: string,
    range?: { start: number; end: number },
  ): Promise<ObjectRead> {
    const stored = await this.loadObject(bucketId, bucketName, key)
    return this.openStoredObject(stored, range)
  }

  async loadObject(
    bucketId: string,
    bucketName: string,
    key: string,
  ): Promise<StoredObject> {
    const stored = await this.catalog.getObject(bucketId, key)
    if (stored === null) {
      throw errors.noSuchKey(bucketName, key)
    }
    return stored
  }

  openStoredObject(
    stored: StoredObject,
    range?: { start: number; end: number },
  ): ObjectRead {
    validateObjectManifest(stored)
    const start = range?.start ?? 0
    const end = range?.end ?? Math.max(0, stored.object.size - 1)
    const contentLength = stored.object.size === 0 ? 0 : end - start + 1
    const leasedFileIds = stored.chunks
      .filter((chunk) => {
        const chunkEnd = chunk.byteOffset + chunk.size - 1
        return chunkEnd >= start && chunk.byteOffset <= end
      })
      .map((chunk) => chunk.telegramFileId)
    this.acquireReadLeases(leasedFileIds)

    return {
      object: stored.object,
      body: toReadableStream(
        this.readChunks(stored, start, end),
        () => this.releaseReadLeases(leasedFileIds),
      ),
      start,
      end,
      contentLength,
    }
  }

  async headObject(
    bucketId: string,
    bucketName: string,
    key: string,
  ): Promise<ObjectRow> {
    return (await this.loadObject(bucketId, bucketName, key)).object
  }

  isFileInUse(fileId: string): boolean {
    return (this.activeFileReads.get(fileId) ?? 0) > 0
  }

  async deleteObject(bucketId: string, key: string, ifMatch?: string): Promise<void> {
    await this.catalog.deleteObject(bucketId, key, ifMatch)
  }

  async deleteObjects(bucketId: string, keys: string[]): Promise<string[]> {
    const deleted = await this.catalog.deleteObjects(bucketId, keys)
    return deleted.map((object) => object.key)
  }

  initiateMultipart(write: MultipartWrite) {
    return this.catalog.initiateMultipart(write)
  }

  getMultipart(uploadId: string) {
    return this.catalog.getMultipart(uploadId)
  }

  listMultipartParts(uploadId: string): Promise<StoredMultipartPart[]> {
    return this.catalog.listMultipartParts(uploadId)
  }

  async uploadPart(
    uploadId: string,
    partNumber: number,
    body: ReadableStream<Uint8Array> | null,
    checks: UploadChecks,
  ): Promise<UploadResult> {
    const upload = await this.catalog.getMultipart(uploadId)
    if (upload === null) {
      throw errors.noSuchUpload(uploadId)
    }

    const ingested = await this.ingest(body, checks)
    try {
      await this.catalog.saveMultipartPart(
        uploadId,
        partNumber,
        ingested.size,
        ingested.md5Hex,
        ingested.chunks,
      )
    } catch (error) {
      await this.deleteChunks(ingested.chunks)
      throw error
    }
    return {
      etag: ingested.md5Hex,
      size: ingested.size,
    }
  }

  async completeMultipart(
    uploadId: string,
    requestedParts: CompletedPart[],
    conditions: WriteConditions = {},
  ): Promise<ObjectRow> {
    if (requestedParts.length === 0) {
      throw errors.invalidPart()
    }
    for (let index = 1; index < requestedParts.length; index += 1) {
      if (requestedParts[index - 1]!.partNumber >= requestedParts[index]!.partNumber) {
        throw errors.invalidPartOrder()
      }
    }

    const digest = createHash('md5')
    for (const part of requestedParts) {
      const etag = normalizeEtag(part.etag)
      if (!/^[a-fA-F0-9]{32}$/.test(etag)) {
        throw errors.invalidPart()
      }
      digest.update(Buffer.from(etag, 'hex'))
    }
    const finalEtag = `${digest.digest('hex')}-${requestedParts.length}`
    const completed = await this.catalog.completeMultipart(
      uploadId,
      requestedParts,
      finalEtag,
      conditions,
    )
    return completed.object
  }

  async abortMultipart(uploadId: string): Promise<void> {
    await this.catalog.abortMultipart(uploadId)
  }

  private async ingest(
    body: ReadableStream<Uint8Array> | null,
    checks: UploadChecks,
  ): Promise<IngestedBody> {
    const chunks: TelegramChunk[] = []
    const objectMd5 = createHash('md5')
    const objectSha256 = createHash('sha256')
    const objectCrc32 = new Crc32Checksum()
    const objectCrc64 =
      checks.crc64Nvme === undefined ? null : new Crc64NvmeChecksum()
    let size = 0

    try {
      for await (const data of fixedSizeChunks(body, this.chunkSize)) {
        objectMd5.update(data)
        objectSha256.update(data)
        objectCrc32.update(data)
        objectCrc64?.update(data)
        const uploaded = await this.blobs.upload(
          data,
          `tele-s3-${randomUUID()}-${chunks.length}.bin`,
        )
        const chunk: TelegramChunk = {
          sequence: chunks.length,
          byteOffset: size,
          size: data.byteLength,
          sha256: createHash('sha256').update(data).digest('hex'),
          ...uploaded,
        }
        chunks.push(chunk)
        await this.catalog.trackPendingChunk(chunk)
        size += data.byteLength
      }

      const md5 = objectMd5.digest()
      const sha256 = objectSha256.digest()
      const crc64Nvme =
        objectCrc64 === null ? undefined : await objectCrc64.digestBase64()
      this.validateUploadChecks(
        checks,
        size,
        md5,
        sha256,
        objectCrc32.digestBase64(),
        crc64Nvme,
      )

      return {
        chunks,
        size,
        md5Hex: md5.toString('hex'),
      }
    } catch (error) {
      await this.deleteChunks(chunks)
      throw error
    }
  }

  private validateUploadChecks(
    checks: UploadChecks,
    size: number,
    md5: Buffer,
    sha256: Buffer,
    crc32: string,
    crc64Nvme?: string,
  ): void {
    if (checks.contentLength !== undefined && checks.contentLength !== size) {
      throw errors.invalidRequest(
        `The request body length was ${size} bytes, but Content-Length declared ${checks.contentLength}.`,
      )
    }

    if (checks.contentMd5 !== undefined) {
      if (!/^[A-Za-z0-9+/]{22}==$/.test(checks.contentMd5)) {
        throw errors.invalidDigest()
      }
      const expected = Buffer.from(checks.contentMd5, 'base64')
      if (expected.length !== md5.length) {
        throw errors.invalidDigest()
      }
      if (!timingSafeEqual(expected, md5)) {
        throw errors.badDigest()
      }
    }

    if (
      checks.sha256 !== undefined &&
      /^[a-fA-F0-9]{64}$/.test(checks.sha256) &&
      checks.sha256.toLowerCase() !== sha256.toString('hex')
    ) {
      throw errors.sha256Mismatch()
    }

    validateBase64Checksum('CRC32', checks.crc32, crc32, 4)
    validateBase64Checksum('CRC64NVME', checks.crc64Nvme, crc64Nvme, 8)
    validateBase64Checksum(
      'SHA-256',
      checks.checksumSha256,
      sha256.toString('base64'),
      32,
    )
  }

  private async *readChunks(
    stored: StoredObject,
    start: number,
    end: number,
  ): AsyncGenerator<Uint8Array> {
    if (stored.object.size === 0) {
      return
    }

    let emitted = 0
    for (const chunk of stored.chunks) {
      const chunkStart = chunk.byteOffset
      const chunkEnd = chunk.byteOffset + chunk.size - 1
      if (chunkEnd < start || chunkStart > end) {
        continue
      }

      const localStart = Math.max(0, start - chunkStart)
      const localEnd = Math.min(chunk.size - 1, end - chunkStart)
      const fullChunk = await this.blobs.download(chunk.telegramFileId)
      if (fullChunk.byteLength !== chunk.size) {
        throw new Error(
          `Telegram chunk ${chunk.sequence} returned ${fullChunk.byteLength} bytes; expected ${chunk.size}`,
        )
      }
      if (
        createHash('sha256').update(fullChunk).digest('hex') !== chunk.sha256
      ) {
        throw new Error(`Telegram chunk ${chunk.sequence} failed its SHA-256 integrity check`)
      }

      const data = fullChunk.slice(localStart, localEnd + 1)
      emitted += data.byteLength
      yield data
    }

    const expected = end - start + 1
    if (emitted !== expected) {
      throw new Error(`Object manifest returned ${emitted} bytes; expected ${expected}`)
    }
  }

  private async deleteChunks(chunks: TelegramChunk[]): Promise<void> {
    for (const chunk of chunks) {
      try {
        await this.blobs.delete(chunk.telegramChatId, chunk.telegramMessageId)
        await this.catalog.completePendingChunk(chunk)
      } catch {
        // The authoritative request error must not be hidden by orphan cleanup.
      }
    }
  }

  private acquireReadLeases(fileIds: string[]): void {
    for (const fileId of fileIds) {
      this.activeFileReads.set(fileId, (this.activeFileReads.get(fileId) ?? 0) + 1)
    }
  }

  private releaseReadLeases(fileIds: string[]): void {
    for (const fileId of fileIds) {
      const next = (this.activeFileReads.get(fileId) ?? 1) - 1
      if (next <= 0) {
        this.activeFileReads.delete(fileId)
      } else {
        this.activeFileReads.set(fileId, next)
      }
    }
  }
}

async function* fixedSizeChunks(
  body: ReadableStream<Uint8Array> | null,
  chunkSize: number,
): AsyncGenerator<Uint8Array> {
  if (body === null) {
    return
  }

  const reader = body.getReader()
  let target = new Uint8Array(chunkSize)
  let targetOffset = 0
  let sourceEnded = false

  try {
    while (true) {
      const result = await reader.read()
      if (result.done) {
        sourceEnded = true
        break
      }

      let sourceOffset = 0
      while (sourceOffset < result.value.byteLength) {
        const copyLength = Math.min(
          chunkSize - targetOffset,
          result.value.byteLength - sourceOffset,
        )
        target.set(result.value.subarray(sourceOffset, sourceOffset + copyLength), targetOffset)
        sourceOffset += copyLength
        targetOffset += copyLength

        if (targetOffset === chunkSize) {
          yield target
          target = new Uint8Array(chunkSize)
          targetOffset = 0
        }
      }
    }

    if (targetOffset > 0) {
      yield target.slice(0, targetOffset)
    }
  } finally {
    if (!sourceEnded) {
      try {
        await reader.cancel()
      } catch {
        // Preserve the upload or checksum error that stopped consumption.
      }
    }
    reader.releaseLock()
  }
}

function toReadableStream(
  iterable: AsyncIterable<Uint8Array>,
  onClose: () => void,
): ReadableStream<Uint8Array> {
  const iterator = iterable[Symbol.asyncIterator]()
  let closed = false
  const close = (): void => {
    if (!closed) {
      closed = true
      onClose()
    }
  }
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const result = await iterator.next()
        if (result.done) {
          close()
          controller.close()
        } else {
          controller.enqueue(result.value)
        }
      } catch (error) {
        close()
        controller.error(error)
      }
    },
    async cancel() {
      try {
        await iterator.return?.()
      } finally {
        close()
      }
    },
  })
}

function normalizeEtag(value: string): string {
  return value.replace(/^"|"$/g, '')
}

function validateObjectManifest(stored: StoredObject): void {
  if (
    !Number.isSafeInteger(stored.object.size) ||
    stored.object.size < 0
  ) {
    throw new Error(`Object ${stored.object.id} has an invalid size`)
  }

  let expectedOffset = 0
  for (const [index, chunk] of stored.chunks.entries()) {
    if (
      chunk.sequence !== index ||
      chunk.byteOffset !== expectedOffset ||
      !Number.isSafeInteger(chunk.size) ||
      chunk.size <= 0 ||
      !/^[a-fA-F0-9]{64}$/.test(chunk.sha256)
    ) {
      throw new Error(`Object ${stored.object.id} has an invalid chunk manifest`)
    }
    expectedOffset += chunk.size
    if (!Number.isSafeInteger(expectedOffset)) {
      throw new Error(`Object ${stored.object.id} chunk offsets exceed safe limits`)
    }
  }
  if (expectedOffset !== stored.object.size) {
    throw new Error(
      `Object ${stored.object.id} manifest covers ${expectedOffset} bytes; expected ${stored.object.size}`,
    )
  }
}

function validateBase64Checksum(
  name: string,
  expected: string | undefined,
  actual: string | undefined,
  byteLength: number,
): void {
  if (expected === undefined) {
    return
  }
  const decoded = Buffer.from(expected, 'base64')
  if (
    decoded.byteLength !== byteLength ||
    decoded.toString('base64') !== expected
  ) {
    throw errors.invalidRequest(`${name} checksum must be canonical Base64.`)
  }
  if (actual === undefined || actual !== expected) {
    throw errors.badDigest()
  }
}

export function headersFromObject(object: ObjectRow): ObjectHeaders {
  return {
    contentType: object.contentType,
    contentDisposition: object.contentDisposition,
    contentEncoding: object.contentEncoding,
    contentLanguage: object.contentLanguage,
    cacheControl: object.cacheControl,
    expiresAt: object.expiresAt,
    metadata: object.metadata,
  }
}

export function objectChunkToTelegramChunk(chunk: ObjectChunkRow): TelegramChunk {
  return {
    sequence: chunk.sequence,
    byteOffset: chunk.byteOffset,
    size: chunk.size,
    sha256: chunk.sha256,
    telegramChatId: chunk.telegramChatId,
    telegramMessageId: chunk.telegramMessageId,
    telegramFileId: chunk.telegramFileId,
    telegramFileUniqueId: chunk.telegramFileUniqueId,
  }
}
