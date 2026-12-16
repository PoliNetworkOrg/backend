import { eq, sql } from "drizzle-orm"
import type { DB } from "@/db"
import { projectSettings } from "@/db/schema/web/project-portal"
import { type ProjectSupportContacts, projectSupportContactsSchema } from "./contract"
import type { SupportContactStore } from "./service"

const KEY = "supportContacts"
/** Held shared by claims naming a contact and exclusively by `replace`, until their transactions end. */
const lock = (mode: "shared" | "exclusive") =>
  mode === "shared"
    ? sql`select pg_advisory_xact_lock_shared(hashtext('web_project_settings'), hashtext(${KEY}))`
    : sql`select pg_advisory_xact_lock(hashtext('web_project_settings'), hashtext(${KEY}))`
const EMPTY: ProjectSupportContacts = { emails: [], whatsapp: [] }

/** The projects' Recapiti, empty until the IT Lead sets them; apart from the associations' ones. */
export function createProjectSupportContactStore(db: typeof DB): SupportContactStore {
  const read = async (tx: Pick<typeof DB, "select">) => {
    const [row] = await tx
      .select({ value: projectSettings.value })
      .from(projectSettings)
      .where(eq(projectSettings.key, KEY))
    return row ? projectSupportContactsSchema.parse(row.value) : EMPTY
  }
  return {
    get: () => read(db),
    getShared: async (tx) => {
      await tx.execute(lock("shared"))
      return read(tx)
    },
    replace: (value, actor) =>
      db.transaction(async (tx) => {
        // The row may not exist yet: lock the key, so the previous value is the one this write replaces.
        await tx.execute(lock("exclusive"))
        const before = await read(tx)
        const updatedAt = new Date()
        await tx
          .insert(projectSettings)
          .values({ key: KEY, value, updatedBy: actor, updatedAt })
          .onConflictDoUpdate({ target: projectSettings.key, set: { value, updatedBy: actor, updatedAt } })
        return { before, after: value }
      }),
  }
}

/** In memory, for tests and previews. */
export function memoryProjectSupportContacts(initial: ProjectSupportContacts = EMPTY): SupportContactStore {
  let value = initial
  return {
    get: async () => value,
    getShared: async () => value,
    replace: async (next) => {
      const before = value
      value = next
      return { before, after: next }
    },
  }
}
