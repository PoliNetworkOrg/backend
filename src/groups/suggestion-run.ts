import { and, eq, getTableColumns, inArray, sql } from "drizzle-orm"
import { DB, SCHEMA } from "@/db"
import { env } from "@/env"
import { logger } from "@/logger"
import { switches } from "@/switches"
import { loadCatalogue } from "./catalogue"
import { holdOffChanges, isAutomatic, linksOf, settleExamSuggestions, type Tx, tagGroup } from "./changes"
import { courseTargets, labelSuggester } from "./matchers/course-titles"
import { courseIndex, matchCourseLabels } from "./matchers/courses"
import { examMatcher } from "./matchers/exams"
import { findDuplicates, matchJunk } from "./matchers/hygiene"
import { learnSections, letterRange } from "./matchers/sections"
import { canonicalWords } from "./matchers/text"
import { currentAcademicYear, type GroupPlatform, NO_RECO_LABEL } from "./ranking"
import { DUPLICATE_VALUE, type SuggestionKind } from "./suggestion-kinds"

/*
 * The run of the matchers (README.md, "Suggestions"): every visible group and course label against the catalogue, and
 * the groups against each other, each night and on demand. It adds what its source never proposed, and brings what
 * still waits for a person up to date, so running it again changes nothing.
 */

const TG_GROUPS = SCHEMA.TG.groups
const WA_GROUPS = SCHEMA.WA.waGroups
const LABELS = SCHEMA.COMMON.groupLabels
const LABEL_COURSES = SCHEMA.COMMON.groupLabelCourses
const SUGGESTIONS = SCHEMA.COMMON.groupSuggestions
type NewSuggestion = typeof SUGGESTIONS.$inferInsert

/** PostgreSQL takes 65,535 parameters a statement. */
export const BATCH = 1000

export type AcceptedLink = {
  platform: GroupPlatform
  groupId: number
  title: string
  examCode: string
  courseCode: number | null
}
export type AcceptedLabel = { platform: GroupPlatform; groupId: number; title: string; label: string }
type PendingCounts = { exam: number; labelCourse: number; label: number; hide: number; noReco: number }
export type MatcherRun = {
  /** `busy`: another process is running them. */
  status: "done" | "busy"
  /** New suggestions left for a person, by kind. */
  pending: PendingCounts
  /** New exam links made by exact matches, without a person. */
  accepted: AcceptedLink[]
  /** New course and cohort labels given to groups by exact matches, without a person. */
  acceptedLabels: AcceptedLabel[]
  /** Pending suggestions taken back because their reason is gone. */
  withdrawn: number
}

export type RunOptions = {
  db?: Pick<typeof DB, "transaction">
  /** Whether exact exam matches become links by themselves: `GROUPS_EXAM_AUTO_ACCEPT` unless given. */
  autoAccept?: boolean
  /** Whether exact course and cohort labels are given by themselves: the switch `groups-label-auto-accept` unless given. */
  autoLabel?: boolean
  now?: Date
}

export type Candidate = {
  platform: GroupPlatform
  groupId: number
  title: string
  link: string | null
  labels: string[]
}

const COUNTED: Record<SuggestionKind, keyof PendingCounts> = {
  exam: "exam",
  label_course: "labelCourse",
  label: "label",
  hide: "hide",
  no_reco: "noReco",
}
function countPending(rows: readonly { kind: SuggestionKind; status: string }[]): PendingCounts {
  const counts: PendingCounts = { exam: 0, labelCourse: 0, label: 0, hide: 0, noReco: 0 }
  for (const { kind, status } of rows) if (status === "pending") counts[COUNTED[kind]]++
  return counts
}

/** `extra` groups are about no course and no exam. */
export const isExtra = ({ labels }: Candidate) =>
  labels.some((label) => label === "extra" || label.startsWith("extra."))
export const isCourseLabel = (label: string) => label.startsWith("didattica.")

/** The groups the matchers read. Hidden ones are junk or closed. */
export async function loadGroups(tx: Tx): Promise<Candidate[]> {
  // The lock keeps the groups until the suggestions that name them are written; renaming one doesn't wait for it.
  const tg = await tx
    .select({ groupId: TG_GROUPS.telegramId, title: TG_GROUPS.title, link: TG_GROUPS.link })
    .from(TG_GROUPS)
    .where(eq(TG_GROUPS.hide, false))
    .orderBy(TG_GROUPS.telegramId)
    .for("key share")
  const wa = await tx
    .select({ groupId: WA_GROUPS.id, title: WA_GROUPS.title, link: WA_GROUPS.link })
    .from(WA_GROUPS)
    .where(eq(WA_GROUPS.hide, false))
    .orderBy(WA_GROUPS.id)
    .for("key share")
  const { tgGroupLabelRelations: TG_LABELS } = SCHEMA.TG
  const { waGroupLabelRelations: WA_LABELS } = SCHEMA.WA
  const tgLabels = await tx
    .select({ groupId: TG_LABELS.groupId, label: LABELS.label })
    .from(TG_LABELS)
    .innerJoin(LABELS, eq(LABELS.id, TG_LABELS.labelId))
  const waLabels = await tx
    .select({ groupId: WA_LABELS.groupId, label: LABELS.label })
    .from(WA_LABELS)
    .innerJoin(LABELS, eq(LABELS.id, WA_LABELS.labelId))
  const withLabels = (platform: GroupPlatform, groups: typeof tg, labels: typeof tgLabels) => {
    const byGroup = Map.groupBy(labels, (row) => row.groupId)
    return groups.map((group) => ({
      platform,
      ...group,
      labels: byGroup.get(group.groupId)?.map((row) => row.label) ?? [],
    }))
  }
  return [...withLabels("tg", tg, tgLabels), ...withLabels("wa", wa, waLabels)]
}

export async function runMatchers(options: RunOptions = {}): Promise<MatcherRun> {
  const db = options.db ?? DB
  const autoAccept = options.autoAccept ?? env.GROUPS_EXAM_AUTO_ACCEPT === "on"
  // Off when the database can't answer.
  const autoLabel = options.autoLabel ?? (await switches.isOnNow("groups-label-auto-accept"))
  const academicYear = currentAcademicYear(options.now, env.GROUPS_ACADEMIC_YEAR_SWITCH)
  return db.transaction(async (tx) => {
    const [{ locked }] = (await tx.execute(
      sql`SELECT pg_try_advisory_xact_lock(hashtext('group_matchers')) AS locked`
    )) as unknown as [{ locked: boolean }]
    if (!locked) return { status: "busy", pending: countPending([]), accepted: [], acceptedLabels: [], withdrawn: 0 }

    const catalogue = await loadCatalogue(tx)
    // From here to the end no person's change comes between what the run reads and the links it writes.
    await holdOffChanges(tx)
    const groups = await loadGroups(tx)
    const key = (group: { platform: GroupPlatform | null; groupId: number | null }, examCode = "") =>
      `${group.platform}:${group.groupId}:${examCode}`

    const linked = new Set<string>()
    /** Groups whose exams a person has already looked at: nothing is accepted for them without asking. */
    const curated = new Set<string>()
    /** Groups a person linked to an exam, by hand or by accepting it: they are not a course's. */
    const examGroups = new Set<string>()
    /** The exams people linked each group to, with the course when they chose one. */
    const examsByPeople = new Map<string, { examCode: string; courseCode: number | null }[]>()
    for (const platform of ["tg", "wa"] as const) {
      const LINKS = linksOf(platform)
      const rows = await tx
        .select({
          groupId: LINKS.groupId,
          examCode: LINKS.examCode,
          courseCode: LINKS.courseCode,
          source: LINKS.source,
          createdBySub: LINKS.createdBySub,
          modifiedBySub: LINKS.modifiedBySub,
        })
        .from(LINKS)
      for (const row of rows) {
        linked.add(key({ platform, groupId: row.groupId }, row.examCode))
        if (row.source === "manual") curated.add(key({ platform, groupId: row.groupId }))
        if (isAutomatic(row)) continue
        const group = key({ platform, groupId: row.groupId })
        examGroups.add(group)
        const { examCode, courseCode } = row
        examsByPeople.set(group, [...(examsByPeople.get(group) ?? []), { examCode, courseCode }])
      }
    }
    const refused = await tx
      .select({
        kind: SUGGESTIONS.kind,
        platform: SUGGESTIONS.platform,
        groupId: SUGGESTIONS.groupId,
        labelId: SUGGESTIONS.labelId,
        value: SUGGESTIONS.value,
      })
      .from(SUGGESTIONS)
      .where(eq(SUGGESTIONS.status, "rejected"))
    for (const row of refused) if (row.kind === "exam") curated.add(key(row))
    /** Groups a person refused a label for: the next ones wait for them. */
    const labelRefused = new Set(refused.filter((row) => row.kind === "label").map((row) => key(row)))
    /** Groups a person refused to hide: whatever their title says, they are not junk. */
    const hideRefused = new Set(refused.filter((row) => row.kind === "hide").map((row) => key(row)))

    const courses = courseIndex(catalogue.courses)
    const match = examMatcher(catalogue.exams, courses)
    // Only from people's links: the matcher's own would confirm themselves.
    const sections = learnSections(
      groups.map((group) => ({ title: group.title, exams: examsByPeople.get(key(group)) ?? [] })),
      catalogue.exams,
      courses
    )
    const proposals: NewSuggestion[] = []
    const examTitles = new Set<string>()
    for (const group of groups) {
      if (isExtra(group)) continue
      // A group with a course's label is that course's group, whatever exam its title resembles.
      const ofCourse = group.labels.some(isCourseLabel)
      const mayAccept = autoAccept && !curated.has(key(group)) && !ofCourse
      const likely = sections.get(letterRange(group.title) ?? "")
      const byTitle = match(group.title)
      const exactByTitle = new Set(byTitle.flatMap((found) => (found.confidence === "exact" ? [found.examCode] : [])))
      // Only the title says that a group is an exam's, not what a range suggests: a person hasn't checked that yet, and
      // the group's course and cohort suggestions would be gone.
      if (exactByTitle.size > 0) examTitles.add(key(group))
      for (const { examCode, courseCode, confidence, reason } of likely ? match(group.title, likely) : byTitle) {
        // By the title too: what a range narrows is at most `high`.
        if (ofCourse && !exactByTitle.has(examCode)) continue
        if (linked.has(key(group, examCode))) continue
        const accepted = mayAccept && confidence === "exact"
        proposals.push({
          kind: "exam",
          platform: group.platform,
          groupId: group.groupId,
          value: examCode,
          courseCode,
          confidence,
          reason,
          source: "matcher",
          ...(accepted ? { status: "accepted", decidedAt: new Date() } : {}),
        })
      }
    }

    const allLabels = await tx
      .select({ labelId: LABELS.id, label: LABELS.label })
      .from(LABELS)
      .orderBy(LABELS.id)
      .for("key share")
    const labels = allLabels.filter(({ label }) => isCourseLabel(label))
    const labelCourses = await tx.select().from(LABEL_COURSES)
    const mapped = new Set(labelCourses.map(({ labelId, courseCode }) => `${labelId}:${courseCode}`))
    for (const { labelId, courseCode, campus, confidence, reason } of matchCourseLabels(labels, catalogue.courses))
      if (!mapped.has(`${labelId}:${courseCode}`))
        proposals.push({
          kind: "label_course",
          labelId,
          value: String(courseCode),
          campus,
          confidence,
          reason,
          source: "matcher",
        })

    const known = new Set(allLabels.map(({ label }) => label))
    const suggestLabels = labelSuggester({
      courses: catalogue.courses,
      examNames: new Set(
        catalogue.exams.flatMap(({ nameIt, nameEn }) => [nameIt, nameEn].map((name) => canonicalWords(name).join(" ")))
      ),
      targets: courseTargets(
        labels,
        catalogue.courses,
        labelCourses,
        new Set(refused.flatMap((row) => (row.kind === "label_course" ? [`${row.labelId}:${row.value}`] : [])))
      ),
      known,
      academicYear,
    })
    const junk = new Set<string>()
    for (const group of groups) {
      const about = { platform: group.platform, groupId: group.groupId, source: "matcher" } as const
      const found = hideRefused.has(key(group)) ? null : matchJunk(group.title)
      if (found) {
        junk.add(key(group))
        proposals.push({ kind: "hide", value: "hide", ...about, ...found })
        continue
      }
      if (isExtra(group)) continue
      const { labels: suggested, pastCohort } = suggestLabels(group)
      const isExam = examTitles.has(key(group)) || examGroups.has(key(group))
      for (const { label, courseCode, confidence, reason } of suggested) {
        const ofCourse = isCourseLabel(label)
        if (ofCourse && isExam) continue
        // A person makes each new cohort's label, by accepting the first group that needs it, and decides whether a
        // course that is over still belongs on the website.
        const accepted =
          autoLabel &&
          ofCourse &&
          confidence === "exact" &&
          known.has(label) &&
          pastCohort === null &&
          !labelRefused.has(key(group))
        proposals.push({
          kind: "label",
          value: label,
          courseCode,
          confidence,
          reason,
          ...about,
          ...(accepted ? { status: "accepted", decidedAt: new Date() } : {}),
        })
      }
      // An exam outlives the cohort its group was made for, unless a person said that the group is the cohort's.
      const isCohort = !isExam || group.labels.some(isCourseLabel)
      if (pastCohort && isCohort && !group.labels.includes(NO_RECO_LABEL))
        proposals.push({ kind: "no_reco", value: NO_RECO_LABEL, ...about, ...pastCohort })
    }
    for (const { group, kind, reason } of findDuplicates(groups.filter((group) => !junk.has(key(group)))))
      proposals.push({
        kind,
        value: kind === "hide" ? "hide" : DUPLICATE_VALUE,
        platform: group.platform,
        groupId: group.groupId,
        confidence: "medium",
        reason,
        source: "matcher",
      })

    const withdrawn = await withdrawStale(tx, proposals)
    const created = await writeProposals(tx, proposals)

    const titles = new Map(groups.map((group) => [key(group), group.title]))
    const accepted: AcceptedLink[] = []
    for (const platform of ["tg", "wa"] as const) {
      const rows = created.flatMap((row) =>
        row.kind === "exam" && row.status === "accepted" && row.platform === platform && row.groupId !== null
          ? [{ groupId: row.groupId, examCode: row.value, courseCode: row.courseCode, source: row.source }]
          : []
      )
      // Only the links written here: `run` reports and records them as the matcher's.
      for (let start = 0; start < rows.length; start += BATCH) {
        const LINKS = linksOf(platform)
        const written = await tx
          .insert(LINKS)
          .values(rows.slice(start, start + BATCH))
          .onConflictDoNothing()
          .returning({ groupId: LINKS.groupId, examCode: LINKS.examCode, courseCode: LINKS.courseCode })
        for (const link of written)
          accepted.push({ platform, ...link, title: titles.get(key({ platform, groupId: link.groupId })) ?? "" })
      }
    }
    // Another source may have proposed the same links and still wait for an answer.
    await settleAccepted(tx, accepted)

    const acceptedLabels: AcceptedLabel[] = []
    for (const { kind, status, platform, groupId, value: label } of created) {
      if (kind !== "label" || status !== "accepted" || !platform || groupId === null) continue
      const added = await tagGroup(tx, { platform, groupId }, label)
      if (added.length > 0)
        acceptedLabels.push({ platform, groupId, label, title: titles.get(key({ platform, groupId })) ?? "" })
    }
    return { status: "done", pending: countPending(created), accepted, acceptedLabels, withdrawn }
  })
}

/** What a source proposes only once, as in `common_group_suggestions_once`. */
const proposalKey = (row: Pick<NewSuggestion, "kind" | "platform" | "groupId" | "labelId" | "value">) =>
  [row.kind, row.platform, row.groupId, row.labelId, row.value].map((part) => part ?? "").join("|")

/**
 * Writes the proposals and returns the new ones. One that still waits for a person gets today's confidence and reason,
 * since confirming a label's courses makes its groups' labels surer, and goes on waiting. A decided one stays as it is.
 */
async function writeProposals(tx: Tx, proposals: readonly NewSuggestion[]) {
  // One statement can't update a row twice.
  const seen = new Set<string>()
  const unique = proposals.filter((row) => !seen.has(proposalKey(row)) && seen.add(proposalKey(row)))
  const { confidence, reason, courseCode, campus } = SUGGESTIONS
  const created: (typeof SUGGESTIONS.$inferSelect)[] = []
  for (let start = 0; start < unique.length; start += BATCH) {
    const written = await tx
      .insert(SUGGESTIONS)
      .values(unique.slice(start, start + BATCH))
      .onConflictDoUpdate({
        target: [
          SUGGESTIONS.platform,
          SUGGESTIONS.groupId,
          SUGGESTIONS.labelId,
          SUGGESTIONS.kind,
          SUGGESTIONS.value,
          SUGGESTIONS.source,
        ],
        set: {
          confidence: sql`excluded.confidence`,
          reason: sql`excluded.reason`,
          courseCode: sql`excluded.course_code`,
          campus: sql`excluded.campus`,
        },
        setWhere: sql`${SUGGESTIONS.status} = 'pending' AND (${confidence}, ${reason}, ${courseCode}, ${campus})
          IS DISTINCT FROM (excluded.confidence, excluded.reason, excluded.course_code, excluded.campus)`,
      })
      // PostgreSQL sets `xmax` on a row it updated, not on one it inserted.
      .returning({ ...getTableColumns(SUGGESTIONS), isNew: sql<boolean>`xmax = 0` })
    for (const { isNew, ...row } of written) if (isNew) created.push(row)
  }
  return created
}

/**
 * Takes back the pending suggestions that no longer hold: a group's title changed, a person chose the label, the other
 * copy is gone, or a label's courses are read better. Nobody has decided on them, so they can come back. Those about
 * exams stay.
 */
async function withdrawStale(tx: Tx, proposals: readonly NewSuggestion[]): Promise<number> {
  const current = new Set(proposals.map(proposalKey))
  const waiting = await tx
    .select()
    .from(SUGGESTIONS)
    .where(
      and(
        eq(SUGGESTIONS.source, "matcher"),
        eq(SUGGESTIONS.status, "pending"),
        inArray(SUGGESTIONS.kind, ["label", "label_course", "hide", "no_reco"])
      )
    )
  const stale = waiting.filter((row) => !current.has(proposalKey(row))).map((row) => row.id)
  for (let start = 0; start < stale.length; start += BATCH)
    await tx.delete(SUGGESTIONS).where(inArray(SUGGESTIONS.id, stale.slice(start, start + BATCH)))
  return stale.length
}

async function settleAccepted(tx: Tx, accepted: readonly AcceptedLink[]) {
  if (accepted.length === 0) return
  const waiting = await tx
    .select({ platform: SUGGESTIONS.platform, groupId: SUGGESTIONS.groupId, value: SUGGESTIONS.value })
    .from(SUGGESTIONS)
    .where(
      sql`${SUGGESTIONS.kind} = 'exam' AND ${SUGGESTIONS.status} = 'pending' AND ${inArray(SUGGESTIONS.value, [
        ...new Set(accepted.map((link) => link.examCode)),
      ])}`
    )
  for (const { platform, groupId, examCode } of accepted)
    if (waiting.some((row) => row.platform === platform && row.groupId === groupId && row.value === examCode))
      await settleExamSuggestions(tx, { platform, groupId }, [examCode], "accepted", null)
}

/** The nightly run: it logs what it found and never throws. */
export async function runMatchersNightly(): Promise<void> {
  try {
    const { status, pending, accepted, acceptedLabels, withdrawn } = await runMatchers()
    logger.info(
      { status, pending, accepted: accepted.length, acceptedLabels: acceptedLabels.length, withdrawn },
      "[CRON] group matchers"
    )
  } catch (error) {
    logger.error(error, "[CRON] group matchers")
  }
}
