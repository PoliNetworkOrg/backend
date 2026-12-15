import { sql } from "drizzle-orm"
import { bigint, check, integer, primaryKey, smallint, text, timestamp, varchar } from "drizzle-orm/pg-core"
import { createTable } from "../create-table"

/**
 * The format of `groupSearchPrepared`, as `common_group_search_refresh()` builds it (drizzle/0076_group_search_prepared.sql).
 * Change the derivation only together with this number and a migration that redefines the SQL functions.
 */
export const GROUP_SEARCH_FORMAT_VERSION = 1

/**
 * The search text of every group of both platforms, hidden ones included, derived the way `src/groups/search.ts` derives
 * it for a non-empty query. Only derived text and the source key: title, tag, link and visibility are read live from the
 * group's own row. Rebuilt in full by `common_group_search_refresh()`; nothing else writes it.
 */
export const groupSearchPrepared = createTable.common(
  "group_search_prepared",
  {
    platform: varchar({ length: 2 }).$type<"tg" | "wa">().notNull(),
    /** `tg_groups.telegram_id` or `wa_groups.group_id`. */
    sourceId: bigint("source_id", { mode: "number" }).notNull(),
    formatVersion: integer("format_version").notNull(),
    /** The group's labels, sorted as `ORDER BY label`. */
    labels: text().array().notNull(),
    /** `search_title`: the folded title. */
    searchTitle: text("search_title").notNull(),
    /** `words`: folded title, tag split at camel case and labels, as words separated by single spaces. */
    words: text().notNull(),
    /** `search_other_words`: the words of the tag, then of the labels. */
    otherWords: text("other_words").array().notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.platform, t.sourceId] }),
    check("common_group_search_prepared_platform_check", sql`${t.platform} IN ('tg', 'wa')`),
  ]
)

/**
 * Append-only: a trigger adds a row, in the writer's transaction, whenever a change can alter a group's search text.
 * `sourceId` null: every group of `platform`; both null: every group. The refresh deletes the rows its snapshot saw.
 */
export const groupSearchInvalidations = createTable.common(
  "group_search_invalidations",
  {
    id: bigint({ mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
    platform: varchar({ length: 2 }).$type<"tg" | "wa">(),
    sourceId: bigint("source_id", { mode: "number" }),
    /** The table and operation, e.g. `tg_groups:update`. For diagnosis only. */
    reason: varchar({ length: 64 }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check(
      "common_group_search_invalidations_scope_check",
      sql`(${t.platform} IS NULL OR ${t.platform} IN ('tg', 'wa')) AND (${t.sourceId} IS NULL OR ${t.platform} IS NOT NULL)`
    ),
  ]
)

/** One row: the format and time of the last refresh. Prepared reads are ready when the format matches and no invalidation is left. */
export const groupSearchState = createTable.common(
  "group_search_state",
  {
    id: smallint().primaryKey().default(1),
    /** Null until the first refresh. */
    formatVersion: integer("format_version"),
    refreshedAt: timestamp("refreshed_at", { withTimezone: true }),
    rows: integer().notNull().default(0),
  },
  (t) => [check("common_group_search_state_single_check", sql`${t.id} = 1`)]
)
