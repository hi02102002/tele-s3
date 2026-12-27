import { once } from 'node:events'
import type { AddressInfo } from 'node:net'
import { Readable } from 'node:stream'

import { serve, type ServerType } from '@hono/node-server'
import {
  CompleteMultipartUploadCommand,
  CopyObjectCommand,
  CreateBucketCommand,
  CreateMultipartUploadCommand,
  DeleteBucketCommand,
  DeleteObjectCommand,
  DeleteObjectsCommand,
  GetObjectCommand,
  HeadBucketCommand,
  HeadObjectCommand,
  ListBucketsCommand,
  ListObjectsV2Command,
  ListPartsCommand,
  PutObjectCommand,
  S3Client,
  UploadPartCommand,
} from '@aws-sdk/client-s3'
import { createPresignedPost } from '@aws-sdk/s3-presigned-post'
import { getSignedUrl } from '@aws-sdk/s3-request-presigner'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import type { AppConfig } from '../src/config.js'
import { createDatabase, type DatabaseConnection } from '../src/db/client.js'
import { Logger } from '../src/logger.js'
import { createS3App } from '../src/s3/app.js'
import { Catalog } from '../src/storage/catalog.js'
import { GarbageCollector } from '../src/storage/garbage-collector.js'
import { ObjectService } from '../src/storage/object-service.js'
import type { BlobStore, UploadedBlob } from '../src/telegram/blob-store.js'

const ACCESS_KEY = 'integration-key'
const SECRET_KEY = 'integration-secret-key-at-least-32-characters'
const BUCKET = 'integration-bucket'
const ALLOWED_ORIGIN = 'http://app.example'

class MemoryBlobStore implements BlobStore {
  readonly blobs = new Map<string, Uint8Array>()
  private nextId = 1

  async upload(data: Uint8Array): Promise<UploadedBlob> {
    const id = String(this.nextId++)
    this.blobs.set(id, data.slice())
    return {
      telegramChatId: 'test-chat',
      telegramMessageId: Number(id),
      telegramFileId: id,
      telegramFileUniqueId: `unique-${id}`,
    }
  }

  async download(
    fileId: string,
    range?: { start: number; end: number },
  ): Promise<Uint8Array> {
    const value = this.blobs.get(fileId)
    if (value === undefined) {
      throw new Error(`Missing in-memory blob ${fileId}`)
    }
    return range === undefined
      ? value.slice()
      : value.slice(range.start, range.end + 1)
  }

  async delete(_chatId: string, messageId: number): Promise<void> {
    this.blobs.delete(String(messageId))
  }
}

describe.sequential('S3 SDK compatibility', () => {
  let connection: DatabaseConnection
  let server: ServerType
  let client: S3Client
  let endpoint: string
  let catalog: Catalog
  let objects: ObjectService
  const blobStore = new MemoryBlobStore()

  beforeAll(async () => {
    const config: AppConfig = {
      nodeEnv: 'test',
      host: '127.0.0.1',
      port: 0,
      databasePath: 'memory://',
      databaseSslMode: 'require',
      isVercel: false,
      s3: {
        region: 'us-east-1',
        accessKey: ACCESS_KEY,
        secretKey: SECRET_KEY,
        corsAllowedOrigins: [ALLOWED_ORIGIN],
        postObjectMaxBytes: 1024 * 1024,
      },
      telegram: {
        botToken: 'test',
        chatId: 'test-chat',
        apiBaseUrl: 'http://telegram.invalid',
        fileBaseUrl: 'http://telegram.invalid',
        chunkSizeBytes: 1024 * 1024,
        uploadIntervalMs: 0,
        requestTimeoutMs: 1000,
        maxRetries: 0,
        deleteGraceMs: 60_000,
        garbageCollectionIntervalMs: 1000,
      },
      logLevel: 'error',
    }

    connection = createDatabase(config.databasePath)
    await connection.migrate()
    catalog = new Catalog(connection.db, 0)
    await catalog.bootstrapAccessKey(ACCESS_KEY, SECRET_KEY)
    objects = new ObjectService(catalog, blobStore, config.telegram.chunkSizeBytes)
    const app = createS3App({
      config,
      catalog,
      objects,
      logger: new Logger('error'),
    })

    server = serve({
      fetch: app.fetch,
      hostname: '127.0.0.1',
      port: 0,
    })
    if (!server.listening) {
      await once(server, 'listening')
    }
    const address = server.address() as AddressInfo
    endpoint = `http://127.0.0.1:${address.port}`
    client = new S3Client({
      endpoint,
      region: config.s3.region,
      forcePathStyle: true,
      credentials: {
        accessKeyId: ACCESS_KEY,
        secretAccessKey: SECRET_KEY,
      },
    })
  }, 30_000)

  afterAll(async () => {
    client.destroy()
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error === undefined ? resolve() : reject(error)))
    })
    await connection.close()
  })

  it('serves the browser API tester without requiring S3 credentials', async () => {
    const response = await fetch(`${endpoint}/_tele-s3/test`)
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toContain('text/html')
    expect(response.headers.get('content-security-policy')).toContain(
      "default-src 'self'",
    )
    expect(await response.text()).toContain('TeleS3 API Tester')
  })

  it('creates and lists buckets', async () => {
    await client.send(new CreateBucketCommand({ Bucket: BUCKET }))
    const listed = await client.send(new ListBucketsCommand({}))
    expect(listed.Buckets?.map((bucket) => bucket.Name)).toContain(BUCKET)
  })

  it('does not create a missing bucket on read-only requests', async () => {
    const probeBucket = 'probe-missing-bucket'
    await expect(
      client.send(new HeadBucketCommand({ Bucket: probeBucket })),
    ).rejects.toMatchObject({ $metadata: { httpStatusCode: 404 } })
    await expect(
      client.send(new ListObjectsV2Command({ Bucket: probeBucket })),
    ).rejects.toMatchObject({ name: 'NoSuchBucket' })
    await expect(
      client.send(new GetObjectCommand({ Bucket: probeBucket, Key: 'k' })),
    ).rejects.toMatchObject({ name: 'NoSuchBucket' })
    const allBuckets = await client.send(new ListBucketsCommand({}))
    expect(allBuckets.Buckets?.map((b) => b.Name)).not.toContain(probeBucket)
  })

  it('automatically creates a missing bucket on demand when writing an object', async () => {
    const autoBucket = 'auto-created-bucket'
    await client.send(
      new PutObjectCommand({ Bucket: autoBucket, Key: 'k', Body: 'x' }),
    )
    const allBuckets = await client.send(new ListBucketsCommand({}))
    expect(allBuckets.Buckets?.map((b) => b.Name)).toContain(autoBucket)
    await client.send(new DeleteObjectCommand({ Bucket: autoBucket, Key: 'k' }))
    await client.send(new DeleteBucketCommand({ Bucket: autoBucket }))
  })

  it('round-trips an object, metadata, range, and listing with default SDK checksums', async () => {
    const body = Buffer.from('hello from Telegram-backed S3')
    const put = await client.send(
      new PutObjectCommand({
        Bucket: BUCKET,
        Key: 'folder/hello world.txt',
        Body: body,
        ContentType: 'text/plain',
        CacheControl: 'public, max-age=60',
        Metadata: { source: 'integration-test' },
      }),
    )
    expect(put.ETag).toMatch(/^"[a-f0-9]{32}"$/)

    const head = await client.send(
      new HeadObjectCommand({
        Bucket: BUCKET,
        Key: 'folder/hello world.txt',
      }),
    )
    expect(head.ContentLength).toBe(body.byteLength)
    expect(head.ContentType).toBe('text/plain')
    expect(head.Metadata).toEqual({ source: 'integration-test' })

    const ranged = await client.send(
      new GetObjectCommand({
        Bucket: BUCKET,
        Key: 'folder/hello world.txt',
        Range: 'bytes=6-18',
      }),
    )
    expect(Buffer.from(await ranged.Body!.transformToByteArray()).toString()).toBe(
      body.subarray(6, 19).toString(),
    )
    expect(ranged.ContentRange).toBe(`bytes 6-18/${body.byteLength}`)

    const listed = await client.send(
      new ListObjectsV2Command({
        Bucket: BUCKET,
        Prefix: 'folder/',
        Delimiter: '/',
      }),
    )
    expect(listed.Contents?.map((object) => object.Key)).toEqual([
      'folder/hello world.txt',
    ])

    await client.send(
      new DeleteObjectCommand({
        Bucket: BUCKET,
        Key: 'folder/hello world.txt',
      }),
    )
  })

  it('assembles multipart uploads from already stored Telegram chunks', async () => {
    const key = 'multipart.bin'
    const firstPart = Buffer.alloc(5 * 1024 * 1024, 0x61)
    const secondPart = Buffer.from('last-part')
    const initiated = await client.send(
      new CreateMultipartUploadCommand({
        Bucket: BUCKET,
        Key: key,
        ContentType: 'application/octet-stream',
      }),
    )
    const uploadId = initiated.UploadId!

    const first = await client.send(
      new UploadPartCommand({
        Bucket: BUCKET,
        Key: key,
        UploadId: uploadId,
        PartNumber: 1,
        Body: firstPart,
      }),
    )
    const second = await client.send(
      new UploadPartCommand({
        Bucket: BUCKET,
        Key: key,
        UploadId: uploadId,
        PartNumber: 2,
        Body: secondPart,
      }),
    )

    const parts = await client.send(
      new ListPartsCommand({
        Bucket: BUCKET,
        Key: key,
        UploadId: uploadId,
        MaxParts: 1,
      }),
    )
    expect(parts.Parts).toHaveLength(1)
    expect(parts.IsTruncated).toBe(true)
    const remainingParts = await client.send(
      new ListPartsCommand({
        Bucket: BUCKET,
        Key: key,
        UploadId: uploadId,
        PartNumberMarker: parts.NextPartNumberMarker,
      }),
    )
    expect(remainingParts.Parts).toHaveLength(1)
    expect(remainingParts.Parts?.[0]?.PartNumber).toBe(2)

    const completed = await client.send(
      new CompleteMultipartUploadCommand({
        Bucket: BUCKET,
        Key: key,
        UploadId: uploadId,
        MultipartUpload: {
          Parts: [
            { PartNumber: 1, ETag: first.ETag },
            { PartNumber: 2, ETag: second.ETag },
          ],
        },
      }),
    )
    expect(completed.ETag).toMatch(/-2"$/)

    const downloaded = await client.send(
      new GetObjectCommand({ Bucket: BUCKET, Key: key }),
    )
    const bytes = Buffer.from(await downloaded.Body!.transformToByteArray())
    expect(bytes.byteLength).toBe(firstPart.byteLength + secondPart.byteLength)
    expect(bytes.subarray(0, 16)).toEqual(firstPart.subarray(0, 16))
    expect(bytes.subarray(-secondPart.byteLength)).toEqual(secondPart)

    await client.send(new DeleteObjectCommand({ Bucket: BUCKET, Key: key }))
  }, 30_000)

  it('accepts presigned PUT and GET URLs', async () => {
    const key = 'presigned/with + symbols.txt'
    const presignedBody = Buffer.from('signed payload')
    const putUrl = await getSignedUrl(
      client,
      new PutObjectCommand({
        Bucket: BUCKET,
        Key: key,
        ContentType: 'text/plain',
        Body: presignedBody,
        ChecksumAlgorithm: 'CRC64NVME',
        Metadata: { source: 'presigned-query' },
      }),
      { expiresIn: 60 },
    )
    const putResponse = await fetch(putUrl, {
      method: 'PUT',
      headers: { 'content-type': 'text/plain' },
      body: presignedBody,
    })
    expect(putResponse.status).toBe(200)

    const blobsBeforeTamper = blobStore.blobs.size
    const tamperedResponse = await fetch(putUrl, {
      method: 'PUT',
      headers: { 'content-type': 'text/plain' },
      body: Buffer.from('figned payload'),
    })
    expect(tamperedResponse.status).toBe(400)
    expect(await tamperedResponse.text()).toContain('<Code>BadDigest</Code>')
    expect(blobStore.blobs.size).toBe(blobsBeforeTamper)

    const getUrl = await getSignedUrl(
      client,
      new GetObjectCommand({
        Bucket: BUCKET,
        Key: key,
      }),
      { expiresIn: 60 },
    )
    const getResponse = await fetch(getUrl)
    expect(getResponse.status).toBe(200)
    expect(await getResponse.text()).toBe(presignedBody.toString())
    expect(getResponse.headers.get('x-amz-meta-source')).toBe('presigned-query')

    await client.send(new DeleteObjectCommand({ Bucket: BUCKET, Key: key }))
  })

  it('accepts header-signed HEAD requests that a proxy rewrote to GET', async () => {
    const key = 'proxied/photo.jpg'
    const body = Buffer.from('jpeg bytes')
    await client.send(
      new PutObjectCommand({
        Bucket: BUCKET,
        Key: key,
        Body: body,
        ContentType: 'image/jpeg',
      }),
    )

    // Cloudflare forwards HEAD for cacheable paths as GET after signing.
    const proxiedClient = new S3Client({
      endpoint,
      region: 'us-east-1',
      forcePathStyle: true,
      credentials: { accessKeyId: ACCESS_KEY, secretAccessKey: SECRET_KEY },
    })
    proxiedClient.middlewareStack.add(
      (next) => async (args) => {
        const request = args.request as { method?: string }
        if (request.method === 'HEAD') request.method = 'GET'
        return next(args)
      },
      { step: 'deserialize', priority: 'low' },
    )
    const head = await proxiedClient.send(
      new HeadObjectCommand({ Bucket: BUCKET, Key: key }),
    )
    expect(head.ContentLength).toBe(body.byteLength)
    expect(head.ContentType).toBe('image/jpeg')
    proxiedClient.destroy()

    // A presigned HEAD URL must not become a download link.
    const headUrl = await getSignedUrl(
      client,
      new HeadObjectCommand({ Bucket: BUCKET, Key: key }),
      { expiresIn: 60 },
    )
    const presignedAsGet = await fetch(headUrl, { method: 'GET' })
    expect(presignedAsGet.status).toBe(403)
    expect(await presignedAsGet.text()).toContain('SignatureDoesNotMatch')

    await client.send(new DeleteObjectCommand({ Bucket: BUCKET, Key: key }))
  })

  it('marks object responses private unless the object sets Cache-Control', async () => {
    const plainKey = 'cache/plain.jpg'
    const cachedKey = 'cache/public.jpg'
    await client.send(
      new PutObjectCommand({ Bucket: BUCKET, Key: plainKey, Body: 'a' }),
    )
    await client.send(
      new PutObjectCommand({
        Bucket: BUCKET,
        Key: cachedKey,
        Body: 'b',
        CacheControl: 'public, max-age=60',
      }),
    )

    const plain = await client.send(
      new GetObjectCommand({ Bucket: BUCKET, Key: plainKey }),
    )
    expect(plain.CacheControl).toBe('private')
    const head = await client.send(
      new HeadObjectCommand({ Bucket: BUCKET, Key: plainKey }),
    )
    expect(head.CacheControl).toBe('private')
    const cached = await client.send(
      new GetObjectCommand({ Bucket: BUCKET, Key: cachedKey }),
    )
    expect(cached.CacheControl).toBe('public, max-age=60')

    await client.send(new DeleteObjectCommand({ Bucket: BUCKET, Key: plainKey }))
    await client.send(new DeleteObjectCommand({ Bucket: BUCKET, Key: cachedKey }))
  })

  it('decodes SigV4 aws-chunked request streams', async () => {
    const key = 'unknown-length-stream.txt'
    const chunks = [Buffer.from('unknown '), Buffer.from('length '), Buffer.from('stream')]
    await client.send(
      new PutObjectCommand({
        Bucket: BUCKET,
        Key: key,
        Body: Readable.from(chunks),
        ContentLength: chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0),
        ContentType: 'text/plain',
      }),
    )

    const response = await client.send(new GetObjectCommand({ Bucket: BUCKET, Key: key }))
    expect(Buffer.from(await response.Body!.transformToByteArray()).toString()).toBe(
      'unknown length stream',
    )
    await client.send(new DeleteObjectCommand({ Bucket: BUCKET, Key: key }))
  })

  it('binds a presigned DeleteObjects body to its signed CRC32 checksum', async () => {
    const keys = ['safe-a', 'safe-b']
    for (const key of keys) {
      await client.send(
        new PutObjectCommand({
          Bucket: BUCKET,
          Key: key,
          Body: key,
        }),
      )
    }

    const command = new DeleteObjectsCommand({
      Bucket: BUCKET,
      Delete: { Objects: [{ Key: 'safe-a' }] },
    })
    const signedUrl = await getSignedUrl(client, command, { expiresIn: 60 })
    const exactBody =
      '<?xml version="1.0" encoding="UTF-8"?><Delete xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Object><Key>safe-a</Key></Object></Delete>'
    const correct = await fetch(signedUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/xml' },
      body: exactBody,
    })
    expect(correct.status).toBe(200)

    const tampered = await fetch(signedUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/xml' },
      body: exactBody.replace('safe-a', 'safe-b'),
    })
    expect(tampered.status).toBe(400)
    expect(await tampered.text()).toContain('<Code>BadDigest</Code>')

    const surviving = await client.send(
      new HeadObjectCommand({ Bucket: BUCKET, Key: 'safe-b' }),
    )
    expect(surviving.ContentLength).toBe('safe-b'.length)
    await client.send(new DeleteObjectCommand({ Bucket: BUCKET, Key: 'safe-b' }))
  })

  it('keeps overwritten chunks alive while an earlier read lease is active', async () => {
    const key = 'leased-overwrite.txt'
    await client.send(
      new PutObjectCommand({ Bucket: BUCKET, Key: key, Body: 'old value' }),
    )
    const bucket = await catalog.getBucket(BUCKET)
    const stored = await objects.loadObject(bucket!.id, BUCKET, key)
    const oldFileId = stored.chunks[0]!.telegramFileId
    const pendingRead = objects.openStoredObject(stored)

    await client.send(
      new PutObjectCommand({ Bucket: BUCKET, Key: key, Body: 'new value' }),
    )
    const collector = new GarbageCollector(
      catalog,
      blobStore,
      (fileId) => objects.isFileInUse(fileId),
      new Logger('error'),
      1,
    )

    await collector.runOnce()
    expect(blobStore.blobs.has(oldFileId)).toBe(true)
    await pendingRead.body.cancel()
    await new Promise((resolve) => setTimeout(resolve, 2))
    await collector.runOnce()
    expect(blobStore.blobs.has(oldFileId)).toBe(false)

    await client.send(new DeleteObjectCommand({ Bucket: BUCKET, Key: key }))
  })

  it('rejects unsupported S3 feature headers before storing bytes', async () => {
    await expect(
      client.send(
        new PutObjectCommand({
          Bucket: BUCKET,
          Key: 'tagged.txt',
          Body: 'must not be stored',
          Tagging: 'retention=required',
        }),
      ),
    ).rejects.toMatchObject({
      name: 'NotImplemented',
      $metadata: { httpStatusCode: 501 },
    })
    await expect(
      client.send(
        new HeadObjectCommand({ Bucket: BUCKET, Key: 'tagged.txt' }),
      ),
    ).rejects.toMatchObject({ name: 'NotFound' })
  })

  it('detects corruption even when only part of a Telegram chunk is read', async () => {
    const key = 'corrupt-range.bin'
    await client.send(
      new PutObjectCommand({ Bucket: BUCKET, Key: key, Body: 'integrity' }),
    )
    const bucket = await catalog.getBucket(BUCKET)
    const stored = await objects.loadObject(bucket!.id, BUCKET, key)
    const fileId = stored.chunks[0]!.telegramFileId
    const corrupted = blobStore.blobs.get(fileId)!
    corrupted[2] = corrupted[2]! ^ 0xff

    const read = objects.openStoredObject(stored, { start: 2, end: 3 })
    await expect(new Response(read.body).arrayBuffer()).rejects.toThrow(
      /integrity check/,
    )
    await client.send(new DeleteObjectCommand({ Bucket: BUCKET, Key: key }))
  })

  it('decodes unsigned aws-chunked requests without trailers', async () => {
    const key = 'unsigned-chunked.txt'
    const payload = 'b\r\nhello world\r\n0\r\n\r\n'
    const putUrl = endpoint + '/' + BUCKET + '/' + key
    const amzDate = new Date().toISOString().replace(/[:-]|\.\d{3}/g, '')
    const credDate = amzDate.slice(0, 8)
    const response = await fetch(putUrl, {
      method: 'PUT',
      headers: {
        'content-encoding': 'aws-chunked',
        'x-amz-decoded-content-length': '11',
        'x-amz-content-sha256': 'UNSIGNED-PAYLOAD',
        authorization: `AWS4-HMAC-SHA256 Credential=${ACCESS_KEY}/${credDate}/us-east-1/s3/aws4_request, SignedHeaders=content-encoding;host;x-amz-content-sha256;x-amz-date;x-amz-decoded-content-length, Signature=0000000000000000000000000000000000000000000000000000000000000000`,
        'x-amz-date': amzDate,
      },
      body: payload,
    })
    expect(response.status).toBe(403)
    const xml = await response.text()
    expect(xml).toContain('<Code>SignatureDoesNotMatch</Code>')
    expect(xml).not.toContain('Streaming payload modes require aws-chunked')
  })

  it('copies an object into new chunks that outlive the source', async () => {
    const body = new Uint8Array(3 * 1024 * 1024 + 17).map((_, index) => index % 251)
    const put = await client.send(
      new PutObjectCommand({
        Bucket: BUCKET,
        Key: 'copy/source.jpg',
        Body: body,
        ContentType: 'image/jpeg',
        Metadata: { origin: 'camera' },
      }),
    )

    const copied = await client.send(
      new CopyObjectCommand({
        Bucket: BUCKET,
        Key: 'copy/target.jpg',
        CopySource: `${BUCKET}/copy/source.jpg`,
      }),
    )
    expect(copied.CopyObjectResult?.ETag).toBe(put.ETag)
    expect(copied.CopyObjectResult?.LastModified).toBeInstanceOf(Date)

    await client.send(new DeleteObjectCommand({ Bucket: BUCKET, Key: 'copy/source.jpg' }))
    // Source chunks become garbage immediately (grace 0); the copy must not share them.
    await new GarbageCollector(catalog, blobStore, () => false, new Logger('error'), 1).runOnce()

    const read = await client.send(
      new GetObjectCommand({ Bucket: BUCKET, Key: 'copy/target.jpg' }),
    )
    expect(read.ContentType).toBe('image/jpeg')
    expect(read.Metadata).toEqual({ origin: 'camera' })
    expect(Buffer.from(await read.Body!.transformToByteArray()).equals(Buffer.from(body))).toBe(true)

    await client.send(new DeleteObjectCommand({ Bucket: BUCKET, Key: 'copy/target.jpg' }))
  })

  it('replaces headers on copy when the metadata directive is REPLACE', async () => {
    await client.send(
      new PutObjectCommand({
        Bucket: BUCKET,
        Key: 'copy/replace-source.txt',
        Body: 'hello copy',
        ContentType: 'text/plain',
        Metadata: { stale: 'yes' },
      }),
    )
    await client.send(
      new CopyObjectCommand({
        Bucket: BUCKET,
        Key: 'copy/replace-target.txt',
        CopySource: encodeURIComponent(`${BUCKET}/copy/replace-source.txt`),
        MetadataDirective: 'REPLACE',
        ContentType: 'application/octet-stream',
        Metadata: { fresh: 'yes' },
      }),
    )
    const head = await client.send(
      new HeadObjectCommand({ Bucket: BUCKET, Key: 'copy/replace-target.txt' }),
    )
    expect(head.ContentType).toBe('application/octet-stream')
    expect(head.Metadata).toEqual({ fresh: 'yes' })
    expect(head.ContentLength).toBe('hello copy'.length)

    await client.send(
      new DeleteObjectsCommand({
        Bucket: BUCKET,
        Delete: {
          Objects: [{ Key: 'copy/replace-source.txt' }, { Key: 'copy/replace-target.txt' }],
        },
      }),
    )
  })

  it('rejects invalid copy requests', async () => {
    await expect(
      client.send(
        new CopyObjectCommand({
          Bucket: BUCKET,
          Key: 'copy/missing-target.txt',
          CopySource: `${BUCKET}/copy/does-not-exist.txt`,
        }),
      ),
    ).rejects.toMatchObject({ name: 'NoSuchKey' })

    await client.send(
      new PutObjectCommand({ Bucket: BUCKET, Key: 'copy/self.txt', Body: 'self' }),
    )
    await expect(
      client.send(
        new CopyObjectCommand({
          Bucket: BUCKET,
          Key: 'copy/self.txt',
          CopySource: `${BUCKET}/copy/self.txt`,
        }),
      ),
    ).rejects.toMatchObject({ name: 'InvalidRequest' })
    await expect(
      client.send(
        new CopyObjectCommand({
          Bucket: BUCKET,
          Key: 'copy/versioned.txt',
          CopySource: `${BUCKET}/copy/self.txt?versionId=abc`,
        }),
      ),
    ).rejects.toMatchObject({ name: 'NotImplemented' })
    await expect(
      client.send(
        new CopyObjectCommand({
          Bucket: BUCKET,
          Key: 'copy/other-bucket.txt',
          CopySource: 'bucket-that-does-not-exist/copy/self.txt',
        }),
      ),
    ).rejects.toMatchObject({ name: 'NoSuchBucket' })

    await client.send(new DeleteObjectCommand({ Bucket: BUCKET, Key: 'copy/self.txt' }))
  })

  describe('browser form uploads (POST Object)', () => {
    const signForm = (key: string, maxSize = 64) =>
      createPresignedPost(client, {
        Bucket: BUCKET,
        Key: key,
        Conditions: [
          ['content-length-range', 1, maxSize],
          ['eq', '$Content-Type', 'text/markdown'],
        ],
        Fields: { 'Content-Type': 'text/markdown' },
        Expires: 600,
      })

    const postForm = (
      target: { url: string; fields: Record<string, string> },
      body: string,
      { extra = {}, origin }: { extra?: Record<string, string>; origin?: string } = {},
    ) => {
      const form = new FormData()
      for (const [name, value] of Object.entries({ ...target.fields, ...extra })) {
        form.append(name, value)
      }
      form.append('file', new Blob([body], { type: 'text/markdown' }), 'notes.md')
      return fetch(target.url, {
        method: 'POST',
        body: form,
        headers: origin === undefined ? {} : { origin },
      })
    }

    const errorCode = async (response: Response) =>
      /<Code>([^<]+)<\/Code>/.exec(await response.text())?.[1]

    it('stores a file posted with a signed policy', async () => {
      const target = await signForm('posted/notes.md')

      const response = await postForm(target, '# Notes', { origin: ALLOWED_ORIGIN })

      expect(response.status).toBe(204)
      expect(response.headers.get('etag')).toMatch(/^".+"$/)
      expect(response.headers.get('access-control-allow-origin')).toBe(ALLOWED_ORIGIN)
      const stored = await client.send(
        new GetObjectCommand({ Bucket: BUCKET, Key: 'posted/notes.md' }),
      )
      expect(stored.ContentType).toBe('text/markdown')
      expect(await stored.Body?.transformToString()).toBe('# Notes')
      await client.send(new DeleteObjectCommand({ Bucket: BUCKET, Key: 'posted/notes.md' }))
    })

    it('answers 201 with a PostResponse when the form asks for it', async () => {
      const target = await createPresignedPost(client, {
        Bucket: BUCKET,
        Key: 'posted/created.md',
        Conditions: [['eq', '$success_action_status', '201']],
        Fields: { success_action_status: '201' },
      })

      const response = await postForm(target, 'created')

      expect(response.status).toBe(201)
      expect(await response.text()).toContain('<Key>posted/created.md</Key>')
      await client.send(new DeleteObjectCommand({ Bucket: BUCKET, Key: 'posted/created.md' }))
    })

    it.each([
      ['a file over content-length-range', { body: 'x'.repeat(65) }, 400, 'EntityTooLarge'],
      ['a changed key', { extra: { key: 'posted/other.md' } }, 403, 'AccessDenied'],
      ['another content type', { extra: { 'Content-Type': 'text/html' } }, 403, 'AccessDenied'],
      ['a field the policy does not cover', { extra: { 'x-amz-meta-owner': 'eve' } }, 403, 'AccessDenied'],
      ['a forged signature', { extra: { 'X-Amz-Signature': '0'.repeat(64) } }, 403, 'SignatureDoesNotMatch'],
    ] as const)('refuses %s and stores nothing', async (_, change, status, code) => {
      const target = await signForm('posted/refused.md')

      const response = await postForm(
        target,
        'body' in change ? change.body : 'fine',
        'extra' in change ? { extra: change.extra } : {},
      )

      expect(response.status).toBe(status)
      expect(await errorCode(response)).toBe(code)
      for (const key of ['posted/refused.md', 'posted/other.md']) {
        await expect(
          client.send(new HeadObjectCommand({ Bucket: BUCKET, Key: key })),
        ).rejects.toMatchObject({ name: 'NotFound' })
      }
    })

    it('refuses an expired policy', async () => {
      const target = await createPresignedPost(client, {
        Bucket: BUCKET,
        Key: 'posted/expired.md',
        Expires: -60,
      })

      const response = await postForm(target, 'late')

      expect(response.status).toBe(403)
      expect(await errorCode(response)).toBe('AccessDenied')
    })

    it('refuses a body over the configured POST limit before reading it', async () => {
      const target = await signForm('posted/huge.md', 4 * 1024 * 1024)

      const response = await postForm(target, 'x'.repeat(1024 * 1024 + 1))

      expect(response.status).toBe(400)
      expect(await errorCode(response)).toBe('EntityTooLarge')
    })
  })

  describe('CORS', () => {
    it('answers a preflight from an allowed origin without credentials', async () => {
      const response = await fetch(`${endpoint}/${BUCKET}`, {
        method: 'OPTIONS',
        headers: {
          origin: ALLOWED_ORIGIN,
          'access-control-request-method': 'POST',
          'access-control-request-headers': 'content-type',
        },
      })

      expect(response.status).toBe(200)
      expect(response.headers.get('access-control-allow-origin')).toBe(ALLOWED_ORIGIN)
      expect(response.headers.get('access-control-allow-methods')).toContain('POST')
      expect(response.headers.get('access-control-allow-headers')).toBe('content-type')
    })

    it('refuses a preflight from another origin', async () => {
      const response = await fetch(`${endpoint}/${BUCKET}`, {
        method: 'OPTIONS',
        headers: {
          origin: 'http://evil.example',
          'access-control-request-method': 'POST',
        },
      })

      expect(response.status).toBe(403)
      expect(response.headers.get('access-control-allow-origin')).toBeNull()
    })

    it('lets an allowed origin read error responses too', async () => {
      const response = await fetch(`${endpoint}/${BUCKET}/missing.txt`, {
        headers: { origin: ALLOWED_ORIGIN },
      })

      expect(response.status).toBe(403)
      expect(response.headers.get('access-control-allow-origin')).toBe(ALLOWED_ORIGIN)
      expect(response.headers.get('access-control-expose-headers')).toContain('ETag')
    })
  })

  it('deletes the empty bucket', async () => {
    await client.send(new DeleteBucketCommand({ Bucket: BUCKET }))
  })
})
