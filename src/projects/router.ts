import { TRPCError } from "@trpc/server"
import { z } from "zod"
import { type AuditTargetOf, audit } from "@/audit/option"
import { SCOPE } from "@/idp/policies"
import { createTRPCRouter, policy } from "@/trpc"
import * as C from "./contract"
import type { ProjectPortalService, SupportContactStore } from "./service"

/** The audit log keeps how many contacts there are, never the addresses and numbers. */
const contactCounts = (c: C.ProjectSupportContacts) => ({ emails: c.emails.length, whatsapp: c.whatsapp.length })
const settingsTarget: AuditTargetOf = () => ({ type: "web.project.settings", id: "supportContacts" })
const projectResultSchema = z.object({ projectId: z.number().int() })
/** The request a logo is uploaded for, from the raw input (a FormData, or not yet validated). */
const logoTarget: AuditTargetOf = ({ input }) => {
  const id = input instanceof FormData ? input.get("requestId") : null
  return { type: "web.project.request", id: typeof id === "string" ? id.toLowerCase() : null }
}
const ownerResultSchema = z.object({ projectId: z.number().int(), sub: z.string() })

/**
 * `web.projectPortal`: the Progetti portal. Any signed-in account (no permission needed, Google accounts included)
 * reads the published projects and claims one; ownership is a row the service checks on every call, never a role in
 * Auth. The IT Lead (`admin:access` with `projects:review`) decides requests and manages owners; `web:content:write`
 * alone decides nothing.
 */
export function createProjectPortalRouter(service: ProjectPortalService, contacts: SupportContactStore) {
  const signedIn = policy({ user: { scope: SCOPE.admin } }).use(({ ctx, next }) => {
    if (ctx.actor.kind !== "user") throw new TRPCError({ code: "FORBIDDEN" })
    return next({
      ctx: {
        viewer: { sub: ctx.actor.sub, reviewer: ctx.can("admin:access") && ctx.can(C.PROJECT_REVIEW_PERMISSION) },
      },
    })
  })
  const review = policy({ user: { scope: SCOPE.admin, permission: C.PROJECT_REVIEW_PERMISSION } }).use(
    ({ ctx, next }) => {
      if (ctx.actor.kind !== "user" || !ctx.can("admin:access")) throw new TRPCError({ code: "FORBIDDEN" })
      return next({ ctx: { viewer: { sub: ctx.actor.sub, reviewer: true } } })
    }
  )

  return createTRPCRouter({
    /** Every published project, without its category and order. */
    directory: signedIn.output(C.directorySchema).query(({ ctx }) => service.directory(ctx.viewer)),
    /** How many projects `directory` lists, and how many have an owner. */
    counts: signedIn.output(C.projectCountsSchema).query(() => service.counts()),
    /** The viewer's projects and requests. */
    mine: signedIn.output(C.mineSchema).query(({ ctx }) => service.mine(ctx.viewer)),
    /**
     * The viewer's Home: what to follow on their own requests and projects, their projects' proposals, and for the IT
     * Lead alone the requests waiting (`counters`, null for everyone else).
     */
    home: signedIn.output(C.homeSchema).query(({ ctx }) => service.home(ctx.viewer)),
    get: signedIn
      .input(C.projectRefSchema)
      .output(C.projectDetailSchema)
      .query(({ ctx, input }) => service.get(ctx.viewer, input.projectId)),
    /** One of the viewer's own requests, with its verification and what it proposes; a change for every owner. */
    request: signedIn
      .input(C.requestRefSchema)
      .output(C.requestDetailSchema)
      .query(({ ctx, input }) => service.request(ctx.viewer, input.id)),
    /** The projects' Recapiti, for a requester to choose whom to write to. */
    supportContacts: signedIn.output(C.projectSupportContactsSchema).query(() => contacts.get()),
    claim: signedIn
      // The message and the verification carry the requester's contact details: the request keeps them, not the log.
      .meta(audit.full({ fields: ["projectId"] }))
      .input(C.claimSchema)
      .output(C.myRequestSchema)
      .mutation(async ({ ctx, input }) => {
        const { request, target, after } = await service.claim(ctx.viewer, input)
        ctx.audit.set({ target, after })
        return request
      }),
    /** Takes a request back: a claim or a new project is withdrawn, a change goes back to a draft (a draft is discarded). */
    withdraw: signedIn
      .meta(audit.full({ fields: ["id", "revision"] }))
      .input(C.withdrawSchema)
      .output(C.requestResultSchema)
      .mutation(async ({ ctx, input }) => {
        const { result, target, before, after } = await service.withdraw(ctx.viewer, input)
        ctx.audit.set({ target, before, after })
        return result
      }),
    /**
     * Saves a new project as a draft under the id the browser generated: the same call again changes nothing. The
     * content, the message and the verification stay in the request, never in the log.
     */
    saveCreation: signedIn
      .meta(audit.full({ fields: ["id", "revision"] }))
      .input(C.saveCreationSchema)
      .output(C.requestDetailSchema)
      .mutation(async ({ ctx, input }) => {
        const outcome = await service.saveCreation(ctx.viewer, input)
        if (outcome.replay) ctx.audit.skip()
        else ctx.audit.set({ target: outcome.target, before: outcome.before, after: outcome.after })
        return outcome.request
      }),
    /** Creates or updates the project's single open proposal; owners only. */
    saveChange: signedIn
      .meta(audit.full({ fields: ["projectId", "revision"] }))
      .input(C.saveChangeSchema)
      .output(C.requestDetailSchema)
      .mutation(async ({ ctx, input }) => {
        const outcome = await service.saveChange(ctx.viewer, input)
        if (outcome.replay) ctx.audit.skip()
        else ctx.audit.set({ target: outcome.target, before: outcome.before, after: outcome.after })
        return outcome.request
      }),
    /** Sends a draft new project or change to the IT Lead. */
    submit: signedIn
      .meta(audit.full({ fields: ["id", "revision"] }))
      .input(C.submitSchema)
      .output(C.requestResultSchema)
      .mutation(async ({ ctx, input }) => {
        const { result, target, before, after } = await service.submit(ctx.viewer, input)
        ctx.audit.set({ target, before, after })
        return result
      }),
    /**
     * A draft's logo: PNG or JPEG by its bytes, up to 1 MiB, saved in the draft at once (its revision goes up). The type
     * and size are the service's to judge, so that each failure has its reason.
     */
    uploadLogo: signedIn
      .meta(audit.full({ fields: ["requestId", "revision"], target: logoTarget }))
      .input(
        z
          .instanceof(FormData)
          .transform((fd) => ({
            requestId: fd.get("requestId"),
            file: fd.get("file"),
            revision: fd.get("revision"),
          }))
          .pipe(
            z.object({
              requestId: z.uuid().transform((id) => id.toLowerCase()),
              file: z.file(),
              /** The draft's as the client read it; left out, whatever is saved is replaced. */
              revision: z
                .string()
                .regex(/^\d{1,9}$/)
                .nullable()
                .transform((value) => (value === null ? undefined : Number(value))),
            })
          )
      )
      .output(C.uploadLogoResultSchema)
      .mutation(async ({ ctx, input }) => {
        const { result, target, before, after } = await service.uploadLogo(ctx.viewer, input)
        ctx.audit.set({ target, before, after })
        return result
      }),
    /** The viewer stops managing the project. */
    leave: signedIn
      .meta(audit.full({ fields: ["projectId"] }))
      .input(C.projectRefSchema)
      .output(projectResultSchema)
      .mutation(async ({ ctx, input }) => {
        const { result, target, before, after } = await service.leave(ctx.viewer, input.projectId)
        ctx.audit.set({ target, before, after })
        return result
      }),

    /** An open invitation, for its landing page: the project and the invited address, masked. Never the token. */
    invitation: signedIn
      .input(C.invitationRefSchema)
      .output(C.invitationSchema)
      .query(({ ctx, input }) => service.invitation(ctx.viewer, input.token)),

    /**
     * Invitations to become an owner, by email: any owner of the project, or the IT Lead, invites and revokes; the
     * invited account accepts with the token from the email. Never the address or the token in the log.
     */
    invites: createTRPCRouter({
      /** The project's open invitations, for its owners and the IT Lead. */
      list: signedIn
        .input(C.projectRefSchema)
        .output(z.array(C.projectInviteSchema))
        .query(({ ctx, input }) => service.invites.list(ctx.viewer, input.projectId)),
      create: signedIn
        .meta(audit.full({ fields: ["projectId"] }))
        .input(C.createInviteSchema)
        .output(C.projectInviteSchema)
        .mutation(async ({ ctx, input }) => {
          const { invite, target, after } = await service.invites.create(ctx.viewer, input)
          ctx.audit.set({ target, after })
          return invite
        }),
      revoke: signedIn
        .meta(audit.full({ fields: ["id"] }))
        .input(C.inviteRefSchema)
        .output(C.revokeInviteResultSchema)
        .mutation(async ({ ctx, input }) => {
          const { result, target, before, after } = await service.invites.revoke(ctx.viewer, input.id)
          ctx.audit.set({ target, before, after })
          return result
        }),
      // Never the token, which is the invitation itself, nor the claim's message and verification.
      accept: signedIn
        .meta(audit.full({ fields: [] }))
        .input(C.acceptInviteSchema)
        .output(C.acceptInviteResultSchema)
        .mutation(async ({ ctx, input }) => {
          const outcome = await service.invites.accept(ctx.viewer, input)
          // A retry by the account that accepted changed nothing.
          if (outcome.replay) {
            ctx.audit.skip()
            return outcome.result
          }
          ctx.audit.set({ target: outcome.target, before: outcome.before, after: outcome.after })
          if (outcome.owner) ctx.audit.add({ action: "web.projectPortal.owners.add", target: outcome.owner })
          if (outcome.claim) ctx.audit.add({ action: "web.projectPortal.claim", target: outcome.claim })
          for (const claim of outcome.approvedClaims)
            ctx.audit.add({ action: "web.projectPortal.review.approve", target: claim })
          return outcome.result
        }),
    }),

    review: createTRPCRouter({
      list: review
        .input(C.reviewFilterSchema)
        .output(C.reviewListSchema)
        .query(({ input }) => service.review.list(input)),
      get: review
        .input(C.requestRefSchema)
        .output(C.reviewDetailSchema)
        .query(({ input }) => service.review.get(input.id)),
      approve: review
        .meta(audit.full({ fields: ["id", "revision", "slug"] }))
        .input(C.approveSchema)
        .output(C.requestResultSchema)
        .mutation(async ({ ctx, input }) => {
          const { result, target, before, after, owner, project } = await service.review.approve(ctx.viewer, input)
          ctx.audit.set({ target, before, after })
          if (project) ctx.audit.add({ action: `web.projectPortal.project.${project.action}`, target: project.target })
          if (owner) ctx.audit.add({ action: "web.projectPortal.owners.add", target: owner })
          return result
        }),
      // The reason is the requester's to read, in the request: the log keeps the decision.
      reject: review
        .meta(audit.full({ fields: ["id", "revision"] }))
        .input(C.rejectSchema)
        .output(C.requestResultSchema)
        .mutation(async ({ ctx, input }) => {
          const { result, target, before, after } = await service.review.reject(ctx.viewer, input)
          ctx.audit.set({ target, before, after })
          return result
        }),
      /** A new project that already exists becomes a claim on it, with the same message and verification. */
      markDuplicate: review
        .meta(audit.full({ fields: ["id", "revision", "projectId"] }))
        .input(C.markDuplicateSchema)
        .output(C.markDuplicateResultSchema)
        .mutation(async ({ ctx, input }) => {
          const { result, target, before, after, claim } = await service.review.markDuplicate(ctx.viewer, input)
          ctx.audit.set({ target, before, after })
          if (claim) ctx.audit.add({ action: "web.projectPortal.claim", target: claim })
          return result
        }),
      /** Requests waiting for the IT Lead. */
      pendingCount: review.output(z.number().int()).query(() => service.review.pendingCount()),
      /** Replaces the projects' Recapiti. */
      setSupportContacts: review
        .meta(audit.full({ fields: [], target: settingsTarget }))
        .input(C.projectSupportContactsSchema)
        .output(C.projectSupportContactsSchema)
        .mutation(async ({ ctx, input }) => {
          // Every save writes the row (its author and time too), so every save is recorded, even an unchanged one.
          const { before, after } = await contacts.replace(input, ctx.viewer.sub)
          ctx.audit.set({ before: contactCounts(before), after: contactCounts(after) })
          return after
        }),
    }),

    owners: createTRPCRouter({
      list: review
        .input(C.projectRefSchema)
        .output(z.array(C.reviewOwnerSchema))
        .query(({ input }) => service.owners.list(input.projectId)),
      /** Adds the account that uses the address as an owner at once. Never the address in the log. */
      add: review
        .meta(audit.full({ fields: ["projectId"] }))
        .input(C.addOwnerSchema)
        .output(ownerResultSchema)
        .mutation(async ({ ctx, input }) => {
          const { result, target, before, after, approvedClaims } = await service.owners.add(ctx.viewer, input)
          ctx.audit.set({ target, before, after })
          for (const claim of approvedClaims)
            ctx.audit.add({ action: "web.projectPortal.review.approve", target: claim })
          return result
        }),
      remove: review
        .meta(audit.full({ fields: ["projectId", "sub"] }))
        .input(C.removeOwnerSchema)
        .output(ownerResultSchema)
        .mutation(async ({ ctx, input }) => {
          const { result, target, before, after } = await service.owners.remove(input)
          ctx.audit.set({ target, before, after })
          return result
        }),
    }),
  })
}
