import { createHmac, timingSafeEqual } from 'node:crypto'

import type { Catalog } from '../storage/catalog.js'
import type { ObjectListRow } from '../storage/types.js'
import { errors } from './errors.js'

type TokenPayload = {
  v: 1
  b: string
  p: string
  d: string | null
  k: string
  s: string | null
}

export type ObjectListing = {
  bucket: string
  ownerId: string
  prefix: string
  delimiter: string | null
  maxKeys: number
  fetchOwner: boolean
  encodingType: 'url' | null
  startAfter: string | null
  continuationToken: string | null
  contents: ObjectListRow[]
  commonPrefixes: string[]
  keyCount: number
  isTruncated: boolean
  nextContinuationToken: string | null
}

type ListInput = {
  bucketId: string
  bucket: string
  ownerId: string
  prefix: string
  delimiter: string | null
  maxKeys: number
  fetchOwner: boolean
  encodingType: 'url' | null
  startAfter: string | null
  continuationToken: string | null
}

export async function listObjects(
  catalog: Catalog,
  tokenSecret: string,
  input: ListInput,
): Promise<ObjectListing> {
  let cursor = input.startAfter
  let skipPrefix: string | null = null
  if (input.continuationToken !== null) {
    const token = decodeToken(input.continuationToken, tokenSecret)
    if (
      token.b !== input.bucket ||
      token.p !== input.prefix ||
      token.d !== input.delimiter
    ) {
      throw errors.invalidArgument('The continuation token is not valid for this request.')
    }
    cursor = token.k
    skipPrefix = token.s
  }

  const contents: ObjectListRow[] = []
  const commonPrefixes: string[] = []
  const commonPrefixSet = new Set<string>()
  let lastProcessedKey = cursor
  let truncated = false
  let nextSkipPrefix: string | null = null

  if (input.maxKeys > 0) {
    search: while (true) {
      const page = await catalog.listObjectRows(input.bucketId, input.prefix, cursor, 256)
      if (page.rows.length === 0) {
        break
      }

      for (let index = 0; index < page.rows.length; index += 1) {
        const object = page.rows[index]!
        const groupedPrefix = getGroupedPrefix(object.key, input.prefix, input.delimiter)
        const entryCount = contents.length + commonPrefixes.length
        const skipped =
          groupedPrefix !== null &&
          (groupedPrefix === skipPrefix || commonPrefixSet.has(groupedPrefix))

        if (!skipped && entryCount >= input.maxKeys) {
          truncated = true
          nextSkipPrefix = null
          break search
        }

        lastProcessedKey = object.key
        cursor = object.key
        if (groupedPrefix === null) {
          contents.push(object)
          skipPrefix = null
        } else if (!skipped) {
          commonPrefixes.push(groupedPrefix)
          commonPrefixSet.add(groupedPrefix)
          skipPrefix = null
          nextSkipPrefix = groupedPrefix
        }

        if (contents.length + commonPrefixes.length >= input.maxKeys) {
          const moreInPage = index < page.rows.length - 1
          truncated = moreInPage || page.hasMore
          break search
        }
      }

      if (!page.hasMore) {
        break
      }
    }
  }

  const nextToken =
    truncated && lastProcessedKey !== null
      ? encodeToken(
          {
            v: 1,
            b: input.bucket,
            p: input.prefix,
            d: input.delimiter,
            k: lastProcessedKey,
            s: nextSkipPrefix,
          },
          tokenSecret,
        )
      : null

  return {
    bucket: input.bucket,
    ownerId: input.ownerId,
    prefix: input.prefix,
    delimiter: input.delimiter,
    maxKeys: input.maxKeys,
    fetchOwner: input.fetchOwner,
    encodingType: input.encodingType,
    startAfter: input.startAfter,
    continuationToken: input.continuationToken,
    contents,
    commonPrefixes,
    keyCount: contents.length + commonPrefixes.length,
    isTruncated: truncated,
    nextContinuationToken: nextToken,
  }
}

function getGroupedPrefix(
  key: string,
  prefix: string,
  delimiter: string | null,
): string | null {
  if (delimiter === null || delimiter.length === 0) {
    return null
  }
  const index = key.indexOf(delimiter, prefix.length)
  return index === -1 ? null : key.slice(0, index + delimiter.length)
}

function encodeToken(payload: TokenPayload, secret: string): string {
  const data = Buffer.from(JSON.stringify(payload)).toString('base64url')
  const signature = createHmac('sha256', secret).update(data).digest('base64url')
  return `${data}.${signature}`
}

function decodeToken(token: string, secret: string): TokenPayload {
  const [data, signature, extra] = token.split('.')
  if (data === undefined || signature === undefined || extra !== undefined) {
    throw errors.invalidArgument('The continuation token is invalid.')
  }
  const expected = createHmac('sha256', secret).update(data).digest()
  let actual: Buffer
  try {
    actual = Buffer.from(signature, 'base64url')
  } catch {
    throw errors.invalidArgument('The continuation token is invalid.')
  }
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
    throw errors.invalidArgument('The continuation token is invalid.')
  }

  try {
    const parsed = JSON.parse(Buffer.from(data, 'base64url').toString('utf8')) as TokenPayload
    if (
      parsed.v !== 1 ||
      typeof parsed.b !== 'string' ||
      typeof parsed.p !== 'string' ||
      (parsed.d !== null && typeof parsed.d !== 'string') ||
      typeof parsed.k !== 'string' ||
      (parsed.s !== null && typeof parsed.s !== 'string')
    ) {
      throw new Error('invalid')
    }
    return parsed
  } catch {
    throw errors.invalidArgument('The continuation token is invalid.')
  }
}
