import { TRPCError } from "@trpc/server"
import { z } from "zod"
import { type AuditTargetOf, audit } from "@/audit/option"
import { uploadBlob } from "@/azure/blob"
import { SCOPE } from "@/idp/policies"
import { createTRPCRouter, policy } from "@/trpc"
import { CountSchema } from "@/utils/count-schema"
import * as C from "./contract"
import { type DeliveryOperator, emptyDeliveryOperator } from "./delivery/operator"
import { createAssociationDeliveryRouter } from "./delivery/router"
import type { createHomeService } from "./home"
import type { createAssociationService } from "./service"

export const MAX_LOGO_BYTES = 1024 * 1024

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

type ImageLimits = { bytes: number; pixels: number; message: string }
const LOGO: ImageLimits = {
  bytes: MAX_LOGO_BYTES,
  pixels: 4_194_304,
  message: "Choose a valid PNG or JPEG logo up to 1 MiB and 4 megapixels",
}

/** Decode and normalize the image so uploaded blobs contain only pixels and generated image metadata. */
export async function normalizeImage(bytes: Buffer, mime: string, limits: ImageLimits) {
  const kind = imageKind(bytes)
  if (kind && mime === (kind === "png" ? "image/png" : "image/jpeg")) {
    try {
      const { default: sharp } = await import("sharp")
      const image = sharp(bytes, { limitInputPixels: limits.pixels, failOn: "warning" })
      const metadata = await image.metadata()
      if (metadata.format === kind && (metadata.pages ?? 1) === 1) {
        const normalized = await image.rotate().toFormat(kind).toBuffer()
        if (normalized.length <= limits.bytes) return { bytes: normalized, extension: kind === "png" ? "png" : "jpg" }
      }
    } catch {
      // The envelope can look valid even though the decoder cannot read the pixels.
    }
  }
  throw new TRPCError({ code: "BAD_REQUEST", message: limits.message })
}
export const normalizeLogo = (bytes: Buffer, mime: string) => normalizeImage(bytes, mime, LOGO)

/**
 * Decides and schedules promotion requests, together with `admin:access`; `associations:review` does not imply it.
 * Created by hand in PoliNetwork Auth, like the others.
 */
export const PROMOTION_REVIEW_PERMISSION = "associations:promotions:review"
/**
 * Manages the promotion credits (rules, semesters, adjustments, sanctions), together with `admin:access`. Created by
 * hand in PoliNetwork Auth, like the others.
 */
export const CREDITS_PERMISSION = "associations:credits:manage"
/** Approves registrations, access requests and representatives, together with `admin:access`. */
export const REVIEW_PERMISSION = "associations:review"
/**
 * Publishing a Direttivo's event without the associations' answers, crediting them all the same: a bypass for extreme
 * cases. No role grants it, so only the Master Admin, who holds every permission, has it.
 */
export const OVERRIDE_PERMISSION = "associations:override"

const idOf = (value: unknown) => {
  if (value instanceof FormData) value = { id: value.get("id") }
  const id = (value as { id?: unknown } | null)?.id
  return typeof id === "string" ? id : null
}
/** The association a call acts on: from the input, or the created record. */
const target: AuditTargetOf = ({ input }) => ({ type: "web.association", id: idOf(input) })
const savedTarget: AuditTargetOf = ({ data }) => ({ type: "web.association", id: idOf(data) })

type Identity = (sub: string) => Promise<{ name: string; email?: string; identity?: C.RequesterIdentity }>
export type SupportContactStore = {
  get(): Promise<C.SupportContacts>
  /** Saves the contacts and returns the ones they replaced, read under the same lock. */
  replace(value: C.SupportContacts, actor: string): Promise<{ before: C.SupportContacts; after: C.SupportContacts }>
}
/** In memory, for tests and previews. */
export function memorySupportContacts(initial: C.SupportContacts = { emails: [], whatsapp: [] }): SupportContactStore {
  let value = initial
  return {
    get: async () => value,
    replace: async (next) => {
      const before = value
      value = next
      return { before, after: next }
    },
  }
}
/** The audit log keeps how many contacts there are, never the addresses and numbers. */
const contactCounts = (c: C.SupportContacts) => ({ emails: c.emails.length, whatsapp: c.whatsapp.length })
const sameNumber = (a: string, b: string) => a.replace(/\D/g, "") === b.replace(/\D/g, "")
const settingsTarget: AuditTargetOf = () => ({ type: "web.association.settings", id: "supportContacts" })

/** Procedures that know who is calling: `scoped` with the account only, `user` also with its name and email. */
export function viewerProcedures(identity: Identity) {
  // Being authenticated admits an applicant; membership is checked afresh by the service, never trusted from input.
  const signedIn = policy({ user: { scope: SCOPE.admin } })
  const scoped = signedIn.use(({ ctx, next }) => {
    if (ctx.actor.kind !== "user") throw new TRPCError({ code: "FORBIDDEN" })
    return next({
      ctx: {
        viewer: {
          sub: ctx.actor.sub,
          name: ctx.actor.sub,
          operator: ctx.can("admin:access") && ctx.can(REVIEW_PERMISSION),
          override: ctx.can("admin:access") && ctx.can(REVIEW_PERMISSION) && ctx.can(OVERRIDE_PERMISSION),
          promotionReviewer: ctx.can("admin:access") && ctx.can(PROMOTION_REVIEW_PERMISSION),
          creditsManager: ctx.can("admin:access") && ctx.can(CREDITS_PERMISSION),
        },
      },
    })
  })
  const user = scoped.use(async ({ ctx, next }) => {
    const subject = await identity(ctx.viewer.sub)
    return next({ ctx: { viewer: { ...ctx.viewer, ...subject } } })
  })
  return { signedIn, scoped, user }
}

export function createAssociationRouter(
  service: ReturnType<typeof createAssociationService>,
  identity: Identity = async (sub) => ({ name: sub }),
  reserveUpload: (sub: string) => Promise<boolean> = async () => false,
  contacts: SupportContactStore = memorySupportContacts(),
  delivery: DeliveryOperator = emptyDeliveryOperator,
  home: ReturnType<typeof createHomeService> = { home: async () => ({ items: [], counters: null }) }
) {
  const { signedIn, scoped, user } = viewerProcedures(identity)
  return createTRPCRouter({
    /** Unknown delivery outcomes and their resolution, for the reviewers. */
    delivery: createAssociationDeliveryRouter(delivery, REVIEW_PERMISSION),
    uploadLogo: scoped
      .meta(audit.minimal({ target }))
      .input(
        z
          .instanceof(FormData)
          .transform((fd) => ({ id: fd.get("id"), file: fd.get("file") }))
          .pipe(
            z.object({
              id: z.uuid(),
              file: z.file().min(1).max(MAX_LOGO_BYTES).mime(["image/png", "image/jpeg"]),
            })
          )
      )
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
        if (!(await reserveUpload(ctx.viewer.sub)))
          throw new TRPCError({ code: "TOO_MANY_REQUESTS", message: "Too many logo uploads. Try later." })
        const normalized = await normalizeLogo(Buffer.from(await input.file.arrayBuffer()), input.file.type)
        const uploaded = await uploadBlob(normalized.bytes, normalized.extension, input.file.type)
        return { url: uploaded.url }
      }),
    list: scoped.output(C.dashboardSchema).query(({ ctx }) => service.list(ctx.viewer)),
    directory: scoped.output(C.directorySchema).query(({ ctx }) => service.directory(ctx.viewer)),
    /** What needs the account's attention across its associations and, for approvers, how long their queues are. */
    home: scoped.output(C.homeSchema).query(({ ctx }) => home.home(ctx.viewer)),
    /** What a merge would move and drop, for the approver about to confirm it. */
    mergePreview: scoped
      .input(z.object({ id: C.refSchema.shape.id, destinationId: C.refSchema.shape.id }))
      .output(C.mergePreviewSchema)
      .query(({ ctx, input }) => service.mergePreview(ctx.viewer, input)),
    /** How many associations `directory` lists. */
    count: signedIn.output(CountSchema).query(() => service.count()),
    /** Politecnico's courses and campuses a profile may name. */
    courses: scoped.output(C.coursesSchema).query(({ ctx }) => service.courses(ctx.viewer)),
    get: scoped
      .input(C.refSchema)
      .output(C.detailSchema)
      .query(({ ctx, input }) => service.get(ctx.viewer, input.id)),
    create: user
      // The explanation may hold contact details or proof of representation: it stays in the association's history.
      .meta(audit.full({ fields: ["submit"], target: savedTarget }))
      .input(C.createSchema)
      .output(C.refSchema)
      .mutation(({ ctx, input }) => service.create(ctx.viewer, input, () => ctx.audit.skip())),
    command: user
      // Profiles, contacts and free text stay in the association's own history; the audit keeps the decision.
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
            "step",
            "leave",
          ],
          target,
        })
      )
      .input(C.commandSchema)
      .output(C.refSchema)
      .mutation(async ({ ctx, input }) => {
        // Only a contact PoliNetwork lists now: the reviewers look for the message there. The service refuses any other
        // after replaying a retry, which answers as the first call did even if the contacts changed since.
        let unlistedContact = false
        if (input.action === "access" && input.verification?.method === "message") {
          const { channel, to } = input.verification
          const current = await contacts.get()
          unlistedContact = !(channel === "email"
            ? current.emails.some((email) => email.toLowerCase() === to.toLowerCase())
            : current.whatsapp.some((number) => sameNumber(number, to)))
        }
        const { id, replayed, unchanged, before, after, movedEvents } = await service.command(ctx.viewer, input, {
          unlistedContact,
        })
        // A retried command changed nothing the first call did not already record.
        if (replayed || unchanged) ctx.audit.skip()
        // The Direttivo's direct changes name what they changed: a representative's role, the deletion, the merge.
        else if (before !== undefined || after !== undefined) ctx.audit.set({ before, after })
        // A merge moves the source's calendar events too: each one is recorded, and the merge counts them.
        if (!replayed && movedEvents) {
          for (const event of movedEvents)
            ctx.audit.add({ action: "associationEvents.move", target: { type: "web.association.event", id: event.id } })
          ctx.audit.set({ after: { ...(after as object), events: movedEvents.length } })
        }
        return { id }
      }),
    invitation: signedIn
      .input(C.inviteSchema)
      .output(C.invitationSchema)
      .query(({ input }) => service.invitation(input.token)),
    // Never the token: it is the invitation itself.
    accept: user
      .meta(audit.full({ fields: [], target: savedTarget }))
      .input(C.inviteSchema)
      .output(C.refSchema)
      .mutation(async ({ ctx, input }) => {
        const { id, replayed, before, after } = await service.accept(ctx.viewer, input.token)
        // A retry by the account that accepted changed nothing.
        if (replayed) ctx.audit.skip()
        // Whether access began at once, and with which role.
        else ctx.audit.set({ before, after })
        return { id }
      }),
    /** Where applicants can write to PoliNetwork: every signed-in account reads them. */
    supportContacts: signedIn.output(C.supportContactsSchema).query(() => contacts.get()),
    setSupportContacts: scoped
      .meta(audit.full({ fields: [], target: settingsTarget }))
      .input(C.supportContactsSchema)
      .output(C.supportContactsSchema)
      .mutation(async ({ ctx, input }) => {
        if (!ctx.viewer.operator) throw new TRPCError({ code: "FORBIDDEN" })
        const { before, after } = await contacts.replace(input, ctx.viewer.sub)
        if (JSON.stringify(before) === JSON.stringify(after)) ctx.audit.skip()
        else ctx.audit.set({ before: contactCounts(before), after: contactCounts(after) })
        return after
      }),
    lookup: signedIn
      .input(C.refSchema)
      .output(z.object({ id: z.uuid(), name: z.string(), revision: z.number() }))
      .query(async ({ input }) => {
        const item = await service.lookup(input.id)
        if (!item) throw new TRPCError({ code: "NOT_FOUND" })
        return item
      }),
  })
}
