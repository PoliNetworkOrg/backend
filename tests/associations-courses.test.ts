import { randomUUID } from "node:crypto"
import type { Actor } from "@polinetwork/auth-kit"
import { beforeAll, describe, expect, it, vi } from "vitest"
import type { CatalogueCourse, Profile } from "@/associations/contract"
import type { Record as AssociationRecord } from "@/associations/service"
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
async function setup(published?: Partial<Profile>) {
  const h = harness({ catalogue })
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

  it("carries the published courses in the directory", async () => {
    const { h } = await setup({ courses: [358], campuses: ["Milano Leonardo"] })
    expect(await h.service.directory()).toMatchObject([
      { courses: [358], crossProgramme: false, campuses: ["Milano Leonardo"] },
    ])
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
    notes: "",
    commands: [],
  }
}
