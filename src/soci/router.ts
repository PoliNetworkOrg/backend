import { TRPCError } from "@trpc/server"
import { z } from "zod"
import { type AuditTargetOf, audit } from "@/audit/option"
import { dashboard } from "@/idp/policies"
import { type Volunteer, volunteerSchema } from "@/people/contract"
import { createTRPCRouter, policy } from "@/trpc"
import { CountSchema } from "@/utils/count-schema"
import * as C from "./contract"
import { MAX_RECEIPT_BYTES } from "./fees"
import type { SociService } from "./service"

/** The socio a call names by member number, or the one it created; a socio's own `me.*` calls name nobody else. */
const socioTarget: AuditTargetOf = ({ input, data }) => {
  const numberOf = (value: unknown) =>
    C.memberNumberSchema.safeParse(
      value && typeof value === "object" ? (value as { number?: unknown }).number : undefined
    )
  const fromInput = numberOf(input)
  const number = fromInput.success ? fromInput : numberOf(data)
  return { type: "soci.member", id: number.success ? number.data : null }
}

/** The season whose greetings were sent; unknown when the call failed. */
const greetingsTarget: AuditTargetOf = ({ data }) => {
  const sent = C.greetingsSchema.safeParse(data)
  return { type: "soci.greetings", id: sent.success ? sent.data.season : null }
}

/**
 * `members.get`: a register entry and, for viewers with `people:read`, the socio's People record (see
 * {@link volunteerSchema}), `null` when none is linked to their account. Absent without `people:read`.
 */
export const socioDetailSchema = C.socioRecordSchema.extend({ person: volunteerSchema.nullable().optional() })
export type SocioDetail = z.infer<typeof socioDetailSchema>

/** What Soci reads from People, joined at read time and never stored. */
export type SociPeopleLink = {
  /** The record linked to the account whose PoliNetwork APS account is `entraObjectId`, through `entraObjectIdOf`. */
  volunteerOf: (entraObjectId: string, entraObjectIdOf: (sub: string) => string | null) => Promise<Volunteer | null>
}

/**
 * The Libro Soci. Every `members.*`, `fees.*` and `greetings.*` procedure needs `admin:access` and a `soci:*`
 * permission; the policy carries the `soci:*` one, so the router walk shows it. `me.*` needs `people:self` and finds the
 * socio by the signed-in account's Microsoft 365 object ID, from Auth's access snapshot. Factory keeps policy and shape
 * tests independent of databases and Microsoft 365. Without `people`, `members.get` leaves out the socio's People record.
 */
export function createSociRouter(soci: SociService, people?: SociPeopleLink) {
  // The Libro Soci keeps each record's history in `soci_activity`, and its inputs carry personal data: the audit log
  // only says who changed which socio, and whether it worked.
  const direttivo = (permission: string) =>
    policy(dashboard(permission))
      .meta(audit.minimal({ target: socioTarget }))
      .use(({ ctx, next }) => {
        if (ctx.actor.kind !== "user" || !ctx.can("admin:access"))
          throw new TRPCError({ code: "FORBIDDEN", message: "Missing admin:access" })
        return next({ ctx: { sub: ctx.actor.sub } })
      })
  const read = direttivo("soci:read")
  const write = direttivo("soci:write")
  const me = policy(dashboard("people:self"))
    .meta(audit.minimal({ target: () => ({ type: "soci.member", id: null }) }))
    .use(({ ctx, next }) => {
      if (ctx.actor.kind !== "user") throw new TRPCError({ code: "FORBIDDEN", message: "Only for signed-in soci" })
      const entraObjectId = ctx.access?.current()?.bySub(ctx.actor.sub)?.entraObjectId ?? null
      if (!entraObjectId)
        throw new TRPCError({ code: "FORBIDDEN", message: "Sign in with your PoliNetwork Microsoft 365 account." })
      return next({ ctx: { sub: ctx.actor.sub, entraObjectId } })
    })
  const receipt = z
    .instanceof(FormData)
    .transform(
      (fd): Record<"file" | "transferDate" | "declaredCents", unknown> => ({
        file: fd.get("file"),
        transferDate: fd.get("transferDate"),
        declaredCents: fd.get("declaredCents"),
      })
    )
    .pipe(
      C.receiptInputSchema.extend({
        file: z.instanceof(File).refine((f) => f.size <= MAX_RECEIPT_BYTES, "The file is larger than 10 MB."),
      })
    )
  return createTRPCRouter({
    members: createTRPCRouter({
      list: read.output(C.sociListSchema).query(() => soci.list()),
      /** How many soci of `list` have not left. */
      activeCount: read.output(CountSchema).query(() => soci.activeCount()),
      get: read
        .input(C.numberInputSchema)
        .output(socioDetailSchema)
        .query(async ({ ctx, input }): Promise<SocioDetail> => {
          const socio = await soci.get(input)
          // `admin:access` is already checked: People reads need it too.
          if (!people || !ctx.can("people:read")) return socio
          const index = ctx.access?.current() ?? null
          const person = index
            ? await people.volunteerOf(socio.entraObjectId, (sub) => index.bySub(sub)?.entraObjectId ?? null)
            : null
          return { ...socio, person }
        }),
      unregistered: read.output(C.unregisteredSchema.array()).query(() => soci.unregistered()),
      admit: write
        .input(C.admitInputSchema)
        .output(C.admitResultSchema)
        .mutation(({ ctx, input }) => soci.admit(ctx.sub, input)),
      register: write
        .input(C.registerInputSchema)
        .output(C.numberInputSchema)
        .mutation(({ ctx, input }) => soci.register(ctx.sub, input)),
      // A lookup for admitting, by exact address: the Direttivo doesn't get a list of the tenant's accounts.
      findAccount: write
        .input(C.findAccountInputSchema)
        .output(C.accountCandidateSchema)
        .query(({ input }) => soci.findAccount(input)),
      admitExisting: write
        .input(C.admitExistingInputSchema)
        .output(C.admitExistingResultSchema)
        .mutation(({ ctx, input }) => soci.admitExisting(ctx.sub, input)),
      update: write.input(C.updateInputSchema).mutation(({ ctx, input }) => soci.update(ctx.sub, input)),
      setNumber: write
        .input(C.setNumberInputSchema)
        .output(C.setNumberResultSchema)
        .mutation(({ ctx, input }) => soci.setNumber(ctx.sub, input)),
    }),
    fees: createTRPCRouter({
      list: read
        .input(C.feesListInputSchema)
        .output(C.feesListSchema)
        .query(({ input }) => soci.listFees(input)),
      /** The `totals` of `list`, without its fees. */
      totals: read
        .input(C.feeTotalsInputSchema)
        .output(C.feeTotalsSchema)
        .query(({ input }) => soci.feeTotals(input)),
      file: read
        .input(C.fileInputSchema)
        .output(C.fileSchema)
        .query(({ input }) => soci.feeFile(input)),
      confirm: write.input(C.reviewInputSchema).mutation(({ ctx, input }) => soci.confirmFee(ctx.sub, input)),
      reject: write.input(C.rejectInputSchema).mutation(({ ctx, input }) => soci.rejectFee(ctx.sub, input)),
      markPaid: write.input(C.markPaidInputSchema).mutation(({ ctx, input }) => soci.markPaid(ctx.sub, input)),
    }),
    /** The season's greetings: the Direttivo sends them by hand, once a season, to the whole Soci group. */
    greetings: createTRPCRouter({
      /** `null` outside the season, from 24 December to 6 January. */
      get: read.output(C.greetingsSchema.nullable()).query(() => soci.greetings()),
      send: write
        .meta(audit.full({ fields: ["retry"], target: greetingsTarget }))
        .input(C.sendGreetingsInputSchema)
        .output(C.greetingsSchema)
        .mutation(({ input }) => soci.sendGreetings(input)),
    }),
    me: createTRPCRouter({
      get: me.output(C.meSchema).query(({ ctx }) => soci.me(ctx.entraObjectId)),
      uploadReceipt: me.input(receipt).mutation(async ({ ctx, input }) => {
        const { file, ...details } = input
        await soci.uploadReceipt(
          ctx.entraObjectId,
          ctx.sub,
          { name: file.name, bytes: new Uint8Array(await file.arrayBuffer()) },
          details
        )
      }),
      completeDetails: me
        .input(C.completeDetailsInputSchema)
        .mutation(({ ctx, input }) => soci.completeDetails(ctx.entraObjectId, ctx.sub, input)),
    }),
  })
}
