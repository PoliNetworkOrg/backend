import { lt, type SQL, sql } from "drizzle-orm"
import type { AnyPgColumn, PgTable } from "drizzle-orm/pg-core"
import { AUDIT_EVENTS_RETENTION_MONTHS, MESSAGES_RETENTION_DAYS } from "./constants"
import { auditEvents } from "./db/schema/common/audit-events"
import { auditLog } from "./db/schema/tg/audit-log"
import { messages } from "./db/schema/tg/messages"
import { env } from "./env"
import { logger } from "./logger"
import { type CancellableClient, type Deadlines, runCancellable } from "./runtime/sql"
import { endedMeasures } from "./utils/audit-log"

/** Rows of `table` matching `where`, deleted `key` by key; `orderBy` chooses which go first when it is indexed. */
export type RetentionTarget = {
  readonly table: PgTable
  readonly key: readonly AnyPgColumn[]
  readonly where: SQL | undefined
  readonly orderBy?: AnyPgColumn
}

export type BatchOptions = Deadlines & {
  readonly batchSize: number
  /** A run stops after this many batches; the next run continues. */
  readonly maxBatches: number
  /** Shutdown: cancels the batch in progress (it rolls back) and stops. */
  readonly signal: AbortSignal
}

export type RetentionRun = { readonly deleted: number; readonly batches: number; readonly complete: boolean }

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
  return sql`with ${batch} as (select ${keys} from ${target.table} where ${target.where ?? sql`true`}${order} limit ${batchSize} for update skip locked), "deleted" as (delete from ${target.table} using ${batch} where ${join} returning 1) select count(*)::int as "deleted" from "deleted"`
}

/** Deletes the target's rows in bounded batches until one comes back short, `maxBatches` pass or the signal aborts. */
export async function deleteInBatches(
  client: CancellableClient,
  target: RetentionTarget,
  options: BatchOptions
): Promise<RetentionRun> {
  const statement = batchDelete(target, options.batchSize)
  let deleted = 0
  let batches = 0
  while (batches < options.maxBatches) {
    if (options.signal.aborted) return { deleted, batches, complete: false }
    const [row] = await runCancellable<{ deleted: number }>(client, statement, options)
    batches++
    const count = row?.deleted ?? 0
    deleted += count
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

async function clean(name: string, noun: string, target: RetentionTarget, options: CleanOptions) {
  try {
    const run = await deleteInBatches(options.client, target, {
      ...DEADLINES,
      batchSize: options.batchSize ?? DEFAULT_BATCHES.batchSize,
      maxBatches: options.maxBatches ?? DEFAULT_BATCHES.maxBatches,
      signal: options.signal,
    })
    logger.info(
      { batches: run.batches, complete: run.complete },
      `[CRON] END(${name}) deleted ${run.deleted} ${noun}${run.complete ? "" : ": more remain for the next run"}.`
    )
    return run
  } catch (err) {
    if (options.signal.aborted) logger.warn(`[CRON] ${name} stopped at shutdown: the batch in progress rolled back`)
    else logger.error(err, `[CRON] ${name}`)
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
