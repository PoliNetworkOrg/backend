import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as TestClock from "effect/testing/TestClock"
import { describe, expect, it } from "vitest"
import type { Claim, RecipientDecision } from "@/associations/delivery/model"
import { memoryRepository } from "./fixtures/association-delivery-fakes"

Object.assign(process.env, {
  NODE_ENV: "test",
  LOG_LEVEL: "silent",
  ENCRYPTION_KEY: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
  DB_HOST: "localhost",
  DB_USER: "postgres",
  DB_PASS: "postgres",
  DB_NAME: "test",
})
const { AssociationMailRecipients } = await import("@/associations/delivery/recipients")
const { sealInvitation } = await import("@/associations/mail-secret")
const { harness, owner, staff } = await import("./associations-fixture")
type Sources = import("@/associations/delivery/recipients").RecipientSources
type Mail = import("@/associations/service").Mail

const claimOf = (mail: Mail): Claim => ({
  id: mail.id,
  attemptId: "attempt",
  attempts: 1,
  lease: new Date(),
  mail: sealInvitation(mail),
})
/** The checks just before dispatch, on the real registry service and an in-memory outbox. */
const check = (sources: Sources, mail: Mail) =>
  Effect.runPromise(
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.now())
      return yield* Effect.result((yield* AssociationMailRecipients).check(claimOf(mail)))
    }).pipe(
      Effect.provide(AssociationMailRecipients.layer(sources).pipe(Layer.provide(memoryRepository().layer))),
      Effect.provide(TestClock.layer())
    )
  )
const decided = async (sources: Sources, mail: Mail): Promise<RecipientDecision> => {
  const result = await check(sources, mail)
  if (result._tag === "Failure") throw new Error(`check failed: ${result.failure._tag}`)
  return result.success
}

async function invited() {
  const h = harness()
  const id = await h.registered()
  await h.command(owner, id, {
    action: "invite",
    role: "collaborator",
    email: "other@example.org",
    explanation: "New colleague",
  })
  const mail = h.mails.at(-1)
  if (!mail?.invitation) throw new Error("Missing invitation mail")
  return { h, id, mail }
}

describe("the checks before dispatch", () => {
  it("delivers a live invitation with its link, opened only for this attempt", async () => {
    const { h, mail } = await invited()
    const claim = claimOf(mail)
    expect(claim.mail.action).toBeUndefined()
    const decision = await decided({ store: h.store }, mail)
    expect(decision).toEqual({ _tag: "Deliver", mail })
  })

  it("skips an invitation that expired or was withdrawn", async () => {
    const expired = await invited()
    for (const invite of expired.h.rows.get(expired.id)?.invitations ?? []) invite.expiresAt = "2000-01-01T00:00:00Z"
    expect(await decided({ store: expired.h.store }, expired.mail)).toEqual({ _tag: "Skip", reason: "invitation" })
    const withdrawn = await invited()
    const requestId = withdrawn.mail.invitation?.requestId ?? ""
    await withdrawn.h.command(owner, withdrawn.id, { action: "withdraw", requestId })
    expect(await decided({ store: withdrawn.h.store }, withdrawn.mail)).toEqual({ _tag: "Skip", reason: "invitation" })
  })

  it("pauses an invitation of a suspended association and skips one of an archived association", async () => {
    const { h, id, mail } = await invited()
    await h.command(staff, id, { action: "status", status: "suspended", hide: false, reason: "Check" })
    expect(await decided({ store: h.store }, mail)).toEqual({ _tag: "Pause" })
    await h.command(staff, id, { action: "status", status: "archived", hide: true, reason: "Closed" })
    expect(await decided({ store: h.store }, mail)).toEqual({ _tag: "Skip", reason: "invitation" })
  })

  it("sends an event notice only while its recipient still represents the association", async () => {
    const h = harness()
    const id = await h.registered()
    const notice = (sub: string): Mail => ({
      id: crypto.randomUUID(),
      to: "owner@example.org",
      subject: "Evento",
      text: "",
      recipient: { associationId: id, sub },
    })
    expect((await decided({ store: h.store }, notice(owner.sub)))._tag).toBe("Deliver")
    expect(await decided({ store: h.store }, notice("someone-else"))).toEqual({ _tag: "Skip", reason: "recipient" })
  })

  it("reads the address of a promotion's notice when it sends it, and retries without one", async () => {
    const h = harness()
    const id = await h.registered()
    const mail = (sub: string): Mail => ({
      id: crypto.randomUUID(),
      to: "",
      subject: "Promozione",
      text: "",
      recipient: { associationId: id, sub },
      promotion: {
        status: "approved",
        recipientName: "Owner",
        associationName: "A",
        title: "Serata",
        note: "",
        url: "https://admin.example.org/dashboard/associations/promotions/1",
      },
    })
    const sources = (to: string | undefined) => ({ store: h.store, address: async () => to })
    const notice = mail(owner.sub)
    expect(await decided(sources("now@example.org"), notice)).toEqual({
      _tag: "Deliver",
      mail: { ...notice, to: "now@example.org" },
    })
    expect(await check(sources(undefined), notice)).toMatchObject({ _tag: "Failure", failure: { check: "recipient" } })
    expect(await decided(sources("now@example.org"), mail("someone-else"))).toEqual({
      _tag: "Skip",
      reason: "recipient",
    })
  })

  it("tells of a sanction only who still represents the association, at their address of the moment", async () => {
    const h = harness()
    const id = await h.registered()
    const mail = (sub: string): Mail => ({
      id: crypto.randomUUID(),
      to: "",
      subject: "Crediti azzerati",
      text: "",
      recipient: { associationId: id, sub },
      credits: {
        recipientName: "Owner",
        associationName: "A",
        reason: "Violazione",
        semesters: 2,
        fromPeriod: "2027-02-01",
        url: "https://admin.example.org/dashboard/associations/1?tab=crediti",
      },
    })
    const sources = (to: string | undefined) => ({ store: h.store, address: async () => to })
    const notice = mail(owner.sub)
    expect(await decided(sources("now@example.org"), notice)).toEqual({
      _tag: "Deliver",
      mail: { ...notice, to: "now@example.org" },
    })
    expect(await check(sources(undefined), notice)).toMatchObject({ _tag: "Failure", failure: { check: "recipient" } })
    expect(await decided(sources("now@example.org"), mail("someone-else"))).toEqual({
      _tag: "Skip",
      reason: "recipient",
    })
  })

  it("resolves a calendar invitation's address afresh: paused, withdrawn or sent", async () => {
    const h = harness()
    const mail: Mail = {
      id: crypto.randomUUID(),
      to: "",
      subject: "Invito",
      text: "",
      eventInvite: { eventId: "e", associationId: "a", submissionId: "s", recipientSub: "r" },
    }
    const resolving = (to: string | null | { paused: true }) => ({ store: h.store, resolveEventInvite: async () => to })
    expect(await decided(resolving({ paused: true }), mail)).toEqual({ _tag: "Pause" })
    expect(await decided(resolving(null), mail)).toEqual({ _tag: "Skip", reason: "eventInvite" })
    expect(await decided(resolving("now@example.org"), mail)).toEqual({
      _tag: "Deliver",
      mail: { ...mail, to: "now@example.org" },
    })
  })

  it("fails the check, sending nothing, when the registry cannot be read or the link cannot be opened", async () => {
    const { h, mail } = await invited()
    const down = { ...h.store, byInvitation: () => Promise.reject(Object.assign(new Error("down"), { code: "57P01" })) }
    const unreadable = await check({ store: down }, mail)
    expect(unreadable).toMatchObject({ _tag: "Failure", failure: { check: "invitation", code: "57P01" } })
    const tampered = await Effect.runPromise(
      Effect.gen(function* () {
        const recipients = yield* AssociationMailRecipients
        return yield* Effect.result(
          recipients.check({ ...claimOf(mail), mail: { ...claimOf(mail).mail, sealedAction: "AAAA" } })
        )
      }).pipe(
        Effect.provide(
          AssociationMailRecipients.layer({ store: h.store }).pipe(Layer.provide(memoryRepository().layer))
        )
      )
    )
    expect(tampered).toMatchObject({
      _tag: "Failure",
      failure: { _tag: "AssociationRecipientCheckError", check: "open" },
    })
  })
})
