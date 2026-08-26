import { mkdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

import { PGlite } from '@electric-sql/pglite'
import { drizzle, type PgliteDatabase } from 'drizzle-orm/pglite'
import { migrate as migratePglite } from 'drizzle-orm/pglite/migrator'
import { drizzle as drizzlePostgres } from 'drizzle-orm/postgres-js'
import { migrate as migratePostgres } from 'drizzle-orm/postgres-js/migrator'
import postgres from 'postgres'

import * as schema from './schema.js'

export type Database = PgliteDatabase<typeof schema>
export type DatabaseProvider = 'pglite' | 'postgresql'

export type DatabaseConnection = {
  db: Database
  provider: DatabaseProvider
  migrate: () => Promise<void>
  close: () => Promise<void>
}

export function createDatabase(
  dataDir: string,
  databaseUrl?: string,
  sslMode: 'require' | 'prefer' | 'disable' = 'require',
): DatabaseConnection {
  const migrationsFolder = fileURLToPath(
    new URL('../../drizzle', import.meta.url),
  )

  if (databaseUrl) {
    const client = postgres(databaseUrl, {
      connect_timeout: 15,
      idle_timeout: 20,
      max: 5,
      prepare: false,
      ssl: sslMode === 'disable' ? false : sslMode,
    })
    const postgresDb = drizzlePostgres({ client, schema })

    return {
      db: postgresDb as unknown as Database,
      provider: 'postgresql',
      migrate: async () => {
        await migratePostgres(postgresDb, { migrationsFolder })
      },
      close: async () => {
        await client.end({ timeout: 5 })
      },
    }
  }

  if (!dataDir.startsWith('memory://')) {
    mkdirSync(dataDir, { recursive: true })
  }

  const client = new PGlite(dataDir)
  const db = drizzle({ client, schema })

  return {
    db,
    provider: 'pglite',
    migrate: async () => {
      await migratePglite(db, { migrationsFolder })
    },
    close: async () => {
      await client.close()
    },
  }
}
