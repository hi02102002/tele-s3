import {
  bigint,
  boolean,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
  varchar,
} from 'drizzle-orm/pg-core'

export type UserMetadata = Record<string, string>

export const accessKeys = pgTable(
  'access_keys',
  {
    id: uuid('id').primaryKey(),
    accessKey: varchar('access_key', { length: 128 }).notNull(),
    secretKey: text('secret_key').notNull(),
    ownerId: varchar('owner_id', { length: 256 }).notNull().default('root'),
    enabled: boolean('enabled').notNull().default(true),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [uniqueIndex('access_keys_access_key_uidx').on(table.accessKey)],
)

export const buckets = pgTable(
  'buckets',
  {
    id: uuid('id').primaryKey(),
    name: varchar('name', { length: 63 }).notNull(),
    region: varchar('region', { length: 64 }).notNull(),
    ownerId: varchar('owner_id', { length: 256 }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [uniqueIndex('buckets_name_uidx').on(table.name)],
)

export const objects = pgTable(
  'objects',
  {
    id: uuid('id').primaryKey(),
    bucketId: uuid('bucket_id')
      .notNull()
      .references(() => buckets.id, { onDelete: 'cascade' }),
    key: text('key').notNull(),
    size: bigint('size', { mode: 'number' }).notNull(),
    etag: varchar('etag', { length: 128 }).notNull(),
    contentType: text('content_type').notNull().default('application/octet-stream'),
    contentDisposition: text('content_disposition'),
    contentEncoding: text('content_encoding'),
    contentLanguage: text('content_language'),
    cacheControl: text('cache_control'),
    expiresAt: timestamp('expires_at', { withTimezone: true }),
    metadata: jsonb('metadata').$type<UserMetadata>().notNull().default({}),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('objects_bucket_key_uidx').on(table.bucketId, table.key),
    index('objects_bucket_key_idx').on(table.bucketId, table.key),
  ],
)

export const objectChunks = pgTable(
  'object_chunks',
  {
    id: uuid('id').primaryKey(),
    objectId: uuid('object_id')
      .notNull()
      .references(() => objects.id, { onDelete: 'cascade' }),
    sequence: integer('sequence').notNull(),
    byteOffset: bigint('byte_offset', { mode: 'number' }).notNull(),
    size: integer('size').notNull(),
    sha256: varchar('sha256', { length: 64 }).notNull(),
    telegramChatId: text('telegram_chat_id').notNull(),
    telegramMessageId: bigint('telegram_message_id', { mode: 'number' }).notNull(),
    telegramFileId: text('telegram_file_id').notNull(),
    telegramFileUniqueId: text('telegram_file_unique_id').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('object_chunks_object_sequence_uidx').on(table.objectId, table.sequence),
    index('object_chunks_object_offset_idx').on(table.objectId, table.byteOffset),
  ],
)

export const multipartUploads = pgTable(
  'multipart_uploads',
  {
    uploadId: uuid('upload_id').primaryKey(),
    bucketId: uuid('bucket_id')
      .notNull()
      .references(() => buckets.id, { onDelete: 'cascade' }),
    key: text('key').notNull(),
    ownerId: varchar('owner_id', { length: 256 }).notNull(),
    contentType: text('content_type').notNull().default('application/octet-stream'),
    contentDisposition: text('content_disposition'),
    contentEncoding: text('content_encoding'),
    contentLanguage: text('content_language'),
    cacheControl: text('cache_control'),
    expiresAt: timestamp('expires_at', { withTimezone: true }),
    metadata: jsonb('metadata').$type<UserMetadata>().notNull().default({}),
    initiatedAt: timestamp('initiated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('multipart_uploads_bucket_key_idx').on(table.bucketId, table.key),
    index('multipart_uploads_initiated_idx').on(table.initiatedAt),
  ],
)

export const multipartParts = pgTable(
  'multipart_parts',
  {
    id: uuid('id').primaryKey(),
    uploadId: uuid('upload_id')
      .notNull()
      .references(() => multipartUploads.uploadId, { onDelete: 'cascade' }),
    partNumber: integer('part_number').notNull(),
    size: bigint('size', { mode: 'number' }).notNull(),
    etag: varchar('etag', { length: 128 }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('multipart_parts_upload_number_uidx').on(table.uploadId, table.partNumber),
  ],
)

export const multipartPartChunks = pgTable(
  'multipart_part_chunks',
  {
    id: uuid('id').primaryKey(),
    partId: uuid('part_id')
      .notNull()
      .references(() => multipartParts.id, { onDelete: 'cascade' }),
    sequence: integer('sequence').notNull(),
    byteOffset: bigint('byte_offset', { mode: 'number' }).notNull(),
    size: integer('size').notNull(),
    sha256: varchar('sha256', { length: 64 }).notNull(),
    telegramChatId: text('telegram_chat_id').notNull(),
    telegramMessageId: bigint('telegram_message_id', { mode: 'number' }).notNull(),
    telegramFileId: text('telegram_file_id').notNull(),
    telegramFileUniqueId: text('telegram_file_unique_id').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('multipart_part_chunks_part_sequence_uidx').on(table.partId, table.sequence),
    index('multipart_part_chunks_part_offset_idx').on(table.partId, table.byteOffset),
  ],
)

export const telegramGarbage = pgTable(
  'telegram_garbage',
  {
    id: uuid('id').primaryKey(),
    telegramChatId: text('telegram_chat_id').notNull(),
    telegramMessageId: bigint('telegram_message_id', { mode: 'number' }).notNull(),
    telegramFileId: text('telegram_file_id').notNull(),
    deleteAfter: timestamp('delete_after', { withTimezone: true }).notNull(),
    attempts: integer('attempts').notNull().default(0),
    lastError: text('last_error'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('telegram_garbage_message_uidx').on(
      table.telegramChatId,
      table.telegramMessageId,
    ),
    index('telegram_garbage_delete_after_idx').on(table.deleteAfter),
  ],
)

export type BucketRow = typeof buckets.$inferSelect
export type ObjectRow = typeof objects.$inferSelect
export type ObjectChunkRow = typeof objectChunks.$inferSelect
export type MultipartUploadRow = typeof multipartUploads.$inferSelect
export type MultipartPartRow = typeof multipartParts.$inferSelect
export type MultipartPartChunkRow = typeof multipartPartChunks.$inferSelect
export type TelegramGarbageRow = typeof telegramGarbage.$inferSelect
