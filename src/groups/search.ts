import { not, type SQL, sql } from "drizzle-orm"
import { z } from "zod"
import { DB, SCHEMA } from "@/db"
import { env } from "@/env"
import {
  currentAcademicYear,
  type GroupPlatform,
  type GroupSignals,
  groupKey,
  noSignals,
  queryTokens,
  type RankableGroup,
  type Ranked,
  rankGroups,
  type SearchContext,
} from "./ranking"

const TG_GROUPS = SCHEMA.TG.groups
const TG_LABELS = SCHEMA.TG.tgGroupLabelRelations
const WA_GROUPS = SCHEMA.WA.waGroups
const WA_LABELS = SCHEMA.WA.waGroupLabelRelations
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
  signals?: GroupSignals
  db?: Pick<typeof DB, "execute">
}

export type FoundGroup = RankableGroup & { link: string | null; hide: boolean }

/** A pg_trgm `word_similarity` above which a long query word counts as found despite a typo. */
const FUZZY_WORD = 0.6
/** Shorter words must be found as written: at four letters "dati" would be "data". */
const FUZZY_MIN_LENGTH = 5

/** Use the same PostgreSQL folding for query terms and catalogue text, including ligatures expanded by unaccent. */
const searchWords = (value: SQL) =>
  sql`trim(regexp_replace(lower(f_unaccent(normalize(${value}, NFKD))), '[^[:alnum:]]+', ' ', 'g'))`

const searchableWords = searchWords(sql`
  title || ' ' || regexp_replace(coalesce(tag, ''), '([[:lower:]])([[:upper:]])', ${"\\1 \\2"}, 'g')
  || ' ' || array_to_string(labels, ' ')`)

const textArray = (values: readonly string[]) =>
  sql`ARRAY[${sql.join(
    values.map((value) => sql`${value}`),
    sql`, `
  )}]::text[]`

/** The query: every group of the platforms, with its labels, that passes the filters and contains every query word. */
export function groupSearchQuery(search: GroupSearch): SQL {
  const labelsOf = (relations: typeof TG_LABELS | typeof WA_LABELS, groupId: SQL) =>
    sql`coalesce((
      SELECT array_agg(${LABELS.label}::text ORDER BY ${LABELS.label})
      FROM ${relations} JOIN ${LABELS} ON ${LABELS.id} = ${relations.labelId}
      WHERE ${relations.groupId} = ${groupId}
    ), '{}'::text[])`
  const branches: SQL[] = []
  if (search.platforms.includes("tg"))
    branches.push(sql`SELECT ${TG_GROUPS.telegramId} AS id, 'tg' AS type, ${TG_GROUPS.title} AS title,
      ${TG_GROUPS.tag} AS tag, ${TG_GROUPS.link} AS link, ${TG_GROUPS.hide} AS hide,
      ${labelsOf(TG_LABELS, sql`${TG_GROUPS.telegramId}`)} AS labels
      FROM ${TG_GROUPS} ${search.includeHidden ? sql`` : sql`WHERE ${not(TG_GROUPS.hide)}`}`)
  if (search.platforms.includes("wa"))
    branches.push(sql`SELECT ${WA_GROUPS.id} AS id, 'wa' AS type, ${WA_GROUPS.title} AS title,
      NULL::varchar AS tag, ${WA_GROUPS.link} AS link, ${WA_GROUPS.hide} AS hide,
      ${labelsOf(WA_LABELS, sql`${WA_GROUPS.id}`)} AS labels
      FROM ${WA_GROUPS} ${search.includeHidden ? sql`` : sql`WHERE ${not(WA_GROUPS.hide)}`}`)
  if (branches.length === 0) throw new Error("Group search needs a platform")

  const filters: SQL[] = []
  if (search.requiredLabels?.length) filters.push(sql`labels && ${textArray(search.requiredLabels)}`)
  if (search.excludedLabels?.length) filters.push(sql`NOT (labels && ${textArray(search.excludedLabels)})`)

  const tokens = queryTokens(search.query ?? "")
  const matches = tokens
    .filter((token) => token.required)
    .map((token) => {
      // Only letters, digits and spaces enter the regex alternatives. An empty fold cannot match.
      const alternatives = sql.join(
        token.exact.map((word) => sql`nullif(${searchWords(sql`${word}`)}, '')`),
        sql` || '|' || `
      )
      // Postgres' `\m` and `\M` are the start and end of a word.
      const pattern = sql`(${"\\m("} || ${alternatives} || ${token.prefix ? ")" : ")\\M"})`
      const fuzzy = token.prefix && token.word.length >= FUZZY_MIN_LENGTH
      return fuzzy
        ? sql`(words ~ ${pattern} OR word_similarity(${searchWords(sql`${token.word}`)}, words) >= ${FUZZY_WORD})`
        : sql`words ~ ${pattern}`
    })
  // A query of only punctuation or symbols ("?", "@") has no words to find: it finds nothing, not every group.
  if (tokens.length === 0 && search.query?.trim()) matches.push(sql`false`)
  const normalQuery = tokens.map((token) => token.word).join(" ")
  const similarity = normalQuery ? sql`word_similarity(${searchWords(sql`${normalQuery}`)}, words)` : sql`0`

  return sql`WITH found AS (${sql.join(branches, sql` UNION ALL `)}),
    searchable AS (
      SELECT *, ${searchableWords} AS words FROM found
      ${filters.length ? sql`WHERE ${sql.join(filters, sql` AND `)}` : sql``}
    )
    SELECT id, type, title, tag, link, hide, labels, (${similarity})::float8 AS similarity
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
}

/**
 * Ranked group search, shared by `groups.search.search` (both platforms) and `tg.groups.search` (Telegram only).
 * README.md, "Groups", describes the ranking.
 */
export async function searchGroups(
  search: GroupSearch,
  options: GroupSearchOptions = {}
): Promise<Ranked<FoundGroup>[]> {
  const db = options.db ?? DB
  const rows = (await db.execute(groupSearchQuery(search))) as unknown as Row[]
  const groups: FoundGroup[] = rows.map((row) => ({
    id: Number(row.id),
    type: row.type,
    title: row.title,
    tag: row.tag,
    link: row.link,
    hide: row.hide,
    labels: row.labels ?? [],
    similarity: Number(row.similarity),
  }))
  const features = await (options.signals ?? noSignals).features(groups.map(groupKey))
  return rankGroups(groups, search.query, {
    academicYear: currentAcademicYear(options.now, env.GROUPS_ACADEMIC_YEAR_SWITCH),
    context: search.context,
    features,
  }).slice(0, search.limit)
}
