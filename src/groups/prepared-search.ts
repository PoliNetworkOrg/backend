/**
 * Group search from prepared text: `common_group_search_prepared` holds each group's folded title, labels and words
 * (drizzle/0076_group_search_prepared.sql), so an eligible search reads them instead of deriving them for every group.
 * `searchGroups` (./search.ts) decides per request; README.md, "Prepared search", describes the switches.
 */
import { type SQL, sql } from "drizzle-orm"
import { DB, SCHEMA } from "@/db"
import { GROUP_SEARCH_FORMAT_VERSION } from "@/db/schema/common/group-search"
import { env } from "@/env"
import { logger } from "@/logger"
import { type GroupPlatform, groupKey, type RankableGroup, type Ranked } from "./ranking"

const PREPARED = SCHEMA.COMMON.groupSearchPrepared
const STATE = SCHEMA.COMMON.groupSearchState
const INVALIDATIONS = SCHEMA.COMMON.groupSearchInvalidations
const TG_GROUPS = SCHEMA.TG.groups
const WA_GROUPS = SCHEMA.WA.waGroups

export type GroupSearchMode = "live" | "compare" | "prepared"
export type GroupSearchServing = { mode: GroupSearchMode; percent: number }

/** `GROUP_SEARCH_MODE` and `GROUP_SEARCH_PERCENT`. */
export const groupSearchServing = (): GroupSearchServing => ({
  mode: env.GROUP_SEARCH_MODE,
  percent: env.GROUP_SEARCH_PERCENT,
})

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
 * How a search runs. `live`: the live query alone. `prepared`: one statement that returns the prepared rows only if they
 * are ready in its own snapshot; if they are not, the live query runs next, on its own. `compare`: one statement that
 * runs both, so the live result is served and the prepared one is compared with it on the same snapshot.
 */
export type SearchPath = "live" | "prepared" | "compare"

export function searchPath(eligible: boolean, serving: GroupSearchServing, random: () => number): SearchPath {
  if (!eligible || serving.mode === "live") return "live"
  if (serving.mode === "prepared" && !breaker && random() * 100 < serving.percent) return "prepared"
  return "compare"
}

/**
 * The prepared candidates, in the live query's columns: the derived text from the prepared row, everything else (title,
 * tag, invite link, visibility) from the group's current row on the same platform. `matches` and `similarity` are the
 * live query's own conditions on `words`.
 */
export function preparedCandidates(platforms: readonly GroupPlatform[], matches: SQL[], similarity: SQL): SQL {
  const ready = sql`${PREPARED.formatVersion} = ${GROUP_SEARCH_FORMAT_VERSION}`
  const derived = sql`${PREPARED.labels} AS labels, ${PREPARED.searchTitle} AS search_title, ${PREPARED.words} AS words,
    ${PREPARED.otherWords} AS other_words`
  const branches: SQL[] = []
  if (platforms.includes("tg"))
    branches.push(sql`SELECT ${TG_GROUPS.telegramId} AS id, 'tg' AS type, ${TG_GROUPS.title} AS title,
      ${TG_GROUPS.tag} AS tag, ${TG_GROUPS.link} AS link, ${TG_GROUPS.hide} AS hide, ${derived}
      FROM ${PREPARED} JOIN ${TG_GROUPS} ON ${PREPARED.platform} = 'tg' AND ${PREPARED.sourceId} = ${TG_GROUPS.telegramId}
      WHERE ${ready} AND NOT ${TG_GROUPS.hide}`)
  if (platforms.includes("wa"))
    branches.push(sql`SELECT ${WA_GROUPS.id} AS id, 'wa' AS type, ${WA_GROUPS.title} AS title,
      NULL::varchar AS tag, ${WA_GROUPS.link} AS link, ${WA_GROUPS.hide} AS hide, ${derived}
      FROM ${PREPARED} JOIN ${WA_GROUPS} ON ${PREPARED.platform} = 'wa' AND ${PREPARED.sourceId} = ${WA_GROUPS.id}
      WHERE ${ready} AND NOT ${WA_GROUPS.hide}`)
  if (branches.length === 0) throw new Error("Group search needs a platform")
  return sql`SELECT id, type, title, tag, link, hide, labels, (${similarity})::float8 AS similarity, search_title,
      other_words AS search_other_words
    FROM (${sql.join(branches, sql` UNION ALL `)}) prepared_found
    ${matches.length ? sql`WHERE ${sql.join(matches, sql` AND `)}` : sql``}`
}

/**
 * One statement, so the readiness check and the read share a snapshot: the prepared rows only if they are ready (built
 * in this format, and no invalidation since), the live rows too when comparing, and a last `gate` row with the
 * readiness. PostgreSQL evaluates `gate` once, and skips the prepared branch when its one-time filter is false.
 *
 * To serve, the live query stays out of the statement: its estimated cost would count even unexecuted, and above
 * `jit_above_cost` PostgreSQL would compile the whole plan on every search (about 40 ms). A search that finds the text
 * not ready runs the live query next, which needs no readiness of its own.
 */
export function gatedSearch(prepared: SQL, compareWith?: SQL): SQL {
  return sql`WITH gate AS MATERIALIZED (SELECT common_group_search_ready(${GROUP_SEARCH_FORMAT_VERSION}) AS ready)
    SELECT 'prepared' AS source, NULL::boolean AS ready, prepared.* FROM (${prepared}) prepared
    WHERE (SELECT ready FROM gate)
    ${compareWith ? sql`UNION ALL SELECT 'live', NULL::boolean, live.* FROM (${compareWith}) live` : sql``}
    UNION ALL
    SELECT 'gate', ready, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL FROM gate`
}

/** Splits the rows of `gatedSearch` by the branch that produced them. */
export function splitGated<R extends { source: string; ready: boolean | null }>(rows: readonly R[]) {
  const split = { ready: false, prepared: [] as R[], live: [] as R[] }
  for (const row of rows)
    if (row.source === "gate") split.ready = row.ready === true
    else if (row.source === "prepared") split.prepared.push(row)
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
  /** Searches sent to the prepared text that found it not ready, and ran the live query in the same statement. */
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
  /** Whether prepared reads may be served now: built in this format, and no invalidation left. */
  ready: boolean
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
  const [row] = (await db.execute(sql`SELECT common_group_search_ready(${GROUP_SEARCH_FORMAT_VERSION}) AS ready,
      s.format_version, s.rows, ${since(sql`s.refreshed_at`)} AS age_ms,
      (SELECT count(*) FROM ${INVALIDATIONS})::int AS backlog,
      ${since(sql`(SELECT min(${INVALIDATIONS.createdAt}) FROM ${INVALIDATIONS})`)} AS backlog_age_ms
    FROM (SELECT 1) one LEFT JOIN ${STATE} s ON s.id = 1`)) as unknown as StateRow[]
  return {
    ready: row.ready === true,
    formatVersion: toNumber(row.format_version),
    expectedFormatVersion: GROUP_SEARCH_FORMAT_VERSION,
    rows: Number(row.rows ?? 0),
    ageMs: toNumber(row.age_ms),
    backlog: Number(row.backlog),
    backlogAgeMs: toNumber(row.backlog_age_ms),
  }
}

/** For a status endpoint or a log line: the switches, this process's counters and the stored state. */
export async function groupSearchStatus(db: Pick<typeof DB, "execute"> = DB) {
  return {
    serving: groupSearchServing(),
    refresh: env.GROUP_SEARCH_REFRESH,
    ...preparedSearchState(),
    ...(await readPreparedText(db)),
  }
}
