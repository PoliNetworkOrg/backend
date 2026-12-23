import type { Actor } from "@polinetwork/auth-kit"
import { TRPCError } from "@trpc/server"
import { z } from "zod"
import type { AuditRecorder } from "@/audit"
import { audit } from "@/audit/option"
import { esign } from "@/esign"
import { MAX_PDF_BYTES } from "@/esign/drive/types"
import { EsignError, type EsignErrorCode } from "@/esign/errors"
import type { PdfInfo } from "@/esign/pdf/inspect"
import { MAX_PLACES } from "@/esign/placement"
import type { Caller } from "@/esign/service"
import { formerSubjects } from "@/idp/merged-subjects"
import { dashboard } from "@/idp/policies"
import { createTRPCRouter, policy } from "@/trpc"
import { MonthCountsSchema } from "@/utils/calendar"
import { CountSchema } from "@/utils/count-schema"

/** Using e-signing at all; managing requests is checked on top where needed. */
const SIGN = "esign:sign"
const MANAGE = "esign:requests:manage"
/** Who may use each drive. */
const MANAGE_DRIVES = "esign:drives:manage"

const TRPC_CODE: Record<EsignErrorCode, TRPCError["code"]> = {
  not_found: "NOT_FOUND",
  forbidden: "FORBIDDEN",
  bad_request: "BAD_REQUEST",
  conflict: "CONFLICT",
  unavailable: "PRECONDITION_FAILED",
  pdf_invalid: "BAD_REQUEST",
  ticket_invalid: "NOT_FOUND",
  job_expired: "CONFLICT",
  job_done: "CONFLICT",
  job_cancelled: "CONFLICT",
  job_failed: "CONFLICT",
  document_changed: "CONFLICT",
  certificate_invalid: "BAD_REQUEST",
  signer_mismatch: "FORBIDDEN",
  signature_invalid: "BAD_REQUEST",
  agent_outdated: "PRECONDITION_FAILED",
}

function callerOf(ctx: { actor: Actor; can: (permission: string) => boolean; formerSubs: readonly string[] }): Caller {
  if (ctx.actor.kind === "user")
    return {
      sub: ctx.actor.sub,
      canManage: ctx.can(MANAGE),
      canManageDrives: ctx.can(MANAGE_DRIVES),
      formerSubs: ctx.formerSubs,
    }
  throw new TRPCError({ code: "FORBIDDEN", message: "Only dashboard users can sign" })
}

/** Runs a service call, turning its expected failures into tRPC errors with the same message. */
async function run<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn()
  } catch (error) {
    if (error instanceof EsignError)
      throw new TRPCError({ code: TRPC_CODE[error.code], message: error.message, cause: error })
    throw error
  }
}

const user = policy(dashboard(SIGN)).use(async ({ ctx, next }) =>
  next({ ctx: { formerSubs: ctx.actor.kind === "user" ? await formerSubjects(ctx.actor.sub) : [] } })
)

const placement = z.object({
  page: z.number().int().min(0),
  x: z.number().min(0).max(1),
  y: z.number().min(0).max(1),
  width: z.number().gt(0).max(1),
  height: z.number().gt(0).max(1),
})

/** What clients see of a PDF: pages, signatures and field names, never the certificate objects. */
function publicPdf(pdf: PdfInfo) {
  return { pages: pdf.pages, signatures: pdf.signatures, fieldNames: pdf.fieldNames }
}

const statuses = z.array(z.enum(["in_progress", "completed", "cancelled", "declined"])).min(1)

const accessKey = z.string().regex(/^[A-Za-z0-9:._-]{1,100}$/)
const driveRule = z.object({ roles: z.array(accessKey).max(50), permissions: z.array(accessKey).max(50) })

/** Names the request a mutation acts on in its audit event. */
async function auditRequest(ctx: { audit: AuditRecorder }, id: string) {
  ctx.audit.set({ target: { type: "esign.request", id, label: await esign.requestTitle(id) } })
}

function requireManage(caller: Caller) {
  if (!caller.canManage) throw new TRPCError({ code: "FORBIDDEN", message: "You cannot manage signature requests" })
}

export const esignRouter = createTRPCRouter({
  /** What the dashboard can offer: the configured drives (none without OneDrive) and whether the caller manages requests. */
  config: user.query(async ({ ctx }) => {
    const caller = callerOf(ctx)
    return { drives: await esign.drivesFor(caller), canManage: caller.canManage, maxPdfBytes: MAX_PDF_BYTES }
  }),

  profile: createTRPCRouter({
    /** The BFF passes the signed-in user's name and email from the ID token. */
    sync: user
      .meta(audit.none("Copies the signed-in user's name and email on each visit, not a change made by someone"))
      .input(z.object({ name: z.string().min(1).max(200), email: z.email().nullable() }))
      .mutation(({ ctx, input }) => run(() => esign.syncProfile(callerOf(ctx), input))),
  }),

  signers: createTRPCRouter({
    list: user.query(({ ctx }) => {
      requireManage(callerOf(ctx))
      return run(() => esign.listProfiles())
    }),
    /** Forgets the CIE bound to a person, e.g. after they renewed their card. */
    resetIdentity: user
      .meta(audit.full())
      .input(z.object({ sub: z.string().min(1) }))
      .mutation(({ ctx, input }) => {
        requireManage(callerOf(ctx))
        ctx.audit.set({ target: { type: "esign.signer", id: input.sub } })
        return run(() => esign.resetIdentity(input.sub))
      }),
  }),

  drive: createTRPCRouter({
    list: user
      .input(z.object({ driveId: z.string().min(1), folderId: z.string().min(1).optional() }))
      .query(({ ctx, input }) => {
        requireManage(callerOf(ctx))
        return run(() => esign.listDrive(callerOf(ctx), input.driveId, input.folderId))
      }),
    /** A new folder inside the drive's root, e.g. to save a signed PDF in; a name already taken there is a conflict. */
    createFolder: user
      .meta(audit.full({ fields: ["driveId", "parentId", "name"] }))
      .input(
        z.object({ driveId: z.string().min(1), parentId: z.string().min(1), name: z.string().trim().min(1).max(250) })
      )
      .mutation(async ({ ctx, input }) => {
        const caller = callerOf(ctx)
        requireManage(caller)
        const folder = await run(() => esign.createDriveFolder(caller, input.driveId, input.parentId, input.name))
        ctx.audit.set({ target: { type: "esign.drive.folder", id: folder.id, label: folder.name }, after: folder })
        return folder
      }),
    /** Every drive's access rules and the roles and permissions they can name. */
    access: user.query(({ ctx }) => run(() => esign.driveAccess(callerOf(ctx)))),
    /** The in-progress requests and signers a new "be asked to sign" rule would strand, before saving it. */
    accessImpact: user
      .input(z.object({ driveId: z.string().min(1), sign: driveRule }))
      .query(({ ctx, input }) => run(() => esign.driveAccessImpact(callerOf(ctx), input.driveId, input.sign))),
    setAccess: user
      .meta(audit.full())
      .input(z.object({ driveId: z.string().min(1), request: driveRule, sign: driveRule }))
      .mutation(async ({ ctx, input }) => {
        const caller = callerOf(ctx)
        const drive = (await run(() => esign.driveAccess(caller))).drives.find((d) => d.id === input.driveId)
        ctx.audit.set({
          target: { type: "esign.drive", id: input.driveId, label: drive?.label },
          before: drive && { request: drive.request, sign: drive.sign },
        })
        const saved = await run(() =>
          esign.setDriveAccess(caller, input.driveId, { request: input.request, sign: input.sign })
        )
        ctx.audit.set({ after: saved })
      }),
  }),

  documents: createTRPCRouter({
    upload: user
      .meta(audit.full())
      .input(
        z
          .instanceof(FormData)
          .transform((fd) => fd.get("file"))
          .pipe(z.instanceof(File).refine((f) => f.size <= MAX_PDF_BYTES, "The PDF is larger than 30 MB"))
      )
      .mutation(async ({ ctx, input }) => {
        const caller = callerOf(ctx)
        requireManage(caller)
        const { document, pdf } = await run(async () =>
          esign.stageUpload(caller, input.name, new Uint8Array(await input.arrayBuffer()))
        )
        ctx.audit.set({
          target: { type: "esign.document", id: document.id, label: document.fileName },
          after: document,
        })
        return { document, pdf: publicPdf(pdf) }
      }),
    fromDrive: user
      .meta(audit.full())
      .input(z.object({ driveId: z.string().min(1), itemId: z.string().min(1) }))
      .mutation(async ({ ctx, input }) => {
        const caller = callerOf(ctx)
        requireManage(caller)
        const { document, pdf } = await run(() => esign.stageDriveItem(caller, input.driveId, input.itemId))
        ctx.audit.set({
          target: { type: "esign.document", id: document.id, label: document.fileName },
          after: document,
        })
        return { document, pdf: publicPdf(pdf) }
      }),
    /** The document's metadata, pages and existing signatures. */
    get: user.input(z.object({ documentId: z.uuid() })).query(async ({ ctx, input }) => {
      const { meta, pdf } = await run(() => esign.documentInfo(callerOf(ctx), input.documentId))
      return { document: meta, pdf: publicPdf(pdf) }
    }),
    /** The PDF itself, base64-encoded. */
    content: user.input(z.object({ documentId: z.uuid() })).query(async ({ ctx, input }) => {
      const { meta, content } = await run(() => esign.document(callerOf(ctx), input.documentId))
      return { fileName: meta.fileName, base64: Buffer.from(content).toString("base64") }
    }),
  }),

  requests: createTRPCRouter({
    create: user
      .meta(
        // Only the declared parts of `output`: the raw input is recorded, so extra keys a caller sends would be kept.
        audit.full({
          fields: ["title", "documentId", "ordered", "output.driveId", "output.folderId", "output.fileName"],
        })
      )
      .input(
        z.object({
          title: z.string().trim().min(1).max(200),
          documentId: z.uuid(),
          ordered: z.boolean(),
          signers: z
            .array(
              z.object({
                sub: z.string().min(1),
                role: z.string().trim().max(80).nullable(),
                places: z
                  .array(placement.extend({ kind: z.enum(["signature", "mark"]) }))
                  .min(1)
                  .max(MAX_PLACES),
              })
            )
            .min(1)
            .max(10),
          output: z
            .object({
              driveId: z.string().min(1),
              folderId: z.string().min(1),
              fileName: z.string().trim().min(1).max(200),
            })
            .nullable(),
          email: z.object({ to: z.array(z.email()).max(20), message: z.string().max(2000).nullable() }).nullable(),
        })
      )
      .mutation(async ({ ctx, input }) => {
        ctx.audit.set({ target: { type: "esign.document", id: input.documentId, label: input.title } })
        const request = await run(() => esign.createRequest(callerOf(ctx), input))
        // Who signs, in which order: not their fiscal codes, certificates or the email recipients.
        ctx.audit.set({
          target: { type: "esign.request", id: request.id, label: request.title },
          after: {
            id: request.id,
            title: request.title,
            status: request.status,
            ordered: request.ordered,
            drives: request.drives,
            signers: request.signers.map((signer) => ({
              sub: signer.sub,
              role: signer.role,
              position: signer.position,
            })),
          },
        })
        return request
      }),
    list: user
      .input(
        z.object({
          scope: z.enum(["inbox", "mine", "all"]),
          /** Only requests in these statuses ("mine" and "all"), e.g. the completed ones for the signed files. */
          status: statuses.optional(),
        })
      )
      .query(({ ctx, input }) => run(() => esign.listRequests(callerOf(ctx), input.scope, input.status))),
    /**
     * How many requests `list` would return without its limit of 200: `total`, and those sent in each of the last
     * `months` months, oldest first.
     */
    history: user
      .input(
        z.object({
          scope: z.enum(["mine", "all"]),
          status: statuses.optional(),
          months: z.int().min(1).max(60).default(12),
        })
      )
      .output(z.object({ total: z.int().nonnegative(), months: MonthCountsSchema }))
      .query(({ ctx, input }) =>
        run(() => esign.countRequests(callerOf(ctx), input.scope, input.months, input.status))
      ),
    /** How many requests wait for the caller's signature: how many `list` returns for the inbox. */
    inboxCount: user.output(CountSchema).query(({ ctx }) => run(() => esign.countInbox(callerOf(ctx)))),
    get: user
      .input(z.object({ id: z.uuid() }))
      .query(({ ctx, input }) => run(() => esign.getRequest(callerOf(ctx), input.id))),
    cancel: user
      .meta(audit.full())
      .input(z.object({ id: z.uuid() }))
      .mutation(async ({ ctx, input }) => {
        await auditRequest(ctx, input.id)
        return run(() => esign.cancelRequest(callerOf(ctx), input.id))
      }),
    delete: user
      .meta(audit.full())
      .input(z.object({ id: z.uuid() }))
      .mutation(async ({ ctx, input }) => {
        await auditRequest(ctx, input.id)
        return run(() => esign.deleteRequest(callerOf(ctx), input.id))
      }),
    /** Where a completed request's saved copy is now in its drive, with the web addresses of the file and its folder. */
    locateFile: user
      .input(z.object({ id: z.uuid() }))
      .query(({ ctx, input }) => run(() => esign.locateFile(callerOf(ctx), input.id))),
    /** Deletes a completed request's saved copy from its drive, to the recycle bin; the request stays. */
    deleteFile: user
      .meta(audit.full({ fields: ["id"] }))
      .input(z.object({ id: z.uuid() }))
      .mutation(async ({ ctx, input }) => {
        await auditRequest(ctx, input.id)
        return run(() => esign.deleteFile(callerOf(ctx), input.id))
      }),
    decline: user
      .meta(audit.full({ fields: ["id"] }))
      .input(z.object({ id: z.uuid(), reason: z.string().max(500).nullable() }))
      .mutation(async ({ ctx, input }) => {
        await auditRequest(ctx, input.id)
        ctx.audit.set({ reason: input.reason })
        return run(() => esign.declineRequest(callerOf(ctx), input.id, input.reason))
      }),
    /**
     * The fallback: a PDF signed with the official CIE app, uploaded by its signer. The dashboard no longer offers it;
     * once no deployed dashboard calls it, this and the service's `uploadSigned` can be removed.
     */
    uploadSigned: user
      .meta(audit.full())
      .input(
        z
          .instanceof(FormData)
          .transform((fd) => ({ requestId: fd.get("requestId"), file: fd.get("file") }))
          .pipe(
            z.object({
              requestId: z.uuid(),
              file: z.instanceof(File).refine((f) => f.size <= MAX_PDF_BYTES, "The PDF is larger than 30 MB"),
            })
          )
      )
      .mutation(async ({ ctx, input }) => {
        await auditRequest(ctx, input.requestId)
        return run(async () =>
          esign.uploadSigned(callerOf(ctx), input.requestId, new Uint8Array(await input.file.arrayBuffer()))
        )
      }),
    retryDelivery: user
      .meta(audit.full())
      .input(z.object({ id: z.uuid() }))
      .mutation(async ({ ctx, input }) => {
        await auditRequest(ctx, input.id)
        return run(() => esign.retryDelivery(callerOf(ctx), input.id))
      }),
  }),

  jobs: createTRPCRouter({
    /**
     * Starts the caller's signatures of one or more requests; the dashboard opens the agent's page with every returned
     * ticket, so one PIN signs them all. `places` moves the caller's boxes before signing, one per place, in order.
     */
    create: user
      .meta(audit.full())
      .input(
        z.object({
          items: z
            .array(z.object({ requestId: z.uuid(), places: z.array(placement).max(MAX_PLACES).optional() }))
            .min(1)
            .max(10),
        })
      )
      .mutation(({ ctx, input }) => {
        const ids = input.items.map((item) => item.requestId)
        // Several requests are named by their number, with the ids in the input.
        ctx.audit.set({
          target:
            ids.length === 1
              ? { type: "esign.request", id: ids[0] ?? null }
              : { type: "esign.request", id: null, label: `${ids.length} requests` },
        })
        return run(() => esign.createJobs(callerOf(ctx), input.items))
      }),
    statuses: user
      .input(z.object({ jobIds: z.array(z.uuid()).min(1).max(10) }))
      .query(({ ctx, input }) => run(() => esign.jobStatuses(callerOf(ctx), input.jobIds))),
    cancel: user
      .meta(audit.full())
      .input(z.object({ jobIds: z.array(z.uuid()).min(1).max(10) }))
      .mutation(({ ctx, input }) =>
        run(async () => {
          for (const jobId of input.jobIds) await esign.cancelJob(callerOf(ctx), jobId)
        })
      ),
  }),
})
