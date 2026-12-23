import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import type { Actor } from "@polinetwork/auth-kit"
import { TRPCError } from "@trpc/server"
import { SQL } from "bun"
import { migratedDb } from "./migrated-db"

const port = process.env.SEED_TEST_DB_PORT
if (!port) throw new Error("Set SEED_TEST_DB_PORT to a disposable PostgreSQL server")
const database = `project_invites_test_${process.pid}`
const admin = new SQL({
  hostname: "127.0.0.1",
  port: Number(port),
  username: "seed_test",
  password: "seed_test",
  database: "postgres",
})
await admin.unsafe(`CREATE DATABASE ${database}`)
let closeBackend: (() => Promise<void>) | undefined
try {
  Object.assign(process.env, {
    NODE_ENV: "test",
    DB_HOST: "127.0.0.1",
    DB_PORT: port,
    DB_USER: "seed_test",
    DB_PASS: "seed_test",
    DB_NAME: database,
    ENCRYPTION_KEY: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
    LOG_LEVEL: "silent",
  })
  const { DB, SCHEMA } = await migratedDb()
  closeBackend = () => DB.$client.close()
  const { createProjectPortalService } = await import("@/projects/service")
  const { createProjectPortalRouter } = await import("@/projects/router")
  const { createProjectSupportContactStore } = await import("@/projects/support-contacts")
  const { applyProjectMerge } = await import("@/projects/merge")
  const { drainProjectMail } = await import("@/projects/mail-outbox")
  const { openInviteMail } = await import("@/projects/mail-secret")
  const { logger } = await import("@/logger")
  const { and, eq, sql } = await import("drizzle-orm")

  // Every log line, to show that none names an invited address or a token.
  const logged: string[] = []
  for (const level of ["trace", "debug", "info", "warn", "error", "fatal"] as const)
    Object.assign(logger, { [level]: (...args: unknown[]) => logged.push(JSON.stringify(args)) })

  const ADDRESS = "@accounts.example.org"
  const contacts = createProjectSupportContactStore(DB)
  // Accounts whose address changed since the cached identities were read, and how the fresh directory answers.
  const staleIdentities = new Set<string>()
  let directory: "ok" | "down" | "ambiguous" = "ok"
  let addressesDown = false
  // Runs once while an acceptance reads the directory: after its first look at the invitation, before its transaction.
  let beforeAccept: (() => Promise<void>) | null = null
  const service = createProjectPortalService({
    db: DB,
    dashboardUrl: "https://admin.example.org/",
    identity: async (sub) => ({
      name: `Nome ${sub}`,
      email: staleIdentities.has(sub) ? `old${ADDRESS}` : `${sub}${ADDRESS}`,
    }),
    address: async (sub) => {
      if (addressesDown) throw new Error("No directory")
      return staleIdentities.has(sub) ? `old${ADDRESS}` : `${sub}${ADDRESS}`
    },
    freshAddress: async (sub) => {
      if (addressesDown) throw new Error("No directory")
      return `${sub}${ADDRESS}`
    },
    findAccount: async (email) => {
      const meanwhile = beforeAccept
      beforeAccept = null
      await meanwhile?.()
      if (directory === "down") throw new TRPCError({ code: "SERVICE_UNAVAILABLE", message: "No directory" })
      if (directory === "ambiguous") throw new TRPCError({ code: "CONFLICT", message: "More than one account" })
      const match = /^(usr_[a-z0-9]+)@accounts\.example\.org$/.exec(email.toLowerCase())
      return match ? { sub: match[1], name: `Nome ${match[1]}`, email } : null
    },
    contacts,
  })
  const router = createProjectPortalRouter(service, contacts)
  const as = (sub: string, permissions: string[] = []) =>
    router.createCaller({
      auth: {
        kind: "token" as const,
        actor: { kind: "user", client: "admin-dashboard", sub, telegramId: null } satisfies Actor,
        scopes: new Set(["backend:admin"]),
      },
      access: {
        has: (_: Actor, permission: string) => permissions.includes(permission),
        current: () => null,
        subjectBySub: () => undefined,
        subjectByTelegramId: () => undefined,
        status: () => ({ lastSyncAt: 1, fresh: true, generation: 1, subjects: 1 }),
      },
    })
  const alice = as("usr_alice")
  const bob = as("usr_bob")
  const dave = as("usr_dave")
  const erin = as("usr_erin")
  const frank = as("usr_frank")
  const lead = as("usr_lead", ["admin:access", "projects:review"])
  const address = (sub: string) => `${sub}${ADDRESS}`

  async function reason(call: Promise<unknown>) {
    try {
      await call
    } catch (error) {
      const failure = error as { code?: string; cause?: { reason?: string } }
      return failure.cause?.reason ?? failure.code
    }
    assert.fail("expected the call to fail")
  }
  const I = SCHEMA.WEB.projectInvites
  const M = SCHEMA.WEB.projectMail
  /** The token of the invitation an email was queued for, read the way the outbox opens it. */
  async function tokenOf(inviteId: string) {
    const rows = await DB.select().from(M).where(sql`${M.mail}->>'inviteId' = ${inviteId}`)
    assert.equal(rows.length, 1)
    const queued = rows[0]?.mail
    assert.ok(queued && !("result" in queued) && queued.kind === "invite")
    const url = new URL(openInviteMail(queued).action.url)
    assert.equal(`${url.origin}${url.pathname}`, "https://admin.example.org/projects/invite")
    return url.searchParams.get("token") ?? assert.fail("no token in the link")
  }
  const tokens: string[] = []
  async function invite(caller: typeof alice, projectId: number, email: string) {
    const created = await caller.invites.create({ projectId, email })
    const token = await tokenOf(created.id)
    tokens.push(token)
    return { ...created, token }
  }
  const verification = { method: "email" as const, email: "contatto@example.org" }

  const [bot, guida, mappe] = await DB.insert(SCHEMA.WEB.projects)
    .values(
      ["Bot", "Guida", "Mappe"].map((title, order) => ({
        title,
        slug: title.toLowerCase(),
        descriptionIt: title,
        descriptionEn: title,
        category: "news" as const,
        order,
        createdBySub: "usr_editor",
      }))
    )
    .returning()
  assert.ok(bot && guida && mappe)
  await lead.owners.add({ projectId: bot.id, email: address("usr_alice") })

  // --- Who invites: the project's owners and the IT Lead ---------------------------------------------------------
  assert.equal(await reason(bob.invites.create({ projectId: bot.id, email: "nuovo@example.org" })), "NOT_OWNER")
  assert.equal(await reason(bob.invites.list({ projectId: bot.id })), "NOT_OWNER")
  assert.equal(await reason(alice.invites.create({ projectId: 999_999, email: "x@example.org" })), "PROJECT_NOT_FOUND")
  // An owner's own address, or another owner's, is no invitation.
  assert.equal(await reason(alice.invites.create({ projectId: bot.id, email: address("USR_ALICE") })), "ALREADY_OWNER")

  // --- Accepted by the invited address: an owner at once ----------------------------------------------------------
  const toDave = await invite(alice, bot.id, address("usr_dave"))
  assert.deepEqual(
    { email: toDave.email, invitedBy: toDave.invitedBy, projectId: toDave.projectId },
    { email: address("usr_dave"), invitedBy: { sub: "usr_alice", name: "Nome usr_alice" }, projectId: bot.id }
  )
  assert.equal(new Date(toDave.expiresAt).getTime() - new Date(toDave.createdAt).getTime() > 13.9 * 86_400_000, true)
  // The same address again while the first is open.
  assert.equal(await reason(alice.invites.create({ projectId: bot.id, email: address("usr_DAVE") })), "INVITE_OPEN")
  // Owners and the IT Lead see it, with its full address; nobody else.
  assert.deepEqual(
    (await alice.invites.list({ projectId: bot.id })).map((i) => [i.id, i.email]),
    [[toDave.id, address("usr_dave")]]
  )
  assert.deepEqual(await lead.invites.list({ projectId: bot.id }), await alice.invites.list({ projectId: bot.id }))
  // The token is stored only as its hash, and sealed in the queued email.
  const [stored] = await DB.select().from(I).where(eq(I.id, toDave.id))
  assert.ok(stored && stored.tokenHash.length === 64 && !JSON.stringify(stored).includes(toDave.token))
  assert.ok(!JSON.stringify(await DB.select().from(M)).includes(toDave.token))

  // The landing page: the project and the address masked; whether the viewer uses it.
  const landing = await dave.invitation({ token: toDave.token })
  assert.deepEqual(landing, {
    projectId: bot.id,
    title: "Bot",
    slug: "bot",
    logo: null,
    email: "u•••@accounts.example.org",
    invitedBy: "Nome usr_alice",
    expiresAt: toDave.expiresAt,
    addressMatches: true,
    removedOwner: false,
    mine: false,
  })
  assert.ok(!JSON.stringify(landing).includes(toDave.token))
  assert.equal((await erin.invitation({ token: toDave.token })).addressMatches, false)
  assert.equal((await alice.invitation({ token: toDave.token })).mine, true)
  assert.equal(await reason(dave.invitation({ token: "x".repeat(43) })), "INVITE_NOT_FOUND")

  // Dave's Home shows it; nobody else's.
  const daveHome = await dave.home()
  assert.deepEqual(
    daveHome.items.map((item) => [item.kind, item.projectId, item.requestId, item.title, item.urgency]),
    [["invite.pending", bot.id, null, "Bot", "action"]]
  )
  assert.equal(daveHome.items[0]?.at, toDave.createdAt)
  assert.deepEqual((await erin.home()).items, [])
  assert.deepEqual((await alice.home()).items, [])

  // Dave had a claim waiting on the project: accepting approves it with him.
  const daveClaim = await dave.claim({ projectId: bot.id, message: "Sono io.", verification })
  const accepted = await dave.invites.accept({ token: toDave.token })
  assert.deepEqual(accepted, { projectId: bot.id, outcome: "owner", request: null })
  const [daveOwner] = await DB.select()
    .from(SCHEMA.WEB.projectOwners)
    .where(and(eq(SCHEMA.WEB.projectOwners.projectId, bot.id), eq(SCHEMA.WEB.projectOwners.ownerSub, "usr_dave")))
  assert.deepEqual([daveOwner?.source, daveOwner?.addedBy], ["invite", "usr_alice"])
  assert.equal((await dave.request({ id: daveClaim.id })).status, "approved")
  assert.deepEqual((await dave.home()).items, [])
  // Single use: the same account again gets the same answer; anyone else finds nothing.
  assert.deepEqual(await dave.invites.accept({ token: toDave.token }), accepted)
  assert.equal(await reason(erin.invites.accept({ token: toDave.token, verification })), "INVITE_NOT_FOUND")
  // Used, its link still tells an owner that the project is theirs, and nobody else anything.
  assert.equal((await dave.invitation({ token: toDave.token })).mine, true)
  assert.equal(await reason(erin.invitation({ token: toDave.token })), "INVITE_NOT_FOUND")
  assert.deepEqual(await alice.invites.list({ projectId: bot.id }), [])

  // --- Accepted by another account: a claim for the IT Lead, with a verification --------------------------------
  const toFrank = await invite(alice, bot.id, address("usr_frank"))
  assert.equal(await reason(erin.invites.accept({ token: toFrank.token })), "VERIFICATION_REQUIRED")
  assert.equal(
    await reason(
      erin.invites.accept({ token: toFrank.token, verification: { method: "message", channel: "email", to: "x@y.it" } })
    ),
    "UNLISTED_CONTACT"
  )
  const asClaim = await erin.invites.accept({ token: toFrank.token, verification })
  assert.equal(asClaim.outcome, "claim")
  assert.ok(asClaim.request)
  assert.deepEqual(
    [asClaim.request.kind, asClaim.request.status, asClaim.request.projectId, asClaim.request.verification],
    ["claim", "submitted", bot.id, verification]
  )
  assert.match(asClaim.request.message, /invito/)
  // Never an owner by itself; the invitation is used.
  assert.equal((await erin.get({ projectId: bot.id })).mine, false)
  assert.equal(await reason(frank.invites.accept({ token: toFrank.token })), "INVITE_NOT_FOUND")
  assert.deepEqual(await erin.invites.accept({ token: toFrank.token, verification }), asClaim)
  // Sent twice at once, the slower call answers as the first, even if the contact it wrote to is no longer listed.
  await contacts.replace({ emails: ["progetti@example.org"], whatsapp: [] }, "usr_lead")
  const toUgo = await invite(lead, mappe.id, address("usr_ugo"))
  const written = { method: "message" as const, channel: "email" as const, to: "progetti@example.org" }
  let first: unknown
  beforeAccept = async () => {
    first = await as("usr_vera").invites.accept({ token: toUgo.token, verification: written })
    await contacts.replace({ emails: [], whatsapp: [] }, "usr_lead")
  }
  const second = await as("usr_vera").invites.accept({ token: toUgo.token, verification: written })
  assert.equal(second.outcome, "claim")
  assert.deepEqual(second, first)
  // The IT Lead sees which address was invited, and by whom.
  const review = await lead.review.get({ id: asClaim.request.id })
  assert.deepEqual(
    [review.invite?.email, review.invite?.invitedBy],
    [address("usr_frank"), { sub: "usr_alice", name: "Nome usr_alice" }]
  )
  assert.equal((await lead.review.get({ id: daveClaim.id })).invite, null)
  await lead.review.approve({ id: asClaim.request.id, revision: asClaim.request.revision })
  assert.equal((await erin.get({ projectId: bot.id })).mine, true)
  // With a claim waiting, another account can't accept for the same project.
  const toGina = await invite(alice, bot.id, "gina@example.org")
  const bobClaim = await bob.claim({ projectId: bot.id, message: "Anche io.", verification })
  assert.equal(await reason(bob.invites.accept({ token: toGina.token, verification })), "CLAIM_OPEN")
  assert.equal(await reason(alice.invites.accept({ token: toGina.token, verification })), "ALREADY_OWNER")
  await bob.withdraw({ id: bobClaim.id, revision: bobClaim.revision })

  // --- Revoked ------------------------------------------------------------------------------------------------------
  assert.equal(await reason(bob.invites.revoke({ id: toGina.id })), "NOT_OWNER")
  // Any owner, not only the sender, and the IT Lead.
  assert.deepEqual(await erin.invites.revoke({ id: toGina.id }), { id: toGina.id, projectId: bot.id })
  assert.equal(await reason(lead.invites.revoke({ id: toGina.id })), "INVITE_NOT_FOUND")
  assert.equal(await reason(bob.invites.accept({ token: toGina.token, verification })), "INVITE_NOT_FOUND")
  assert.equal(await reason(bob.invitation({ token: toGina.token })), "INVITE_NOT_FOUND")
  // Invited again the same day: refused, so that revoking and inviting again sends no stream of emails.
  assert.equal(await reason(alice.invites.create({ projectId: bot.id, email: "Gina@example.org" })), "INVITE_LIMIT")
  const byLead = await invite(lead, bot.id, "hugo@example.org")
  assert.equal(byLead.invitedBy.sub, "usr_lead")
  await lead.invites.revoke({ id: byLead.id })

  // --- Expired ------------------------------------------------------------------------------------------------------
  const toIvo = await invite(alice, bot.id, "ivo@example.org")
  await DB.update(I)
    .set({ expiresAt: new Date(Date.now() - 1000), createdAt: new Date(Date.now() - 15 * 86_400_000) })
    .where(eq(I.id, toIvo.id))
  assert.equal(await reason(as("usr_ivo").invitation({ token: toIvo.token })), "INVITE_NOT_FOUND")
  // Told it expired, not asked for a verification it could never use.
  assert.equal(await reason(as("usr_ivo").invites.accept({ token: toIvo.token })), "INVITE_NOT_FOUND")
  assert.equal(await reason(alice.invites.revoke({ id: toIvo.id })), "INVITE_NOT_FOUND")
  assert.deepEqual(await alice.invites.list({ projectId: bot.id }), [])
  // The address may be invited again: the expired invitation gives way.
  const toIvoAgain = await invite(alice, bot.id, "ivo@example.org")
  assert.deepEqual(
    (await DB.select({ id: I.id }).from(I).where(sql`lower(${I.email}) = 'ivo@example.org'`)).map((r) => r.id),
    [toIvoAgain.id]
  )
  await alice.invites.revoke({ id: toIvoAgain.id })

  // --- The sender leaves: the invitation stays valid -----------------------------------------------------------------
  await lead.owners.add({ projectId: guida.id, email: address("usr_alice") })
  const toJo = await invite(alice, guida.id, address("usr_jo"))
  await alice.leave({ projectId: guida.id })
  assert.deepEqual(await as("usr_jo").invites.accept({ token: toJo.token }), {
    projectId: guida.id,
    outcome: "owner",
    request: null,
  })

  // --- The IT Lead removes the sender: their open invitations go, the others stay ------------------------------------
  await lead.owners.add({ projectId: guida.id, email: address("usr_alice") })
  const fromAlice = await invite(alice, guida.id, "zoe@example.org")
  const fromLead = await invite(lead, guida.id, "yan@example.org")
  await lead.owners.remove({ projectId: guida.id, sub: "usr_alice" })
  assert.equal(await reason(as("usr_zoe").invitation({ token: fromAlice.token })), "INVITE_NOT_FOUND")
  assert.deepEqual(
    (await lead.invites.list({ projectId: guida.id })).map((open) => open.id),
    [fromLead.id]
  )
  await lead.invites.revoke({ id: fromLead.id })

  // --- Whose address it is comes from the directory read fresh, not from the cached identities --------------------------
  const toOlga = await invite(lead, guida.id, address("usr_olga"))
  const olga = as("usr_olga")
  directory = "down"
  // Nobody accepts on a guess, with or without a verification, and the invitation stays open.
  assert.equal(await reason(olga.invites.accept({ token: toOlga.token })), "SERVICE_UNAVAILABLE")
  assert.equal(await reason(bob.invites.accept({ token: toOlga.token, verification })), "SERVICE_UNAVAILABLE")
  // The landing page still opens, with the address last known.
  assert.equal((await olga.invitation({ token: toOlga.token })).addressMatches, true)
  assert.equal((await bob.invitation({ token: toOlga.token })).addressMatches, false)
  // An address several accounts use means none of them, on the page as when accepting.
  directory = "ambiguous"
  assert.equal((await olga.invitation({ token: toOlga.token })).addressMatches, false)
  assert.equal(await reason(olga.invites.accept({ token: toOlga.token })), "VERIFICATION_REQUIRED")
  directory = "ok"
  staleIdentities.add("usr_olga")
  assert.equal((await olga.invitation({ token: toOlga.token })).addressMatches, true)
  assert.equal((await olga.invites.accept({ token: toOlga.token })).outcome, "owner")

  // --- Open invitations count towards the owner limit --------------------------------------------------------------
  // Mappe: alice and 7 other owners, and two open invitations make 10.
  await lead.owners.add({ projectId: mappe.id, email: address("usr_alice") })
  for (let n = 0; n < 7; n++) await lead.owners.add({ projectId: mappe.id, email: address(`usr_m${n}`) })
  const toKim = await invite(alice, mappe.id, "kim@example.org")
  const toLia = await invite(alice, mappe.id, "lia@example.org")
  assert.equal(await reason(alice.invites.create({ projectId: mappe.id, email: "max@example.org" })), "OWNER_LIMIT")
  assert.equal(await reason(bob.claim({ projectId: mappe.id, message: "Mio.", verification })), "OWNER_LIMIT")
  assert.equal(await reason(lead.owners.add({ projectId: mappe.id, email: address("usr_bob") })), "OWNER_LIMIT")
  // Accepted as a claim, an invitation gives its place up: the claim waits within the limit like any other.
  const kimClaim = await bob.invites.accept({ token: toKim.token, verification })
  assert.equal(kimClaim.outcome, "claim")
  await alice.invites.revoke({ id: toLia.id })
  assert.ok(kimClaim.request)
  await lead.review.approve({ id: kimClaim.request.id, revision: kimClaim.request.revision })
  assert.equal(
    (await DB.select().from(SCHEMA.WEB.projectOwners).where(eq(SCHEMA.WEB.projectOwners.projectId, mappe.id))).length,
    9
  )

  // --- An owner by another route: the invitations to their address close ------------------------------------------------
  const [orari] = await DB.insert(SCHEMA.WEB.projects)
    .values({ title: "Orari", slug: "orari", descriptionIt: "Orari", descriptionEn: "Timetables", createdBySub: "x" })
    .returning()
  assert.ok(orari)
  const ownersOfOrari = async () => (await lead.owners.list({ projectId: orari.id })).map((owner) => owner.sub).sort()
  const openOnOrari = async () => (await lead.invites.list({ projectId: orari.id })).map((open) => open.id)
  await lead.owners.add({ projectId: orari.id, email: address("usr_gino") })
  const gino = as("usr_gino")
  const rita = as("usr_rita")
  const sara = as("usr_sara")
  // Added by the IT Lead while the invitation is open: removed, Rita can't come back through it.
  const toRita = await invite(gino, orari.id, address("usr_rita").toUpperCase())
  const toOther = await invite(gino, orari.id, "altra@example.org")
  await lead.owners.add({ projectId: orari.id, email: address("usr_rita") })
  assert.deepEqual(await openOnOrari(), [toOther.id])
  // Opening the email's link, she reads that the project is already hers; nobody else reads anything.
  assert.equal((await rita.invitation({ token: toRita.token })).mine, true)
  assert.equal(await reason(rita.invites.accept({ token: toRita.token })), "ALREADY_OWNER")
  assert.equal(await reason(sara.invitation({ token: toRita.token })), "INVITE_NOT_FOUND")
  await lead.owners.remove({ projectId: orari.id, sub: "usr_rita" })
  assert.equal(await reason(rita.invitation({ token: toRita.token })), "INVITE_NOT_FOUND")
  assert.equal(await reason(rita.invites.accept({ token: toRita.token })), "INVITE_NOT_FOUND")
  assert.ok(!(await rita.home()).items.some((item) => item.kind === "invite.pending"))
  // The same with a claim approved, also when the cached identities still have the claimant's old address.
  const saraClaim = await sara.claim({ projectId: orari.id, message: "Mio.", verification })
  const toSara = await invite(gino, orari.id, address("usr_sara"))
  // One to the address she had until then goes too: she may still read it.
  await invite(gino, orari.id, address("old"))
  staleIdentities.add("usr_sara")
  await lead.review.approve({ id: saraClaim.id, revision: saraClaim.revision })
  staleIdentities.delete("usr_sara")
  assert.deepEqual(await openOnOrari(), [toOther.id])
  await lead.owners.remove({ projectId: orari.id, sub: "usr_sara" })
  assert.equal(await reason(sara.invites.accept({ token: toSara.token })), "INVITE_NOT_FOUND")
  // An invitation left open to an owner's address (here, sent before their address was known) goes with the removal.
  await lead.owners.add({ projectId: orari.id, email: address("usr_tea") })
  const toTea = await invite(gino, orari.id, "tea@example.org")
  await DB.update(I)
    .set({ email: address("usr_tea") })
    .where(eq(I.id, toTea.id))
  await lead.owners.remove({ projectId: orari.id, sub: "usr_tea" })
  assert.equal(await reason(as("usr_tea").invites.accept({ token: toTea.token })), "INVITE_NOT_FOUND")
  // Also when the account took that address after the cached identities were read.
  await lead.owners.add({ projectId: orari.id, email: address("usr_nora") })
  const toNora = await invite(gino, orari.id, "nora@example.org")
  await DB.update(I)
    .set({ email: address("usr_nora") })
    .where(eq(I.id, toNora.id))
  const toOld = await invite(gino, orari.id, "old@example.org")
  await DB.update(I)
    .set({ email: address("old") })
    .where(eq(I.id, toOld.id))
  staleIdentities.add("usr_nora")
  await lead.owners.remove({ projectId: orari.id, sub: "usr_nora" })
  staleIdentities.delete("usr_nora")
  assert.equal(await reason(as("usr_nora").invites.accept({ token: toNora.token })), "INVITE_NOT_FOUND")
  // And the one to the address they had before, which they may still read.
  assert.equal(await reason(as("usr_nora").invites.accept({ token: toOld.token })), "INVITE_NOT_FOUND")
  // Without a directory the removal goes through all the same.
  await lead.owners.add({ projectId: orari.id, email: address("usr_zeno") })
  const toZeno = await invite(gino, orari.id, "zeno@example.org")
  await DB.update(I)
    .set({ email: address("usr_zeno") })
    .where(eq(I.id, toZeno.id))
  addressesDown = true
  await lead.owners.remove({ projectId: orari.id, sub: "usr_zeno" })
  addressesDown = false

  // --- An invitation still open after a removal takes the removed owner back only with the IT Lead's yes ---------------
  const zeno = as("usr_zeno")
  assert.deepEqual((await openOnOrari()).sort(), [toOther.id, toZeno.id].sort())
  const zenoLanding = await zeno.invitation({ token: toZeno.token })
  assert.deepEqual([zenoLanding.addressMatches, zenoLanding.removedOwner], [false, true])
  assert.equal(await reason(zeno.invites.accept({ token: toZeno.token })), "VERIFICATION_REQUIRED")
  const zenoClaim = (await zeno.invites.accept({ token: toZeno.token, verification })).request
  assert.ok(zenoClaim)
  assert.deepEqual(await ownersOfOrari(), ["usr_gino"])
  assert.equal((await lead.review.get({ id: zenoClaim.id })).invite?.removedOwner, true)
  // Also as the account theirs is merged into.
  await DB.transaction((tx) => applyProjectMerge(tx, { from: "usr_zeno", into: "usr_zeno2" }))
  assert.equal((await lead.review.get({ id: zenoClaim.id })).invite?.removedOwner, true)
  assert.deepEqual(
    (await DB.select({ removed: I.removedOwners }).from(I).where(eq(I.id, toOther.id)))[0]?.removed.toSorted(),
    ["usr_nora", "usr_rita", "usr_sara", "usr_tea", "usr_zeno2"]
  )
  await lead.review.reject({ id: zenoClaim.id, revision: zenoClaim.revision + 1, reason: "Non più." })
  // Anyone else invited before the removal comes in at once, and so does the removed owner when invited again.
  const [aule] = await DB.insert(SCHEMA.WEB.projects)
    .values({
      title: "Aule",
      slug: "aule",
      descriptionIt: "Aule",
      descriptionEn: "Aule",
      category: "news",
      order: 9,
      createdBySub: "usr_editor",
    })
    .returning()
  assert.ok(aule)
  await lead.owners.add({ projectId: aule.id, email: address("usr_gino") })
  await lead.owners.add({ projectId: aule.id, email: address("usr_ada") })
  const toPia = await invite(gino, aule.id, address("usr_pia"))
  await lead.owners.remove({ projectId: aule.id, sub: "usr_ada" })
  assert.equal((await as("usr_pia").invitation({ token: toPia.token })).addressMatches, true)
  assert.equal((await as("usr_pia").invites.accept({ token: toPia.token })).outcome, "owner")
  const toAda = await invite(gino, aule.id, address("usr_ada"))
  assert.equal((await as("usr_ada").invites.accept({ token: toAda.token })).outcome, "owner")
  assert.deepEqual(await ownersOfOrari(), ["usr_gino"])
  assert.deepEqual(await openOnOrari(), [toOther.id])
  // Whoever is invited takes the place held for them, also when the project is full: Gino, 7 more and 2 invitations.
  for (let n = 0; n < 7; n++) await lead.owners.add({ projectId: orari.id, email: address(`usr_o${n}`) })
  const vitoClaim = await as("usr_vito").claim({ projectId: orari.id, message: "Mio.", verification })
  await invite(gino, orari.id, address("usr_vito"))
  assert.equal(await reason(lead.owners.add({ projectId: orari.id, email: address("usr_wanda") })), "OWNER_LIMIT")
  await lead.review.approve({ id: vitoClaim.id, revision: vitoClaim.revision })
  assert.equal(await reason(lead.owners.add({ projectId: orari.id, email: address("usr_wanda") })), "OWNER_LIMIT")
  await gino.invites.revoke({ id: toOther.id })
  await invite(gino, orari.id, address("usr_wanda"))
  await lead.owners.add({ projectId: orari.id, email: address("usr_wanda") })
  assert.equal((await ownersOfOrari()).length, 10)
  assert.deepEqual(await openOnOrari(), [])

  // --- At most 20 invitations an account sends a day ---------------------------------------------------------------
  const sentToday = await DB.select({ count: sql<number>`count(*)::int` }).from(I).where(eq(I.invitedBy, "usr_alice"))
  const filler = 20 - (sentToday[0]?.count ?? 0)
  await DB.insert(I).values(
    Array.from({ length: filler }, (_, n) => ({
      id: randomUUID(),
      projectId: guida.id,
      email: `filler${n}@example.org`,
      tokenHash: randomUUID().replaceAll("-", "").padEnd(64, "0"),
      invitedBy: "usr_alice",
      expiresAt: new Date(Date.now() + 86_400_000),
      revokedAt: new Date(),
    }))
  )
  assert.equal(await reason(alice.invites.create({ projectId: bot.id, email: "nina@example.org" })), "INVITE_LIMIT")
  // Another owner of the same project still may.
  await invite(erin, bot.id, "nina@example.org")

  // --- The emails: sent while the invitation is open, canceled once it is not ----------------------------------------
  const sent: { to: string; subject: string; url: string; text: string }[] = []
  // At most 20 a run: until none is due.
  const deliver = () =>
    drainProjectMail(DB, {
      send: async (mail) => {
        // The decisions' emails (the claims approved above) are phase 5's.
        if (mail.kind === "invite")
          sent.push({ to: mail.to, subject: mail.subject, url: mail.action.url, text: mail.text })
      },
      addresses: async () => (sub) => address(sub),
    })
  for (let run = 0; run < 4; run++) await deliver()

  // Only Nina's invitation is still open: every other one was accepted, revoked or expired before it was sent.
  assert.deepEqual(
    sent.map((mail) => [mail.to, mail.subject]),
    [["nina@example.org", "Invito a gestire Bot"]]
  )
  assert.ok(sent[0]?.url.startsWith("https://admin.example.org/projects/invite?token="))
  assert.match(sent[0]?.text ?? "", /Nome usr_erin ti invita a gestire «Bot»/)
  const closed = (await DB.select().from(M)).map((row) => row.mail)
  assert.ok(closed.every((mail) => "result" in mail))
  assert.ok(
    closed
      .filter((mail) => mail.kind === "invite")
      .every((mail) => "result" in mail && mail.to === null && !("sealedAction" in mail))
  )

  // --- Never an invited address or a token in the outbox, the audit log or the logs ------------------------------------
  const invited = ["nuovo@example.org", "gina@example.org", "ivo@example.org", "kim@example.org", "nina@example.org"]
  const audit = JSON.stringify(await DB.select().from(SCHEMA.COMMON.auditEvents))
  const outbox = JSON.stringify(await DB.select().from(M))
  for (const secret of [...tokens, ...invited, address("usr_frank"), address("usr_dave")]) {
    assert.ok(!audit.includes(secret), `audit log names ${secret}`)
    assert.ok(!outbox.includes(secret), `outbox names ${secret}`)
    assert.ok(!logged.join("\n").includes(secret), `logs name ${secret}`)
  }
  // What the audit log keeps of an invitation: its project, by title.
  const events = await DB.select()
    .from(SCHEMA.COMMON.auditEvents)
    .where(eq(SCHEMA.COMMON.auditEvents.targetType, "web.project.invite"))
  assert.ok(
    events.length > 0 &&
      events.every((event) => ["Aule", "Bot", "Guida", "Mappe", "Orari"].includes(event.targetLabel ?? ""))
  )
  // A retried acceptance recorded nothing more.
  assert.equal(
    events.filter((event) => event.targetId === toDave.id && event.action.endsWith("invites.accept")).length,
    1
  )

  console.log(JSON.stringify({ checked: "project invites" }))
} finally {
  await closeBackend?.()
  await admin.unsafe(`DROP DATABASE ${database} WITH (FORCE)`)
  await admin.close()
}
