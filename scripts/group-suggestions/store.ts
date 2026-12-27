import { sql } from "drizzle-orm"
import { type DB, SCHEMA } from "@/db"
import { loadCatalogue } from "@/groups/catalogue"
import { holdOffChanges, linksOf, type Tx } from "@/groups/changes"
import { courseTargets } from "@/groups/matchers/course-titles"
import { type CourseIndex, courseIndex } from "@/groups/matchers/courses"
import type { GroupPlatform } from "@/groups/ranking"
import { BATCH, isCourseLabel, isExtra, loadGroups } from "@/groups/suggestion-run"
import { type CandidateIndex, candidateIndex, type Group, type Proposal, type Question, valueKey } from "./questions"
import { type Denylist, type SkipReason, titleFilter } from "./title-filter"

const LABELS = SCHEMA.COMMON.groupLabels
const LABEL_COURSES = SCHEMA.COMMON.groupLabelCourses
const SUGGESTIONS = SCHEMA.COMMON.groupSuggestions

type Ref = { platform: GroupPlatform; groupId: number }
export const refOf = ({ platform, groupId }: Ref) => `${platform}:${groupId}`
type Suggested = { pending: Set<string>; rejected: Set<string> }

export type State = {
  /** The groups that nothing has placed yet and whose title may be sent. */
  groups: Group[]
  /** The ones that would be asked about, but for their title. */
  skipped: (Ref & { reason: SkipReason })[]
  /** The exams and labels already suggested for each group, whoever suggested them, by `valueKey`. */
  suggestedOf: (group: Ref) => Suggested
  /** The courses that list each exam of the catalogue. */
  examCourses: ReadonlyMap<string, readonly number[]>
  labels: ReadonlySet<string>
  index: CourseIndex
  candidates: CandidateIndex
}

/**
 * Reads which groups the pass is about: visible, without an exam or a course's label, and with nothing in the queue
 * that settles them, which is an exact match, a proposal to hide them, or an earlier answer of the model.
 */
export async function readState(tx: Tx, denylist: Denylist): Promise<State> {
  const catalogue = await loadCatalogue(tx)
  const all = await loadGroups(tx)
  const linked = new Set<string>()
  for (const platform of ["tg", "wa"] as const) {
    const LINKS = linksOf(platform)
    for (const { groupId } of await tx.selectDistinct({ groupId: LINKS.groupId }).from(LINKS))
      linked.add(refOf({ platform, groupId }))
  }

  const suggestions = await tx.select().from(SUGGESTIONS)
  const waiting = new Set<string>()
  const suggested = new Map<string, Suggested>()
  for (const { platform, groupId, kind, value, status, source, confidence } of suggestions) {
    if (!platform || groupId === null) continue
    const ref = refOf({ platform, groupId })
    const pending = status === "pending"
    const places = kind === "exam" || kind === "label"
    if (pending && places && (confidence === "exact" || source === "llm")) waiting.add(ref)
    // `medium` ones are copies of another group, and one of them stays.
    if (pending && kind === "hide" && confidence !== "medium") waiting.add(ref)
    if (!places || status === "accepted") continue
    const own = suggested.get(ref) ?? { pending: new Set(), rejected: new Set() }
    own[status].add(valueKey(kind, value))
    suggested.set(ref, own)
  }

  const mayLeave = titleFilter(catalogue, denylist)
  const groups: Group[] = []
  const skipped: State["skipped"] = []
  for (const group of all) {
    if (isExtra(group) || group.labels.some(isCourseLabel) || linked.has(refOf(group)) || waiting.has(refOf(group)))
      continue
    const { platform, groupId, title, labels } = group
    const reason = mayLeave(group)
    if (reason) skipped.push({ platform, groupId, reason })
    else groups.push({ platform, groupId, title, labels })
  }

  const labels = await tx.select({ labelId: LABELS.id, label: LABELS.label }).from(LABELS).orderBy(LABELS.id)
  const known = new Set(labels.map(({ label }) => label))
  const index = courseIndex(catalogue.courses)
  const refusedCourses = suggestions.flatMap((row) =>
    row.kind === "label_course" && row.status === "rejected" ? [`${row.labelId}:${row.value}`] : []
  )
  const targets = courseTargets(
    labels.filter(({ label }) => isCourseLabel(label)),
    catalogue.courses,
    await tx.select().from(LABEL_COURSES),
    new Set(refusedCourses)
  )
  return {
    groups,
    skipped,
    suggestedOf: (group) => suggested.get(refOf(group)) ?? { pending: new Set(), rejected: new Set() },
    examCourses: new Map(catalogue.exams.map(({ examCode, courseCodes }) => [examCode, courseCodes])),
    labels: known,
    index,
    candidates: candidateIndex({ ...catalogue, targets, known, index }),
  }
}

/** How many exams and how many courses the model chooses among. */
const SHORTLIST = { exams: 15, labels: 6 }
/** Below this, pg_trgm finds nothing in common: its own default. */
const MIN_SIMILARITY = 0.3

/** What to ask about each group: the closest names by trigrams, after those that an acronym of the title stands for. */
export async function shortlist(tx: Tx, { groups, candidates, suggestedOf }: State): Promise<Question[]> {
  const titles = groups.flatMap(({ title }, id) => {
    const text = candidates.textOf(title)
    return text === null ? [] : [{ id, text }]
  })
  const rows = (await tx.execute(sql`
    WITH titles AS MATERIALIZED (
      SELECT * FROM jsonb_to_recordset((${JSON.stringify(titles)}::text)::jsonb) AS t(id int, text text)
    ), names AS MATERIALIZED (
      SELECT * FROM jsonb_to_recordset((${JSON.stringify(candidates.names)}::text)::jsonb) AS n(key text, kind text, text text)
    )
    SELECT titles.id, best.key
    FROM titles CROSS JOIN (VALUES ('exam', ${SHORTLIST.exams}::int), ('label', ${SHORTLIST.labels}::int)) AS kinds(kind, size)
    CROSS JOIN LATERAL (
      SELECT names.key,
        max(greatest(word_similarity(titles.text, names.text), word_similarity(names.text, titles.text))) AS part,
        max(similarity(titles.text, names.text)) AS whole
      FROM names WHERE names.kind = kinds.kind
      GROUP BY names.key ORDER BY part DESC, whole DESC, names.key LIMIT kinds.size
    ) AS best
    WHERE best.part >= ${MIN_SIMILARITY}
    ORDER BY titles.id, kinds.kind, best.part DESC, best.whole DESC, best.key
  `)) as unknown as { id: number; key: string }[]
  const closest = Map.groupBy(rows, (row) => row.id)
  return groups.map((group, id) =>
    candidates.question(
      group,
      [...candidates.byAcronym(group.title), ...(closest.get(id) ?? []).map(({ key }) => key)],
      suggestedOf(group).rejected
    )
  )
}

export type Sorted = {
  fresh: Proposal[]
  /** Already in the queue: the matchers had the same idea, only less sure. */
  waiting: Proposal[]
  /** No longer true: the group, the catalogue or a person's decision changed since the question. */
  stale: Proposal[]
}

/** Which proposals can be written, as things are in `state`. */
export function sortProposals(state: State, proposals: readonly Proposal[]): Sorted {
  const titles = new Map(state.groups.map((group) => [refOf(group), group.title]))
  const sorted: Sorted = { fresh: [], waiting: [], stale: [] }
  for (const proposal of proposals) {
    const { group, kind, value, courseCode } = proposal
    const { pending, rejected } = state.suggestedOf(group)
    const listing = state.examCourses.get(value)
    const exists =
      kind === "exam"
        ? listing !== undefined && (courseCode === null || listing.includes(courseCode))
        : state.labels.has(value)
    if (!exists || titles.get(refOf(group)) !== group.title || rejected.has(valueKey(kind, value)))
      sorted.stale.push(proposal)
    else if (pending.has(valueKey(kind, value))) sorted.waiting.push(proposal)
    else sorted.fresh.push(proposal)
  }
  return sorted
}

/** What `saveProposals` would do now, without doing it. */
export const checkProposals = (
  db: Pick<typeof DB, "transaction">,
  proposals: readonly Proposal[],
  denylist: Denylist
): Promise<Sorted> => db.transaction(async (tx) => sortProposals(await readState(tx, denylist), proposals))

/** Puts the proposals in the queue for a person, after checking them against what the database says now. */
export async function saveProposals(
  db: Pick<typeof DB, "transaction">,
  proposals: readonly Proposal[],
  denylist: Denylist
): Promise<Sorted> {
  return db.transaction(async (tx) => {
    // The same lock as a run of the matchers: nobody links, labels or decides between the check and the write.
    await holdOffChanges(tx)
    const sorted = sortProposals(await readState(tx, denylist), proposals)
    const rows = sorted.fresh.map(({ group, kind, value, courseCode, confidence, reason }) => ({
      kind,
      platform: group.platform,
      groupId: group.groupId,
      value,
      courseCode,
      confidence,
      reason,
      source: "llm" as const,
    }))
    for (let start = 0; start < rows.length; start += BATCH)
      await tx
        .insert(SUGGESTIONS)
        .values(rows.slice(start, start + BATCH))
        .onConflictDoNothing()
    return sorted
  })
}
