import { TRPCError } from "@trpc/server"
import { z } from "zod"
import type { AuditRecorder } from "@/audit"
import { audit } from "@/audit/option"
import { DB } from "@/db"
import { runMatchers } from "@/groups/suggestion-run"
import {
  type Decision,
  type DecisionReason,
  decide,
  LABELS_WRITE,
  listInputSchema,
  listSuggestions,
  MAX_SUGGESTIONS,
} from "@/groups/suggestions"
import { authorOf } from "@/idp/author"
import { dashboard } from "@/idp/policies"
import { createTRPCRouter, policy } from "@/trpc"
import { ReasonError } from "@/utils/reason"

/*
 * The queue of proposed changes (README.md, "Suggestions"). The policies ask only for the dashboard: accepting a
 * suggestion needs the permission its own change needs, which differs by kind, so `decide` checks it on each row.
 */
const reviewer = policy(dashboard("admin:access"))

const MESSAGES: Record<DecisionReason, string> = {
  not_found: "Suggestion not found",
  already_decided: "Somebody has already accepted or rejected this suggestion",
  missing_permission: "Missing permission",
  group_not_found: "Group not found",
  label_not_found: "Label not found",
  exam_not_found: "No exam of the catalogue has this code",
  course_not_found: "No Politecnico course has this code",
  failed: "The change failed",
}
const codeOf = (reason: DecisionReason) =>
  reason === "missing_permission"
    ? "FORBIDDEN"
    : reason === "already_decided"
      ? "CONFLICT"
      : reason === "failed"
        ? "INTERNAL_SERVER_ERROR"
        : "NOT_FOUND"

/** The answer to a decision on one suggestion, recorded as the change it made. */
function answer(recorder: AuditRecorder, decision: Decision) {
  recorder.set(decision.audit)
  if (decision.reason)
    throw new TRPCError({
      code: codeOf(decision.reason),
      message: MESSAGES[decision.reason],
      cause: new ReasonError(decision.reason, MESSAGES[decision.reason]),
    })
  // The group had the label, the exam or the setting already: nothing changed but the queue.
  if (decision.status === "unchanged") recorder.skip()
  if (decision.created) recorder.add(decision.created)
  return { status: decision.status }
}

/** Records each row as its single decision would be, and the counts in the call's own event. */
function answerMany(recorder: AuditRecorder, decisions: readonly Decision[]) {
  const count = (status: Decision["status"]) => decisions.filter((row) => row.status === status).length
  if (count("unchanged") === decisions.length) recorder.skip()
  for (const { status, reason, audit, created } of decisions) {
    if (created) recorder.add(created)
    if (status !== "unchanged")
      recorder.add({
        action: audit.action,
        target: audit.target,
        before: audit.before,
        after: audit.after,
        error: reason,
        denied: reason === "missing_permission",
      })
  }
  recorder.set({
    target: {
      type: "groups.suggestion",
      id: null,
      label: `${count("done")} done, ${count("unchanged")} unchanged, ${count("failed")} failed`,
    },
  })
  return decisions.map(({ id, status, reason }) => ({ id, status, reason }))
}

const one = z.object({ id: z.int() })
const many = z.object({
  ids: z
    .int()
    .array()
    .min(1)
    .max(MAX_SUGGESTIONS)
    .refine((ids) => new Set(ids).size === ids.length, "Give each suggestion once"),
})

export default createTRPCRouter({
  /** Only what the caller could accept, oldest first. */
  list: reviewer.input(listInputSchema).query(({ input, ctx }) => listSuggestions(DB, ctx.can, input)),

  accept: reviewer
    .meta(audit.full())
    .input(one)
    .mutation(async ({ input, ctx }) =>
      answer(ctx.audit, await decide(DB, { can: ctx.can, sub: authorOf(ctx.actor).sub }, input.id, "accepted"))
    ),

  /** The matcher or model that proposed it never proposes it again. */
  reject: reviewer
    .meta(audit.full())
    .input(one)
    .mutation(async ({ input, ctx }) =>
      answer(ctx.audit, await decide(DB, { can: ctx.can, sub: authorOf(ctx.actor).sub }, input.id, "rejected"))
    ),

  /** Each suggestion on its own: one that can't be accepted doesn't stop the others. */
  acceptMany: reviewer
    .meta(audit.full())
    .input(many)
    .mutation(async ({ input, ctx }) => {
      const caller = { can: ctx.can, sub: authorOf(ctx.actor).sub }
      const decisions: Decision[] = []
      for (const id of input.ids) decisions.push(await decide(DB, caller, id, "accepted"))
      return answerMany(ctx.audit, decisions)
    }),

  rejectMany: reviewer
    .meta(audit.full())
    .input(many)
    .mutation(async ({ input, ctx }) => {
      const caller = { can: ctx.can, sub: authorOf(ctx.actor).sub }
      const decisions: Decision[] = []
      for (const id of input.ids) decisions.push(await decide(DB, caller, id, "rejected"))
      return answerMany(ctx.audit, decisions)
    }),

  /** Runs the matchers now, as the nightly job does. */
  run: policy(dashboard(LABELS_WRITE))
    .meta(audit.full())
    .mutation(async ({ ctx }) => {
      const { status, pending, accepted, acceptedLabels, withdrawn } = await runMatchers()
      const result = { status, pending, accepted: accepted.length, acceptedLabels: acceptedLabels.length, withdrawn }
      const toReview = Object.values(pending).reduce((sum, count) => sum + count, 0)
      if (accepted.length + acceptedLabels.length + withdrawn + toReview === 0) ctx.audit.skip()
      for (const { platform, groupId, title, examCode, courseCode } of accepted)
        ctx.audit.add({
          action: "groups.exams.link",
          target: { type: `${platform}.group`, id: groupId, label: title },
          after: { examCode, courseCode, source: "matcher" },
        })
      for (const { platform, groupId, title, label } of acceptedLabels)
        ctx.audit.add({
          action: "groups.labels.tagGroup",
          target: { type: `${platform}.group`, id: groupId, label: title },
          after: { label, source: "matcher" },
        })
      ctx.audit.set({
        target: {
          type: "groups.suggestion",
          id: null,
          label: `${accepted.length} exams linked, ${acceptedLabels.length} labels given, ${toReview} suggestions to review`,
        },
        after: result,
      })
      return result
    }),
})
