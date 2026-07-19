import { randomUUID } from 'node:crypto'

import { and, asc, count, eq, gt, lte, sql } from 'drizzle-orm'

import type { Database } from '../db/client.js'
import {
  accessKeys,
  buckets,
  multipartPartChunks,
  multipartParts,
  multipartUploads,
  objectChunks,
  objects,
  telegramGarbage,
  type BucketRow,
  type MultipartPartChunkRow,
  type MultipartPartRow,
  type MultipartUploadRow,
  type ObjectChunkRow,
  type ObjectRow,
  type TelegramGarbageRow,
} from '../db/schema.js'
import { errors } from '../s3/errors.js'
import type {
  CompletedPart,
  DeletedObject,
  MultipartUpload,
  MultipartWrite,
  ObjectListPage,
  ObjectWrite,
  StoredMultipartPart,
  StoredObject,
  TelegramChunk,
  WriteConditions,
} from './types.js'

export type Credential = {
  accessKey: string
  secretKey: string
  ownerId: string
}

export class Catalog {
  constructor(
    private readonly db: Database,
    private readonly garbageGraceMs = 60 * 60 * 1000,
  ) {}

  async bootstrapAccessKey(accessKey: string, secretKey: string): Promise<void> {
    const now = new Date()
    await this.db
      .insert(accessKeys)
      .values({
        id: randomUUID(),
        accessKey,
        secretKey,
        ownerId: 'root',
        enabled: true,
        createdAt: now,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: accessKeys.accessKey,
        set: {
          secretKey,
          enabled: true,
          updatedAt: now,
        },
      })
  }

  async ping(): Promise<void> {
    await this.db.execute(sql`select 1`)
  }

  async getCredential(accessKey: string): Promise<Credential | null> {
    const [row] = await this.db
      .select({
        accessKey: accessKeys.accessKey,
        secretKey: accessKeys.secretKey,
        ownerId: accessKeys.ownerId,
        enabled: accessKeys.enabled,
      })
      .from(accessKeys)
      .where(eq(accessKeys.accessKey, accessKey))
      .limit(1)

    if (row === undefined || !row.enabled) {
      return null
    }

    return {
      accessKey: row.accessKey,
      secretKey: row.secretKey,
      ownerId: row.ownerId,
    }
  }

  async listDueGarbage(now: Date, limit = 100): Promise<TelegramGarbageRow[]> {
    return this.db
      .select()
      .from(telegramGarbage)
      .where(lte(telegramGarbage.deleteAfter, now))
      .orderBy(asc(telegramGarbage.deleteAfter))
      .limit(limit)
  }

  async completeGarbage(id: string): Promise<void> {
    await this.db.delete(telegramGarbage).where(eq(telegramGarbage.id, id))
  }

  async trackPendingChunk(chunk: TelegramChunk): Promise<void> {
    const now = new Date()
    await this.db
      .insert(telegramGarbage)
      .values({
        id: randomUUID(),
        telegramChatId: chunk.telegramChatId,
        telegramMessageId: chunk.telegramMessageId,
        telegramFileId: chunk.telegramFileId,
        deleteAfter: new Date(now.getTime() + 24 * 60 * 60 * 1000),
        lastError: 'Uploaded chunk was not committed to an object or multipart part.',
        createdAt: now,
        updatedAt: now,
      })
      .onConflictDoNothing({
        target: [
          telegramGarbage.telegramChatId,
          telegramGarbage.telegramMessageId,
        ],
      })
  }

  async completePendingChunk(chunk: TelegramChunk): Promise<void> {
    await this.db
      .delete(telegramGarbage)
      .where(
        and(
          eq(telegramGarbage.telegramChatId, chunk.telegramChatId),
          eq(telegramGarbage.telegramMessageId, chunk.telegramMessageId),
        ),
      )
  }

  async postponeGarbage(
    id: string,
    deleteAfter: Date,
    now = new Date(),
  ): Promise<void> {
    await this.db
      .update(telegramGarbage)
      .set({
        deleteAfter,
        updatedAt: now,
      })
      .where(eq(telegramGarbage.id, id))
  }

  async deferGarbage(
    row: TelegramGarbageRow,
    error: string,
    now = new Date(),
  ): Promise<void> {
    const retryDelay = Math.min(6 * 60 * 60 * 1000, 30_000 * 2 ** row.attempts)
    await this.db
      .update(telegramGarbage)
      .set({
        attempts: row.attempts + 1,
        lastError: error.slice(0, 2000),
        deleteAfter: new Date(now.getTime() + retryDelay),
        updatedAt: now,
      })
      .where(eq(telegramGarbage.id, row.id))
  }

  async createBucket(name: string, region: string, ownerId: string): Promise<BucketRow> {
    const existing = await this.getBucket(name)
    if (existing !== null) {
      if (existing.ownerId === ownerId) {
        return existing
      }
      throw errors.bucketAlreadyExists(name)
    }

    const [created] = await this.db
      .insert(buckets)
      .values({
        id: randomUUID(),
        name,
        region,
        ownerId,
      })
      .returning()

    if (created === undefined) {
      throw new Error('Bucket insert did not return a row')
    }

    return created
  }

  async getBucket(name: string): Promise<BucketRow | null> {
    const [row] = await this.db.select().from(buckets).where(eq(buckets.name, name)).limit(1)
    return row ?? null
  }

  async listBuckets(ownerId: string): Promise<BucketRow[]> {
    return this.db
      .select()
      .from(buckets)
      .where(eq(buckets.ownerId, ownerId))
      .orderBy(asc(buckets.name))
  }

  async deleteBucket(bucketId: string, bucketName: string): Promise<void> {
    await this.db.transaction(async (tx) => {
      const [{ value: objectCount } = { value: 0 }] = await tx
        .select({ value: count() })
        .from(objects)
        .where(eq(objects.bucketId, bucketId))
      const [{ value: uploadCount } = { value: 0 }] = await tx
        .select({ value: count() })
        .from(multipartUploads)
        .where(eq(multipartUploads.bucketId, bucketId))

      if (objectCount > 0 || uploadCount > 0) {
        throw errors.bucketNotEmpty(bucketName)
      }

      await tx.delete(buckets).where(eq(buckets.id, bucketId))
    })
  }

  async putObject(
    write: ObjectWrite,
    chunks: TelegramChunk[],
    conditions: WriteConditions = {},
  ): Promise<TelegramChunk[]> {
    return this.db.transaction(async (tx) => {
      const [existing] = await tx
        .select()
        .from(objects)
        .where(and(eq(objects.bucketId, write.bucketId), eq(objects.key, write.key)))
        .limit(1)

      if (
        conditions.ifMatch !== undefined &&
        (existing === undefined ||
          !etagListMatches(conditions.ifMatch, existing.etag, true))
      ) {
        throw errors.preconditionFailed()
      }
      if (
        conditions.ifNoneMatch !== undefined &&
        existing !== undefined &&
        etagListMatches(conditions.ifNoneMatch, existing.etag, false)
      ) {
        throw errors.preconditionFailed()
      }

      const oldChunks =
        existing === undefined
          ? []
          : await tx
              .select()
              .from(objectChunks)
              .where(eq(objectChunks.objectId, existing.id))
              .orderBy(asc(objectChunks.sequence))

      const objectId = existing?.id ?? randomUUID()
      const now = new Date()

      if (existing === undefined) {
        await tx.insert(objects).values({
          id: objectId,
          ...write,
          createdAt: now,
          updatedAt: now,
        })
      } else {
        await tx
          .update(objects)
          .set({
            size: write.size,
            etag: write.etag,
            contentType: write.contentType,
            contentDisposition: write.contentDisposition,
            contentEncoding: write.contentEncoding,
            contentLanguage: write.contentLanguage,
            cacheControl: write.cacheControl,
            expiresAt: write.expiresAt,
            metadata: write.metadata,
            updatedAt: now,
          })
          .where(eq(objects.id, objectId))
        await tx.delete(objectChunks).where(eq(objectChunks.objectId, objectId))
      }

      if (chunks.length > 0) {
        await tx.insert(objectChunks).values(
          chunks.map((chunk) => ({
            id: randomUUID(),
            objectId,
            ...chunk,
          })),
        )
      }

      await clearPendingGarbage(tx, chunks)
      await enqueueGarbage(tx, oldChunks, this.garbageGraceMs)
      return oldChunks.map(toTelegramChunk)
    })
  }

  async getObject(bucketId: string, key: string): Promise<StoredObject | null> {
    return this.db.transaction(async (tx) => {
      const [object] = await tx
        .select()
        .from(objects)
        .where(and(eq(objects.bucketId, bucketId), eq(objects.key, key)))
        .limit(1)

      if (object === undefined) {
        return null
      }

      const chunks = await tx
        .select()
        .from(objectChunks)
        .where(eq(objectChunks.objectId, object.id))
        .orderBy(asc(objectChunks.sequence))

      return { object, chunks }
    })
  }

  async deleteObject(
    bucketId: string,
    key: string,
    ifMatch?: string,
  ): Promise<TelegramChunk[]> {
    return this.db.transaction(async (tx) => {
      const [object] = await tx
        .select()
        .from(objects)
        .where(and(eq(objects.bucketId, bucketId), eq(objects.key, key)))
        .limit(1)

      if (object === undefined) {
        if (ifMatch !== undefined) {
          throw errors.preconditionFailed()
        }
        return []
      }
      if (ifMatch !== undefined && !etagListMatches(ifMatch, object.etag, true)) {
        throw errors.preconditionFailed()
      }

      const chunks = await tx
        .select()
        .from(objectChunks)
        .where(eq(objectChunks.objectId, object.id))
        .orderBy(asc(objectChunks.sequence))

      await enqueueGarbage(tx, chunks, this.garbageGraceMs)
      await tx.delete(objects).where(eq(objects.id, object.id))
      return chunks.map(toTelegramChunk)
    })
  }

  async deleteObjects(bucketId: string, keys: string[]): Promise<DeletedObject[]> {
    const deleted: DeletedObject[] = []
    await this.db.transaction(async (tx) => {
      for (const key of keys) {
        const [object] = await tx
          .select()
          .from(objects)
          .where(and(eq(objects.bucketId, bucketId), eq(objects.key, key)))
          .limit(1)

        if (object === undefined) {
          deleted.push({ key, chunks: [] })
          continue
        }

        const chunks = await tx
          .select()
          .from(objectChunks)
          .where(eq(objectChunks.objectId, object.id))
          .orderBy(asc(objectChunks.sequence))
        await enqueueGarbage(tx, chunks, this.garbageGraceMs)
        await tx.delete(objects).where(eq(objects.id, object.id))
        deleted.push({ key, chunks: chunks.map(toTelegramChunk) })
      }
    })
    return deleted
  }

  async listObjectRows(
    bucketId: string,
    prefix: string,
    afterKey: string | null,
    limit: number,
  ): Promise<ObjectListPage> {
    const prefixPattern = `${escapeLike(prefix)}%`
    const conditions = [
      eq(objects.bucketId, bucketId),
      sql`${objects.key} LIKE ${prefixPattern} ESCAPE '\\'`,
    ]
    if (afterKey !== null) {
      conditions.push(gt(objects.key, afterKey))
    }

    const rows = await this.db
      .select({
        key: objects.key,
        size: objects.size,
        etag: objects.etag,
        updatedAt: objects.updatedAt,
      })
      .from(objects)
      .where(and(...conditions))
      .orderBy(asc(objects.key))
      .limit(limit + 1)

    return {
      rows: rows.slice(0, limit),
      hasMore: rows.length > limit,
    }
  }

  async initiateMultipart(write: MultipartWrite): Promise<MultipartUploadRow> {
    const [created] = await this.db
      .insert(multipartUploads)
      .values({
        uploadId: randomUUID(),
        ...write,
      })
      .returning()

    if (created === undefined) {
      throw new Error('Multipart upload insert did not return a row')
    }
    return created
  }

  async getMultipart(uploadId: string): Promise<MultipartUpload | null> {
    const [row] = await this.db
      .select({
        upload: multipartUploads,
        bucket: buckets,
      })
      .from(multipartUploads)
      .innerJoin(buckets, eq(multipartUploads.bucketId, buckets.id))
      .where(eq(multipartUploads.uploadId, uploadId))
      .limit(1)

    return row ?? null
  }

  async saveMultipartPart(
    uploadId: string,
    partNumber: number,
    size: number,
    etag: string,
    chunks: TelegramChunk[],
  ): Promise<TelegramChunk[]> {
    return this.db.transaction(async (tx) => {
      const [upload] = await tx
        .select({ uploadId: multipartUploads.uploadId })
        .from(multipartUploads)
        .where(eq(multipartUploads.uploadId, uploadId))
        .limit(1)
      if (upload === undefined) {
        throw errors.noSuchUpload(uploadId)
      }

      const [existing] = await tx
        .select()
        .from(multipartParts)
        .where(
          and(
            eq(multipartParts.uploadId, uploadId),
            eq(multipartParts.partNumber, partNumber),
          ),
        )
        .limit(1)

      let oldChunks: MultipartPartChunkRow[] = []
      if (existing !== undefined) {
        oldChunks = await tx
          .select()
          .from(multipartPartChunks)
          .where(eq(multipartPartChunks.partId, existing.id))
          .orderBy(asc(multipartPartChunks.sequence))
        await tx.delete(multipartParts).where(eq(multipartParts.id, existing.id))
      }

      const partId = randomUUID()
      await tx.insert(multipartParts).values({
        id: partId,
        uploadId,
        partNumber,
        size,
        etag,
      })

      if (chunks.length > 0) {
        await tx.insert(multipartPartChunks).values(
          chunks.map((chunk) => ({
            id: randomUUID(),
            partId,
            ...chunk,
          })),
        )
      }

      await clearPendingGarbage(tx, chunks)
      await enqueueGarbage(tx, oldChunks, this.garbageGraceMs)
      return oldChunks.map(toTelegramChunk)
    })
  }

  async listMultipartParts(uploadId: string): Promise<StoredMultipartPart[]> {
    const parts = await this.db
      .select()
      .from(multipartParts)
      .where(eq(multipartParts.uploadId, uploadId))
      .orderBy(asc(multipartParts.partNumber))

    const result: StoredMultipartPart[] = []
    for (const part of parts) {
      const chunks = await this.db
        .select()
        .from(multipartPartChunks)
        .where(eq(multipartPartChunks.partId, part.id))
        .orderBy(asc(multipartPartChunks.sequence))
      result.push({ part, chunks: chunks.map(toTelegramChunk) })
    }
    return result
  }

  async abortMultipart(uploadId: string): Promise<TelegramChunk[]> {
    return this.db.transaction(async (tx) => {
      const chunks = await tx
        .select({ chunk: multipartPartChunks })
        .from(multipartPartChunks)
        .innerJoin(multipartParts, eq(multipartPartChunks.partId, multipartParts.id))
        .where(eq(multipartParts.uploadId, uploadId))
        .orderBy(asc(multipartParts.partNumber), asc(multipartPartChunks.sequence))

      const deleted = await tx
        .delete(multipartUploads)
        .where(eq(multipartUploads.uploadId, uploadId))
        .returning({ uploadId: multipartUploads.uploadId })
      if (deleted.length === 0) {
        throw errors.noSuchUpload(uploadId)
      }

      await enqueueGarbage(
        tx,
        chunks.map(({ chunk }) => chunk),
        this.garbageGraceMs,
      )
      return chunks.map(({ chunk }) => toTelegramChunk(chunk))
    })
  }

  async completeMultipart(
    uploadId: string,
    requestedParts: CompletedPart[],
    finalEtag: string,
    conditions: WriteConditions = {},
  ): Promise<{
    object: ObjectRow
    replacedChunks: TelegramChunk[]
    abandonedChunks: TelegramChunk[]
  }> {
    return this.db.transaction(async (tx) => {
      const [upload] = await tx
        .select()
        .from(multipartUploads)
        .where(eq(multipartUploads.uploadId, uploadId))
        .limit(1)
      if (upload === undefined) {
        throw errors.noSuchUpload(uploadId)
      }

      const storedParts = await tx
        .select()
        .from(multipartParts)
        .where(eq(multipartParts.uploadId, uploadId))
        .orderBy(asc(multipartParts.partNumber))
      if (
        requestedParts.length === 0 ||
        storedParts.length < requestedParts.length ||
        requestedParts.some((part, index) => {
          const stored = storedParts.find((candidate) => candidate.partNumber === part.partNumber)
          return (
            stored === undefined ||
            normalizeEtag(stored.etag) !== normalizeEtag(part.etag) ||
            (index > 0 && requestedParts[index - 1]!.partNumber >= part.partNumber)
          )
        })
      ) {
        throw errors.invalidPart()
      }

      const selectedParts: MultipartPartRow[] = requestedParts.map(
        (part) => storedParts.find((candidate) => candidate.partNumber === part.partNumber)!,
      )
      const selectedPartIds = new Set(selectedParts.map((part) => part.id))
      const abandonedChunks: MultipartPartChunkRow[] = []
      for (const part of storedParts) {
        if (selectedPartIds.has(part.id)) {
          continue
        }
        abandonedChunks.push(
          ...(await tx
            .select()
            .from(multipartPartChunks)
            .where(eq(multipartPartChunks.partId, part.id))
            .orderBy(asc(multipartPartChunks.sequence))),
        )
      }
      for (const part of selectedParts.slice(0, -1)) {
        if (part.size < 5 * 1024 * 1024) {
          throw errors.entityTooSmall()
        }
      }

      const [existing] = await tx
        .select()
        .from(objects)
        .where(and(eq(objects.bucketId, upload.bucketId), eq(objects.key, upload.key)))
        .limit(1)
      if (
        conditions.ifMatch !== undefined &&
        (existing === undefined ||
          !etagListMatches(conditions.ifMatch, existing.etag, true))
      ) {
        throw errors.preconditionFailed()
      }
      if (
        conditions.ifNoneMatch !== undefined &&
        existing !== undefined &&
        etagListMatches(conditions.ifNoneMatch, existing.etag, false)
      ) {
        throw errors.preconditionFailed()
      }
      const replacedChunkRows =
        existing === undefined
          ? []
          : await tx
              .select()
              .from(objectChunks)
              .where(eq(objectChunks.objectId, existing.id))
              .orderBy(asc(objectChunks.sequence))

      const objectId = existing?.id ?? randomUUID()
      const size = selectedParts.reduce((sum, part) => sum + part.size, 0)
      const now = new Date()
      const values = {
        size,
        etag: finalEtag,
        contentType: upload.contentType,
        contentDisposition: upload.contentDisposition,
        contentEncoding: upload.contentEncoding,
        contentLanguage: upload.contentLanguage,
        cacheControl: upload.cacheControl,
        expiresAt: upload.expiresAt,
        metadata: upload.metadata,
        updatedAt: now,
      }

      let object: ObjectRow
      if (existing === undefined) {
        const [inserted] = await tx
          .insert(objects)
          .values({
            id: objectId,
            bucketId: upload.bucketId,
            key: upload.key,
            ...values,
            createdAt: now,
          })
          .returning()
        if (inserted === undefined) {
          throw new Error('Object insert did not return a row')
        }
        object = inserted
      } else {
        const [updated] = await tx
          .update(objects)
          .set(values)
          .where(eq(objects.id, objectId))
          .returning()
        if (updated === undefined) {
          throw new Error('Object update did not return a row')
        }
        object = updated
        await tx.delete(objectChunks).where(eq(objectChunks.objectId, objectId))
      }

      let objectSequence = 0
      let objectOffset = 0
      const finalChunks: Array<typeof objectChunks.$inferInsert> = []
      for (const part of selectedParts) {
        const chunks = await tx
          .select()
          .from(multipartPartChunks)
          .where(eq(multipartPartChunks.partId, part.id))
          .orderBy(asc(multipartPartChunks.sequence))
        validatePartManifest(part, chunks)
        for (const chunk of chunks) {
          finalChunks.push({
            id: randomUUID(),
            objectId,
            sequence: objectSequence,
            byteOffset: objectOffset,
            size: chunk.size,
            sha256: chunk.sha256,
            telegramChatId: chunk.telegramChatId,
            telegramMessageId: chunk.telegramMessageId,
            telegramFileId: chunk.telegramFileId,
            telegramFileUniqueId: chunk.telegramFileUniqueId,
          })
          objectSequence += 1
          objectOffset += chunk.size
        }
      }
      if (finalChunks.length > 0) {
        await tx.insert(objectChunks).values(finalChunks)
      }

      await enqueueGarbage(
        tx,
        [...replacedChunkRows, ...abandonedChunks],
        this.garbageGraceMs,
      )
      await tx.delete(multipartUploads).where(eq(multipartUploads.uploadId, uploadId))
      return {
        object,
        replacedChunks: replacedChunkRows.map(toTelegramChunk),
        abandonedChunks: abandonedChunks.map(toTelegramChunk),
      }
    })
  }
}

function toTelegramChunk(
  row: ObjectChunkRow | MultipartPartChunkRow,
): TelegramChunk {
  return {
    sequence: row.sequence,
    byteOffset: row.byteOffset,
    size: row.size,
    sha256: row.sha256,
    telegramChatId: row.telegramChatId,
    telegramMessageId: row.telegramMessageId,
    telegramFileId: row.telegramFileId,
    telegramFileUniqueId: row.telegramFileUniqueId,
  }
}

async function enqueueGarbage(
  executor: Pick<Database, 'insert'>,
  chunks: Array<ObjectChunkRow | MultipartPartChunkRow>,
  graceMs: number,
): Promise<void> {
  if (chunks.length === 0) {
    return
  }
  const now = new Date()
  await executor
    .insert(telegramGarbage)
    .values(
      chunks.map((chunk) => ({
        id: randomUUID(),
        telegramChatId: chunk.telegramChatId,
        telegramMessageId: chunk.telegramMessageId,
        telegramFileId: chunk.telegramFileId,
        deleteAfter: new Date(now.getTime() + graceMs),
        createdAt: now,
        updatedAt: now,
      })),
    )
    .onConflictDoNothing({
      target: [
        telegramGarbage.telegramChatId,
        telegramGarbage.telegramMessageId,
      ],
    })
}

async function clearPendingGarbage(
  executor: Pick<Database, 'delete'>,
  chunks: TelegramChunk[],
): Promise<void> {
  for (const chunk of chunks) {
    await executor
      .delete(telegramGarbage)
      .where(
        and(
          eq(telegramGarbage.telegramChatId, chunk.telegramChatId),
          eq(telegramGarbage.telegramMessageId, chunk.telegramMessageId),
        ),
      )
  }
}

function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (character) => `\\${character}`)
}

function normalizeEtag(value: string): string {
  return value.replace(/^"|"$/g, '').toLowerCase()
}

function etagListMatches(value: string, etag: string, strong: boolean): boolean {
  return value.split(',').some((candidate) => {
    const trimmed = candidate.trim()
    if (trimmed === '*') {
      return true
    }
    if (strong && trimmed.startsWith('W/')) {
      return false
    }
    return normalizeEtag(trimmed.replace(/^W\//, '')) === normalizeEtag(etag)
  })
}

function validatePartManifest(
  part: MultipartPartRow,
  chunks: MultipartPartChunkRow[],
): void {
  let expectedOffset = 0
  for (const [index, chunk] of chunks.entries()) {
    if (
      chunk.sequence !== index ||
      chunk.byteOffset !== expectedOffset ||
      !Number.isSafeInteger(chunk.size) ||
      chunk.size <= 0 ||
      !/^[a-fA-F0-9]{64}$/.test(chunk.sha256)
    ) {
      throw new Error(`Multipart part ${part.id} has an invalid chunk manifest`)
    }
    expectedOffset += chunk.size
    if (!Number.isSafeInteger(expectedOffset)) {
      throw new Error(`Multipart part ${part.id} exceeds safe size limits`)
    }
  }
  if (expectedOffset !== part.size) {
    throw new Error(
      `Multipart part ${part.id} manifest covers ${expectedOffset} bytes; expected ${part.size}`,
    )
  }
}
