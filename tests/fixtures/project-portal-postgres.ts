import assert from "node:assert/strict"
import type { Actor } from "@polinetwork/auth-kit"
import { SQL } from "bun"
import { eq, sql } from "drizzle-orm"
import { migratedDb } from "./migrated-db"

const port = process.env.SEED_TEST_DB_PORT
if (!port) throw new Error("Set SEED_TEST_DB_PORT to a disposable PostgreSQL server")
// The parent test names the database, so it can drop it when this process is killed before `finally` runs.
const database = process.env.PROJECT_PORTAL_TEST_DB ?? `project_portal_test_${process.pid}`
if (!/^[a-z0-9_]+$/.test(database)) throw new Error("PROJECT_PORTAL_TEST_DB must be a plain identifier")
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
  const { lockAccountMerge } = await import("@/idp/account-merge-lock")
  const { default: projectsRouter } = await import("@/routers/web/projects")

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
  // Edits the website's projects directly, and decides nothing.
  const editor = as("usr_editor", ["admin:access", "web:content:write"])
  const lead = as("usr_lead", ["admin:access", "projects:review"])
  const editorProjects = projectsRouter.createCaller(context("usr_editor", ["admin:access", "web:content:write"]))

  /** The reason a call failed with (`error.data.reason`), or its tRPC code when it gives none. */
  async function reason(call: Promise<unknown>) {
    try {
      await call
    } catch (error) {
      const failure = error as { code?: string; cause?: { reason?: string } }
      return failure.cause?.reason ?? failure.code
    }
    assert.fail("expected the call to fail")
  }

  const [bot, app, full] = await DB.insert(SCHEMA.WEB.projects)
    .values(
      ["Bot", "App", "Full"].map((title, order) => ({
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

  // The directory: every project, by title, without its category or order; nobody owns one yet.
  const directory = await alice.directory()
  assert.deepEqual(
    directory.map((p) => p.title),
    ["App", "Bot", "Full"]
  )
  for (const entry of directory) {
    assert.ok(!("category" in entry) && !("order" in entry))
    assert.deepEqual([entry.hasOwners, entry.mine, entry.openClaim], [false, false, null])
  }
  const botDetail = await alice.get({ projectId: bot.id })
  assert.ok(!("category" in botDetail) && !("order" in botDetail))
  assert.equal(await reason(alice.get({ projectId: 999_999 })), "PROJECT_NOT_FOUND")

  // A claim needs a verification, and a message naming one of the projects' current Recapiti.
  const phone = "+39 333 123 4567"
  assert.equal(
    await reason(alice.claim({ projectId: bot.id, message: "Sono io." } as never)),
    "BAD_REQUEST",
    "claim without verification"
  )
  const byMessage = (to: string) =>
    alice.claim({
      projectId: bot.id,
      message: "Ho scritto.",
      verification: { method: "message", channel: "email", to },
    })
  assert.equal(await reason(byMessage("progetti@example.org")), "UNLISTED_CONTACT")
  // Only the IT Lead sets them.
  const recapiti = { emails: ["progetti@example.org"], whatsapp: ["+39 300 000 0000"] }
  for (const caller of [alice, editor])
    assert.equal(await reason(caller.review.setSupportContacts(recapiti)), "FORBIDDEN")
  assert.deepEqual(await lead.review.setSupportContacts(recapiti), recapiti)
  assert.deepEqual(await bob.supportContacts(), recapiti)
  const byWhatsapp = await bob.claim({
    projectId: full.id,
    message: "Ho scritto su WhatsApp.",
    verification: { method: "message", channel: "whatsapp", to: "+393000000000" },
  })
  assert.equal(byWhatsapp.status, "submitted")
  // Digits alone are not the number: text around them is refused, not stripped.
  assert.equal(
    await reason(
      bob.claim({
        projectId: bot.id,
        message: "Ho scritto.",
        verification: { method: "message", channel: "whatsapp", to: "ufficio +39 300 000 0000" },
      })
    ),
    "UNLISTED_CONTACT"
  )
  await lead.review.setSupportContacts({ emails: ["nuovo@example.org"], whatsapp: [] })
  assert.equal(await reason(byMessage("progetti@example.org")), "UNLISTED_CONTACT")
  await bob.withdraw({ id: byWhatsapp.id, revision: byWhatsapp.revision })

  // Alice claims the bot, once.
  const claim = await alice.claim({
    projectId: bot.id,
    message: "Sono la manutentrice del bot.",
    verification: { method: "phone", phone },
  })
  assert.deepEqual(
    [claim.kind, claim.status, claim.projectId, claim.projectTitle],
    ["claim", "submitted", bot.id, "Bot"]
  )
  assert.deepEqual(claim.verification, { method: "phone", phone })
  assert.equal(
    await reason(alice.claim({ projectId: bot.id, message: "Ancora.", verification: { method: "phone", phone } })),
    "CLAIM_OPEN"
  )
  assert.deepEqual((await alice.directory()).find((p) => p.id === bot.id)?.openClaim, { id: claim.id, revision: 0 })
  assert.deepEqual((await alice.request({ id: claim.id })).verification, { method: "phone", phone })

  // Her contact details reach nobody else: another account, the owners' views and the queue without `get`.
  assert.equal(await reason(bob.request({ id: claim.id })), "REQUEST_NOT_FOUND")
  const leaks = (value: unknown) => {
    const text = JSON.stringify(value)
    return text.includes(phone) || text.includes(phone.replaceAll(" ", ""))
  }
  const bobDirectory = await bob.directory()
  const bobDetail = await bob.get({ projectId: bot.id })
  const othersViews = [bobDirectory, bobDetail, await bob.mine()]
  assert.ok(!leaks(othersViews) && !JSON.stringify(othersViews).includes("usr_alice"))
  assert.ok(bobDirectory.every((entry) => !("verification" in entry)) && !("verification" in bobDetail))
  const queue = await lead.review.list()
  assert.ok(!leaks(queue))
  assert.ok(queue.every((entry) => !("verification" in entry)))
  assert.deepEqual(
    queue.filter((q) => q.status === "submitted").map((q) => q.id),
    [claim.id]
  )
  const reviewed = await lead.review.get({ id: claim.id })
  assert.deepEqual(reviewed.verification, { method: "phone", phone })
  assert.deepEqual(reviewed.requester, {
    sub: "usr_alice",
    name: "Nome usr_alice",
    email: "usr_alice@accounts.example.org",
  })
  assert.equal(await lead.review.pendingCount(), 1)

  // Neither an account without permissions nor one with only web:content:write reviews or manages owners.
  for (const caller of [bob, editor]) {
    for (const call of [
      () => caller.review.list(),
      () => caller.review.get({ id: claim.id }),
      () => caller.review.approve({ id: claim.id, revision: 0 }),
      () => caller.review.reject({ id: claim.id, revision: 0, reason: "No" }),
      () => caller.review.pendingCount(),
      () => caller.owners.list({ projectId: bot.id }),
      () => caller.owners.add({ projectId: bot.id, email: "usr_bob@accounts.example.org" }),
      () => caller.owners.remove({ projectId: bot.id, sub: "usr_alice" }),
    ])
      assert.equal(await reason(call()), "FORBIDDEN")
  }

  // A stale revision, then the approval, then a second decision.
  assert.equal(await reason(lead.review.approve({ id: claim.id, revision: 1 })), "STALE_REVISION")
  assert.deepEqual(await lead.review.approve({ id: claim.id, revision: 0 }), {
    id: claim.id,
    status: "approved",
    revision: 1,
  })
  assert.equal(await reason(lead.review.approve({ id: claim.id, revision: 1 })), "REQUEST_DECIDED")
  assert.equal(await reason(lead.review.reject({ id: claim.id, revision: 1, reason: "No" })), "REQUEST_DECIDED")
  assert.equal(await reason(alice.withdraw({ id: claim.id, revision: 1 })), "REQUEST_DECIDED")
  assert.equal(await lead.review.pendingCount(), 0)

  // The same session sees its new project: ownership is a row, read on every call.
  const mine = await alice.mine()
  assert.deepEqual(
    mine.projects.map((p) => [p.id, p.source]),
    [[bot.id, "claim"]]
  )
  assert.equal(mine.requests.find((r) => r.id === claim.id)?.status, "approved")
  const owned = await alice.get({ projectId: bot.id })
  assert.equal(owned.mine, true)
  assert.deepEqual(
    owned.owners?.map((o) => [o.sub, o.name, o.source]),
    [["usr_alice", "Nome usr_alice", "claim"]]
  )
  const seen = await bob.get({ projectId: bot.id })
  assert.deepEqual([seen.hasOwners, seen.mine, seen.owners], [true, false, null])
  assert.equal((await lead.get({ projectId: bot.id })).owners?.length, 1)
  assert.equal((await bob.directory()).find((p) => p.id === bot.id)?.hasOwners, true)
  assert.equal(
    await reason(alice.claim({ projectId: bot.id, message: "Di nuovo.", verification: { method: "phone", phone } })),
    "ALREADY_OWNER"
  )

  // Withdrawing a claim: only its requester, at its revision; then it may claim again, and be rejected.
  const bobClaim = await bob.claim({
    projectId: app.id,
    message: "L'ho scritta io.",
    verification: { method: "email", email: "bob@example.org" },
  })
  assert.equal(await reason(bob.withdraw({ id: bobClaim.id, revision: 3 })), "STALE_REVISION")
  assert.equal(await reason(alice.withdraw({ id: bobClaim.id, revision: 0 })), "REQUEST_NOT_FOUND")
  assert.equal((await bob.withdraw({ id: bobClaim.id, revision: 0 })).status, "withdrawn")
  // Its contact details go at once, for its requester and the IT Lead alike.
  assert.equal((await bob.request({ id: bobClaim.id })).verification, null)
  assert.equal((await lead.review.get({ id: bobClaim.id })).verification, null)
  assert.equal(await reason(bob.withdraw({ id: bobClaim.id, revision: 1 })), "REQUEST_DECIDED")
  const again = await bob.claim({
    projectId: app.id,
    message: "Riprovo.",
    verification: { method: "email", email: "bob@example.org" },
  })
  await lead.review.reject({ id: again.id, revision: 0, reason: "Non risulta dal repository." })
  const rejected = await bob.request({ id: again.id })
  assert.deepEqual([rejected.status, rejected.decisionReason], ["rejected", "Non risulta dal repository."])

  // Owners the IT Lead adds by address, up to ten; a waiting claim of the added account is approved with it.
  assert.equal(await reason(lead.owners.add({ projectId: full.id, email: "nobody@example.org" })), "ACCOUNT_NOT_FOUND")
  const carolClaim = await carol.claim({
    projectId: full.id,
    message: "Collaboro al progetto.",
    verification: { method: "email", email: "carol@example.org" },
  })
  await lead.owners.add({ projectId: full.id, email: "USR_CAROL@accounts.example.org" })
  assert.equal((await carol.request({ id: carolClaim.id })).status, "approved")
  assert.equal(
    await reason(lead.owners.add({ projectId: full.id, email: "usr_carol@accounts.example.org" })),
    "ALREADY_OWNER"
  )
  for (let i = 1; i <= 7; i++) await lead.owners.add({ projectId: full.id, email: `usr_u${i}@accounts.example.org` })
  assert.equal((await lead.owners.list({ projectId: full.id })).length, 8)
  // Two claims, room for one more owner after the IT Lead adds a ninth: approved together, only one gets in.
  const claimFor = (sub: string) =>
    as(sub).claim({
      projectId: full.id,
      message: "Anche io.",
      verification: { method: "email", email: "x@example.org" },
    })
  const [first, second, third] = await Promise.all(["usr_c1", "usr_c2", "usr_c3"].map(claimFor))
  await lead.owners.add({ projectId: full.id, email: "usr_u8@accounts.example.org" })
  const decisions = await Promise.allSettled(
    [first, second].map((q) => lead.review.approve({ id: q.id, revision: q.revision }))
  )
  assert.deepEqual(decisions.map((d) => d.status).sort(), ["fulfilled", "rejected"])
  const refused = decisions.find((d) => d.status === "rejected") as PromiseRejectedResult
  assert.equal(refused.reason.cause?.reason, "OWNER_LIMIT")
  assert.equal((await lead.owners.list({ projectId: full.id })).length, 10)
  assert.equal(await reason(lead.review.approve({ id: third.id, revision: 0 })), "OWNER_LIMIT")
  assert.equal(
    await reason(lead.owners.add({ projectId: full.id, email: "usr_u9@accounts.example.org" })),
    "OWNER_LIMIT"
  )
  assert.equal(await reason(claimFor("usr_c4")), "OWNER_LIMIT")
  // The IT Lead removes an owner; removing it again finds none.
  await lead.owners.remove({ projectId: full.id, sub: "usr_u1" })
  assert.equal(await reason(lead.owners.remove({ projectId: full.id, sub: "usr_u1" })), "NOT_OWNER")
  assert.equal((await lead.owners.list({ projectId: full.id })).length, 9)

  // The last owner may leave, at once.
  assert.deepEqual(await alice.leave({ projectId: bot.id }), { projectId: bot.id })
  assert.deepEqual((await alice.mine()).projects, [])
  assert.equal((await alice.directory()).find((p) => p.id === bot.id)?.hasOwners, false)
  assert.equal(await reason(alice.leave({ projectId: bot.id })), "NOT_OWNER")
  assert.equal(await reason(bob.leave({ projectId: bot.id })), "NOT_OWNER")

  // Deleting a project closes its open requests in the same transaction; decided ones stay as they were.
  const open = await carol.claim({
    projectId: app.id,
    message: "La gestisco io.",
    verification: { method: "phone", phone },
  })
  // Behind an account merge, a deletion waits before it locks the project, as every portal write.
  let deleting: ReturnType<typeof editorProjects.deleteProject> | undefined
  await DB.transaction(async (tx) => {
    await lockAccountMerge(tx)
    deleting = editorProjects.deleteProject({ id: app.id })
    for (let n = 0; ; n++) {
      const [{ waiting }] = (await tx.execute(
        sql`select count(*)::int as waiting from pg_locks where locktype = 'advisory' and not granted
          and database = (select oid from pg_database where datname = current_database())`
      )) as unknown as { waiting: number }[]
      if (waiting) break
      assert.ok(n < 200, "the deletion never waited for the merge")
      await Bun.sleep(10)
    }
    await tx
      .select({ id: SCHEMA.WEB.projects.id })
      .from(SCHEMA.WEB.projects)
      .where(eq(SCHEMA.WEB.projects.id, app.id))
      .for("update", { noWait: true })
  })
  assert.deepEqual(await deleting, { error: null })
  const closed = await carol.request({ id: open.id })
  assert.deepEqual([closed.status, closed.projectId, closed.revision], ["closed", null, 1])
  assert.ok(closed.decisionReason)
  assert.equal(closed.verification, null)
  // A decided request keeps its outcome, but losing its project is a change: its revision rises.
  const afterDeletion = await bob.request({ id: again.id })
  assert.deepEqual(
    [afterDeletion.status, afterDeletion.projectId, afterDeletion.revision],
    ["rejected", null, rejected.revision + 1]
  )
  assert.ok(!(await carol.directory()).some((p) => p.id === app.id))
  assert.equal(await reason(lead.review.approve({ id: open.id, revision: 1 })), "REQUEST_DECIDED")
  assert.equal(await reason(carol.get({ projectId: app.id })), "PROJECT_NOT_FOUND")

  // The audit log names each request and owner, and keeps no message, phone number or address.
  const events = await DB.select().from(SCHEMA.COMMON.auditEvents)
  const recorded = JSON.stringify(events)
  for (const secret of [phone, "bob@example.org", "carol@example.org", "accounts.example.org", "manutentrice"])
    assert.ok(!recorded.includes(secret), secret)
  const claimEvent = events.find((e) => e.action === "claim" && e.targetId === claim.id)
  assert.deepEqual(claimEvent?.input, { projectId: bot.id })
  assert.equal(claimEvent?.targetType, "web.project.request")
  assert.deepEqual(claimEvent?.after, {
    kind: "claim",
    status: "submitted",
    projectId: bot.id,
    revision: 0,
    verification: "phone",
  })
  const approval = events.filter(
    (e) => e.targetId === claim.id && e.action === "review.approve" && e.outcome === "success"
  )
  assert.equal(approval.length, 1)
  assert.ok(events.some((e) => e.action === "web.projectPortal.owners.add" && e.targetId === `${bot.id}:usr_alice`))
  assert.ok(events.some((e) => e.action === "leave" && e.targetType === "web.project.owner"))
  assert.ok(
    events.some(
      (e) => e.action === "web.projectPortal.close" && e.targetType === "web.project.request" && e.targetId === open.id
    )
  )
  assert.ok(events.some((e) => e.action === "owners.add" && e.targetId === `${full.id}:usr_carol`))
  assert.ok(events.some((e) => e.action === "web.projectPortal.review.approve" && e.targetId === carolClaim.id))
  console.log(JSON.stringify({ checked: "project portal" }))
} finally {
  await closeBackend?.()
  await admin.unsafe(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`)
  await admin.close()
}
