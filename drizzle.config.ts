import 'dotenv/config'

import { defineConfig } from 'drizzle-kit'

const databaseUrl = process.env.DATABASE_URL

export default defineConfig({
  dialect: 'postgresql',
  schema: './src/db/schema.ts',
  out: './drizzle',
  ...(databaseUrl === undefined
    ? {
        driver: 'pglite' as const,
        dbCredentials: {
          url: process.env.DATABASE_PATH ?? './data/pglite',
        },
      }
    : {
        dbCredentials: {
          url: databaseUrl,
        },
      }),
  strict: true,
  verbose: true,
})
