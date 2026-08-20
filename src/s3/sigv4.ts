import { createHash, createHmac, timingSafeEqual } from 'node:crypto'

import { errors } from './errors.js'

export type CredentialRecord = {
  accessKey: string
  secretKey: string
  ownerId: string
}

export type AuthContext = {
  accessKey: string
  ownerId: string
  payloadHash: string
  requestSignature: string
  amzDate: string
  credentialScope: string
  signingKey: Buffer
  signedHeaders: string[]
  presigned: boolean
}

type VerifyOptions = {
  region: string
  rawTarget?: string
  canonicalHost?: string
  recoverMissingContentLength?: boolean
  now?: Date
  getCredential: (accessKey: string) => Promise<CredentialRecord | null>
}

type ParsedAuth = {
  accessKey: string
  credentialDate: string
  region: string
  service: string
  terminal: string
  signedHeaders: string[]
  signature: string
  amzDate: string
  payloadHash: string
  presigned: boolean
}

const EMPTY_SHA256 = createHash('sha256').update('').digest('hex')
const MAX_CLOCK_SKEW_MS = 15 * 60 * 1000

export async function verifySigV4(
  request: Request,
  options: VerifyOptions,
): Promise<AuthContext> {
  const rawTarget = options.rawTarget ?? targetFromUrl(request.url)
  const { rawPath, rawQuery } = splitTarget(rawTarget)
  const query = parseRawQuery(rawQuery)
  const authorization = request.headers.get('authorization')
  const parsed =
    authorization === null
      ? parsePresigned(query)
      : parseAuthorization(authorization, request.headers)

  validateScope(parsed, options.region)
  validateSignedHeaders(parsed.signedHeaders)
  validateAmzHeaders(request.headers, parsed.signedHeaders)
  validatePayloadMode(parsed.payloadHash, request.headers)
  if (
    request.headers.has('x-amz-security-token') ||
    queryValue(query, 'X-Amz-Security-Token') !== undefined
  ) {
    throw errors.invalidToken()
  }
  validateTime(parsed, query, options.now ?? new Date())

  const credential = await options.getCredential(parsed.accessKey)
  if (credential === null) {
    throw errors.invalidAccessKey()
  }

  const canonicalHeaderOverrides = new Map<string, string>()
  if (
    options.canonicalHost !== undefined &&
    parsed.signedHeaders.includes('host')
  ) {
    canonicalHeaderOverrides.set('host', options.canonicalHost)
  }
  if (
    options.recoverMissingContentLength === true &&
    parsed.signedHeaders.includes('content-length') &&
    !request.headers.has('content-length')
  ) {
    const payload = await request.clone().arrayBuffer()
    canonicalHeaderOverrides.set('content-length', String(payload.byteLength))
  }

  const canonicalQuery = buildCanonicalQuery(query, parsed.presigned)
  const canonicalHeaders = buildCanonicalHeaders(
    request,
    parsed.signedHeaders,
    canonicalHeaderOverrides,
  )
  const canonicalRequest = [
    request.method.toUpperCase(),
    canonicalizePath(rawPath),
    canonicalQuery,
    canonicalHeaders,
    '',
    parsed.signedHeaders.join(';'),
    parsed.payloadHash,
  ].join('\n')

  const credentialScope = [
    parsed.credentialDate,
    parsed.region,
    parsed.service,
    parsed.terminal,
  ].join('/')
  const stringToSign = [
    'AWS4-HMAC-SHA256',
    parsed.amzDate,
    credentialScope,
    createHash('sha256').update(canonicalRequest).digest('hex'),
  ].join('\n')
  const signingKey = deriveSigningKey(
    credential.secretKey,
    parsed.credentialDate,
    parsed.region,
    parsed.service,
  )
  const expected = createHmac('sha256', signingKey).update(stringToSign).digest('hex')
  if (!safeHexEqual(expected, parsed.signature)) {
    throw errors.signatureMismatch()
  }

  return {
    accessKey: credential.accessKey,
    ownerId: credential.ownerId,
    payloadHash: parsed.payloadHash,
    requestSignature: parsed.signature,
    amzDate: parsed.amzDate,
    credentialScope,
    signingKey,
    signedHeaders: parsed.signedHeaders,
    presigned: parsed.presigned,
  }
}

export function canonicalizePath(rawPath: string): string {
  if (rawPath.length === 0) {
    return '/'
  }
  return rawPath
    .split('/')
    .map((segment) => encodeCanonicalComponent(segment))
    .join('/')
}

export function parseRawQuery(rawQuery: string): Array<[string, string]> {
  if (rawQuery.length === 0) {
    return []
  }

  return rawQuery.split('&').map((entry) => {
    const separator = entry.indexOf('=')
    return separator === -1
      ? [decodeQueryComponent(entry), '']
      : [
          decodeQueryComponent(entry.slice(0, separator)),
          decodeQueryComponent(entry.slice(separator + 1)),
        ]
  })
}

export function queryValue(query: Array<[string, string]>, name: string): string | undefined {
  const lowercase = name.toLowerCase()
  return query.find(([key]) => key.toLowerCase() === lowercase)?.[1]
}

export function splitTarget(target: string): { rawPath: string; rawQuery: string } {
  const queryIndex = target.indexOf('?')
  return queryIndex === -1
    ? { rawPath: target, rawQuery: '' }
    : {
        rawPath: target.slice(0, queryIndex),
        rawQuery: target.slice(queryIndex + 1),
      }
}

function parseAuthorization(authorization: string, headers: Headers): ParsedAuth {
  const prefix = 'AWS4-HMAC-SHA256 '
  if (!authorization.startsWith(prefix)) {
    throw errors.invalidRequest('The authorization mechanism you have provided is not supported.')
  }

  const attributes = new Map<string, string>()
  for (const component of authorization.slice(prefix.length).split(',')) {
    const equals = component.indexOf('=')
    if (equals === -1) {
      throw errors.invalidRequest('The authorization header is malformed.')
    }
    const key = component.slice(0, equals).trim().toLowerCase()
    let value = component.slice(equals + 1).trim()
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1).trim()
    }
    attributes.set(key, value)
  }

  const credential = attributes.get('credential')
  const signedHeadersValue = attributes.get('signedheaders')
  const signature = attributes.get('signature')
  const amzDate = headers.get('x-amz-date')
  if (
    credential === undefined ||
    signedHeadersValue === undefined ||
    signature === undefined ||
    amzDate === null
  ) {
    throw errors.invalidRequest('The authorization header requires Credential, SignedHeaders, and Signature.')
  }

  const scope = parseCredential(credential)
  return {
    ...scope,
    signedHeaders: signedHeadersValue.split(';').map((h) => h.trim().toLowerCase()),
    signature,
    amzDate,
    payloadHash: headers.get('x-amz-content-sha256') ?? EMPTY_SHA256,
    presigned: false,
  }
}

function parsePresigned(query: Array<[string, string]>): ParsedAuth {
  const algorithm = queryValue(query, 'X-Amz-Algorithm')
  if (algorithm === undefined) {
    throw errors.accessDenied()
  }
  if (algorithm !== 'AWS4-HMAC-SHA256') {
    throw errors.invalidRequest('The authorization mechanism you have provided is not supported.')
  }

  const credential = queryValue(query, 'X-Amz-Credential')
  const signedHeaders = queryValue(query, 'X-Amz-SignedHeaders')
  const signature = queryValue(query, 'X-Amz-Signature')
  const amzDate = queryValue(query, 'X-Amz-Date')
  if (
    credential === undefined ||
    signedHeaders === undefined ||
    signature === undefined ||
    amzDate === undefined
  ) {
    throw errors.accessDenied()
  }

  const scope = parseCredential(credential)
  return {
    ...scope,
    signedHeaders: signedHeaders.split(';').map((h) => h.trim().toLowerCase()),
    signature,
    amzDate,
    payloadHash: queryValue(query, 'X-Amz-Content-Sha256') ?? 'UNSIGNED-PAYLOAD',
    presigned: true,
  }
}

function parseCredential(value: string): Pick<
  ParsedAuth,
  'accessKey' | 'credentialDate' | 'region' | 'service' | 'terminal'
> {
  const cleanValue = value.trim().replace(/^["']|["']$/g, '')
  const parts = cleanValue.split('/')
  if (parts.length !== 5) {
    throw errors.invalidRequest('Credential must have five slash-delimited elements.')
  }
  return {
    accessKey: parts[0]!,
    credentialDate: parts[1]!,
    region: parts[2]!,
    service: parts[3]!,
    terminal: parts[4]!,
  }
}

function validateScope(parsed: ParsedAuth, configuredRegion: string): void {
  if (
    !/^\d{8}$/.test(parsed.credentialDate) ||
    parsed.region !== configuredRegion ||
    parsed.service !== 's3' ||
    parsed.terminal !== 'aws4_request'
  ) {
    throw errors.signatureMismatch()
  }
  if (!/^[a-fA-F0-9]{64}$/.test(parsed.signature)) {
    throw errors.signatureMismatch()
  }
}

function validateSignedHeaders(headers: string[]): void {
  const sorted = [...new Set(headers)].sort()
  if (
    headers.length === 0 ||
    !headers.includes('host') ||
    headers.some((header) => header !== header.toLowerCase()) ||
    sorted.join(';') !== headers.join(';')
  ) {
    throw errors.invalidRequest('SignedHeaders must be lowercase, sorted, unique, and include host.')
  }
}

function validateAmzHeaders(headers: Headers, signedHeaders: string[]): void {
  for (const [name] of headers) {
    if (
      name.startsWith('x-amz-') &&
      name !== 'x-amz-content-sha256' &&
      !signedHeaders.includes(name)
    ) {
      throw errors.signatureMismatch()
    }
  }
}

function validatePayloadMode(payloadHash: string, headers: Headers): void {
  const awsChunked = (headers.get('content-encoding') ?? '')
    .split(',')
    .some((value) => value.trim().toLowerCase() === 'aws-chunked')
  const streaming =
    payloadHash === 'STREAMING-AWS4-HMAC-SHA256-PAYLOAD' ||
    payloadHash === 'STREAMING-UNSIGNED-PAYLOAD-TRAILER'

  if (
    !/^[a-fA-F0-9]{64}$/.test(payloadHash) &&
    payloadHash !== 'UNSIGNED-PAYLOAD' &&
    !streaming
  ) {
    throw errors.invalidRequest(
      `Unsupported x-amz-content-sha256 value: ${payloadHash}`,
    )
  }
  if (streaming !== awsChunked) {
    throw errors.invalidRequest(
      'Streaming payload modes require aws-chunked content encoding, and vice versa.',
    )
  }
  if (
    !awsChunked &&
    (headers.has('x-amz-decoded-content-length') ||
      headers.has('x-amz-trailer'))
  ) {
    throw errors.invalidRequest(
      'Streaming payload headers require aws-chunked content encoding.',
    )
  }
}

function validateTime(
  parsed: ParsedAuth,
  query: Array<[string, string]>,
  now: Date,
): void {
  const signedAt = parseAmzDate(parsed.amzDate)
  if (signedAt === null || parsed.amzDate.slice(0, 8) !== parsed.credentialDate) {
    throw errors.requestTimeTooSkewed()
  }

  const age = now.getTime() - signedAt.getTime()
  if (parsed.presigned) {
    const expiresValue = queryValue(query, 'X-Amz-Expires')
    if (expiresValue === undefined || !/^\d+$/.test(expiresValue)) {
      throw errors.accessDenied()
    }
    const expires = Number(expiresValue)
    if (expires < 1 || expires > 604_800) {
      throw errors.accessDenied()
    }
    if (age < -MAX_CLOCK_SKEW_MS || age > expires * 1000) {
      throw errors.accessDenied()
    }
  } else if (Math.abs(age) > MAX_CLOCK_SKEW_MS) {
    throw errors.requestTimeTooSkewed()
  }
}

function buildCanonicalQuery(query: Array<[string, string]>, presigned: boolean): string {
  return query
    .filter(([name]) => !(presigned && name.toLowerCase() === 'x-amz-signature'))
    .map(([name, value]) => [awsEncode(name), awsEncode(value)] as const)
    .sort(([leftName, leftValue], [rightName, rightValue]) => {
      const nameComparison = compareUtf8(leftName, rightName)
      return nameComparison === 0 ? compareUtf8(leftValue, rightValue) : nameComparison
    })
    .map(([name, value]) => `${name}=${value}`)
    .join('&')
}

function buildCanonicalHeaders(
  request: Request,
  signedHeaders: string[],
  overrides: ReadonlyMap<string, string>,
): string {
  const requestUrl = new URL(request.url)
  return signedHeaders
    .map((name) => {
      const value =
        overrides.get(name) ??
        (name === 'host'
          ? (request.headers.get(name) ?? requestUrl.host)
          : request.headers.get(name))
      if (value === null) {
        throw errors.signatureMismatch()
      }
      return `${name}:${normalizeHeaderValue(value)}`
    })
    .join('\n')
}

function normalizeHeaderValue(value: string): string {
  return value.trim().replace(/\s+/g, ' ')
}

function deriveSigningKey(
  secret: string,
  date: string,
  region: string,
  service: string,
): Buffer {
  const dateKey = createHmac('sha256', `AWS4${secret}`).update(date).digest()
  const regionKey = createHmac('sha256', dateKey).update(region).digest()
  const serviceKey = createHmac('sha256', regionKey).update(service).digest()
  return createHmac('sha256', serviceKey).update('aws4_request').digest()
}

function encodeCanonicalComponent(value: string): string {
  let decoded: string
  try {
    decoded = decodeURIComponent(value)
  } catch {
    throw errors.invalidRequest('The request URI contains an invalid percent escape.')
  }
  return awsEncode(decoded)
}

function decodeQueryComponent(value: string): string {
  try {
    return decodeURIComponent(value.replace(/\+/g, '%2B'))
  } catch {
    throw errors.invalidRequest('The query string contains an invalid percent escape.')
  }
}

function awsEncode(value: string): string {
  let output = ''
  for (const byte of Buffer.from(value, 'utf8')) {
    const character = String.fromCharCode(byte)
    if (
      (byte >= 0x41 && byte <= 0x5a) ||
      (byte >= 0x61 && byte <= 0x7a) ||
      (byte >= 0x30 && byte <= 0x39) ||
      character === '-' ||
      character === '.' ||
      character === '_' ||
      character === '~'
    ) {
      output += character
    } else {
      output += `%${byte.toString(16).toUpperCase().padStart(2, '0')}`
    }
  }
  return output
}

function parseAmzDate(value: string): Date | null {
  const match =
    /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/.exec(value)
  if (match === null) {
    return null
  }
  const date = new Date(
    Date.UTC(
      Number(match[1]),
      Number(match[2]) - 1,
      Number(match[3]),
      Number(match[4]),
      Number(match[5]),
      Number(match[6]),
    ),
  )
  if (
    Number.isNaN(date.getTime()) ||
    date.getUTCFullYear() !== Number(match[1]) ||
    date.getUTCMonth() !== Number(match[2]) - 1 ||
    date.getUTCDate() !== Number(match[3]) ||
    date.getUTCHours() !== Number(match[4]) ||
    date.getUTCMinutes() !== Number(match[5]) ||
    date.getUTCSeconds() !== Number(match[6])
  ) {
    return null
  }
  return date
}

function safeHexEqual(left: string, right: string): boolean {
  if (!/^[a-fA-F0-9]+$/.test(right) || left.length !== right.length) {
    return false
  }
  return timingSafeEqual(Buffer.from(left, 'hex'), Buffer.from(right, 'hex'))
}

function compareUtf8(left: string, right: string): number {
  return Buffer.compare(Buffer.from(left), Buffer.from(right))
}

function targetFromUrl(url: string): string {
  const parsed = new URL(url)
  return `${parsed.pathname}${parsed.search}`
}
