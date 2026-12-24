import { eq, sql } from "drizzle-orm"
import type { DB } from "@/db"
import { associationSettings } from "@/db/schema/web/association-portal"
import { type SupportContacts, supportContactsSchema } from "./contract"
import type { SupportContactStore } from "./router"

const KEY = "supportContacts"
const EMPTY: SupportContacts = { emails: [], whatsapp: [] }

/** PoliNetwork's support contacts, empty until the Direttivo sets them. */
export function createSupportContactStore(db: typeof DB): SupportContactStore {
  const read = async (tx: Pick<typeof DB, "select">) => {
    const [row] = await tx
      .select({ value: associationSettings.value })
      .from(associationSettings)
      .where(eq(associationSettings.key, KEY))
    return row ? supportContactsSchema.parse(row.value) : EMPTY
  }
  return {
    get: () => read(db),
    replace: (value, actor) =>
      db.transaction(async (tx) => {
        // The row may not exist yet: lock the key, so the previous value is the one this write replaces.
        await tx.execute(sql`select pg_advisory_xact_lock(hashtext('web_association_settings'), hashtext(${KEY}))`)
        const before = await read(tx)
        const updatedAt = new Date()
        await tx
          .insert(associationSettings)
          .values({ key: KEY, value, updatedBy: actor, updatedAt })
          .onConflictDoUpdate({ target: associationSettings.key, set: { value, updatedBy: actor, updatedAt } })
        return { before, after: value }
      }),
  }
}
