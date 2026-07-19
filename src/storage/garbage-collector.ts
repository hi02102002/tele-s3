import type { Logger } from '../logger.js'
import type { BlobStore } from '../telegram/blob-store.js'
import type { Catalog } from './catalog.js'

export class GarbageCollector {
  private timer: NodeJS.Timeout | null = null
  private activeRun: Promise<void> | null = null

  constructor(
    private readonly catalog: Catalog,
    private readonly blobs: BlobStore,
    private readonly isFileInUse: (fileId: string) => boolean,
    private readonly logger: Logger,
    private readonly intervalMs: number,
  ) { }

  start(): void {
    if (this.timer !== null) {
      return
    }
    void this.runOnce()
    this.timer = setInterval(() => void this.runOnce(), this.intervalMs)
    this.timer.unref()
  }

  async stop(): Promise<void> {
    if (this.timer !== null) {
      clearInterval(this.timer)
      this.timer = null
    }
    await this.activeRun
  }

  async runOnce(): Promise<void> {
    if (this.activeRun !== null) {
      await this.activeRun
      return
    }
    this.activeRun = this.collect().finally(() => {
      this.activeRun = null
    })
    await this.activeRun
  }

  private async collect(): Promise<void> {
    let rows: Awaited<ReturnType<Catalog['listDueGarbage']>>
    try {
      rows = await this.catalog.listDueGarbage(new Date())
    } catch (error) {
      this.logger.error('Failed to read the Telegram garbage queue', {
        error: errorMessage(error),
      })
      return
    }

    for (const row of rows) {
      if (this.isFileInUse(row.telegramFileId)) {
        try {
          const now = new Date()
          await this.catalog.postponeGarbage(
            row.id,
            new Date(now.getTime() + Math.max(this.intervalMs, 1)),
            now,
          )
        } catch (error) {
          this.logger.error('Failed to postpone in-use Telegram garbage', {
            queueId: row.id,
            error: errorMessage(error),
          })
        }
        continue
      }
      try {
        await this.blobs.delete(row.telegramChatId, row.telegramMessageId)
        await this.catalog.completeGarbage(row.id)
      } catch (error) {
        this.logger.warn('Telegram garbage collection failed', {
          queueId: row.id,
          chatId: row.telegramChatId,
          messageId: row.telegramMessageId,
          attempt: row.attempts + 1,
          error: errorMessage(error),
        })
        try {
          await this.catalog.deferGarbage(row, errorMessage(error))
        } catch (databaseError) {
          this.logger.error('Failed to defer a Telegram garbage queue item', {
            queueId: row.id,
            error: errorMessage(databaseError),
          })
        }
      }
    }
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
