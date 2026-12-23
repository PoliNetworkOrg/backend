import { TRPCError } from "@trpc/server"
import { z } from "zod"
import { type AuditTargetOf, audit } from "@/audit/option"
import { uploadBlob } from "@/azure/blob"
import { createTRPCRouter } from "@/trpc"
import { MonthCountsSchema, MonthsAheadSchema } from "@/utils/calendar"
import * as C from "./contract"
import type { createEventService } from "./events"
import { normalizeImage, viewerProcedures } from "./router"

export const MAX_POSTER_BYTES = 5 * 1024 * 1024
const POSTER = {
  bytes: MAX_POSTER_BYTES,
  pixels: 16_777_216,
  message: "Choose a valid PNG or JPEG poster up to 5 MiB and 16 megapixels",
}

const field = (value: unknown, name: string) => {
  if (value instanceof FormData) value = { [name]: value.get(name) }
  const id = (value as { [key: string]: unknown } | null)?.[name]
  return typeof id === "string" ? id : null
}
/** The event a call acts on: from the input, or the created event. */
const target: AuditTargetOf = ({ input }) => ({ type: "web.association.event", id: field(input, "id") })
const owner: AuditTargetOf = ({ input }) => ({ type: "web.association", id: field(input, "associationId") })

export function createAssociationEventRouter(
  events: ReturnType<typeof createEventService>,
  identity: Parameters<typeof viewerProcedures>[0] = async (sub) => ({ name: sub }),
  reserveUpload: (sub: string) => Promise<boolean> = async () => false
) {
  const { scoped, user } = viewerProcedures(identity)
  return createTRPCRouter({
    /** The events of one association: its own and those it co-organizes. */
    list: scoped
      .input(C.eventListSchema)
      .output(C.calendarEventListSchema)
      .query(({ ctx, input }) => events.list(ctx.viewer, input.associationId)),
    /** Every event, for operators, optionally only those in one status. */
    queue: scoped
      .input(C.eventQueueSchema)
      .output(C.calendarEventListSchema)
      .query(({ ctx, input }) => events.queue(ctx.viewer, input.status)),
    /**
     * How many approved events start in each month, for operators: the `months` that end `ahead` months after the current
     * one, oldest first.
     */
    approvedByMonth: scoped
      .input(MonthsAheadSchema)
      .output(MonthCountsSchema)
      .query(({ ctx, input }) => events.approvedByMonth(ctx.viewer, input)),
    get: scoped
      .input(C.refSchema)
      .output(C.calendarEventSchema)
      .query(({ ctx, input }) => events.get(ctx.viewer, input.id)),
    // Titles, descriptions and notes stay in the event's own history; the audit keeps who did what to which event.
    create: user
      .meta(audit.full({ fields: ["id", "associationId"], target }))
      .input(C.eventCreateSchema)
      .output(C.refSchema)
      .mutation(async ({ ctx, input }) => {
        const { id, replayed } = await events.create(ctx.viewer, input)
        if (replayed) ctx.audit.skip()
        return { id }
      }),
    /** The Direttivo's own event, organized by PoliNetwork (`associationId: null`) or by an association. */
    createAsPoliNetwork: user
      .meta(audit.full({ fields: ["id", "associationId"], target }))
      .input(C.eventCreateAsPoliNetworkSchema)
      .output(C.refSchema)
      .mutation(async ({ ctx, input }) => {
        const { id, replayed } = await events.createAsPoliNetwork(ctx.viewer, input)
        if (replayed) ctx.audit.skip()
        return { id }
      }),
    command: user
      .meta(audit.full({ fields: ["action", "id", "internal", "associationId", "accept", "overrideConsent"], target }))
      .input(C.eventCommandSchema)
      .output(C.refSchema)
      .mutation(async ({ ctx, input }) => {
        const { id, associationId, from, to, deleted, collaboration, overrideConsent } = await events.command(
          ctx.viewer,
          input
        )
        // Statuses read and written under the event's lock; `associationId` names whose event it is, `coOrganizer` the
        // association that answered its invitation.
        const answer = (decision: "before" | "after") =>
          collaboration && { coOrganizer: collaboration.associationId, decision: collaboration[decision] }
        ctx.audit.set({
          target: { type: "web.association.event", id },
          before: { associationId, status: from, ...answer("before") },
          after: {
            associationId,
            status: to,
            deleted,
            ...answer("after"),
            ...(overrideConsent && { overrideConsent }),
          },
        })
        return { id }
      }),
    uploadPoster: scoped
      .meta(audit.minimal({ target: owner }))
      .input(
        z
          .instanceof(FormData)
          // Without an association, a poster for one of the Direttivo's events.
          .transform((fd) => ({ associationId: fd.get("associationId") || null, file: fd.get("file") }))
          .pipe(
            z.object({
              associationId: z.uuid().nullable(),
              file: z.file().min(1).max(MAX_POSTER_BYTES).mime(["image/png", "image/jpeg"]),
            })
          )
      )
      .output(z.object({ url: C.httpUrl }))
      .mutation(async ({ ctx, input }) => {
        const allowed =
          ctx.viewer.operator || (input.associationId && (await events.canPropose(ctx.viewer, input.associationId)))
        if (!allowed) throw new TRPCError({ code: "FORBIDDEN" })
        if (!(await reserveUpload(ctx.viewer.sub)))
          throw new TRPCError({ code: "TOO_MANY_REQUESTS", message: "Too many uploads. Try later." })
        const image = await normalizeImage(Buffer.from(await input.file.arrayBuffer()), input.file.type, POSTER)
        return { url: (await uploadBlob(image.bytes, image.extension, input.file.type)).url }
      }),
  })
}
