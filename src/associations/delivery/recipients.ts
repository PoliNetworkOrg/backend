import * as Clock from "effect/Clock"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import type { EventInvite } from "../events"
import { represents } from "../events"
import { openMail } from "../mail-secret"
import { canConfirmAccess, type Store } from "../service"
import { type AssociationMailStoreError, AssociationRecipientCheckError, errorCode } from "./errors"
import type { Claim, RecipientDecision } from "./model"
import { AssociationMailRepository } from "./repository"

/** What the checks read: the association registry, and the resolver of calendar invitations. */
export type RecipientSources = {
  readonly store: Pick<Store, "byInvitation" | "get">
  /** An address, null when the invitation no longer stands, `{ paused: true }` while the association is suspended. */
  readonly resolveEventInvite?: (invitation: EventInvite) => Promise<string | null | { paused: true }>
  /** An account's address in PoliNetwork Auth's directory, for a promotion's or a sanction's notice. */
  readonly address?: (sub: string) => Promise<string | undefined>
}

type CheckError = AssociationRecipientCheckError | AssociationMailStoreError

/**
 * The checks made just before dispatch, read afresh each time: the invitation is still open, the recipient still
 * represents the association, the association is not suspended, the access request still waits for this responsible
 * (and none like it reached them in the last day), the calendar invitation still stands. The decrypted mail lives only
 * in the attempt that opened it.
 */
export class AssociationMailRecipients extends Context.Service<
  AssociationMailRecipients,
  { readonly check: (claim: Claim) => Effect.Effect<RecipientDecision, CheckError> }
>()("associations/AssociationMailRecipients") {
  static readonly layer = (sources: RecipientSources) =>
    Layer.effect(
      AssociationMailRecipients,
      Effect.gen(function* () {
        const repository = yield* AssociationMailRepository
        return { check: makeCheck(sources, repository.confirmationDeliveredRecently) }
      })
    )
}

const skip = (reason: Extract<RecipientDecision, { _tag: "Skip" }>["reason"]): RecipientDecision => ({
  _tag: "Skip",
  reason,
})
const pause: RecipientDecision = { _tag: "Pause" }

function makeCheck(
  sources: RecipientSources,
  deliveredRecently: (q: {
    associationId: string
    sub: string
    requestIds: readonly string[]
  }) => Effect.Effect<boolean, AssociationMailStoreError>
) {
  return Effect.fn("AssociationMailRecipients.check")(function* (claim: Claim) {
    const read = <A>(check: AssociationRecipientCheckError["check"], run: () => Promise<A>) =>
      Effect.tryPromise({
        try: run,
        catch: (error) => new AssociationRecipientCheckError({ mailId: claim.id, check, code: errorCode(error) }),
      })
    const queued = claim.mail
    if (queued.invitation) {
      const { hash, associationId, requestId } = queued.invitation
      const r = yield* read("invitation", () => sources.store.byInvitation(hash))
      const now = new Date(yield* Clock.currentTimeMillis).toISOString()
      const live =
        r?.id === associationId &&
        r.invitations.some((i) => i.requestId === requestId && i.hash === hash && i.expiresAt > now)
      if (!live || r.status === "archived") return skip("invitation")
      if (r.status === "suspended") return pause
    }
    // An event's, a promotion's or a sanction's notice goes only to someone who still represents the association, as when it was queued.
    if (queued.recipient) {
      const { associationId, sub } = queued.recipient
      const r = yield* read("recipient", () => sources.store.get(associationId))
      if (!r || !represents(r, sub)) return skip("recipient")
    }
    if (queued.accessConfirmation) {
      const { associationId, requestId, sub } = queued.accessConfirmation
      const r = yield* read("accessConfirmation", () => sources.store.get(associationId))
      const request = r?.requests.find((q) => q.id === requestId)
      if (!r || !request || !canConfirmAccess(r, request, sub)) return skip("accessConfirmation")
      // Once a day per applicant: a responsible who received one about this applicant's earlier request in the last day
      // (withdrawn and sent again) finds the new one in the portal.
      const requestIds = r.requests.flatMap((q) =>
        q.id !== requestId && q.kind === "access" && q.by === request.by && q.verification?.method === "responsible"
          ? [q.id]
          : []
      )
      if (requestIds.length && (yield* deliveredRecently({ associationId, sub, requestIds }))) return skip("duplicate")
    }
    const mail = yield* Effect.try({
      try: () => openMail(queued),
      catch: (error) => new AssociationRecipientCheckError({ mailId: claim.id, check: "open", code: errorCode(error) }),
    })
    const reader = (mail.promotion || mail.credits || !mail.to) && mail.recipient?.sub
    if (reader) {
      const to = yield* read("recipient", async () => {
        const address = await sources.address?.(reader)
        if (!address) throw new Error("Notice recipient email is unavailable")
        return address
      })
      return { _tag: "Deliver", mail: { ...mail, to } } satisfies RecipientDecision
    }
    if (!mail.eventInvite) return { _tag: "Deliver", mail } satisfies RecipientDecision
    const invitation = mail.eventInvite
    const to = yield* read("eventInvite", async () => sources.resolveEventInvite?.(invitation))
    // The invited association is suspended: pause without consuming an attempt, as for its own invitations.
    if (typeof to === "object" && to !== null) return pause
    if (to == null) return skip("eventInvite")
    return { _tag: "Deliver", mail: { ...mail, to } } satisfies RecipientDecision
  })
}
