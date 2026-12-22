import type { Actor } from "@polinetwork/auth-kit"
import { beforeAll, describe, expect, it, vi } from "vitest"
import type { ProjectPortalService } from "@/projects/service"
import type { Context } from "@/trpc"

const audited: Record<string, unknown>[] = []
vi.mock("@/audit/store", () => ({ writeAuditEvent: async (event: Record<string, unknown>) => audited.push(event) }))

Object.assign(process.env, {
  NODE_ENV: "test",
  ENCRYPTION_KEY: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
  DB_HOST: "localhost",
  DB_USER: "postgres",
  DB_PASS: "postgres",
  DB_NAME: "test",
})
let makeRouter: typeof import("@/projects/router").createProjectPortalRouter
let memoryContacts: typeof import("@/projects/support-contacts").memoryProjectSupportContacts
let contract: typeof import("@/projects/contract")
beforeAll(async () => {
  ;({ createProjectPortalRouter: makeRouter } = await import("@/projects/router"))
  ;({ memoryProjectSupportContacts: memoryContacts } = await import("@/projects/support-contacts"))
  contract = await import("@/projects/contract")
})

const user = (sub = "usr_someone"): Actor => ({ kind: "user", sub, client: "admin", telegramId: null })
function context(permissions: string[] = [], actor: Actor = user(), scopes = ["backend:admin"]): Context {
  return {
    auth: { kind: "token", actor, scopes: new Set(scopes) },
    access: {
      has: (_, permission) => permissions.includes(permission),
      current: () => null,
      subjectBySub: () => undefined,
      subjectByTelegramId: () => undefined,
      status: () => ({ fresh: true, generation: 1, subjects: 1, lastSyncAt: 1 }),
    },
  }
}

const published = {
  id: 7,
  title: "PoliNetwork Bot",
  slug: "polinetwork-bot",
  descriptionIt: "Il bot",
  descriptionEn: "The bot",
  logo: null,
  link: null,
}
/** Answers every call; the published rows carry the category and order a careless query would leak. */
function stubService() {
  const calls: string[] = []
  const done = { id: "6f1c7a52-55a4-4bb4-a8bd-2a1de1f25f0e", status: "approved" as const, revision: 1 }
  const service = {
    directory: async () => [
      { ...published, category: "news", order: 3, hasOwners: false, mine: false, openClaim: null },
    ],
    mine: async () => ({ projects: [], requests: [] }),
    get: async () => ({
      ...published,
      category: "news",
      order: 3,
      resources: [],
      hasOwners: true,
      mine: false,
      owners: null,
      openChange: null,
      openClaim: null,
    }),
    request: async () => {
      throw new Error("not called")
    },
    claim: async () => {
      calls.push("claim")
      throw new Error("not called")
    },
    withdraw: async () => ({ result: done, target: { type: "web.project.request", id: done.id } }),
    leave: async () => ({ result: { projectId: 7 }, target: { type: "web.project.owner", id: "7:usr_someone" } }),
    review: {
      list: async () => {
        calls.push("review.list")
        return []
      },
      get: async () => {
        throw new Error("not called")
      },
      approve: async () => {
        calls.push("review.approve")
        return { result: done, target: { type: "web.project.request", id: done.id }, owner: null }
      },
      reject: async () => {
        calls.push("review.reject")
        return { result: done, target: { type: "web.project.request", id: done.id } }
      },
      pendingCount: async () => {
        calls.push("review.pendingCount")
        return 2
      },
    },
    owners: {
      list: async () => {
        calls.push("owners.list")
        return []
      },
      add: async () => {
        calls.push("owners.add")
        return {
          result: { projectId: 7, sub: "usr_new" },
          target: { type: "web.project.owner", id: "7:usr_new" },
          approvedClaims: [],
        }
      },
      remove: async () => {
        calls.push("owners.remove")
        return { result: { projectId: 7, sub: "usr_new" }, target: { type: "web.project.owner", id: "7:usr_new" } }
      },
    },
  }
  return { service: service as unknown as ProjectPortalService, calls }
}

const contacts = { emails: ["progetti@example.org"], whatsapp: ["+39 300 000 0000"] }
const requestId = "6f1c7a52-55a4-4bb4-a8bd-2a1de1f25f0e"
/** Every procedure the IT Lead alone may call, with a valid input. */
const reviewCalls = (caller: ReturnType<ReturnType<typeof makeRouter>["createCaller"]>) => ({
  "review.list": () => caller.review.list(),
  "review.get": () => caller.review.get({ id: requestId }),
  "review.approve": () => caller.review.approve({ id: requestId, revision: 0 }),
  "review.reject": () => caller.review.reject({ id: requestId, revision: 0, reason: "No" }),
  "review.pendingCount": () => caller.review.pendingCount(),
  "review.setSupportContacts": () => caller.review.setSupportContacts(contacts),
  "owners.list": () => caller.owners.list({ projectId: 7 }),
  "owners.add": () => caller.owners.add({ projectId: 7, email: "new@example.org" }),
  "owners.remove": () => caller.owners.remove({ projectId: 7, sub: "usr_new" }),
})

describe("Progetti portal policies", () => {
  it("refuses calls without a token, from services and without the dashboard scope", async () => {
    const router = makeRouter(stubService().service, memoryContacts())
    await expect(router.createCaller({}).directory()).rejects.toMatchObject({ code: "UNAUTHORIZED" })
    await expect(
      router.createCaller(context([], { kind: "service", client: "web" }, ["backend:public:read"])).directory()
    ).rejects.toMatchObject({ code: "FORBIDDEN" })
    await expect(router.createCaller(context([], user(), ["backend:public:read"])).mine()).rejects.toMatchObject({
      code: "FORBIDDEN",
    })
  })

  it("admits any signed-in account to the directory, and only the IT Lead to review.* and owners.*", async () => {
    for (const permissions of [
      [],
      ["admin:access"],
      // Editing the website's projects directly decides no request.
      ["web:content:write"],
      ["admin:access", "web:content:write"],
      // The review permission needs admin:access too, as associations:review does.
      ["projects:review"],
    ]) {
      const { service, calls } = stubService()
      const caller = makeRouter(service, memoryContacts()).createCaller(context(permissions))
      expect(await caller.directory()).toHaveLength(1)
      for (const [path, call] of Object.entries(reviewCalls(caller)))
        await expect(call(), `${path} with ${permissions.join(", ") || "no permissions"}`).rejects.toMatchObject({
          code: "FORBIDDEN",
        })
      expect(calls).toEqual([])
    }
    const { service, calls } = stubService()
    const lead = makeRouter(service, memoryContacts()).createCaller(context(["admin:access", "projects:review"]))
    expect(await lead.review.pendingCount()).toBe(2)
    expect(await lead.review.list({ status: "submitted" })).toEqual([])
    await lead.owners.add({ projectId: 7, email: "new@example.org" })
    expect(calls).toEqual(["review.pendingCount", "review.list", "owners.add"])
  })

  it("never returns a project's category or order", async () => {
    const caller = makeRouter(stubService().service, memoryContacts()).createCaller(context())
    const [entry] = await caller.directory()
    expect(entry).not.toHaveProperty("category")
    expect(entry).not.toHaveProperty("order")
    expect(entry).toMatchObject({ id: 7, hasOwners: false, mine: false, openClaim: null })
    const detail = await caller.get({ projectId: 7 })
    expect(detail).not.toHaveProperty("category")
    expect(detail).not.toHaveProperty("order")
    expect(detail.owners).toBeNull()
  })

  it("requires a message of at most 1000 characters and a verification for a claim", async () => {
    const { service, calls } = stubService()
    const caller = makeRouter(service, memoryContacts()).createCaller(context())
    const valid = { projectId: 7, message: "Sono il manutentore.", verification: { method: "email", email: "a@b.it" } }
    for (const input of [
      { projectId: 7, message: "Sono il manutentore." },
      { ...valid, verification: { method: "responsible" } },
      { ...valid, message: " " },
      { ...valid, message: "x".repeat(1001) },
      { ...valid, verification: { method: "phone", phone: "abc" } },
      { ...valid, verification: { method: "message", channel: "whatsapp", to: "+39 300\u0000 000 0000" } },
      { ...valid, verification: { method: "message", channel: "email", to: "progetti@example.org\ud800" } },
    ])
      await expect(caller.claim(input as never)).rejects.toMatchObject({ code: "BAD_REQUEST" })
    expect(calls).toEqual([])
  })

  it("lets the IT Lead set the projects' Recapiti, recording how many and never which", async () => {
    const store = memoryContacts()
    const router = makeRouter(stubService().service, store)
    const lead = router.createCaller(context(["admin:access", "projects:review"], user("usr_lead")))
    const someone = router.createCaller(context())
    expect(await someone.supportContacts()).toEqual({ emails: [], whatsapp: [] })
    audited.length = 0
    expect(await lead.review.setSupportContacts(contacts)).toEqual(contacts)
    await vi.waitFor(() => expect(audited).toHaveLength(1))
    expect(audited[0]).toMatchObject({
      action: "review.setSupportContacts",
      targetType: "web.project.settings",
      before: { emails: 0, whatsapp: 0 },
      after: { emails: 1, whatsapp: 1 },
    })
    expect(JSON.stringify(audited[0])).not.toContain("progetti@example.org")
    expect(JSON.stringify(audited[0])).not.toContain("300 000")
    // The same contacts again are saved again (who and when), so they are recorded too.
    await lead.review.setSupportContacts(contacts)
    await vi.waitFor(() => expect(audited).toHaveLength(2))
    expect(audited[1]).toMatchObject({ before: { emails: 1, whatsapp: 1 }, after: { emails: 1, whatsapp: 1 } })
    expect(await someone.supportContacts()).toEqual(contacts)
    for (const invalid of [
      { emails: [], whatsapp: ["300 000 0000"] },
      { emails: ["a@example.org", "A@example.org"], whatsapp: [] },
      { emails: Array.from({ length: 6 }, (_, i) => `p${i}@example.org`), whatsapp: [] },
    ])
      await expect(lead.review.setSupportContacts(invalid)).rejects.toMatchObject({ code: "BAD_REQUEST" })
  })

  it("takes no text PostgreSQL cannot store in a content, its links and resources' labels included", () => {
    const resource = { kind: "web", url: "https://example.org/app", labelIt: "Sito", labelEn: null }
    const content = {
      title: "Bot",
      descriptionIt: "",
      descriptionEn: "",
      link: "https://example.org",
      logo: null,
      resources: [resource],
    }
    const accepts = (value: unknown) => contract.projectContentSchema.safeParse(value).success
    expect(accepts(content)).toBe(true)
    for (const bad of ["\u0000", "\ud800"]) {
      for (const field of ["title", "descriptionIt", "descriptionEn"])
        expect(accepts({ ...content, [field]: `a${bad}b` })).toBe(false)
      for (const field of ["link", "logo"])
        expect(accepts({ ...content, [field]: `https://example.org/a${bad}b` })).toBe(false)
      for (const change of [{ labelIt: `a${bad}b` }, { labelEn: `a${bad}b` }, { url: `https://example.org/a${bad}b` }])
        expect(accepts({ ...content, resources: [{ ...resource, ...change }] })).toBe(false)
    }
  })

  it("keeps the contract's resource kinds in step with the database", async () => {
    const { projectResourceKinds } = await import("@/db/schema/web/projects")
    expect(contract.PROJECT_RESOURCE_KINDS).toEqual(projectResourceKinds)
  })
})
