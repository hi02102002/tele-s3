export class S3Error extends Error {
  constructor(
    readonly code: string,
    readonly status: number,
    message: string,
    readonly resource?: string,
    readonly extraHeaders: Record<string, string> = {},
  ) {
    super(message)
    this.name = 'S3Error'
  }
}

export function asS3Error(error: unknown): S3Error {
  if (error instanceof S3Error) {
    return error
  }

  return new S3Error('InternalError', 500, 'We encountered an internal error. Please try again.')
}

export const errors = {
  accessDenied: (message = 'Access Denied.') =>
    new S3Error('AccessDenied', 403, message),
  invalidAccessKey: () =>
    new S3Error(
      'InvalidAccessKeyId',
      403,
      'The AWS access key ID you provided does not exist in our records.',
    ),
  invalidToken: () =>
    new S3Error(
      'InvalidToken',
      400,
      'The provided token is malformed or otherwise invalid.',
    ),
  signatureMismatch: (
    message = 'The request signature we calculated does not match the signature you provided.',
  ) =>
    new S3Error(
      'SignatureDoesNotMatch',
      403,
      message,
    ),
  requestTimeTooSkewed: () =>
    new S3Error(
      'RequestTimeTooSkewed',
      403,
      'The difference between the request time and the server time is too large.',
    ),
  noSuchBucket: (bucket: string) =>
    new S3Error('NoSuchBucket', 404, 'The specified bucket does not exist.', `/${bucket}`),
  bucketAlreadyExists: (bucket: string) =>
    new S3Error(
      'BucketAlreadyExists',
      409,
      'The requested bucket name is not available.',
      `/${bucket}`,
    ),
  bucketNotEmpty: (bucket: string) =>
    new S3Error('BucketNotEmpty', 409, 'The bucket you tried to delete is not empty.', `/${bucket}`),
  invalidBucketName: (bucket: string) =>
    new S3Error('InvalidBucketName', 400, 'The specified bucket is not valid.', `/${bucket}`),
  noSuchKey: (bucket: string, key: string) =>
    new S3Error('NoSuchKey', 404, 'The specified key does not exist.', `/${bucket}/${key}`),
  invalidRange: (size: number) =>
    new S3Error('InvalidRange', 416, 'The requested range is not satisfiable.', undefined, {
      'content-range': `bytes */${size}`,
    }),
  invalidArgument: (message: string) => new S3Error('InvalidArgument', 400, message),
  invalidRequest: (message: string) => new S3Error('InvalidRequest', 400, message),
  notImplemented: (message: string) => new S3Error('NotImplemented', 501, message),
  methodNotAllowed: () =>
    new S3Error('MethodNotAllowed', 405, 'The specified method is not allowed against this resource.'),
  malformedXml: () =>
    new S3Error('MalformedXML', 400, 'The XML you provided was not well-formed or did not validate.'),
  entityTooSmall: () =>
    new S3Error('EntityTooSmall', 400, 'Your proposed upload is smaller than the minimum allowed size.'),
  noSuchUpload: (uploadId: string) =>
    new S3Error(
      'NoSuchUpload',
      404,
      'The specified multipart upload does not exist.',
      undefined,
      { 'x-amz-upload-id': uploadId },
    ),
  invalidPart: () =>
    new S3Error(
      'InvalidPart',
      400,
      'One or more of the specified parts could not be found or the ETag did not match.',
    ),
  invalidPartOrder: () =>
    new S3Error('InvalidPartOrder', 400, 'The list of parts was not in ascending order.'),
  badDigest: () =>
    new S3Error('BadDigest', 400, 'The Content-MD5 you specified did not match what we received.'),
  invalidDigest: () =>
    new S3Error('InvalidDigest', 400, 'The Content-MD5 you specified is not valid.'),
  sha256Mismatch: () =>
    new S3Error(
      'XAmzContentSHA256Mismatch',
      400,
      'The provided x-amz-content-sha256 header does not match the request body.',
    ),
  preconditionFailed: () =>
    new S3Error('PreconditionFailed', 412, 'At least one of the preconditions you specified did not hold.'),
}
