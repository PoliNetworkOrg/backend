import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import type { Actor } from "@polinetwork/auth-kit"
import { SQL } from "bun"
import { migratedDb } from "./migrated-db"

const port = process.env.SEED_TEST_DB_PORT
if (!port) throw new Error("Set SEED_TEST_DB_PORT to a disposable PostgreSQL server")
const database = `project_home_test_${process.pid}`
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
  const { eq } = await import("drizzle-orm")

  const contacts = createProjectSupportContactStore(DB)
  const service = createProjectPortalService({
    db: DB,
    dashboardUrl: "https://admin.example.org",
    identity: async (sub) => ({ name: `Nome ${sub}`, email: `${sub}@accounts.example.org` }),
    findAccount: async (email) => {
      const match = /^(usr_[a-z0-9]+)@accounts\.example\.org$/.exec(email.toLowerCase())
      return match ? { sub: match[1], name: `Nome ${match[1]}`, email } : null
    },
    contacts,
  })
  const router = createProjectPortalRouter(service, contacts)
  const context = (sub: string, permissions: string[] = []) => ({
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
  const as = (sub: string, permissions: string[] = []) => router.createCaller(context(sub, permissions))
  const alice = as("usr_alice")
  const bob = as("usr_bob")
  const carol = as("usr_carol")
  const lead = as("usr_lead", ["admin:access", "projects:review"])
  // The review permission without admin:access, and the website's editors, see no counters.
  const reviewOnly = as("usr_review", ["projects:review"])
  const editor = as("usr_editor", ["admin:access", "web:content:write"])

  type Home = Awaited<ReturnType<typeof alice.home>>
  /** The items as `kind projectId|requestId urgency`, in the Home's order. */
  const summary = (home: Home) =>
    home.items.map((item) => `${item.kind} ${item.projectId ?? "-"}|${item.requestId ?? "-"} ${item.urgency}`)
  const empty = { items: [], projects: [], counters: null }
  const verification = { method: "email" as const, email: "contatto@example.org" }

  const [bot, guida] = await DB.insert(SCHEMA.WEB.projects)
    .values(
      ["Bot", "Guida"].map((title, order) => ({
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
  assert.ok(bot && guida)

  // --- An account with no projects or requests: an empty Home; the IT Lead alone has counters ------------------
  assert.deepEqual(await alice.home(), empty)
  for (const caller of [reviewOnly, editor]) assert.deepEqual(await caller.home(), empty)
  assert.deepEqual(await lead.home(), { items: [], projects: [], counters: { claims: 0, creations: 0, changes: 0 } })

  // --- Claims ----------------------------------------------------------------------------------------------------
  const claim = await alice.claim({ projectId: bot.id, message: "Sono io.", verification })
  let home = await alice.home()
  assert.deepEqual(summary(home), [`request.submitted ${bot.id}|${claim.id} info`])
  assert.deepEqual(
    [home.items[0]?.requestKind, home.items[0]?.title, home.items[0]?.at],
    ["claim", "Bot", claim.submittedAt]
  )
  assert.deepEqual([home.projects, home.counters], [[], null])
  // Nobody else's request appears, not even on the project's own owners' Home or the IT Lead's.
  assert.deepEqual(await bob.home(), empty)
  assert.deepEqual(await lead.home(), { items: [], projects: [], counters: { claims: 1, creations: 0, changes: 0 } })

  const rejected = await lead.review.reject({ id: claim.id, revision: claim.revision, reason: "Non risulta." })
  home = await alice.home()
  const [decided] = await DB.select()
    .from(SCHEMA.WEB.projectRequests)
    .where(eq(SCHEMA.WEB.projectRequests.id, claim.id))
  assert.deepEqual(summary(home), [`request.rejected ${bot.id}|${claim.id} info`])
  assert.equal(home.items[0]?.at, decided?.decidedAt?.toISOString())
  assert.equal(rejected.status, "rejected")
  assert.equal((await lead.home()).counters?.claims, 0)

  // Claimed again: the rejection is old news, only the new claim shows; once approved, the project instead.
  const again = await alice.claim({ projectId: bot.id, message: "Ora sì.", verification })
  assert.deepEqual(summary(await alice.home()), [`request.submitted ${bot.id}|${again.id} info`])
  await lead.review.approve({ id: again.id, revision: again.revision })
  home = await alice.home()
  assert.deepEqual(home.items, [])
  assert.deepEqual(
    home.projects.map((p) => [p.id, p.title, p.slug, p.change]),
    [[bot.id, "Bot", "bot", null]]
  )
  assert.ok(home.projects.every((p) => !("category" in p) && !("order" in p)))
  // A withdrawn claim leaves nothing behind.
  const withdrawn = await bob.claim({ projectId: guida.id, message: "Mio.", verification })
  await bob.withdraw({ id: withdrawn.id, revision: withdrawn.revision })
  assert.deepEqual(await bob.home(), empty)
  // Only an account's last claim on a project counts: rejected again it replaces the first, withdrawn it leaves nothing.
  const lost = []
  for (const message of ["Mio.", "Ancora."]) {
    const attempt = await bob.claim({ projectId: guida.id, message, verification })
    await lead.review.reject({ id: attempt.id, revision: attempt.revision, reason: "No." })
    lost.push(attempt.id)
    assert.deepEqual(summary(await bob.home()), [`request.rejected ${guida.id}|${attempt.id} info`])
  }
  const givenUp = await bob.claim({ projectId: guida.id, message: "Mio, forse.", verification })
  await bob.withdraw({ id: givenUp.id, revision: givenUp.revision })
  assert.deepEqual(await bob.home(), empty)
  assert.deepEqual((await bob.request({ id: lost[1] })).status, "rejected")

  // The accounts' claims on one project, the newer closed by their merge: the one that stayed, once rejected, still shows.
  const { applyProjectMerge } = await import("@/projects/merge")
  const [mappa] = await DB.insert(SCHEMA.WEB.projects)
    .values({
      title: "Mappa",
      slug: "mappa",
      descriptionIt: "Mappa",
      descriptionEn: "Map",
      category: "news",
      order: 9,
      createdBySub: "usr_editor",
    })
    .returning()
  assert.ok(mappa)
  const nina = as("usr_nina")
  const stayed = await nina.claim({ projectId: mappa.id, message: "Mia.", verification })
  await as("usr_old").claim({ projectId: mappa.id, message: "Mia.", verification })
  const merged = await DB.transaction((tx) => applyProjectMerge(tx, { from: "usr_old", into: "usr_nina" }))
  assert.equal(merged.closedClaims, 1)
  await lead.review.reject({ id: stayed.id, revision: stayed.revision, reason: "No." })
  assert.deepEqual(summary(await nina.home()), [`request.rejected ${mappa.id}|${stayed.id} info`])
  // The project deleted, the rejection goes with it.
  await DB.delete(SCHEMA.WEB.projects).where(eq(SCHEMA.WEB.projects.id, mappa.id))
  assert.deepEqual(await nina.home(), empty)

  // --- New projects --------------------------------------------------------------------------------------------
  const content = {
    title: "Orari",
    descriptionIt: "Gli orari",
    descriptionEn: "Timetables",
    link: null,
    logo: null,
    resources: [],
  }
  const creationId = randomUUID()
  const draft = await carol.saveCreation({ id: creationId, content, message: "" })
  home = await carol.home()
  assert.deepEqual(summary(home), [`creation.draft -|${creationId} todo`])
  assert.deepEqual([home.items[0]?.requestKind, home.items[0]?.title], ["creation", "Orari"])
  // A draft is not waiting for the IT Lead: it counts nowhere and nobody else sees it.
  assert.equal((await lead.home()).counters?.creations, 0)
  assert.deepEqual(await bob.home(), empty)
  const ready = await carol.saveCreation({
    id: creationId,
    content,
    message: "L'ho scritto io.",
    verification,
    revision: draft.revision,
  })
  const sent = await carol.submit({ id: creationId, revision: ready.revision })
  assert.deepEqual(summary(await carol.home()), [`request.submitted -|${creationId} info`])
  assert.equal((await lead.home()).counters?.creations, 1)
  await lead.review.reject({ id: creationId, revision: sent.revision, reason: "Esiste già altrove." })
  home = await carol.home()
  assert.deepEqual(summary(home), [`request.rejected -|${creationId} info`])
  assert.equal(home.items[0]?.title, "Orari")
  // A rejection leaves the Home after 30 days.
  await DB.update(SCHEMA.WEB.projectRequests)
    .set({ decidedAt: new Date(Date.now() - 31 * 86_400_000) })
    .where(eq(SCHEMA.WEB.projectRequests.id, creationId))
  assert.deepEqual(await carol.home(), empty)

  // An approved new project is one of the requester's projects, with nothing left to follow.
  const approvedId = randomUUID()
  const approvedDraft = await carol.saveCreation({
    id: approvedId,
    content: { ...content, title: "Mappe" },
    message: "Mie.",
    verification,
  })
  const approvedSent = await carol.submit({ id: approvedId, revision: approvedDraft.revision })
  await lead.review.approve({ id: approvedId, revision: approvedSent.revision })
  home = await carol.home()
  assert.deepEqual(home.items, [])
  assert.deepEqual(
    home.projects.map((p) => [p.title, p.change]),
    [["Mappe", null]]
  )

  // --- Change proposals, shared by every owner ------------------------------------------------------------------
  await lead.owners.add({ projectId: bot.id, email: "usr_bob@accounts.example.org" })
  const change = await alice.saveChange({ projectId: bot.id, content: { ...content, title: "Bot 2" } })
  for (const owner of [alice, bob]) {
    home = await owner.home()
    assert.deepEqual(summary(home), [`change.draft ${bot.id}|${change.id} todo`])
    assert.deepEqual([home.items[0]?.requestKind, home.items[0]?.title], ["change", "Bot"])
    assert.deepEqual(home.projects.find((p) => p.id === bot.id)?.change, {
      id: change.id,
      state: "draft",
      revision: change.revision,
      at: change.updatedAt,
    })
  }
  // A proposal belongs to the project: not to anyone who doesn't own it, nor to the IT Lead's own Home.
  assert.deepEqual(await carol.home().then((h) => h.items), [])
  assert.deepEqual((await lead.home()).items, [])

  const changeSent = await bob.submit({ id: change.id, revision: change.revision })
  for (const owner of [alice, bob]) {
    home = await owner.home()
    assert.deepEqual(summary(home), [`change.submitted ${bot.id}|${change.id} info`])
    assert.equal(home.projects.find((p) => p.id === bot.id)?.change?.state, "submitted")
  }
  assert.deepEqual((await lead.home()).counters, { claims: 0, creations: 0, changes: 1 })

  // Rejected, the change is a draft again with the reason: it stays rejected while the owners fix it.
  const changeRejected = await lead.review.reject({ id: change.id, revision: changeSent.revision, reason: "Troppo." })
  assert.equal(changeRejected.status, "draft")
  for (const owner of [alice, bob]) {
    home = await owner.home()
    assert.deepEqual(summary(home), [`change.rejected ${bot.id}|${change.id} action`])
    assert.equal(home.projects.find((p) => p.id === bot.id)?.change?.state, "rejected")
  }
  const fixed = await alice.saveChange({
    projectId: bot.id,
    content: { ...content, title: "Bot due" },
    revision: changeRejected.revision,
  })
  assert.equal((await bob.home()).projects.find((p) => p.id === bot.id)?.change?.state, "rejected")
  assert.deepEqual((await lead.home()).counters, { claims: 0, creations: 0, changes: 0 })
  // Sent again and taken back from the queue, it is a plain draft.
  const resent = await alice.submit({ id: change.id, revision: fixed.revision })
  await alice.withdraw({ id: change.id, revision: resent.revision })
  assert.deepEqual(summary(await bob.home()), [`change.draft ${bot.id}|${change.id} todo`])

  // --- Order: what waits on the viewer, then what is theirs to finish, then the rest, newest first ---------------
  const rejectAgain = await alice.request({ id: change.id })
  const resent2 = await alice.submit({ id: change.id, revision: rejectAgain.revision })
  await lead.review.reject({ id: change.id, revision: resent2.revision, reason: "Ancora troppo." })
  const later = randomUUID()
  await alice.saveCreation({ id: later, content: { ...content, title: "Aule" }, message: "" })
  const guidaClaim = await alice.claim({ projectId: guida.id, message: "Anche questa.", verification })
  home = await alice.home()
  assert.deepEqual(summary(home), [
    `change.rejected ${bot.id}|${change.id} action`,
    `creation.draft -|${later} todo`,
    `request.submitted ${guida.id}|${guidaClaim.id} info`,
  ])
  // Bob shares the proposal, never Alice's own requests.
  assert.deepEqual(summary(await bob.home()), [`change.rejected ${bot.id}|${change.id} action`])
  assert.deepEqual((await lead.home()).counters, { claims: 1, creations: 0, changes: 0 })

  // An owner who leaves no longer follows the project's proposal.
  await bob.leave({ projectId: bot.id })
  assert.deepEqual(await bob.home(), empty)

  console.log(JSON.stringify({ checked: "project home" }))
} finally {
  await closeBackend?.()
  await admin.unsafe(`DROP DATABASE ${database} WITH (FORCE)`)
  await admin.close()
}
