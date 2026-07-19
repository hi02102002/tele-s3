import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

import {
  createDatabase,
  type DatabaseConnection,
} from '../src/db/client.js'
import { Catalog } from '../src/storage/catalog.js'

describe('file-backed PGlite durability', () => {
  it('preserves object manifests and the Telegram cleanup queue across restarts', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'tele-s3-pglite-'))
    let connection: DatabaseConnection | null = null

    try {
      connection = createDatabase(directory)
      await connection.migrate()
      let catalog = new Catalog(connection.db, 0)
      const bucket = await catalog.createBucket(
        'restart-bucket',
        'us-east-1',
        'root',
      )
      await catalog.putObject(
        {
          bucketId: bucket.id,
          key: 'durable.txt',
          size: 7,
          etag: '321c3cf486ed509164edec1e1981fec8',
          contentType: 'text/plain',
          contentDisposition: null,
          contentEncoding: null,
          contentLanguage: null,
          cacheControl: null,
          expiresAt: null,
          metadata: { test: 'restart' },
        },
        [
          {
            sequence: 0,
            byteOffset: 0,
            size: 7,
            sha256:
              '239f59ed55e737c77147cf55ad0c1b030b6d7ee748a7426952f9b852d5a935e5',
            telegramChatId: '-1001',
            telegramMessageId: 42,
            telegramFileId: 'file-42',
            telegramFileUniqueId: 'unique-42',
          },
        ],
      )
      await connection.close()
      connection = null

      connection = createDatabase(directory)
      await connection.migrate()
      catalog = new Catalog(connection.db, 0)
      const reopened = await catalog.getObject(bucket.id, 'durable.txt')
      expect(reopened?.object.metadata).toEqual({ test: 'restart' })
      expect(reopened?.chunks[0]?.telegramFileId).toBe('file-42')

      await catalog.deleteObject(bucket.id, 'durable.txt')
      await connection.close()
      connection = null

      connection = createDatabase(directory)
      await connection.migrate()
      catalog = new Catalog(connection.db, 0)
      const queued = await catalog.listDueGarbage(
        new Date(Date.now() + 1000),
      )
      expect(queued.map((row) => row.telegramMessageId)).toContain(42)
    } finally {
      await connection?.close()
      await rm(directory, { recursive: true, force: true })
    }
  }, 30_000)
})
