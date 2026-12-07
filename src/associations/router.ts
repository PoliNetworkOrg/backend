import { TRPCError } from "@trpc/server"
import { z } from "zod"
import { type AuditTargetOf, audit } from "@/audit/option"
import { uploadBlob } from "@/azure/blob"
import { SCOPE } from "@/idp/policies"
import { logger } from "@/logger"
import { createTRPCRouter, policy } from "@/trpc"
import * as C from "./contract"
import type { createCreditService } from "./credits"
import type { createEventService } from "./events"
import type { createHomeService } from "./home"
import type { createPromotionService } from "./promotions"
import type { createAssociationService } from "./service"

const uploads = new Map<string, number[]>()
function limitUploads(sub: string) {
  const now = Date.now()
  const recent = (uploads.get(sub) ?? []).filter((t) => t > now - 3600_000)
  if (recent.length >= 20) throw new TRPCError({ code: "TOO_MANY_REQUESTS", message: "Too many uploads. Try later." })
  uploads.set(sub, [...recent, now])
}
const imageForm = (maxBytes: number) =>
  z
    .instanceof(FormData)
    .transform((fd) => ({ id: fd.get("id"), file: fd.get("file") }))
    .pipe(z.object({ id: z.uuid(), file: z.file().min(1).max(maxBytes).mime(["image/png", "image/jpeg"]) }))
/** Checks the bytes, not just the declared type, and stores the image in the same Blob container as logos. */
async function storeImage(file: File, message: string) {
  const bytes = Buffer.from(await file.arrayBuffer())
  const kind = imageKind(bytes)
  if (!kind || file.type !== (kind === "png" ? "image/png" : "image/jpeg"))
    throw new TRPCError({ code: "BAD_REQUEST", message })
  const uploaded = await uploadBlob(bytes, kind === "png" ? "png" : "jpg", file.type)
  return { url: uploaded.url }
}

function need<T>(part: T | undefined): T {
  if (!part) throw new TRPCError({ code: "NOT_IMPLEMENTED", message: "Not available" })
  return part
}

const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
/** Check the image envelope and reject obvious truncation before uploading. */
export function imageKind(bytes: Buffer): "png" | "jpeg" | null {
  if (bytes.subarray(0, 8).equals(PNG_SIGNATURE)) {
    if (
      bytes.length < 45 ||
      bytes.readUInt32BE(8) !== 13 ||
      bytes.toString("latin1", 12, 16) !== "IHDR" ||
      bytes.readUInt32BE(16) === 0 ||
      bytes.readUInt32BE(20) === 0
    )
      return null
    let hasImageData = false
    for (let offset = 33; offset + 12 <= bytes.length; ) {
      const length = bytes.readUInt32BE(offset)
      const type = bytes.toString("latin1", offset + 4, offset + 8)
      const end = offset + 12 + length
      if (end > bytes.length) return null
      if (type === "IDAT" && length > 0) hasImageData = true
      if (type === "IEND") return hasImageData && length === 0 && end === bytes.length ? "png" : null
      offset = end
    }
    return null
  }
  if (bytes.length >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff)
    return bytes[bytes.length - 2] === 0xff && bytes[bytes.length - 1] === 0xd9 ? "jpeg" : null
  return null
}

/** Approves registrations, access requests and representatives; implies `associations:manage` in Auth. */
export const REVIEW_PERMISSION = "associations:review"
/** The role Auth gives an approved representative. */
export const MANAGE_PERMISSION = "associations:manage"
const CREDITS_MANAGE_PERMISSION = "associations:credits:manage"

const idOf = (value: unknown) => {
  if (value instanceof FormData) value = { id: value.get("id") }
  const id = (value as { id?: unknown } | null)?.id
  return typeof id === "string" ? id : null
}
const associationIdOf = (value: unknown) => {
  const id = (value as { associationId?: unknown } | null)?.associationId
  return typeof id === "string" ? id : null
}
/** The association a call acts on: from the input, or the created record. */
const target: AuditTargetOf = ({ input }) => ({ type: "web.association", id: idOf(input) })
const savedTarget: AuditTargetOf = ({ data }) => ({ type: "web.association", id: idOf(data) })
/** A promotion request or an event: from the input, or the created one. */
const itemTarget =
  (type: string): AuditTargetOf =>
  ({ input, data }) => ({ type, id: idOf(input) ?? idOf(data) })
/** Credit operations name the association as `associationId`. */
const creditTarget: AuditTargetOf = ({ input }) => ({ type: "web.association", id: associationIdOf(input) })
/** Credit rules and the semester grant apply to every association. */
const creditRules: AuditTargetOf = () => ({ type: "web.association.credits", id: null })
const catalogueTarget: AuditTargetOf = ({ input }) => {
  const entry = input as { kind?: unknown; slug?: unknown } | null
  return {
    type: "web.association.catalogue",
    id: typeof entry?.kind === "string" && typeof entry.slug === "string" ? `${entry.kind}:${entry.slug}` : null,
  }
}

export function createAssociationRouter(
  service: ReturnType<typeof createAssociationService>,
  identity: (sub: string) => Promise<{ name: string; email?: string }> = async (sub) => ({ name: sub }),
  /** Runs after a change that may have queued representative role changes, without delaying the answer. */
  afterChange: () => Promise<unknown> = async () => undefined,
  /** The portal's other parts; a router without one answers its procedures with NOT_IMPLEMENTED. */
  parts: {
    promotions?: ReturnType<typeof createPromotionService>
    home?: ReturnType<typeof createHomeService>
    events?: ReturnType<typeof createEventService>
    credits?: ReturnType<typeof createCreditService>
  } = {}
) {
  const { promotions, home, events, credits } = parts
  const settle = <T>(result: T) => {
    afterChange().catch((error) => logger.error({ error }, "Association role delivery failed"))
    return result
  }
  // Being authenticated admits an applicant; membership is checked afresh by the service, never trusted from input.
  const user = policy({ user: { scope: SCOPE.admin } }).use(async ({ ctx, next }) => {
    if (ctx.actor.kind !== "user") throw new TRPCError({ code: "FORBIDDEN" })
    const subject = await identity(ctx.actor.sub)
    return next({
      ctx: {
        viewer: {
          sub: ctx.actor.sub,
          name: subject.name,
          email: subject.email,
          operator: ctx.can("admin:access") && ctx.can(REVIEW_PERMISSION),
          manage: ctx.can(MANAGE_PERMISSION),
          creditsManage: ctx.can("admin:access") && ctx.can(CREDITS_MANAGE_PERMISSION),
        },
      },
    })
  })
  return createTRPCRouter({
    uploadLogo: user
      .meta(audit.minimal({ target }))
      .input(imageForm(1024 * 1024))
      .output(z.object({ url: C.httpUrl }))
      .mutation(async ({ ctx, input }) => {
        const record = await service.get(ctx.viewer, input.id)
        if (
          !record.canEdit &&
          !record.requests.some(
            (q) => q.kind === "registration" && q.by === ctx.viewer.sub && ["draft", "changes"].includes(q.status)
          )
        )
          throw new TRPCError({ code: "FORBIDDEN" })
        limitUploads(ctx.viewer.sub)
        return storeImage(input.file, "Choose a valid PNG or JPEG logo")
      }),
    /** A poster for a promotion request or an event: `id` is the association; representatives only. */
    uploadPoster: user
      .meta(audit.minimal({ target }))
      .input(imageForm(5 * 1024 * 1024))
      .output(z.object({ url: C.httpUrl }))
      .mutation(async ({ ctx, input }) => {
        const record = await service.get(ctx.viewer, input.id)
        if (!record.role || record.status !== "active") throw new TRPCError({ code: "FORBIDDEN" })
        limitUploads(ctx.viewer.sub)
        return storeImage(input.file, "Choose a valid PNG or JPEG poster")
      }),
    list: user.output(C.dashboardSchema).query(async ({ ctx }) => {
      const dashboard = await service.list(ctx.viewer)
      const roleIssues = await Promise.all(
        dashboard.roleIssues.map(async (issue) => ({ ...issue, name: (await identity(issue.sub)).name }))
      )
      return { ...dashboard, roleIssues }
    }),
    home: user.output(C.homeSchema).query(({ ctx }) => need(home).home(ctx.viewer)),
    // A role change Auth refused or that is stuck: sent again acting as the operator, or dismissed once fixed by hand.
    roleIssue: user
      .meta(audit.full({ fields: ["id", "action"] }))
      .input(C.roleIssueActionSchema)
      .output(C.refSchema)
      .mutation(async ({ ctx, input }) => {
        const issue = await service.resolveRoleIssue(ctx.viewer, input)
        ctx.audit.set({
          target: { type: "web.association.role", id: input.id, label: (await identity(issue.sub)).name },
          before: { state: issue.state, intent: issue.intent, attempts: issue.attempts },
        })
        return settle({ id: input.id })
      }),
    directory: user.output(C.directorySchema).query(({ ctx }) => service.directory(ctx.viewer)),
    catalogue: user.output(C.catalogueSchema).query(({ ctx }) => service.catalogue(ctx.viewer)),
    saveCatalogue: user
      .meta(audit.full({ target: catalogueTarget }))
      .input(C.catalogueEntrySchema)
      .output(z.object({ ok: z.literal(true) }))
      .mutation(async ({ ctx, input }) => {
        await service.saveCatalogue(ctx.viewer, input)
        return { ok: true as const }
      }),
    get: user
      .input(C.refSchema)
      .output(C.detailSchema)
      .query(({ ctx, input }) => service.get(ctx.viewer, input.id)),
    create: user
      // The explanation may hold contact details or proof of representation: it stays in the association's history.
      .meta(audit.full({ fields: ["submit"], target: savedTarget }))
      .input(C.createSchema)
      .output(C.refSchema)
      .mutation(({ ctx, input }) => service.create(ctx.viewer, input)),
    command: user
      // Profiles and free text stay in the association's own history; the audit keeps the decision.
      .meta(
        audit.full({
          fields: [
            "action",
            "requestId",
            "decision",
            "status",
            "hide",
            "role",
            "remove",
            "sub",
            "destinationId",
            "open",
            "leave",
          ],
          target,
        })
      )
      .input(C.commandSchema)
      .output(C.refSchema)
      .mutation(async ({ ctx, input }) => {
        const { id, replayed } = await service.command(ctx.viewer, input)
        // A retried command changed nothing the first call did not already record.
        if (replayed) ctx.audit.skip()
        return settle({ id })
      }),
    invitation: user
      .input(C.inviteSchema)
      .output(C.invitationSchema)
      .query(({ input }) => service.invitation(input.token)),
    // Never the token: it is the invitation itself.
    accept: user
      .meta(audit.minimal({ target: savedTarget }))
      .input(C.inviteSchema)
      .output(C.refSchema)
      .mutation(({ ctx, input }) => service.accept(ctx.viewer, input.token)),
    promotions: createTRPCRouter({
      list: user
        .input(C.refSchema)
        .output(C.promotionListSchema)
        .query(({ ctx, input }) => need(promotions).list(ctx.viewer, input.id)),
      get: user
        .input(C.refSchema)
        .output(C.promotionSchema)
        .query(({ ctx, input }) => need(promotions).get(ctx.viewer, input.id)),
      queue: user
        .input(C.promotionQueueSchema)
        .output(C.promotionListSchema)
        .query(({ ctx, input }) => need(promotions).queue(ctx.viewer, input)),
      create: user
        // Contents and notes stay in the request's own history.
        .meta(audit.minimal({ target: itemTarget("web.association.promotion") }))
        .input(C.promotionCreateSchema)
        .output(C.refSchema)
        .mutation(({ ctx, input }) => need(promotions).create(ctx.viewer, input)),
      command: user
        .meta(
          audit.full({
            fields: ["action", "internal", "cost", "scheduledAt", "channel", "url"],
            target: itemTarget("web.association.promotion"),
          })
        )
        .input(C.promotionCommandSchema)
        .output(C.refSchema)
        .mutation(({ ctx, input }) => need(promotions).command(ctx.viewer, input)),
    }),
    events: createTRPCRouter({
      list: user
        .input(C.refSchema)
        .output(C.calendarEventListSchema)
        .query(({ ctx, input }) => need(events).list(ctx.viewer, input.id)),
      get: user
        .input(C.refSchema)
        .output(C.calendarEventSchema)
        .query(({ ctx, input }) => need(events).get(ctx.viewer, input.id)),
      queue: user
        .input(C.calendarEventQueueSchema)
        .output(C.calendarEventListSchema)
        .query(({ ctx, input }) => need(events).queue(ctx.viewer, input)),
      create: user
        .meta(audit.minimal({ target: itemTarget("web.association.event") }))
        .input(C.calendarEventCreateSchema)
        .output(C.refSchema)
        .mutation(({ ctx, input }) => need(events).create(ctx.viewer, input)),
      command: user
        .meta(audit.full({ fields: ["action", "internal"], target: itemTarget("web.association.event") }))
        .input(C.calendarEventCommandSchema)
        .output(C.refSchema)
        .mutation(({ ctx, input }) => need(events).command(ctx.viewer, input)),
    }),
    credits: createTRPCRouter({
      account: user
        .input(C.refSchema)
        .output(C.creditAccountSchema)
        .query(({ ctx, input }) => need(credits).account(ctx.viewer, input.id)),
      config: user.output(C.creditConfigSchema).query(({ ctx }) => need(credits).config(ctx.viewer)),
      saveConfig: user
        .meta(audit.full({ target: creditRules }))
        .input(C.creditConfigSchema)
        .output(z.object({ ok: z.literal(true) }))
        .mutation(async ({ ctx, input }) => {
          await need(credits).saveConfig(ctx.viewer, input)
          return { ok: true as const }
        }),
      operate: user
        .meta(audit.full({ fields: ["associationId", "kind", "amount"], target: creditTarget }))
        .input(C.creditOperationSchema)
        .output(C.refSchema)
        .mutation(({ ctx, input }) => need(credits).operate(ctx.viewer, input)),
      semester: user
        .meta(audit.full({ fields: ["period", "amount", "resetUnused"], target: creditRules }))
        .input(C.creditSemesterSchema)
        .output(z.object({ granted: z.number().int() }))
        .mutation(({ ctx, input }) => need(credits).semester(ctx.viewer, input)),
    }),
    lookup: user
      .input(C.refSchema)
      .output(z.object({ id: z.uuid(), name: z.string(), revision: z.number() }))
      .query(async ({ ctx, input }) => {
        const item = (await service.directory(ctx.viewer)).find((r) => r.id === input.id)
        if (!item) throw new TRPCError({ code: "NOT_FOUND" })
        return { id: item.id, name: item.name, revision: item.revision }
      }),
  })
}
