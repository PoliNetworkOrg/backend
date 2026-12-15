import assert from "node:assert/strict"
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { SQL } from "bun"
import { drizzle } from "drizzle-orm/bun-sql"
import { migrate } from "drizzle-orm/bun-sql/migrator"

// Disposable databases on the integration server, with the fixed test credentials used in CI.
const config = { hostname: "127.0.0.1", port: Number(process.env.SEED_TEST_DB_PORT), username: "seed_test" }
const password = "seed_test"

export type MigrationDatabase = {
  name: string
  sql: SQL
  /** The database's connection settings, for the migration runner (src/db/migrator.ts). */
  connection: { host: string; port: number; user: string; password: string; database: string }
  /** A copy of `drizzle/` whose journal stops before `tag`: the previous release's migrations. */
  folderBefore: (tag: string) => Promise<string>
  /** Applies the migrations before `tag`, as a database still on the previous release has them. */
  migrateBefore: (tag: string) => Promise<void>
  /** Applies every migration in `drizzle/`. */
  migrateAll: () => Promise<void>
}

/** Runs `body` against a fresh database, dropped afterwards. */
export async function withMigrationDatabase<T>(label: string, body: (db: MigrationDatabase) => Promise<T>) {
  const name = `${label}_${process.pid}_${Math.random().toString(36).slice(2, 8)}`
  const admin = new SQL({ ...config, password, database: "postgres" })
  await admin.unsafe(`CREATE DATABASE ${name}`)
  const sql = new SQL({ ...config, password, database: name })
  const folders: string[] = []
  const migrateFrom = async (folder: string) => {
    const db = drizzle({ connection: { ...config, password, database: name, user: config.username } })
    try {
      await migrate(db, { migrationsFolder: folder })
    } finally {
      await db.$client.close()
    }
  }
  const folderBefore = async (tag: string) => {
    const folder = await mkdtemp(join(tmpdir(), `${label}-migrations-`))
    folders.push(folder)
    await cp("drizzle", folder, { recursive: true })
    const journalPath = join(folder, "meta", "_journal.json")
    const journal = JSON.parse(await readFile(journalPath, "utf8"))
    const at = journal.entries.findIndex((entry: { tag: string }) => entry.tag === tag)
    assert.ok(at > 0, `${tag} is in the journal`)
    await writeFile(journalPath, JSON.stringify({ ...journal, entries: journal.entries.slice(0, at) }))
    return folder
  }
  try {
    return await body({
      name,
      sql,
      connection: { host: config.hostname, port: config.port, user: config.username, password, database: name },
      folderBefore,
      migrateAll: () => migrateFrom("drizzle"),
      migrateBefore: async (tag) => migrateFrom(await folderBefore(tag)),
    })
  } finally {
    try {
      await sql.close()
      await admin.unsafe(`DROP DATABASE ${name} WITH (FORCE)`)
    } finally {
      await Promise.all([admin.close(), ...folders.map((folder) => rm(folder, { recursive: true, force: true }))])
    }
  }
}

/** The message of the error `promise` rejects with, or fails if it resolves. */
export async function rejection(promise: Promise<unknown>): Promise<string> {
  try {
    await promise
  } catch (error) {
    const cause = (error as { cause?: unknown }).cause
    return [String((error as Error).message), cause instanceof Error ? cause.message : ""].join(" ")
  }
  assert.fail("expected a rejection")
}
