import { fileURLToPath } from 'node:url'

import { PGlite } from '@electric-sql/pglite'
import { drizzle, type PgliteDatabase } from 'drizzle-orm/pglite'
import { migrate } from 'drizzle-orm/pglite/migrator'

import * as schema from './schema.js'

export type Database = PgliteDatabase<typeof schema>

export type DatabaseConnection = {
  client: PGlite
  db: Database
  migrate: () => Promise<void>
  close: () => Promise<void>
}

export function createDatabase(dataDir: string): DatabaseConnection {
  const client = new PGlite(dataDir)
  const db = drizzle({ client, schema })

  return {
    client,
    db,
    migrate: async () => {
      await migrate(db, {
        migrationsFolder: fileURLToPath(
          new URL('../../drizzle', import.meta.url),
        ),
      })
    },
    close: async () => {
      await client.close()
    },
  }
}
