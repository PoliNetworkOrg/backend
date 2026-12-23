/**
 * Counts Microsoft Graph pages (one GET each) per Soci tRPC action and job, against a fake tenant of 2,500 PoliNetwork
 * accounts, 1,200 of them in the Soci group. The service runs over the real Graph directory functions, the real
 * member-writes lock and pending-number cache, and an in-memory register. Set PRINT_PAGE_COUNTS=1 to print the table.
 */
import { beforeEach, describe, expect, it, vi } from "vitest"
import { type FakeTenant, type FakeUser, fakeTenant } from "./graph-fake"
import { admitExistingInput, admitInput, memoryStore, registerInput } from "./soci-fixtures"

const graph = vi.hoisted(() => ({ client: undefined as unknown, getAzureClient: () => graph.client }))
const directoryModule = vi.hoisted(() => ({ azureDirectory: undefined as unknown }))

vi.mock("@/azure/client", () => ({ getAzureClient: () => graph.getAzureClient() }))
vi.mock("@/azure/directory", () => directoryModule)
vi.mock("@/logger", () => ({ logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))
vi.mock("@/utils/password", () => ({ generatePassword: () => "generated-password" }))
vi.mock("@/utils/wait", () => ({ withRetry: (task: () => Promise<unknown>) => task(), wait: async () => {} }))

const ACTOR = "usr_direttivo"
const USERS = 2500
const SOCI = 1200
const GROUPS = 140

/** Fresh modules (no shared reads, no pending numbers) over a fresh tenant and register. */
async function setup() {
  vi.resetModules()
  const tenant = fakeTenant({ users: USERS, soci: SOCI, otherMembers: 5, groups: GROUPS })
  graph.client = tenant.client
  const members = await import("@/azure/functions/members")
  const directory = {
    getMembers: members.getMembers,
    getMember: members.getMember,
    findByMemberNumber: members.findByMemberNumber,
    findByMail: members.findByMail,
    setMemberNumber: members.setMemberNumber,
    createMember: members.createMember,
    getAllGroups: async () => [],
    countMembers: members.countMembers,
    countGroups: members.countGroups,
    getSociMembers: members.getSociMembers,
    addToSoci: members.addToSoci,
    removeFromSoci: members.removeFromSoci,
    deleteUser: members.deleteUser,
  }
  directoryModule.azureDirectory = directory
  const writes = await import("@/azure/member-writes")
  const { createSociService } = await import("@/soci/service")
  const memory = memoryStore()
  const service = createSociService({
    store: memory.store,
    directory,
    writes: {
      serialize: writes.serializeMemberWrite,
      numberHolder: writes.numberHolder,
      currentMember: writes.currentMember,
      rememberNumber: writes.rememberNumber,
    },
    mail: { welcome: async () => true, numberChanged: async () => true },
    logger: { info: () => {}, error: () => {} },
    fees: {
      bank: { iban: "IT60X0542811101000000123456", beneficiary: "PoliNetwork APS" },
      myAreaUrl: "https://admin.example.org/dashboard/account/me",
      send: async () => {},
    },
    now: () => new Date("2026-11-09T10:00:00Z"),
  })
  // 50 of the Soci accounts already have a record; the other 1,150 are "unregistered".
  for (let i = 1; i <= 50; i++) {
    const user = tenant.users.get(`user-${i}`)
    if (!user) throw new Error("seed")
    await memory.store.insert(
      {
        number: Number(user.employeeId),
        entraObjectId: user.id,
        mailbox: user.mail,
        displayName: user.displayName,
        firstName: user.givenName,
        lastName: user.surname,
        alias: null,
        codiceFiscale: null,
        birthDate: null,
        birthPlace: null,
        residence: null,
        phone: null,
        admittedOn: "2025-01-01",
        endedOn: null,
        endReason: null,
        endNote: null,
        accountState: "active",
        accountDeletedOn: null,
        createdBy: ACTOR,
        createdAt: "2025-01-01T00:00:00Z",
        updatedBy: ACTOR,
        updatedAt: "2025-01-01T00:00:00Z",
      },
      { actor: ACTOR, text: "seed", at: "2025-01-01T00:00:00Z" }
    )
  }
  tenant.reset()
  return { tenant, service, directory }
}

type Setup = Awaited<ReturnType<typeof setup>>

/** An account outside Soci, without a number: what `admitExisting` takes. */
const OUTSIDER = `user-${USERS}`
const OUTSIDER_MAIL = `user${USERS}@polinetwork.org`
/** In Soci, with a number, without a record: what `register` takes. */
const UNREGISTERED = "user-100"

const FLOWS: Record<string, (s: Setup) => Promise<unknown>> = {
  "soci.members.list": ({ service }) => service.list(),
  "soci.members.get": ({ service }) => service.get({ number: 1000 }),
  "soci.members.unregistered": ({ service }) => service.unregistered(),
  "soci.members.findAccount": ({ service }) => service.findAccount({ mail: OUTSIDER_MAIL }),
  "soci.members.admitExisting": ({ service }) =>
    service.admitExisting(ACTOR, admitExistingInput(OUTSIDER, { number: 5000 })),
  "soci.members.register": ({ service }) => service.register(ACTOR, registerInput(UNREGISTERED)),
  "soci.members.admit": ({ service }) => service.admit(ACTOR, admitInput({ number: 5001 })),
  "soci.members.setNumber": ({ service }) => service.setNumber(ACTOR, { number: 1000, newNumber: 5002 }),
  "azure.members.getAll": ({ directory }) => directory.getMembers({ freshness: "display" }),
  "3 overlapping soci.members.list": ({ service }) => Promise.all([service.list(), service.list(), service.list()]),
  "dashboard: list, get, unregistered": async ({ service }) => {
    await service.list()
    await service.get({ number: 1000 })
    await service.unregistered()
  },
  "list, admitExisting, list": async ({ service }) => {
    await service.list()
    await service.admitExisting(ACTOR, admitExistingInput(OUTSIDER, { number: 5000 }))
    await service.list()
  },
  "jobs: runDaily, sendBirthdays, deliverPending": async ({ service }) => {
    await service.runDaily()
    await service.sendBirthdays()
    await service.deliverPending()
  },
}

/** Pages per flow before shared directory reads, paging and `$top=999` on every listing: for comparison. */
const BASELINE_PAGES: Record<string, number> = {
  "soci.members.list": 40,
  "soci.members.get": 3,
  "soci.members.unregistered": 2,
  "soci.members.findAccount": 4,
  "soci.members.admitExisting": 4,
  "soci.members.register": 4,
  "soci.members.admit": 2,
  "soci.members.setNumber": 2,
  "azure.members.getAll": 38,
  "3 overlapping soci.members.list": 120,
  "dashboard: list, get, unregistered": 45,
  "list, admitExisting, list": 84,
  "jobs: runDaily, sendBirthdays, deliverPending": 0,
}

/** Pages per flow now. */
const EXPECTED_PAGES: Record<string, number> = {
  "soci.members.list": 5,
  "soci.members.get": 3,
  "soci.members.unregistered": 2,
  "soci.members.findAccount": 4,
  "soci.members.admitExisting": 4,
  "soci.members.register": 4,
  "soci.members.admit": 2,
  "soci.members.setNumber": 2,
  "azure.members.getAll": 5,
  // One read of each listing, shared by all three.
  "3 overlapping soci.members.list": 5,
  // `get` and `unregistered` reuse the Soci group `list` read moments before; `get` still reads the account anew.
  "dashboard: list, get, unregistered": 6,
  // admitExisting reads the group anew, and its write makes the second list read everything again.
  "list, admitExisting, list": 14,
  "jobs: runDaily, sendBirthdays, deliverPending": 0,
}

let tenant: FakeTenant

beforeEach(() => {
  vi.clearAllMocks()
})

describe("Graph pages per Soci action", () => {
  it("reads each directory listing once per action and shares overlapping reads", async () => {
    const counts: Record<string, { pages: number; writes: number }> = {}
    for (const [name, flow] of Object.entries(FLOWS)) {
      const s = await setup()
      tenant = s.tenant
      await flow(s)
      counts[name] = { pages: tenant.pages(), writes: tenant.writes() }
    }
    if (process.env.PRINT_PAGE_COUNTS)
      console.table(
        Object.fromEntries(
          Object.entries(counts).map(([name, c]) => [
            name,
            { before: BASELINE_PAGES[name], after: c.pages, writes: c.writes },
          ])
        )
      )
    expect(Object.fromEntries(Object.entries(counts).map(([name, c]) => [name, c.pages]))).toEqual(EXPECTED_PAGES)
  })
})

describe("Graph directory reads and writes", () => {
  it("sends every read with a signal and without the Graph client's own retries", async () => {
    const { tenant, service } = await setup()
    await service.list()
    await service.get({ number: 1000 })
    const reads = tenant.calls.filter((c) => c.method === "GET")
    expect(reads.length).toBeGreaterThan(0)
    expect(reads.every((c) => c.signal instanceof AbortSignal && c.retries === "off")).toBe(true)
  })

  it("counts the accounts, the licensed ones and the groups with one short read each, kept for a moment", async () => {
    const { tenant, directory } = await setup()
    for (let i = 1; i <= 30; i++) (tenant.users.get(`user-${i}`) as FakeUser).assignedLicenses = [{ skuId: "sku" }]
    tenant.addUser({
      mail: "guest@example.org",
      userPrincipalName: "guest@example.org",
      assignedLicenses: [{ skuId: "x" }],
    })

    const counts = await directory.countMembers()
    expect(counts).toEqual({ accounts: USERS, licensed: 30 })
    expect(await directory.countGroups()).toBe(GROUPS)
    expect(tenant.pages()).toBe(3)
    for (const call of tenant.calls) expect(call.query).toMatchObject({ $select: "id", $top: "1", $count: "true" })

    expect(await directory.countMembers()).toEqual(counts)
    expect(tenant.pages()).toBe(3)
    // The list it replaces: one page of up to 999 accounts after the other, and the Soci group.
    const listed = await directory.getMembers()
    expect(listed).toHaveLength(counts.accounts)
    expect(listed.filter((member) => member.assignedLicensesIds.length > 0)).toHaveLength(counts.licensed)
    expect(tenant.pages()).toBeGreaterThan(6)
  })

  it("never lets anything retry creating an account", async () => {
    const { tenant, service } = await setup()
    await service.admit(ACTOR, admitInput({ number: 5001 }))
    const create = tenant.calls.filter((c) => c.method === "POST" && c.path === "/users")
    expect(create).toHaveLength(1)
    expect(create[0].retries).toBe("off")
  })

  it("treats adding a user who is already in Soci as done, so retrying it is safe", async () => {
    const { tenant, directory } = await setup()
    await expect(directory.addToSoci("user-1")).resolves.toBeUndefined()
    expect(tenant.soci.filter((id) => id === "user-1")).toHaveLength(1)
  })

  it("shows a write through the backend on the next page, even within the display TTL", async () => {
    const { service } = await setup()
    const before = await service.unregistered()
    expect(before.some((m) => m.entraObjectId === OUTSIDER)).toBe(false)
    await service.admitExisting(ACTOR, admitExistingInput(OUTSIDER, { number: 5000 }))
    const list = await service.list()
    expect(list.members.find((m) => m.entraObjectId === OUTSIDER)).toMatchObject({ number: 5000, inSoci: true })
    expect(list.nextNumber).toBe(5001)
  })

  it("decides on admission with a fresh read of Soci, not a listing a page read moments before", async () => {
    const { tenant, service } = await setup()
    await service.list()
    // Someone adds the account to Soci outside the backend, after the page was read.
    tenant.soci.push(OUTSIDER)
    tenant.reset()
    await expect(service.admitExisting(ACTOR, admitExistingInput(OUTSIDER, { number: 5000 }))).rejects.toThrow(
      "already in the Soci group"
    )
    expect(tenant.calls.some((c) => c.path.endsWith("/members/microsoft.graph.user"))).toBe(true)
  })
})
