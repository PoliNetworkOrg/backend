/**
 * Group search from prepared text: `common_group_search_prepared` holds each group's folded title, labels and words
 * (drizzle/0076_group_search_prepared.sql), so an eligible search reads them instead of deriving them for every group.
 * `searchGroups` (./search.ts) decides per request; README.md, "Prepared search", describes how.
 */
import { type SQL, sql } from "drizzle-orm"
import { DB, SCHEMA } from "@/db"
import { GROUP_SEARCH_FORMAT_VERSION } from "@/db/schema/common/group-search"
import { logger } from "@/logger"
import { type GroupPlatform, groupKey, type RankableGroup, type Ranked } from "./ranking"

const PREPARED = SCHEMA.COMMON.groupSearchPrepared
const STATE = SCHEMA.COMMON.groupSearchState
const INVALIDATIONS = SCHEMA.COMMON.groupSearchInvalidations
const TG_GROUPS = SCHEMA.TG.groups
const WA_GROUPS = SCHEMA.WA.waGroups

/**
 * How searches are served: `mode` and the share, `percent`, of eligible searches `prepared` mode serves from the
 * prepared text (the others are compared). Fixed in production ({@link GROUP_SEARCH_SERVING}); tests and the replay
 * (scripts/group-search-replay.ts) choose one to measure a path on its own.
 */
export type GroupSearchMode = "live" | "compare" | "prepared"
export type GroupSearchServing = { mode: GroupSearchMode; percent: number }

/** The share of eligible searches, in percent, that run `compare`: the mismatch breaker's signal. */
export const COMPARE_SAMPLE_PERCENT = 1

/**
 * Production serving: eligible searches read the prepared text, except a fixed {@link COMPARE_SAMPLE_PERCENT} % sample
 * that serves the live result and compares the prepared one with it. After a difference trips the breaker, every
 * eligible search runs `compare`, which serves the live result, until the process restarts.
 */
export const GROUP_SEARCH_SERVING: GroupSearchServing = { mode: "prepared", percent: 100 - COMPARE_SAMPLE_PERCENT }

/**
 * The searches the prepared text serves: a public one (no hidden groups), with words to find and without label
 * filters. The others (hidden-inclusive dashboard searches, label filters, empty or punctuation-only queries) keep the
 * live query.
 */
export function preparedEligible(
  search: { includeHidden: boolean; requiredLabels?: string[]; excludedLabels?: string[] },
  tokenCount: number
): boolean {
  return !search.includeHidden && tokenCount > 0 && !search.requiredLabels?.length && !search.excludedLabels?.length
}

/**
 * How a search runs. `live`: the live query alone (searches that are not eligible). `prepared`: one statement that
 * returns the prepared rows only if they are ready in its own snapshot; if they are not, the live query runs next, on its
 * own. `compare`: one statement that runs both, so the live result is served and the prepared one is compared with it on
 * the same snapshot. With {@link GROUP_SEARCH_SERVING}, `random` picks the compared sample: `random() * 100 <
 * percent` serves prepared.
 */
export type SearchPath = "live" | "prepared" | "compare"

export function searchPath(eligible: boolean, serving: GroupSearchServing, random: () => number): SearchPath {
  if (!eligible || serving.mode === "live") return "live"
  if (serving.mode === "prepared" && !breaker && random() * 100 < serving.percent) return "prepared"
  return "compare"
}

// --- Readiness per group ---
//
// A pending invalidation names one group (platform and source id), every group of a platform (source id null) or every
// group (both null). Prepared rows stay valid for the groups no pending invalidation names: every change to a group's
// text appends one naming it, in the writer's transaction, and the refresh deletes only those its snapshot saw. So in any
// snapshot, a group not named by a visible invalidation still has the text of the last visible refresh. A search reads
// that text for those groups, derives it live for the named ones (and for any group without a prepared row), in one
// statement. Only an invalidation of a whole platform it searches, a format change or too long a backlog send it to the
// live query.

/** The most pending invalidations a search reads (of any platform, duplicates included): beyond it, the live query serves. */
export const PENDING_LIMIT = 5000
/** The most groups a search derives live next to the prepared rows: beyond it, the live query serves. */
export const DERIVED_LIMIT = 1000

type PlatformSql = {
  /** The materialized CTE of the platform's groups to derive live. */
  stale: SQL
  table: typeof TG_GROUPS | typeof WA_GROUPS
  id: typeof TG_GROUPS.telegramId | typeof WA_GROUPS.id
  /** The current row's columns, as the live query returns them. */
  columns: SQL
}

const PLATFORM_SQL: Record<GroupPlatform, PlatformSql> = {
  tg: {
    stale: sql.raw("stale_tg"),
    table: TG_GROUPS,
    id: TG_GROUPS.telegramId,
    columns: sql`${TG_GROUPS.telegramId} AS id, 'tg' AS type, ${TG_GROUPS.title} AS title, ${TG_GROUPS.tag} AS tag,
      ${TG_GROUPS.link} AS link, ${TG_GROUPS.hide} AS hide`,
  },
  wa: {
    stale: sql.raw("stale_wa"),
    table: WA_GROUPS,
    id: WA_GROUPS.id,
    columns: sql`${WA_GROUPS.id} AS id, 'wa' AS type, ${WA_GROUPS.title} AS title, NULL::varchar AS tag,
      ${WA_GROUPS.link} AS link, ${WA_GROUPS.hide} AS hide`,
  },
}

// Constants of the statement's shape are written as literals, not parameters, so that a prepared statement's generic plan
// still knows them: which platform a branch reads, and the limits.
const literal = (value: GroupPlatform | number) => sql.raw(typeof value === "number" ? String(value) : `'${value}'`)

const platformsOf = (platforms: readonly GroupPlatform[]) => {
  const searched = (["tg", "wa"] as const).filter((platform) => platforms.includes(platform))
  if (searched.length === 0) throw new Error("Group search needs a platform")
  return searched
}

/**
 * The CTEs of the readiness per group, for `platforms`, all in the statement's snapshot:
 * - `pending`: the invalidations, of any platform, at most `PENDING_LIMIT` + 1 (a bounded scan);
 * - `stale_tg`, `stale_wa`: the groups to derive live: named by a pending invalidation, or without a prepared row in
 *   this format; at most `DERIVED_LIMIT` + 1, so the plan's estimated cost stays bounded whatever the backlog;
 * - `gate`: `ready` when the format matches, no invalidation covers a searched platform as a whole, and both limits
 *   hold;
 *   `stale`, the number of groups to derive live (null when not ready for another reason).
 * Every limit is checked on one more row than allowed, so a truncated CTE is never served.
 */
export function readinessPerGroup(platforms: readonly GroupPlatform[]): SQL {
  const searched = platformsOf(platforms)
  const wholePlatform = sql`source_id IS NULL AND (platform IS NULL OR platform IN (${sql.join(
    searched.map((platform) => literal(platform)),
    sql`, `
  )}))`
  const stale = searched.map((platform) => {
    const { stale, table, id } = PLATFORM_SQL[platform]
    return sql`${stale} AS MATERIALIZED (
      (SELECT source_id FROM pending WHERE platform = ${literal(platform)} AND source_id IS NOT NULL
      UNION
      SELECT ${id} FROM ${table} WHERE NOT EXISTS (SELECT 1 FROM ${PREPARED} WHERE ${PREPARED.platform} = ${literal(platform)}
        AND ${PREPARED.sourceId} = ${id} AND ${PREPARED.formatVersion} = ${GROUP_SEARCH_FORMAT_VERSION}))
      LIMIT ${literal(DERIVED_LIMIT + 1)}
    )`
  })
  const staleCount = sql.join(
    searched.map((platform) => sql`(SELECT count(*) FROM ${PLATFORM_SQL[platform].stale})`),
    sql` + `
  )
  // The first PENDING_LIMIT + 1 invalidations of any platform, so the scan stays bounded whatever the backlog.
  return sql`pending AS MATERIALIZED (
      SELECT ${INVALIDATIONS.platform} AS platform, ${INVALIDATIONS.sourceId} AS source_id FROM ${INVALIDATIONS}
      LIMIT ${literal(PENDING_LIMIT + 1)}
    ),
    ${sql.join(stale, sql`, `)},
    gate AS MATERIALIZED (
      SELECT checked AND stale <= ${literal(DERIVED_LIMIT)} AS ready, stale::int AS stale FROM (
        SELECT checked, CASE WHEN checked THEN ${staleCount} END AS stale FROM (
          SELECT coalesce((SELECT ${STATE.formatVersion} = ${GROUP_SEARCH_FORMAT_VERSION} FROM ${STATE}
              WHERE ${STATE.id} = 1), false)
            AND NOT EXISTS (SELECT 1 FROM pending WHERE ${wholePlatform})
            AND (SELECT count(*) FROM pending) <= ${literal(PENDING_LIMIT)} AS checked
        ) checks
      ) counted
    )`
}

/**
 * The prepared candidates, in the live query's columns, for the CTEs of `readinessPerGroup`. For a group no pending
 * invalidation names, the derived text comes from its prepared row; for the others it is derived live, one group at a
 * time, from `common_group_search_source`, the view the refresh itself builds from. Everything else (title, tag, invite
 * link, visibility) comes from the group's current row on the same platform, where hidden groups are filtered out.
 * `matches` and `similarity` are the live query's own conditions on `words`.
 */
export function preparedCandidates(platforms: readonly GroupPlatform[], matches: SQL[], similarity: SQL): SQL {
  const branches = platformsOf(platforms).flatMap((platform) => {
    const { stale, table, id, columns } = PLATFORM_SQL[platform]
    return [
      sql`SELECT ${columns}, ${PREPARED.labels} AS labels, ${PREPARED.searchTitle} AS search_title,
          ${PREPARED.words} AS words, ${PREPARED.otherWords} AS other_words
        FROM ${PREPARED} JOIN ${table} ON ${PREPARED.platform} = ${literal(platform)} AND ${PREPARED.sourceId} = ${id}
        WHERE ${PREPARED.formatVersion} = ${GROUP_SEARCH_FORMAT_VERSION} AND NOT ${table.hide}
          AND NOT EXISTS (SELECT 1 FROM ${stale} WHERE ${stale}.source_id = ${PREPARED.sourceId})`,
      // OFFSET 0 keeps the lookup per group: PostgreSQL would otherwise derive the view for every group of the platform,
      // to filter it by the query's words before joining it to the few groups it needs.
      sql`SELECT ${columns}, derived.labels, derived.search_title, derived.words, derived.other_words
        FROM ${stale} JOIN ${table} ON ${id} = ${stale}.source_id
        CROSS JOIN LATERAL (
          SELECT source.labels, source.search_title, source.words, source.other_words
          FROM common_group_search_source source
          WHERE source.platform = ${literal(platform)} AND source.source_id = ${stale}.source_id OFFSET 0
        ) derived
        WHERE NOT ${table.hide}`,
    ]
  })
  return sql`SELECT id, type, title, tag, link, hide, labels, (${similarity})::float8 AS similarity, search_title,
      other_words AS search_other_words
    FROM (${sql.join(branches, sql` UNION ALL `)}) prepared_found
    ${matches.length ? sql`WHERE ${sql.join(matches, sql` AND `)}` : sql``}`
}

/**
 * One statement, so the readiness and the read share a snapshot: the prepared candidates only if they are ready per
 * group (`readinessPerGroup`), the live rows too when comparing, and a last `gate` row with the readiness and the number
 * of groups derived live. PostgreSQL evaluates `gate` once, and skips the prepared branch when its one-time filter is
 * false.
 *
 * To serve, the live query stays out of the statement: its estimated cost would count even unexecuted, and above
 * `jit_above_cost` PostgreSQL would compile the whole plan on every search (about 40 ms). A search that finds the text
 * not ready runs the live query next, which needs no readiness of its own. The groups derived live inside it are
 * bounded by `DERIVED_LIMIT`, and so is their share of the estimated cost.
 */
export function gatedSearch(platforms: readonly GroupPlatform[], prepared: SQL, compareWith?: SQL): SQL {
  return sql`WITH ${readinessPerGroup(platforms)}
    SELECT 'prepared' AS source, NULL::boolean AS ready, NULL::int AS stale, prepared.* FROM (${prepared}) prepared
    WHERE (SELECT ready FROM gate)
    ${compareWith ? sql`UNION ALL SELECT 'live', NULL::boolean, NULL::int, live.* FROM (${compareWith}) live` : sql``}
    UNION ALL
    SELECT 'gate', ready, stale, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL FROM gate`
}

/** Splits the rows of `gatedSearch` by the branch that produced them. */
export function splitGated<R extends { source: string; ready: boolean | null; stale: number | null }>(
  rows: readonly R[]
) {
  const split = { ready: false, stale: 0, prepared: [] as R[], live: [] as R[] }
  for (const row of rows)
    if (row.source === "gate") {
      split.ready = row.ready === true
      split.stale = Number(row.stale ?? 0)
    } else if (row.source === "prepared") split.prepared.push(row)
    else split.live.push(row)
  return split
}

// --- Comparison ---

type Compared = Ranked<RankableGroup & { link: string | null; hide: boolean }>

/**
 * What differed between a live and a prepared search on the same snapshot, as counts and field names only: never the
 * query, a title, a label or an id.
 */
export type SearchDifference = {
  platforms: string
  limit: number
  candidates: { live: number; prepared: number }
  /** Groups only the live search found, and only the prepared one. */
  missing: number
  extra: number
  /** Groups both found, with another value in some field (title, labels, similarity, a score part...). */
  changed: number
  fields: string[]
  /** Whether the ranked order, and the returned page, differ. */
  order: boolean
  output: boolean
}

/** The paths of the fields that differ; arrays count as one value. */
function differingFields(a: unknown, b: unknown, path = ""): string[] {
  if (Object.is(a, b)) return []
  if (Array.isArray(a) && Array.isArray(b))
    return a.length === b.length && a.every((value, i) => differingFields(value, b[i]).length === 0)
      ? []
      : [path || "value"]
  if (a && b && typeof a === "object" && typeof b === "object" && !Array.isArray(a) && !Array.isArray(b)) {
    const keys = new Set([...Object.keys(a), ...Object.keys(b)])
    return [...keys].flatMap((key) =>
      differingFields(
        (a as Record<string, unknown>)[key],
        (b as Record<string, unknown>)[key],
        path ? `${path}.${key}` : key
      )
    )
  }
  return [path || "value"]
}

/** Compares two ranked candidate lists, every field, score and position; null if they are equal. */
export function compareSearches(
  live: readonly Compared[],
  prepared: readonly Compared[],
  shape: { platforms: readonly GroupPlatform[]; limit: number }
): SearchDifference | null {
  const preparedByKey = new Map(prepared.map((group) => [groupKey(group), group]))
  const liveKeys = new Set(live.map(groupKey))
  const fields = new Set<string>()
  let missing = 0
  let changed = 0
  for (const group of live) {
    const other = preparedByKey.get(groupKey(group))
    if (!other) {
      missing++
      continue
    }
    const differing = differingFields(group, other)
    if (differing.length > 0) changed++
    for (const field of differing) fields.add(field)
  }
  const extra = prepared.filter((group) => !liveKeys.has(groupKey(group))).length
  const sameAt = (list: readonly Compared[], other: readonly Compared[], i: number) =>
    groupKey(list[i]) === groupKey(other[i]) && differingFields(list[i], other[i]).length === 0
  const order = live.length !== prepared.length || live.some((group, i) => groupKey(group) !== groupKey(prepared[i]))
  const page = Math.min(shape.limit, Math.max(live.length, prepared.length))
  const output =
    Math.min(live.length, shape.limit) !== Math.min(prepared.length, shape.limit) ||
    Array.from({ length: page }, (_, i) => i).some((i) => !sameAt(live, prepared, i))
  if (missing === 0 && extra === 0 && changed === 0 && !order && !output) return null
  return {
    platforms: [...shape.platforms].sort().join("+"),
    limit: shape.limit,
    candidates: { live: live.length, prepared: prepared.length },
    missing,
    extra,
    changed,
    fields: [...fields].sort(),
    order,
    output,
  }
}

/** The SQLSTATE of a PostgreSQL error, looking through the driver's wrappers. */
export function sqlState(error: unknown): string | undefined {
  for (let cause = error; cause && typeof cause === "object"; cause = (cause as { cause?: unknown }).cause)
    if ("errno" in cause && typeof cause.errno === "string" && /^[0-9A-Z]{5}$/.test(cause.errno)) return cause.errno
  return undefined
}

// --- Process state: counters and the breaker ---

export type PreparedSearchCounters = {
  /** Searches that ran the live query alone: not eligible, or `live` mode. */
  live: number
  /** Eligible searches served from the prepared text. */
  prepared: number
  /**
   * Searches served or compared from the prepared text while pending invalidations named some of the searched groups
   * (or some had no prepared row): those groups were derived live in the same statement.
   */
  partial: number
  /**
   * Searches sent to the prepared text that found it not ready (another format, an invalidation of a whole searched
   * platform, or a backlog beyond the limits), and ran the live query next.
   */
  fallback: number
  /** Comparisons made, and those skipped because the prepared text was not ready. */
  compared: number
  notReady: number
  mismatches: number
  /** Statements that failed and were retried with the live query alone. */
  errors: number
}

const counters: PreparedSearchCounters = {
  live: 0,
  prepared: 0,
  partial: 0,
  fallback: 0,
  compared: 0,
  notReady: 0,
  mismatches: 0,
  errors: 0,
}
let breaker: { since: string; reason: "mismatch" } | null = null
let lastDifference: SearchDifference | null = null

export function countSearch(counter: keyof PreparedSearchCounters) {
  counters[counter]++
}

/** A difference stops this process from serving prepared text until it restarts (or `resetPreparedSearch`). */
export function recordDifference(difference: SearchDifference) {
  counters.mismatches++
  lastDifference = difference
  if (breaker) {
    logger.debug({ difference }, "[groups] prepared search differs from the live one")
    return
  }
  breaker = { since: new Date().toISOString(), reason: "mismatch" }
  logger.error({ difference }, "[groups] prepared search differs from the live one: serving the live search only")
}

export function preparedSearchState() {
  return { counters: { ...counters }, breaker, lastDifference }
}

/** Zeroes the counters and closes the breaker: for tests, or an operator after fixing a mismatch. */
export function resetPreparedSearch() {
  for (const key of Object.keys(counters) as (keyof PreparedSearchCounters)[]) counters[key] = 0
  breaker = null
  lastDifference = null
}

// --- Stored state ---

export type PreparedTextState = {
  /** Whether the prepared text is clean: built in this format, and no invalidation left. The refresher rebuilds otherwise. */
  ready: boolean
  /**
   * Whether eligible searches of both platforms are served from it now (`readinessPerGroup`): the format matches, no
   * invalidation covers a whole platform, and the backlog is within the limits. True also while invalidations name some
   * groups, which are then derived live.
   */
  servable: boolean
  /** The groups a search of both platforms derives live now, null when not servable for another reason. */
  stale: number | null
  formatVersion: number | null
  expectedFormatVersion: number
  rows: number
  /** Since the last refresh, null before the first one. */
  ageMs: number | null
  /** Invalidations not yet refreshed, and the age of the oldest. */
  backlog: number
  backlogAgeMs: number | null
}

type StateRow = {
  ready: boolean
  servable: boolean
  stale: number | string | null
  format_version: number | null
  rows: number | string | null
  age_ms: number | string | null
  backlog: number | string
  backlog_age_ms: number | string | null
}

const toNumber = (value: number | string | null) => (value === null ? null : Number(value))

/** The readiness, age and backlog of the prepared text, read in one statement. */
export async function readPreparedText(db: Pick<typeof DB, "execute"> = DB): Promise<PreparedTextState> {
  const since = (column: SQL) => sql`(extract(epoch FROM statement_timestamp() - ${column}) * 1000)::float8`
  const [row] = (await db.execute(sql`WITH ${readinessPerGroup(["tg", "wa"])}
    SELECT common_group_search_ready(${GROUP_SEARCH_FORMAT_VERSION}) AS ready,
      (SELECT ready FROM gate) AS servable, (SELECT stale FROM gate) AS stale, s.format_version, s.rows, ${since(sql`s.refreshed_at`)} AS age_ms,
      (SELECT count(*) FROM ${INVALIDATIONS})::int AS backlog,
      ${since(sql`(SELECT min(${INVALIDATIONS.createdAt}) FROM ${INVALIDATIONS})`)} AS backlog_age_ms
    FROM (SELECT 1) one LEFT JOIN ${STATE} s ON s.id = 1`)) as unknown as StateRow[]
  return {
    ready: row.ready === true,
    servable: row.servable === true,
    stale: toNumber(row.stale),
    formatVersion: toNumber(row.format_version),
    expectedFormatVersion: GROUP_SEARCH_FORMAT_VERSION,
    rows: Number(row.rows ?? 0),
    ageMs: toNumber(row.age_ms),
    backlog: Number(row.backlog),
    backlogAgeMs: toNumber(row.backlog_age_ms),
  }
}

/** For a status endpoint or a log line: the serving, this process's counters and the stored state. */
export async function groupSearchStatus(db: Pick<typeof DB, "execute"> = DB) {
  return {
    serving: GROUP_SEARCH_SERVING,
    ...preparedSearchState(),
    ...(await readPreparedText(db)),
  }
}
