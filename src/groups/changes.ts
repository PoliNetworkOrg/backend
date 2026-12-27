import { and, eq, inArray, sql } from "drizzle-orm"
import { type DB, SCHEMA } from "@/db"
import { courses as COURSES, exams as EXAMS } from "@/db/schema/polimi"
import { ReasonError } from "@/utils/reason"
import { parseCourseLabel } from "./matchers/courses"
import { type GroupPlatform, NO_RECO_LABEL } from "./ranking"
import type { LinkSource, SuggestionStatus } from "./suggestion-kinds"

/*
 * The changes that can be made to a group by hand or by accepting a suggestion: both go through here, so they check the
 * same things. Each takes the transaction of its caller, which reads the states for the audit log from what it returns.
 */

const TG_GROUPS = SCHEMA.TG.groups
const WA_GROUPS = SCHEMA.WA.waGroups
const TG_LABELS = SCHEMA.TG.tgGroupLabelRelations
const WA_LABELS = SCHEMA.WA.waGroupLabelRelations
const TG_LINKS = SCHEMA.TG.tgGroupExamLinks
const WA_LINKS = SCHEMA.WA.waGroupExamLinks
const LABELS = SCHEMA.COMMON.groupLabels
const LABEL_COURSES = SCHEMA.COMMON.groupLabelCourses
const SUGGESTIONS = SCHEMA.COMMON.groupSuggestions

export type Tx = Parameters<Parameters<typeof DB.transaction>[0]>[0]
type Reader = Pick<typeof DB, "select">
type Writer = Pick<typeof DB, "select" | "insert">

export type GroupRef = { platform: GroupPlatform; groupId: number }
export type ChangeReason = "group_not_found" | "label_not_found" | "exam_not_found" | "course_not_found"

/** A change refused because what it names does not exist. */
export class ChangeRefused extends ReasonError<ChangeReason> {}

export const linksOf = (platform: GroupPlatform) => (platform === "tg" ? TG_LINKS : WA_LINKS)

/**
 * Keeps the matcher run out until the transaction ends: it reads which exams people decided on, and then links the
 * others. Changes don't wait for each other here, only for a run, which takes under a second. Take it before any row.
 */
export const holdOffMatchers = (tx: Tx) =>
  tx.execute(sql`SELECT pg_advisory_xact_lock_shared(hashtext('group_changes'))`)
/** The run's side: waits for the changes in progress, and holds off the next ones. */
export const holdOffChanges = (tx: Tx) => tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext('group_changes'))`)

/**
 * Locks a group before its exam links or suggestions change. Accepting, linking and unlinking each write a link and
 * settle every source's suggestions of it, so two on one group take turns; and so do they with a group that migrates
 * or is deleted. Nothing is locked when the group is gone.
 */
export async function lockGroup(tx: Tx, { platform, groupId }: GroupRef) {
  await holdOffMatchers(tx)
  if (platform === "tg")
    await tx
      .select({ id: TG_GROUPS.telegramId })
      .from(TG_GROUPS)
      .where(eq(TG_GROUPS.telegramId, groupId))
      .for("no key update")
  else await tx.select({ id: WA_GROUPS.id }).from(WA_GROUPS).where(eq(WA_GROUPS.id, groupId)).for("no key update")
}

async function assertGroupExists(db: Reader, { platform, groupId }: GroupRef) {
  const groups =
    platform === "tg"
      ? await db.select({ id: TG_GROUPS.telegramId }).from(TG_GROUPS).where(eq(TG_GROUPS.telegramId, groupId)).limit(1)
      : await db.select({ id: WA_GROUPS.id }).from(WA_GROUPS).where(eq(WA_GROUPS.id, groupId)).limit(1)
  if (!groups.length) throw new ChangeRefused("group_not_found", "Group not found")
}

/** The group and the label a change names, or an error saying which one is missing. */
export async function groupAndLabel(db: Reader, group: GroupRef, label: string): Promise<{ labelId: number }> {
  await assertGroupExists(db, group)
  const [row] = await db.select({ id: LABELS.id }).from(LABELS).where(eq(LABELS.label, label)).limit(1)
  if (!row) throw new ChangeRefused("label_not_found", "Label not found")
  return { labelId: row.id }
}

/** Gives a group a label. Returns the new relation, or nothing when the group had it already. */
export async function tagGroup(db: Writer, group: GroupRef, label: string) {
  const { labelId } = await groupAndLabel(db, group, label)
  const values = { groupId: group.groupId, labelId }
  return group.platform === "tg"
    ? await db.insert(TG_LABELS).values(values).onConflictDoNothing().returning()
    : await db.insert(WA_LABELS).values(values).onConflictDoNothing().returning()
}

/**
 * Takes a label off a group and rejects every suggestion of it, or writes a rejected one if there was none, so the
 * matchers don't give it back. Returns the removed relations: none when the group didn't have the label.
 */
export async function untagGroup(tx: Tx, group: GroupRef, label: string, sub: string) {
  await lockGroup(tx, group)
  const { labelId } = await groupAndLabel(tx, group, label)
  const { groupId, platform } = group
  const removed =
    platform === "tg"
      ? await tx
          .delete(TG_LABELS)
          .where(and(eq(TG_LABELS.groupId, groupId), eq(TG_LABELS.labelId, labelId)))
          .returning()
      : await tx
          .delete(WA_LABELS)
          .where(and(eq(WA_LABELS.groupId, groupId), eq(WA_LABELS.labelId, labelId)))
          .returning()
  if (removed.length === 0) return removed
  const suggestion = { kind: label === NO_RECO_LABEL ? "no_reco" : "label", platform, groupId, value: label } as const
  const refused = { status: "rejected", decidedBy: sub, decidedAt: sql`now()` } as const
  await tx
    .update(SUGGESTIONS)
    .set(refused)
    .where(
      and(
        eq(SUGGESTIONS.platform, platform),
        eq(SUGGESTIONS.groupId, groupId),
        eq(SUGGESTIONS.kind, suggestion.kind),
        eq(SUGGESTIONS.value, label)
      )
    )
  await tx
    .insert(SUGGESTIONS)
    .values({ ...suggestion, ...refused, confidence: "low", source: "matcher", reason: "Removed by hand" })
    .onConflictDoNothing()
  return removed
}

/**
 * Creates the label a suggestion needs when it is missing: a course's next cohort (`….26-27`), with the colour of the
 * course's label, or the reserved `no-reco`. Any other missing label is refused by {@link tagGroup}. Returns the new
 * label, or null when there was nothing to create.
 */
export async function createSuggestedLabel(tx: Tx, label: string, sub: string) {
  const [exists] = await tx.select({ id: LABELS.id }).from(LABELS).where(eq(LABELS.label, label)).limit(1)
  if (exists) return null
  let color: string | undefined
  if (label !== NO_RECO_LABEL) {
    const parsed = parseCourseLabel(label)
    if (!parsed?.cohort) return null
    // The course's label, or another cohort's when the course has none of its own.
    const [course] = await tx
      .select({ color: LABELS.color })
      .from(LABELS)
      .where(sql`${LABELS.label} = ${parsed.path} OR starts_with(${LABELS.label}, ${`${parsed.path}.`})`)
      .orderBy(LABELS.label)
      .limit(1)
    if (!course) return null
    color = course.color
  }
  const [created] = await tx
    .insert(LABELS)
    .values({ label, color, createdBySub: sub })
    .onConflictDoNothing()
    .returning()
  return created ?? null
}

/** Hides a group from students. */
export async function hideGroup(tx: Tx, { platform, groupId }: GroupRef) {
  const [before] =
    platform === "tg"
      ? await tx.select({ hide: TG_GROUPS.hide }).from(TG_GROUPS).where(eq(TG_GROUPS.telegramId, groupId)).for("update")
      : await tx.select({ hide: WA_GROUPS.hide }).from(WA_GROUPS).where(eq(WA_GROUPS.id, groupId)).for("update")
  if (!before) throw new ChangeRefused("group_not_found", "Group not found")
  if (platform === "tg") await tx.update(TG_GROUPS).set({ hide: true }).where(eq(TG_GROUPS.telegramId, groupId))
  else await tx.update(WA_GROUPS).set({ hide: true }).where(eq(WA_GROUPS.id, groupId))
  return { changed: !before.hide, before, after: { hide: true } }
}

export type ExamLink = { examCode: string; courseCode: number | null; source: LinkSource }
const linkState = ({ examCode, courseCode, source }: ExamLink): ExamLink => ({ examCode, courseCode, source })

/** Whether no person made or confirmed a link. */
export const isAutomatic = (link: { createdBySub: string | null; modifiedBySub: string | null }) =>
  link.createdBySub === null && link.modifiedBySub === null

async function assertCourseExists(db: Reader, courseCode: number) {
  const [course] = await db.select({ code: COURSES.code }).from(COURSES).where(eq(COURSES.code, courseCode)).limit(1)
  if (!course) throw new ChangeRefused("course_not_found", "No Politecnico course has this code")
}

/**
 * Links a group to an exam of any loaded year, or changes the course of a link that exists. A link already as asked is
 * left alone, unless the matcher made it by itself: then it becomes the person's who asks for it. Accepting a
 * suggestion never changes a link that a person made or confirmed: only linking by hand does.
 */
export async function linkExam(tx: Tx, group: GroupRef, link: ExamLink, sub: string) {
  await lockGroup(tx, group)
  await assertGroupExists(tx, group)
  const [exam] = await tx
    .select({ examCode: EXAMS.examCode })
    .from(EXAMS)
    .where(eq(EXAMS.examCode, link.examCode))
    .limit(1)
  if (!exam) throw new ChangeRefused("exam_not_found", "No exam of the catalogue has this code")
  if (link.courseCode !== null) await assertCourseExists(tx, link.courseCode)

  const LINKS = linksOf(group.platform)
  const [created] = await tx
    .insert(LINKS)
    .values({ groupId: group.groupId, ...linkState(link), createdBySub: sub })
    .onConflictDoNothing()
    .returning()
  if (created) return { changed: true, before: null, after: linkState(created) }

  const same = and(eq(LINKS.groupId, group.groupId), eq(LINKS.examCode, link.examCode))
  const [old] = await tx.select().from(LINKS).where(same).for("update")
  const before = linkState(old)
  if (!isAutomatic(old) && (link.source !== "manual" || old.courseCode === link.courseCode))
    return { changed: false, before, after: before }
  const [updated] = await tx
    .update(LINKS)
    .set({ courseCode: link.courseCode, source: link.source, modifiedBySub: sub })
    .where(same)
    .returning()
  return { changed: true, before, after: linkState(updated) }
}

const examSuggestions = (group: GroupRef, examCodes: readonly string[]) =>
  and(
    eq(SUGGESTIONS.platform, group.platform),
    eq(SUGGESTIONS.groupId, group.groupId),
    eq(SUGGESTIONS.kind, "exam"),
    inArray(SUGGESTIONS.value, [...examCodes])
  )

/**
 * Removes a group's link to an exam and rejects every suggestion of it. A link made by hand may never have been
 * suggested: a rejected suggestion is written then, or the matchers would make the link again. Returns the link, or
 * null when there was none.
 */
export async function unlinkExam(tx: Tx, group: GroupRef, examCode: string, sub: string) {
  await lockGroup(tx, group)
  const LINKS = linksOf(group.platform)
  const [removed] = await tx
    .delete(LINKS)
    .where(and(eq(LINKS.groupId, group.groupId), eq(LINKS.examCode, examCode)))
    .returning()
  if (!removed) return null
  await settleExamSuggestions(tx, group, [examCode], "rejected", sub)
  await tx
    .insert(SUGGESTIONS)
    .values({
      kind: "exam",
      ...group,
      value: examCode,
      courseCode: removed.courseCode,
      confidence: "low",
      source: "matcher",
      reason: "Unlinked by hand",
      status: "rejected",
      decidedBy: sub,
      decidedAt: sql`now()`,
    })
    .onConflictDoNothing()
  return linkState(removed)
}

export type LabelCourse = { courseCode: number; campus: string | null; source: LinkSource }

/** Links a course label to a Politecnico course. A link that exists is left alone. */
export async function linkLabelCourse(tx: Tx, labelId: number, link: LabelCourse, sub: string) {
  await assertCourseExists(tx, link.courseCode)
  const [created] = await tx
    .insert(LABEL_COURSES)
    .values({ labelId, ...link, createdBySub: sub })
    .onConflictDoNothing()
    .returning()
  return { changed: created !== undefined, before: null, after: link }
}

/**
 * Decides the suggestions that a change just made or undid settles, whoever proposed them: an exam linked by hand needs
 * no review, and one unlinked must not be proposed again.
 */
export async function settleExamSuggestions(
  tx: Tx,
  group: GroupRef,
  examCodes: readonly string[],
  status: Exclude<SuggestionStatus, "pending">,
  sub: string | null
) {
  if (examCodes.length === 0) return
  await tx
    .update(SUGGESTIONS)
    .set({ status, decidedBy: sub, decidedAt: sql`now()` })
    .where(
      and(
        examSuggestions(group, examCodes),
        // An unlinked exam was accepted before; a link by hand overrides an earlier refusal too, and confirms what the
        // matcher accepted by itself.
        sub === null
          ? sql`${SUGGESTIONS.status} <> ${status}`
          : sql`(${SUGGESTIONS.status} <> ${status} OR ${SUGGESTIONS.decidedBy} IS NULL)`
      )
    )
}
