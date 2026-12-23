import { sql } from "drizzle-orm"
import { z } from "zod"
import { DB, SCHEMA } from "@/db"
import { dashboard } from "@/idp/policies"
import { policy } from "@/trpc"

const amount = z.int().nonnegative()
const COUNTED = {
  projects: SCHEMA.WEB.projects,
  faqs: SCHEMA.WEB.faqs,
  documents: SCHEMA.WEB.webDocuments,
  labels: SCHEMA.COMMON.groupLabels,
}
const total = (table: (typeof COUNTED)[keyof typeof COUNTED]) => sql`(select count(*) from ${table})`.mapWith(Number)

/**
 * How much the website holds: what `web.projects.getAllProjects`, `web.faqs.getAllFaqs`, `web.documents.getAdminCatalog`
 * and `groups.labels.getAll` return, counted in one statement instead of loading the four lists.
 */
export const contentCounts = policy(dashboard("admin:access"))
  .output(z.object({ projects: amount, faqs: amount, documents: amount, labels: amount }))
  .query(async () => {
    const [counts] = await DB.select({
      projects: total(COUNTED.projects),
      faqs: total(COUNTED.faqs),
      documents: total(COUNTED.documents),
      labels: total(COUNTED.labels),
    }).from(sql`(values (1)) as one`)
    return counts
  })
