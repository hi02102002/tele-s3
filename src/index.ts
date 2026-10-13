import 'dotenv/config'

import { serve } from '@hono/node-server'

import { loadConfig } from './config.js'
import { createDatabase } from './db/client.js'
import { Logger } from './logger.js'
import { createS3App } from './s3/app.js'
import { Catalog } from './storage/catalog.js'
import { GarbageCollector } from './storage/garbage-collector.js'
import { ObjectService } from './storage/object-service.js'
import { TelegramBlobStore } from './telegram/client.js'

async function main(): Promise<void> {
  const config = loadConfig()
  const logger = new Logger(config.logLevel)
  const connection = createDatabase(
    config.databasePath,
    config.databaseUrl,
    config.databaseSslMode,
  )

  await connection.migrate()
  const catalog = new Catalog(connection.db, config.telegram.deleteGraceMs)
  await catalog.bootstrapAccessKey(config.s3.accessKey, config.s3.secretKey)

  const telegram = new TelegramBlobStore(config.telegram, logger)
  const objects = new ObjectService(
    catalog,
    telegram,
    config.telegram.chunkSizeBytes,
  )
  const garbageCollector = new GarbageCollector(
    catalog,
    telegram,
    (fileId) => objects.isFileInUse(fileId),
    logger,
    config.telegram.garbageCollectionIntervalMs,
  )
  if (config.isVercel) {
    // Vercel containers scale to zero, so durable cleanup is driven by the
    // protected cron route instead of an in-process interval.
    void garbageCollector.runOnce()
  } else {
    garbageCollector.start()
  }
  const app = createS3App({
    config,
    catalog,
    objects,
    logger,
    garbageCollector,
  })

  const server = serve({
    fetch: app.fetch,
    hostname: config.host,
    port: config.port,
  })
  logger.info('TeleS3 server started', {
    host: config.host,
    port: config.port,
    region: config.s3.region,
    database: connection.provider,
  })

  let shuttingDown = false
  const shutdown = (signal: string): void => {
    if (shuttingDown) {
      return
    }
    shuttingDown = true
    logger.info('Shutting down TeleS3', { signal })
    server.close(async (error) => {
      try {
        await garbageCollector.stop()
        await connection.close()
      } catch (closeError) {
        logger.error('Failed to close database', {
          error: closeError instanceof Error ? closeError.message : String(closeError),
        })
      }
      if (error !== undefined) {
        logger.error('HTTP server shutdown failed', { error: error.message })
        process.exitCode = 1
      }
    })
  }

  process.on('SIGINT', () => shutdown('SIGINT'))
  process.on('SIGTERM', () => shutdown('SIGTERM'))
}

main().catch((error: unknown) => {
  console.error(
    JSON.stringify({
      time: new Date().toISOString(),
      level: 'error',
      message: 'TeleS3 failed to start',
      error: error instanceof Error ? error.message : String(error),
      causes: errorCauses(error),
      stack: error instanceof Error ? error.stack : undefined,
    }),
  )
  process.exitCode = 1
})

/** Drizzle wraps driver errors; the underlying reason lives in `cause`. */
function errorCauses(error: unknown): string[] {
  const causes: string[] = []
  let current = error instanceof Error ? error.cause : undefined
  while (current !== undefined && causes.length < 5) {
    causes.push(current instanceof Error ? current.message : String(current))
    current = current instanceof Error ? current.cause : undefined
  }
  return causes
}
