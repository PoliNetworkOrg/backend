import { randomUUID } from "node:crypto"
import type { Actor } from "@polinetwork/auth-kit"
import { beforeAll, describe, expect, it, vi } from "vitest"
import type { CatalogueCourse, Profile, ProfileInput } from "@/associations/contract"
import { type Record as AssociationRecord, fingerprint } from "@/associations/service"
import type { Context } from "@/trpc"
import { harness, outsider, owner, profile, staff } from "./associations-fixture"

vi.mock("@/audit/store", () => ({ writeAuditEvent: async () => {} }))

Object.assign(process.env, {
  NODE_ENV: "test",
  ENCRYPTION_KEY: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
  DB_HOST: "localhost",
  DB_USER: "postgres",
  DB_PASS: "postgres",
  DB_NAME: "test",
})

const course = (code: number, patch: Partial<CatalogueCourse> = {}): CatalogueCourse => ({
  code,
  name: `Corso ${code}`,
  level: "bachelor",
  school: "3i",
  regulation: "96/23",
  campuses: ["Milano Leonardo"],
  active: true,
  ...patch,
})
const CATALOGUE = [
  course(358, { name: "Ingegneria Informatica" }),
  course(366, { name: "Ingegneria Matematica", campuses: ["Milano Leonardo", "Milano Bovisa"] }),
  course(1, { name: "Architettura", school: "auic", level: "master", campuses: ["Piacenza"] }),
  // No longer offered: its campus is not offered either.
  course(900, { name: "Corso chiuso", active: false, campuses: ["Mantova"] }),
  course(901, { name: "Altro corso chiuso", active: false }),
]
const catalogue = async () => structuredClone(CATALOGUE)

let makeRouter: typeof import("@/associations/router").createAssociationRouter
let readRecord: typeof import("@/associations/store-pg").readRecord
let cachedCatalogue: typeof import("@/associations/courses").cachedCatalogue
beforeAll(async () => {
  ;({ createAssociationRouter: makeRouter } = await import("@/associations/router"))
  ;({ readRecord } = await import("@/associations/store-pg"))
  ;({ cachedCatalogue } = await import("@/associations/courses"))
})
function context(sub: string, permissions: string[] = []): Context {
  const actor: Actor = { kind: "user", sub, client: "admin", telegramId: null }
  return {
    auth: { kind: "token", actor, scopes: new Set(["backend:admin"]) },
    access: {
      has: (_, permission) => permissions.includes(permission),
      current: () => null,
      subjectBySub: () => undefined,
      subjectByTelegramId: () => undefined,
      status: () => ({ fresh: true, generation: 1, subjects: 1, lastSyncAt: 1 }),
    },
  }
}
const approver = ["admin:access", "associations:review"]

/** A registered association with `published` as its published profile. */
async function setup(published?: Partial<Profile>, courses = catalogue) {
  const h = harness({ catalogue: courses })
  const id = await h.registered()
  if (published) {
    const row = h.rows.get(id)!
    row.published = { ...row.profile, ...published }
    row.profile = row.published
  }
  const router = makeRouter(h.service)
  const caller = (sub: string, permissions: string[] = []) => router.createCaller(context(sub, permissions))
  const save = (patch: Partial<Profile>) =>
    caller(owner.sub).command({
      id,
      revision: h.rows.get(id)!.revision,
      commandId: randomUUID(),
      action: "save",
      // The working profile, once there is one.
      requestId:
        h.rows.get(id)!.requests.find((q) => q.kind === "content" && ["draft", "changes"].includes(q.status))?.id ??
        null,
      profile: { ...profile, ...patch },
      explanation: "Aggiornamento",
    })
  return { h, id, caller, save }
}

describe("Courses and campuses on an association's profile", () => {
  it("reads a profile stored before courses existed with none, and cross-programme off", () => {
    const { courses: _, crossProgramme: __, campuses: ___, ...old } = profile
    const record = {
      ...structuredClone(harnessRecord()),
      profile: old as Profile,
      published: old as Profile,
      requests: [{ ...harnessRecord().requests[0], profile: old as Profile }],
    }
    const read = readRecord(record)
    const empty = { courses: [], crossProgramme: false, campuses: [] }
    expect(read.profile).toMatchObject(empty)
    expect(read.published).toMatchObject(empty)
    expect(read.requests[0].profile).toMatchObject(empty)
  })

  it("refuses unknown courses and campuses, courses no longer offered, and cross-programme with courses", async () => {
    const { save, caller } = await setup()
    await expect(save({ courses: [12345] })).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: "Unknown course 12345",
    })
    await expect(save({ courses: [900] })).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: "Course 900 is no longer offered",
    })
    // The campus of a course no longer offered is not offered either.
    await expect(save({ campuses: ["Mantova"] })).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: "Unknown campus Mantova",
    })
    await expect(save({ crossProgramme: true, courses: [358] })).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: "A cross-programme association lists no courses",
    })
    // The same rules when registering, and when the Direttivo publishes directly.
    await expect(
      caller(outsider.sub).create({
        profile: { ...profile, courses: [901] },
        explanation: "Rappresento l'associazione",
        submit: true,
        commandId: randomUUID(),
      })
    ).rejects.toMatchObject({ message: "Course 901 is no longer offered" })
    await expect(save({ courses: [358, 358] })).rejects.toMatchObject({ code: "BAD_REQUEST" })
    expect(await save({ courses: [358, 366], campuses: ["Milano Bovisa"] })).toHaveProperty("id")
    expect(await save({ crossProgramme: true, campuses: ["Piacenza"] })).toHaveProperty("id")
  })

  it("keeps a course no longer offered on a profile whose published version lists it", async () => {
    const { h, id, save, caller } = await setup({ courses: [900, 358], campuses: ["Mantova"] })
    // So does a campus that only courses no longer offered list.
    expect(await save({ courses: [900, 358], campuses: ["Mantova"] })).toHaveProperty("id")
    // Still not choosable for the first time, even next to one already published.
    await expect(save({ courses: [900, 901] })).rejects.toMatchObject({ message: "Course 901 is no longer offered" })
    const publish = (courses: number[]) =>
      caller(staff.sub, approver).command({
        id,
        revision: h.rows.get(id)!.revision,
        commandId: randomUUID(),
        action: "publish",
        profile: { ...profile, courses },
        note: "",
      })
    await expect(publish([901])).rejects.toMatchObject({ message: "Course 901 is no longer offered" })
    await publish([358])
    expect(h.rows.get(id)!.published?.courses).toEqual([358])
    // Once the published profile drops it, it cannot come back.
    await expect(save({ courses: [900] })).rejects.toMatchObject({ message: "Course 900 is no longer offered" })
  })

  it("lists the courses still offered, sorted, and those no longer offered that a visible profile names", async () => {
    const { h, id, save, caller } = await setup({ courses: [900] })
    const codes = async (sub: string, permissions: string[] = []) =>
      (await caller(sub, permissions).courses()).courses.map((c) => c.code)
    // auic before 3i; within 3i, by level then name. 900 is published, so anyone can read its name.
    expect(await codes(outsider.sub)).toEqual([1, 900, 358, 366])
    expect((await caller(outsider.sub).courses()).campuses).toEqual(["Milano Bovisa", "Milano Leonardo", "Piacenza"])
    // A working profile naming 901 (as an old record might) is read by its representatives and approvers only.
    await save({ courses: [900] })
    const draft = h.rows.get(id)!.requests.find((q) => q.kind === "content")!
    draft.profile = { ...draft.profile!, courses: [901] }
    expect(await codes(owner.sub)).toContain(901)
    expect(await codes(staff.sub, approver)).toContain(901)
    expect(await codes(outsider.sub)).not.toContain(901)
  })

  it("tells the two codes of one degree apart by regulation, and stores both as chosen", async () => {
    const degree = { name: "Ingegneria Informatica" }
    const twice = [course(358, { ...degree, regulation: "270" }), course(531, degree)]
    const { h, id, save, caller } = await setup({}, async () => structuredClone(twice))
    expect((await caller(owner.sub).courses()).courses).toMatchObject([
      { code: 358, ...degree, regulation: "270", active: true },
      { code: 531, ...degree, regulation: "96/23", active: true },
    ])
    await save({ courses: [531, 358] })
    expect(h.rows.get(id)!.requests.find((q) => q.kind === "content")?.profile?.courses).toEqual([531, 358])
  })

  it("carries the published courses in the directory", async () => {
    const { h } = await setup({ courses: [358], campuses: ["Milano Leonardo"] })
    expect(await h.service.directory(owner)).toMatchObject([
      { courses: [358], crossProgramme: false, campuses: ["Milano Leonardo"] },
    ])
  })

  it("carries a registered association not on the website yet in the directory, with no courses", async () => {
    const { h, id, caller } = await setup()
    expect(h.rows.get(id)!.published).toBeNull()
    expect(await caller(outsider.sub).directory()).toMatchObject([
      { id, name: profile.name, logo: null, courses: [], crossProgramme: false, campuses: [] },
    ])
    expect((await caller(outsider.sub).courses()).courses.map((c) => c.code)).toEqual([1, 358, 366])
  })

  describe("a client that does not know the course fields", () => {
    const { courses: _, crossProgramme: __, campuses: ___, ...oldFormat } = profile
    const places = (p?: Profile | null) =>
      p && { courses: p.courses, crossProgramme: p.crossProgramme, campuses: p.campuses }
    /** Commands through the router, so that the input is parsed as the admin sends it. */
    async function writing(published?: Partial<Profile>) {
      const { h, id, caller } = await setup(published)
      const send = (sub: string, permissions: string[], action: object) =>
        caller(sub, permissions).command({
          id,
          revision: h.rows.get(id)!.revision,
          commandId: randomUUID(),
          ...action,
        } as never)
      const content = () => h.rows.get(id)!.requests.find((q) => q.kind === "content")
      return {
        row: () => h.rows.get(id)!,
        content,
        publish: (p: ProfileInput) => send(staff.sub, approver, { action: "publish", profile: p, note: "" }),
        save: (p: ProfileInput) =>
          send(owner.sub, [], {
            action: "save",
            requestId: content()?.id ?? null,
            profile: p,
            explanation: "Aggiornamento",
          }),
      }
    }

    it("keeps the published ones when it publishes, and clears them only when told to", async () => {
      // 900 is no longer offered: kept, as the published profile lists it.
      const { row, publish } = await writing({ courses: [358, 900], campuses: ["Milano Leonardo"] })
      await publish({ ...oldFormat, descriptionIt: "Nuova descrizione" })
      expect(row().published?.descriptionIt).toBe("Nuova descrizione")
      const kept = { courses: [358, 900], crossProgramme: false, campuses: ["Milano Leonardo"] }
      expect(places(row().published)).toEqual(kept)
      expect(places(row().profile)).toEqual(kept)
      await publish({ ...oldFormat, courses: [], campuses: [] })
      expect(places(row().published)).toEqual({ courses: [], crossProgramme: false, campuses: [] })
    })

    it("keeps those of the draft it edits, and starts a new one from the published profile", async () => {
      const { content, save } = await writing({ crossProgramme: true, campuses: ["Piacenza"] })
      await save({ ...oldFormat, descriptionIt: "Bozza" })
      expect(places(content()?.profile)).toEqual({ courses: [], crossProgramme: true, campuses: ["Piacenza"] })
      await save({ ...oldFormat, courses: [366], crossProgramme: false, campuses: ["Milano Bovisa"] })
      await save({ ...oldFormat, descriptionIt: "Bozza corretta" })
      expect(content()?.profile?.descriptionIt).toBe("Bozza corretta")
      expect(places(content()?.profile)).toEqual({ courses: [366], crossProgramme: false, campuses: ["Milano Bovisa"] })
    })

    it("keeps the registered ones before anything is published", async () => {
      const { row, content, save } = await writing()
      row().profile = { ...profile, courses: [358], campuses: ["Piacenza"] }
      await save(oldFormat)
      expect(places(content()?.profile)).toEqual({ courses: [358], crossProgramme: false, campuses: ["Piacenza"] })
    })

    it("finds the receipt of its own retry, which an explicit clearing does not match", async () => {
      const { h, id } = await setup({ courses: [358] })
      const publish = {
        id,
        revision: h.rows.get(id)!.revision,
        commandId: randomUUID(),
        action: "publish" as const,
        profile: oldFormat,
        note: "",
      }
      await h.service.command(staff, publish)
      expect(await h.service.command(staff, publish)).toMatchObject({ replayed: true })
      await expect(
        h.service.command(staff, { ...publish, profile: { ...oldFormat, courses: [] } })
      ).rejects.toMatchObject({ code: "CONFLICT" })
      expect(h.rows.get(id)!.published?.courses).toEqual([358])
    })
  })

  it("answers a retry of a saved write even once the catalogue has changed, or cannot be read", async () => {
    let offered = structuredClone(CATALOGUE)
    let failing = false
    const h = harness({
      catalogue: async () => {
        if (failing) throw new Error("Catalogue unavailable")
        return structuredClone(offered)
      },
    })
    const registration = {
      profile: { ...profile, courses: [358] },
      explanation: "Rappresento l'associazione",
      submit: false,
      commandId: randomUUID(),
    }
    const { id } = await h.service.create(owner, registration)
    // 358 is retired after the registration was saved: its retry still answers with it, a new one is refused.
    offered = offered.map((c) => (c.code === 358 ? { ...c, active: false } : c))
    expect(await h.service.create(owner, registration)).toEqual({ id })
    await expect(h.service.create(owner, { ...registration, commandId: randomUUID() })).rejects.toMatchObject({
      message: "Course 358 is no longer offered",
    })

    offered = structuredClone(CATALOGUE)
    const registered = await h.registered()
    const save = {
      id: registered,
      revision: h.rows.get(registered)!.revision,
      commandId: randomUUID(),
      action: "save" as const,
      requestId: null,
      profile: { ...profile, courses: [366] },
      explanation: "Aggiornamento",
    }
    const saved = await h.service.command(owner, save)
    failing = true
    expect(await h.service.command(owner, save)).toEqual({ ...saved, replayed: true })
    const draft = h.rows.get(registered)!.requests.find((q) => q.kind === "content")!.id
    await expect(
      h.service.command(owner, {
        ...save,
        revision: h.rows.get(registered)!.revision,
        requestId: draft,
        commandId: randomUUID(),
      })
    ).rejects.toThrow("Catalogue unavailable")
  })

  it("answers a retry without waiting for the catalogue", async () => {
    let stalled = false
    const h = harness({
      catalogue: () => (stalled ? new Promise<never>(() => {}) : Promise.resolve(structuredClone(CATALOGUE))),
    })
    const registration = {
      profile: { ...profile, courses: [358] },
      explanation: "Rappresento l'associazione",
      submit: false,
      commandId: randomUUID(),
    }
    const { id: created } = await h.service.create(owner, registration)
    const id = await h.registered()
    const write = (action: object) => ({ id, revision: h.rows.get(id)!.revision, commandId: randomUUID(), ...action })
    const save = write({
      action: "save",
      requestId: null,
      profile: { ...profile, courses: [366] },
      explanation: "Aggiornamento",
    }) as never
    const saved = await h.service.command(owner, save)
    const publish = write({ action: "publish", profile: { ...profile, courses: [358] }, note: "" }) as never
    const published = await h.service.command(staff, publish)
    const requestId = h.rows.get(id)!.requests.find((q) => q.kind === "content")!.id
    await h.command(owner, id, { action: "submit", requestId })
    const approve = write({ action: "review", requestId, decision: "approve", reason: "Verificata" }) as never
    const approved = await h.service.command(staff, approve)

    // The catalogue no longer answers: retries are answered by their receipts all the same.
    stalled = true
    expect(await h.service.create(owner, registration)).toEqual({ id: created })
    expect(await h.service.command(owner, save)).toEqual({ ...saved, replayed: true })
    expect(await h.service.command(staff, publish)).toEqual({ ...published, replayed: true })
    expect(await h.service.command(staff, approve)).toEqual({ ...approved, replayed: true })
  })

  it("matches the receipts of writes saved before courses and contacts existed", async () => {
    const h = harness({ catalogue })
    // As fingerprinted before the course fields and the contacts: the profile without them.
    const { courses: _, crossProgramme: __, campuses: ___, contacts: _______, ...old } = profile
    const registration = { profile, explanation: "Rappresento l'associazione", submit: false, commandId: randomUUID() }
    const { id } = await h.service.create(owner, registration)
    const { commandId: ____, ...created } = registration
    h.rows.get(id)!.creationFingerprint = fingerprint({ ...created, profile: old })
    expect(await h.service.create(owner, registration)).toEqual({ id })

    const registered = await h.registered()
    const save = {
      id: registered,
      revision: h.rows.get(registered)!.revision,
      commandId: randomUUID(),
      action: "save" as const,
      requestId: null,
      // An older client leaves the fields out, before and after the release.
      profile: old,
      explanation: "Aggiornamento",
    }
    const saved = await h.service.command(owner, save)
    const row = h.rows.get(registered)!
    const receipt = row.commands.at(-1)!
    if (typeof receipt === "string") throw new Error("Expected a command receipt")
    const { commandId: _____, revision: ______, ...payload } = save
    receipt.fingerprint = fingerprint(payload)
    expect(await h.service.command(owner, save)).toEqual({ ...saved, replayed: true })
    // A different profile under the same command is still a conflict.
    await expect(h.service.command(owner, { ...save, profile: { ...profile, courses: [358] } })).rejects.toMatchObject({
      code: "CONFLICT",
    })
  })

  it("approves a proposed profile only with courses the published one still allows", async () => {
    const { h, id, save, caller } = await setup({ courses: [900, 358] })
    // Kept while it is published, then dropped by the Direttivo before the proposal is approved.
    await save({ courses: [900] })
    const requestId = h.rows.get(id)!.requests.find((q) => q.kind === "content")!.id
    const command = (action: object) =>
      caller(staff.sub, approver).command({
        id,
        revision: h.rows.get(id)!.revision,
        commandId: randomUUID(),
        ...action,
      } as never)
    await caller(owner.sub).command({
      id,
      revision: h.rows.get(id)!.revision,
      commandId: randomUUID(),
      action: "submit",
      requestId,
    })
    await command({ action: "publish", profile: { ...profile, courses: [358] }, note: "" })
    await expect(
      command({ action: "review", requestId, decision: "approve", reason: "Verificata" })
    ).rejects.toMatchObject({ message: "Course 900 is no longer offered" })
    expect(h.rows.get(id)!.published?.courses).toEqual([358])
  })

  it("reads the catalogue for an approval only when the proposed profile names courses or campuses", async () => {
    let reads = 0
    const h = harness({
      catalogue: async () => {
        reads++
        return structuredClone(CATALOGUE)
      },
    })
    // Approving the registration: no profile to check.
    const id = await h.registered()
    expect(reads).toBe(0)
    const propose = async (patch: Partial<Profile>) => {
      const before = reads
      await h.command(owner, id, {
        action: "save",
        requestId: null,
        profile: { ...profile, ...patch },
        explanation: "Aggiornamento",
      })
      const requestId = h.rows.get(id)!.requests.find((q) => q.kind === "content" && q.status === "draft")!.id
      await h.command(owner, id, { action: "submit", requestId })
      const saved = reads
      await h.command(staff, id, { action: "review", requestId, decision: "approve", reason: "Verificata" })
      return { saving: saved - before, approving: reads - saved }
    }
    expect(await propose({ descriptionIt: "Senza corsi" })).toEqual({ saving: 0, approving: 0 })
    expect(await propose({ courses: [358] })).toEqual({ saving: 1, approving: 1 })
  })

  it("reads the catalogue once while it is fresh", async () => {
    let loads = 0
    const cached = cachedCatalogue(async () => {
      loads++
      return CATALOGUE
    }, 60_000)
    await Promise.all([cached(), cached()])
    await cached()
    expect(loads).toBe(1)
  })
})

function harnessRecord(): AssociationRecord {
  return {
    id: randomUUID(),
    legacyId: null,
    revision: 0,
    creator: owner.sub,
    registered: true,
    status: "active",
    profile,
    published: profile,
    members: [],
    requests: [
      {
        id: randomUUID(),
        redirectId: null,
        kind: "content",
        status: "draft",
        by: owner.sub,
        byName: owner.name,
        explanation: "",
        response: "",
        profile,
        targetSub: null,
        targetName: null,
        targetEmail: "",
        role: "responsible",
        email: "",
        remove: false,
        accepted: false,
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
        decidedBy: null,
      },
    ],
    events: [],
    invitations: [],
    contacts: [],
    staleContacts: [],
    collaboration: { open: false, contactId: null, updatedAt: null },
    notes: "",
    commands: [],
  }
}
