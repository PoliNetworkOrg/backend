import { and, inArray, isNotNull, lt, or, type SQL, sql } from "drizzle-orm"
import type { AnyPgColumn, PgTable } from "drizzle-orm/pg-core"
import {
  AUDIT_EVENTS_RETENTION_MONTHS,
  MESSAGES_RETENTION_DAYS,
  MODERATION_ITEM_CONTENT_RETENTION_DAYS,
  MODERATION_RETENTION_MONTHS,
  POST_IMAGES_RETENTION_DAYS,
  PROJECT_VERIFICATION_RETENTION_DAYS,
  REGULATIONS_COMPILE_RETENTION_DAYS,
  TG_USERS_RETENTION_DAYS,
} from "./constants"
import { auditEvents } from "./db/schema/common/audit-events"
import { blobs, compileRefs, compiles, diffs, versions } from "./db/schema/regulations"
import { auditLog } from "./db/schema/tg/audit-log"
import { messageDays } from "./db/schema/tg/message-days"
import { messages } from "./db/schema/tg/messages"
import { moderationItems } from "./db/schema/tg/moderation-items"
import { removedUserDays } from "./db/schema/tg/removed-user-days"
import { users } from "./db/schema/tg/users"
import { postImages, postPreviewLinks, posts } from "./db/schema/web/posts"
import { projectRequests } from "./db/schema/web/project-portal"
import { env } from "./env"
import { logger } from "./logger"
import { compilesCutoff, unseenProfiles, unusedCompileRefs, unusedCompiles, unusedPostImages } from "./retention-rules"
import { type CancellableClient, type Deadlines, runCancellable } from "./runtime/sql"
import { switches } from "./switches"
import type { DeletingSwitchName } from "./switches/registry"
import { endedMeasures } from "./utils/audit-log"
import { addDays, dayStart, romeDay } from "./utils/calendar"

/**
 * Rows of `table` matching `where`, deleted `key` by key; `orderBy` chooses which go first when it is indexed. With
 * `set`, the rows stay and lose only what it clears: `where` must no longer match them afterwards.
 */
export type RetentionTarget = {
  readonly table: PgTable
  readonly key: readonly AnyPgColumn[]
  readonly where: SQL | undefined
  readonly orderBy?: AnyPgColumn
  readonly set?: SQL
}

export type BatchOptions = Deadlines & {
  readonly batchSize: number
  /** A run stops after this many batches; the next run continues. */
  readonly maxBatches: number
  /** Shutdown: cancels the batch in progress (it rolls back) and stops. */
  readonly signal: AbortSignal
  /** Runs first in each batch's transaction, e.g. to take a lock ({@link runCancellable}). */
  readonly first?: SQL
  /** Asked before each batch: false stops the run there. */
  readonly proceed?: () => Promise<boolean>
  /** Given what each batch's statement returned, once it is committed. */
  readonly committed?: (row: unknown) => Promise<void>
}

export type RetentionRun = {
  readonly deleted: number
  readonly batches: number
  readonly complete: boolean
  /** `proceed` stopped it. */
  readonly stopped?: true
}

const DEADLINES: Deadlines = { statementTimeoutMs: 30_000, lockTimeoutMs: 5_000 }
const DEFAULT_BATCHES = { batchSize: 5_000, maxBatches: 200 }

/**
 * One batch: the matching rows' keys, locked (rows a writer holds are skipped until the next run), deleted, and counted
 * on the server. The predicate is evaluated again for every batch, so a batch never deletes a row that no longer matches.
 */
export function batchDelete(target: RetentionTarget, batchSize: number): SQL {
  const batch = sql.identifier("batch")
  const keys = sql.join([...target.key], sql`, `)
  const join = sql.join(
    target.key.map((column) => sql`${column} = ${batch}.${sql.identifier(column.name)}`),
    sql` and `
  )
  const order = target.orderBy ? sql` order by ${target.orderBy}` : sql``
  const change = target.set
    ? sql`update ${target.table} set ${target.set} from ${batch}`
    : sql`delete from ${target.table} using ${batch}`
  return sql`with ${batch} as (select ${keys} from ${target.table} where ${target.where ?? sql`true`}${order} limit ${batchSize} for update skip locked), "deleted" as (${change} where ${join} returning 1) select count(*)::int as "deleted" from "deleted"`
}

/** Deletes the target's rows in bounded batches until one comes back short or something in `options` stops it. */
export async function deleteInBatches(
  client: CancellableClient,
  target: RetentionTarget,
  options: BatchOptions
): Promise<RetentionRun> {
  return repeatBatches(client, batchDelete(target, options.batchSize), options)
}

/** Runs a batch `statement` (one row with the `deleted` count) until a batch comes back short. */
async function repeatBatches(client: CancellableClient, statement: SQL, options: BatchOptions): Promise<RetentionRun> {
  let deleted = 0
  let batches = 0
  while (batches < options.maxBatches) {
    if (options.signal.aborted) return { deleted, batches, complete: false }
    if (options.proceed && !(await options.proceed())) return { deleted, batches, complete: false, stopped: true }
    const [row] = await runCancellable<{ deleted: number }>(client, statement, options)
    batches++
    const count = row?.deleted ?? 0
    deleted += count
    if (row) await options.committed?.(row)
    if (count < options.batchSize) return { deleted, batches, complete: true }
  }
  return { deleted, batches, complete: false }
}

export type CleanOptions = {
  readonly client: CancellableClient
  readonly signal: AbortSignal
  readonly now?: Date
  readonly batchSize?: number
  readonly maxBatches?: number
}

/** Whether the switch of a cleanup is on in the database now: false when that can't be read. */
const switchedOn = (name: DeletingSwitchName) => () => switches.isOnNow(name)

async function clean(
  name: string,
  noun: string,
  target: RetentionTarget | ((batchSize: number) => SQL),
  options: CleanOptions & Pick<BatchOptions, "first" | "proceed" | "committed">
) {
  try {
    const batches: BatchOptions = {
      ...DEADLINES,
      batchSize: options.batchSize ?? DEFAULT_BATCHES.batchSize,
      maxBatches: options.maxBatches ?? DEFAULT_BATCHES.maxBatches,
      signal: options.signal,
      first: options.first,
      proceed: options.proceed,
      committed: options.committed,
    }
    const run =
      typeof target === "function"
        ? await repeatBatches(options.client, target(batches.batchSize), batches)
        : await deleteInBatches(options.client, target, batches)
    const verb = typeof target !== "function" && target.set ? "cleared" : "deleted"
    const rest = run.stopped
      ? ": stopped by its switch, which is off or can't be read"
      : run.complete
        ? ""
        : ": more remain for the next run"
    logger.info(
      { batches: run.batches, complete: run.complete },
      `[CRON] END(${name}) ${verb} ${run.deleted} ${noun}${rest}.`
    )
    return run
  } catch (err) {
    if (options.signal.aborted) logger.warn(`[CRON] ${name} stopped at shutdown: the batch in progress rolled back`)
    else logger.error(err, `[CRON] ${name}`)
    return null
  }
}

/**
 * Counts the messages of each complete day still stored into `tg_message_days`, before {@link cleanMessages} deletes
 * them: from then on the count is all that is left of a day. The last six days are counted again every night, so a missed
 * run or messages stored late correct them; a count only grows. The seventh is left alone: another process's run may have
 * deleted some of its messages tonight, and older days lost theirs before.
 */
export async function countMessageDays(options: CleanOptions) {
  const today = romeDay(options.now ?? new Date())
  const oldest = addDays(today, 1 - MESSAGES_RETENTION_DAYS)
  try {
    const [row] = await runCancellable<{ days: number }>(
      options.client,
      sql`with counted as (
        insert into ${messageDays} (day, messages)
          select (${messages.timestamp} at time zone 'Europe/Rome')::date, count(*) from ${messages}
          where ${messages.timestamp} >= ${dayStart(oldest)} and ${messages.timestamp} < ${dayStart(today)} group by 1
        on conflict (day) do update set messages = excluded.messages
          where excluded.messages > ${messageDays.messages}
        returning 1
      ) select count(*)::int as days from counted`,
      { ...DEADLINES, signal: options.signal }
    )
    logger.info(`[CRON] countMessageDays: ${row?.days ?? 0} day(s) counted or corrected`)
    return row?.days ?? 0
  } catch (err) {
    if (options.signal.aborted) logger.warn("[CRON] countMessageDays stopped at shutdown")
    else logger.error(err, "[CRON] countMessageDays")
    return null
  }
}

export async function cleanMessages(options: CleanOptions) {
  // do not run this cronjob unless in production
  if (env.NODE_ENV !== "production") return null

  logger.info(`[CRON] START(cleanMessages) retention days = ${MESSAGES_RETENTION_DAYS}`)
  const daysAgo = new Date(options.now ?? new Date())
  daysAgo.setDate(daysAgo.getDate() - MESSAGES_RETENTION_DAYS)
  // No order: every match goes, and the timestamp has no index of its own.
  const target = { table: messages, key: [messages.chatId, messages.messageId], where: lt(messages.timestamp, daysAgo) }
  return clean("cleanMessages", "message(s)", target, options)
}

/** Moderation records past their retention ({@link endedMeasures}), oldest first. */
export async function cleanAuditLog(options: CleanOptions) {
  logger.info(`[CRON] START(cleanAuditLog)`)
  const target = {
    table: auditLog,
    key: [auditLog.id],
    where: endedMeasures(options.now ?? new Date()),
    orderBy: auditLog.id,
  }
  return clean("cleanAuditLog", "audit log record(s)", target, options)
}

/**
 * The bot's moderation cards (`tg_moderation_items`): an ended one loses what it says after a week, like the messages
 * themselves, and goes with the moderation records. A card still waiting for a moderator keeps everything.
 */
export async function cleanModerationItems(options: CleanOptions) {
  logger.info(
    `[CRON] START(cleanModerationItems) content retention days = ${MODERATION_ITEM_CONTENT_RETENTION_DAYS}, retention months = ${MODERATION_RETENTION_MONTHS}`
  )
  const now = options.now ?? new Date()
  const endedAt = sql`coalesce(${moderationItems.closedAt}, ${moderationItems.expiresAt})`
  const forgotten = new Date(now)
  forgotten.setMonth(forgotten.getMonth() - MODERATION_RETENTION_MONTHS)
  const deleted = await clean(
    "cleanModerationItems",
    "moderation item(s)",
    { table: moderationItems, key: [moderationItems.id], where: sql`${endedAt} < ${forgotten.toISOString()}` },
    options
  )
  const cutoff = new Date(now)
  cutoff.setDate(cutoff.getDate() - MODERATION_ITEM_CONTENT_RETENTION_DAYS)
  const cleared = await clean(
    "cleanModerationItems",
    "moderation item content(s)",
    {
      table: moderationItems,
      key: [moderationItems.id],
      where: and(isNotNull(moderationItems.content), sql`${endedAt} < ${cutoff.toISOString()}`),
      set: sql`"content" = null`,
    },
    options
  )
  return { deleted, cleared }
}

/**
 * The stored profiles (`tg_users`) of people the bot has not seen for {@link TG_USERS_RETENTION_DAYS} days. The bot saves a
 * profile again whenever its owner writes a message with text or a caption in a group, which renews `updated_at`: that is
 * when it last saw them. Joining a group doesn't. Someone who writes again later is stored again, as new.
 *
 * A profile stays, however old, while a moderation record names its owner, as the target or the moderator, and while a
 * grant of theirs is active or scheduled. Everything else that shows a Telegram name does without: it shows the ID. A
 * record or grant committed while a batch runs doesn't keep the profile, like one made just after it: only the name is
 * lost, until its owner writes again.
 *
 * The same statement adds the deleted profiles to `tg_removed_user_days` by the day they were first stored, so new users
 * by day (`tg.users.getCreationHistory`) stay as they were. A profile saved while this runs stays: its row is locked, or
 * its `updated_at` no longer matches.
 *
 * Does nothing (null) unless the switch `tg-users-cleanup` is on, and stops before the next batch once it is off.
 */
export async function cleanTelegramUsers(options: CleanOptions) {
  const proceed = switchedOn("tg-users-cleanup")
  if (!(await proceed())) return null

  logger.info(`[CRON] START(cleanTelegramUsers) retention days = ${TG_USERS_RETENTION_DAYS}`)
  const unseen = unseenProfiles(options.now ?? new Date())
  const batch = sql.identifier("batch")
  const gone = sql.identifier("gone")
  return clean(
    "cleanTelegramUsers",
    "Telegram user(s)",
    (batchSize) => sql`with ${batch} as (
        select ${users.userId} from ${users}
        where ${unseen}
        limit ${batchSize} for update skip locked
      ), ${gone} as (
        delete from ${users} using ${batch} where ${users.userId} = ${batch}."user_id"
        returning (${users.createdAt} at time zone 'Europe/Rome')::date as "day"
      ), "counted" as (
        insert into ${removedUserDays} (day, users)
          select "day", count(*) from ${gone} group by "day" order by "day"
        on conflict (day) do update set users = ${removedUserDays.users} + excluded.users
      ) select count(*)::int as "deleted" from ${gone}`,
    { ...options, proceed }
  )
}

/** Deletes the backend audit events past their retention, oldest first. */
export async function cleanAuditEvents(options: CleanOptions) {
  logger.info(`[CRON] START(cleanAuditEvents) retention months = ${AUDIT_EVENTS_RETENTION_MONTHS}`)
  const cutoff = new Date(options.now ?? new Date())
  cutoff.setMonth(cutoff.getMonth() - AUDIT_EVENTS_RETENTION_MONTHS)
  const target = {
    table: auditEvents,
    key: [auditEvents.id],
    where: lt(auditEvents.createdAt, cutoff),
    orderBy: auditEvents.createdAt,
  }
  return clean("cleanAuditEvents", "audit event(s)", target, options)
}

/** Deletes the links to blog drafts that no longer work: they expire after `POST_PREVIEW_LINK_DAYS`. */
export async function cleanPostPreviewLinks(options: CleanOptions) {
  logger.info("[CRON] START(cleanPostPreviewLinks)")
  const target = {
    table: postPreviewLinks,
    key: [postPreviewLinks.tokenHash],
    where: lt(postPreviewLinks.expiresAt, options.now ?? new Date()),
    orderBy: postPreviewLinks.expiresAt,
  }
  return clean("cleanPostPreviewLinks", "link(s) to blog drafts", target, options)
}

/**
 * Clears the contact details of project requests nobody waits on any more: 30 days after the IT Lead approved or rejected
 * one. The requests stay. A withdrawn or closed request lost them already; one that still has any loses them here.
 */
export async function cleanProjectVerifications(options: CleanOptions) {
  logger.info(`[CRON] START(cleanProjectVerifications) retention days = ${PROJECT_VERIFICATION_RETENTION_DAYS}`)
  const cutoff = new Date(options.now ?? new Date())
  cutoff.setDate(cutoff.getDate() - PROJECT_VERIFICATION_RETENTION_DAYS)
  const target = {
    table: projectRequests,
    key: [projectRequests.id],
    where: and(
      isNotNull(projectRequests.verification),
      or(
        inArray(projectRequests.status, ["withdrawn", "closed"]),
        and(inArray(projectRequests.status, ["approved", "rejected"]), lt(projectRequests.decidedAt, cutoff))
      )
    ),
    // `updated_at` stays: it says when someone last acted on the request.
    set: sql`"verification" = null, "revision" = ${projectRequests.revision} + 1`,
  }
  return clean("cleanProjectVerifications", "project verification(s)", target, options)
}

/**
 * Compiles per batch, each deleted with its PDF (up to about 0.5 MB): about 100 MB per statement, well inside the
 * statement timeout, so a slow or failed batch loses only itself and the batches before it stay done.
 */
const COMPILE_BATCH_SIZE = 200

/**
 * The regulations editor's preview compiles nobody used for {@link REGULATIONS_COMPILE_RETENTION_DAYS} days: first the
 * drafts' references to them, then the compiles no draft refers to, oldest first and in small batches, each with its
 * PDF unless something else still points to that PDF. A draft's current and last good compile always stay.
 *
 * Reusing a compile, compiling a text again or storing the same PDF renews `created_at` (`store-pg.ts`, `storedAgain`).
 * Each batch locks its rows and PostgreSQL checks `created_at` again on a row renewed meanwhile, so a compile or PDF
 * being used while this runs stays; a writer that needs one this run is deleting waits, finds it gone, and stores it
 * again. Asset bundles are never deleted here. An advisory lock lets one process at a time run a batch: two at once could
 * each delete one of the compiles that share a PDF, still see the other's, and both leave the PDF behind.
 *
 * Does nothing (null) unless the switch `regulations-compile-cleanup` is on, and stops before the next batch once it is
 * off. The renewals happen either way, so the dates are right by the time it is on.
 */
export async function cleanRegulationsCompiles(options: CleanOptions) {
  const proceed = switchedOn("regulations-compile-cleanup")
  if (!(await proceed())) return null

  logger.info(`[CRON] START(cleanRegulationsCompiles) retention days = ${REGULATIONS_COMPILE_RETENTION_DAYS}`)
  const now = options.now ?? new Date()
  const cutoff = compilesCutoff(now)
  const refs = await clean(
    "cleanRegulationsCompiles",
    "draft compile reference(s)",
    {
      table: compileRefs,
      key: [compileRefs.draftId, compileRefs.hash],
      where: unusedCompileRefs(now),
    },
    { ...options, proceed }
  )
  // A run its switch stopped ends there, also when the switch is on again by now.
  if (refs?.stopped) return { refs, compiles: null }
  const batch = sql.identifier("batch")
  const gone = sql.identifier("gone")
  const hash = sql.identifier("hash")
  const pdfBlob = sql.identifier("pdf_blob")
  const pdfs = await clean(
    "cleanRegulationsCompiles",
    "compile(s) and their PDFs",
    (batchSize) => sql`with ${batch} as (
        select ${compiles.hash} from ${compiles}
        where ${unusedCompiles(now)}
        order by ${compiles.createdAt}
        limit ${batchSize} for update skip locked
      ), ${gone} as (
        delete from ${compiles} using ${batch} where ${compiles.hash} = ${batch}.${hash}
        returning ${compiles.hash} as ${hash}, ${compiles.pdfBlob} as ${pdfBlob}
      ), "pdfs" as (
        delete from ${blobs}
        where ${blobs.hash} in (select ${pdfBlob} from ${gone})
          and ${blobs.createdAt} < ${cutoff}
          and not exists (
            select 1 from ${compiles} where ${compiles.pdfBlob} = ${blobs.hash}
              and ${compiles.hash} not in (select ${hash} from ${gone})
          )
          and not exists (select 1 from ${versions} where ${versions.pdfBlob} = ${blobs.hash} or ${versions.assetsBlob} = ${blobs.hash})
          and not exists (select 1 from ${diffs} where ${diffs.pdfBlob} = ${blobs.hash})
        returning 1
      ) select (select count(*) from ${gone})::int as "deleted", (select count(*) from "pdfs")::int as "pdfs"`,
    {
      ...options,
      batchSize: options.batchSize ?? COMPILE_BATCH_SIZE,
      proceed,
      first: sql`select pg_advisory_xact_lock(hashtext('regulations_compile_cleanup'))`,
    }
  )
  return { refs, compiles: pdfs }
}

/** Images per batch: writing to the blog waits for a batch, and each one has up to four files to delete after it. */
const POST_IMAGE_BATCH_SIZE = 100

/**
 * The images of a blog post that neither its draft nor any of its versions has shown for
 * {@link POST_IMAGES_RETENTION_DAYS} days, older versions and those of a post that is offline included. Their files go once the rows are gone:
 * a failure is logged with the addresses, and leaves only a file that nothing shows.
 *
 * Each batch locks the posts against changes, for as long as it takes to delete its rows: a draft being saved with an
 * image is either saved before, and the image stays, or refused because the image is no longer there.
 *
 * Does nothing (null) unless the switch `post-images-cleanup` is on, and stops before the next batch once it is off.
 */
export async function cleanPostImages(options: CleanOptions & { readonly remove?: (urls: string[]) => Promise<void> }) {
  const proceed = switchedOn("post-images-cleanup")
  if (!(await proceed())) return null

  logger.info(`[CRON] START(cleanPostImages) retention days = ${POST_IMAGES_RETENTION_DAYS}`)
  const remove = options.remove ?? (await import("./posts/image-files")).removeImageFiles
  const batch = sql.identifier("batch")
  const gone = sql.identifier("gone")
  return clean(
    "cleanPostImages",
    "blog image(s)",
    (batchSize) => sql`with ${batch} as (
        select ${postImages.id} from ${postImages}
        where ${unusedPostImages(options.now ?? new Date())}
        order by ${postImages.id}
        limit ${batchSize} for update skip locked
      ), ${gone} as (
        delete from ${postImages} using ${batch} where ${postImages.id} = ${batch}."id"
        returning ${postImages.copies} as "copies", ${postImages.linkPreviewUrl} as "preview"
      ), "files" as (
        select "preview" as "url" from ${gone}
        union all select "copy"->>'url' from ${gone}, jsonb_array_elements("copies") as "copy"
      ) select (select count(*) from ${gone})::int as "deleted",
        (select coalesce(json_agg("url"), '[]') from "files") as "files"`,
    {
      ...options,
      batchSize: options.batchSize ?? POST_IMAGE_BATCH_SIZE,
      proceed,
      first: sql`lock table ${posts} in exclusive mode`,
      committed: (row) => remove((row as { files: string[] }).files),
    }
  )
}
