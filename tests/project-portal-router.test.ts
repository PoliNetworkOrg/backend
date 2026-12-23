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
    home: async (viewer: { reviewer: boolean }) => {
      calls.push(`home ${viewer.reviewer ? "reviewer" : "account"}`)
      return {
        items: [
          {
            kind: "change.rejected",
            projectId: 7,
            requestId: done.id,
            requestKind: "change",
            title: published.title,
            at: "2026-12-01T10:00:00.000Z",
            urgency: "action",
          },
        ],
        projects: [
          {
            ...published,
            category: "news",
            since: "2026-11-01T10:00:00.000Z",
            change: { id: done.id, state: "rejected", revision: 3, at: "2026-12-01T10:00:00.000Z" },
          },
        ],
        counters: viewer.reviewer ? { claims: 1, creations: 0, changes: 2 } : null,
      }
    },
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
    saveCreation: async (_viewer: unknown, input: unknown) => {
      calls.push(`saveCreation ${JSON.stringify(input)}`)
      throw new Error("not called")
    },
    saveChange: async (_viewer: unknown, input: unknown) => {
      calls.push(`saveChange ${JSON.stringify(input)}`)
      throw new Error("not called")
    },
    uploadLogo: async (_viewer: unknown, input: { requestId: string; file: File }) => {
      calls.push(`uploadLogo ${input.requestId} ${input.file.size}`)
      return {
        result: { url: "https://blob.example.org/c/logo.png", revision: 2 },
        target: { type: "web.project.request", id: input.requestId },
      }
    },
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
      markDuplicate: async () => {
        calls.push("review.markDuplicate")
        return {
          result: { ...done, status: "closed", claim: null },
          target: { type: "web.project.request", id: done.id },
        }
      },
      pendingCount: async () => {
        calls.push("review.pendingCount")
        return 2
      },
    },
    invitation: async (_viewer: unknown, token: string) => {
      calls.push(`invitation ${token.length}`)
      // A careless service returning the token or the full address: the output keeps neither the token nor more.
      return { ...invitationOut, token, tokenHash: "f".repeat(64) }
    },
    invites: {
      list: async () => {
        calls.push("invites.list")
        return [{ ...inviteOut, tokenHash: "f".repeat(64) }]
      },
      create: async (_viewer: unknown, input: { projectId: number; email: string }) => {
        calls.push(`invites.create ${input.projectId}`)
        return {
          invite: { ...inviteOut, email: input.email },
          target: { type: "web.project.invite", id: inviteOut.id, label: published.title },
          after: { projectId: 7, state: "open", expiresAt: inviteOut.expiresAt },
        }
      },
      revoke: async (_viewer: unknown, id: string) => {
        calls.push("invites.revoke")
        return {
          result: { id, projectId: 7 },
          target: { type: "web.project.invite", id, label: published.title },
          before: { state: "open" },
          after: { state: "revoked" },
        }
      },
      accept: async (_viewer: unknown, input: { token: string; verification?: unknown }) => {
        calls.push(`invites.accept ${input.verification ? "claim" : "owner"}`)
        return {
          replay: false,
          result: { projectId: 7, outcome: "owner", request: null },
          target: { type: "web.project.invite", id: inviteOut.id, label: published.title },
          before: { state: "open" },
          after: { state: "accepted", outcome: "owner" },
          owner: { type: "web.project.owner", id: "7:usr_someone", label: published.title },
          claim: null,
          approvedClaims: [],
        }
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

const inviteOut = {
  id: "0b6f0e3c-3a3e-4f43-9a51-0c0f6d8b3f11",
  projectId: 7,
  email: "nuovo@example.org",
  invitedBy: { sub: "usr_owner", name: "Owner" },
  expiresAt: "2026-12-30T10:00:00.000Z",
  createdAt: "2026-12-16T10:00:00.000Z",
}
const invitationOut = {
  projectId: 7,
  title: published.title,
  slug: published.slug,
  logo: null,
  email: "n•••@example.org",
  invitedBy: "Owner",
  expiresAt: inviteOut.expiresAt,
  addressMatches: true,
  removedOwner: false,
  mine: false,
}
const token = "t".repeat(43)

const contacts = { emails: ["progetti@example.org"], whatsapp: ["+39 300 000 0000"] }
const requestId = "6f1c7a52-55a4-4bb4-a8bd-2a1de1f25f0e"
/** Every procedure the IT Lead alone may call, with a valid input. */
const reviewCalls = (caller: ReturnType<ReturnType<typeof makeRouter>["createCaller"]>) => ({
  "review.list": () => caller.review.list(),
  "review.get": () => caller.review.get({ id: requestId }),
  "review.approve": () => caller.review.approve({ id: requestId, revision: 0 }),
  "review.reject": () => caller.review.reject({ id: requestId, revision: 0, reason: "No" }),
  "review.markDuplicate": () => caller.review.markDuplicate({ id: requestId, revision: 0, projectId: 7 }),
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

  it("gives every signed-in account its Home, and the waiting counters only to the IT Lead", async () => {
    for (const permissions of [[], ["admin:access"], ["projects:review"], ["admin:access", "web:content:write"]]) {
      const { service, calls } = stubService()
      const home = await makeRouter(service, memoryContacts()).createCaller(context(permissions)).home()
      expect(home.counters, permissions.join(", ") || "no permissions").toBeNull()
      expect(calls).toEqual(["home account"])
    }
    const { service, calls } = stubService()
    const lead = makeRouter(service, memoryContacts()).createCaller(context(["admin:access", "projects:review"]))
    const home = await lead.home()
    expect(calls).toEqual(["home reviewer"])
    expect(home.counters).toEqual({ claims: 1, creations: 0, changes: 2 })
    expect(home.items).toEqual([expect.objectContaining({ kind: "change.rejected", urgency: "action" })])
    // A project on the Home never says its category or order either.
    expect(home.projects[0]).not.toHaveProperty("category")
    expect(home.projects[0]?.change).toEqual({
      id: "6f1c7a52-55a4-4bb4-a8bd-2a1de1f25f0e",
      state: "rejected",
      revision: 3,
      at: "2026-12-01T10:00:00.000Z",
    })
    await expect(makeRouter(service, memoryContacts()).createCaller({}).home()).rejects.toMatchObject({
      code: "UNAUTHORIZED",
    })
  })

  it("lists every Home item kind with an urgency, in the order the Home sorts them", () => {
    expect(contract.PROJECT_HOME_URGENCIES).toEqual(["action", "todo", "info"])
    expect(contract.PROJECT_HOME_ITEM_KINDS).toEqual([
      "request.submitted",
      "request.rejected",
      "creation.draft",
      "change.draft",
      "change.submitted",
      "change.rejected",
      "invite.pending",
    ])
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

  it("takes no category, order or slug from owners, and only a valid suggested slug for a new project", async () => {
    const { service, calls } = stubService()
    const caller = makeRouter(service, memoryContacts()).createCaller(context())
    const content = {
      title: "Orari",
      descriptionIt: "Orari",
      descriptionEn: "Timetables",
      link: null,
      logo: null,
      resources: [],
    }
    const extra = { category: "general", order: 0 } as object
    await expect(
      caller.saveCreation({ id: requestId, content: { ...content, ...extra }, message: "" })
    ).rejects.toThrow()
    await expect(
      caller.saveChange({ projectId: 7, content: { ...content, ...extra, slug: "altro" } as typeof content })
    ).rejects.toThrow()
    expect(calls).toEqual([
      `saveCreation ${JSON.stringify({ id: requestId, content, message: "" })}`,
      `saveChange ${JSON.stringify({ projectId: 7, content })}`,
    ])
    calls.length = 0
    for (const slug of ["Orari", "orari-", "123", "a".repeat(101), ""])
      await expect(
        caller.saveCreation({ id: requestId, content: { ...content, slug }, message: "" }),
        slug
      ).rejects.toMatchObject({ code: "BAD_REQUEST" })
    await expect(caller.saveCreation({ id: requestId, content, message: "x".repeat(1001) })).rejects.toMatchObject({
      code: "BAD_REQUEST",
    })
    expect(calls).toEqual([])
  })

  it("records a logo upload by its request, never the file", async () => {
    const { service, calls } = stubService()
    const caller = makeRouter(service, memoryContacts()).createCaller(context())
    const form = new FormData()
    form.set("requestId", requestId.toUpperCase())
    form.set("file", new File([new Uint8Array([1, 2, 3])], "logo.png", { type: "image/png" }))
    audited.length = 0
    expect(await caller.uploadLogo(form)).toEqual({ url: "https://blob.example.org/c/logo.png", revision: 2 })
    expect(calls).toEqual([`uploadLogo ${requestId} 3`])
    await vi.waitFor(() => expect(audited).toHaveLength(1))
    expect(audited[0]).toMatchObject({
      action: "uploadLogo",
      targetId: requestId,
      input: { requestId: requestId.toUpperCase() },
    })
    expect(JSON.stringify(audited[0])).not.toContain("logo.png")
    const missing = new FormData()
    missing.set("requestId", requestId)
    await expect(caller.uploadLogo(missing)).rejects.toMatchObject({ code: "BAD_REQUEST" })
  })

  it("keeps the contract's slug rule in step with the website's", async () => {
    const { projectSlugSchema } = await import("@/utils/slug")
    for (const slug of [
      "orari",
      "orari-lezioni",
      "2fa-bot",
      "Orari",
      "orari-",
      "-orari",
      "12",
      "a".repeat(100),
      "a".repeat(101),
    ])
      expect(contract.projectSlugSchema.safeParse(slug).success, slug).toBe(projectSlugSchema.safeParse(slug).success)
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

describe("Progetti portal invitations", () => {
  it("lets any signed-in account call them, the service judging who owns what, and nobody without a token", async () => {
    const { service, calls } = stubService()
    const router = makeRouter(service, memoryContacts())
    for (const caller of [router.createCaller({}), router.createCaller(context([], user(), ["backend:public:read"]))]) {
      await expect(caller.invitation({ token })).rejects.toMatchObject({ code: expect.any(String) })
      await expect(caller.invites.create({ projectId: 7, email: "nuovo@example.org" })).rejects.toBeTruthy()
      await expect(caller.invites.accept({ token })).rejects.toBeTruthy()
    }
    expect(calls).toEqual([])
    const someone = router.createCaller(context())
    expect(await someone.invites.list({ projectId: 7 })).toEqual([inviteOut])
    await someone.invites.create({ projectId: 7, email: "nuovo@example.org" })
    await someone.invites.revoke({ id: inviteOut.id })
    await someone.invites.accept({ token })
    expect(calls).toEqual(["invites.list", "invites.create 7", "invites.revoke", "invites.accept owner"])
  })

  it("never returns the token, and checks its shape and the address before the service", async () => {
    const { service, calls } = stubService()
    const caller = makeRouter(service, memoryContacts()).createCaller(context())
    const invitation = await caller.invitation({ token })
    expect(invitation).toEqual(invitationOut)
    expect(JSON.stringify(invitation)).not.toContain(token)
    for (const bad of ["short", "x".repeat(129)]) {
      await expect(caller.invitation({ token: bad })).rejects.toMatchObject({ code: "BAD_REQUEST" })
      await expect(caller.invites.accept({ token: bad })).rejects.toMatchObject({ code: "BAD_REQUEST" })
    }
    await expect(caller.invites.create({ projectId: 7, email: "not an address" })).rejects.toMatchObject({
      code: "BAD_REQUEST",
    })
    await expect(
      caller.invites.accept({ token, verification: { method: "responsible" } as never })
    ).rejects.toMatchObject({ code: "BAD_REQUEST" })
    expect(calls).toEqual([`invitation ${token.length}`])
  })

  it("records invitations by their project, never the address, the token or the claim's details", async () => {
    const { service } = stubService()
    const caller = makeRouter(service, memoryContacts()).createCaller(context())
    audited.length = 0
    await caller.invites.create({ projectId: 7, email: "nuovo@example.org" })
    await caller.invites.revoke({ id: inviteOut.id })
    await caller.invites.accept({
      token,
      verification: { method: "email", email: "contatto@example.org" },
      message: "Sono io.",
    })
    await vi.waitFor(() => expect(audited).toHaveLength(3))
    // An acceptance that made an owner records the owner too, with the invitation's event.
    const events = audited.flat() as Record<string, unknown>[]
    expect(events.map((event) => [event.action, event.targetType, event.targetLabel])).toEqual([
      ["invites.create", "web.project.invite", published.title],
      ["invites.revoke", "web.project.invite", published.title],
      ["invites.accept", "web.project.invite", published.title],
      ["web.projectPortal.owners.add", "web.project.owner", published.title],
    ])
    expect(events[0]).toMatchObject({ input: { projectId: 7 }, after: { projectId: 7, state: "open" } })
    expect(events[2]).toMatchObject({ input: {}, after: { state: "accepted", outcome: "owner" } })
    const recorded = JSON.stringify(audited)
    for (const secret of ["nuovo@example.org", token, "contatto@example.org", "Sono io."])
      expect(recorded).not.toContain(secret)
  })
})
