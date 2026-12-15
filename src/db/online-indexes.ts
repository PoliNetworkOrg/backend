/**
 * Indexes built online (CREATE INDEX CONCURRENTLY) by the pre-deploy step, before the transactional migration batch.
 *
 * A plain CREATE INDEX holds a SHARE lock on the table for the whole build, so it blocks every insert, update and
 * delete. CREATE INDEX CONCURRENTLY does not, but it cannot run inside a transaction, and Drizzle applies all pending
 * migrations in one. So the owning migration is written to adopt an identical, valid index built beforehand, and to
 * create it itself only on a database that has none (a fresh install, where the table is empty): see
 * drizzle/0074_tg_messages_author_timestamp.sql. Register such an index here, with the definition the migration
 * expects, and the pre-step builds it while the previous release keeps serving.
 *
 * Only register an index on a table, and columns, that the previous release already has. On a database without the
 * table the pre-step skips the index and the migration creates it.
 */
export type OnlineIndex = {
  /** The index name, unquoted. It lives in the table's schema. */
  name: string
  /** The table, unquoted, resolved through the search path as the migrations resolve it. */
  table: string
  /**
   * The access method and key exactly as `pg_get_indexdef` prints them after `USING`, e.g.
   * `btree (author_id, "timestamp" DESC)`. The build runs this text, and the result must print it back unchanged.
   */
  using: string
  /** Journal tag of the migration that creates the index on a fresh database and adopts a pre-built one. */
  migration: string
}

export const ONLINE_INDEXES: readonly OnlineIndex[] = [
  {
    // Admin's history of one user across every chat (tg.messages.getLastByUser without chatId).
    name: "tg_messages_author_timestamp_idx",
    table: "tg_messages",
    using: 'btree (author_id, "timestamp" DESC)',
    migration: "0074_tg_messages_author_timestamp",
  },
  {
    // A user's moderation history and the retention sweep's revocation lookups (lane A6).
    name: "tg_audit_log_target_type_idx",
    table: "tg_audit_log",
    using: "btree (target_id, type)",
    migration: "0077_tg_audit_log_target_type",
  },
]
