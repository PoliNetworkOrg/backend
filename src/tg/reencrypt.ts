import { and, asc, count, DrizzleQueryError, eq, gt, isNotNull, or, sql } from "drizzle-orm"
import type { PgColumn } from "drizzle-orm/pg-core"
import type { DB } from "@/db"
import { messages } from "@/db/schema/tg/messages"
import { users } from "@/db/schema/tg/users"
import { logger } from "@/logger"
import { type CipherContext, DecryptError, type FieldCipher, isSealed, SEALED_LIKE_PATTERN } from "@/utils/cipher"
import { messageContext, tgMessagesCipher } from "@/utils/messages"
import { normalizeTelegramUsername, userCipher, userFieldContext, usernameIndex } from "@/utils/users"

/**
 * Re-encrypts the Telegram rows still in the legacy cipher format (backend#136, part 2): every `tg_users` and
 * `tg_messages` value not in the v2 format is decrypted, sealed in v2 and written back if the row hasn't changed in the
 * meantime. It also fills or repairs `tg_users.username_index`, and stores usernames normalized (lowercased) as the
 * backend has since April 2026. Idempotent: a run over converted rows changes nothing.
 *
 * Rows whose legacy values cannot be decrypted can never be read (the legacy key is fixed), so they are deleted, unless
 * there are so many that the key itself is likely wrong. See docs/telegram-encryption.md.
 *
 * Runs from src/server.ts some minutes after boot and from the daily cron (src/cron.ts). Remove it, with its hooks,
 * once part 3 (backend#219) drops the legacy format.
 */

type Database = Pick<typeof DB, "transaction" | "select">
type Transaction = Parameters<Parameters<Database["transaction"]>[0]>[0]
type TableName = "tg_users" | "tg_messages"

/**
 * Advisory lock number 3 of the backend's class 198074. Taken with `try` by each batch's transaction: another instance
 * holding it is already re-encrypting, so this run stops.
 *
 * Advisory locks of the backend's class 198074: 1 People (src/people/store-pg.ts), 2 account merges
 * (src/idp/account-merge-lock.ts), 3 Telegram re-encryption (src/tg/reencrypt.ts). A new lock takes the next number
 * and is added to this list in all three files.
 */
const tryLock = async (tx: Transaction) => {
  const [row] = await tx.execute<{ locked: boolean }>(sql`select pg_try_advisory_xact_lock(198074, 3) as locked`)
  return row?.locked === true
}

const BATCH_SIZE = 500
/** How many ids a log line lists at most. */
const LOGGED_IDS = 100

export interface TableSummary {
  /** Rows read: those not in v2 and, for `tg_users`, every row with a username or a username index. */
  scanned: number
  /** Rows rewritten: values sealed in v2, or a username index filled or repaired. */
  converted: number
  /** Rows changed by someone else between the read and the write (or the delete), left as they are. */
  skipped: number
  /** Rows deleted because a legacy value in them cannot be decrypted. */
  deleted: number
  /** Rows with a value that cannot be decrypted: deleted ones included, and v2 ones, which are never deleted. */
  failed: number
  /** Rows still not in v2 when the run ended. `null` if they could not be counted. */
  remaining: number | null
}

export interface ReencryptSummary {
  /**
   * `completed`; `locked` when another instance holds the lock; `aborted` when a sealed value did not decrypt back
   * to the same plaintext, too many rows could not be decrypted, or the database failed.
   */
  status: "completed" | "locked" | "aborted"
  tg_users: TableSummary
  tg_messages: TableSummary
}

export interface ReencryptOptions {
  batchSize?: number
  /** Test-only: runs between reading a row and its compare-and-set write, to change the row in between. */
  beforeWrite?: (table: TableName, id: string) => Promise<void> | void
}

/** A sealed value that doesn't decrypt back to its plaintext: stop before writing anything wrong. */
class MismatchError extends Error {}

/** What a row needs: nothing, a write with these values, or nothing it can get because a value doesn't decrypt. */
type Plan<Set> =
  | { kind: "current" }
  | { kind: "update"; set: Set }
  /** A value that isn't in v2 doesn't decrypt: the row can never be read. */
  | { kind: "undecryptable" }
  /** A v2 value doesn't decrypt: perhaps written with a newer key. Kept. */
  | { kind: "unreadable" }

interface TableJob<Row, Set, Key> {
  name: TableName
  /** The next batch of rows to look at, after `after` in key order. */
  fetch(tx: Transaction, after: Row | null, limit: number): Promise<Row[]>
  /** The primary key of the row. */
  key(row: Row): Key
  /** The row with this primary key, if it still exists. */
  load(tx: Transaction, key: Key): Promise<Row | undefined>
  /** Identifies the row in logs and hooks. Never a value. */
  id(row: Row): string
  plan(row: Row): Plan<Set>
  /** Writes `set` if the row still holds what was read: `false` if it changed. */
  update(tx: Transaction, row: Row, set: Set): Promise<boolean>
  /** Deletes the row if it still holds what was read: `false` if it changed. */
  remove(tx: Transaction, row: Row): Promise<boolean>
  /** Rows still not in v2. */
  remaining(db: Database): Promise<number>
}

/** `column` holds a value outside the v2 format. NULL for a NULL column, so a nullable column needs no extra check. */
const notSealed = (column: PgColumn) => sql`${column} NOT LIKE ${SEALED_LIKE_PATTERN}`
/** `column` still holds `value`, NULL included. */
const unchanged = (column: PgColumn, value: string | null) => sql`${column} IS NOT DISTINCT FROM ${value}`

/** Seals `plain` and checks that it decrypts back to the same text before anything is written. */
function reseal(cipher: FieldCipher, plain: string, context: CipherContext): string {
  const sealed = cipher.seal(plain, context)
  if (cipher.decrypt(sealed, context) !== plain) throw new MismatchError("A sealed value does not decrypt back")
  return sealed
}

type DecryptResult = { ok: true; plain: string } | { ok: false; sealed: boolean }

function tryDecrypt(cipher: FieldCipher, value: string, context: CipherContext): DecryptResult {
  try {
    return { ok: true, plain: cipher.decrypt(value, context) }
  } catch (error) {
    if (!(error instanceof DecryptError)) throw error
    return { ok: false, sealed: isSealed(value) }
  }
}

type UserRow = Pick<
  typeof users.$inferSelect,
  "userId" | "firstName" | "lastName" | "username" | "usernameIndex" | "updatedAt"
>
type UserSet = Partial<Pick<UserRow, "firstName" | "lastName" | "username" | "usernameIndex">>

const USER_COLUMNS = [
  ["firstName", "first_name"],
  ["lastName", "last_name"],
  ["username", "username"],
] as const

/** The row still holds every encrypted value and the index that were read. */
const userUnchanged = (row: UserRow) =>
  and(
    eq(users.userId, row.userId),
    unchanged(users.firstName, row.firstName),
    unchanged(users.lastName, row.lastName),
    unchanged(users.username, row.username),
    unchanged(users.usernameIndex, row.usernameIndex)
  )

const userColumns = {
  userId: users.userId,
  firstName: users.firstName,
  lastName: users.lastName,
  username: users.username,
  usernameIndex: users.usernameIndex,
  updatedAt: users.updatedAt,
}

const usersJob: TableJob<UserRow, UserSet, number> = {
  name: "tg_users",
  key: (row) => row.userId,
  load: async (tx, userId) => (await tx.select(userColumns).from(users).where(eq(users.userId, userId)))[0],
  fetch: (tx, after, limit) =>
    tx
      .select(userColumns)
      .from(users)
      .where(
        and(
          after ? gt(users.userId, after.userId) : undefined,
          // Every row with a username (or an index) is read, to recompute its index: old pods wrote stale ones.
          or(
            notSealed(users.firstName),
            notSealed(users.lastName),
            isNotNull(users.username),
            isNotNull(users.usernameIndex)
          )
        )
      )
      .orderBy(asc(users.userId))
      .limit(limit),
  id: (row) => String(row.userId),
  plan(row) {
    const set: UserSet = {}
    let username: string | null = null
    let undecryptable = false
    for (const [key, column] of USER_COLUMNS) {
      const value = row[key]
      if (value === null) continue
      const context = userFieldContext(row.userId, column)
      const result = tryDecrypt(userCipher, value, context)
      if (!result.ok) {
        if (result.sealed) return { kind: "unreadable" }
        undecryptable = true
        continue
      }
      if (key === "username") {
        // Rows written before April 2026 kept the username as Telegram sent it, capitals included: store it as the
        // backend does now, normalized, or the lookup by username, which compares normalized values, never finds it.
        // A value that isn't a valid username becomes NULL, as `encryptUser` would store it.
        username = normalizeTelegramUsername(result.plain)
        if (isSealed(value) && username === result.plain) continue
        set.username = username === null ? null : reseal(userCipher, username, context)
        continue
      }
      if (isSealed(value)) continue
      // The legacy format stored "" as itself, and `decryptUser` reads an empty last name or username as missing:
      // store it as NULL, which reads the same, rather than seal it into a value that would read as "".
      if (key === "firstName") set.firstName = reseal(userCipher, result.plain, context)
      else set.lastName = result.plain === "" ? null : reseal(userCipher, result.plain, context)
    }
    if (undecryptable) return { kind: "undecryptable" }

    const index = username ? usernameIndex(username) : null
    if (index !== row.usernameIndex) set.usernameIndex = index
    return Object.keys(set).length > 0 ? { kind: "update", set } : { kind: "current" }
  },
  async update(tx, row, set) {
    const updated = await tx
      .update(users)
      // Re-encrypting is not an update of the user: keep `updated_at`, which also orders the username lookup.
      .set({ ...set, updatedAt: sql`${users.updatedAt}` })
      .where(userUnchanged(row))
      .returning({ userId: users.userId })
    return updated.length > 0
  },
  async remove(tx, row) {
    const deleted = await tx.delete(users).where(userUnchanged(row)).returning({ userId: users.userId })
    return deleted.length > 0
  },
  async remaining(db) {
    const [row] = await db
      .select({ count: count() })
      .from(users)
      .where(or(notSealed(users.firstName), notSealed(users.lastName), notSealed(users.username)))
    return row?.count ?? 0
  },
}

type MessageRow = Pick<typeof messages.$inferSelect, "chatId" | "messageId" | "authorId" | "message">

const messageUnchanged = (row: MessageRow) =>
  and(eq(messages.chatId, row.chatId), eq(messages.messageId, row.messageId), eq(messages.message, row.message))

const messageColumns = {
  chatId: messages.chatId,
  messageId: messages.messageId,
  authorId: messages.authorId,
  message: messages.message,
}

const messagesJob: TableJob<MessageRow, { message: string }, Pick<MessageRow, "chatId" | "messageId">> = {
  name: "tg_messages",
  key: ({ chatId, messageId }) => ({ chatId, messageId }),
  load: async (tx, key) =>
    (
      await tx
        .select(messageColumns)
        .from(messages)
        .where(and(eq(messages.chatId, key.chatId), eq(messages.messageId, key.messageId)))
    )[0],
  fetch: (tx, after, limit) =>
    tx
      .select(messageColumns)
      .from(messages)
      .where(
        and(
          after ? sql`(${messages.chatId}, ${messages.messageId}) > (${after.chatId}, ${after.messageId})` : undefined,
          // The legacy empty string too: v2 seals "" like any other value.
          notSealed(messages.message)
        )
      )
      .orderBy(asc(messages.chatId), asc(messages.messageId))
      .limit(limit),
  id: (row) => `${row.chatId}:${row.messageId}`,
  plan(row) {
    const context = messageContext(row)
    const result = tryDecrypt(tgMessagesCipher, row.message, context)
    if (!result.ok) return { kind: result.sealed ? "unreadable" : "undecryptable" }
    return { kind: "update", set: { message: reseal(tgMessagesCipher, result.plain, context) } }
  },
  async update(tx, row, set) {
    const updated = await tx
      .update(messages)
      .set(set)
      .where(messageUnchanged(row))
      .returning({ messageId: messages.messageId })
    return updated.length > 0
  },
  async remove(tx, row) {
    const deleted = await tx.delete(messages).where(messageUnchanged(row)).returning({ messageId: messages.messageId })
    return deleted.length > 0
  },
  async remaining(db) {
    const [row] = await db.select({ count: count() }).from(messages).where(notSealed(messages.message))
    return row?.count ?? 0
  },
}

const emptySummary = (): TableSummary => ({
  scanned: 0,
  converted: 0,
  skipped: 0,
  deleted: 0,
  failed: 0,
  remaining: null,
})

const loggedIds = (ids: string[]) => (ids.length > LOGGED_IDS ? [...ids.slice(0, LOGGED_IDS), "…"] : ids)

/**
 * Deletes rows that cannot be decrypted only when they are few: at most 10, or 1 % of the rows scanned. Many more mean
 * the key is likely wrong (a misconfigured environment), and deleting them would wipe the table.
 */
function withinSafetyLimit(failed: number, scanned: number) {
  return failed <= Math.max(10, scanned / 100)
}

/** Where the run is, for the log line of an error: a table and the id of the row being written, if any. */
interface Position {
  table: TableName | null
  id: string | null
}

/**
 * What the logs keep of an error. A failed query throws a `DrizzleQueryError`, whose `params` and message (so its
 * stack too) hold the values the query carried: the legacy ciphertexts, zero-IV ones included, and the new v2 ones.
 * The PostgreSQL error inside it can quote them as well, in its message or `where`. So a database error is logged by
 * its codes only; other errors (this file's, or the cipher's) carry no values and keep their message.
 */
export function loggableError(error: unknown) {
  const query = error instanceof DrizzleQueryError
  const cause = query ? error.cause : error
  if (!(cause instanceof Error)) return { query, type: typeof cause }
  const fields: Record<string, unknown> = { query, name: cause.name }
  for (const field of ["code", "errno", "severity", "routine"] as const) {
    const value = (cause as Error & Partial<Record<typeof field, unknown>>)[field]
    if (typeof value === "string" || typeof value === "number") fields[field] = value
  }
  const database = query || cause.name === "PostgresError" || cause.name === "SQLError" || "errno" in fields
  if (!database) fields.message = cause.message
  return fields
}

async function runTable<Row, Set, Key>(
  db: Database,
  job: TableJob<Row, Set, Key>,
  summary: TableSummary,
  options: ReencryptOptions,
  position: Position
): Promise<"done" | "locked" | "aborted"> {
  position.table = job.name
  position.id = null
  const batchSize = options.batchSize ?? BATCH_SIZE
  // Only the keys, and only the ids of the rest: with a wrong key, every row of the table ends up here.
  const undecryptable: { key: Key; id: string }[] = []
  const unreadable: string[] = []
  let after: Row | null = null

  for (;;) {
    const batch = await db.transaction(async (tx) => {
      if (!(await tryLock(tx))) return null
      const rows = await job.fetch(tx, after, batchSize)
      const counts = { converted: 0, skipped: 0, undecryptable: [] as typeof undecryptable, unreadable: [] as string[] }
      for (const row of rows) {
        const plan = job.plan(row)
        if (plan.kind === "undecryptable") counts.undecryptable.push({ key: job.key(row), id: job.id(row) })
        else if (plan.kind === "unreadable") counts.unreadable.push(job.id(row))
        else if (plan.kind === "update") {
          position.id = job.id(row)
          await options.beforeWrite?.(job.name, job.id(row))
          if (await job.update(tx, row, plan.set)) counts.converted++
          else counts.skipped++
        }
      }
      position.id = null
      return { rows, counts }
    })
    if (!batch) return "locked"

    summary.scanned += batch.rows.length
    summary.converted += batch.counts.converted
    summary.skipped += batch.counts.skipped
    summary.failed += batch.counts.undecryptable.length + batch.counts.unreadable.length
    undecryptable.push(...batch.counts.undecryptable)
    unreadable.push(...batch.counts.unreadable)
    // The cursor moves past every row read, converted or not, so each run ends.
    const last = batch.rows.at(-1)
    if (!last || batch.rows.length < batchSize) break
    after = last
  }

  if (unreadable.length > 0) {
    logger.error(
      { table: job.name, count: unreadable.length, ids: loggedIds(unreadable) },
      "[TG-REENCRYPT] rows with v2 values that do not decrypt: kept"
    )
  }
  if (undecryptable.length === 0) return "done"

  const ids = undecryptable.map(({ id }) => id)
  if (!withinSafetyLimit(summary.failed, summary.scanned)) {
    logger.error(
      { table: job.name, failed: summary.failed, scanned: summary.scanned, ids: loggedIds(ids) },
      "[TG-REENCRYPT] too many rows cannot be decrypted, is ENCRYPTION_KEY right? Nothing deleted, stopping"
    )
    return "aborted"
  }

  const deleted: string[] = []
  for (let start = 0; start < undecryptable.length; start += batchSize) {
    const chunk = undecryptable.slice(start, start + batchSize)
    const result = await db.transaction(async (tx) => {
      if (!(await tryLock(tx))) return null
      const removed: string[] = []
      let skipped = 0
      for (const { key, id } of chunk) {
        position.id = id
        // Read again under the lock: a row the bot rewrote since the scan is no longer one to delete.
        const row = await job.load(tx, key)
        if (row && job.plan(row).kind === "undecryptable" && (await job.remove(tx, row))) removed.push(id)
        else skipped++
      }
      position.id = null
      return { removed, skipped }
    })
    if (!result) return "locked"
    deleted.push(...result.removed)
    summary.deleted += result.removed.length
    summary.skipped += result.skipped
  }
  if (deleted.length > 0) {
    logger.warn(
      { table: job.name, count: deleted.length, ids: loggedIds(deleted) },
      "[TG-REENCRYPT] deleted rows that cannot be decrypted"
    )
  }
  return "done"
}

const describe = (name: TableName, s: TableSummary) =>
  `${name} converted=${s.converted} skipped=${s.skipped} deleted=${s.deleted} failed=${s.failed} ` +
  `remaining=${s.remaining ?? "unknown"}`

/** Converts every Telegram row still in the legacy format, and logs one summary line. Never throws. */
export async function reencryptTelegramData(db: Database, options: ReencryptOptions = {}): Promise<ReencryptSummary> {
  const summary: ReencryptSummary = { status: "completed", tg_users: emptySummary(), tg_messages: emptySummary() }
  const position: Position = { table: null, id: null }
  const tables = [
    () => runTable(db, usersJob, summary.tg_users, options, position),
    () => runTable(db, messagesJob, summary.tg_messages, options, position),
  ]

  try {
    for (const run of tables) {
      const outcome = await run()
      if (outcome !== "done") {
        summary.status = outcome
        break
      }
    }
  } catch (error) {
    summary.status = "aborted"
    logger.error(
      { ...position, error: loggableError(error) },
      "[TG-REENCRYPT] stopped by an error, the current batch was rolled back"
    )
  }

  const counted: Pick<TableJob<unknown, unknown, unknown>, "name" | "remaining">[] = [usersJob, messagesJob]
  for (const job of counted) {
    try {
      summary[job.name].remaining = await job.remaining(db)
    } catch (error) {
      logger.error({ table: job.name, error: loggableError(error) }, "[TG-REENCRYPT] cannot count the rows not in v2")
    }
  }

  const line = `[TG-REENCRYPT] ${summary.status}: ${describe("tg_users", summary.tg_users)}; ${describe("tg_messages", summary.tg_messages)}`
  if (summary.status === "aborted") logger.error(summary, line)
  else logger.info(summary, line)
  return summary
}
