import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import type { Actor } from "@polinetwork/auth-kit"
import { SQL } from "bun"
import { migratedDb } from "./migrated-db"

const port = process.env.SEED_TEST_DB_PORT
if (!port) throw new Error("Set SEED_TEST_DB_PORT to a disposable PostgreSQL server")
const database = `project_proposals_test_${process.pid}`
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
  const { default: projectsRouter } = await import("@/routers/web/projects")
  const { eq } = await import("drizzle-orm")

  // Logos live in memory, at an address the website's own deletion never recognizes: it stays off the network.
  const STORAGE = "https://logos.example.org/"
  const stored = new Map<string, Buffer>()
  let uploads = 0
  const storage = {
    upload: async (bytes: Buffer, extension: string) => {
      const url = `${STORAGE}${String(++uploads).padStart(21, "0")}.${extension}`
      stored.set(url, bytes)
      await duringUpload?.()
      return { url }
    },
    remove: async (url: string) => {
      stored.delete(url)
    },
  }
  let uploadsAllowed = true
  /** What happens between a logo's upload and its save. */
  let duringUpload: (() => Promise<void>) | undefined
  const contacts = createProjectSupportContactStore(DB)
  const service = createProjectPortalService({
    db: DB,
    dashboardUrl: "https://admin.example.org",
    identity: async (sub) => ({ name: `Nome ${sub}`, email: `${sub}@accounts.example.org` }),
    findAccount: async () => null,
    contacts,
    isUpload: (url) => url.startsWith(STORAGE),
    storage,
    reserveUpload: async () => uploadsAllowed,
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
  const editor = as("usr_editor", ["admin:access", "web:content:write"])
  const editorProjects = projectsRouter.createCaller(context("usr_editor", ["admin:access", "web:content:write"]))
  const website = projectsRouter.createCaller({
    auth: { kind: "token", actor: { kind: "service", client: "website" }, scopes: new Set(["backend:public:read"]) },
  })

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
  const png = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR4nGP4DwQACfsD/fteaysAAAAASUVORK5CYII=",
    "base64"
  )
  const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>')
  const logo = (requestId: string, bytes: Buffer, type: string, caller = alice, revision?: number) => {
    const form = new FormData()
    form.set("requestId", requestId)
    if (revision !== undefined) form.set("revision", String(revision))
    form.set("file", new File([new Uint8Array(bytes)], "logo", { type }))
    return caller.uploadLogo(form)
  }

  const [news, general] = await DB.insert(SCHEMA.WEB.projects)
    .values([
      {
        title: "Bot",
        slug: "bot",
        descriptionIt: "Il bot",
        descriptionEn: "The bot",
        category: "news" as const,
        order: 4,
        createdBySub: "usr_editor",
      },
      {
        title: "Guida",
        slug: "guida",
        descriptionIt: "La guida",
        descriptionEn: "The guide",
        link: "https://guida.example.org/",
        category: "general" as const,
        order: 9,
        createdBySub: "usr_editor",
      },
    ])
    .returning()
  await lead.review.setSupportContacts({ emails: ["progetti@example.org"], whatsapp: [] })

  // --- New projects ---------------------------------------------------------------------------------------------
  const id = randomUUID()
  const content = {
    title: "Orari Lezioni",
    descriptionIt: "Gli orari delle lezioni",
    descriptionEn: "Lecture timetables",
    link: "https://orari.example.org/",
    logo: null,
    resources: [
      { kind: "web" as const, url: "https://orari.example.org/app", labelIt: null, labelEn: null },
      { kind: "source" as const, url: "https://github.com/example/orari", labelIt: "Codice", labelEn: "Code" },
    ],
  }
  // A draft needs neither the message nor the verification; the same call again changes nothing.
  const draft = await alice.saveCreation({ id, content, message: "" })
  assert.deepEqual([draft.kind, draft.status, draft.revision, draft.projectId], ["creation", "draft", 0, null])
  assert.deepEqual(
    [draft.proposedTitle, draft.verification, draft.content?.title],
    ["Orari Lezioni", null, "Orari Lezioni"]
  )
  const replay = await alice.saveCreation({ id, content, message: "" })
  assert.deepEqual([replay.id, replay.revision], [id, 0])
  // A different save without the draft's revision is stale; another account finds no such request.
  const edited = { ...content, descriptionEn: "Lecture timetables, every campus" }
  assert.equal(await reason(alice.saveCreation({ id, content: edited, message: "" })), "STALE_REVISION")
  assert.equal(await reason(bob.saveCreation({ id, content, message: "" })), "REQUEST_NOT_FOUND")
  assert.equal(await reason(bob.request({ id })), "REQUEST_NOT_FOUND")
  // Only uploaded logos, and only a free slug.
  assert.equal(
    await reason(
      alice.saveCreation({
        id,
        content: { ...edited, logo: "https://evil.example.org/x.svg" },
        message: "",
        revision: 0,
      })
    ),
    "LOGO_NOT_UPLOADED"
  )
  assert.equal(
    await reason(alice.saveCreation({ id, content: { ...edited, slug: "bot" }, message: "", revision: 0 })),
    "DUPLICATE_SLUG"
  )
  assert.equal(
    await reason(alice.saveCreation({ id, content: { ...edited, slug: "Not A Slug" }, message: "", revision: 0 })),
    "BAD_REQUEST"
  )
  // Owners never set the category: a field the content does not have is dropped.
  const saved = await alice.saveCreation({
    id,
    content: { ...edited, category: "general" } as typeof edited,
    message: "",
    revision: 0,
  })
  assert.equal(saved.revision, 1)
  assert.ok(!("category" in (saved.content ?? {})))

  // Sending it needs a message, then a verification naming a listed contact.
  assert.equal(await reason(alice.submit({ id, revision: 1 })), "MESSAGE_REQUIRED")
  const withMessage = await alice.saveCreation({ id, content: edited, message: "L'ho scritta io.", revision: 1 })
  assert.equal(await reason(alice.submit({ id, revision: withMessage.revision })), "VERIFICATION_REQUIRED")
  assert.equal(
    await reason(
      alice.saveCreation({
        id,
        content: edited,
        message: "L'ho scritta io.",
        verification: { method: "message", channel: "email", to: "altro@example.org" },
        revision: withMessage.revision,
      })
    ),
    "UNLISTED_CONTACT"
  )
  const ready = await alice.saveCreation({
    id,
    content: edited,
    message: "L'ho scritta io.",
    verification: { method: "message", channel: "email", to: "PROGETTI@example.org" },
    revision: withMessage.revision,
  })
  assert.equal(await reason(alice.submit({ id, revision: ready.revision - 1 })), "STALE_REVISION")

  // A logo: PNG or JPEG by its bytes, at most 1 MiB; an SVG and a spoofed type are refused before anything is stored.
  assert.equal(await reason(logo(id, svg, "image/svg+xml")), "INVALID_LOGO_TYPE")
  assert.equal(await reason(logo(id, svg, "image/png")), "INVALID_LOGO_TYPE")
  assert.equal(await reason(logo(id, png, "image/jpeg")), "INVALID_LOGO_TYPE")
  assert.equal(await reason(logo(id, Buffer.alloc(1024 * 1024 + 1), "image/png")), "LOGO_TOO_LARGE")
  assert.equal(await reason(logo(id, png, "image/png", bob)), "REQUEST_NOT_FOUND")
  uploadsAllowed = false
  assert.equal(await reason(logo(id, png, "image/png")), "TOO_MANY_REQUESTS")
  uploadsAllowed = true
  assert.equal(stored.size, 0)
  const first = await logo(id, png, "image/png")
  assert.ok(first.url.startsWith(STORAGE) && first.url.endsWith(".png"))
  assert.equal(first.revision, ready.revision + 1)
  // A new logo replaces the draft's, which is deleted.
  const second = await logo(id, png, "image/png")
  assert.deepEqual([...stored.keys()], [second.url])
  const withLogo = await alice.request({ id })
  assert.equal(withLogo.content?.logo, second.url)
  // Saving the content with the uploaded logo keeps it; nothing changes, nothing is deleted.
  assert.equal(
    (
      await alice.saveCreation({
        id,
        content: { ...edited, logo: second.url },
        message: "L'ho scritta io.",
        verification: { method: "message", channel: "email", to: "PROGETTI@example.org" },
        revision: second.revision,
      })
    ).revision,
    second.revision
  )

  // Nothing reaches the website before the approval.
  const titles = async () => (await website.getAllProjects()).map((p) => p.title)
  assert.ok(!(await titles()).includes("Orari Lezioni"))
  const sent = await alice.submit({ id, revision: second.revision })
  assert.deepEqual([sent.status, sent.revision], ["submitted", second.revision + 1])
  assert.ok(!(await titles()).includes("Orari Lezioni"))
  assert.equal(
    await reason(alice.saveCreation({ id, content, message: "x", revision: sent.revision })),
    "REQUEST_SUBMITTED"
  )
  assert.equal(await reason(logo(id, png, "image/png")), "REQUEST_SUBMITTED")
  const queued = await lead.review.list({ kind: "creation" })
  assert.deepEqual(
    queued.map((q) => [q.id, q.proposedTitle, q.projectTitle]),
    [[id, "Orari Lezioni", null]]
  )
  const reviewed = await lead.review.get({ id })
  assert.deepEqual(
    [reviewed.content?.title, reviewed.base, reviewed.published, reviewed.project],
    ["Orari Lezioni", null, null, null]
  )
  assert.deepEqual(reviewed.verification, { method: "message", channel: "email", to: "PROGETTI@example.org" })

  // Only the IT Lead approves; a slug already taken is refused, then one generated from the title is used.
  for (const caller of [alice, editor])
    assert.equal(await reason(caller.review.approve({ id, revision: sent.revision })), "FORBIDDEN")
  assert.equal(await reason(lead.review.approve({ id, revision: sent.revision, slug: "guida" })), "DUPLICATE_SLUG")
  assert.deepEqual(await lead.review.approve({ id, revision: sent.revision }), {
    id,
    status: "approved",
    revision: sent.revision + 1,
  })
  const approved = await alice.request({ id })
  assert.ok(approved.projectId)
  assert.deepEqual([approved.status, approved.projectTitle], ["approved", "Orari Lezioni"])
  const [created] = await DB.select().from(SCHEMA.WEB.projects).where(eq(SCHEMA.WEB.projects.id, approved.projectId))
  // In News, after every other News project, with the generated slug and the uploaded logo.
  assert.deepEqual(
    [created.category, created.order, created.slug, created.logo, created.link],
    ["news", news.order + 1, "orari-lezioni", second.url, "https://orari.example.org/"]
  )
  const online = (await website.getAllProjects()).find((p) => p.id === created.id)
  assert.deepEqual(
    online?.resources.map((r) => [r.kind, r.url, r.labelIt]),
    [
      ["web", "https://orari.example.org/app", null],
      ["source", "https://github.com/example/orari", "Codice"],
    ]
  )
  assert.deepEqual(
    (await alice.mine()).projects.map((p) => [p.id, p.source]),
    [[created.id, "creation"]]
  )
  assert.deepEqual(stored.has(second.url), true)

  // A new project with a suggested slug keeps it; the IT Lead may choose another.
  const suggested = randomUUID()
  await bob.saveCreation({
    id: suggested,
    content: { ...content, title: "Mappa Aule", slug: "aule" },
    message: "Sono io.",
    verification: { method: "phone", phone: "+39 333 111 2222" },
  })
  await bob.submit({ id: suggested, revision: 0 })
  await lead.review.approve({ id: suggested, revision: 1, slug: "mappa-aule" })
  const mappa = await bob.request({ id: suggested })
  const [mappaRow] = await DB.select()
    .from(SCHEMA.WEB.projects)
    .where(eq(SCHEMA.WEB.projects.id, mappa.projectId ?? 0))
  assert.deepEqual([mappaRow.slug, mappaRow.order], ["mappa-aule", created.order + 1])

  // A rejected new project is closed for good, and its logo deleted.
  const rejectedId = randomUUID()
  await carol.saveCreation({
    id: rejectedId,
    content: { ...content, title: "Doppione" },
    message: "Mio.",
    verification: { method: "email", email: "carol@example.org" },
  })
  const rejectedLogo = await logo(rejectedId, png, "image/png", carol)
  await carol.submit({ id: rejectedId, revision: rejectedLogo.revision })
  await lead.review.reject({ id: rejectedId, revision: rejectedLogo.revision + 1, reason: "Non è un progetto." })
  const rejected = await carol.request({ id: rejectedId })
  assert.deepEqual(
    [rejected.status, rejected.decisionReason, rejected.content?.logo],
    ["rejected", "Non è un progetto.", null]
  )
  assert.ok(!stored.has(rejectedLogo.url))
  // A withdrawn draft too.
  const dropped = randomUUID()
  await carol.saveCreation({ id: dropped, content: { ...content, title: "Ritirato" }, message: "" })
  const droppedLogo = await logo(dropped, png, "image/png", carol)
  assert.equal((await carol.withdraw({ id: dropped, revision: droppedLogo.revision })).status, "withdrawn")
  assert.ok(!stored.has(droppedLogo.url))
  assert.equal(await reason(carol.withdraw({ id: dropped, revision: droppedLogo.revision + 1 })), "REQUEST_DECIDED")

  // A new project that already exists becomes a claim on it, with the same message and verification.
  const duplicateId = randomUUID()
  await carol.saveCreation({
    id: duplicateId,
    content: { ...content, title: "Il Bot" },
    message: "Gestisco il bot.",
    verification: { method: "email", email: "carol@example.org" },
  })
  const duplicateLogo = await logo(duplicateId, png, "image/png", carol)
  const duplicateSent = await carol.submit({ id: duplicateId, revision: duplicateLogo.revision })
  assert.equal(
    await reason(
      editor.review.markDuplicate({ id: duplicateId, revision: duplicateSent.revision, projectId: news.id })
    ),
    "FORBIDDEN"
  )
  assert.equal(
    await reason(lead.review.markDuplicate({ id: duplicateId, revision: duplicateSent.revision, projectId: 999_999 })),
    "PROJECT_NOT_FOUND"
  )
  const marked = await lead.review.markDuplicate({
    id: duplicateId,
    revision: duplicateSent.revision,
    projectId: news.id,
  })
  assert.deepEqual([marked.status, marked.claim?.status], ["closed", "submitted"])
  const closedCreation = await carol.request({ id: duplicateId })
  assert.deepEqual([closedCreation.status, closedCreation.duplicateOf], ["closed", news.id])
  assert.ok(!stored.has(duplicateLogo.url))
  const claim = await carol.request({ id: marked.claim?.id ?? "" })
  assert.deepEqual(
    [claim.kind, claim.projectId, claim.message, claim.verification],
    ["claim", news.id, "Gestisco il bot.", { method: "email", email: "carol@example.org" }]
  )
  assert.ok(!(await titles()).includes("Il Bot"))
  await lead.review.approve({ id: claim.id, revision: claim.revision })
  assert.equal((await carol.get({ projectId: news.id })).mine, true)

  // --- Change proposals -----------------------------------------------------------------------------------------
  // Bob owns the guide too, by the IT Lead's hand.
  await DB.insert(SCHEMA.WEB.projectOwners).values([
    { projectId: general.id, ownerSub: "usr_alice", source: "operator", addedBy: "usr_lead" },
    { projectId: general.id, ownerSub: "usr_bob", source: "operator", addedBy: "usr_lead" },
  ])
  const current = await alice.get({ projectId: general.id })
  const proposal = {
    title: current.title,
    descriptionIt: current.descriptionIt,
    descriptionEn: current.descriptionEn,
    link: current.link,
    logo: current.logo,
    resources: [],
  }
  assert.equal(await reason(carol.saveChange({ projectId: general.id, content: proposal })), "NOT_OWNER")
  assert.equal(await reason(editor.saveChange({ projectId: general.id, content: proposal })), "NOT_OWNER")
  const change = await alice.saveChange({ projectId: general.id, content: { ...proposal, title: "Guida Matricole" } })
  assert.deepEqual([change.kind, change.status, change.projectId, change.revision], ["change", "draft", general.id, 0])
  // One open proposal per project, shared by its owners: Bob edits the same one, at its revision.
  assert.equal(
    await reason(bob.saveChange({ projectId: general.id, content: { ...proposal, title: "Altro" } })),
    "STALE_REVISION"
  )
  const shared = await bob.saveChange({
    projectId: general.id,
    content: { ...proposal, title: "Guida Matricole", slug: "nuovo-slug" } as typeof proposal,
    revision: 0,
  })
  assert.deepEqual([shared.id, shared.revision], [change.id, 0])
  assert.ok(!("slug" in (shared.content ?? {})))
  assert.equal((await bob.request({ id: change.id })).content?.title, "Guida Matricole")
  assert.equal(await reason(carol.request({ id: change.id })), "REQUEST_NOT_FOUND")
  assert.equal((await alice.get({ projectId: general.id })).openChange?.id, change.id)
  assert.equal(await reason(carol.submit({ id: change.id, revision: 0 })), "REQUEST_NOT_FOUND")
  // A logo for the proposal: only an uploaded one, or the project's own.
  assert.equal(
    await reason(
      alice.saveChange({
        projectId: general.id,
        content: { ...proposal, logo: `${STORAGE}${"9".repeat(21)}.png` },
        revision: 0,
      })
    ),
    "LOGO_NOT_UPLOADED"
  )
  const changeLogo = await logo(change.id, png, "image/png", bob)
  assert.equal(changeLogo.revision, 1)
  // An upload from a page still showing the draft before Bob's logo is refused, and stores and deletes nothing.
  const beforeStale = [...stored.keys()]
  assert.equal(await reason(logo(change.id, png, "image/png", alice, 0)), "STALE_REVISION")
  assert.deepEqual([...stored.keys()], beforeStale)
  // Saved by another owner while the file was being stored: the same, under the lock.
  duringUpload = async () => {
    await DB.update(SCHEMA.WEB.projectRequests).set({ revision: 7 }).where(eq(SCHEMA.WEB.projectRequests.id, change.id))
  }
  assert.equal(await reason(logo(change.id, png, "image/png", alice, 1)), "STALE_REVISION")
  duringUpload = undefined
  assert.deepEqual([...stored.keys()], beforeStale)
  await DB.update(SCHEMA.WEB.projectRequests).set({ revision: 1 }).where(eq(SCHEMA.WEB.projectRequests.id, change.id))
  // An empty proposal changes nothing.
  const reverted = await alice.saveChange({ projectId: general.id, content: proposal, revision: 1 })
  assert.ok(!stored.has(changeLogo.url))
  assert.equal(await reason(alice.submit({ id: change.id, revision: reverted.revision })), "NO_CHANGES")
  const changedLogo = await logo(change.id, png, "image/png", alice, reverted.revision)
  const proposed = await alice.saveChange({
    projectId: general.id,
    content: {
      ...proposal,
      title: "Guida Matricole",
      logo: changedLogo.url,
      resources: [{ kind: "web", url: "https://guida.example.org/app", labelIt: null, labelEn: null }],
    },
    revision: changedLogo.revision,
  })
  const submitted = await bob.submit({ id: change.id, revision: proposed.revision })
  assert.equal(submitted.status, "submitted")
  assert.equal(
    await reason(alice.saveChange({ projectId: general.id, content: proposal, revision: submitted.revision })),
    "REQUEST_SUBMITTED"
  )
  const sentChange = await lead.review.get({ id: change.id })
  // Sent by Bob, against what the website showed then.
  assert.deepEqual(
    [sentChange.requester.sub, sentChange.base?.title, sentChange.content?.title],
    ["usr_bob", "Guida", "Guida Matricole"]
  )

  // Withdrawn, it goes back to a draft; the IT Lead's rejection too, with the reason.
  const back = await alice.withdraw({ id: change.id, revision: submitted.revision })
  assert.deepEqual([back.status, back.revision], ["draft", submitted.revision + 1])
  const resent = await alice.submit({ id: change.id, revision: back.revision })
  const bounced = await lead.review.reject({
    id: change.id,
    revision: resent.revision,
    reason: "Manca la descrizione.",
  })
  assert.equal(bounced.status, "draft")
  // A draft again: what its owners write next is theirs alone, even discarded, until they send it.
  const toFix = await alice.request({ id: change.id })
  assert.equal(toFix.submittedAt, null)
  assert.deepEqual(
    [toFix.decisionReason, toFix.content?.logo, toFix.base],
    ["Manca la descrizione.", changedLogo.url, null]
  )
  assert.ok(stored.has(changedLogo.url))
  const final = await alice.submit({ id: change.id, revision: bounced.revision })
  assert.equal((await alice.request({ id: change.id })).decisionReason, null)

  // A direct edit in Web › Projects meanwhile: the description and the order. The proposal didn't change them.
  const form = new FormData()
  for (const [key, value] of Object.entries({
    id: String(general.id),
    title: "Guida",
    descriptionIt: "La guida, aggiornata",
    descriptionEn: "The guide",
    link: "https://guida.example.org/",
    category: "general",
  }))
    form.set(key, value)
  await editorProjects.editProject(form)
  await DB.update(SCHEMA.WEB.projects).set({ order: 12 }).where(eq(SCHEMA.WEB.projects.id, general.id))

  assert.deepEqual(await lead.review.approve({ id: change.id, revision: final.revision }), {
    id: change.id,
    status: "approved",
    revision: final.revision + 1,
  })
  const [changed] = await DB.select().from(SCHEMA.WEB.projects).where(eq(SCHEMA.WEB.projects.id, general.id))
  // The proposal's title, logo and resources; the direct edit's description; the category, slug and order as they were.
  assert.deepEqual(
    [changed.title, changed.logo, changed.descriptionIt, changed.category, changed.slug, changed.order],
    ["Guida Matricole", changedLogo.url, "La guida, aggiornata", "general", "guida", 12]
  )
  assert.deepEqual(
    (await website.getProject({ id: general.id }))?.resources.map((r) => r.url),
    ["https://guida.example.org/app"]
  )
  assert.equal((await alice.get({ projectId: general.id })).openChange, null)
  // The next proposal is a new one, at revision 0; the decided one is no longer the client's to save.
  assert.equal(
    await reason(alice.saveChange({ projectId: general.id, content: proposal, revision: final.revision + 1 })),
    "STALE_REVISION"
  )
  const next = await alice.saveChange({
    projectId: general.id,
    content: { ...proposal, title: "Guida 2", logo: changedLogo.url },
  })
  assert.notEqual(next.id, change.id)

  // Deleting the project closes the open proposal and lets go of the logo uploaded for it.
  const nextLogo = await logo(next.id, png, "image/png")
  // The logo it replaced is the project's own: it stays.
  assert.ok(stored.has(changedLogo.url))
  assert.deepEqual(await editorProjects.deleteProject({ id: general.id }), { error: null })
  const closedChange = await alice.request({ id: next.id })
  assert.deepEqual([closedChange.status, closedChange.content?.logo], ["closed", null])
  assert.equal(nextLogo.revision, 1)

  // A project Web › Projects saved with a link that is no http(s) address still reads, and a proposal may fix it.
  const [legacy] = await DB.insert(SCHEMA.WEB.projects)
    .values({
      title: "Vecchio",
      slug: "vecchio",
      descriptionIt: "",
      descriptionEn: "",
      link: "vecchio.example.org",
      createdBySub: "usr_editor",
    })
    .returning()
  await DB.insert(SCHEMA.WEB.projectOwners).values({
    projectId: legacy.id,
    ownerSub: "usr_alice",
    source: "operator",
    addedBy: "usr_lead",
  })
  const fix = await alice.saveChange({
    projectId: legacy.id,
    content: {
      title: "Vecchio",
      descriptionIt: "",
      descriptionEn: "",
      link: "https://vecchio.example.org/",
      logo: null,
      resources: [],
    },
  })
  // Its descriptions are still empty: the website shows both, so the proposal has to write them.
  assert.equal(await reason(alice.submit({ id: fix.id, revision: fix.revision })), "DESCRIPTION_REQUIRED")
  const described = await alice.saveChange({
    projectId: legacy.id,
    content: {
      title: "Vecchio",
      descriptionIt: "Un vecchio progetto",
      descriptionEn: "An old project",
      link: "https://vecchio.example.org/",
      logo: null,
      resources: [],
    },
    // As the website shows it, link included: only its shape is checked.
    startedFrom: fix.published ?? undefined,
    revision: fix.revision,
  })
  assert.equal(fix.published?.link, "vecchio.example.org")
  const fixSent = await alice.submit({ id: fix.id, revision: described.revision })
  const fixReviewed = await lead.review.get({ id: fix.id })
  assert.deepEqual(
    [fixReviewed.base?.link, fixReviewed.published?.link],
    ["vecchio.example.org", "vecchio.example.org"]
  )
  await lead.review.approve({ id: fix.id, revision: fixSent.revision })
  assert.equal((await website.getProject({ id: legacy.id }))?.link, "https://vecchio.example.org/")

  // --- Direct edits while a proposal is open -------------------------------------------------------------------
  // Web › Projects saves text as typed: the whitespace around it is never a change of a proposal, whose text is trimmed.
  const [canteen] = await DB.insert(SCHEMA.WEB.projects)
    .values({
      title: "Mensa ",
      slug: "mensa",
      descriptionIt: "Dove mangiare\n",
      descriptionEn: "Where to eat",
      createdBySub: "usr_editor",
    })
    .returning()
  const canteenOwner = (ownerSub: string) => ({
    projectId: canteen.id,
    ownerSub,
    source: "operator" as const,
    addedBy: "usr_lead",
  })
  await DB.insert(SCHEMA.WEB.projectOwners).values([canteenOwner("usr_alice"), canteenOwner("usr_bob")])
  const direct = (values: Partial<typeof SCHEMA.WEB.projects.$inferInsert>) =>
    DB.update(SCHEMA.WEB.projects).set(values).where(eq(SCHEMA.WEB.projects.id, canteen.id))
  const live = async () => {
    const [row] = await DB.select().from(SCHEMA.WEB.projects).where(eq(SCHEMA.WEB.projects.id, canteen.id))
    return [row.title, row.descriptionIt, row.descriptionEn, row.link]
  }
  const asIs = {
    title: "Mensa",
    descriptionIt: "Dove mangiare",
    descriptionEn: "Where to eat",
    link: null,
    logo: null,
    resources: [],
  }
  const propose = (content: Parameters<typeof alice.saveChange>[0]["content"], revision?: number) =>
    alice.saveChange({ projectId: canteen.id, content, revision })
  const untouched = await propose(asIs)
  assert.equal(await reason(alice.submit({ id: untouched.id, revision: 0 })), "NO_CHANGES")

  // A draft changes the title; the description, then a resource, are edited directly before it is sent.
  const renamed = await propose({ ...asIs, title: "Mense" }, 0)
  await direct({ descriptionEn: "Where to eat on campus" })
  await DB.insert(SCHEMA.WEB.projectResources).values({
    projectId: canteen.id,
    kind: "web",
    url: "https://mensa.example.org/",
    order: 0,
    createdBySub: "usr_editor",
  })
  // Its owners read it with those edits; the base stays the backend's until it is sent.
  const asRead = await bob.request({ id: renamed.id })
  assert.deepEqual(
    [asRead.content?.title, asRead.content?.descriptionEn, asRead.content?.resources.length, asRead.base],
    ["Mense", "Where to eat on campus", 1, null]
  )
  const sentOnce = await bob.submit({ id: renamed.id, revision: renamed.revision })
  const onceReviewed = await lead.review.get({ id: renamed.id })
  assert.deepEqual(
    [onceReviewed.content?.descriptionEn, onceReviewed.base?.descriptionEn, onceReviewed.base?.title],
    ["Where to eat on campus", "Where to eat on campus", "Mensa "]
  )
  // Sent back, edited directly again, and sent again without a new save.
  const sentBack = await lead.review.reject({ id: renamed.id, revision: sentOnce.revision, reason: "Perché?" })
  await direct({ link: "https://mensa.example.org/menu" })
  const sentTwice = await bob.submit({ id: renamed.id, revision: sentBack.revision })
  // Withdrawn and sent again: the same.
  const takenBack = await alice.withdraw({ id: renamed.id, revision: sentTwice.revision })
  await direct({ descriptionEn: "Where to eat, everywhere" })
  const sentAgain = await bob.submit({ id: renamed.id, revision: takenBack.revision })

  // Bob, who sent it, leaves: the open proposal is Alice's alone; he reads it once decided.
  await bob.leave({ projectId: canteen.id })
  assert.equal(await reason(bob.request({ id: renamed.id })), "REQUEST_NOT_FOUND")
  assert.ok(!(await bob.mine()).requests.some((r) => r.id === renamed.id))
  assert.equal((await alice.request({ id: renamed.id })).status, "submitted")
  await lead.review.approve({ id: renamed.id, revision: sentAgain.revision })
  assert.deepEqual(await live(), [
    "Mense",
    "Dove mangiare\n",
    "Where to eat, everywhere",
    "https://mensa.example.org/menu",
  ])
  assert.equal((await website.getProject({ id: canteen.id }))?.resources.length, 1)
  assert.equal((await bob.request({ id: renamed.id })).status, "approved")
  assert.ok((await bob.mine()).requests.some((r) => r.id === renamed.id))

  // A field edited on both sides keeps the proposal, and the review shows what it replaces.
  const onlineResources = (await alice.get({ projectId: canteen.id })).resources.map(
    ({ id: _, ...resource }) => resource
  )
  const published = {
    ...asIs,
    title: "Mense",
    descriptionEn: "Where to eat, everywhere",
    link: "https://mensa.example.org/menu",
    resources: onlineResources,
  }
  const both = await propose({ ...published, title: "Mense e bar" })
  await direct({ title: "Mense PoliMi" })
  const bothSent = await alice.submit({ id: both.id, revision: 0 })
  const bothReviewed = await lead.review.get({ id: both.id })
  assert.deepEqual(
    [bothReviewed.content?.title, bothReviewed.base?.title, bothReviewed.published?.title],
    ["Mense e bar", "Mense PoliMi", "Mense PoliMi"]
  )
  // Once a direct edit already made its only change, nothing is left to send.
  const bothBack = await alice.withdraw({ id: both.id, revision: bothSent.revision })
  await direct({ title: "Mense e bar" })
  assert.equal(await reason(alice.submit({ id: both.id, revision: bothBack.revision })), "NO_CHANGES")
  // A field saved as the website shows it proposes nothing any more: a later edit of it stays.
  const settled = await propose(
    { ...published, title: "Mense e bar", descriptionIt: "Dove mangiare bene" },
    bothBack.revision
  )
  await direct({ title: "Mense, bar" })
  const settledSent = await alice.submit({ id: both.id, revision: settled.revision })
  await lead.review.approve({ id: both.id, revision: settledSent.revision })
  assert.deepEqual((await live()).slice(0, 2), ["Mense, bar", "Dove mangiare bene"])

  // A draft without a base (saved before drafts had one) proposes whatever differs from the website when it is sent.
  const old = await propose({
    ...published,
    title: "Mensa vecchia",
    descriptionIt: "Dove mangiare bene",
  })
  await DB.update(SCHEMA.WEB.projectRequests).set({ base: null }).where(eq(SCHEMA.WEB.projectRequests.id, old.id))
  assert.equal((await alice.request({ id: old.id })).content?.title, "Mensa vecchia")
  await alice.submit({ id: old.id, revision: 0 })
  assert.equal((await lead.review.get({ id: old.id })).base?.title, "Mense, bar")
  await lead.review.approve({ id: old.id, revision: 1 })
  assert.equal((await live())[0], "Mensa vecchia")

  // --- What the editor started from ----------------------------------------------------------------------------
  const onlineNow = async () => {
    const { title, descriptionIt, descriptionEn, link, logo, resources } = await alice.get({ projectId: canteen.id })
    return { title, descriptionIt, descriptionEn, link, logo, resources: resources.map(({ id: _, ...r }) => r) }
  }
  type Content = Awaited<ReturnType<typeof onlineNow>>
  const edit = (startedFrom: Content, changes: Partial<Content>, revision?: number) =>
    alice.saveChange({ projectId: canteen.id, content: { ...startedFrom, ...changes }, startedFrom, revision })
  // The editor opens, the description and the logo are edited directly, then the owner saves only a new title.
  const opened = await onlineNow()
  await direct({ descriptionIt: "Dove mangiare, di nuovo", logo: `${STORAGE}${"8".repeat(21)}.png` })
  const opening = await edit(opened, { title: "Mense 2" })
  assert.deepEqual(
    [opening.content?.title, opening.content?.descriptionIt, opening.content?.logo, opening.published?.descriptionIt],
    ["Mense 2", "Dove mangiare, di nuovo", `${STORAGE}${"8".repeat(21)}.png`, "Dove mangiare, di nuovo"]
  )
  // The same save again changes nothing, whatever was edited directly in between.
  await direct({ link: "https://mensa.example.org/nuovo" })
  assert.equal((await edit(opened, { title: "Mense 2" })).revision, opening.revision)
  // An untouched field is never the client's word: a made-up logo is not saved, in the content or in the base.
  const forged = `${STORAGE}${"7".repeat(21)}.png`
  const madeUp = await edit({ ...opened, logo: forged }, { title: "Mense 3" }, opening.revision)
  const [madeUpRow] = await DB.select()
    .from(SCHEMA.WEB.projectRequests)
    .where(eq(SCHEMA.WEB.projectRequests.id, opening.id))
  assert.ok(!JSON.stringify([madeUpRow.content, madeUpRow.base]).includes(forged))
  // The owner reads the direct edit and puts the description back to what it was: that is a proposal, not a leftover.
  const reread = await alice.request({ id: opening.id })
  assert.ok(reread.published && reread.content)
  const { slug: _slug, ...rereadContent } = reread.content
  const restored = await alice.saveChange({
    projectId: canteen.id,
    content: { ...rereadContent, descriptionIt: opened.descriptionIt } as Content,
    startedFrom: reread.published,
    revision: madeUp.revision,
  })
  assert.equal(restored.revision, madeUp.revision + 1)
  assert.equal((await alice.request({ id: opening.id })).content?.descriptionIt, opened.descriptionIt)
  const restoredSent = await alice.submit({ id: opening.id, revision: restored.revision })
  const restoredReview = await lead.review.get({ id: opening.id })
  assert.deepEqual(
    [restoredReview.base?.descriptionIt, restoredReview.content?.descriptionIt, restoredReview.content?.link],
    ["Dove mangiare, di nuovo", opened.descriptionIt, "https://mensa.example.org/nuovo"]
  )
  // Only a draft says what the website shows now.
  assert.equal((await alice.request({ id: opening.id })).published ?? null, null)

  // --- What the IT Lead never reads ----------------------------------------------------------------------------
  // Withdrawn, a change is its owners' alone again, also once discarded.
  const unsent = await alice.withdraw({ id: opening.id, revision: restoredSent.revision })
  assert.equal((await alice.request({ id: opening.id })).submittedAt, null)
  await alice.withdraw({ id: opening.id, revision: unsent.revision })
  // A new project discarded before it was sent, contact details included.
  const neverSent = randomUUID()
  await carol.saveCreation({
    id: neverSent,
    content,
    message: "Bozza",
    verification: { method: "phone", phone: "+39 333 000 1111" },
  })
  await carol.withdraw({ id: neverSent, revision: 0 })
  assert.equal((await carol.request({ id: neverSent })).verification, null)
  for (const hidden of [opening.id, neverSent]) {
    assert.ok(!(await lead.review.list()).some((r) => r.id === hidden))
    assert.ok(!(await lead.review.list({ status: "withdrawn" })).some((r) => r.id === hidden))
    assert.equal(await reason(lead.review.get({ id: hidden })), "REQUEST_NOT_FOUND")
    assert.equal(await reason(lead.review.approve({ id: hidden, revision: 1 })), "REQUEST_NOT_FOUND")
  }
  // A new project needs both descriptions too.
  const undescribed = randomUUID()
  await carol.saveCreation({
    id: undescribed,
    content: { ...content, descriptionEn: " " },
    message: "Bozza",
    verification: { method: "phone", phone: "+39 333 000 1111" },
  })
  assert.equal(await reason(carol.submit({ id: undescribed, revision: 0 })), "DESCRIPTION_REQUIRED")

  for (let i = 0; i < 10; i++)
    await as("usr_busy").saveCreation({ id: randomUUID(), content: { ...content, title: `Bozza ${i}` }, message: "" })
  assert.equal(
    await reason(as("usr_busy").saveCreation({ id: randomUUID(), content, message: "" })),
    "OPEN_REQUEST_LIMIT"
  )

  // The audit log names each request and project, and keeps no content, message or contact.
  const events = await DB.select().from(SCHEMA.COMMON.auditEvents)
  const recorded = JSON.stringify(events)
  for (const secret of ["L'ho scritta io", "Lecture timetables", "+39 333 111 2222", "carol@example.org", "Gestisco"])
    assert.ok(!recorded.includes(secret), secret)
  assert.ok(events.some((e) => e.action === "web.projectPortal.project.create" && e.targetId === String(created.id)))
  assert.ok(events.some((e) => e.action === "web.projectPortal.project.update" && e.targetId === String(general.id)))
  assert.ok(events.some((e) => e.action === "web.projectPortal.owners.add" && e.targetId === `${created.id}:usr_alice`))
  assert.ok(events.some((e) => e.action === "web.projectPortal.claim" && e.targetId === claim.id))
  const upload = events.find((e) => e.action === "uploadLogo" && e.outcome === "success")
  assert.deepEqual(upload?.input, { requestId: id })
  assert.equal(upload?.targetId, id)
  const replays = events.filter((e) => e.action === "saveCreation" && e.targetId === id && e.outcome === "success")
  assert.equal(replays.length, 4)
  console.log(JSON.stringify({ checked: "project proposals" }))
} finally {
  await closeBackend?.()
  await admin.unsafe(`DROP DATABASE ${database} WITH (FORCE)`)
  await admin.close()
}
