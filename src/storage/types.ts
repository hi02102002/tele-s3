import type {
  BucketRow,
  MultipartPartRow,
  MultipartUploadRow,
  ObjectChunkRow,
  ObjectRow,
  UserMetadata,
} from '../db/schema.js'

export type TelegramChunk = {
  sequence: number
  byteOffset: number
  size: number
  sha256: string
  telegramChatId: string
  telegramMessageId: number
  telegramFileId: string
  telegramFileUniqueId: string
}

export type ObjectHeaders = {
  contentType: string
  contentDisposition: string | null
  contentEncoding: string | null
  contentLanguage: string | null
  cacheControl: string | null
  expiresAt: Date | null
  metadata: UserMetadata
}

export type StoredObject = {
  object: ObjectRow
  chunks: ObjectChunkRow[]
}

export type StoredMultipartPart = {
  part: MultipartPartRow
  chunks: TelegramChunk[]
}

export type MultipartUpload = {
  upload: MultipartUploadRow
  bucket: BucketRow
}

export type ObjectWrite = ObjectHeaders & {
  bucketId: string
  key: string
  size: number
  etag: string
}

export type WriteConditions = {
  ifMatch?: string
  ifNoneMatch?: string
}

export type MultipartWrite = ObjectHeaders & {
  bucketId: string
  key: string
  ownerId: string
}

export type CompletedPart = {
  partNumber: number
  etag: string
}

export type ObjectListRow = Pick<ObjectRow, 'key' | 'size' | 'etag' | 'updatedAt'>

export type ObjectListPage = {
  rows: ObjectListRow[]
  hasMore: boolean
}

export type DeletedObject = {
  key: string
  chunks: TelegramChunk[]
}
