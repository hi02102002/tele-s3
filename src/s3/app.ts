import { createHash, randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'

import type { HttpBindings } from '@hono/node-server'
import { Hono, type Context } from 'hono'

import type { AppConfig } from '../config.js'
import type { BucketRow, ObjectRow } from '../db/schema.js'
import type { Logger } from '../logger.js'
import type { Catalog } from '../storage/catalog.js'
import type { GarbageCollector } from '../storage/garbage-collector.js'
import {
  headersFromObject,
  type ObjectService,
  type UploadChecks,
} from '../storage/object-service.js'
import type { ObjectHeaders } from '../storage/types.js'
import { decodeAwsChunkedBody } from './aws-chunked.js'
import { crc32Base64, crc64NvmeBase64 } from './checksums.js'
import {
  allowedOrigin,
  applyCorsHeaders,
  isPreflight,
  preflightResponse,
} from './cors.js'
import { asS3Error, errors, S3Error } from './errors.js'
import { listObjects } from './listing.js'
import {
  headersFromForm,
  isPostObjectRequest,
  readPostObjectForm,
  verifyPostPolicy,
} from './post-object.js'
import {
  parseRawQuery,
  queryValue,
  splitTarget,
  type AuthContext,
  verifySigV4,
} from './sigv4.js'
import {
  bucketLocationXml,
  completeMultipartXml,
  copyObjectXml,
  deleteObjectsXml,
  initiateMultipartXml,
  listBucketsXml,
  listObjectsV2Xml,
  listPartsXml,
  parseCompleteMultipartXml,
  parseCreateBucketRegion,
  parseDeleteObjectsXml,
  postResponseXml,
  s3ErrorResponse,
  xmlResponse,
} from './xml.js'

type Variables = {
  auth: AuthContext
  rawTarget: string
  requestId: string
}

type AppEnv = {
  Bindings: HttpBindings
  Variables: Variables
}

export type S3AppDependencies = {
  config: AppConfig
  catalog: Catalog
  objects: ObjectService
  logger: Logger
  garbageCollector?: Pick<GarbageCollector, 'runOnce'>
}

type Address = {
  bucket: string | null
  key: string | null
}

const HEALTH_PATH = '/_tele-s3/health'
const TEST_PAGE_PATH = '/_tele-s3/test'
const GARBAGE_COLLECTION_PATH = '/_tele-s3/gc'
const TEST_PAGE_FILE = new URL('../../public/test-api.html', import.meta.url)
const MAX_CONTROL_BODY_BYTES = 1024 * 1024
const SUPPORTED_CHECKSUM_NAMES = [
  'x-amz-checksum-crc32',
  'x-amz-checksum-crc64nvme',
  'x-amz-checksum-sha256',
] as const

type SupportedChecksumName = (typeof SUPPORTED_CHECKSUM_NAMES)[number]

type RequestChecksum = {
  name: SupportedChecksumName
  expected: string
  signed: boolean
}

const SUPPORTED_AMZ_QUERY_NAMES = new Set([
  'x-amz-algorithm',
  'x-amz-checksum-crc32',
  'x-amz-checksum-crc64nvme',
  'x-amz-checksum-mode',
  'x-amz-checksum-sha256',
  'x-amz-content-sha256',
  'x-amz-credential',
  'x-amz-date',
  'x-amz-expires',
  'x-amz-sdk-checksum-algorithm',
  'x-amz-security-token',
  'x-amz-signature',
  'x-amz-signedheaders',
])

export function createS3App(dependencies: S3AppDependencies): Hono<AppEnv> {
  const { config, catalog, objects, logger } = dependencies
  const app = new Hono<AppEnv>()

  app.onError((error, c) => {
    const requestId = c.get('requestId') || randomUUID().replace(/-/g, '')
    if (!(error instanceof S3Error)) {
      logger.error('Unhandled S3 request error', {
        requestId,
        method: c.req.method,
        target: redactTargetForLog(c.get('rawTarget') || getRawTarget(c)),
        error: error.message,
        stack: error.stack,
      })
    }
    return s3ErrorResponse(asS3Error(error), requestId, c.req.method === 'HEAD')
  })

  app.notFound((c) => {
    const requestId = c.get('requestId') || randomUUID().replace(/-/g, '')
    return s3ErrorResponse(
      new S3Error('NoSuchKey', 404, 'The specified resource does not exist.'),
      requestId,
      c.req.method === 'HEAD',
    )
  })

  app.use('*', async (c, next) => {
    const rawTarget = getRawTarget(c)
    const requestId = randomUUID().replace(/-/g, '')
    c.set('rawTarget', rawTarget)
    c.set('requestId', requestId)

    try {
      if (isPreflight(c.req.raw)) {
        c.res = preflightResponse(c.req.raw, config.s3.corsAllowedOrigins)
      } else {
        await next()
      }
    } catch (error) {
      if (!(error instanceof S3Error)) {
        logger.error('Unhandled S3 request error', {
          requestId,
          method: c.req.method,
          target: redactTargetForLog(rawTarget),
          error: error instanceof Error ? error.message : String(error),
          stack: error instanceof Error ? error.stack : undefined,
        })
      }
      c.res = s3ErrorResponse(asS3Error(error), requestId, c.req.method === 'HEAD')
    }

    c.res.headers.set('x-amz-request-id', requestId)
    c.res.headers.set('server', 'TeleS3')
    const origin = allowedOrigin(c.req.header('origin') ?? null, config.s3.corsAllowedOrigins)
    if (origin !== null) {
      applyCorsHeaders(c.res.headers, origin)
    }
    return c.res
  })

  app.use('*', async (c, next) => {
    const rawPath = splitTarget(c.get('rawTarget')).rawPath
    if (
      rawPath === HEALTH_PATH ||
      rawPath === TEST_PAGE_PATH ||
      rawPath === GARBAGE_COLLECTION_PATH
    ) {
      await next()
      return
    }
    // A browser form upload carries its signature in the form; postObject verifies it.
    if (isPostObjectRequest(c.req.raw, splitTarget(c.get('rawTarget')).rawQuery)) {
      await next()
      return
    }

    const verifyOptions = {
      region: config.s3.region,
      rawTarget: c.get('rawTarget'),
      ...(config.isVercel
        ? {
            canonicalHost:
              firstForwardedValue(c.req.header('x-forwarded-host')) ??
              new URL(c.req.url).host,
            recoverMissingContentLength: true,
          }
        : {}),
      getCredential: (accessKey: string) => catalog.getCredential(accessKey),
    }

    let auth: AuthContext
    try {
      auth = await verifySigV4(c.req.raw, verifyOptions)
    } catch (error) {
      // Caching proxies such as Cloudflare forward HEAD requests for cacheable
      // paths (e.g. *.jpg) as GET, which breaks the HEAD signature. Accept it
      // for header-signed requests only: that caller holds the secret key and
      // could sign the GET itself, so serving the GET grants nothing new (the
      // proxy drops the body when answering the HEAD). A presigned HEAD URL
      // must not turn into a download link, so it stays rejected.
      if (
        c.req.raw.method !== 'GET' ||
        !c.req.raw.headers.has('authorization') ||
        !(error instanceof S3Error) ||
        error.code !== 'SignatureDoesNotMatch'
      ) {
        throw error
      }
      auth = await verifySigV4(c.req.raw, {
        ...verifyOptions,
        method: 'HEAD',
      }).catch(() => {
        throw error
      })
    }
    c.set('auth', auth)
    await next()
  })

  app.get(HEALTH_PATH, async (c) => {
    try {
      await catalog.ping()
      return c.json({
        status: 'ok',
        service: 'tele-s3',
        database: 'ready',
      })
    } catch {
      return c.json(
        {
          status: 'unavailable',
          service: 'tele-s3',
          database: 'unavailable',
        },
        503,
      )
    }
  })

  app.get(TEST_PAGE_PATH, async () => {
    const html = await readFile(TEST_PAGE_FILE, 'utf8')
    return new Response(html, {
      headers: {
        'cache-control': 'no-store',
        'content-security-policy':
          "default-src 'self'; connect-src 'self'; img-src 'self' blob:; " +
          "script-src 'unsafe-inline'; style-src 'unsafe-inline'; object-src 'none'; base-uri 'none'",
        'content-type': 'text/html; charset=utf-8',
        'x-content-type-options': 'nosniff',
      },
    })
  })

  app.get(GARBAGE_COLLECTION_PATH, async (c) => {
    if (
      config.cronSecret === undefined ||
      c.req.header('authorization') !== `Bearer ${config.cronSecret}`
    ) {
      return c.json({ error: 'Unauthorized' }, 401)
    }
    if (dependencies.garbageCollector === undefined) {
      return c.json({ error: 'Garbage collector unavailable' }, 503)
    }

    await dependencies.garbageCollector.runOnce()
    return c.json({ ok: true })
  })

  app.all('*', async (c) => {
    rejectUnsupportedS3Headers(c.req.raw.headers)
    const { rawPath, rawQuery } = splitTarget(c.get('rawTarget'))
    const query = parseRawQuery(rawQuery)
    const address = parseAddress(
      rawPath,
      c.req.header('host') ?? new URL(c.req.url).host,
      config.s3.domain,
    )
    if (isPostObjectRequest(c.req.raw, rawQuery)) {
      if (address.bucket === null || address.key !== null) {
        throw errors.methodNotAllowed()
      }
      validateBucketName(address.bucket)
      return postObject(c, address.bucket, dependencies)
    }
    const auth = c.get('auth')

    if (address.bucket === null) {
      assertOnlyOperationQuery(query, [])
      if (c.req.method !== 'GET') {
        throw errors.methodNotAllowed()
      }
      const buckets = await catalog.listBuckets(auth.ownerId)
      return xmlResponse(listBucketsXml(buckets, auth.ownerId))
    }

    validateBucketName(address.bucket)
    if (address.key === null) {
      rejectMisplacedMetadata(c.req.raw.headers, query, false)
      return handleBucketRequest(c, query, address.bucket, dependencies)
    }

    validateObjectKey(address.key)
    rejectMisplacedMetadata(
      c.req.raw.headers,
      query,
      (c.req.method === 'PUT' && queryValue(query, 'uploadId') === undefined) ||
        (c.req.method === 'POST' && hasQuery(query, 'uploads')),
    )
    return handleObjectRequest(c, query, address.bucket, address.key, dependencies)
  })

  return app
}

async function handleBucketRequest(
  c: Context<AppEnv>,
  query: Array<[string, string]>,
  bucketName: string,
  dependencies: S3AppDependencies,
): Promise<Response> {
  const { catalog, config, objects } = dependencies
  const auth = c.get('auth')

  if (c.req.method === 'PUT') {
    assertOnlyOperationQuery(query, [])
    const body = await readControlBody(c.req.raw, auth, query)
    const requestedRegion = parseCreateBucketRegion(decodeControlXml(body))
    if (requestedRegion !== null && requestedRegion !== config.s3.region) {
      throw errors.invalidArgument(
        `The requested location ${requestedRegion} does not match ${config.s3.region}.`,
      )
    }
    await catalog.createBucket(bucketName, config.s3.region, auth.ownerId)
    return new Response(null, {
      status: 200,
      headers: {
        location: `/${encodeURIComponent(bucketName)}`,
        'x-amz-bucket-region': config.s3.region,
      },
    })
  }

  const bucket = await requireOwnedBucket(
    catalog,
    bucketName,
    auth.ownerId,
    config.s3.region,
    false,
  )
  if (c.req.method === 'HEAD') {
    assertOnlyOperationQuery(query, [])
    return new Response(null, {
      status: 200,
      headers: { 'x-amz-bucket-region': bucket.region },
    })
  }
  if (c.req.method === 'DELETE') {
    assertOnlyOperationQuery(query, [])
    await catalog.deleteBucket(bucket.id, bucket.name)
    return new Response(null, { status: 204 })
  }
  if (c.req.method === 'POST' && hasQuery(query, 'delete')) {
    assertOnlyOperationQuery(query, ['delete'])
    const body = await readControlBody(c.req.raw, auth, query, {
      requireSignedChecksum: true,
    })
    const parsed = parseDeleteObjectsXml(decodeControlXml(body))
    const deleted = await objects.deleteObjects(bucket.id, parsed.keys)
    return xmlResponse(deleteObjectsXml(parsed.quiet ? [] : deleted))
  }
  if (c.req.method !== 'GET') {
    throw errors.methodNotAllowed()
  }
  assertOnlyOperationQuery(query, [
    'list-type',
    'prefix',
    'delimiter',
    'max-keys',
    'start-after',
    'continuation-token',
    'encoding-type',
    'fetch-owner',
    'location',
    'uploads',
  ])
  const locationRequested = hasQuery(query, 'location')
  const uploadsRequested = hasQuery(query, 'uploads')
  if (locationRequested && uploadsRequested) {
    throw errors.invalidRequest(
      'Only one bucket subresource operation may be requested at a time.',
    )
  }
  if (locationRequested) {
    return xmlResponse(bucketLocationXml(bucket.region))
  }
  if (uploadsRequested) {
    throw errors.notImplemented('Listing multipart uploads is not implemented.')
  }
  const listType = queryValue(query, 'list-type')
  if (listType !== '2') {
    throw errors.notImplemented('Only ListObjectsV2 (list-type=2) is implemented.')
  }

  const maxKeys = parseBoundedInteger(queryValue(query, 'max-keys'), 1000, 0, 1000, 'max-keys')
  const encodingTypeValue = queryValue(query, 'encoding-type')
  if (encodingTypeValue !== undefined && encodingTypeValue !== 'url') {
    throw errors.invalidArgument('encoding-type must be url when supplied.')
  }
  const listing = await listObjects(catalog, config.s3.secretKey, {
    bucketId: bucket.id,
    bucket: bucket.name,
    ownerId: bucket.ownerId,
    prefix: queryValue(query, 'prefix') ?? '',
    delimiter: queryValue(query, 'delimiter') ?? null,
    maxKeys,
    fetchOwner: (queryValue(query, 'fetch-owner') ?? '').toLowerCase() === 'true',
    encodingType: encodingTypeValue === 'url' ? 'url' : null,
    startAfter: queryValue(query, 'start-after') ?? null,
    continuationToken: queryValue(query, 'continuation-token') ?? null,
  })
  return xmlResponse(listObjectsV2Xml(listing))
}

async function handleObjectRequest(
  c: Context<AppEnv>,
  query: Array<[string, string]>,
  bucketName: string,
  key: string,
  dependencies: S3AppDependencies,
): Promise<Response> {
  const { catalog, config, objects } = dependencies
  const auth = c.get('auth')
  const uploadId = queryValue(query, 'uploadId')
  const hasUploads = hasQuery(query, 'uploads')
  // Only writes that start a new object may create a missing bucket. Reads,
  // deletes, and existence checks must report NoSuchBucket, otherwise clients
  // probing random bucket names leave empty buckets behind.
  const bucket = await requireOwnedBucket(
    catalog,
    bucketName,
    auth.ownerId,
    config.s3.region,
    (c.req.method === 'PUT' && uploadId === undefined) ||
      (c.req.method === 'POST' && hasUploads),
  )
  const partNumber = queryValue(query, 'partNumber')

  const allowedQueryByMethod: Record<string, string[]> = {
    POST: ['uploads', 'uploadId'],
    PUT: ['uploadId', 'partNumber'],
    GET: [
      'uploadId',
      'max-parts',
      'part-number-marker',
      'response-cache-control',
      'response-content-disposition',
      'response-content-encoding',
      'response-content-language',
      'response-content-type',
      'response-expires',
    ],
    HEAD: [
      'response-cache-control',
      'response-content-disposition',
      'response-content-encoding',
      'response-content-language',
      'response-content-type',
      'response-expires',
    ],
    DELETE: ['uploadId'],
  }
  assertOnlyOperationQuery(query, allowedQueryByMethod[c.req.method] ?? [])
  if (hasUploads && uploadId !== undefined) {
    throw errors.invalidRequest('uploads and uploadId cannot be used together.')
  }
  if (partNumber !== undefined && uploadId === undefined) {
    throw errors.invalidRequest('partNumber requires uploadId.')
  }

  if (c.req.method === 'POST' && hasUploads) {
    rejectMultipartChecksumFeatures(c.req.raw, query)
    const headers = objectHeadersFromRequest(c.req.raw.headers, undefined, query)
    const upload = await objects.initiateMultipart({
      bucketId: bucket.id,
      key,
      ownerId: auth.ownerId,
      ...headers,
    })
    return xmlResponse(initiateMultipartXml(bucket.name, key, upload.uploadId))
  }

  if (uploadId !== undefined) {
    const upload = await objects.getMultipart(uploadId)
    if (
      upload === null ||
      upload.bucket.id !== bucket.id ||
      upload.upload.key !== key ||
      upload.upload.ownerId !== auth.ownerId
    ) {
      throw errors.noSuchUpload(uploadId)
    }

    if (c.req.method === 'PUT') {
      const parsedPartNumber = parseBoundedInteger(
        partNumber,
        Number.NaN,
        1,
        10_000,
        'partNumber',
      )
      const decoded = decodeAwsChunkedBody(c.req.raw, auth)
      const checks = uploadChecksFromRequest(
        c.req.raw,
        auth,
        query,
        decoded.decodedLength,
      )
      const result = await objects.uploadPart(uploadId, parsedPartNumber, decoded.body, {
        ...checks,
      })
      const responseHeaders = uploadChecksumResponseHeaders(checks)
      responseHeaders.set('etag', quoteEtag(result.etag))
      return new Response(null, {
        status: 200,
        headers: responseHeaders,
      })
    }
    if (c.req.method === 'POST') {
      rejectMultipartChecksumFeatures(c.req.raw, query)
      const body = await readControlBody(c.req.raw, auth, query)
      const requestedParts = parseCompleteMultipartXml(decodeControlXml(body))
      const completed = await objects.completeMultipart(
        uploadId,
        requestedParts,
        {
          ...(c.req.header('if-match') === undefined
            ? {}
            : { ifMatch: c.req.header('if-match')! }),
          ...(c.req.header('if-none-match') === undefined
            ? {}
            : { ifNoneMatch: c.req.header('if-none-match')! }),
        },
      )
      const requestUrl = new URL(c.req.url)
      const location = `${requestUrl.origin}${requestUrl.pathname}`
      return xmlResponse(completeMultipartXml(location, bucket.name, key, completed))
    }
    if (c.req.method === 'GET') {
      const parts = await objects.listMultipartParts(uploadId)
      const marker = parseBoundedInteger(
        queryValue(query, 'part-number-marker'),
        0,
        0,
        10_000,
        'part-number-marker',
      )
      const maxParts = parseBoundedInteger(
        queryValue(query, 'max-parts'),
        1000,
        0,
        1000,
        'max-parts',
      )
      const candidates = parts.filter((part) => part.part.partNumber > marker)
      const selected = candidates.slice(0, maxParts)
      const isTruncated =
        maxParts > 0 && candidates.length > selected.length
      return xmlResponse(
        listPartsXml(bucket.name, key, uploadId, selected, {
          partNumberMarker: marker,
          maxParts,
          isTruncated,
          nextPartNumberMarker:
            isTruncated && selected.length > 0
              ? selected.at(-1)!.part.partNumber
              : marker,
        }),
      )
    }
    if (c.req.method === 'DELETE') {
      await objects.abortMultipart(uploadId)
      return new Response(null, { status: 204 })
    }
    throw errors.methodNotAllowed()
  }

  if (c.req.header('x-amz-copy-source') !== undefined) {
    if (c.req.method !== 'PUT') {
      throw errors.invalidRequest('x-amz-copy-source is only valid on PUT requests.')
    }
    return copyObject(c, query, bucket, key, dependencies)
  }
  if (c.req.header('x-amz-metadata-directive') !== undefined) {
    throw errors.invalidArgument('x-amz-metadata-directive requires x-amz-copy-source.')
  }

  switch (c.req.method) {
    case 'PUT':
      return putObject(c, query, bucket, key, dependencies)
    case 'GET':
      return getOrHeadObject(c, query, bucket, key, objects, false)
    case 'HEAD':
      return getOrHeadObject(c, query, bucket, key, objects, true)
    case 'DELETE': {
      await checkDeletePrecondition(catalog, bucket.id, key, c.req.header('if-match'))
      await objects.deleteObject(bucket.id, key, c.req.header('if-match'))
      return new Response(null, { status: 204 })
    }
    default:
      throw errors.methodNotAllowed()
  }
}

async function putObject(
  c: Context<AppEnv>,
  query: Array<[string, string]>,
  bucket: BucketRow,
  key: string,
  dependencies: S3AppDependencies,
): Promise<Response> {
  const { catalog, objects } = dependencies
  const auth = c.get('auth')
  await checkWritePreconditions(
    catalog,
    bucket.id,
    key,
    c.req.header('if-match'),
    c.req.header('if-none-match'),
  )

  const decoded = decodeAwsChunkedBody(c.req.raw, auth)
  const headers = objectHeadersFromRequest(
    c.req.raw.headers,
    decoded.storedContentEncoding,
    query,
  )
  const checks = uploadChecksFromRequest(
    c.req.raw,
    auth,
    query,
    decoded.decodedLength,
  )
  const result = await objects.putObject(
    {
      bucketId: bucket.id,
      key,
      ...headers,
    },
    decoded.body,
    checks,
    {
      ...(c.req.header('if-match') === undefined
        ? {}
        : { ifMatch: c.req.header('if-match')! }),
      ...(c.req.header('if-none-match') === undefined
        ? {}
        : { ifNoneMatch: c.req.header('if-none-match')! }),
    },
  )

  const responseHeaders = uploadChecksumResponseHeaders(checks)
  responseHeaders.set('etag', quoteEtag(result.etag))
  return new Response(null, {
    status: 200,
    headers: responseHeaders,
  })
}

/**
 * S3 POST Object: a browser uploads with a form the key's owner signed. The policy decides
 * the key, the type and the size; nothing in the request is trusted before it is checked.
 */
async function postObject(
  c: Context<AppEnv>,
  bucketName: string,
  dependencies: S3AppDependencies,
): Promise<Response> {
  const { catalog, config, objects } = dependencies
  const form = await readPostObjectForm(c.req.raw, config.s3.postObjectMaxBytes)
  const { ownerId, key } = await verifyPostPolicy(form, {
    bucket: bucketName,
    region: config.s3.region,
    getCredential: (accessKey) => catalog.getCredential(accessKey),
  })
  validateObjectKey(key)
  const bucket = await requireOwnedBucket(
    catalog,
    bucketName,
    ownerId,
    config.s3.region,
    true,
  )
  const headers = objectHeadersFromRequest(headersFromForm(form.fields))
  const result = await objects.putObject(
    { bucketId: bucket.id, key, ...headers },
    form.file.stream(),
    { contentLength: form.file.size },
  )

  const requestUrl = new URL(c.req.url)
  const location = `${requestUrl.origin}/${encodeURIComponent(bucket.name)}/${key
    .split('/')
    .map(encodeURIComponent)
    .join('/')}`
  const etag = quoteEtag(result.etag)
  const responseHeaders = new Headers({ etag, location })
  const status = form.fields.get('success_action_status')
  if (status === '201') {
    return xmlResponse(postResponseXml(location, bucket.name, key, etag), 201, responseHeaders)
  }
  return new Response(null, {
    status: status === '200' ? 200 : 204,
    headers: responseHeaders,
  })
}

async function copyObject(
  c: Context<AppEnv>,
  query: Array<[string, string]>,
  bucket: BucketRow,
  key: string,
  dependencies: S3AppDependencies,
): Promise<Response> {
  const { catalog, config, objects } = dependencies
  const auth = c.get('auth')
  const source = parseCopySource(c.req.header('x-amz-copy-source')!)
  const directive = (c.req.header('x-amz-metadata-directive') ?? 'COPY').toUpperCase()
  if (directive !== 'COPY' && directive !== 'REPLACE') {
    throw errors.invalidArgument('x-amz-metadata-directive must be COPY or REPLACE.')
  }

  validateBucketName(source.bucket)
  validateObjectKey(source.key)
  const sourceBucket =
    source.bucket === bucket.name
      ? bucket
      : await requireOwnedBucket(catalog, source.bucket, auth.ownerId, config.s3.region, false)
  if (sourceBucket.id === bucket.id && source.key === key && directive === 'COPY') {
    throw errors.invalidRequest(
      'This copy request is illegal because it is trying to copy an object to itself without changing the object\'s metadata.',
    )
  }

  await checkWritePreconditions(
    catalog,
    bucket.id,
    key,
    c.req.header('if-match'),
    c.req.header('if-none-match'),
  )

  // Telegram chunks are not reference-counted (deleting an object queues its
  // chunks for garbage collection), so the copy gets its own chunks instead of
  // sharing the source's.
  const stored = await objects.loadObject(sourceBucket.id, sourceBucket.name, source.key)
  const headers =
    directive === 'COPY'
      ? headersFromObject(stored.object)
      : objectHeadersFromRequest(c.req.raw.headers, undefined, query)
  const read = objects.openStoredObject(stored)
  const result = await objects.putObject(
    { bucketId: bucket.id, key, ...headers },
    read.body,
    { contentLength: stored.object.size },
    {
      ...(c.req.header('if-match') === undefined
        ? {}
        : { ifMatch: c.req.header('if-match')! }),
      ...(c.req.header('if-none-match') === undefined
        ? {}
        : { ifNoneMatch: c.req.header('if-none-match')! }),
    },
  )

  const copied = await objects.headObject(bucket.id, bucket.name, key)
  return xmlResponse(copyObjectXml(result.etag, copied.updatedAt))
}

function parseCopySource(value: string): { bucket: string; key: string } {
  const queryIndex = value.indexOf('?')
  if (queryIndex !== -1) {
    throw errors.notImplemented('Copying a specific object version is not supported.')
  }
  let decoded: string
  try {
    decoded = decodeURIComponent(value)
  } catch {
    throw errors.invalidArgument('x-amz-copy-source contains an invalid percent escape.')
  }
  const path = decoded.startsWith('/') ? decoded.slice(1) : decoded
  const separator = path.indexOf('/')
  if (separator <= 0 || separator === path.length - 1) {
    throw errors.invalidArgument('x-amz-copy-source must be in the form bucket/key.')
  }
  return { bucket: path.slice(0, separator), key: path.slice(separator + 1) }
}

async function getOrHeadObject(
  c: Context<AppEnv>,
  query: Array<[string, string]>,
  bucket: BucketRow,
  key: string,
  objects: ObjectService,
  head: boolean,
): Promise<Response> {
  const stored = head
    ? null
    : await objects.loadObject(bucket.id, bucket.name, key)
  const object =
    stored === null
      ? await objects.headObject(bucket.id, bucket.name, key)
      : stored.object
  const notModified = evaluateReadPreconditions(object, c.req.raw.headers)
  const baseHeaders = objectResponseHeaders(object, query)

  if (notModified) {
    return new Response(null, { status: 304, headers: baseHeaders })
  }

  const rangeHeader = shouldApplyRange(object, c.req.raw.headers)
    ? c.req.header('range')
    : undefined
  const range = rangeHeader === undefined ? null : parseRange(rangeHeader, object.size)
  const status = range === null ? 200 : 206
  const contentLength = range === null ? object.size : range.end - range.start + 1
  baseHeaders.set('content-length', String(contentLength))
  if (range !== null) {
    baseHeaders.set('content-range', `bytes ${range.start}-${range.end}/${object.size}`)
  }

  if (head) {
    return new Response(null, { status, headers: baseHeaders })
  }
  const read = objects.openStoredObject(stored!, range ?? undefined)
  return new Response(read.body, {
    status,
    headers: baseHeaders,
  })
}

function objectResponseHeaders(
  object: ObjectRow,
  query: Array<[string, string]>,
): Headers {
  const headers = new Headers({
    'accept-ranges': 'bytes',
    etag: quoteEtag(object.etag),
    'last-modified': object.updatedAt.toUTCString(),
    'content-type':
      queryValue(query, 'response-content-type') ?? object.contentType,
  })
  setOptionalHeader(
    headers,
    'content-disposition',
    queryValue(query, 'response-content-disposition') ?? object.contentDisposition,
  )
  setOptionalHeader(
    headers,
    'content-encoding',
    queryValue(query, 'response-content-encoding') ?? object.contentEncoding,
  )
  setOptionalHeader(
    headers,
    'content-language',
    queryValue(query, 'response-content-language') ?? object.contentLanguage,
  )
  // Objects are private and reached through signed URLs: unless the object
  // says otherwise, keep shared caches (e.g. Cloudflare) from serving them
  // past the URL's expiry or after the object is replaced or deleted.
  headers.set(
    'cache-control',
    queryValue(query, 'response-cache-control') ??
      object.cacheControl ??
      'private',
  )
  const expiresOverride = queryValue(query, 'response-expires')
  setOptionalHeader(
    headers,
    'expires',
    expiresOverride ??
      (object.expiresAt === null ? null : object.expiresAt.toUTCString()),
  )
  for (const [name, value] of Object.entries(object.metadata)) {
    headers.set(`x-amz-meta-${name}`, value)
  }
  return headers
}

function objectHeadersFromRequest(
  headers: Headers,
  contentEncodingOverride?: string | null,
  query: Array<[string, string]> = [],
): ObjectHeaders {
  const expiresHeader = headers.get('expires')
  let expiresAt: Date | null = null
  if (expiresHeader !== null) {
    const parsed = new Date(expiresHeader)
    if (Number.isNaN(parsed.getTime())) {
      throw errors.invalidArgument('Expires must be a valid HTTP date.')
    }
    expiresAt = parsed
  }

  const metadata: Record<string, string> = {}
  for (const [name, value] of headers) {
    if (name.startsWith('x-amz-meta-')) {
      const metadataName = name.slice('x-amz-meta-'.length)
      if (metadataName.length > 0) {
        metadata[metadataName] = value
      }
    }
  }
  for (const [name, value] of query) {
    const normalized = name.toLowerCase()
    if (!normalized.startsWith('x-amz-meta-')) {
      continue
    }
    const metadataName = normalized.slice('x-amz-meta-'.length)
    if (metadataName.length === 0) {
      throw errors.invalidRequest('User metadata names must not be empty.')
    }
    if (
      metadata[metadataName] !== undefined &&
      metadata[metadataName] !== value
    ) {
      throw errors.invalidRequest(
        `Conflicting user metadata values were supplied for ${metadataName}.`,
      )
    }
    metadata[metadataName] = value
  }

  return {
    contentType: headers.get('content-type') ?? 'application/octet-stream',
    contentDisposition: headers.get('content-disposition'),
    contentEncoding:
      contentEncodingOverride === undefined
        ? headers.get('content-encoding')
        : contentEncodingOverride,
    contentLanguage: headers.get('content-language'),
    cacheControl: headers.get('cache-control'),
    expiresAt,
    metadata,
  }
}

function uploadChecksFromRequest(
  request: Request,
  auth: AuthContext,
  query: Array<[string, string]>,
  contentLength?: number,
): UploadChecks {
  const checksums = requestChecksumValues(request, auth, query)
  const byName = new Map<SupportedChecksumName, string>()
  for (const checksum of checksums) {
    const existing = byName.get(checksum.name)
    if (existing !== undefined && existing !== checksum.expected) {
      throw errors.invalidRequest(
        `Conflicting ${checksum.name} checksum values were supplied.`,
      )
    }
    byName.set(checksum.name, checksum.expected)
  }

  const algorithm = requestChecksumAlgorithm(request, query)
  if (algorithm !== null) {
    const algorithmHeader = checksumHeaderForAlgorithm(algorithm)
    const declaredTrailers = (request.headers.get('x-amz-trailer') ?? '')
      .split(',')
      .map((value) => value.trim().toLowerCase())
      .filter(Boolean)
    if (
      !byName.has(algorithmHeader) &&
      !declaredTrailers.includes(algorithmHeader)
    ) {
      throw errors.invalidRequest(
        `${algorithm} was requested without its matching checksum value or trailer.`,
      )
    }
  }

  return {
    ...(contentLength === undefined ? {} : { contentLength }),
    ...(request.headers.get('content-md5') === null
      ? {}
      : { contentMd5: request.headers.get('content-md5')! }),
    sha256: auth.payloadHash,
    ...(byName.get('x-amz-checksum-crc32') === undefined
      ? {}
      : { crc32: byName.get('x-amz-checksum-crc32')! }),
    ...(byName.get('x-amz-checksum-crc64nvme') === undefined
      ? {}
      : { crc64Nvme: byName.get('x-amz-checksum-crc64nvme')! }),
    ...(byName.get('x-amz-checksum-sha256') === undefined
      ? {}
      : { checksumSha256: byName.get('x-amz-checksum-sha256')! }),
  }
}

function requestChecksumValues(
  request: Request,
  auth: AuthContext,
  query: Array<[string, string]>,
): RequestChecksum[] {
  const supported = new Set<string>(SUPPORTED_CHECKSUM_NAMES)
  for (const [name] of request.headers) {
    if (name.startsWith('x-amz-checksum-') && !supported.has(name)) {
      throw errors.notImplemented(`Checksum header ${name} is not supported.`)
    }
  }
  for (const [name] of query) {
    const normalized = name.toLowerCase()
    if (
      normalized.startsWith('x-amz-checksum-') &&
      !supported.has(normalized)
    ) {
      throw errors.notImplemented(`Checksum query ${name} is not supported.`)
    }
  }

  const checksums: RequestChecksum[] = []
  for (const name of SUPPORTED_CHECKSUM_NAMES) {
    const headerValue = request.headers.get(name)
    if (headerValue !== null) {
      checksums.push({
        name,
        expected: headerValue,
        signed: auth.signedHeaders.includes(name),
      })
    }
    const queryValues = query
      .filter(([queryName]) => queryName.toLowerCase() === name)
      .map(([, value]) => value)
    if (queryValues.length > 1) {
      throw errors.invalidRequest(`Checksum query ${name} must not be repeated.`)
    }
    if (queryValues[0] !== undefined) {
      checksums.push({
        name,
        expected: queryValues[0],
        signed: true,
      })
    }
  }
  return checksums
}

function checksumHeaderForAlgorithm(algorithm: string): SupportedChecksumName {
  switch (algorithm.toUpperCase()) {
    case 'CRC32':
      return 'x-amz-checksum-crc32'
    case 'CRC64NVME':
      return 'x-amz-checksum-crc64nvme'
    case 'SHA256':
      return 'x-amz-checksum-sha256'
    default:
      throw errors.notImplemented(`Checksum algorithm ${algorithm} is not supported.`)
  }
}

function requestChecksumAlgorithm(
  request: Request,
  query: Array<[string, string]>,
): string | null {
  const header = request.headers.get('x-amz-sdk-checksum-algorithm')
  const queryValueForAlgorithm = queryValue(
    query,
    'x-amz-sdk-checksum-algorithm',
  )
  if (
    header !== null &&
    queryValueForAlgorithm !== undefined &&
    header.toUpperCase() !== queryValueForAlgorithm.toUpperCase()
  ) {
    throw errors.invalidRequest('Conflicting checksum algorithms were supplied.')
  }
  return header ?? queryValueForAlgorithm ?? null
}

function uploadChecksumResponseHeaders(checks: UploadChecks): Headers {
  const headers = new Headers()
  if (checks.crc32 !== undefined) {
    headers.set('x-amz-checksum-crc32', checks.crc32)
  }
  if (checks.crc64Nvme !== undefined) {
    headers.set('x-amz-checksum-crc64nvme', checks.crc64Nvme)
  }
  if (checks.checksumSha256 !== undefined) {
    headers.set('x-amz-checksum-sha256', checks.checksumSha256)
  }
  return headers
}

function rejectMultipartChecksumFeatures(
  request: Request,
  query: Array<[string, string]>,
): void {
  if (
    request.headers.has('x-amz-sdk-checksum-algorithm') ||
    SUPPORTED_CHECKSUM_NAMES.some((name) => request.headers.has(name)) ||
    queryValue(query, 'x-amz-sdk-checksum-algorithm') !== undefined ||
    SUPPORTED_CHECKSUM_NAMES.some((name) => queryValue(query, name) !== undefined)
  ) {
    throw errors.notImplemented(
      'Multipart-level composite checksums are not implemented.',
    )
  }
}

async function readControlBody(
  request: Request,
  auth: AuthContext,
  query: Array<[string, string]> = [],
  options: { requireSignedChecksum?: boolean } = {},
): Promise<Uint8Array> {
  const contentLength = request.headers.get('content-length')
  if (contentLength !== null && !/^\d+$/.test(contentLength)) {
    throw errors.invalidRequest('Content-Length must be a non-negative integer.')
  }
  if (contentLength !== null && Number(contentLength) > MAX_CONTROL_BODY_BYTES) {
    throw errors.invalidRequest('The control request body is too large.')
  }

  const parts: Uint8Array[] = []
  let total = 0
  if (request.body !== null) {
    const reader = request.body.getReader()
    try {
      while (true) {
        const result = await reader.read()
        if (result.done) {
          break
        }
        total += result.value.byteLength
        if (total > MAX_CONTROL_BODY_BYTES) {
          await reader.cancel()
          throw errors.invalidRequest('The control request body is too large.')
        }
        parts.push(result.value)
      }
    } finally {
      reader.releaseLock()
    }
  }

  if (contentLength !== null && Number(contentLength) !== total) {
    throw errors.invalidRequest('Content-Length did not match the request body.')
  }
  const bytes = concatBodyParts(parts, total)
  if (
    /^[a-fA-F0-9]{64}$/.test(auth.payloadHash) &&
    createHash('sha256').update(bytes).digest('hex') !== auth.payloadHash.toLowerCase()
  ) {
    throw errors.sha256Mismatch()
  }
  let hasSignedChecksum = /^[a-fA-F0-9]{64}$/.test(auth.payloadHash)
  const md5 = request.headers.get('content-md5')
  if (md5 !== null) {
    if (!/^[A-Za-z0-9+/]{22}==$/.test(md5)) {
      throw errors.invalidDigest()
    }
    if (createHash('md5').update(bytes).digest('base64') !== md5) {
      throw errors.badDigest()
    }
    hasSignedChecksum ||= auth.signedHeaders.includes('content-md5')
  }

  const checksums = requestChecksumValues(request, auth, query)
  const requestedAlgorithm = requestChecksumAlgorithm(request, query)
  if (requestedAlgorithm !== null) {
    const expectedHeader = checksumHeaderForAlgorithm(requestedAlgorithm)
    if (!checksums.some((checksum) => checksum.name === expectedHeader)) {
      throw errors.invalidRequest(
        `${requestedAlgorithm} was requested without its matching checksum value.`,
      )
    }
  }
  for (const checksum of checksums) {
    let actual: string
    switch (checksum.name) {
      case 'x-amz-checksum-crc32':
        actual = crc32Base64(bytes)
        break
      case 'x-amz-checksum-crc64nvme':
        actual = await crc64NvmeBase64(bytes)
        break
      case 'x-amz-checksum-sha256':
        actual = createHash('sha256').update(bytes).digest('base64')
        break
    }
    if (actual !== checksum.expected) {
      throw errors.badDigest()
    }
    hasSignedChecksum ||= checksum.signed
  }
  if (options.requireSignedChecksum && !hasSignedChecksum) {
    throw errors.invalidRequest(
      'This operation requires a signed Content-MD5, CRC32, CRC64NVME, SHA-256, or payload digest.',
    )
  }
  return bytes
}

function concatBodyParts(parts: Uint8Array[], total: number): Uint8Array {
  const output = new Uint8Array(total)
  let offset = 0
  for (const part of parts) {
    output.set(part, offset)
    offset += part.byteLength
  }
  return output
}

function decodeControlXml(bytes: Uint8Array): string {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    throw errors.malformedXml()
  }
}

function rejectUnsupportedS3Headers(headers: Headers): void {
  const allowed = new Set([
    'x-amz-checksum-crc32',
    'x-amz-checksum-crc64nvme',
    'x-amz-checksum-mode',
    'x-amz-checksum-sha256',
    'x-amz-content-sha256',
    'x-amz-copy-source',
    'x-amz-date',
    'x-amz-metadata-directive',
    'x-amz-decoded-content-length',
    'x-amz-sdk-checksum-algorithm',
    'x-amz-trailer',
    'x-amz-user-agent',
  ])
  for (const [name] of headers) {
    if (
      name.startsWith('x-amz-') &&
      !name.startsWith('x-amz-meta-') &&
      !allowed.has(name)
    ) {
      throw errors.notImplemented(`S3 request header ${name} is not supported.`)
    }
  }
}

function rejectMisplacedMetadata(
  headers: Headers,
  query: Array<[string, string]>,
  allowed: boolean,
): void {
  if (allowed) {
    return
  }
  for (const [name] of headers) {
    if (name.startsWith('x-amz-meta-')) {
      throw errors.notImplemented(
        `User metadata is not supported for this S3 operation (${name}).`,
      )
    }
  }
  const queryMetadata = query.find(([name]) =>
    name.toLowerCase().startsWith('x-amz-meta-'),
  )
  if (queryMetadata !== undefined) {
    throw errors.notImplemented(
      `User metadata is not supported for this S3 operation (${queryMetadata[0]}).`,
    )
  }
}

async function requireOwnedBucket(
  catalog: Catalog,
  bucketName: string,
  ownerId: string,
  region: string,
  createIfMissing: boolean,
): Promise<BucketRow> {
  let bucket = await catalog.getBucket(bucketName)
  if (bucket === null) {
    if (!createIfMissing) {
      throw errors.noSuchBucket(bucketName)
    }
    bucket = await catalog.createBucket(bucketName, region, ownerId)
  } else if (bucket.ownerId !== ownerId) {
    throw errors.accessDenied()
  }
  return bucket
}

async function checkWritePreconditions(
  catalog: Catalog,
  bucketId: string,
  key: string,
  ifMatch?: string,
  ifNoneMatch?: string,
): Promise<void> {
  if (ifMatch === undefined && ifNoneMatch === undefined) {
    return
  }
  const stored = await catalog.getObject(bucketId, key)
  if (
    ifMatch !== undefined &&
    (stored === null || !etagListMatches(ifMatch, stored.object.etag, true))
  ) {
    throw errors.preconditionFailed()
  }
  if (
    ifNoneMatch !== undefined &&
    stored !== null &&
    etagListMatches(ifNoneMatch, stored.object.etag, false)
  ) {
    throw errors.preconditionFailed()
  }
}

async function checkDeletePrecondition(
  catalog: Catalog,
  bucketId: string,
  key: string,
  ifMatch?: string,
): Promise<void> {
  if (ifMatch === undefined) {
    return
  }
  const stored = await catalog.getObject(bucketId, key)
  if (stored === null || !etagListMatches(ifMatch, stored.object.etag, true)) {
    throw errors.preconditionFailed()
  }
}

function evaluateReadPreconditions(object: ObjectRow, headers: Headers): boolean {
  const ifMatch = headers.get('if-match')
  if (ifMatch !== null) {
    if (!etagListMatches(ifMatch, object.etag, true)) {
      throw errors.preconditionFailed()
    }
  } else {
    const ifUnmodifiedSince = parseHttpDate(headers.get('if-unmodified-since'))
    if (
      ifUnmodifiedSince !== null &&
      toHttpSecond(object.updatedAt) > toHttpSecond(ifUnmodifiedSince)
    ) {
      throw errors.preconditionFailed()
    }
  }

  const ifNoneMatch = headers.get('if-none-match')
  if (ifNoneMatch !== null) {
    return etagListMatches(ifNoneMatch, object.etag, false)
  }
  const ifModifiedSince = parseHttpDate(headers.get('if-modified-since'))
  return (
    ifModifiedSince !== null &&
    toHttpSecond(object.updatedAt) <= toHttpSecond(ifModifiedSince)
  )
}

function shouldApplyRange(object: ObjectRow, headers: Headers): boolean {
  if (headers.get('range') === null) {
    return false
  }
  const ifRange = headers.get('if-range')
  if (ifRange === null) {
    return true
  }
  if (ifRange.startsWith('"') || ifRange.startsWith('W/')) {
    return !ifRange.startsWith('W/') && normalizeEtag(ifRange) === object.etag
  }
  const date = parseHttpDate(ifRange)
  return date !== null && toHttpSecond(object.updatedAt) <= toHttpSecond(date)
}

export function parseRange(
  value: string,
  objectSize: number,
): { start: number; end: number } | null {
  const match = /^bytes=(\d*)-(\d*)$/.exec(value.trim())
  if (match === null || (match[1] === '' && match[2] === '')) {
    throw errors.invalidRange(objectSize)
  }
  if (objectSize === 0) {
    throw errors.invalidRange(objectSize)
  }

  if (match[1] === '') {
    const suffix = Number(match[2])
    if (!Number.isSafeInteger(suffix) || suffix <= 0) {
      throw errors.invalidRange(objectSize)
    }
    return {
      start: Math.max(0, objectSize - suffix),
      end: objectSize - 1,
    }
  }

  const start = Number(match[1])
  const requestedEnd = match[2] === '' ? objectSize - 1 : Number(match[2])
  if (
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(requestedEnd) ||
    start < 0 ||
    requestedEnd < start
  ) {
    throw errors.invalidRange(objectSize)
  }
  if (start >= objectSize) {
    throw errors.invalidRange(objectSize)
  }
  return {
    start,
    end: Math.min(requestedEnd, objectSize - 1),
  }
}

function parseAddress(rawPath: string, host: string, domain?: string): Address {
  const hostname = stripPort(host).toLowerCase()
  if (domain !== undefined) {
    const normalizedDomain = domain.toLowerCase()
    const suffix = `.${normalizedDomain}`
    if (hostname.endsWith(suffix)) {
      const bucket = hostname.slice(0, -suffix.length)
      const keyRaw = rawPath.startsWith('/') ? rawPath.slice(1) : rawPath
      return {
        bucket,
        key: keyRaw.length === 0 ? null : decodeKey(keyRaw),
      }
    }
  }

  const withoutLeadingSlash = rawPath.startsWith('/') ? rawPath.slice(1) : rawPath
  if (withoutLeadingSlash.length === 0) {
    return { bucket: null, key: null }
  }
  const separator = withoutLeadingSlash.indexOf('/')
  const rawBucket =
    separator === -1 ? withoutLeadingSlash : withoutLeadingSlash.slice(0, separator)
  const rawKey = separator === -1 ? '' : withoutLeadingSlash.slice(separator + 1)
  return {
    bucket: decodePathSegment(rawBucket),
    key: rawKey.length === 0 ? null : decodeKey(rawKey),
  }
}

function decodeKey(rawKey: string): string {
  return rawKey.split('/').map(decodePathSegment).join('/')
}

function decodePathSegment(value: string): string {
  try {
    return decodeURIComponent(value)
  } catch {
    throw errors.invalidRequest('The request URI contains an invalid percent escape.')
  }
}

function validateBucketName(bucket: string): void {
  const labels = bucket.split('.')
  if (
    bucket.length < 3 ||
    bucket.length > 63 ||
    !/^[a-z0-9][a-z0-9.-]*[a-z0-9]$/.test(bucket) ||
    bucket.includes('..') ||
    /^\d{1,3}(?:\.\d{1,3}){3}$/.test(bucket) ||
    labels.some(
      (label) =>
        !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(label),
    )
  ) {
    throw errors.invalidBucketName(bucket)
  }
}

function validateObjectKey(key: string): void {
  if (
    key.length === 0 ||
    Buffer.byteLength(key, 'utf8') > 1024 ||
    key.includes('\u0000')
  ) {
    throw errors.invalidArgument('The object key must contain between 1 and 1024 UTF-8 bytes.')
  }
}

function parseBoundedInteger(
  value: string | undefined,
  defaultValue: number,
  minimum: number,
  maximum: number,
  name: string,
): number {
  if (value === undefined) {
    if (Number.isNaN(defaultValue)) {
      throw errors.invalidArgument(`${name} is required.`)
    }
    return defaultValue
  }
  if (!/^\d+$/.test(value)) {
    throw errors.invalidArgument(`${name} must be an integer.`)
  }
  const parsed = Number(value)
  if (!Number.isSafeInteger(parsed) || parsed < minimum || parsed > maximum) {
    throw errors.invalidArgument(`${name} must be between ${minimum} and ${maximum}.`)
  }
  return parsed
}

function hasQuery(query: Array<[string, string]>, name: string): boolean {
  const lowercase = name.toLowerCase()
  return query.some(([key]) => key.toLowerCase() === lowercase)
}

function assertOnlyOperationQuery(
  query: Array<[string, string]>,
  allowed: string[],
): void {
  const allowedNames = new Set(allowed.map((name) => name.toLowerCase()))
  const unsupported = query.find(([name]) => {
    const normalized = name.toLowerCase()
    return (
      normalized !== 'x-id' &&
      !isSupportedAmzQuery(normalized) &&
      !allowedNames.has(normalized)
    )
  })
  if (unsupported !== undefined) {
    throw errors.notImplemented(
      `The ${unsupported[0]} query operation is not implemented.`,
    )
  }
}

function isSupportedAmzQuery(name: string): boolean {
  if (name.startsWith('x-amz-meta-')) {
    return true
  }
  return SUPPORTED_AMZ_QUERY_NAMES.has(name)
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
    return normalizeEtag(trimmed.replace(/^W\//, '')) === etag
  })
}

function normalizeEtag(value: string): string {
  return value.replace(/^"|"$/g, '')
}

function quoteEtag(value: string): string {
  return `"${value}"`
}

function parseHttpDate(value: string | null): Date | null {
  if (value === null) {
    return null
  }
  const parsed = new Date(value)
  return Number.isNaN(parsed.getTime()) ? null : parsed
}

function toHttpSecond(value: Date): number {
  return Math.floor(value.getTime() / 1000)
}

function setOptionalHeader(headers: Headers, name: string, value: string | null): void {
  if (value !== null) {
    headers.set(name, value)
  }
}

function encodeKey(key: string): string {
  return key
    .split('/')
    .map((segment) => encodeURIComponent(segment))
    .join('/')
}

function stripPort(host: string): string {
  if (host.startsWith('[')) {
    const end = host.indexOf(']')
    return end === -1 ? host : host.slice(1, end)
  }
  const colon = host.lastIndexOf(':')
  return colon === -1 ? host : host.slice(0, colon)
}

function firstForwardedValue(value: string | undefined): string | undefined {
  const first = value?.split(',', 1)[0]?.trim()
  return first === '' ? undefined : first
}

function getRawTarget(c: Context<AppEnv>): string {
  const incoming = (c.env as Partial<HttpBindings> | undefined)?.incoming
  if (incoming?.url !== undefined) {
    return incoming.url
  }
  const url = new URL(c.req.url)
  return `${url.pathname}${url.search}`
}

function redactTargetForLog(target: string): string {
  const queryIndex = target.indexOf('?')
  if (queryIndex === -1) {
    return target
  }
  const sensitive = new Set([
    'x-amz-credential',
    'x-amz-signature',
    'x-amz-security-token',
  ])
  const redactedQuery = target
    .slice(queryIndex + 1)
    .split('&')
    .map((entry) => {
      const separator = entry.indexOf('=')
      const rawName = separator === -1 ? entry : entry.slice(0, separator)
      let name = rawName
      try {
        name = decodeURIComponent(rawName)
      } catch {
        // Keep the raw name; this path is only for safe diagnostic output.
      }
      return sensitive.has(name.toLowerCase()) ? `${rawName}=<redacted>` : entry
    })
    .join('&')
  return `${target.slice(0, queryIndex)}?${redactedQuery}`
}
