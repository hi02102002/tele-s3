import { createHmac } from 'node:crypto'

import { errors, S3Error } from './errors.js'
import {
  type CredentialRecord,
  deriveSigningKey,
  parseCredential,
  safeHexEqual,
} from './sigv4.js'

export type PostObjectForm = {
  /** Form fields by lower-cased name; S3 matches field names case-insensitively. */
  fields: Map<string, string>
  file: File
}

/** Fields S3 never checks against the policy. */
const UNCHECKED_FIELDS = new Set(['policy', 'x-amz-signature', 'file'])
/** Fields this gateway stores or understands; anything else is refused rather than dropped. */
const SUPPORTED_FIELDS = new Set([
  'key',
  'bucket',
  'policy',
  'x-amz-algorithm',
  'x-amz-credential',
  'x-amz-date',
  'x-amz-signature',
  'content-type',
  'cache-control',
  'content-disposition',
  'content-encoding',
  'content-language',
  'expires',
  'success_action_status',
  'acl',
])
const HEADER_FIELDS = [
  'content-type',
  'cache-control',
  'content-disposition',
  'content-encoding',
  'content-language',
  'expires',
] as const

/**
 * A browser form upload (S3 POST Object): a POST to the bucket with a multipart body and no
 * Authorization header. Its signature is in the form, over the policy, not in the request.
 */
export function isPostObjectRequest(request: Request, rawQuery: string): boolean {
  return (
    request.method === 'POST' &&
    rawQuery === '' &&
    !request.headers.has('authorization') &&
    (request.headers.get('content-type') ?? '')
      .toLowerCase()
      .startsWith('multipart/form-data')
  )
}

export async function readPostObjectForm(
  request: Request,
  maxBytes: number,
): Promise<PostObjectForm> {
  const length = request.headers.get('content-length')
  if (length === null || !/^\d+$/.test(length)) {
    throw new S3Error(
      'MissingContentLength',
      411,
      'You must provide the Content-Length HTTP header.',
    )
  }
  if (Number(length) > maxBytes) {
    throw new S3Error(
      'EntityTooLarge',
      400,
      'Your proposed upload exceeds the maximum allowed size.',
    )
  }

  let form: FormData
  try {
    form = await request.formData()
  } catch {
    throw malformedPost('The body of your POST request is not well-formed multipart/form-data.')
  }

  const fields = new Map<string, string>()
  let file: File | null = null
  for (const [name, value] of form) {
    const normalized = name.toLowerCase()
    if (typeof value !== 'string') {
      if (normalized !== 'file' || file !== null) {
        throw malformedPost('POST requires exactly one file upload per request.')
      }
      file = value
      continue
    }
    if (fields.has(normalized)) {
      throw errors.invalidArgument(`The form field ${name} is given more than once.`)
    }
    fields.set(normalized, value)
  }
  if (file === null) {
    throw malformedPost('POST requires exactly one file upload per request.')
  }
  return { fields, file }
}

export type VerifyPostOptions = {
  bucket: string
  region: string
  now?: Date
  getCredential: (accessKey: string) => Promise<CredentialRecord | null>
}

/**
 * Checks the form against its signed policy the way S3 does: the signature over the base64
 * policy, its expiration, every condition, and that no field went unchecked. Returns the
 * owner of the signing key and the object key.
 */
export async function verifyPostPolicy(
  { fields, file }: PostObjectForm,
  options: VerifyPostOptions,
): Promise<{ ownerId: string; key: string }> {
  for (const name of fields.keys()) {
    if (
      !SUPPORTED_FIELDS.has(name) &&
      !name.startsWith('x-amz-meta-') &&
      !name.startsWith('x-ignore-')
    ) {
      throw errors.notImplemented(`The form field ${name} is not supported.`)
    }
  }
  if ((fields.get('acl') ?? 'private') !== 'private') {
    throw errors.notImplemented('Only the private ACL is supported.')
  }

  const required = (name: string) => {
    const value = fields.get(name)
    if (value === undefined || value === '') {
      throw errors.invalidArgument(`Bucket POST must contain a field named '${name}'.`)
    }
    return value
  }
  const policy = required('policy')
  const signature = required('x-amz-signature')
  const amzDate = required('x-amz-date')
  const credential = required('x-amz-credential')
  if (required('x-amz-algorithm') !== 'AWS4-HMAC-SHA256') {
    throw errors.invalidArgument('Only AWS4-HMAC-SHA256 POST signatures are supported.')
  }

  const scope = parseCredential(credential)
  if (
    !/^\d{8}$/.test(scope.credentialDate) ||
    scope.region !== options.region ||
    scope.service !== 's3' ||
    scope.terminal !== 'aws4_request' ||
    !amzDate.startsWith(scope.credentialDate)
  ) {
    throw errors.signatureMismatch()
  }
  const record = await options.getCredential(scope.accessKey)
  if (record === null) {
    throw errors.invalidAccessKey()
  }
  const key = deriveSigningKey(record.secretKey, scope.credentialDate, scope.region, 's3')
  const expected = createHmac('sha256', key).update(policy).digest('hex')
  if (!safeHexEqual(expected, signature)) {
    throw errors.signatureMismatch()
  }

  const document = parsePolicy(policy)
  const expiration = new Date(document.expiration)
  if (Number.isNaN(expiration.getTime()) || expiration <= (options.now ?? new Date())) {
    throw errors.accessDenied('Invalid according to Policy: Policy expired.')
  }

  const objectKey = required('key').replaceAll('${filename}', file.name)
  const valueOf = (name: string) =>
    name === 'bucket'
      ? options.bucket
      : name === 'key'
        ? objectKey
        : (fields.get(name) ?? '')
  const checked = new Set<string>(['bucket'])
  for (const condition of document.conditions) {
    checkCondition(condition, valueOf, checked, file.size)
  }

  for (const name of fields.keys()) {
    if (!UNCHECKED_FIELDS.has(name) && !name.startsWith('x-ignore-') && !checked.has(name)) {
      throw errors.accessDenied(
        `Invalid according to Policy: Extra input fields: ${name}`,
      )
    }
  }
  return { ownerId: record.ownerId, key: objectKey }
}

/** The stored headers a form carries, as request headers. */
export function headersFromForm(fields: Map<string, string>): Headers {
  const headers = new Headers()
  for (const name of HEADER_FIELDS) {
    const value = fields.get(name)
    if (value !== undefined) headers.set(name, value)
  }
  for (const [name, value] of fields) {
    if (name.startsWith('x-amz-meta-')) headers.set(name, value)
  }
  return headers
}

type PolicyDocument = { expiration: string; conditions: unknown[] }

function parsePolicy(policy: string): PolicyDocument {
  let parsed: unknown
  try {
    parsed = JSON.parse(Buffer.from(policy, 'base64').toString('utf8'))
  } catch {
    throw invalidPolicy('The policy is not valid base64-encoded JSON.')
  }
  if (
    typeof parsed !== 'object' ||
    parsed === null ||
    typeof (parsed as PolicyDocument).expiration !== 'string' ||
    !Array.isArray((parsed as PolicyDocument).conditions)
  ) {
    throw invalidPolicy('The policy needs an expiration and a list of conditions.')
  }
  return parsed as PolicyDocument
}

function checkCondition(
  condition: unknown,
  valueOf: (name: string) => string,
  checked: Set<string>,
  size: number,
): void {
  const failed = () =>
    errors.accessDenied(
      `Invalid according to Policy: Policy Condition failed: ${JSON.stringify(condition)}`,
    )

  if (Array.isArray(condition)) {
    const [operator, first, second] = condition
    const op = typeof operator === 'string' ? operator.toLowerCase() : ''
    if (op === 'content-length-range') {
      if (typeof first !== 'number' || typeof second !== 'number' || condition.length !== 3) {
        throw invalidPolicy('content-length-range needs a minimum and a maximum.')
      }
      if (size > second) {
        throw new S3Error('EntityTooLarge', 400, 'Your proposed upload exceeds the maximum allowed size.')
      }
      if (size < first) {
        throw new S3Error('EntityTooSmall', 400, 'Your proposed upload is smaller than the minimum allowed size.')
      }
      return
    }
    if (
      (op !== 'eq' && op !== 'starts-with') ||
      condition.length !== 3 ||
      typeof first !== 'string' ||
      !first.startsWith('$') ||
      typeof second !== 'string'
    ) {
      throw invalidPolicy(`Unsupported policy condition: ${JSON.stringify(condition)}`)
    }
    const name = first.slice(1).toLowerCase()
    const actual = valueOf(name)
    if (op === 'eq' ? actual !== second : !actual.startsWith(second)) {
      throw failed()
    }
    checked.add(name)
    return
  }

  if (typeof condition === 'object' && condition !== null) {
    const entries = Object.entries(condition)
    const [entry] = entries
    if (entries.length !== 1 || entry === undefined || typeof entry[1] !== 'string') {
      throw invalidPolicy(`Unsupported policy condition: ${JSON.stringify(condition)}`)
    }
    const name = entry[0].toLowerCase()
    if (valueOf(name) !== entry[1]) {
      throw failed()
    }
    checked.add(name)
    return
  }
  throw invalidPolicy(`Unsupported policy condition: ${JSON.stringify(condition)}`)
}

function malformedPost(message: string): S3Error {
  return new S3Error('MalformedPOSTRequest', 400, message)
}

function invalidPolicy(message: string): S3Error {
  return new S3Error('InvalidPolicyDocument', 400, message)
}
