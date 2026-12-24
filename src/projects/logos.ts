import { eq, or, sql } from "drizzle-orm"
import type { DB } from "@/db"
import { projectRequests } from "@/db/schema/web/project-portal"
import { projects } from "@/db/schema/web/projects"
import { logger } from "@/logger"

/**
 * Deletes owner-uploaded logos no project and no request names any more: one replaced in a draft, or that of a request
 * closed without approval. Only a URL `isUpload` recognizes is ever deleted, and only a request's own upload can be one
 * that no project names (the service accepts no other new logo). Run once the change is saved; a failure, of the storage
 * or of the database, is logged, never reported.
 */
export function logoDiscarder(
  db: Pick<typeof DB, "select">,
  isUpload: (url: string) => boolean,
  remove: (url: string) => Promise<void>
) {
  return async (urls: readonly (string | null | undefined)[]) => {
    for (const url of new Set(urls)) {
      if (!url || !isUpload(url)) continue
      const named = or(
        sql`${projectRequests.content}->>'logo' = ${url}`,
        sql`${projectRequests.base}->>'logo' = ${url}`
      )
      try {
        const [[project], [request]] = await Promise.all([
          db.select({ id: projects.id }).from(projects).where(eq(projects.logo, url)).limit(1),
          db.select({ id: projectRequests.id }).from(projectRequests).where(named).limit(1),
        ])
        if (!project && !request) await remove(url)
      } catch (err) {
        logger.error({ err, file: url }, "[projects] could not delete a logo")
      }
    }
  }
}
