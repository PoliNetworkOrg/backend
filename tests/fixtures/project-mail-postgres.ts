import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import type { Actor } from "@polinetwork/auth-kit"
import { SQL } from "bun"
import { migratedDb } from "./migrated-db"

const port = process.env.SEED_TEST_DB_PORT
if (!port) throw new Error("Set SEED_TEST_DB_PORT to a disposable PostgreSQL server")
const database = `project_mail_test_${process.pid}`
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
  const { drainProjectMail } = await import("@/projects/mail-outbox")
  const { logger } = await import("@/logger")
  const { eq, sql } = await import("drizzle-orm")

  // Every log line the outbox writes, to show that none names a recipient.
  const logged: string[] = []
  for (const level of ["trace", "debug", "info", "warn", "error", "fatal"] as const)
    Object.assign(logger, { [level]: (...args: unknown[]) => logged.push(JSON.stringify(args)) })

  const ADDRESS = "@accounts.example.org"
  const contacts = createProjectSupportContactStore(DB)
  const service = createProjectPortalService({
    db: DB,
    dashboardUrl: "https://admin.example.org/",
    identity: async (sub) => ({ name: `Nome ${sub}`, email: `${sub}${ADDRESS}` }),
    findAccount: async (email) => {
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
  const carol = as("usr_carol")
  const dave = as("usr_dave")
  const erin = as("usr_erin")
  const lead = as("usr_lead", ["admin:access", "projects:review"])

  async function reason(call: Promise<unknown>) {
    try {
      await call
    } catch (error) {
      const failure = error as { code?: string; cause?: { reason?: string } }
      return failure.cause?.reason ?? failure.code
    }
    assert.fail("expected the call to fail")
  }
  const T = SCHEMA.WEB.projectMail
  // One decision's emails share a time: then by recipient, so that they compare in a fixed order.
  const rows = () => DB.select().from(T).orderBy(T.createdAt, sql`${T.mail}->'to'->>'sub'`, T.id)
  const queued = async () => (await rows()).map((row) => row.mail)
  /** The open emails queued since `count`, as [recipient, outcome, subject]. */
  const since = async (count: number) =>
    (await queued()).slice(count).map((mail) => {
      assert.ok(!("result" in mail) && mail.kind === "decision")
      return { to: mail.to, outcome: mail.outcome, subject: mail.subject, url: mail.action.url, text: mail.text }
    })

  const [bot, guida] = await DB.insert(SCHEMA.WEB.projects)
    .values([
      {
        title: "Bot",
        slug: "bot",
        descriptionIt: "Il bot",
        descriptionEn: "The bot",
        category: "news" as const,
        order: 1,
        createdBySub: "usr_editor",
      },
      {
        title: "Guida",
        slug: "guida",
        descriptionIt: "La guida",
        descriptionEn: "The guide",
        category: "general" as const,
        order: 2,
        createdBySub: "usr_editor",
      },
    ])
    .returning()
  const verification = { method: "email" as const, email: "contatto@example.org" }

  // --- Queued with the decision, and not without it ---------------------------------------------------------------
  const claim = await alice.claim({ projectId: bot.id, message: "Lo gestisco io.", verification })
  // Asking, withdrawing and a refused decision send nothing.
  const withdrawn = await carol.claim({ projectId: guida.id, message: "Forse.", verification })
  await carol.withdraw({ id: withdrawn.id, revision: withdrawn.revision })
  assert.equal(await reason(lead.review.approve({ id: claim.id, revision: claim.revision + 1 })), "STALE_REVISION")
  assert.equal(await reason(alice.review.approve({ id: claim.id, revision: claim.revision })), "FORBIDDEN")
  assert.equal((await rows()).length, 0)

  await lead.review.approve({ id: claim.id, revision: claim.revision })
  assert.deepEqual(await since(0), [
    {
      to: { sub: "usr_alice" },
      outcome: "approved",
      subject: "Richiesta approvata — Bot",
      url: `https://admin.example.org/dashboard/projects/${bot.id}`,
      text:
        "L’IT Lead di PoliNetwork ha approvato la tua richiesta di gestire «Bot».\n" +
        "Ora sei tra gli owner del progetto: puoi proporre modifiche e seguirlo dal portale Progetti con questo account.",
    },
  ])
  // A decision already taken sends nothing more.
  assert.equal(
    await reason(lead.review.reject({ id: claim.id, revision: claim.revision + 1, reason: "No" })),
    "REQUEST_DECIDED"
  )
  assert.equal((await rows()).length, 1)

  const bobClaim = await bob.claim({ projectId: bot.id, message: "Anche io.", verification })
  await lead.review.reject({ id: bobClaim.id, revision: bobClaim.revision, reason: "Non risulta." })
  const [rejected] = await since(1)
  assert.deepEqual(
    [rejected.to, rejected.outcome, rejected.url],
    [{ sub: "usr_bob" }, "rejected", "https://admin.example.org/dashboard/projects?view=requests"]
  )
  // The reason is read in the portal, never carried by the email.
  assert.ok(!rejected.text.includes("Non risulta"))

  // The IT Lead adds owners without a claim: no email. Adding one whose claim is waiting approves it, and says so.
  await lead.owners.add({ projectId: bot.id, email: `usr_carol${ADDRESS}` })
  await lead.owners.add({ projectId: bot.id, email: `usr_lead${ADDRESS}` })
  assert.equal((await rows()).length, 2)
  const erinClaim = await erin.claim({ projectId: guida.id, message: "Mia.", verification })
  await lead.owners.add({ projectId: guida.id, email: `usr_erin${ADDRESS}` })
  assert.deepEqual(
    (await since(2)).map((m) => [m.to, m.outcome, m.subject]),
    [[{ sub: "usr_erin" }, "approved", "Richiesta approvata — Guida"]]
  )
  assert.equal((await erin.request({ id: erinClaim.id })).status, "approved")

  // A change: its sender, and every other owner while they own the project. Never the IT Lead who decided.
  const change = await alice.saveChange({
    projectId: bot.id,
    content: {
      title: "Bot PoliNetwork",
      descriptionIt: "Il bot",
      descriptionEn: "The bot",
      link: null,
      logo: null,
      resources: [],
    },
  })
  const sent = await alice.submit({ id: change.id, revision: change.revision })
  await lead.review.reject({ id: change.id, revision: sent.revision, reason: "Il titolo resta." })
  assert.deepEqual(
    (await since(3)).map((m) => [m.to, m.outcome, m.subject]),
    [
      [{ sub: "usr_alice", ownerOf: bot.id }, "rejected", "Richiesta respinta — Bot"],
      [{ sub: "usr_carol", ownerOf: bot.id }, "rejected", "Richiesta respinta — Bot"],
    ]
  )
  const draft = await alice.request({ id: change.id })
  const again = await carol.submit({ id: change.id, revision: draft.revision })
  await lead.review.approve({ id: change.id, revision: again.revision })
  const approvedChange = await since(5)
  assert.deepEqual(
    approvedChange.map((m) => [m.to, m.outcome, m.subject]),
    [
      [{ sub: "usr_alice", ownerOf: bot.id }, "approved", "Richiesta approvata — Bot PoliNetwork"],
      [{ sub: "usr_carol" }, "approved", "Richiesta approvata — Bot PoliNetwork"],
    ]
  )
  assert.match(approvedChange[0].text, /un progetto che gestisci/)
  assert.match(approvedChange[1].text, /le modifiche che hai proposto a «Bot PoliNetwork»/)

  // New projects: rejected, a duplicate, and an approval that fails on its slug (nothing queued) then succeeds.
  const content = {
    title: "Orari",
    descriptionIt: "Orari",
    descriptionEn: "Timetables",
    link: null,
    logo: null,
    resources: [],
  }
  const proposal = async (title: string) => {
    const id = randomUUID()
    const saved = await dave.saveCreation({ id, content: { ...content, title }, message: "Nostro.", verification })
    return dave.submit({ id, revision: saved.revision })
  }
  const first = await proposal("Orari")
  await lead.review.reject({ id: first.id, revision: first.revision, reason: "No." })
  const duplicate = await proposal("Bot di PoliNetwork")
  await lead.review.markDuplicate({ id: duplicate.id, revision: duplicate.revision, projectId: bot.id })
  const created = await proposal("Mappa")
  assert.equal(
    await reason(lead.review.approve({ id: created.id, revision: created.revision, slug: "guida" })),
    "DUPLICATE_SLUG"
  )
  assert.equal((await rows()).length, 9)
  await lead.review.approve({ id: created.id, revision: created.revision })
  const [mappa] = await DB.select().from(SCHEMA.WEB.projects).where(eq(SCHEMA.WEB.projects.slug, "mappa"))
  const creations = await since(7)
  assert.deepEqual(
    creations.map((m) => [m.to, m.outcome, m.subject, m.url]),
    [
      [
        { sub: "usr_dave" },
        "rejected",
        "Richiesta respinta — Orari",
        "https://admin.example.org/dashboard/projects?view=requests",
      ],
      [
        { sub: "usr_dave" },
        "update",
        "Aggiornamento richiesta — Bot PoliNetwork",
        `https://admin.example.org/dashboard/projects/${bot.id}`,
      ],
      [
        { sub: "usr_dave" },
        "approved",
        "Richiesta approvata — Mappa",
        `https://admin.example.org/dashboard/projects/${mappa.id}`,
      ],
    ]
  )
  assert.match(creations[1].text, /è diventata una richiesta di gestire il progetto esistente/)

  // No address anywhere in the outbox or the audit log.
  assert.ok(!JSON.stringify(await rows()).includes(ADDRESS))
  assert.ok(!JSON.stringify(await DB.select().from(SCHEMA.COMMON.auditEvents)).includes(ADDRESS))

  // --- Delivery ---------------------------------------------------------------------------------------------------
  // Carol leaves Bot: her copy as an owner is canceled. Erin's account has no address: canceled too.
  await carol.leave({ projectId: bot.id })
  const delivered: { to: string; subject: string; id: string }[] = []
  let failNext = true
  const send = async (mail: { id: string; to: string; subject: string }) => {
    if (failNext && mail.to === `usr_alice${ADDRESS}`) {
      failNext = false
      throw new Error(`Graph refused the message to ${mail.to}`)
    }
    delivered.push({ to: mail.to, subject: mail.subject, id: mail.id })
  }
  let directoryReads = 0
  const addresses = async () => {
    directoryReads++
    return (sub: string) => (sub === "usr_erin" ? null : `${sub}${ADDRESS}`)
  }
  const total = (await rows()).length
  await drainProjectMail(DB, { send, addresses })
  assert.equal(directoryReads, 1)
  const after = await rows()
  const result = (row: (typeof after)[number]) => ("result" in row.mail ? row.mail.result : null)
  const aliceFirst = after.find(
    (row) => !("result" in row.mail) && "sub" in row.mail.to && row.mail.to.sub === "usr_alice"
  )
  // A provider error: the email stays open, its attempt counted, and is retried after the backoff.
  assert.ok(aliceFirst)
  assert.equal(aliceFirst.attempts, 1)
  assert.equal(aliceFirst.sentAt, null)
  assert.ok(aliceFirst.nextAttempt.getTime() > Date.now() + 30_000)
  assert.deepEqual(
    after.map(result).filter(Boolean).sort(),
    [...Array(total - 3).fill("Delivered"), "Canceled", "Canceled"].sort()
  )
  assert.equal(delivered.length, total - 3)
  assert.ok(delivered.every((m) => m.to.endsWith(ADDRESS) && m.subject))
  // Closed emails keep ids only.
  for (const row of after.filter((r) => r.sentAt)) {
    assert.deepEqual(Object.keys(row.mail).sort(), ["id", "kind", "requestId", "result", "to"])
    assert.equal(row.attempts, 1)
  }
  // Nothing logged names a recipient; the failure names the mail.
  assert.ok(logged.some((line) => line.includes(aliceFirst.id) && line.includes("delivery failed")))
  assert.ok(!logged.join("\n").includes(ADDRESS), logged.join("\n"))

  // Not due yet: nothing happens. Once due, it goes.
  await drainProjectMail(DB, { send, addresses })
  assert.equal(delivered.length, total - 3)
  await DB.update(T)
    .set({ nextAttempt: new Date(Date.now() - 1000) })
    .where(eq(T.id, aliceFirst.id))
  await drainProjectMail(DB, { send, addresses })
  assert.equal(delivered.at(-1)?.id, aliceFirst.id)
  const [retried] = await DB.select().from(T).where(eq(T.id, aliceFirst.id))
  assert.deepEqual([retried.attempts, "result" in retried.mail && retried.mail.result], [2, "Delivered"])

  // The directory can't be read: the email waits for the next run instead of being canceled.
  const fresh = await proposal("Aule")
  await lead.review.reject({ id: fresh.id, revision: fresh.revision, reason: "No." })
  const unavailable = async () => {
    throw new Error("The account directory is unavailable")
  }
  await drainProjectMail(DB, { send, addresses: unavailable })
  const [waiting] = await DB.select().from(T).where(sql`${T.sentAt} IS NULL`)
  assert.equal(waiting.attempts, 1)
  assert.ok(!("result" in waiting.mail))

  // Out of attempts: closed as undeliverable without sending.
  await DB.update(T)
    .set({ attempts: 20, nextAttempt: new Date(Date.now() - 1000) })
    .where(eq(T.id, waiting.id))
  const before = delivered.length
  await drainProjectMail(DB, { send, addresses })
  const [exhausted] = await DB.select().from(T).where(eq(T.id, waiting.id))
  assert.equal("result" in exhausted.mail && exhausted.mail.result, "Undeliverable")
  assert.equal(delivered.length, before)

  // An account merged while its email is being sent: the directory no longer lists it, or lists no address for it. The
  // email isn't canceled: the next attempt goes to the account it was merged into.
  for (const gone of [undefined, null]) {
    const moving = await proposal(gone === null ? "Mense" : "Biblioteche")
    await lead.review.reject({ id: moving.id, revision: moving.revision, reason: "No." })
    const [mail] = await DB.select().from(T).where(sql`${T.sentAt} IS NULL`)
    const already = delivered.length
    const merge = () =>
      DB.update(T)
        .set({ mail: sql`jsonb_set(${T.mail}, '{to,sub}', '"usr_merged"')` })
        .where(eq(T.id, mail.id))
    await drainProjectMail(DB, {
      send,
      addresses: async () => {
        // An account without an address cancels its email, unless the merge moved it before that. One the directory
        // doesn't list never does, even while the email still names it: the merge is only heard of later.
        if (gone === null) await merge()
        return () => gone
      },
    })
    const [open] = await DB.select().from(T).where(eq(T.id, mail.id))
    assert.deepEqual([open.sentAt, open.attempts, delivered.length], [null, 1, already])
    if (gone === undefined) await merge()
    await DB.update(T)
      .set({ nextAttempt: new Date(Date.now() - 1000) })
      .where(eq(T.id, mail.id))
    await drainProjectMail(DB, { send, addresses })
    assert.deepEqual(delivered.at(-1)?.to, `usr_merged${ADDRESS}`)
  }

  // An address recipient (an invitation) is sent there and forgotten once the email closes. Due by the runner's clock:
  // the column's default is the database's, which may run ahead of it.
  const invite = randomUUID()
  const sentBefore = delivered.length
  await DB.insert(T).values({
    id: invite,
    nextAttempt: new Date(Date.now() - 1000),
    mail: {
      id: invite,
      kind: "decision",
      to: { email: "invitato@example.org" },
      requestId: randomUUID(),
      outcome: "update",
      subject: "Invito",
      text: "Testo",
      action: { label: "Apri", url: "https://admin.example.org/dashboard/projects" },
    },
  })
  await drainProjectMail(DB, { send, addresses })
  assert.deepEqual(
    delivered.slice(sentBefore).map((m) => m.to),
    ["invitato@example.org"]
  )
  const [closedInvite] = await DB.select().from(T).where(eq(T.id, invite))
  assert.ok(!JSON.stringify(closedInvite.mail).includes("invitato"))
  assert.equal("result" in closedInvite.mail && closedInvite.mail.to, null)

  // Accepted by the provider, but the database refuses to record it: recorded again, or left to its lease, never put
  // back in the queue for another send.
  let refused = 0
  const flaky = new Proxy(DB, {
    get(target, key) {
      if (key === "update" && refused > 0)
        return () => {
          refused--
          throw new Error("connection lost")
        }
      const value = Reflect.get(target, key)
      return typeof value === "function" ? value.bind(target) : value
    },
  })
  for (const refusals of [1, 3]) {
    const request = await proposal(`Consegna ${refusals}`)
    await lead.review.reject({ id: request.id, revision: request.revision, reason: "No." })
    const [mail] = await DB.select().from(T).where(sql`${T.sentAt} IS NULL`)
    await DB.update(T)
      .set({ nextAttempt: new Date(Date.now() - 1000) })
      .where(eq(T.id, mail.id))
    const already = delivered.length
    await drainProjectMail(flaky, {
      send: async (message) => {
        await send(message)
        refused = refusals
      },
      addresses,
    })
    assert.equal(refused, 0)
    assert.equal(delivered.length, already + 1)
    const [row] = await DB.select().from(T).where(eq(T.id, mail.id))
    if (refusals === 1) assert.equal("result" in row.mail && row.mail.result, "Delivered")
    else {
      assert.equal(row.sentAt, null)
      assert.ok(row.nextAttempt.getTime() > Date.now() + 200_000, "the lease stays, no retry is scheduled")
      assert.ok(logged.some((line) => line.includes(mail.id) && line.includes("sent but not recorded")))
      await DB.delete(T).where(eq(T.id, mail.id))
    }
  }
  assert.ok(!logged.join("\n").includes(ADDRESS))

  // Retention: closed emails go 30 days after they closed; open ones stay.
  await DB.update(T)
    .set({ sentAt: new Date(Date.now() - 31 * 86_400_000) })
    .where(eq(T.id, aliceFirst.id))
  const count = (await rows()).length
  await drainProjectMail(DB, { send, addresses })
  assert.equal((await rows()).length, count - 1)
  assert.ok(!(await rows()).some((row) => row.id === aliceFirst.id))

  console.log(JSON.stringify({ checked: "project mail" }))
} finally {
  await closeBackend?.()
  await admin.unsafe(`DROP DATABASE ${database} WITH (FORCE)`)
  await admin.close()
}
