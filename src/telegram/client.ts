import type { AppConfig } from '../config.js'
import type { Logger } from '../logger.js'
import type { BlobStore, UploadedBlob } from './blob-store.js'

type TelegramEnvelope<T> =
  | { ok: true; result: T }
  | {
      ok: false
      error_code: number
      description: string
      parameters?: { retry_after?: number }
    }

type TelegramMessage = {
  message_id: number
  chat: { id: number | string }
  document?: {
    file_id: string
    file_unique_id: string
    file_size?: number
  }
}

type TelegramFile = {
  file_id: string
  file_unique_id: string
  file_size?: number
  file_path?: string
}

type FileCacheEntry = {
  path: string
  expiresAt: number
}

class TelegramApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly retryAfterSeconds?: number,
  ) {
    super(message)
    this.name = 'TelegramApiError'
  }
}

export class TelegramBlobStore implements BlobStore {
  private readonly config: AppConfig['telegram']
  private readonly fileCache = new Map<string, FileCacheEntry>()
  private uploadQueue: Promise<void> = Promise.resolve()
  private lastUploadAt = 0

  constructor(config: AppConfig['telegram'], private readonly logger: Logger) {
    this.config = config
  }

  upload(data: Uint8Array, filename: string): Promise<UploadedBlob> {
    const operation = this.uploadQueue.then(async () => {
      const delay = this.config.uploadIntervalMs - (Date.now() - this.lastUploadAt)
      if (delay > 0) {
        await sleep(delay)
      }
      try {
        return await this.withRetry('sendDocument', async () => {
          const body = new FormData()
          body.set('chat_id', this.config.chatId)
          if (this.config.topicId !== undefined) {
            body.set('message_thread_id', String(this.config.topicId))
          }
          body.set('disable_notification', 'true')
          const uploadBytes = new Uint8Array(data.byteLength)
          uploadBytes.set(data)
          body.set('document', new Blob([uploadBytes.buffer]), sanitizeFilename(filename))
          return this.call<TelegramMessage>('sendDocument', body)
        })
      } finally {
        this.lastUploadAt = Date.now()
      }
    })

    this.uploadQueue = operation.then(
      () => undefined,
      () => undefined,
    )

    return operation.then((message) => {
      if (message.document === undefined) {
        throw new Error('Telegram sendDocument response did not contain a document')
      }
      return {
        telegramChatId: String(message.chat.id),
        telegramMessageId: message.message_id,
        telegramFileId: message.document.file_id,
        telegramFileUniqueId: message.document.file_unique_id,
      }
    })
  }

  async download(fileId: string, range?: { start: number; end: number }): Promise<Uint8Array> {
    return this.withRetry('downloadFile', async () => {
      let filePath = await this.getFilePath(fileId)
      let response = await this.fetchFile(filePath, range)

      if (response.status === 404) {
        this.fileCache.delete(fileId)
        filePath = await this.getFilePath(fileId)
        response = await this.fetchFile(filePath, range)
      }
      if (!response.ok) {
        throw new TelegramApiError(
          response.status,
          `Telegram file download failed with HTTP ${response.status}`,
        )
      }

      const bytes = new Uint8Array(await response.arrayBuffer())
      if (range === undefined || response.status === 206) {
        return bytes
      }

      return bytes.subarray(range.start, range.end + 1)
    })
  }

  async delete(chatId: string, messageId: number): Promise<void> {
    try {
      await this.withRetry('deleteMessage', () =>
        this.call<boolean>(
          'deleteMessage',
          JSON.stringify({
            chat_id: chatId,
            message_id: messageId,
          }),
          { 'content-type': 'application/json' },
        ),
      )
    } catch (error) {
      if (
        error instanceof TelegramApiError &&
        error.status === 400 &&
        /message to delete not found/i.test(error.message)
      ) {
        return
      }
      throw error
    }
  }

  private async getFilePath(fileId: string): Promise<string> {
    const cached = this.fileCache.get(fileId)
    if (cached !== undefined && cached.expiresAt > Date.now()) {
      return cached.path
    }

    const file = await this.withRetry('getFile', () =>
      this.call<TelegramFile>(
        'getFile',
        JSON.stringify({ file_id: fileId }),
        { 'content-type': 'application/json' },
      ),
    )
    if (file.file_path === undefined) {
      throw new Error('Telegram getFile response did not contain file_path')
    }

    this.fileCache.set(fileId, {
      path: file.file_path,
      expiresAt: Date.now() + 50 * 60 * 1000,
    })
    return file.file_path
  }

  private fetchFile(
    filePath: string,
    range?: { start: number; end: number },
  ): Promise<Response> {
    const headers = new Headers()
    if (range !== undefined) {
      headers.set('range', `bytes=${range.start}-${range.end}`)
    }

    return fetch(
      `${this.config.fileBaseUrl}/file/bot${this.config.botToken}/${encodeFilePath(filePath)}`,
      {
        headers,
        signal: AbortSignal.timeout(this.config.requestTimeoutMs),
      },
    )
  }

  private async call<T>(
    method: string,
    body: BodyInit,
    headers?: HeadersInit,
  ): Promise<T> {
    const response = await fetch(
      `${this.config.apiBaseUrl}/bot${this.config.botToken}/${method}`,
      {
        method: 'POST',
        ...(headers === undefined ? {} : { headers }),
        body,
        signal: AbortSignal.timeout(this.config.requestTimeoutMs),
      },
    )

    let envelope: TelegramEnvelope<T>
    try {
      envelope = (await response.json()) as TelegramEnvelope<T>
    } catch {
      throw new TelegramApiError(response.status, `Telegram ${method} returned invalid JSON`)
    }

    if (!response.ok || !envelope.ok) {
      const failure = envelope.ok
        ? { description: `HTTP ${response.status}`, parameters: undefined }
        : envelope
      throw new TelegramApiError(
        envelope.ok ? response.status : envelope.error_code,
        `Telegram ${method} failed: ${failure.description}`,
        failure.parameters?.retry_after,
      )
    }
    return envelope.result
  }

  private async withRetry<T>(operation: string, run: () => Promise<T>): Promise<T> {
    let attempt = 0
    while (true) {
      try {
        return await run()
      } catch (error) {
        const retryable =
          error instanceof TelegramApiError
            ? error.status === 429 || error.status >= 500
            : error instanceof TypeError || error instanceof DOMException
        if (!retryable || attempt >= this.config.maxRetries) {
          throw error
        }

        const retryAfter =
          error instanceof TelegramApiError ? error.retryAfterSeconds : undefined
        const delayMs =
          retryAfter === undefined
            ? Math.min(30_000, 500 * 2 ** attempt + Math.floor(Math.random() * 250))
            : retryAfter * 1000
        this.logger.warn('Retrying Telegram request', {
          operation,
          attempt: attempt + 1,
          delayMs,
          error: errorMessage(error),
        })
        await sleep(delayMs)
        attempt += 1
      }
    }
  }
}

function sanitizeFilename(value: string): string {
  const cleaned = value.replace(/[^a-zA-Z0-9._-]/g, '_').slice(-96)
  return cleaned.length === 0 ? 'chunk.bin' : cleaned
}

function encodeFilePath(path: string): string {
  return path
    .split('/')
    .map((segment) => encodeURIComponent(segment))
    .join('/')
}

function sleep(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds))
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
