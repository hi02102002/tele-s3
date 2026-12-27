import { S3Error } from './errors.js'

const ALLOWED_METHODS = ['GET', 'PUT', 'POST', 'DELETE', 'HEAD'] as const
const EXPOSED_HEADERS = [
  'ETag',
  'Content-Length',
  'Content-Range',
  'Location',
  'x-amz-request-id',
  'x-amz-version-id',
].join(', ')
const PREFLIGHT_MAX_AGE_SECONDS = '3600'

/** The origin to echo back, or null when the request isn't a CORS request this server allows. */
export function allowedOrigin(
  origin: string | null,
  allowed: readonly string[],
): string | null {
  if (origin === null || allowed.length === 0) {
    return null
  }
  return allowed.includes('*') || allowed.includes(origin) ? origin : null
}

export function isPreflight(request: Request): boolean {
  return (
    request.method === 'OPTIONS' &&
    request.headers.has('origin') &&
    request.headers.has('access-control-request-method')
  )
}

/**
 * Answers a preflight without authentication, like S3 does: the browser sends no credentials
 * with it. A refused origin or method gets S3's 403 so the browser blocks the real request.
 */
export function preflightResponse(
  request: Request,
  allowed: readonly string[],
): Response {
  const origin = allowedOrigin(request.headers.get('origin'), allowed)
  const method = request.headers.get('access-control-request-method')?.toUpperCase()
  if (
    origin === null ||
    method === undefined ||
    !(ALLOWED_METHODS as readonly string[]).includes(method)
  ) {
    throw new S3Error(
      'AccessForbidden',
      403,
      'CORSResponse: This CORS request is not allowed.',
    )
  }
  const headers = new Headers({
    'access-control-allow-origin': origin,
    'access-control-allow-methods': ALLOWED_METHODS.join(', '),
    'access-control-max-age': PREFLIGHT_MAX_AGE_SECONDS,
    vary: 'Origin, Access-Control-Request-Method, Access-Control-Request-Headers',
  })
  const requested = request.headers.get('access-control-request-headers')
  if (requested !== null) {
    headers.set('access-control-allow-headers', requested)
  }
  return new Response(null, { status: 200, headers })
}

/** Lets the browser read a response, errors included, for an allowed origin. */
export function applyCorsHeaders(headers: Headers, origin: string): void {
  headers.set('access-control-allow-origin', origin)
  headers.set('access-control-expose-headers', EXPOSED_HEADERS)
  headers.append('vary', 'Origin')
}
