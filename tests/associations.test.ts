import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { describe, expect, it } from "vitest"
import { commandSchema, profileSchema } from "@/associations/contract"
import { mergeAccountInto } from "@/associations/merge"
import { MAX_DAILY_REQUESTS, MAX_REPRESENTATIVES } from "@/associations/service"
import { harness, outsider, owner, profile, staff, uploadedUrl } from "./associations-fixture"

describe("Association registry and scoped review", () => {
  it("registers an applicant without publishing or granting global permissions", async () => {
    const h = harness()
    const id = await h.registered()
    expect(await h.service.get(owner, id)).toMatchObject({
      registered: true,
      published: false,
      role: "responsible",
      operator: false,
    })
    await expect(h.service.get(outsider, id)).rejects.toMatchObject({ code: "NOT_FOUND" })
    expect((await h.service.list(outsider)).associations).toEqual([])
  })
  it("lets an applicant send the public profile with the registration, publishable once it is approved", async () => {
    const h = harness()
    const registrationProfile = { ...profile, descriptionIt: "", descriptionEn: "" }
    const { id } = await h.service.create(owner, {
      profile: registrationProfile,
      explanation: "I represent this association",
      submit: true,
      commandId: randomUUID(),
    })
    const registrationId = h.rows.get(id)!.requests[0].id
    expect(await h.service.get(owner, id)).toMatchObject({ canEdit: true, canSubmit: true, canManage: false })
    await expect(
      h.command(outsider, id, { action: "save", requestId: null, profile, explanation: "Not mine" })
    ).rejects.toMatchObject({ code: "NOT_FOUND" })

    await h.command(owner, id, { action: "save", requestId: null, profile, explanation: "Our public profile" })
    const content = h.rows.get(id)!.requests.find((q) => q.kind === "content")!
    // Two requests: the profile draft leaves the registration's data as sent.
    expect(h.rows.get(id)!.profile).toEqual(registrationProfile)
    await h.command(owner, id, { action: "submit", requestId: content.id })
    expect((await h.service.get(owner, id)).requests.map((q) => [q.kind, q.status])).toEqual([
      ["registration", "submitted"],
      ["content", "submitted"],
    ])
    await expect(
      h.command(staff, id, { action: "review", requestId: content.id, decision: "approve", reason: "Ok" })
    ).rejects.toMatchObject({ code: "BAD_REQUEST" })

    expect(await h.service.directory(owner)).toEqual([])
    await h.command(staff, id, { action: "review", requestId: registrationId, decision: "approve", reason: "Verified" })
    // Not on the website yet, but in the directory: applicants can find it and ask to represent it.
    expect(await h.service.directory(owner)).toMatchObject([{ id, name: registrationProfile.name, logo: null }])
    await h.command(staff, id, { action: "review", requestId: content.id, decision: "approve", reason: "Ok" })
    expect(await h.service.directory(owner)).toMatchObject([{ id, name: profile.name }])
    expect(await h.service.get(owner, id)).toMatchObject({ publishedProfile: profile, role: "responsible" })
  })
  it("closes the public profile sent with a registration that is not approved", async () => {
    const h = harness()
    const { id } = await h.service.create(owner, {
      profile,
      explanation: "I represent this association",
      submit: true,
      commandId: randomUUID(),
    })
    const registrationId = h.rows.get(id)!.requests[0].id
    await h.command(owner, id, { action: "save", requestId: null, profile, explanation: "Our public profile" })
    const content = h.rows.get(id)!.requests.find((q) => q.kind === "content")!
    await h.command(owner, id, { action: "submit", requestId: content.id })

    await h.command(staff, id, { action: "review", requestId: registrationId, decision: "reject", reason: "Unknown" })
    expect(h.rows.get(id)!.requests.find((q) => q.id === content.id)?.status).toBe("withdrawn")
    // The applicant still reads their closed profile, and why it closed.
    expect((await h.service.get(owner, id)).requests).toContainEqual(
      expect.objectContaining({
        id: content.id,
        kind: "content",
        status: "withdrawn",
        response: "Registrazione chiusa senza approvazione",
      })
    )
    expect((await h.service.get(owner, id)).canEdit).toBe(false)
    await expect(
      h.command(owner, id, { action: "save", requestId: null, profile, explanation: "Again" })
    ).rejects.toMatchObject({ code: "FORBIDDEN" })
  })
  it("lists an association and its directory entry with the published logo only", async () => {
    const h = harness()
    const id = await h.registered()
    const row = h.rows.get(id)!
    row.profile = { ...row.profile, logo: uploadedUrl("draft.png") }
    const listed = async () => (await h.service.list(owner)).associations.find((a) => a.id === id)
    expect((await listed())?.logo).toBeNull()
    expect((await h.service.directory(owner)).find((a) => a.id === id)?.logo).toBeNull()
    row.published = { ...row.profile, logo: uploadedUrl("published.png") }
    expect((await listed())?.logo).toBe(uploadedUrl("published.png"))
    expect((await h.service.directory(owner)).find((a) => a.id === id)?.logo).toBe(uploadedUrl("published.png"))
  })
  it("registers an operator-created association without making the operator a representative", async () => {
    const h = harness()
    const { id } = await h.service.create(staff, {
      profile,
      explanation: "Register",
      submit: true,
      commandId: randomUUID(),
    })
    expect(await h.service.get(staff, id)).toMatchObject({
      registered: true,
      members: [],
      published: false,
      unrepresented: true,
    })
  })
  it("keeps the published version stable until a complete proposal is approved", async () => {
    const h = harness()
    const id = await h.registered()
    await h.command(owner, id, { action: "save", requestId: null, profile, explanation: "First publication" })
    const q = h.rows.get(id)!.requests.at(-1)!
    await h.command(owner, id, { action: "submit", requestId: q.id })
    await expect(
      h.command(owner, id, { action: "review", requestId: q.id, decision: "approve", reason: "Self approval" })
    ).rejects.toMatchObject({ code: "FORBIDDEN" })
    await h.command(staff, id, { action: "review", requestId: q.id, decision: "approve", reason: "Approved" })
    await h.command(owner, id, {
      action: "save",
      requestId: null,
      profile: { ...profile, name: "Unapproved name" },
      explanation: "Rename",
    })
    expect((await h.service.get(owner, id)).publishedProfile?.name).toBe(profile.name)
    const next = h.rows.get(id)!.requests.at(-1)!
    await h.command(owner, id, { action: "submit", requestId: next.id })
    await h.command(staff, id, { action: "review", requestId: next.id, decision: "reject", reason: "Check the name" })
    expect((await h.service.get(owner, id)).publishedProfile?.name).toBe(profile.name)
  })
  it("requires acceptance and approval of the exact account, with single-use expiring invitations", async () => {
    const h = harness()
    const id = await h.registered()
    await h.command(owner, id, {
      action: "invite",
      role: "collaborator",
      email: "other@example.org",
      explanation: "New colleague",
    })
    const q = h.rows.get(id)!.requests.at(-1)!
    const invite = h.mails.at(-1)
    assert.ok(invite)
    expect(invite.subject).toBe(`Invito a rappresentare ${profile.name}`)
    expect(invite.text).toContain(`come collaboratore di ${profile.name}`)
    // A responsible's invitation: the invited account gets access at once, any other waits for PoliNetwork.
    expect(invite.text).toContain("Se usi un account diverso, PoliNetwork verificherà la richiesta")
    expect(invite.text).toContain("ora italiana")
    await expect(
      h.command(staff, id, { action: "review", requestId: q.id, decision: "approve", reason: "Not yet accepted" })
    ).rejects.toMatchObject({ code: "BAD_REQUEST" })
    const token = h.mails.at(-1)!.action!.url.match(/token=([\w-]+)/)![1]
    expect(JSON.stringify(h.rows.get(id))).not.toContain(token)
    await h.service.accept(outsider, token)
    await expect(h.service.accept(owner, token)).rejects.toMatchObject({ code: "NOT_FOUND" })
    expect((await h.service.get(outsider, id)).role).toBeNull()
    await h.command(staff, id, { action: "review", requestId: q.id, decision: "changes", reason: "More information" })
    await h.command(staff, id, { action: "status", status: "suspended", hide: false, reason: "Check" })
    const reply = { action: "reply", requestId: q.id, explanation: "I manage communications" } as const
    await expect(h.command(outsider, id, reply)).rejects.toMatchObject({ code: "FORBIDDEN" })
    await h.command(staff, id, { action: "status", status: "active", hide: false, reason: "Checked" })
    await h.command(outsider, id, reply)
    await h.command(staff, id, { action: "review", requestId: q.id, decision: "approve", reason: "Identity verified" })
    // Access starts as soon as the representation is approved.
    expect((await h.service.get(outsider, id)).role).toBe("collaborator")
    await h.command(outsider, id, { action: "save", requestId: null, profile, explanation: "Edit" })
    await expect(
      h.command(outsider, id, { action: "submit", requestId: h.rows.get(id)!.requests.at(-1)!.id })
    ).rejects.toMatchObject({ code: "FORBIDDEN" })
    await expect(
      h.command(outsider, id, {
        action: "invite",
        role: "responsible",
        email: "x@example.org",
        explanation: "Escalate",
      })
    ).rejects.toMatchObject({ code: "FORBIDDEN" })
  })
  it.each([
    { decision: "approve", subject: "Richiesta approvata", next: "Ora puoi gestire l’associazione dal portale" },
    { decision: "changes", subject: "Integrazioni richieste", next: "inviare le integrazioni" },
    { decision: "reject", subject: "Richiesta respinta", next: "leggere la motivazione" },
  ] as const)("links the $decision notification to the specific request", async ({ decision, subject, next }) => {
    const h = harness()
    const id = await h.registered()
    const applicant = { ...outsider, email: "applicant@example.org" }
    await h.command(applicant, id, { action: "access", explanation: "Sono referente." })
    const request = h.rows.get(id)?.requests.at(-1)
    assert.ok(request)
    await h.command(staff, id, { action: "review", requestId: request.id, decision, reason: "Risposta privata" })

    const mail = h.mails.at(-1)
    assert.ok(mail)
    expect(mail).toMatchObject({
      to: applicant.email,
      reviewDecision: decision,
      subject: `${subject} — ${profile.name}`,
      action: {
        label: "Apri la richiesta",
        url: `https://admin.example.org/dashboard/associations/${id}?tab=requests&request=${request.id}`,
      },
    })
    expect(mail.text).toContain("richiesta di accesso come referente")
    expect(mail.text).toContain(next)
    expect(mail.text).not.toContain("Risposta privata")
  })

  it("rejects expired and withdrawn invitations", async () => {
    const h = harness()
    const id = await h.registered()
    await h.command(owner, id, {
      action: "invite",
      email: "x@example.org",
      role: "responsible",
      explanation: "Successor",
    })
    const token = h.mails.at(-1)!.action!.url.match(/token=([\w-]+)/)![1]
    h.rows.get(id)!.invitations[0].expiresAt = "2000-01-01T00:00:00Z"
    await expect(h.service.accept(outsider, token)).rejects.toMatchObject({ code: "NOT_FOUND" })
    await h.command(owner, id, { action: "withdraw", requestId: h.rows.get(id)!.requests.at(-1)!.id })
    expect(h.rows.get(id)!.invitations).toEqual([])
  })
  it("hides internal notes and other applicants' evidence", async () => {
    const h = harness()
    const id = await h.registered()
    await h.command(staff, id, { action: "note", note: "PRIVATE" })
    await h.command(outsider, id, { action: "access", explanation: "SECRET EVIDENCE" })
    const own = JSON.stringify(await h.service.get(owner, id))
    const other = JSON.stringify(await h.service.get(outsider, id))
    expect(own).not.toContain("SECRET EVIDENCE")
    expect(own).not.toContain("PRIVATE")
    expect(other).not.toContain("PRIVATE")
    expect(JSON.parse(other).members).toEqual([])
    expect(JSON.stringify(await h.service.get(staff, id))).toContain("SECRET EVIDENCE")
  })
  it("requires a replacement before demoting the last responsible but allows explicit departure/revocation", async () => {
    const h = harness()
    const id = await h.registered()
    await h.command(owner, id, {
      action: "membership",
      sub: owner.sub,
      role: "collaborator",
      remove: false,
      explanation: "Hand over",
    })
    const requestId = h.rows.get(id)!.requests.at(-1)!.id
    await expect(
      h.command(staff, id, { action: "review", requestId, decision: "approve", reason: "Check" })
    ).rejects.toMatchObject({ code: "CONFLICT" })
    await h.command(staff, id, { action: "revoke", sub: owner.sub, reason: "Disputed representation" })
    expect((await h.service.get(staff, id)).unrepresented).toBe(true)
    await expect(
      h.command(owner, id, { action: "save", requestId: null, profile, explanation: "After revocation" })
    ).rejects.toMatchObject({ code: "FORBIDDEN" })
  })
  it("suspends writes and archives publication without erasing history", async () => {
    const h = harness()
    const id = await h.registered()
    await h.command(staff, id, { action: "status", status: "suspended", hide: false, reason: "Check" })
    await expect(
      h.command(owner, id, { action: "save", requestId: null, profile, explanation: "Edit" })
    ).rejects.toMatchObject({ code: "FORBIDDEN" })
    await h.command(staff, id, { action: "status", status: "archived", hide: true, reason: "Closed" })
    expect((await h.service.get(staff, id)).events.length).toBeGreaterThan(2)
    expect(await h.service.directory(owner)).toEqual([])
  })
  it("rejects stale writes and makes retried commands idempotent", async () => {
    const h = harness()
    const id = await h.registered()
    const command = {
      id,
      revision: h.rows.get(id)!.revision,
      commandId: randomUUID(),
      action: "note" as const,
      note: "A",
    }
    expect(await h.service.command(staff, command)).toEqual({ id, replayed: false })
    // The router leaves a replay out of the audit log.
    expect(await h.service.command(staff, command)).toEqual({ id, replayed: true })
    expect(h.rows.get(id)!.revision).toBe(command.revision + 1)
    await expect(h.service.command(staff, { ...command, commandId: randomUUID(), note: "B" })).rejects.toMatchObject({
      code: "CONFLICT",
    })
  })
  it("redirects duplicate registrations to a scoped access request without merging identities or granting roles", async () => {
    const h = harness()
    const destinationId = await h.registered()
    const { id } = await h.service.create(outsider, {
      profile,
      explanation: "Duplicate application",
      submit: true,
      commandId: randomUUID(),
    })
    await h.command(staff, id, {
      action: "redirect",
      requestId: h.rows.get(id)!.requests[0].id,
      destinationId,
      reason: "Already registered",
    })
    expect((await h.service.get(outsider, id)).requests[0].redirectId).toBe(destinationId)
    expect((await h.service.get(outsider, destinationId)).role).toBeNull()
    expect((await h.service.get(outsider, destinationId)).requests[0].kind).toBe("access")
  })
  it("does not reserve a second place when redirecting an applicant with an open access request", async () => {
    const h = harness()
    const destinationId = await h.registered()
    await h.command(outsider, destinationId, { action: "access", explanation: "I already applied here" })
    const { id } = await h.service.create(outsider, {
      profile,
      explanation: "Duplicate association",
      submit: true,
      commandId: randomUUID(),
    })
    const registration = (await h.service.get(outsider, id)).requests[0]
    await expect(
      h.command(staff, id, {
        action: "redirect",
        requestId: registration.id,
        destinationId,
        reason: "Already listed",
      })
    ).rejects.toMatchObject({ code: "CONFLICT" })
    expect((await h.service.get(outsider, id)).requests[0].status).toBe("submitted")
    expect((await h.service.get(outsider, destinationId)).requests).toHaveLength(1)
  })
  it("releases expired unaccepted invitations without freeing accepted requests", async () => {
    const h = harness()
    const id = await h.registered()
    const invite = (email: string) =>
      h.command(owner, id, {
        action: "invite",
        email,
        role: "collaborator",
        explanation: "New collaborator",
      })
    for (let n = 0; n < MAX_REPRESENTATIVES - 1; n++) await invite(`member${n}@example.org`)
    const record = h.rows.get(id)
    if (!record) throw new Error("Missing registered association")
    const old = record.invitations[0]
    old.expiresAt = "2000-01-01T00:00:00.000Z"
    await expect(invite("replacement@example.org")).resolves.toMatchObject({ id })
    const latestMail = h.mails.at(-1)?.action
    const token = latestMail && new URL(latestMail.url).searchParams.get("token")
    if (!token) throw new Error("Missing invitation")
    await h.service.accept(outsider, token)
    await expect(invite("overflow@example.org")).rejects.toMatchObject({ code: "CONFLICT" })
  })
  it("accepts an uppercase request UUID on the review endpoint", async () => {
    const h = harness()
    const { id } = await h.service.create(outsider, {
      profile,
      explanation: "Registration",
      submit: true,
      commandId: randomUUID(),
    })
    const record = await h.service.get(outsider, id)
    const approved = await h.service.command(
      staff,
      commandSchema.parse({
        action: "review",
        id,
        revision: record.revision,
        requestId: record.requests[0].id.toUpperCase(),
        decision: "approve",
        reason: "Verified",
        commandId: randomUUID(),
      })
    )
    expect(approved.id).toBe(id)
  })
  it("redirects with mixed-case IDs, but never without an applicant or past the representative cap", async () => {
    const h = harness()
    const destinationId = await h.registered()
    const duplicate = async (v = outsider) =>
      (await h.service.create(v, { profile, explanation: "Duplicate", submit: true, commandId: randomUUID() })).id
    const redirect = (id: string, destination = destinationId) =>
      h.service.command(staff, {
        id: id.toUpperCase(),
        revision: h.rows.get(id)!.revision,
        commandId: randomUUID(),
        action: "redirect",
        requestId: h.rows.get(id)!.requests[0].id,
        destinationId: destination.toUpperCase(),
        reason: "Already registered",
      })
    await expect(redirect(destinationId)).rejects.toMatchObject({ code: "BAD_REQUEST" })
    expect(await redirect(await duplicate())).toMatchObject({ id: destinationId })
    // A staff draft submitted without an applicant has no one to give access to.
    const { id: staffDraft } = await h.service.create(staff, {
      profile,
      explanation: "Staff draft",
      submit: false,
      commandId: randomUUID(),
    })
    await h.service.command(staff, {
      id: staffDraft,
      revision: h.rows.get(staffDraft)!.revision,
      commandId: randomUUID(),
      action: "submit",
      requestId: h.rows.get(staffDraft)!.requests[0].id,
    })
    await expect(redirect(staffDraft)).rejects.toMatchObject({ code: "CONFLICT" })
    expect(h.rows.get(staffDraft)!.status).toBe("pending")
    // Nine counted representatives still take one more; ten don't.
    const destination = h.rows.get(destinationId)!
    for (let n = 2; n < MAX_REPRESENTATIVES; n++)
      destination.members.push({ sub: `member-${n}`, name: `Member ${n}`, role: "collaborator", active: true })
    const tenth = await duplicate({ ...outsider, sub: "tenth" })
    const eleventh = await duplicate({ ...outsider, sub: "eleventh" })
    // The first redirect's access request counts too, while it awaits a decision.
    await expect(redirect(tenth)).rejects.toMatchObject({ code: "CONFLICT" })
    destination.requests = destination.requests.filter((q) => q.kind !== "access")
    expect(await redirect(tenth)).toMatchObject({ id: destinationId })
    await expect(redirect(eleventh)).rejects.toMatchObject({ code: "CONFLICT" })
  })
  it("requires the submit workflow for profile integrations", async () => {
    const h = harness()
    const id = await h.registered()
    await h.command(owner, id, { action: "save", requestId: null, profile, explanation: "Publish" })
    const q = (await h.service.get(owner, id)).requests.at(-1)
    if (!q) throw new Error("Missing proposal")
    await h.command(owner, id, { action: "submit", requestId: q.id })
    await h.command(staff, id, { action: "review", requestId: q.id, decision: "changes", reason: "Add details" })
    await expect(
      h.command(owner, id, { action: "reply", requestId: q.id, explanation: "Bypass profile workflow" })
    ).rejects.toMatchObject({ code: "FORBIDDEN" })
    await h.command(owner, id, { action: "save", requestId: q.id, profile, explanation: "Details checked" })
    await h.command(owner, id, { action: "submit", requestId: q.id })
    expect((await h.service.get(owner, id)).requests.at(-1)?.status).toBe("submitted")
  })
  it("does not make a staff draft author a representative on approval", async () => {
    const h = harness()
    const { id } = await h.service.create(staff, {
      profile,
      explanation: "Internal registry entry",
      submit: false,
      commandId: randomUUID(),
    })
    const q = (await h.service.get(staff, id)).requests[0]
    await h.command(staff, id, { action: "submit", requestId: q.id })
    await h.command(staff, id, { action: "review", requestId: q.id, decision: "approve", reason: "Checked" })
    const record = await h.service.get(staff, id)
    expect(record.registered).toBe(true)
    expect(record.members).toEqual([])
    expect(record.published).toBe(false)
  })
  it("validates safe links and bounded inputs", () => {
    expect(
      profileSchema.safeParse({ ...profile, links: [{ platform: "website", label: "X", url: "javascript:alert(1)" }] })
        .success
    ).toBe(false)
    expect(
      commandSchema.safeParse({
        action: "review",
        id: randomUUID(),
        revision: 0,
        commandId: randomUUID(),
        requestId: randomUUID(),
        decision: "approve",
        reason: "",
      }).success
    ).toBe(false)
  })
  it("records invited and accepting emails, and revocation cancels pending approvals for that account", async () => {
    const h = harness()
    const id = await h.registered()
    const other = { ...outsider, email: "other@example.org" }
    await h.command(owner, id, {
      action: "invite",
      role: "collaborator",
      email: "invited@example.org",
      explanation: "Colleague",
    })
    const q = h.rows.get(id)!.requests.at(-1)!
    await h.service.accept(other, h.mails.at(-1)!.action!.url.match(/token=([\w-]+)/)![1])
    const stored = h.rows.get(id)!
    // Both addresses stay on the request for PoliNetwork; the history, read by every representative, names neither.
    expect(stored.requests.at(-1)).toMatchObject({ email: "invited@example.org", targetEmail: "other@example.org" })
    expect(stored.events.at(-1)).toMatchObject({ action: "Invitation accepted; awaiting PoliNetwork", detail: "" })
    await h.command(staff, id, { action: "review", requestId: q.id, decision: "approve", reason: "ok" })
    await h.command(owner, id, {
      action: "membership",
      sub: other.sub,
      role: "responsible",
      remove: false,
      explanation: "Promote",
    })
    const pending = h.rows.get(id)!.requests.at(-1)!
    await h.command(staff, id, { action: "revoke", sub: other.sub, reason: "Urgent" })
    expect(h.rows.get(id)!.requests.find((r) => r.id === pending.id)!.status).toBe("withdrawn")
    await expect(
      h.command(staff, id, { action: "review", requestId: pending.id, decision: "approve", reason: "stale" })
    ).rejects.toMatchObject({ code: "CONFLICT" })
    expect((await h.service.get(staff, id)).members.find((m) => m.sub === other.sub)!.active).toBe(false)
  })
  it("limits access requests per account across associations and bounds stored command keys", async () => {
    const h = harness()
    const a = await h.registered()
    for (let i = 0; i < 205; i++) await h.command(staff, a, { action: "note", note: String(i) })
    expect(h.rows.get(a)!.commands.length).toBeLessThanOrEqual(200)
    const ids = [a]
    for (let i = 0; i < 20; i++) ids.push(await h.registered())
    let failure: unknown
    for (const id of ids) {
      try {
        await h.command(outsider, id, { action: "access", explanation: "please" })
      } catch (error) {
        failure = error
      }
    }
    expect(failure).toMatchObject({ code: "TOO_MANY_REQUESTS" })
  })

  describe("representatives", () => {
    it("lets a representative act only on their own association", async () => {
      const h = harness()
      const mine = await h.registered()
      const { id: theirs } = await h.service.create(staff, {
        profile,
        explanation: "Register",
        submit: true,
        commandId: randomUUID(),
      })
      expect(await h.service.get(owner, mine)).toMatchObject({ role: "responsible", canEdit: true, canManage: true })
      expect((await h.service.list(owner)).associations.map((a) => a.id)).toEqual([mine])
      await expect(h.service.get(owner, theirs)).rejects.toMatchObject({ code: "NOT_FOUND" })
      await expect(
        h.command(owner, theirs, { action: "save", requestId: null, profile, explanation: "Edit" })
      ).rejects.toMatchObject({ code: "NOT_FOUND" })
      await expect(
        h.command(owner, theirs, { action: "invite", email: "x@example.org", role: "collaborator", explanation: "x" })
      ).rejects.toMatchObject({ code: "NOT_FOUND" })
      await expect(h.command(owner, theirs, { action: "leave", reason: "x" })).rejects.toMatchObject({
        code: "NOT_FOUND",
      })
    })
    it("withdraws a representative's pending changes when their removal is approved", async () => {
      const h = harness()
      const id = await h.registered()
      h.rows.get(id)!.members.push({ sub: "member", name: "Member", role: "collaborator", active: true })
      const propose = (remove: boolean) =>
        h.command(owner, id, { action: "membership", sub: "member", role: "responsible", remove, explanation: "x" })
      await propose(false)
      const promotion = h.rows.get(id)!.requests.at(-1)!.id
      await propose(true)
      const removal = h.rows.get(id)!.requests.at(-1)!.id
      await h.command(staff, id, { action: "review", requestId: removal, decision: "approve", reason: "Left" })
      expect(h.rows.get(id)!.requests.find((q) => q.id === promotion)?.status).toBe("withdrawn")
      await expect(
        h.command(staff, id, { action: "review", requestId: promotion, decision: "approve", reason: "Late" })
      ).rejects.toMatchObject({ code: "CONFLICT" })
      expect(h.rows.get(id)!.members.find((m) => m.sub === "member")?.active).toBe(false)
    })
    it("opens nothing private on an archived association, even to its representatives", async () => {
      const h = harness()
      const archived = await h.registered()
      await h.command(staff, archived, { action: "note", note: "Internal" })
      await h.command(staff, archived, { action: "status", status: "archived", hide: true, reason: "Closed" })
      const seen = await h.service.get(owner, archived)
      expect([seen.role, seen.members, seen.canEdit]).toEqual([null, [], false])
      // Their own application stays readable.
      expect(seen.requests.map((q) => q.kind)).toEqual(["registration"])
      expect(seen.events.every((e) => e.requestId)).toBe(true)
      expect((await h.service.list(owner)).associations.find((a) => a.id === archived)?.role).toBeNull()
    })
    it("caps representatives per association, pending proposals included", async () => {
      const h = harness()
      const id = await h.registered()
      for (let n = 1; n < MAX_REPRESENTATIVES; n++)
        await h.command(owner, id, {
          action: "invite",
          email: `person${n}@example.org`,
          role: "collaborator",
          explanation: "Board member",
        })
      await expect(
        h.command(owner, id, {
          action: "invite",
          email: "one-more@example.org",
          role: "collaborator",
          explanation: "x",
        })
      ).rejects.toMatchObject({ code: "CONFLICT" })
    })
    it("lets a full association change a representative's role, which adds no one", async () => {
      const h = harness()
      const id = await h.registered()
      const r = h.rows.get(id)!
      for (let n = 1; n < MAX_REPRESENTATIVES; n++)
        r.members.push({ sub: `member-${n}`, name: `Member ${n}`, role: "collaborator", active: true })
      await h.command(owner, id, {
        action: "membership",
        sub: "member-1",
        role: "responsible",
        remove: false,
        explanation: "Becomes co-responsible",
      })
      const q = h.rows.get(id)!.requests.at(-1)!
      await h.command(staff, id, { action: "review", requestId: q.id, decision: "approve", reason: "Approved" })
      expect(h.rows.get(id)!.members.find((m) => m.sub === "member-1")).toMatchObject({ role: "responsible" })
      await expect(
        h.command(owner, id, {
          action: "invite",
          email: "eleventh@example.org",
          role: "collaborator",
          explanation: "x",
        })
      ).rejects.toMatchObject({ code: "CONFLICT" })
    })
    it("limits an account's requests per day across associations", async () => {
      const h = harness()
      const ids = await Promise.all(Array.from({ length: MAX_DAILY_REQUESTS + 1 }, () => h.registered()))
      for (const id of ids.slice(0, MAX_DAILY_REQUESTS))
        await h.command(outsider, id, { action: "access", explanation: "I am on the board" })
      await expect(
        h.command(outsider, ids[MAX_DAILY_REQUESTS], { action: "access", explanation: "And here" })
      ).rejects.toMatchObject({ code: "TOO_MANY_REQUESTS" })
    })
  })
})

describe("account merges", () => {
  it("withdraws duplicate open access requests without touching decided ones", async () => {
    const h = harness()
    const id = await h.registered()
    const other = { ...outsider, sub: "other" }
    await h.command(outsider, id, { action: "access", explanation: "First request" })
    await h.command(other, id, { action: "access", explanation: "Second request" })
    const record = h.rows.get(id)!
    const [approved, first, second] = record.requests
    mergeAccountInto(record, { from: other.sub, into: outsider.sub })
    expect([approved.status, first.status, second.status]).toEqual(["approved", "submitted", "withdrawn"])
    expect(second.response).toContain("unione degli account")
  })
  it("moves representations, requests and command keys, without undoing a removal", async () => {
    const h = harness()
    const kept = await h.registered()
    const removed = await h.registered()
    await h.command(staff, removed, { action: "revoke", sub: owner.sub, reason: "Removed" })
    const merge = { from: owner.sub, into: "owner-google" }
    const a = structuredClone(h.rows.get(kept)!)
    expect(mergeAccountInto(a, merge)).toBe(true)
    expect(a.creator).toBe("owner-google")
    expect(a.members).toEqual([expect.objectContaining({ sub: "owner-google", role: "responsible", active: true })])
    expect(a.requests.every((q) => q.by !== owner.sub && q.targetSub !== owner.sub)).toBe(true)
    expect(
      a.commands.some((entry) => (typeof entry === "string" ? entry : entry.key).startsWith(`${owner.sub}:`))
    ).toBe(false)
    expect(mergeAccountInto(a, merge)).toBe(false)

    // Both accounts were representatives here, one of them removed: the merged one stays removed.
    const b = structuredClone(h.rows.get(removed)!)
    b.members.push({ sub: "owner-google", name: "Owner", role: "collaborator", active: true })
    mergeAccountInto(b, merge)
    expect(b.members).toEqual([expect.objectContaining({ sub: "owner-google", role: "collaborator", active: false })])
  })
})

describe("Representation lifecycle regressions", () => {
  const successor = { sub: "successor", name: "Successor", email: "successor@example.org", operator: false }
  const reason = "Verified"
  const invite = async (h: ReturnType<typeof harness>, id: string, email = successor.email) => {
    await h.command(owner, id, { action: "invite", email, role: "collaborator", explanation: reason })
    const action = h.mails.at(-1)?.action
    if (!action) throw new Error("Missing invitation action")
    const token = new URL(action.url).searchParams.get("token")
    if (!token) throw new Error("Missing invitation token")
    return token
  }
  const record = (h: ReturnType<typeof harness>, id: string) => {
    const row = h.rows.get(id)
    if (!row) throw new Error("Missing association")
    return row
  }
  const latest = (h: ReturnType<typeof harness>, id: string) => {
    const request = record(h, id).requests.at(-1)
    if (!request) throw new Error("Missing association request")
    return request
  }
  const approve = (h: ReturnType<typeof harness>, id: string, requestId = latest(h, id).id) =>
    h.command(staff, id, { action: "review", requestId, decision: "approve", reason })

  it.each([
    "access",
    "invite",
  ] as const)("withdraws a redundant %s request when its applicant merges into an active representative", async (kind) => {
    const h = harness()
    const id = await h.registered()
    if (kind === "access") await h.command(outsider, id, { action: "access", explanation: reason })
    else await h.service.accept(outsider, await invite(h, id, "outsider@example.org"))
    const redundantId = latest(h, id).id

    await h.command(successor, id, { action: "access", explanation: reason })
    await approve(h, id)
    const promote = {
      action: "membership",
      sub: successor.sub,
      role: "responsible",
      remove: false,
      explanation: "Board decision",
    } as const
    await h.command(owner, id, promote)
    const changeId = latest(h, id).id

    mergeAccountInto(record(h, id), { from: outsider.sub, into: successor.sub })

    expect(record(h, id).requests.find((q) => q.id === redundantId)?.status).toBe("withdrawn")
    expect(latest(h, id)).toMatchObject({ id: changeId, status: "submitted" })
    await h.command(owner, id, { action: "withdraw", requestId: changeId })
    await h.command(owner, id, promote)
    await approve(h, id)
    expect((await h.service.get(successor, id)).role).toBe("responsible")
  })

  it("archives representations and queued invitations permanently across reactivation", async () => {
    const h = harness()
    const id = await h.registered()
    const token = await invite(h, id)
    await h.command(staff, id, { action: "status", status: "archived", hide: false, reason })
    await h.command(staff, id, { action: "status", status: "active", hide: false, reason })
    expect(await h.service.get(owner, id)).toMatchObject({ role: null, canManage: false })
    expect(latest(h, id).status).toBe("withdrawn")
    await expect(h.service.accept(successor, token)).rejects.toMatchObject({ code: "NOT_FOUND" })
  })

  it("invalidates pre-merge access requests when the survivor was revoked", async () => {
    const h = harness()
    const id = await h.registered()
    await h.command(successor, id, { action: "access", explanation: reason })
    const { id: requestId } = latest(h, id)
    await h.command(staff, id, { action: "revoke", sub: owner.sub, reason })
    mergeAccountInto(record(h, id), { from: successor.sub, into: owner.sub })
    expect(latest(h, id).status).toBe("withdrawn")
    await expect(approve(h, id, requestId)).rejects.toMatchObject({ code: "CONFLICT" })
  })

  it("hides edits to shared drafts from revoked authors and closes their outgoing proposals", async () => {
    const h = harness()
    const id = await h.registered()
    await h.command(successor, id, { action: "access", explanation: reason })
    await approve(h, id)
    const token = await invite(h, id)
    const proposal = latest(h, id)
    await h.command(owner, id, { action: "save", requestId: null, profile, explanation: "Before" })
    const { id: requestId } = latest(h, id)
    await h.command(staff, id, { action: "revoke", sub: owner.sub, reason })
    await h.command(successor, id, { action: "save", requestId, profile, explanation: "Later private explanation" })
    expect((await h.service.get(owner, id)).requests.some((q) => q.id === requestId)).toBe(false)
    expect(record(h, id).requests.find((q) => q.id === proposal.id)?.status).toBe("withdrawn")
    await expect(h.service.accept(outsider, token)).rejects.toMatchObject({ code: "NOT_FOUND" })
  })

  it("blocks overlapping access, and an internal removal target cannot reply as an invitee", async () => {
    const h = harness()
    const id = await h.registered()
    const token = await invite(h, id)
    await h.service.accept(successor, token)
    await expect(h.command(successor, id, { action: "access", explanation: reason })).rejects.toMatchObject({
      code: "CONFLICT",
    })
    await approve(h, id)
    await h.command(owner, id, {
      action: "membership",
      sub: successor.sub,
      role: "collaborator",
      remove: true,
      explanation: "Original evidence",
    })
    const { id: requestId } = latest(h, id)
    await h.command(staff, id, { action: "review", requestId, decision: "changes", reason })
    await expect(
      h.command(successor, id, { action: "reply", requestId, explanation: "Replace evidence" })
    ).rejects.toMatchObject({ code: "FORBIDDEN" })
    expect(latest(h, id).explanation).toBe("Original evidence")
  })

  it("keeps a recipient cooldown after withdrawal", async () => {
    const h = harness()
    const id = await h.registered()
    await invite(h, id)
    await h.command(owner, id, { action: "withdraw", requestId: latest(h, id).id })
    await expect(invite(h, id, successor.email.toUpperCase())).rejects.toMatchObject({ code: "TOO_MANY_REQUESTS" })
  })

  it("accepts only uploaded logos, keeping one already in the record until it is replaced", async () => {
    const h = harness()
    const create = (logo: string | null) =>
      h.service.create(owner, {
        profile: { ...profile, logo },
        explanation: "I represent this association",
        submit: false,
        commandId: randomUUID(),
      })
    await expect(create("https://example.org/logo.png")).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: "Upload the logo through the portal",
    })
    // Same storage, but not a name `uploadBlob` gives.
    await expect(create(uploadedUrl("../other/logo.png"))).rejects.toMatchObject({ code: "BAD_REQUEST" })
    await create(uploadedUrl())
    const id = await h.registered()
    // A logo imported from the old website is kept as it is.
    const legacy = "https://example.org/legacy.png"
    h.rows.get(id)!.profile.logo = legacy
    h.rows.get(id)!.published = { ...h.rows.get(id)!.profile }
    const save = (logo: string | null) =>
      h.command(owner, id, { action: "save", requestId: null, profile: { ...profile, logo }, explanation: "Edit" })
    await expect(save("https://example.org/other.png")).rejects.toMatchObject({ code: "BAD_REQUEST" })
    // Not one that only a closed request still names.
    const closed = h.rows.get(id)!.requests.find((q) => q.status === "approved")!
    closed.profile = { ...profile, logo: "https://example.org/replaced.png" }
    await expect(save("https://example.org/replaced.png")).rejects.toMatchObject({ code: "BAD_REQUEST" })
    await save(legacy)
  })
})
