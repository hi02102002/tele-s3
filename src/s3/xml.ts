import { XMLParser, XMLValidator } from 'fast-xml-parser'

import type { BucketRow, ObjectRow } from '../db/schema.js'
import type { StoredMultipartPart } from '../storage/types.js'
import { errors, type S3Error } from './errors.js'
import type { ObjectListing } from './listing.js'

const parser = new XMLParser({
  ignoreAttributes: true,
  ignoreDeclaration: true,
  parseTagValue: false,
  trimValues: false,
})

export function xmlResponse(
  document: string,
  status = 200,
  headers: HeadersInit = {},
): Response {
  const responseHeaders = new Headers(headers)
  responseHeaders.set('content-type', 'application/xml')
  return new Response(`<?xml version="1.0" encoding="UTF-8"?>\n${document}`, {
    status,
    headers: responseHeaders,
  })
}

export function s3ErrorResponse(
  error: S3Error,
  requestId: string,
  headRequest: boolean,
): Response {
  const headers = new Headers(error.extraHeaders)
  headers.set('x-amz-request-id', requestId)
  if (headRequest) {
    return new Response(null, { status: error.status, headers })
  }

  return xmlResponse(
    [
      '<Error>',
      `<Code>${escapeXml(error.code)}</Code>`,
      `<Message>${escapeXml(error.message)}</Message>`,
      ...(error.resource === undefined
        ? []
        : [`<Resource>${escapeXml(error.resource)}</Resource>`]),
      `<RequestId>${escapeXml(requestId)}</RequestId>`,
      '</Error>',
    ].join(''),
    error.status,
    headers,
  )
}

export function listBucketsXml(buckets: BucketRow[], ownerId: string): string {
  return [
    '<ListAllMyBucketsResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">',
    '<Owner>',
    `<ID>${escapeXml(ownerId)}</ID>`,
    `<DisplayName>${escapeXml(ownerId)}</DisplayName>`,
    '</Owner>',
    '<Buckets>',
    ...buckets.map(
      (bucket) =>
        `<Bucket><Name>${escapeXml(bucket.name)}</Name><CreationDate>${bucket.createdAt.toISOString()}</CreationDate></Bucket>`,
    ),
    '</Buckets>',
    '</ListAllMyBucketsResult>',
  ].join('')
}

export function bucketLocationXml(region: string): string {
  const value = region === 'us-east-1' ? '' : escapeXml(region)
  return `<LocationConstraint xmlns="http://s3.amazonaws.com/doc/2006-03-01/">${value}</LocationConstraint>`
}

export function listObjectsV2Xml(listing: ObjectListing): string {
  const encode = listing.encodingType === 'url' ? encodeS3Value : (value: string) => value
  return [
    '<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">',
    `<Name>${escapeXml(listing.bucket)}</Name>`,
    `<Prefix>${escapeXml(encode(listing.prefix))}</Prefix>`,
    `<KeyCount>${listing.keyCount}</KeyCount>`,
    `<MaxKeys>${listing.maxKeys}</MaxKeys>`,
    ...(listing.delimiter === null
      ? []
      : [`<Delimiter>${escapeXml(encode(listing.delimiter))}</Delimiter>`]),
    ...(listing.encodingType === null
      ? []
      : [`<EncodingType>${listing.encodingType}</EncodingType>`]),
    ...(listing.continuationToken === null
      ? []
      : [
          `<ContinuationToken>${escapeXml(listing.continuationToken)}</ContinuationToken>`,
        ]),
    ...(listing.startAfter === null
      ? []
      : [`<StartAfter>${escapeXml(encode(listing.startAfter))}</StartAfter>`]),
    `<IsTruncated>${listing.isTruncated ? 'true' : 'false'}</IsTruncated>`,
    ...(listing.nextContinuationToken === null
      ? []
      : [
          `<NextContinuationToken>${escapeXml(listing.nextContinuationToken)}</NextContinuationToken>`,
        ]),
    ...listing.contents.map((object) => [
      '<Contents>',
      `<Key>${escapeXml(encode(object.key))}</Key>`,
      `<LastModified>${object.updatedAt.toISOString()}</LastModified>`,
      `<ETag>&quot;${escapeXml(object.etag)}&quot;</ETag>`,
      `<Size>${object.size}</Size>`,
      '<StorageClass>STANDARD</StorageClass>',
      ...(listing.fetchOwner
        ? [
            '<Owner>',
            `<ID>${escapeXml(listing.ownerId)}</ID>`,
            `<DisplayName>${escapeXml(listing.ownerId)}</DisplayName>`,
            '</Owner>',
          ]
        : []),
      '</Contents>',
    ].join('')),
    ...listing.commonPrefixes.map(
      (prefix) =>
        `<CommonPrefixes><Prefix>${escapeXml(encode(prefix))}</Prefix></CommonPrefixes>`,
    ),
    '</ListBucketResult>',
  ].join('')
}

export function initiateMultipartXml(bucket: string, key: string, uploadId: string): string {
  return [
    '<InitiateMultipartUploadResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">',
    `<Bucket>${escapeXml(bucket)}</Bucket>`,
    `<Key>${escapeXml(key)}</Key>`,
    `<UploadId>${escapeXml(uploadId)}</UploadId>`,
    '</InitiateMultipartUploadResult>',
  ].join('')
}

export function copyObjectXml(etag: string, lastModified: Date): string {
  return [
    '<CopyObjectResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">',
    `<LastModified>${lastModified.toISOString()}</LastModified>`,
    `<ETag>&quot;${escapeXml(etag)}&quot;</ETag>`,
    '</CopyObjectResult>',
  ].join('')
}

export function postResponseXml(
  location: string,
  bucket: string,
  key: string,
  quotedEtag: string,
): string {
  return [
    '<PostResponse>',
    `<Location>${escapeXml(location)}</Location>`,
    `<Bucket>${escapeXml(bucket)}</Bucket>`,
    `<Key>${escapeXml(key)}</Key>`,
    `<ETag>${escapeXml(quotedEtag)}</ETag>`,
    '</PostResponse>',
  ].join('')
}

export function completeMultipartXml(
  location: string,
  bucket: string,
  key: string,
  object: ObjectRow,
): string {
  return [
    '<CompleteMultipartUploadResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">',
    `<Location>${escapeXml(location)}</Location>`,
    `<Bucket>${escapeXml(bucket)}</Bucket>`,
    `<Key>${escapeXml(key)}</Key>`,
    `<ETag>&quot;${escapeXml(object.etag)}&quot;</ETag>`,
    '</CompleteMultipartUploadResult>',
  ].join('')
}

export function listPartsXml(
  bucket: string,
  key: string,
  uploadId: string,
  parts: StoredMultipartPart[],
  page: {
    partNumberMarker: number
    nextPartNumberMarker: number
    maxParts: number
    isTruncated: boolean
  },
): string {
  return [
    '<ListPartsResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">',
    `<Bucket>${escapeXml(bucket)}</Bucket>`,
    `<Key>${escapeXml(key)}</Key>`,
    `<UploadId>${escapeXml(uploadId)}</UploadId>`,
    `<PartNumberMarker>${page.partNumberMarker}</PartNumberMarker>`,
    `<NextPartNumberMarker>${page.nextPartNumberMarker}</NextPartNumberMarker>`,
    `<MaxParts>${page.maxParts}</MaxParts>`,
    `<IsTruncated>${page.isTruncated ? 'true' : 'false'}</IsTruncated>`,
    ...parts.map(({ part }) => [
      '<Part>',
      `<PartNumber>${part.partNumber}</PartNumber>`,
      `<LastModified>${part.createdAt.toISOString()}</LastModified>`,
      `<ETag>&quot;${escapeXml(part.etag)}&quot;</ETag>`,
      `<Size>${part.size}</Size>`,
      '</Part>',
    ].join('')),
    '</ListPartsResult>',
  ].join('')
}

export function deleteObjectsXml(deletedKeys: string[]): string {
  return [
    '<DeleteResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">',
    ...deletedKeys.map((key) => `<Deleted><Key>${escapeXml(key)}</Key></Deleted>`),
    '</DeleteResult>',
  ].join('')
}

export function parseCompleteMultipartXml(
  xml: string,
): Array<{ partNumber: number; etag: string }> {
  const root = parseRoot(xml, 'CompleteMultipartUpload')
  if (Object.keys(root).some((name) => name.startsWith('Checksum'))) {
    throw errors.notImplemented(
      'Multipart-level composite checksums are not implemented.',
    )
  }
  const parts = asArray(root.Part)
  if (parts.length === 0) {
    throw errors.malformedXml()
  }

  return parts.map((value) => {
    const part = asRecord(value)
    const partNumber = Number(
      typeof part.PartNumber === 'string' ? part.PartNumber.trim() : part.PartNumber,
    )
    const etag = part.ETag
    if (
      !Number.isInteger(partNumber) ||
      partNumber < 1 ||
      partNumber > 10_000 ||
      typeof etag !== 'string'
    ) {
      throw errors.malformedXml()
    }
    return { partNumber, etag: etag.trim() }
  })
}

export function parseDeleteObjectsXml(xml: string): { keys: string[]; quiet: boolean } {
  const root = parseRoot(xml, 'Delete')
  const objects = asArray(root.Object)
  if (objects.length === 0 || objects.length > 1000) {
    throw errors.malformedXml()
  }
  const keys = objects.map((value) => {
    const object = asRecord(value)
    if (object.VersionId !== undefined) {
      throw errors.notImplemented('Versioned DeleteObjects is not implemented.')
    }
    const key = object.Key
    if (typeof key !== 'string') {
      throw errors.malformedXml()
    }
    return key
  })
  const quietValue =
    root.Quiet === undefined ? 'false' : String(root.Quiet).trim().toLowerCase()
  if (quietValue !== 'true' && quietValue !== 'false') {
    throw errors.malformedXml()
  }
  return {
    keys,
    quiet: quietValue === 'true',
  }
}

export function parseCreateBucketRegion(xml: string): string | null {
  if (xml.trim().length === 0) {
    return null
  }
  const root = parseRoot(xml, 'CreateBucketConfiguration')
  if (typeof root.LocationConstraint !== 'string') {
    throw errors.malformedXml()
  }
  const region = root.LocationConstraint.trim()
  if (region.length === 0) {
    throw errors.malformedXml()
  }
  return region
}

export function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
}

function encodeS3Value(value: string): string {
  return encodeURIComponent(value).replace(/[!'()*]/g, (character) =>
    `%${character.charCodeAt(0).toString(16).toUpperCase()}`,
  )
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null
    ? (value as Record<string, unknown>)
    : {}
}

function asArray(value: unknown): unknown[] {
  if (value === undefined) {
    return []
  }
  return Array.isArray(value) ? value : [value]
}

function parseRoot(xml: string, expectedRoot: string): Record<string, unknown> {
  if (/<!DOCTYPE|<!ENTITY/i.test(xml) || XMLValidator.validate(xml) !== true) {
    throw errors.malformedXml()
  }

  let document: Record<string, unknown>
  try {
    document = asRecord(parser.parse(xml))
  } catch {
    throw errors.malformedXml()
  }
  const roots = Object.keys(document)
  if (
    roots.length !== 1 ||
    roots[0] !== expectedRoot ||
    typeof document[expectedRoot] !== 'object' ||
    document[expectedRoot] === null
  ) {
    throw errors.malformedXml()
  }
  return asRecord(document[expectedRoot])
}
