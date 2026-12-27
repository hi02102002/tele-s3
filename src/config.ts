import { z } from 'zod'

const MIB = 1024 * 1024

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  HOST: z.string().default('0.0.0.0'),
  PORT: z.coerce.number().int().min(1).max(65_535).default(3000),
  CRON_SECRET: z.string().min(16).optional(),
  DATABASE_SSL: z.enum(['require', 'prefer', 'disable']).default('require'),
  DATABASE_URL: z.string().min(1).optional(),
  DATABASE_PATH: z.string().min(1).default('./data/pglite'),
  S3_REGION: z.string().min(1).default('us-east-1'),
  S3_ACCESS_KEY: z.string().min(3).max(128),
  S3_SECRET_KEY: z.string().min(16),
  S3_DOMAIN: z.string().min(1).optional(),
  // Comma-separated browser origins allowed to call the API, or * for any. Empty turns CORS off.
  CORS_ALLOWED_ORIGINS: z.string().default(''),
  // Browser POST uploads are read into memory, so they get a ceiling of their own.
  POST_OBJECT_MAX_BYTES: z.coerce
    .number()
    .int()
    .min(1024)
    .default(100 * MIB),
  TELEGRAM_BOT_TOKEN: z.string().min(1),
  TELEGRAM_CHAT_ID: z.string().min(1),
  TELEGRAM_TOPIC_ID: z.coerce.number().int().positive().optional(),
  TELEGRAM_API_BASE_URL: z.url().default('https://api.telegram.org'),
  TELEGRAM_FILE_BASE_URL: z.url().default('https://api.telegram.org'),
  TELEGRAM_CHUNK_SIZE_BYTES: z.coerce
    .number()
    .int()
    .min(1024)
    .max(19 * MIB)
    .default(19 * MIB),
  TELEGRAM_UPLOAD_INTERVAL_MS: z.coerce.number().int().min(0).default(1100),
  TELEGRAM_REQUEST_TIMEOUT_MS: z.coerce.number().int().min(1000).default(120_000),
  TELEGRAM_MAX_RETRIES: z.coerce.number().int().min(0).max(10).default(5),
  TELEGRAM_DELETE_GRACE_MS: z.coerce
    .number()
    .int()
    .min(60_000)
    .max(24 * 60 * 60 * 1000)
    .default(60 * 60 * 1000),
  TELEGRAM_GC_INTERVAL_MS: z.coerce.number().int().min(1000).default(30_000),
  LOG_LEVEL: z.enum(['debug', 'info', 'warn', 'error']).default('info'),
  VERCEL: z.string().optional(),
})

export type AppConfig = {
  nodeEnv: 'development' | 'test' | 'production'
  host: string
  port: number
  cronSecret?: string
  databasePath: string
  databaseSslMode: 'require' | 'prefer' | 'disable'
  databaseUrl?: string
  isVercel: boolean
  s3: {
    region: string
    accessKey: string
    secretKey: string
    domain?: string
    corsAllowedOrigins: string[]
    postObjectMaxBytes: number
  }
  telegram: {
    botToken: string
    chatId: string
    topicId?: number
    apiBaseUrl: string
    fileBaseUrl: string
    chunkSizeBytes: number
    uploadIntervalMs: number
    requestTimeoutMs: number
    maxRetries: number
    deleteGraceMs: number
    garbageCollectionIntervalMs: number
  }
  logLevel: 'debug' | 'info' | 'warn' | 'error'
}

export function loadConfig(source: NodeJS.ProcessEnv = process.env): AppConfig {
  const parsed = envSchema.safeParse(source)

  if (!parsed.success) {
    const details = parsed.error.issues
      .map((issue) => `${issue.path.join('.')}: ${issue.message}`)
      .join('\n')
    throw new Error(`Invalid configuration:\n${details}`)
  }

  const env = parsed.data

  if (env.VERCEL && !env.DATABASE_URL) {
    throw new Error(
      'DATABASE_URL is required on Vercel. Connect a Nile database to the project.',
    )
  }

  if (env.VERCEL && !env.CRON_SECRET) {
    throw new Error(
      'CRON_SECRET (at least 16 characters) is required on Vercel.',
    )
  }

  return {
    nodeEnv: env.NODE_ENV,
    host: env.HOST,
    port: env.PORT,
    ...(env.CRON_SECRET === undefined
      ? {}
      : { cronSecret: env.CRON_SECRET }),
    databasePath: env.DATABASE_PATH,
    databaseSslMode: env.DATABASE_SSL,
    ...(env.DATABASE_URL === undefined
      ? {}
      : { databaseUrl: env.DATABASE_URL }),
    isVercel: env.VERCEL !== undefined,
    s3: {
      region: env.S3_REGION,
      accessKey: env.S3_ACCESS_KEY,
      secretKey: env.S3_SECRET_KEY,
      ...(env.S3_DOMAIN === undefined ? {} : { domain: env.S3_DOMAIN }),
      corsAllowedOrigins: env.CORS_ALLOWED_ORIGINS.split(',')
        .map((origin) => stripTrailingSlash(origin.trim()))
        .filter((origin) => origin.length > 0),
      postObjectMaxBytes: env.POST_OBJECT_MAX_BYTES,
    },
    telegram: {
      botToken: env.TELEGRAM_BOT_TOKEN,
      chatId: env.TELEGRAM_CHAT_ID,
      ...(env.TELEGRAM_TOPIC_ID === undefined
        ? {}
        : { topicId: env.TELEGRAM_TOPIC_ID }),
      apiBaseUrl: stripTrailingSlash(env.TELEGRAM_API_BASE_URL),
      fileBaseUrl: stripTrailingSlash(env.TELEGRAM_FILE_BASE_URL),
      chunkSizeBytes: env.TELEGRAM_CHUNK_SIZE_BYTES,
      uploadIntervalMs: env.TELEGRAM_UPLOAD_INTERVAL_MS,
      requestTimeoutMs: env.TELEGRAM_REQUEST_TIMEOUT_MS,
      maxRetries: env.TELEGRAM_MAX_RETRIES,
      deleteGraceMs: env.TELEGRAM_DELETE_GRACE_MS,
      garbageCollectionIntervalMs: env.TELEGRAM_GC_INTERVAL_MS,
    },
    logLevel: env.LOG_LEVEL,
  }
}

function stripTrailingSlash(value: string): string {
  return value.replace(/\/+$/, '')
}
