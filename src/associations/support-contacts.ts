import { eq } from "drizzle-orm"
import type { DB } from "@/db"
import { associationSettings } from "@/db/schema/web/association-portal"
import { supportContactsSchema } from "./contract"
import type { SupportContactStore } from "./router"

const KEY = "supportContacts"

/** PoliNetwork's support contacts, empty until the Direttivo sets them. */
export function createSupportContactStore(db: typeof DB): SupportContactStore {
  return {
    async get() {
      const [row] = await db
        .select({ value: associationSettings.value })
        .from(associationSettings)
        .where(eq(associationSettings.key, KEY))
      return row ? supportContactsSchema.parse(row.value) : { emails: [], whatsapp: [] }
    },
    async set(value, actor) {
      const updatedAt = new Date()
      await db
        .insert(associationSettings)
        .values({ key: KEY, value, updatedBy: actor, updatedAt })
        .onConflictDoUpdate({ target: associationSettings.key, set: { value, updatedBy: actor, updatedAt } })
    },
  }
}
