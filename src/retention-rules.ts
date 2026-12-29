import { and, lt, type SQL, sql } from "drizzle-orm"
import type { AnyPgColumn } from "drizzle-orm/pg-core"
import { POST_IMAGES_RETENTION_DAYS, REGULATIONS_COMPILE_RETENTION_DAYS, TG_USERS_RETENTION_DAYS } from "./constants"
import { compileRefs, compiles, draftCompiles } from "./db/schema/regulations"
import { auditLog } from "./db/schema/tg/audit-log"
import { grants } from "./db/schema/tg/grants"
import { users } from "./db/schema/tg/users"
import { postImages, posts, postVersions } from "./db/schema/web/posts"

/**
 * What the cleanups behind a switch delete, shared by the cleanups (`./retention.ts`) and by the counts shown before one
 * is turned on (`./switches/deletions.ts`), so that the two can't differ.
 */

const daysBefore = (now: Date, days: number) => {
  const cutoff = new Date(now)
  cutoff.setDate(cutoff.getDate() - days)
  return cutoff
}

/**
 * The rows of `tg_users` that `cleanTelegramUsers` deletes; it says why the others stay. `keeps` is which of the
 * moderation records keep the profiles they name.
 */
export const unseenProfiles = (now: Date, keeps: SQL = sql`true`): SQL =>
  sql`coalesce(${users.updatedAt}, ${users.createdAt}) < ${daysBefore(now, TG_USERS_RETENTION_DAYS).toISOString()}
    and not exists (select 1 from ${auditLog} where ${auditLog.targetId} = ${users.userId} and ${keeps})
    and not exists (select 1 from ${auditLog} where ${auditLog.actorTgId} = ${users.userId} and ${keeps})
    and not exists (
      select 1 from ${grants} where ${grants.telegramUserId} = ${users.userId}
        and ${grants.validUntil} > ${now.toISOString()} and ${grants.interruptedAt} is null
    )`

/** A preview compile, a draft's reference to one, or a PDF last used before this is unused. */
export const compilesCutoff = (now: Date) => daysBefore(now, REGULATIONS_COMPILE_RETENTION_DAYS)

/** No draft shows `hash` now: it is neither a draft's current compile nor its last good one. */
const noDraftShows = (hash: AnyPgColumn) =>
  sql`not exists (select 1 from ${draftCompiles} where ${draftCompiles.hash} = ${hash} or ${draftCompiles.lastGoodHash} = ${hash})`

/** The drafts' references that `cleanRegulationsCompiles` deletes first. */
export const unusedCompileRefs = (now: Date) =>
  and(lt(compileRefs.createdAt, compilesCutoff(now)), noDraftShows(compileRefs.hash))

/** The compiles that `cleanRegulationsCompiles` deletes next: `keeps` is which of the references left keep theirs. */
export const unusedCompiles = (now: Date, keeps: SQL = sql`true`): SQL =>
  sql`${compiles.createdAt} < ${compilesCutoff(now)}
    and not exists (select 1 from ${compileRefs} where ${compileRefs.hash} = ${compiles.hash} and ${keeps})
    and ${noDraftShows(compiles.hash)}`

/** The blog's images that `cleanPostImages` deletes: neither the draft nor any version of their post shows them. */
export const unusedPostImages = (now: Date): SQL =>
  sql`${postImages.unusedSince} < ${daysBefore(now, POST_IMAGES_RETENTION_DAYS).toISOString()}
    and not exists (select 1 from ${posts} where ${posts.id} = ${postImages.postId} and ${postImages.id} = any(${posts.imageIds}))
    and not exists (
      select 1 from ${postVersions} where ${postVersions.postId} = ${postImages.postId}
        and ${postImages.id} = any(${postVersions.imageIds})
    )`
