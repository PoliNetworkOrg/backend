/**
 * How groups are ranked: pure functions, shared by the website's and the bot's search (see `./search.ts`) and by the
 * recommendations (`./recommend.ts`). README.md, "Groups", describes the rules.
 */

/** A flat label: the group is left out of recommendations and demoted in search. */
export const NO_RECO_LABEL = "no-reco"

/** Telegram and WhatsApp ids can be equal, so a group is named by both. */
export type GroupPlatform = "tg" | "wa"
export type GroupKey = `${GroupPlatform}:${number}`
export const groupKey = (group: { type: GroupPlatform; id: number }): GroupKey => `${group.type}:${group.id}`

/** What ranking reads of a group. */
export type RankableGroup = {
  id: number
  type: GroupPlatform
  title: string
  /** The Telegram `@tag`, without the `@`. */
  tag: string | null
  labels: string[]
  /** pg_trgm's `word_similarity` of the query in the group's words, from 0 to 1; 0 without a query. */
  similarity: number
  /** The textual fields as PostgreSQL matched them, when the group comes from a search. */
  searchText?: { title: string; otherWords: string[] }
  /** The best `examNameScore` of the exams it is linked to, when the search looked for them. */
  examText?: number
}

/**
 * What is known of how much a group is used, from the clicks on its short link (`./clicks.ts`). Nothing comes from
 * Telegram: docs/groups-privacy.md rules it out. Neutral when missing, so ranking works without it.
 */
export type GroupFeatures = {
  /** Clicks a day, smoothed. Internal, like the score: never returned to a client. */
  clicks?: number
  /** Enough clicks for the `popular` badge. */
  popular?: boolean
}

export interface GroupSignals {
  /** Features of the given groups; groups without any can be left out. */
  features(groups: readonly GroupKey[]): Promise<ReadonlyMap<GroupKey, GroupFeatures>>
}

/** No signals: every group is neutral. */
export const noSignals: GroupSignals = {
  features: async () => new Map(),
}

/** What the caller knows about the person searching, e.g. from their browser. It's never stored or logged. */
export type SearchContext = {
  /** A course label (`didattica.<school>.<level>.<course>`), or a prefix of one. */
  course?: string
  /** A campus label, e.g. `leonardo`. */
  campus?: string
  language?: "it" | "en"
}

// --- Text ---

/** Lower case, without accents, with every run of other characters than letters and digits as one space. */
export function normalizeText(text: string): string {
  return text
    .normalize("NFKD")
    .replace(/\p{M}+/gu, "")
    .toLowerCase()
    .replaceAll("ß", "ss")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim()
}

/** Words that don't need to be found: a title can write "Basi Dati" for "basi di dati". */
const STOP_WORDS = new Set([
  "a",
  "al",
  "alla",
  "and",
  "d",
  "da",
  "dei",
  "degli",
  "del",
  "della",
  "delle",
  "di",
  "e",
  "ed",
  "for",
  "gli",
  "il",
  "in",
  "la",
  "le",
  "lo",
  "of",
  "per",
  "the",
  "to",
])

/** Arabic and Roman numerals are written both ways in course names ("Analisi 1", "Analisi I"). */
const NUMERALS: Record<string, string> = { "1": "i", "2": "ii", "3": "iii", "4": "iv", "5": "v" }
for (const [arabic, roman] of Object.entries(NUMERALS)) NUMERALS[roman] = arabic

export type QueryToken = {
  word: string
  /** The words it matches as a whole word, e.g. `1` and `i`. */
  exact: string[]
  /** Whether it also matches the start of a longer word. */
  prefix: boolean
  /** Whether a group must contain it: stop words needn't be found, unless the query has nothing else. */
  required: boolean
}

/** The query's words, in the typed order. */
export function queryTokens(query: string): QueryToken[] {
  const words = normalizeText(query).split(" ").filter(Boolean)
  const onlyStopWords = words.every((word) => STOP_WORDS.has(word))
  return words.map((word) => {
    const alias = Object.hasOwn(NUMERALS, word) ? NUMERALS[word] : undefined
    return {
      word,
      exact: alias ? [word, alias] : [word],
      // Numbers and single letters ("Informatica B") must be whole words: `1` isn't `12`.
      prefix: !alias && word.length > 1 && !/^\d+$/.test(word),
      required: onlyStopWords || !STOP_WORDS.has(word),
    }
  })
}

export const words = (text: string) => normalizeText(text).split(" ").filter(Boolean)
/** A Telegram tag's words: `PoliInformatica_2526` reads as "poli informatica 2526". */
const tagWords = (tag: string | null) => (tag ? words(tag.replace(/(\p{Ll})(\p{Lu})/gu, "$1 $2")) : [])
/** A label path's words: `didattica.ing.lt.ingegneria-informatica` reads as "didattica ing lt ingegneria informatica". */
const labelWords = (labels: readonly string[]) => labels.flatMap(words)

/** How well a token matches some words: 1 for a whole word, 0.8 for the start of a word, 0 otherwise. */
function tokenMatch(token: QueryToken, haystack: readonly string[]): number {
  if (haystack.some((word) => token.exact.includes(word))) return 1
  if (token.prefix && haystack.some((word) => word.startsWith(token.word))) return 0.8
  return 0
}

/** Whether the tokens appear one after the other, in order, somewhere in the words. */
function inSequence(tokens: readonly QueryToken[], haystack: readonly string[]): boolean {
  if (tokens.length < 2) return false
  for (let start = 0; start + tokens.length <= haystack.length; start++)
    if (tokens.every((token, i) => tokenMatch(token, [haystack[start + i]]) > 0)) return true
  return false
}

// --- Academic years ---

/** The day the academic year changes, as month (1-12) and day. */
export type YearSwitch = { month: number; day: number }
export const DEFAULT_YEAR_SWITCH: YearSwitch = { month: 8, day: 1 }

/** Parses a `MM-DD` date that occurs every year. */
export function parseYearSwitch(value: string): YearSwitch {
  const match = /^(\d{2})-(\d{2})$/.exec(value)
  const month = Number(match?.[1])
  const day = Number(match?.[2])
  // Use a non-leap year to get the last day of the selected month.
  const lastDay = new Date(Date.UTC(2001, month, 0)).getUTCDate()
  if (!match || month < 1 || month > 12 || day < 1 || day > lastDay)
    throw new Error(`Not an annual MM-DD date: ${value}`)
  return { month, day }
}

/** The academic year at `now`, as its first calendar year: 2026 for 2026/2027, from the switch date (UTC) on. */
export function currentAcademicYear(now: Date = new Date(), yearSwitch: YearSwitch = DEFAULT_YEAR_SWITCH): number {
  const year = now.getUTCFullYear()
  const month = now.getUTCMonth() + 1
  const beforeSwitch = month < yearSwitch.month || (month === yearSwitch.month && now.getUTCDate() < yearSwitch.day)
  return beforeSwitch ? year - 1 : year
}

/** `24/25`, `2024/2025`, `2024-25`, `24-25`: two consecutive years, the second possibly abbreviated. */
const TITLE_YEARS = /(?<!\d)(?:(20)(\d{2})|(\d{2}))\s*[/-]\s*(?:20)?(\d{2})(?!\d)/g
/** The cohort segment of a course label: `didattica.<school>.<level>.<course>.24-25`. */
const LABEL_YEARS = /(?:^|\.)(\d{2})-(\d{2})$/

/** The academic years (first calendar year) a title names. */
export function titleAcademicYears(title: string): number[] {
  const years: number[] = []
  for (const match of title.matchAll(TITLE_YEARS)) {
    const first = Number(match[2] ?? match[3])
    if ((first + 1) % 100 === Number(match[4])) years.push(2000 + first)
  }
  return years
}

/** The academic year of a cohort label, or null. */
export function labelAcademicYear(label: string): number | null {
  const match = LABEL_YEARS.exec(label)
  if (!match) return null
  const first = Number(match[1])
  return (first + 1) % 100 === Number(match[2]) ? 2000 + first : null
}

/** The latest academic year a group's title or labels name, or null if they name none. */
export function groupAcademicYear(group: Pick<RankableGroup, "title" | "labels">): number | null {
  const years = [...titleAcademicYears(group.title), ...group.labels.flatMap((label) => labelAcademicYear(label) ?? [])]
  return years.length > 0 ? Math.max(...years) : null
}

/** Removes the years from a title, so that "Informatica 26/27" is "Informatica" for an exact match. */
export const withoutYears = (title: string) => title.replace(TITLE_YEARS, " ")

// --- Score ---

/** The weights, together so they can be tuned against the golden queries (tests/groups-search-postgres.fixture.ts). */
export const WEIGHTS = {
  /** The title, without years, is the query. */
  exactTitle: 100,
  /** Every word found in the title, as a word or the start of one. */
  titleWords: 80,
  /** …and in the typed order, one after the other. */
  phrase: 10,
  /** …and the title starts with the first word. */
  titleStart: 3,
  /** …scaled by how many are whole words. */
  wholeWords: 5,
  /** Every word found, some only in the tag or the labels; plus a share of `inTitle` for the ones in the title. */
  allWords: 55,
  inTitle: 10,
  /** The query is the name of an exam the group is for; or the name has every word, plus a share of `wholeWords`. */
  exactExam: 78,
  examWords: 60,
  /** Not every word found: trigram similarity times this. */
  similarity: 50,
  /** The current academic year, the next one, and each year back. */
  currentYear: 20,
  nextYear: 8,
  perPastYear: -8,
  pastYearsFloor: -40,
  noReco: -50,
  contextCourse: 20,
  contextCampus: 6,
  contextLanguage: 4,
  /**
   * Clicks add up to this, on a log scale up to `signalSaturation` a day. Kept low: clicks aren't joins, and groups listed
   * first get more of them.
   */
  signal: 5,
  signalSaturation: 100,
} as const

export type ScoreOptions = {
  /** The academic year to boost; see `currentAcademicYear`. */
  academicYear: number
  context?: SearchContext
  features?: GroupFeatures
}

export type Score = { total: number; text: number; year: number; curation: number; context: number; signals: number }

/** How well an exam's name, as words, answers the query's tokens: 0 unless it has every one that must be found. */
export function examNameScore(name: readonly string[], tokens: readonly QueryToken[]): number {
  if (tokens.length === 0) return 0
  if (name.length === tokens.length && tokens.every((token, i) => token.exact.includes(name[i])))
    return WEIGHTS.exactExam
  let whole = 0
  let required = 0
  for (const token of tokens) {
    if (!token.required) continue
    const match = tokenMatch(token, name)
    if (match === 0) return 0
    required++
    if (match === 1) whole++
  }
  return WEIGHTS.examWords + WEIGHTS.wholeWords * (whole / required)
}

/** How relevant a group is to the query's tokens, by its own words or its exams' names, from 0 to 100; 0 without tokens. */
export const textScore = (group: RankableGroup, tokens: readonly QueryToken[]): number =>
  Math.max(ownTextScore(group, tokens), tokens.length > 0 ? (group.examText ?? 0) : 0)

function ownTextScore(group: RankableGroup, tokens: readonly QueryToken[]): number {
  if (tokens.length === 0) return 0
  const searchTitle = group.searchText?.title ?? group.title
  const title = words(searchTitle)
  const bare = words(withoutYears(searchTitle))
  if (bare.length === tokens.length && tokens.every((token, i) => token.exact.includes(bare[i])))
    return WEIGHTS.exactTitle

  const required = tokens.filter((token) => token.required)
  const inTitle = required.map((token) => tokenMatch(token, title))
  if (inTitle.every((match) => match > 0)) {
    const whole = inTitle.filter((match) => match === 1).length / required.length
    return (
      WEIGHTS.titleWords +
      (inSequence(tokens, title) ? WEIGHTS.phrase : 0) +
      (tokenMatch(tokens[0], title.slice(0, 1)) > 0 ? WEIGHTS.titleStart : 0) +
      WEIGHTS.wholeWords * whole
    )
  }
  const others = group.searchText?.otherWords ?? [...tagWords(group.tag), ...labelWords(group.labels)]
  if (required.every((token, i) => inTitle[i] > 0 || tokenMatch(token, others) > 0)) {
    const share = inTitle.filter((match) => match > 0).length / required.length
    return WEIGHTS.allWords + WEIGHTS.inTitle * share
  }
  return WEIGHTS.similarity * Math.max(0, Math.min(1, group.similarity))
}

/** The current cohort first, then the next one, and older cohorts the further back they are. Groups without a year are neutral. */
export function yearScore(group: Pick<RankableGroup, "title" | "labels">, academicYear: number): number {
  const year = groupAcademicYear(group)
  if (year === null) return 0
  if (year === academicYear) return WEIGHTS.currentYear
  if (year > academicYear) return year === academicYear + 1 ? WEIGHTS.nextYear : 0
  return Math.max(WEIGHTS.pastYearsFloor, WEIGHTS.perPastYear * (academicYear - year))
}

/** Whether a group may be recommended: not labelled `no-reco`. Hidden groups are filtered before. */
export const isRecommendable = (group: Pick<RankableGroup, "labels">) => !group.labels.includes(NO_RECO_LABEL)

const ENGLISH_LABELS = new Set(["eng", "en", "english"])
const ITALIAN_LABELS = new Set(["ita", "it", "italiano"])
const ENGLISH_TITLE = /\b(eng|english)\b/
const ITALIAN_TITLE = /\b(ita|italiano)\b/

export function contextScore(
  group: Pick<RankableGroup, "title" | "labels">,
  context: SearchContext | undefined
): number {
  if (!context) return 0
  const labels = group.labels.map((label) => label.toLowerCase())
  let score = 0
  const course = context.course?.toLowerCase().replace(/\.+$/, "")
  if (course && labels.some((label) => label === course || label.startsWith(`${course}.`)))
    score += WEIGHTS.contextCourse
  const campus = context.campus?.toLowerCase()
  if (campus && labels.includes(campus)) score += WEIGHTS.contextCampus
  if (context.language) {
    const [inLabels, inTitle] =
      context.language === "en" ? [ENGLISH_LABELS, ENGLISH_TITLE] : [ITALIAN_LABELS, ITALIAN_TITLE]
    if (labels.some((label) => inLabels.has(label)) || inTitle.test(normalizeText(group.title)))
      score += WEIGHTS.contextLanguage
  }
  return score
}

const logShare = (value: number | undefined) =>
  value === undefined || !Number.isFinite(value) || value <= 0
    ? 0
    : Math.min(1, Math.log10(1 + value) / Math.log10(1 + WEIGHTS.signalSaturation))

export function signalsScore(features: GroupFeatures | undefined): number {
  if (!features) return 0
  return WEIGHTS.signal * logShare(features.clicks)
}

export function scoreGroup(group: RankableGroup, tokens: readonly QueryToken[], options: ScoreOptions): Score {
  const score = {
    text: textScore(group, tokens),
    year: yearScore(group, options.academicYear),
    curation: isRecommendable(group) ? 0 : WEIGHTS.noReco,
    context: contextScore(group, options.context),
    signals: signalsScore(options.features),
  }
  return { ...score, total: score.text + score.year + score.curation + score.context + score.signals }
}

/** What a client may show next to a group: a coarse mark, never a number. */
export type GroupBadge = "popular"

/** The group's badges, or undefined without any. A `no-reco` group has none, since it is not to be recommended. */
export function groupBadges(
  group: Pick<RankableGroup, "labels">,
  features: GroupFeatures | undefined
): GroupBadge[] | undefined {
  return features?.popular && isRecommendable(group) ? ["popular"] : undefined
}

// --- Order ---

/** Duplicates have the same normalised title. */
export const duplicateKey = (title: string) => normalizeText(title)

/** Words that start a section's part of a title: "Basi di Dati - Sez. A", "Fisica (Prof. Rossi)". */
const SECTION = /\b(sez|sezione|sezioni|section|sect|sec|gruppo|group|squadra|prof|professor|professore|docente)\b.*$/
/** One or two single letters at the end: "Informatica B", "Analisi A K"; Roman numerals stay. */
const SECTION_LETTERS = /(?: (?![ivx]\b)[a-z]){1,2}$/

/**
 * Groups of one course or exam that differ only by section. The cohort comes from the title and labels, using the
 * same year as the score.
 */
export function familyKey(title: string, labels: string[] = []): string {
  const normal = duplicateKey(withoutYears(title))
  const family = normal.replace(SECTION, "").trim().replace(SECTION_LETTERS, "").trim() || normal
  const year = groupAcademicYear({ title, labels })
  return year === null ? family : `${family} ${year}`.trim()
}

export type Ranked<T> = T & { score: Score }

/**
 * Scores the groups and orders them: best first, each family (see `familyKey`) listed together at the place of its best
 * group, and duplicates (see `duplicateKey`) next to each other within it. Groups labelled `no-reco` are clustered only
 * among themselves, so a curated copy is never pulled up next to the group it duplicates. Ties go by title, then
 * platform and id, so the order is stable.
 */
export function rankGroups<T extends RankableGroup>(
  groups: readonly T[],
  query: string | undefined,
  options: Omit<ScoreOptions, "features"> & { features?: ReadonlyMap<GroupKey, GroupFeatures> }
): Ranked<T>[] {
  const tokens = queryTokens(query ?? "")
  const scored = groups.map((group) => ({
    ...group,
    score: scoreGroup(group, tokens, { ...options, features: options.features?.get(groupKey(group)) }),
  }))
  scored.sort(
    (a, b) =>
      b.score.total - a.score.total ||
      a.title.localeCompare(b.title, "it") ||
      a.type.localeCompare(b.type) ||
      a.id - b.id
  )
  // Each family where its best group is, and inside it each set of duplicates where its best group is.
  const curation = (group: T) => (isRecommendable(group) ? "" : `${NO_RECO_LABEL}:`)
  return clusterBy(scored, (group) => curation(group) + familyKey(group.title, group.labels)).flatMap((family) =>
    clusterBy(family, (group) => duplicateKey(group.title)).flat()
  )
}

/** Splits an ordered list into lists of equal keys, in the order each key first appears. */
function clusterBy<T>(list: readonly T[], key: (item: T) => string): T[][] {
  const clusters = new Map<string, T[]>()
  for (const item of list) {
    const k = key(item)
    const cluster = clusters.get(k)
    if (cluster) cluster.push(item)
    else clusters.set(k, [item])
  }
  return [...clusters.values()]
}

/**
 * For recommendation lists: one group per duplicate title, the best-scoring one, and none labelled `no-reco`. With
 * `perPlatform`, a Telegram and a WhatsApp group of one title both stay: they are one group's two places to join.
 */
export function collapseDuplicates<T extends Ranked<RankableGroup>>(
  ranked: readonly T[],
  { perPlatform = false }: { perPlatform?: boolean } = {}
): T[] {
  const bestByTitle = new Map<string, number>()
  ranked.forEach((group, index) => {
    if (!isRecommendable(group)) return
    const key = (perPlatform ? `${group.type}:` : "") + duplicateKey(group.title)
    const best = bestByTitle.get(key)
    if (best === undefined || group.score.total > ranked[best].score.total) bestByTitle.set(key, index)
  })
  const selected = new Set(bestByTitle.values())
  return ranked.filter((_, index) => selected.has(index))
}
