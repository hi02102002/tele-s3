import { afterEach, describe, expect, it, vi } from 'vitest'
import { loadConfig } from '../src/config.js'
import { Logger } from '../src/logger.js'
import { TelegramBlobStore } from '../src/telegram/client.js'

describe('Telegram configuration and topic support', () => {
  const originalEnv = { ...process.env }

  afterEach(() => {
    process.env = { ...originalEnv }
    vi.restoreAllMocks()
  })

  it('parses TELEGRAM_TOPIC_ID into config.telegram.topicId when present', () => {
    const config = loadConfig({
      S3_ACCESS_KEY: 'test-access-key',
      S3_SECRET_KEY: 'test-secret-key-at-least-32-chars-long',
      TELEGRAM_BOT_TOKEN: '123456:fake-token',
      TELEGRAM_CHAT_ID: '-1001234567890',
      TELEGRAM_TOPIC_ID: '42',
    })

    expect(config.telegram.chatId).toBe('-1001234567890')
    expect(config.telegram.topicId).toBe(42)
  })

  it('leaves topicId undefined when TELEGRAM_TOPIC_ID is omitted', () => {
    const config = loadConfig({
      S3_ACCESS_KEY: 'test-access-key',
      S3_SECRET_KEY: 'test-secret-key-at-least-32-chars-long',
      TELEGRAM_BOT_TOKEN: '123456:fake-token',
      TELEGRAM_CHAT_ID: '-1001234567890',
    })

    expect(config.telegram.topicId).toBeUndefined()
  })

  it('sends message_thread_id when topicId is configured in TelegramBlobStore', async () => {
    let capturedBody: FormData | null = null

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input)
      if (url.endsWith('/sendDocument')) {
        capturedBody = init?.body as FormData
        return new Response(
          JSON.stringify({
            ok: true,
            result: {
              message_id: 101,
              chat: { id: -1001234567890 },
              document: {
                file_id: 'doc-file-id-101',
                file_unique_id: 'doc-unique-id-101',
                file_size: 10,
              },
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      throw new Error(`Unexpected fetch URL: ${url}`)
    })

    const logger = new Logger('error')
    const store = new TelegramBlobStore(
      {
        botToken: 'fake-token',
        chatId: '-1001234567890',
        topicId: 99,
        apiBaseUrl: 'https://api.telegram.org',
        fileBaseUrl: 'https://api.telegram.org',
        chunkSizeBytes: 1024 * 1024,
        uploadIntervalMs: 0,
        requestTimeoutMs: 5000,
        maxRetries: 1,
        deleteGraceMs: 60000,
        garbageCollectionIntervalMs: 30000,
      },
      logger,
    )

    const result = await store.upload(new Uint8Array([1, 2, 3]), 'test.bin')

    expect(result.telegramMessageId).toBe(101)
    expect(result.telegramFileId).toBe('doc-file-id-101')
    expect(capturedBody).toBeInstanceOf(FormData)
    expect((capturedBody as unknown as FormData).get('chat_id')).toBe('-1001234567890')
    expect((capturedBody as unknown as FormData).get('message_thread_id')).toBe('99')
  })

  it('does not send message_thread_id when topicId is undefined in TelegramBlobStore', async () => {
    let capturedBody: FormData | null = null

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input)
      if (url.endsWith('/sendDocument')) {
        capturedBody = init?.body as FormData
        return new Response(
          JSON.stringify({
            ok: true,
            result: {
              message_id: 102,
              chat: { id: -1001234567890 },
              document: {
                file_id: 'doc-file-id-102',
                file_unique_id: 'doc-unique-id-102',
                file_size: 10,
              },
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      throw new Error(`Unexpected fetch URL: ${url}`)
    })

    const logger = new Logger('error')
    const store = new TelegramBlobStore(
      {
        botToken: 'fake-token',
        chatId: '-1001234567890',
        apiBaseUrl: 'https://api.telegram.org',
        fileBaseUrl: 'https://api.telegram.org',
        chunkSizeBytes: 1024 * 1024,
        uploadIntervalMs: 0,
        requestTimeoutMs: 5000,
        maxRetries: 1,
        deleteGraceMs: 60000,
        garbageCollectionIntervalMs: 30000,
      },
      logger,
    )

    const result = await store.upload(new Uint8Array([1, 2, 3]), 'test.bin')

    expect(result.telegramMessageId).toBe(102)
    expect(capturedBody).toBeInstanceOf(FormData)
    expect((capturedBody as unknown as FormData).get('chat_id')).toBe('-1001234567890')
    expect((capturedBody as unknown as FormData).get('message_thread_id')).toBeNull()
  })
})
