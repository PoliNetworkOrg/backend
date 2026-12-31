import { and, asc, eq, exists, gt, inArray, or, type SQL, sql } from "drizzle-orm"
import { alias } from "drizzle-orm/pg-core"
import { z } from "zod"
import type { AuditTarget } from "@/audit/option"
import { type DB, SCHEMA } from "@/db"
import { courses as COURSES } from "@/db/schema/polimi"
import { logger } from "@/logger"
import { announce } from "@/websocket/live"
import { examCourses, examNames } from "./catalogue"
import {
  ChangeRefused,
  createSuggestedLabel,
  hideGroup,
  linkExam,
  linkLabelCourse,
  lockGroup,
  settleExamSuggestions,
  type Tx,
  tagGroup,
} from "./changes"
import { examProgrammes } from "./exam-programmes"
import { NO_RECO_LABEL } from "./ranking"
import {
  SUGGESTION_CONFIDENCE,
  SUGGESTION_KIND,
  SUGGESTION_SOURCE,
  SUGGESTION_STATUS,
  type SuggestionKind,
} from "./suggestion-kinds"

/* The suggestion queue: what a caller can see, accept and reject (README.md, "Suggestions"). */

const SUGGESTIONS = SCHEMA.COMMON.groupSuggestions
const LABELS = SCHEMA.COMMON.groupLabels
const TG_GROUPS = SCHEMA.TG.groups
const WA_GROUPS = SCHEMA.WA.waGroups
type Suggestion = typeof SUGGESTIONS.$inferSelect
type Can = (permission: string) => boolean

export const LABELS_WRITE = "groups:labels:write"
const HIDE_PERMISSION = { tg: "tg:groups:manage", wa: "wa:groups:manage" } as const

/** Accepting a suggestion needs the permission that making the same change directly needs. */
export function permissionFor(suggestion: Pick<Suggestion, "kind" | "platform">): string {
  if (suggestion.kind === "hide" && suggestion.platform) return HIDE_PERMISSION[suggestion.platform]
  return LABELS_WRITE
}

/** The suggestions the caller could accept. */
function acceptable(can: Can): SQL {
  const others = SUGGESTION_KIND.filter((kind) => kind !== "hide")
  const rules: (SQL | undefined)[] = [
    can(LABELS_WRITE) ? inArray(SUGGESTIONS.kind, others) : undefined,
    ...(["tg", "wa"] as const).map((platform) =>
      can(HIDE_PERMISSION[platform]) ? and(eq(SUGGESTIONS.kind, "hide"), eq(SUGGESTIONS.platform, platform)) : undefined
    ),
  ]
  return or(...rules) ?? sql`false`
}

export const MAX_SUGGESTIONS = 500

export const listInputSchema = z.object({
  status: z.enum(SUGGESTION_STATUS).default("pending"),
  kinds: z.enum(SUGGESTION_KIND).array().min(1).optional(),
  confidence: z.enum(SUGGESTION_CONFIDENCE).array().min(1).optional(),
  source: z.enum(SUGGESTION_SOURCE).optional(),
  /** One group's suggestions. Telegram and WhatsApp ids can be equal, so both or neither. */
  group: z.object({ platform: z.enum(["tg", "wa"]), groupId: z.int() }).optional(),
  /** `label` suggestions of this label, or `label_course` ones about it. */
  label: z.string().min(1).max(128).optional(),
  /** The exams this course lists, the groups of its editions, and the labels suggested for it or for its groups. */
  courseCode: z.int().positive().optional(),
  /** The last id of the previous page. */
  cursor: z.int().optional(),
  limit: z.int().min(1).max(MAX_SUGGESTIONS).default(100),
})
export type ListInput = z.infer<typeof listInputSchema>

export async function listSuggestions(db: typeof DB, can: Can, input: ListInput) {
  const listsCourse = (courseCode: number) => {
    const listed = examCourses(db).as("listed")
    return or(
      and(
        eq(SUGGESTIONS.kind, "exam"),
        or(
          eq(SUGGESTIONS.courseCode, courseCode),
          exists(
            db
              .select({ one: sql`1` })
              .from(listed)
              .where(and(eq(listed.examCode, SUGGESTIONS.value), eq(listed.courseCode, courseCode)))
          )
        )
      ),
      and(eq(SUGGESTIONS.kind, "label_course"), eq(SUGGESTIONS.value, String(courseCode))),
      and(eq(SUGGESTIONS.kind, "label"), eq(SUGGESTIONS.courseCode, courseCode))
    )
  }
  const filters = and(
    acceptable(can),
    eq(SUGGESTIONS.status, input.status),
    input.kinds && inArray(SUGGESTIONS.kind, input.kinds),
    input.confidence && inArray(SUGGESTIONS.confidence, input.confidence),
    input.source && eq(SUGGESTIONS.source, input.source),
    input.group && and(eq(SUGGESTIONS.platform, input.group.platform), eq(SUGGESTIONS.groupId, input.group.groupId)),
    input.label === undefined
      ? undefined
      : or(and(eq(SUGGESTIONS.kind, "label"), eq(SUGGESTIONS.value, input.label)), eq(LABELS.label, input.label)),
    input.courseCode === undefined ? undefined : listsCourse(input.courseCode)
  )
  const total = db
    .select({ total: sql`count(*)`.mapWith(Number) })
    .from(SUGGESTIONS)
    .leftJoin(LABELS, eq(LABELS.id, SUGGESTIONS.labelId))
    .where(filters)
  // Both tables are called "groups" to Drizzle.
  const tgGroup = alias(TG_GROUPS, "tg_group")
  const waGroup = alias(WA_GROUPS, "wa_group")
  const page = db
    .select({
      suggestion: SUGGESTIONS,
      label: LABELS.label,
      tgTitle: tgGroup.title,
      tgLink: tgGroup.link,
      waTitle: waGroup.title,
      waLink: waGroup.link,
    })
    .from(SUGGESTIONS)
    .leftJoin(LABELS, eq(LABELS.id, SUGGESTIONS.labelId))
    .leftJoin(tgGroup, eq(tgGroup.telegramId, SUGGESTIONS.tgGroupId))
    .leftJoin(waGroup, eq(waGroup.id, SUGGESTIONS.waGroupId))
    .where(and(filters, input.cursor === undefined ? undefined : gt(SUGGESTIONS.id, input.cursor)))
    .orderBy(asc(SUGGESTIONS.id))
    .limit(input.limit)
  const [[counted], rows] = await Promise.all([total, page])

  const courseCodes = rows.flatMap(({ suggestion }) =>
    suggestion.kind === "label_course" ? [Number(suggestion.value)] : (suggestion.courseCode ?? [])
  )
  const examCodes = rows.flatMap(({ suggestion }) => (suggestion.kind === "exam" ? [suggestion.value] : []))
  const [exams, programmes, courses] = await Promise.all([
    examNames(db, examCodes),
    examProgrammes(db, examCodes),
    courseCodes.length
      ? db
          .select({ courseCode: COURSES.code, name: COURSES.name, level: COURSES.level, campuses: COURSES.campuses })
          .from(COURSES)
          .where(inArray(COURSES.code, [...new Set(courseCodes)]))
      : [],
  ])
  const courseOf = new Map(courses.map((course) => [course.courseCode, course]))

  return {
    items: rows.map(({ suggestion: row, label, tgTitle, tgLink, waTitle, waLink }) => {
      const courseCode = row.kind === "label_course" ? Number(row.value) : row.courseCode
      const names = row.kind === "exam" ? exams.get(row.value) : undefined
      return {
        id: row.id,
        kind: row.kind,
        /** The group it is about; null for `label_course`. */
        group:
          row.platform && row.groupId !== null
            ? {
                platform: row.platform,
                groupId: row.groupId,
                title: tgTitle ?? waTitle ?? "",
                link: tgLink ?? waLink,
              }
            : null,
        /** The label to give the group, or the one to link to `course`. */
        label: row.kind === "label" ? row.value : row.kind === "no_reco" ? NO_RECO_LABEL : label,
        exam:
          row.kind === "exam"
            ? {
                examCode: row.value,
                ...(names ?? { nameIt: null, nameEn: null }),
                /** Which courses it is for: many exams have the same name. */
                ...(programmes.get(row.value) ?? { courses: [], sharedTables: [] }),
              }
            : null,
        course:
          courseCode === null
            ? null
            : (courseOf.get(courseCode) ?? { courseCode, name: null, level: null, campuses: [] as string[] }),
        campus: row.campus,
        confidence: row.confidence,
        source: row.source,
        reason: row.reason,
        status: row.status,
        decidedBy: row.decidedBy,
        decidedAt: row.decidedAt,
        createdAt: row.createdAt,
      }
    }),
    /** How many match, on every page. */
    total: counted?.total ?? 0,
    nextCursor: rows.length === input.limit ? (rows.at(-1)?.suggestion.id ?? null) : null,
  }
}

export type DecisionReason =
  | "not_found"
  | "already_decided"
  | "missing_permission"
  | "group_not_found"
  | "label_not_found"
  | "exam_not_found"
  | "course_not_found"
  | "failed"

export type Decision = {
  id: number
  /** `unchanged`: accepted, but the group or label was already as suggested. */
  status: "done" | "unchanged" | "failed"
  reason: DecisionReason | null
  /** How the audit log records it: as the same change made directly. */
  audit: DecisionAudit
  /** The label that accepting created, recorded as one created by hand. */
  created?: DecisionAudit
}
type DecisionAudit = { action: string; target: AuditTarget; before?: unknown; after?: unknown }

/** Makes the change a suggestion proposes, through the code the direct change goes through. */
async function apply(tx: Tx, row: Suggestion, sub: string) {
  if (row.kind === "label_course") {
    if (row.labelId === null) throw new Error("A label_course suggestion without a label")
    return linkLabelCourse(
      tx,
      row.labelId,
      { courseCode: Number(row.value), campus: row.campus, source: row.source },
      sub
    )
  }
  if (!row.platform || row.groupId === null) throw new Error("A suggestion without a group")
  const group = { platform: row.platform, groupId: row.groupId }
  switch (row.kind) {
    case "exam": {
      const link = await linkExam(
        tx,
        group,
        { examCode: row.value, courseCode: row.courseCode, source: row.source },
        sub
      )
      await settleExamSuggestions(tx, group, [row.value], "accepted", sub)
      return link
    }
    case "hide":
      return hideGroup(tx, group)
    case "label":
    case "no_reco": {
      const label = row.kind === "label" ? row.value : NO_RECO_LABEL
      const newLabel = await createSuggestedLabel(tx, label, sub)
      const added = await tagGroup(tx, group, label)
      const created: DecisionAudit | undefined = newLabel
        ? {
            action: "groups.labels.create",
            target: { type: "groups.label", id: newLabel.id, label },
            after: newLabel,
          }
        : undefined
      return { changed: added.length > 0, before: undefined, after: { label }, created }
    }
  }
}

/** The action a suggestion's change is recorded as, and what it changes. */
const ACTIONS: Record<SuggestionKind, (row: Suggestion) => string> = {
  exam: () => "groups.exams.link",
  label: () => "groups.labels.tagGroup",
  no_reco: () => "groups.labels.tagGroup",
  hide: (row) => `${row.platform}.groups.setHide`,
  label_course: () => "groups.suggestions.accept",
}

async function targetOf(tx: Tx, row: Suggestion): Promise<AuditTarget> {
  if (row.labelId !== null) {
    const [label] = await tx.select({ label: LABELS.label }).from(LABELS).where(eq(LABELS.id, row.labelId))
    return { type: "groups.label", id: row.labelId, label: label?.label }
  }
  const [group] =
    row.platform === "tg"
      ? await tx
          .select({ title: TG_GROUPS.title })
          .from(TG_GROUPS)
          .where(eq(TG_GROUPS.telegramId, row.groupId ?? 0))
      : await tx
          .select({ title: WA_GROUPS.title })
          .from(WA_GROUPS)
          .where(eq(WA_GROUPS.id, row.groupId ?? 0))
  return { type: `${row.platform}.group`, id: row.groupId, label: group?.title }
}

/**
 * Accepts or rejects one suggestion, in one transaction with the change it makes. A refusal is returned, not thrown,
 * with what the audit log needs to record it.
 */
export async function decide(
  db: Pick<typeof DB, "transaction">,
  caller: { can: Can; sub: string },
  id: number,
  verdict: "accepted" | "rejected"
): Promise<Decision> {
  const own = verdict === "accepted" ? "groups.suggestions.accept" : "groups.suggestions.reject"
  let audit: Decision["audit"] = { action: own, target: { type: "groups.suggestion", id } }
  const failed = (reason: DecisionReason): Decision => ({ id, status: "failed", reason, audit })
  try {
    const decision = await db.transaction(async (tx): Promise<Decision> => {
      // The group first, as every change of its links and suggestions does. A suggestion never changes group.
      const [about] = await tx
        .select({ platform: SUGGESTIONS.platform, groupId: SUGGESTIONS.groupId })
        .from(SUGGESTIONS)
        .where(eq(SUGGESTIONS.id, id))
      if (about?.platform && about.groupId !== null)
        await lockGroup(tx, { platform: about.platform, groupId: about.groupId })
      // Two people deciding at once: the second waits here, then finds it decided.
      const [row] = await tx.select().from(SUGGESTIONS).where(eq(SUGGESTIONS.id, id)).for("update")
      if (!row) return failed("not_found")
      audit = { action: verdict === "accepted" ? ACTIONS[row.kind](row) : own, target: await targetOf(tx, row) }
      if (!caller.can(permissionFor(row))) return failed("missing_permission")
      if (row.status !== "pending") return failed("already_decided")

      const change = verdict === "accepted" ? await apply(tx, row, caller.sub) : null
      await tx
        .update(SUGGESTIONS)
        .set({ status: verdict, decidedBy: caller.sub, decidedAt: sql`now()` })
        .where(eq(SUGGESTIONS.id, id))
      const states = change ?? {
        changed: true,
        before: { status: row.status },
        after: { status: verdict, kind: row.kind, value: row.value },
      }
      return {
        id,
        status: states.changed ? "done" : "unchanged",
        reason: null,
        audit: { ...audit, before: states.before ?? undefined, after: states.after },
        created: change && "created" in change ? change.created : undefined,
      }
    })
    // Hidden groups leave the dashboard's lists too.
    if (decision.status === "done" && decision.audit.action === "tg.groups.setHide") announce("tg.groups")
    return decision
  } catch (error) {
    if (error instanceof ChangeRefused) return failed(error.reason)
    logger.error({ err: error, suggestion: id }, "[groups] cannot decide a suggestion")
    return failed("failed")
  }
}
