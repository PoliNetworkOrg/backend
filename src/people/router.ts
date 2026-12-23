import { z } from "zod"
import type { AuditRecorder } from "@/audit"
import { type AuditTargetOf, audit } from "@/audit/option"
import { SCOPE } from "@/idp/policies"
import { createTRPCRouter, policy } from "@/trpc"
import { MonthCountsSchema, MonthsSchema } from "@/utils/calendar"
import { CountSchema } from "@/utils/count-schema"
import * as C from "./contract"
import { fail, requireGeneral, requireSelf } from "./model"
import type { PeopleService } from "./service"
import type { Viewer } from "./types"

/**
 * The person a call names (`id` or `personId`) or creates, kept only when it is a valid People id: the raw input is not
 * validated yet. Handlers name the target from their validated input too, which wins over this.
 */
const personTarget: AuditTargetOf = ({ input, data }) => {
  const field = (value: unknown, key: "id" | "personId") =>
    value && typeof value === "object" ? (value as Record<string, unknown>)[key] : undefined
  for (const candidate of [field(input, "id"), field(input, "personId"), field(data, "id")]) {
    const id = C.personIdSchema.safeParse(candidate)
    if (id.success) return { type: "people.person", id: id.data }
  }
  return { type: "people.person", id: null }
}

/** Name the saved people, including approvals Auth refused after People recorded the attempt. */
function auditAssignments(audit: AuditRecorder, input: C.AssignmentsInput, rows: C.BulkRow[]) {
  const ids = [
    ...new Set(
      rows.flatMap((row) =>
        row.personId && (row.status === "done" || row.reason === "auth_refused") ? [row.personId] : []
      )
    ),
  ]
  if (input.dryRun || ids.length === 0) {
    audit.skip()
    return
  }
  // A bulk call can name 500 people. Split the IDs across the two target fields to stay within audit's string limit.
  const rest = ids.slice(250)
  audit.set({
    target: {
      type: "people.person",
      id: ids.slice(0, 250).join(","),
      ...(rest.length ? { label: `Also: ${rest.join(",")}` } : {}),
    },
  })
}

/**
 * The reasons People only gives with `FORBIDDEN`: the caller lacks a permission or a role. A single-row call refused
 * with one is recorded as denied, and so is a bulk row. A test keeps the list in step with the service.
 */
export const DENIED_REASONS: ReadonlySet<C.PeopleReason> = new Set([
  "missing_permission",
  "not_linked_to_record",
  "not_team_lead",
  "no_readable_teams",
  "not_current_capo",
  "role_change_forbidden",
  "self_link",
])

/**
 * Records a bulk call on people as the single-row procedure `single` records each row: one event per row that was
 * done or failed, with its outcome (denied for a missing permission), then the call's own event with the counts. A dry
 * run, or a call that skipped every row, changed nothing and records nothing.
 */
function auditRows(audit: AuditRecorder, path: string, single: string, dryRun: boolean, rows: C.PersonBulkRow[]) {
  const count = (status: C.PersonBulkRow["status"]) => rows.filter((row) => row.status === status).length
  if (dryRun || count("skipped") === rows.length) {
    audit.skip()
    return
  }
  const action = path.replace(/[^.]+$/, single)
  for (const row of rows)
    if (row.status !== "skipped")
      audit.add({
        action,
        target: { type: "people.person", id: row.personId },
        // The code only: messages name the person, whom the target already identifies.
        error: row.status === "failed" ? (row.reason ?? "failed") : null,
        denied: row.status === "failed" && !!row.reason && DENIED_REASONS.has(row.reason),
      })
  audit.set({
    target: {
      type: "people.person",
      id: null,
      label: `${count("done")} done, ${count("skipped")} skipped, ${count("failed")} failed`,
    },
  })
}

/**
 * Factory keeps policy and shape tests independent of databases and external services.
 *
 * The service checks every role change again with the same rules as PoliNetwork Auth (`rules.ts`). Team changes
 * are open to every dashboard user here, since a team's Lead may add and remove its members.
 */
export function createPeopleRouter(people: PeopleService) {
  // People keeps each record's history in `people_activity`, behind its own permissions: the audit log only says who
  // changed which record, and whether it worked.
  const user = policy({ user: { scope: SCOPE.admin } })
    .meta(audit.minimal({ target: personTarget }))
    .use(async ({ ctx, next }) => {
      if (ctx.actor.kind !== "user")
        fail("FORBIDDEN", "missing_permission", "People is for signed-in people, not for applications.")
      const sub = ctx.actor.sub
      const viewer: Viewer = {
        sub,
        telegramId: ctx.actor.telegramId,
        can: ctx.can,
        holdsRole: (role) => {
          const index = ctx.access?.current()
          return !!index && index.hasRole(index.bySub(sub), role)
        },
        access: (other) => {
          const index = ctx.access?.current()
          if (!index) return null
          // Someone the snapshot doesn't list holds no permission.
          const subject = index.bySub(other)
          return {
            sub: other,
            can: (permission) => index.has(subject, permission),
            holdsRole: (role) => index.hasRole(subject, role),
          }
        },
        linkedTelegram: (other) => ctx.access?.current()?.bySub(other)?.telegramId ?? null,
        entraObjectId: (other) => ctx.access?.current()?.bySub(other)?.entraObjectId ?? null,
      }
      return next({ ctx: { viewer } })
    })
  const admin = (permission: string) =>
    user.use(({ ctx, next }) => {
      requireGeneral(ctx.viewer, permission)
      return next()
    })
  const self = user.use(({ ctx, next }) => {
    requireSelf(ctx.viewer)
    return next()
  })
  const read = admin("people:read")
  const write = admin("people:write")
  const appoint = admin("people:appoint")
  /** Linking hands an account the record's roles, so it has its own permission. */
  const link = admin("people:link")
  /** Destructive and rare: separate from `people:write`. */
  const remove = admin("people:delete")
  return createTRPCRouter({
    persons: createTRPCRouter({
      list: read
        .input(C.listFilterSchema)
        .output(C.personRowSchema.array())
        .query(({ ctx, input }) => people.listPeople(ctx.viewer, input)),
      /** The volunteers and the teams they are in, counted instead of listed. */
      counts: read.output(C.peopleCountsSchema).query(({ ctx }) => people.countPeople(ctx.viewer)),
      /**
       * How many volunteers there were at the end of each month (now, for the current one), oldest month first, from the
       * dates of their roles.
       */
      history: read
        .input(MonthsSchema)
        .output(MonthCountsSchema)
        .query(({ ctx, input }) => people.volunteersByMonth(ctx.viewer, input.months)),
      get: read
        .input(z.object({ id: C.personIdSchema }))
        .output(C.personDetailSchema)
        .query(({ ctx, input }) => people.getPerson(ctx.viewer, input)),
      create: write
        .input(C.createPersonInputSchema)
        .output(C.createdSchema)
        .mutation(({ ctx, input }) => people.createPerson(ctx.viewer, input)),
      createMany: write
        .input(C.createPeopleInputSchema)
        .output(C.personBulkRowSchema.array())
        .mutation(async ({ ctx, input, path }) => {
          const rows = await people.createPeople(ctx.viewer, input)
          auditRows(ctx.audit, path, "create", input.dryRun, rows)
          return rows
        }),
      update: write.input(C.updatePersonInputSchema).mutation(({ ctx, input }) => {
        ctx.audit.set({ target: { type: "people.person", id: input.id } })
        return people.updatePerson(ctx.viewer, input)
      }),
      setNote: write.input(C.setNoteInputSchema).mutation(({ ctx, input }) => {
        ctx.audit.set({ target: { type: "people.person", id: input.id } })
        return people.setNote(ctx.viewer, input)
      }),
      // The record's own history goes with it: the audit log keeps what was deleted, without free text or profile.
      delete: remove
        .meta(audit.full({ fields: ["personId", "dryRun"], target: personTarget }))
        .input(C.deletePersonInputSchema)
        .output(C.deletedPersonSchema)
        .mutation(async ({ ctx, input }) => {
          ctx.audit.set({ target: { type: "people.person", id: input.personId } })
          // A dry run changes nothing, even when it is refused.
          if (input.dryRun) ctx.audit.skip()
          const { deleted, snapshot } = await people.deletePerson(ctx.viewer, input)
          if (!input.dryRun)
            ctx.audit.set({
              target: { type: "people.person", id: deleted.person.id, label: deleted.person.name },
              before: snapshot,
              after: null,
            })
          return deleted
        }),
      // `people:link` too when a link moves: the service decides. The kept record's history says what moved.
      merge: write
        .input(C.mergePersonsInputSchema)
        .output(C.mergeResultSchema)
        .mutation(async ({ ctx, input }) => {
          ctx.audit.set({
            target: { type: "people.person", id: input.keepId, label: `Merged ${input.removeId} into ${input.keepId}` },
          })
          if (input.dryRun) ctx.audit.skip()
          return people.mergePersons(ctx.viewer, input)
        }),
    }),
    courses: createTRPCRouter({
      list: read.output(C.courseSchema.array()).query(({ ctx }) => people.listCourses(ctx.viewer)),
    }),
    associations: createTRPCRouter({
      suggest: read.output(z.string().array()).query(({ ctx }) => people.suggestAssociations(ctx.viewer)),
    }),
    admins: createTRPCRouter({
      list: read
        .input(C.listFilterSchema)
        .output(C.adminSummarySchema.array())
        .query(({ ctx, input }) => people.listAdmins(ctx.viewer, input)),
      assign: write.input(C.assignAdminInputSchema).mutation(({ ctx, input }) => {
        ctx.audit.set({ target: { type: "people.person", id: input.personId } })
        return people.assignAdmin(ctx.viewer, input)
      }),
      assignMany: write
        .input(C.assignAdminsInputSchema)
        .output(C.roleBatchSchema)
        .mutation(async ({ ctx, input, path }) => {
          const result = await people.assignAdmins(ctx.viewer, input)
          auditRows(ctx.audit, path, "assign", input.dryRun, result.rows)
          return result
        }),
      end: write.input(C.endAssignmentInputSchema).mutation(({ ctx, input }) => {
        ctx.audit.set({ target: { type: "people.person", id: input.personId } })
        return people.endAdmin(ctx.viewer, input)
      }),
      setCapoOfReference: write.input(C.capoRefInputSchema).mutation(({ ctx, input }) => {
        ctx.audit.set({ target: { type: "people.person", id: input.personId } })
        return people.setCapoOfReference(ctx.viewer, input)
      }),
    }),
    capos: createTRPCRouter({
      list: read.output(C.capoSummarySchema.array()).query(({ ctx }) => people.listCapos(ctx.viewer)),
      appoint: appoint.input(C.appointCapoInputSchema).mutation(({ ctx, input }) => {
        ctx.audit.set({ target: { type: "people.person", id: input.personId } })
        return people.appointCapo(ctx.viewer, input)
      }),
      setScope: appoint.input(C.capoScopeInputSchema).mutation(({ ctx, input }) => {
        ctx.audit.set({ target: { type: "people.person", id: input.personId } })
        return people.setCapoScope(ctx.viewer, input)
      }),
      end: appoint.input(C.endAssignmentInputSchema).mutation(({ ctx, input }) => {
        ctx.audit.set({ target: { type: "people.person", id: input.personId } })
        return people.endCapo(ctx.viewer, input)
      }),
    }),
    teams: createTRPCRouter({
      list: user.output(C.teamSummarySchema.array()).query(({ ctx }) => people.listTeams(ctx.viewer)),
      candidates: user
        .input(C.teamCandidatesInputSchema)
        .output(C.teamCandidateSchema.array())
        .query(({ ctx, input }) => people.listTeamCandidates(ctx.viewer, input)),
      addMember: user.input(C.addTeamMemberInputSchema).mutation(({ ctx, input }) => {
        ctx.audit.set({ target: { type: "people.person", id: input.personId } })
        return people.addTeamMember(ctx.viewer, input)
      }),
      // The team's Lead or a People writer, by the same rules as `addMember`: the service decides, row by row.
      addMembers: user
        .input(C.addTeamMembersInputSchema)
        .output(C.roleBatchSchema)
        .mutation(async ({ ctx, input, path }) => {
          const result = await people.addTeamMembers(ctx.viewer, input)
          auditRows(ctx.audit, path, "addMember", input.dryRun, result.rows)
          return result
        }),
      updateFields: user.input(C.teamFieldsInputSchema).mutation(({ ctx, input }) => {
        ctx.audit.set({ target: { type: "people.person", id: input.personId } })
        return people.updateTeamFields(ctx.viewer, input)
      }),
      endMembership: user.input(C.endTeamInputSchema).mutation(({ ctx, input }) => {
        ctx.audit.set({ target: { type: "people.person", id: input.personId } })
        return people.endTeamMembership(ctx.viewer, input)
      }),
    }),
    linking: createTRPCRouter({
      invites: read.output(C.inviteSchema.array()).query(({ ctx }) => people.listInvites(ctx.viewer)),
      recent: read.output(C.recentLinkSchema.array()).query(({ ctx }) => people.listRecentLinks(ctx.viewer)),
      attention: read.output(C.attentionSchema.array()).query(({ ctx }) => people.listAttention(ctx.viewer)),
      approvals: read.output(C.assignmentIssueSchema.array()).query(({ ctx }) => people.listApprovals(ctx.viewer)),
      /** How many roles `approvals` lists. */
      approvalsCount: read.output(CountSchema).query(({ ctx }) => people.countApprovals(ctx.viewer)),
      dismissAttention: link.input(C.dismissAttentionInputSchema).mutation(({ ctx, input }) => {
        ctx.audit.set({ target: { type: "people.person", id: input.personId } })
        return people.dismissAttention(ctx.viewer, input)
      }),
      // People writers, or the Lead of one of the person's teams: the service decides.
      sendInvite: user.input(C.personRefInputSchema).mutation(({ ctx, input }) => {
        ctx.audit.set({ target: { type: "people.person", id: input.personId } })
        return people.sendInvite(ctx.viewer, input)
      }),
      revokeInvite: user.input(C.personRefInputSchema).mutation(({ ctx, input }) => {
        ctx.audit.set({ target: { type: "people.person", id: input.personId } })
        return people.revokeInvite(ctx.viewer, input)
      }),
      sendInvites: user
        .input(C.personIdsInputSchema)
        .output(C.sentInvitesSchema)
        .mutation(async ({ ctx, input, path }) => {
          const result = await people.sendInvites(ctx.viewer, input)
          auditRows(ctx.audit, path, "sendInvite", input.dryRun, result.rows)
          return result
        }),
      revokeInvites: user
        .input(C.personIdsInputSchema)
        .output(C.personBulkRowSchema.array())
        .mutation(async ({ ctx, input, path }) => {
          const rows = await people.revokeInvites(ctx.viewer, input)
          auditRows(ctx.audit, path, "revokeInvite", input.dryRun, rows)
          return rows
        }),
      searchAccounts: link
        .input(C.searchAccountsInputSchema)
        .output(C.accountMatchSchema.array())
        .query(({ ctx, input }) => people.searchAccounts(ctx.viewer, input)),
      link: link.input(C.linkAccountInputSchema).mutation(({ ctx, input }) => {
        ctx.audit.set({ target: { type: "people.person", id: input.personId } })
        return people.linkAccount(ctx.viewer, input)
      }),
      unlink: link.input(C.unlinkAccountInputSchema).mutation(({ ctx, input }) => {
        ctx.audit.set({ target: { type: "people.person", id: input.personId } })
        return people.unlinkAccount(ctx.viewer, input)
      }),
    }),
    // Whoever may give each role, by the same rules as giving it: the service decides, row by row.
    assignments: createTRPCRouter({
      approve: user
        .meta(audit.minimal())
        .input(C.assignmentsInputSchema)
        .output(C.bulkRowSchema.array())
        .mutation(async ({ ctx, input }) => {
          const rows = await people.approveAssignments(ctx.viewer, input)
          auditAssignments(ctx.audit, input, rows)
          return rows
        }),
      checkPending: read.output(C.assignmentIssueSchema.array()).query(({ ctx }) => people.checkPending(ctx.viewer)),
      adopt: user
        .meta(audit.minimal())
        .input(C.assignmentsInputSchema)
        .output(C.bulkRowSchema.array())
        .mutation(async ({ ctx, input }) => {
          const rows = await people.adoptAssignments(ctx.viewer, input)
          auditAssignments(ctx.audit, input, rows)
          return rows
        }),
    }),
    // Whoever made the bulk call, or People readers: the service decides.
    batches: createTRPCRouter({
      get: user
        .input(C.batchInputSchema)
        .output(C.batchStatusSchema)
        .query(({ ctx, input }) => people.getBatch(ctx.viewer, input)),
    }),
    capo: createTRPCRouter({
      get: self.output(C.capoAreaSchema).query(({ ctx }) => people.getCapoArea(ctx.viewer)),
    }),
    me: createTRPCRouter({
      roles: self.output(C.myRolesSchema).query(({ ctx }) => people.getMyRoles(ctx.viewer)),
      get: self.output(C.myAreaSchema).query(({ ctx }) => people.getMyArea(ctx.viewer)),
      // The account's own display choices, not a record, so `people_activity` doesn't keep them: the event does, with
      // the three booleans asked for and the states before and after. Nothing when unchanged.
      updateChecklist: self
        .meta(audit.full({ fields: ["notSocio", "passkeyDismissed", "done"] }))
        .input(C.updateMyChecklistInputSchema)
        .output(C.myChecklistSchema)
        .mutation(async ({ ctx, input }) => {
          const { before, checklist, changed } = await people.updateMyChecklist(ctx.viewer, input)
          if (changed)
            ctx.audit.set({
              target: { type: "people.checklist", id: ctx.viewer.sub },
              before,
              after: checklist,
            })
          else ctx.audit.skip()
          return checklist
        }),
      // Any signed-in account: it says why someone new has no access yet.
      status: user.output(C.myStatusSchema).query(({ ctx }) => people.getMyStatus(ctx.viewer)),
      // Any signed-in account with a valid token: someone new holds no People permission yet.
      invite: user
        .input(C.inviteTokenInputSchema)
        .output(C.invitePreviewSchema)
        .query(({ ctx, input }) => people.previewInvite(ctx.viewer, input)),
      acceptInvite: user.input(C.inviteTokenInputSchema).mutation(async ({ ctx, input }) => {
        const personId = await people.acceptInvite(ctx.viewer, input)
        ctx.audit.set({ target: { type: "people.person", id: personId } })
      }),
    }),
  })
}
