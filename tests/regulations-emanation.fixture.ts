import assert from "node:assert/strict"
import { cpSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { SQL } from "bun"
import { eq } from "drizzle-orm"
import { drizzle } from "drizzle-orm/bun-sql"
import { migrate } from "drizzle-orm/bun-sql/migrator"
import { PDFDocument } from "pdf-lib"
import { schema } from "@/db/schema"
import { drafts, notifications, versions, ydocs } from "@/db/schema/regulations"
import type { CollabControl } from "@/regulations/collab/internal-client"
import { createYjsPersistence } from "@/regulations/collab/persistence"
import { decodeFiles, encodeFiles } from "@/regulations/collab/ydoc"
import type { Files } from "@/regulations/contract"
import { REGULATION_PERMISSIONS as P } from "@/regulations/contract"
import { createDiffService } from "@/regulations/diff/service"
import { fakeSummarizer } from "@/regulations/diff/summarizer"
import { createDirectory } from "@/regulations/directory"
import { fakeGitHub } from "@/regulations/emanation/github"
import { createEmanationService, type EmanationNotifier } from "@/regulations/emanation/service"
import { parseDocument } from "@/regulations/latex"
import { localLegalSource } from "@/regulations/legal-source"
import { createRegulationsService, type RegulationsHooks, type Viewer } from "@/regulations/service"

const connection = {
  hostname: "127.0.0.1",
  port: Number(process.env.SEED_TEST_DB_PORT),
  username: "seed_test",
  password: "seed_test",
}
// Small pools: the Postgres fixtures run in parallel against one server (100 connections).
const admin = new SQL({ ...connection, database: "postgres", max: 1 })
const databaseName = `regs_emanation_${process.pid}`
await admin.unsafe(`CREATE DATABASE ${databaseName}`)
const client = new SQL({ ...connection, database: databaseName, max: 4 })
const db = drizzle({ client, schema })
const checked: string[] = []
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))

async function rejects(promise: Promise<unknown>, code: string, message?: RegExp) {
  await assert.rejects(promise, (error: { code?: string; message?: string }) => {
    assert.equal(error.code, code, `expected ${code}, got ${error.code}: ${error.message}`)
    if (message) assert.match(error.message ?? "", message)
    return true
  })
}

try {
  await migrate(db, { migrationsFolder: "./drizzle" })
  const legal = mkdtempSync(join(tmpdir(), "regs-legal-"))
  cpSync(join(import.meta.dirname, "fixtures/regulations/sample"), join(legal, "sample"), { recursive: true })
  cpSync(join(import.meta.dirname, "fixtures/regulations/sample"), join(legal, "shared/regolamento"), {
    recursive: true,
  })
  writeFileSync(
    join(legal, "documents.json"),
    JSON.stringify({
      version: 2,
      templates: {
        regolamento: { title: "Regolamento", shared: "shared/regolamento", skeleton: "templates/regolamento" },
      },
      documents: [
        {
          key: "sample",
          title: "Raccolta di prova",
          dir: "sample",
          entry: "main.tex",
          sources: ["main.tex", "parti/*.tex"],
          outputs: { pdf: "sample.pdf" },
          tagPrefix: "sample-",
          template: "regolamento",
          procedure: "rri",
        },
      ],
    })
  )
  const people = [
    { sub: "segretario", name: "Sara Segretario", email: "segretario@example.org" },
    { sub: "presidente", name: "Paolo Presidente", email: null },
    { sub: "direttivo", name: "Dario Direttivo", email: null },
    { sub: "delegato", name: "Davide Delegato", email: null },
  ]
  const directory = createDirectory(async () => people)
  const grants: Record<string, string[]> = {
    segretario: [P.read, P.write, P.manage, P.rectify],
    presidente: [P.read, P.write, P.manage],
    direttivo: [P.read, P.write],
  }
  const as = async (sub: string): Promise<Viewer> => ({
    sub,
    can: (p) => grants[sub]?.includes(p) ?? false,
    person: await directory.person(sub),
  })

  const persistence = createYjsPersistence(db)
  const text = async (draftId: string) => decodeFiles((await persistence.load(draftId)) as Uint8Array)
  const write = async (draftId: string, files: Files) => {
    await db.delete(ydocs).where(eq(ydocs.draftId, draftId))
    await db.insert(ydocs).values({ draftId, state: encodeFiles(files), updatedAt: new Date() })
  }
  const collab: CollabControl = {
    text,
    replace: async (id, files) => {
      await write(id, files)
      return files
    },
    freeze: async (id) => {
      const files = await text(id)
      return { files, parses: parseDocument(files, "main.tex").parses }
    },
    reopen: async () => {},
    broadcast: async () => {},
    refresh: async () => {},
    disconnect: async () => {},
  }
  let clock = new Date("2026-11-10T10:00:00Z")
  const now = () => clock
  const hooks: RegulationsHooks = {}
  const service = createRegulationsService({
    db,
    directory,
    collab,
    collabUrl: "ws://x",
    legal: localLegalSource(legal),
    now,
    hooks,
  })
  const diff = createDiffService({ db, regulations: service, summarizer: fakeSummarizer(), now })
  hooks.sentToApproval = async (id, by) => {
    await diff.generate(id, by)
  }
  const official = await (async () => {
    const pdf = await PDFDocument.create()
    pdf.addPage()
    return pdf.save()
  })()
  const repo = fakeGitHub({
    ciDelayMs: 100,
    releaseDelayMs: 100,
    buildRelease: async () => [{ name: "sample.pdf", content: official }],
  })
  const emails: { to: string; cc?: string[]; kind: string; replyTo?: string; attachments: number }[] = []
  const posts: { files: string[]; text: string }[] = []
  let botUp = false
  const keys: string[] = []
  const emailProps: Parameters<EmanationNotifier["email"]>[0]["props"][] = []
  const attachmentNames: string[][] = []
  const notifier: EmanationNotifier = {
    email: async (input) => {
      emailProps.push(input.props)
      attachmentNames.push(input.attachments.map((a) => a.filename))
      emails.push({
        to: input.to,
        cc: input.cc,
        kind: "emanazione",
        replyTo: input.replyTo?.address,
        attachments: input.attachments.length,
      })
    },
    delegaEmail: async (input) => {
      emails.push({ to: input.to, kind: `delega:${input.props.change}`, attachments: 0 })
    },
    telegram: async (payload) => {
      keys.push(payload.idempotencyKey)
      if (!botUp) throw new Error("Il bot Telegram non è connesso")
      posts.push({ files: payload.files.map((f) => f.filename), text: payload.text })
      return { messageIds: [101, 102] }
    },
  }
  const emanation = createEmanationService({
    db,
    regulations: service,
    diff,
    github: repo.client,
    collab,
    directory,
    notifier,
    config: {
      baseBranch: "main",
      emailTo: "soci@example.org",
      // soci@ itself is dropped from CC.
      emailCc: ["direttivo@example.org", "probiviri@example.org", "soci@example.org"],
      replyTo: "direttivo@example.org",
      direttivoEmail: "direttivo@example.org",
      telegram: { chatId: -100123, topicId: 7 },
      webUrl: (id) => `https://admin.example.org/regolamenti/${id}`,
      pollSeconds: 0,
    },
    now,
  })
  hooks.delegaChanged = (id, change) => emanation.delegaChanged(id, change)
  const until = async (what: string, fn: () => Promise<boolean>) => {
    for (let i = 0; i < 100; i++) {
      await emanation.tick()
      if (await fn()) return
      await wait(30)
    }
    throw new Error(`timed out: ${what}`)
  }

  const seg = await as("segretario")
  const pres = await as("presidente")
  const dir = await as("direttivo")
  const delegato = await as("delegato")
  await service.syncDocuments(seg)
  const versionId = (await service.listVersions(seg, "sample"))[0].id

  // ---- A modifica, approved, emanated ----
  const a = await service.createDraft(dir, {
    documentKey: "sample",
    title: "Maggioranze",
    from: { kind: "version", id: versionId },
    kind: "modifica",
  })
  const base = await text(a.id)
  await write(a.id, { ...base, "parti/primo.tex": base["parti/primo.tex"].replace("i due terzi", "i tre quarti") })
  await service.transition(dir, { draftId: a.id, to: "in_approvazione" })
  await diff.settled(a.id)
  await service.transition(pres, {
    draftId: a.id,
    to: "approvata",
    delibera: { body: "consiglio_direttivo", date: "2026-11-09" },
  })
  await rejects(emanation.start(dir, a.id), "FORBIDDEN")
  assert.deepEqual(
    [(await service.getDraft(pres, a.id)).can.emanate, (await service.getDraft(pres, a.id)).can.emanateBlockedBy],
    [true, null]
  )
  const started = await emanation.start(pres, a.id)
  assert.equal(started.steps[0].key, "pr")
  // While it waits on CI, retry just checks GitHub again.
  assert.equal((await emanation.retry(pres, a.id)).steps.find((x) => x.key === "pr")?.state, "done")
  await rejects(emanation.start(pres, a.id), "CONFLICT")
  await until(
    "the PR merged, tagged and released",
    async () => (await emanation.get(pres, a.id)).steps.find((s) => s.key === "email")?.state === "done"
  )
  // The bot is down: email sent, Telegram failed and waiting for a retry.
  const failed = await emanation.get(pres, a.id)
  assert.equal(failed.status, "failed")
  assert.equal(failed.steps.find((s) => s.key === "telegram")?.detail, "Il bot Telegram non è connesso")
  const mainFiles = repo.files("main")
  assert.ok(String(mainFiles.get("sample/parti/primo.tex")).includes("i tre quarti"))
  assert.ok(String(mainFiles.get("sample/main.tex")).includes("\\approvazione{direttivo}{2026-11-09}"))
  assert.deepEqual(failed.steps.map((s) => [s.key, s.state]).slice(0, 6), [
    ["pr", "done"],
    ["checks", "done"],
    ["merge", "done"],
    ["tag", "done"],
    ["release", "done"],
    ["email", "done"],
  ])
  assert.equal(failed.tag, "sample-v2026.11.09")
  assert.ok(repo.log.includes("auto-merge #1") && repo.log.includes("merged #1"))
  assert.ok(repo.releases[0].assets.some((x) => x.name === "differenze-sample-v2026.11.09.pdf"))
  const [published] = await db.select().from(versions).where(eq(versions.tag, "sample-v2026.11.09"))
  assert.ok(published.pdfBlob && published.releaseUrl)
  const draftAfter = await service.getDraft(pres, a.id)
  assert.equal(draftAfter.state, "emanata")
  assert.ok(draftAfter.notifiedAt)
  assert.deepEqual(
    draftAfter.deadlines.map((x) => x.key),
    ["opposizione"]
  )
  checked.push(
    "a PR with the generated sources auto-merges after CI, then the tag, the release with the differences PDF, the version"
  )

  assert.deepEqual(emails, [
    {
      to: "soci@example.org",
      cc: ["direttivo@example.org", "probiviri@example.org"],
      kind: "emanazione",
      replyTo: "direttivo@example.org",
      attachments: 2,
    },
  ])
  // The record names everyone the notice went to, CC included; the step says so too.
  const [emailRow] = (await db.select().from(notifications).where(eq(notifications.draftId, a.id))).filter(
    (n) => n.channel === "email"
  )
  assert.deepEqual(emailRow.recipients, ["soci@example.org", "direttivo@example.org", "probiviri@example.org"])
  assert.equal(
    (await emanation.get(pres, a.id)).steps.find((s) => s.key === "email")?.detail,
    "soci@example.org (CC: direttivo@example.org, probiviri@example.org)"
  )
  botUp = true
  const resumed = await emanation.retry(pres, a.id)
  assert.equal(resumed.status, "done")
  assert.equal(posts.length, 1)
  assert.deepEqual(posts[0].files, ["sample.pdf", "differenze-sample-v2026.11.09.pdf"])
  // The failed attempt and the retry carried the same idempotency key: the notification's id.
  assert.equal(keys.length, 2)
  assert.equal(keys[0], keys[1])
  const [telegramRow] = (await db.select().from(notifications).where(eq(notifications.draftId, a.id))).filter(
    (n) => n.channel === "telegram"
  )
  assert.equal(keys[0], telegramRow.id)
  assert.ok(posts[0].text.includes("Pareri contrari e ricorsi entro il 20/11/2026"))
  // Self-contained for the Soci: both PDFs attached and named, no repository link, the dashboard only as an extra.
  assert.deepEqual(attachmentNames[0], ["sample.pdf", "differenze-sample-v2026.11.09.pdf"])
  assert.deepEqual(emailProps[0].attached, { official: "sample.pdf", differences: "differenze-sample-v2026.11.09.pdf" })
  assert.equal(emailProps[0].dashboardUrl, `https://admin.example.org/regolamenti/${a.id}`)
  assert.ok(emailProps[0].categories.length > 0)
  assert.ok(!JSON.stringify(emailProps[0]).includes("github.com"))
  assert.ok(!posts[0].text.includes("github.com"))
  assert.ok(!posts[0].text.includes('href=""'))
  assert.ok(posts[0].text.includes("In allegato il testo ufficiale (sample.pdf) e il documento delle differenze"))
  assert.ok(
    posts[0].text.includes(
      `Per chi ha accesso alla dashboard: <a href="https://admin.example.org/regolamenti/${a.id}">`
    )
  )
  // Resuming didn't send the email again, and the records are the proof.
  assert.equal(emails.length, 1)
  const records = await db.select().from(notifications).where(eq(notifications.draftId, a.id))
  assert.deepEqual(records.map((r) => [r.channel, r.status, r.attempts]).sort(), [
    ["email", "sent", 1],
    ["telegram", "sent", 2],
  ])
  await rejects(emanation.retry(pres, a.id), "PRECONDITION_FAILED")
  await emanation.advance(a.id)
  assert.equal(emails.length + posts.length, 2)
  checked.push("a failed Telegram post resumes on retry; nothing is sent twice and every send is recorded")

  // ---- A draft started before that emanation would undo it: blocked until the new version is merged in ----
  const stale = await service.createDraft(dir, {
    documentKey: "sample",
    title: "Vecchia",
    from: { kind: "version", id: versionId },
    kind: "modifica",
  })
  const staleView = await service.getDraft(dir, stale.id)
  assert.match(
    staleView.can.transitions[0].blockedBy ?? "",
    /versione superata \(import.*\): unisci prima la versione in vigore v2026\.11\.09/
  )
  await rejects(
    service.transition(dir, { draftId: stale.id, to: "in_approvazione" }),
    "PRECONDITION_FAILED",
    /superata/
  )
  const latestVersion = (await service.listVersions(seg, "sample"))[0]
  await service.applyMerge(dir, {
    targetDraftId: stale.id,
    source: { kind: "version", id: latestVersion.id },
    resolutions: {},
  })
  assert.ok((await text(stale.id))["parti/primo.tex"].includes("i tre quarti"))
  assert.equal((await service.getDraft(dir, stale.id)).can.transitions[0].blockedBy, null)
  await service.deleteDraft(dir, stale.id)
  checked.push("a draft based on a superseded version can't go to approval until the version in force is merged in")

  // ---- A rettifica on a delega, the same day as another emanation ----
  await service.createDelega(seg, { userId: "delegato", documentKey: "sample" })
  assert.deepEqual(emails.at(-1), { to: "direttivo@example.org", kind: "delega:created", attachments: 0 })
  const newest = (await service.listVersions(seg, "sample"))[0]
  assert.equal(newest.tag, "sample-v2026.11.09")
  const oldR = await service.createDraft(delegato, {
    documentKey: "sample",
    title: "Vecchia rettifica",
    from: { kind: "version", id: versionId },
    kind: "rettifica",
  })
  const oldView = await service.getDraft(delegato, oldR.id)
  assert.equal(oldView.can.emanate, false)
  // The delegate can't merge: they're told what they can do instead.
  assert.match(
    oldView.can.emanateBlockedBy ?? "",
    /versione superata \(import.*\): crea una nuova rettifica dalla versione in vigore v2026\.11\.09\./
  )
  await rejects(emanation.start(delegato, oldR.id), "PRECONDITION_FAILED", /superata/)
  const r = await service.createDraft(delegato, {
    documentKey: "sample",
    title: "Refusi",
    from: { kind: "version", id: newest.id },
    kind: "rettifica",
  })
  const rFiles = await text(r.id)
  await write(r.id, {
    ...rFiles,
    "parti/secondo.tex": rFiles["parti/secondo.tex"].replace("gestiti dagli Admin", "gestiti dagli admin"),
  })
  clock = new Date("2026-11-09T15:00:00Z")
  await emanation.start(delegato, r.id)
  await until("the rettifica is done", async () => (await emanation.get(delegato, r.id)).status === "done")
  const rv = await emanation.get(delegato, r.id)
  assert.equal(rv.tag, "sample-v2026.11.09.2")
  assert.ok(String(repo.files("main").get("sample/main.tex")).includes("\\rettifica[Davide Delegato]{2026-11-09}"))
  assert.ok(String(repo.files("main").get("sample/main.tex")).includes("\\approvazione{direttivo}{2026-11-09}"))
  const rd = await service.getDraft(delegato, r.id)
  assert.deepEqual(
    [rd.state, rd.delibera?.kind, rd.delibera?.kind === "rettifica" && rd.delibera.onBehalfOf?.id],
    ["emanata", "rettifica", "segretario"]
  )
  assert.ok(emails.some((e) => e.kind === "delega:used" && e.to === "segretario@example.org"))
  assert.ok(!posts.at(-1)?.text.includes("Pareri contrari"))
  checked.push(
    "a delegate's rettifica skips approval, says so in the sources, notifies the Segretario, and gets the .2 tag"
  )

  const [row] = await db.select().from(drafts).where(eq(drafts.id, r.id))
  assert.ok(row.frozenFiles)
  checked.push("the emanated text stays frozen")
  console.log(JSON.stringify({ checked }))
} finally {
  await client.close()
  await admin.unsafe(`DROP DATABASE ${databaseName} WITH (FORCE)`)
  await admin.close()
}
