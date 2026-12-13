import { existsSync, readFileSync } from "node:fs"
import { describe, expect, it } from "vitest"

// Drizzle's migrator applies a migration only if its journal `when` is later than the `created_at` of the newest
// migration the database already ran (drizzle-orm/pg-core/dialect.js, migrate()). A migration renumbered on rebase
// that keeps its old `when` passes CI, where a fresh database runs everything, and is skipped in production.
const FIX =
  "Delete the migration's .sql file, its snapshot in drizzle/meta and its journal entry, then run " +
  "`bun db:generate --name <name>` again (custom data migrations: `bun db:generate --custom --name <name>`), " +
  "so it gets a fresh `when`. Keep any SQL you wrote by hand and copy it back: a custom migration starts empty."

type JournalEntry = { idx: number; when: number; tag: string }

const journal: { entries: JournalEntry[] } = JSON.parse(
  readFileSync(new URL("../drizzle/meta/_journal.json", import.meta.url), "utf8")
)

describe("drizzle migration journal", () => {
  it("numbers the migrations 0..n-1 in order, and each tag starts with its number", () => {
    const problems = journal.entries.flatMap((entry, position) => {
      const prefix = `${String(position).padStart(4, "0")}_`
      if (entry.idx === position && entry.tag.startsWith(prefix)) return []
      return [`entry ${position} (${entry.tag}) has idx ${entry.idx}; expected idx ${position} and a "${prefix}" tag.`]
    })
    expect(problems, FIX).toEqual([])
  })

  it("gives every migration a later `when` than the one before it", () => {
    const problems = journal.entries.flatMap((entry, position) => {
      const previous = journal.entries[position - 1]
      if (!previous || entry.when > previous.when) return []
      return [
        `${entry.tag} has when ${entry.when}, not later than ${previous.tag} (${previous.when}): ` +
          "production would skip it.",
      ]
    })
    expect(problems, FIX).toEqual([])
  })

  it("has a .sql file for every journal entry", () => {
    const missing = journal.entries
      .map((entry) => `drizzle/${entry.tag}.sql`)
      .filter((file) => !existsSync(new URL(`../${file}`, import.meta.url)))
    expect(missing, FIX).toEqual([])
  })
})
