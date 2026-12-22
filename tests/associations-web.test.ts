import { beforeAll, expect, it, vi } from "vitest"
import type { CatalogueCourse, Profile } from "@/associations/contract"
import type { Record as AssociationRecord } from "@/associations/service"
import type { Context } from "@/trpc"
import { profile } from "./associations-fixture"

const state = vi.hoisted(() => ({
  records: [] as unknown[],
  catalogueReads: 0,
  catalogueDown: false,
  catalogueStuck: false,
}))
vi.mock("@/associations", () => ({
  associationStore: { published: async () => structuredClone(state.records) },
  associationEvents: { upcoming: async () => [] },
  courseCatalogue: async () => {
    state.catalogueReads++
    if (state.catalogueDown) throw new Error("catalogue unavailable")
    if (state.catalogueStuck) return new Promise<never>(() => {})
    return [
      {
        code: 358,
        name: "Ingegneria Informatica",
        level: "bachelor",
        school: "3i",
        regulation: "270",
        campuses: [],
        active: true,
      },
      {
        code: 531,
        name: "Ingegneria Informatica",
        level: "bachelor",
        school: "3i",
        regulation: "96/23",
        campuses: [],
        active: true,
      },
      {
        code: 900,
        name: "Corso chiuso",
        level: "master",
        school: "auic",
        regulation: "270",
        campuses: [],
        active: false,
      },
      {
        code: 366,
        name: "Ingegneria Matematica",
        level: "bachelor",
        school: "3i",
        regulation: "96/23",
        campuses: [],
        active: true,
      },
    ] satisfies CatalogueCourse[]
  },
}))

Object.assign(process.env, {
  NODE_ENV: "test",
  ENCRYPTION_KEY: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
  DB_HOST: "localhost",
  DB_USER: "postgres",
  DB_PASS: "postgres",
  DB_NAME: "test",
})
let router: typeof import("@/routers/web/associations").default
beforeAll(async () => {
  ;({ default: router } = await import("@/routers/web/associations"))
})
const website: Context = {
  auth: { kind: "token", actor: { kind: "service", client: "web" }, scopes: new Set(["backend:public:read"]) },
}

const record = (legacyId: number, published: Profile, working: Profile = published) =>
  ({
    id: crypto.randomUUID(),
    legacyId,
    revision: 1,
    creator: "owner",
    registered: true,
    status: "active",
    profile: working,
    published,
    members: [],
    requests: [],
    events: [],
    invitations: [],
    contacts: [],
    staleContacts: [],
    collaboration: { open: false, contactId: null, updatedAt: null },
    notes: "",
    commands: [],
  }) satisfies AssociationRecord

it("names the published profile's courses on the website, never those of a profile under review", async () => {
  state.records = [
    record(
      1,
      { ...profile, courses: [900, 531, 358], campuses: ["Milano Leonardo"] },
      { ...profile, courses: [366], campuses: ["Piacenza"] }
    ),
    record(2, { ...profile, name: "Trasversale", crossProgramme: true }),
  ]
  const [listed, cross] = await router.createCaller(website).getAllAssociations()
  expect(listed).toMatchObject({
    courses: [
      { code: 900, name: "Corso chiuso", level: "master", school: "auic", regulation: "270" },
      { code: 531, name: "Ingegneria Informatica", level: "bachelor", school: "3i", regulation: "96/23" },
      { code: 358, name: "Ingegneria Informatica", level: "bachelor", school: "3i", regulation: "270" },
    ],
    crossProgramme: false,
    campuses: ["Milano Leonardo"],
  })
  expect(cross).toMatchObject({ courses: [], crossProgramme: true, campuses: [] })
})

it("gives the website the published profile's public contacts only, without whom they are linked to", async () => {
  const contact = (visibility: "public" | "associations", label: string) => ({
    id: crypto.randomUUID(),
    function: "events" as const,
    label,
    email: "eventi@example.org",
    name: "",
    phone: "",
    visibility,
    linkedSub: "owner",
  })
  const shown = { ...contact("public", "Eventi"), visibility: "public" as const }
  const proposed = { ...contact("public", "Proposto"), visibility: "public" as const }
  state.records = [
    {
      ...record(1, { ...profile, contacts: [shown] }, { ...profile, contacts: [proposed] }),
      contacts: [contact("associations", "Riservato")],
    },
  ]
  const [listed] = await router.createCaller(website).getAllAssociations()
  expect(listed?.contacts).toEqual([
    { function: "events", label: "Eventi", email: "eventi@example.org", name: "", phone: "" },
  ])
})

it("does not read the catalogue when no published profile names a course", async () => {
  state.records = [record(1, profile)]
  state.catalogueReads = 0
  expect(await router.createCaller(website).getAllAssociations()).toMatchObject([{ courses: [] }])
  expect(state.catalogueReads).toBe(0)
})

it("still lists every association when the catalogue cannot be read, leaving out only the courses", async () => {
  state.records = [
    record(1, { ...profile, courses: [358], campuses: ["Milano Leonardo"] }),
    record(2, { ...profile, name: "Senza corsi" }),
  ]
  state.catalogueDown = true
  try {
    const [named, plain] = await router.createCaller(website).getAllAssociations()
    // Undefined: the field is left out of the JSON the website reads.
    expect(named?.courses).toBeUndefined()
    expect(named).toMatchObject({ campuses: ["Milano Leonardo"], crossProgramme: false })
    expect(plain).toMatchObject({ name: "Senza corsi", courses: [] })
  } finally {
    state.catalogueDown = false
  }
})

it("still lists every association when the catalogue does not answer", async () => {
  state.records = [record(1, { ...profile, courses: [358] }), record(2, { ...profile, name: "Senza corsi" })]
  state.catalogueStuck = true
  vi.useFakeTimers()
  try {
    const listing = router.createCaller(website).getAllAssociations()
    await vi.advanceTimersByTimeAsync(2_000)
    const [named, plain] = await listing
    expect(named?.courses).toBeUndefined()
    expect(plain).toMatchObject({ name: "Senza corsi", courses: [] })
  } finally {
    vi.useRealTimers()
    state.catalogueStuck = false
  }
})
