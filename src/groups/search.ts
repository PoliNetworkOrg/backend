import { not, type SQL, sql } from "drizzle-orm"
import { z } from "zod"
import { DB, SCHEMA } from "@/db"
import { env } from "@/env"
import { logger } from "@/logger"
import { runCancellable } from "@/runtime/sql"
import { withinLimit } from "@/utils/wait"
import { type ExamNames, groupExamNames } from "./exam-names"
import {
  compareSearches,
  countSearch,
  GROUP_SEARCH_SERVING,
  type GroupSearchServing,
  gatedSearch,
  preparedCandidates,
  preparedEligible,
  recordDifference,
  searchPath,
  splitGated,
  sqlState,
} from "./prepared-search"
import {
  currentAcademicYear,
  type GroupBadge,
  type GroupPlatform,
  type GroupSignals,
  groupBadges,
  groupKey,
  type QueryToken,
  queryTokens,
  type RankableGroup,
  type Ranked,
  rankGroups,
  type SearchContext,
} from "./ranking"
import { groupSignals } from "./signals"

const TG_GROUPS = SCHEMA.TG.groups
const TG_LABELS = SCHEMA.TG.tgGroupLabelRelations
const WA_GROUPS = SCHEMA.WA.waGroups
const WA_LABELS = SCHEMA.WA.waGroupLabelRelations
const TG_EXAMS = SCHEMA.TG.tgGroupExamLinks
const WA_EXAMS = SCHEMA.WA.waGroupExamLinks
const LABELS = SCHEMA.COMMON.groupLabels

/** The optional `context` input of both search procedures. It only reorders results, and is never logged or stored. */
export const searchContextSchema = z
  .object({
    course: z.string().trim().min(1).max(128).optional(),
    campus: z.string().trim().min(1).max(64).optional(),
    language: z.enum(["it", "en"]).optional(),
  })
  .optional()

export type GroupSearch = {
  query?: string
  limit: number
  requiredLabels?: string[]
  excludedLabels?: string[]
  /** Whether hidden groups are included: the caller checks that the actor may see them. */
  includeHidden: boolean
  platforms: readonly GroupPlatform[]
  context?: SearchContext
}

export type GroupSearchOptions = {
  /** For the academic year; tests fix it. */
  now?: Date
  /** `groupSignals()` unless given, which follows the switch `groups-click-signals`. */
  signals?: GroupSignals
  /** `groupExamNames()` unless given, which follows the switch `groups-exam-name-search`. */
  examNames?: ExamNames
  db?: Pick<typeof DB, "execute">
  /** `GROUP_SEARCH_SERVING` unless given; tests and the replay set it. */
  serving?: GroupSearchServing
  /** Picks the searches served from the prepared text, and the compared sample; `Math.random` unless given. */
  random?: () => number
  /** Told which text served the search, for the call's telemetry: the routers pass `ctx.observe`. */
  observe?: { setVariant: (variant: GroupSearchVariant) => void }
}

/**
 * What served a search: the live query (`live`), the prepared text (`prepared`), the live query after the prepared
 * text was not ready or its statement failed (`fallback`), or the live query compared with the prepared text (`compare`).
 */
export type GroupSearchVariant = "live" | "prepared" | "fallback" | "compare"

export type FoundGroup = RankableGroup & {
  link: string | null
  hide: boolean
  /** Only on groups that have one. */
  badges?: GroupBadge[]
}

/** A pg_trgm `word_similarity` above which a long query word counts as found despite a typo. */
const FUZZY_WORD = 0.6
/** Shorter words must be found as written: at four letters "dati" would be "data". */
const FUZZY_MIN_LENGTH = 5

// The canonical derivation, shared with the prepared text's refresh (drizzle/0076_group_search_prepared.sql). Both are
// SQL functions that PostgreSQL inlines, so the plan is the one of the expressions they contain.
const foldSearchText = (value: SQL) => sql`common_group_search_fold(${value})`
const searchWords = (value: SQL) => sql`common_group_search_words(${value})`

const textArray = (values: readonly string[]) =>
  sql`ARRAY[${sql.join(
    values.map((value) => sql`${value}`),
    sql`, `
  )}]::text[]`

/** What a group's `words` must match, and its similarity to the query: the same for the live and the prepared text. */
function wordConditions(search: GroupSearch, tokens: readonly QueryToken[]) {
  const matches = tokens
    .filter((token) => token.required)
    .map((token) => {
      // Postgres' `\m` and `\M` are the start and end of a word.
      const pattern = `\\m(${token.exact.join("|")})${token.prefix ? "" : "\\M"}`
      const fuzzy = token.prefix && token.word.length >= FUZZY_MIN_LENGTH
      return fuzzy
        ? sql`(words ~ ${pattern} OR word_similarity(${token.word}, words) >= ${FUZZY_WORD})`
        : sql`words ~ ${pattern}`
    })
  // A query of only punctuation or symbols ("?", "@") has no words to find: it finds nothing, not every group.
  if (tokens.length === 0 && search.query?.trim()) matches.push(sql`false`)
  const normalQuery = tokens.map((token) => token.word).join(" ")
  const similarity = normalQuery ? sql`word_similarity(${normalQuery}, words)` : sql`0`
  return { matches, similarity, normalQuery }
}

/** Every group of the platforms, with its labels, as the filters see it. `examCodes` keeps only the groups linked to them. */
function groupBranches(search: GroupSearch, examCodes?: SQL): { found: SQL; filters: SQL[] } {
  const labelsOf = (relations: typeof TG_LABELS | typeof WA_LABELS, groupId: SQL) =>
    sql`coalesce((
      SELECT array_agg(${LABELS.label}::text ORDER BY ${LABELS.label})
      FROM ${relations} JOIN ${LABELS} ON ${LABELS.id} = ${relations.labelId}
      WHERE ${relations.groupId} = ${groupId}
    ), '{}'::text[])`
  const where = (hide: typeof TG_GROUPS.hide | typeof WA_GROUPS.hide, groupId: SQL, links: SQL) => {
    const conditions: SQL[] = []
    if (!search.includeHidden) conditions.push(not(hide))
    if (examCodes) conditions.push(sql`${groupId} IN (SELECT group_id FROM ${links} WHERE exam_code IN (${examCodes}))`)
    return conditions.length ? sql`WHERE ${sql.join(conditions, sql` AND `)}` : sql``
  }
  const branches: SQL[] = []
  if (search.platforms.includes("tg"))
    branches.push(sql`SELECT ${TG_GROUPS.telegramId} AS id, 'tg' AS type, ${TG_GROUPS.title} AS title,
      ${TG_GROUPS.tag} AS tag, ${TG_GROUPS.link} AS link, ${TG_GROUPS.hide} AS hide,
      ${labelsOf(TG_LABELS, sql`${TG_GROUPS.telegramId}`)} AS labels
      FROM ${TG_GROUPS} ${where(TG_GROUPS.hide, sql`${TG_GROUPS.telegramId}`, sql`${TG_EXAMS}`)}`)
  if (search.platforms.includes("wa"))
    branches.push(sql`SELECT ${WA_GROUPS.id} AS id, 'wa' AS type, ${WA_GROUPS.title} AS title,
      NULL::varchar AS tag, ${WA_GROUPS.link} AS link, ${WA_GROUPS.hide} AS hide,
      ${labelsOf(WA_LABELS, sql`${WA_GROUPS.id}`)} AS labels
      FROM ${WA_GROUPS} ${where(WA_GROUPS.hide, sql`${WA_GROUPS.id}`, sql`${WA_EXAMS}`)}`)
  if (branches.length === 0) throw new Error("Group search needs a platform")

  const filters: SQL[] = []
  if (search.requiredLabels?.length) filters.push(sql`labels && ${textArray(search.requiredLabels)}`)
  if (search.excludedLabels?.length) filters.push(sql`NOT (labels && ${textArray(search.excludedLabels)})`)
  return { found: sql.join(branches, sql` UNION ALL `), filters }
}

/** The groups linked to one of these exams that pass the search's filters, each with the codes it is linked to. */
function examGroupsQuery(search: GroupSearch, examCodes: readonly string[]): SQL {
  const codes = sql`SELECT jsonb_array_elements_text(${JSON.stringify(examCodes)}::text::jsonb)`
  const { found, filters } = groupBranches(search, codes)
  const linked = (links: typeof TG_EXAMS | typeof WA_EXAMS) =>
    sql`ARRAY(SELECT ${links.examCode} FROM ${links} WHERE ${links.groupId} = found.id)`
  return sql`WITH found AS (${found})
    SELECT found.*, 0 AS similarity, NULL AS search_title, NULL AS search_other_words,
      CASE type WHEN 'tg' THEN ${linked(TG_EXAMS)} ELSE ${linked(WA_EXAMS)} END AS exam_codes
    FROM found ${filters.length ? sql`WHERE ${sql.join(filters, sql` AND `)}` : sql``}`
}

/** The query: every group of the platforms, with its labels, that passes the filters and contains every query word. */
function groupSearchQuery(search: GroupSearch, tokens: readonly QueryToken[]): SQL {
  const { found, filters } = groupBranches(search)
  const { matches, similarity, normalQuery } = wordConditions(search, tokens)
  const searchTitle = normalQuery ? foldSearchText(sql`title`) : sql`NULL::text`
  const searchOthers = normalQuery
    ? foldSearchText(sql`regexp_replace(coalesce(tag, ''), '([[:lower:]])([[:upper:]])', ${"\\1 \\2"}, 'g')
        || ' ' || array_to_string(labels, ' ')`)
    : sql`NULL::text`

  return sql`WITH found AS (${found}),
    folded AS (
      SELECT *, ${searchTitle} AS search_title, ${searchOthers} AS search_others FROM found
      ${filters.length ? sql`WHERE ${sql.join(filters, sql` AND `)}` : sql``}
    ),
    searchable AS (
      SELECT *, ${searchWords(sql`search_title || ' ' || search_others`)} AS words FROM folded
    )
    SELECT id, type, title, tag, link, hide, labels, (${similarity})::float8 AS similarity,
      search_title, string_to_array(${searchWords(sql`search_others`)}, ' ') AS search_other_words
    FROM searchable
    ${matches.length ? sql`WHERE ${sql.join(matches, sql` AND `)}` : sql``}`
}

type Row = {
  id: number | string
  type: GroupPlatform
  title: string
  tag: string | null
  link: string | null
  hide: boolean
  labels: string[] | null
  similarity: number | string
  search_title: string | null
  search_other_words: string[] | null
}

type ExamRow = Row & { exam_codes: string[] }
type GatedRow = Row & { source: "prepared" | "live" | "gate"; ready: boolean | null; stale: number | null }

const toGroup = (row: Row): FoundGroup => ({
  id: Number(row.id),
  type: row.type,
  title: row.title,
  tag: row.tag,
  link: row.link,
  hide: row.hide,
  labels: row.labels ?? [],
  similarity: Number(row.similarity),
  searchText:
    row.search_title != null && row.search_other_words != null
      ? { title: row.search_title, otherWords: row.search_other_words }
      : undefined,
})

/** How long a search waits for the groups of its exams, a read of a few milliseconds, before it answers without them. */
const EXAM_GROUPS_LIMIT_MS = 1000
const EXAM_GROUPS_DEADLINES = { statementTimeoutMs: EXAM_GROUPS_LIMIT_MS, lockTimeoutMs: 500 }

/**
 * The groups linked to an exam whose name has the query's words. They are looked up apart from the search itself, so the
 * prepared text stays what it is compared with, and a failure or a slow read leaves the search without them.
 */
async function findByExam(
  search: GroupSearch,
  tokens: readonly QueryToken[],
  { db, examNames = groupExamNames() }: GroupSearchOptions
): Promise<FoundGroup[]> {
  const exams = await examNames.find(tokens)
  if (exams.size === 0) return []
  try {
    const query = examGroupsQuery(search, [...exams.keys()])
    const rows = await withinLimit(
      async (signal) =>
        db
          ? ((await db.execute(query)) as unknown as ExamRow[])
          : runCancellable<ExamRow>(DB.$client, query, { ...EXAM_GROUPS_DEADLINES, signal }),
      EXAM_GROUPS_LIMIT_MS
    )
    return rows.map((row) => ({
      ...toGroup(row),
      examText: Math.max(...row.exam_codes.map((examCode) => exams.get(examCode) ?? 0)),
    }))
  } catch (error) {
    logger.warn({ code: sqlState(error) }, "[groups] could not search by exam name: searching without it")
    return []
  }
}

/** The search's groups, and after them the ones only an exam's name finds. */
function withExamGroups(found: FoundGroup[], byExam: readonly FoundGroup[]): FoundGroup[] {
  if (byExam.length === 0) return found
  const others = new Map(byExam.map((group) => [groupKey(group), group]))
  const merged = found.map((group) => {
    const examText = others.get(groupKey(group))?.examText
    others.delete(groupKey(group))
    return examText === undefined ? group : { ...group, examText }
  })
  return [...merged, ...others.values()]
}

/**
 * Ranked group search, shared by `groups.search.search` (both platforms) and `tg.groups.search` (Telegram only).
 * README.md, "Groups", describes the ranking, and "Prepared search" when the prepared text replaces the live query.
 */
export async function searchGroups(
  search: GroupSearch,
  options: GroupSearchOptions = {}
): Promise<Ranked<FoundGroup>[]> {
  const db = options.db ?? DB
  let query = search.query ?? ""
  let tokens = queryTokens(query)
  // Fold before tokenizing so expanded ligatures have the same aliases, prefixes and scores as their ASCII spellings.
  if (tokens.length > 0 && /[^\p{ASCII}]/u.test(query)) {
    const foldedQuery = sql`SELECT ${searchWords(foldSearchText(sql`${query}`))} AS query`
    const [folded] = (await db.execute(foldedQuery)) as unknown as [{ query: string }]
    query = folded.query
    tokens = queryTokens(query)
  }
  const signals = options.signals ?? groupSignals()
  type Features = Awaited<ReturnType<GroupSignals["features"]>>
  const rank = (groups: FoundGroup[], features: Features) =>
    rankGroups(groups, query, {
      academicYear: currentAcademicYear(options.now, env.GROUPS_ACADEMIC_YEAR_SWITCH),
      context: search.context,
      features,
    })
  const page = (ranked: Ranked<FoundGroup>[], features: Features) =>
    ranked.slice(0, search.limit).map((group) => {
      const badges = groupBadges(group, features.get(groupKey(group)))
      return badges ? { ...group, badges } : group
    })
  const byExam = findByExam(search, tokens, options)
  const served = async (rows: readonly Row[]) => {
    const groups = withExamGroups(rows.map(toGroup), await byExam)
    const features = await signals.features(groups.map(groupKey))
    return page(rank(groups, features), features)
  }

  const live = groupSearchQuery(search, tokens)
  const path = searchPath(
    preparedEligible(search, tokens.length),
    options.serving ?? GROUP_SEARCH_SERVING,
    options.random ?? Math.random
  )
  const variant = (value: GroupSearchVariant) => options.observe?.setVariant(value)
  if (path === "live") {
    countSearch("live")
    variant("live")
    return served((await db.execute(live)) as unknown as Row[])
  }

  const { matches, similarity } = wordConditions(search, tokens)
  const prepared = preparedCandidates(search.platforms, matches, similarity)
  const compare = path === "compare"
  let result: ReturnType<typeof splitGated<GatedRow>>
  try {
    result = splitGated(
      (await db.execute(gatedSearch(search.platforms, prepared, compare ? live : undefined))) as unknown as GatedRow[]
    )
  } catch (error) {
    // Only the SQLSTATE: the driver's message carries the statement's parameters, the query's words.
    countSearch("errors")
    variant("fallback")
    logger.warn({ code: sqlState(error) }, "[groups] prepared search failed: running the live search alone")
    return served((await db.execute(live)) as unknown as Row[])
  }
  if (result.ready && result.stale > 0) countSearch("partial")
  variant(compare ? "compare" : result.ready ? "prepared" : "fallback")
  if (!compare) {
    countSearch(result.ready ? "prepared" : "fallback")
    return served(result.ready ? result.prepared : ((await db.execute(live)) as unknown as Row[]))
  }
  if (!result.ready) {
    countSearch("notReady")
    return served(result.live)
  }
  // Both on one snapshot, ranked with the same signals: any difference is a fault of the prepared text.
  countSearch("compared")
  const liveGroups = result.live.map(toGroup)
  const preparedGroups = result.prepared.map(toGroup)
  const features = await signals.features([...new Set([...liveGroups, ...preparedGroups].map(groupKey))])
  const ranked = rank(liveGroups, features)
  const difference = compareSearches(ranked, rank(preparedGroups, features), {
    platforms: search.platforms,
    limit: search.limit,
  })
  if (difference) recordDifference(difference)
  return (await byExam).length > 0 ? served(result.live) : page(ranked, features)
}
