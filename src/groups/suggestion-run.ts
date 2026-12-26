import { eq, inArray, sql } from "drizzle-orm"
import { DB, SCHEMA } from "@/db"
import { env } from "@/env"
import { logger } from "@/logger"
import { loadCatalogue } from "./catalogue"
import { holdOffChanges, linksOf, settleExamSuggestions, type Tx } from "./changes"
import { courseIndex, matchCourseLabels } from "./matchers/courses"
import { examMatcher } from "./matchers/exams"
import type { GroupPlatform } from "./ranking"

/*
 * The run of the catalogue matchers (README.md, "Suggestions"): every visible group and course label against the
 * catalogue, each night and on demand. It only adds what its source never proposed, so running it again changes nothing.
 */

const TG_GROUPS = SCHEMA.TG.groups
const WA_GROUPS = SCHEMA.WA.waGroups
const LABELS = SCHEMA.COMMON.groupLabels
const LABEL_COURSES = SCHEMA.COMMON.groupLabelCourses
const SUGGESTIONS = SCHEMA.COMMON.groupSuggestions
type NewSuggestion = typeof SUGGESTIONS.$inferInsert

/** PostgreSQL takes 65,535 parameters a statement. */
const BATCH = 1000

export type AcceptedLink = {
  platform: GroupPlatform
  groupId: number
  title: string
  examCode: string
  courseCode: number | null
}
export type MatcherRun = {
  /** `busy`: another process is running them. */
  status: "done" | "busy"
  /** New suggestions left for a person, by kind. */
  pending: { exam: number; labelCourse: number }
  /** New exam links made by exact matches, without a person. */
  accepted: AcceptedLink[]
}

export type RunOptions = {
  db?: Pick<typeof DB, "transaction">
  /** Whether exact exam matches become links by themselves: `GROUPS_EXAM_AUTO_ACCEPT` unless given. */
  autoAccept?: boolean
}

type Candidate = { platform: GroupPlatform; groupId: number; title: string; labels: string[] }

/** The groups the matchers read. Hidden ones are junk or closed, and `extra` ones are about no exam. */
async function loadGroups(tx: Tx): Promise<Candidate[]> {
  // The lock keeps the groups until the suggestions that name them are written; renaming one doesn't wait for it.
  const tg = await tx
    .select({ groupId: TG_GROUPS.telegramId, title: TG_GROUPS.title })
    .from(TG_GROUPS)
    .where(eq(TG_GROUPS.hide, false))
    .orderBy(TG_GROUPS.telegramId)
    .for("key share")
  const wa = await tx
    .select({ groupId: WA_GROUPS.id, title: WA_GROUPS.title })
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
  return [...withLabels("tg", tg, tgLabels), ...withLabels("wa", wa, waLabels)].filter(
    ({ labels }) => !labels.some((label) => label === "extra" || label.startsWith("extra."))
  )
}

export async function runMatchers(options: RunOptions = {}): Promise<MatcherRun> {
  const db = options.db ?? DB
  const autoAccept = options.autoAccept ?? env.GROUPS_EXAM_AUTO_ACCEPT === "on"
  return db.transaction(async (tx) => {
    const [{ locked }] = (await tx.execute(
      sql`SELECT pg_try_advisory_xact_lock(hashtext('group_matchers')) AS locked`
    )) as unknown as [{ locked: boolean }]
    if (!locked) return { status: "busy", pending: { exam: 0, labelCourse: 0 }, accepted: [] }

    const catalogue = await loadCatalogue(tx)
    // From here to the end no person's change comes between what the run reads and the links it writes.
    await holdOffChanges(tx)
    const groups = await loadGroups(tx)
    const key = (group: { platform: GroupPlatform | null; groupId: number | null }, examCode = "") =>
      `${group.platform}:${group.groupId}:${examCode}`

    const linked = new Set<string>()
    /** Groups whose exams a person has already looked at: nothing is accepted for them without asking. */
    const curated = new Set<string>()
    for (const platform of ["tg", "wa"] as const) {
      const LINKS = linksOf(platform)
      const rows = await tx
        .select({ groupId: LINKS.groupId, examCode: LINKS.examCode, source: LINKS.source })
        .from(LINKS)
      for (const row of rows) {
        linked.add(key({ platform, groupId: row.groupId }, row.examCode))
        if (row.source === "manual") curated.add(key({ platform, groupId: row.groupId }))
      }
    }
    const refused = await tx
      .selectDistinct({ platform: SUGGESTIONS.platform, groupId: SUGGESTIONS.groupId })
      .from(SUGGESTIONS)
      .where(sql`${SUGGESTIONS.kind} = 'exam' AND ${SUGGESTIONS.status} = 'rejected'`)
    for (const row of refused) curated.add(key(row))

    const match = examMatcher(catalogue.exams, courseIndex(catalogue.courses))
    const proposals: NewSuggestion[] = []
    for (const group of groups) {
      // A group with a course's label is that course's group, whatever exam its title resembles.
      const mayAccept =
        autoAccept && !curated.has(key(group)) && !group.labels.some((label) => label.startsWith("didattica."))
      for (const { examCode, courseCode, confidence, reason } of match(group.title)) {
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

    const labels = await tx
      .select({ labelId: LABELS.id, label: LABELS.label })
      .from(LABELS)
      .where(sql`${LABELS.label} LIKE 'didattica.%'`)
      .orderBy(LABELS.id)
    const mapped = new Set(
      (await tx.select().from(LABEL_COURSES)).map(({ labelId, courseCode }) => `${labelId}:${courseCode}`)
    )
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

    // What this source proposed before, whatever was decided, stays as it is.
    const created: (typeof SUGGESTIONS.$inferSelect)[] = []
    for (let start = 0; start < proposals.length; start += BATCH)
      created.push(
        ...(await tx
          .insert(SUGGESTIONS)
          .values(proposals.slice(start, start + BATCH))
          .onConflictDoNothing()
          .returning())
      )

    const titles = new Map(groups.map((group) => [key(group), group.title]))
    const accepted: AcceptedLink[] = []
    for (const platform of ["tg", "wa"] as const) {
      const rows = created.flatMap((row) =>
        row.status === "accepted" && row.platform === platform && row.groupId !== null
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

    const pending = created.filter((row) => row.status === "pending")
    return {
      status: "done",
      pending: {
        exam: pending.filter((row) => row.kind === "exam").length,
        labelCourse: pending.filter((row) => row.kind === "label_course").length,
      },
      accepted,
    }
  })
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
    const { status, pending, accepted } = await runMatchers()
    logger.info({ status, pending, accepted: accepted.length }, "[CRON] group matchers")
  } catch (error) {
    logger.error(error, "[CRON] group matchers")
  }
}
