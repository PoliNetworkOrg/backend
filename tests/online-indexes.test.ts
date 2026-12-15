import { readFileSync } from "node:fs"
import { describe, expect, it } from "vitest"
import { ONLINE_INDEXES } from "@/db/online-indexes"

type JournalEntry = { idx: number; when: number; tag: string }
const journal: { entries: JournalEntry[] } = JSON.parse(
  readFileSync(new URL("../drizzle/meta/_journal.json", import.meta.url), "utf8")
)

// The pre-step builds what the registry says; the owning migration must create and adopt exactly that index, or a
// pre-built index would be refused (or, worse, a different one kept). The PostgreSQL fixture checks the definitions
// against pg_get_indexdef; this checks the wiring without a database.
describe("online index registry", () => {
  it.each(
    ONLINE_INDEXES.map((index) => [index.name, index] as const)
  )("%s is owned by a migration that adopts it", (_, index) => {
    const entry = journal.entries.find(({ tag }) => tag === index.migration)
    expect(entry, `${index.migration} is in the journal`).toBeDefined()
    const sql = readFileSync(new URL(`../drizzle/${index.migration}.sql`, import.meta.url), "utf8")
    // The definition the migration accepts as pre-built, as pg_get_indexdef prints it.
    expect(sql).toContain(`'CREATE INDEX ${index.name} ON %I.${index.table} USING ${index.using}'`)
    // It refuses an invalid build instead of adopting it, and never builds concurrently inside the batch.
    expect(sql).toMatch(/indisvalid AND existing\.indisready/)
    expect(sql).not.toMatch(/^\s*CREATE INDEX CONCURRENTLY/m)
  })

  it("names each index once", () => {
    const names = ONLINE_INDEXES.map(({ name }) => name)
    expect(new Set(names).size).toBe(names.length)
  })
})
