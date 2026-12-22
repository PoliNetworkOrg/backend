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
    /** The viewer's projects and requests. */
    mine: signedIn.output(C.mineSchema).query(({ ctx }) => service.mine(ctx.viewer)),
    get: signedIn
      .input(C.projectRefSchema)
      .output(C.projectDetailSchema)
      .query(({ ctx, input }) => service.get(ctx.viewer, input.projectId)),
    /** One of the viewer's own requests, with its verification. */
    request: signedIn
      .input(C.requestRefSchema)
      .output(C.myRequestSchema)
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
    withdraw: signedIn
      .meta(audit.full({ fields: ["id", "revision"] }))
      .input(C.withdrawSchema)
      .output(C.requestResultSchema)
      .mutation(async ({ ctx, input }) => {
        const { result, target, before, after } = await service.withdraw(ctx.viewer, input)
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
        .meta(audit.full({ fields: ["id", "revision"] }))
        .input(C.approveSchema)
        .output(C.requestResultSchema)
        .mutation(async ({ ctx, input }) => {
          const { result, target, before, after, owner } = await service.review.approve(ctx.viewer, input)
          ctx.audit.set({ target, before, after })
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
