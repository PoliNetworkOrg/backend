import { drizzle } from "drizzle-orm/pg-proxy"
import { beforeEach, describe, expect, it, vi } from "vitest"

const state = vi.hoisted(() => ({
  error: vi.fn(),
  query: vi.fn(async (_sql: string, _params: unknown[]) => ({ rows: [] as unknown[][] })),
}))

vi.mock("@/db", async () => ({
  DB: drizzle((sql, params) => state.query(sql, params)),
  SCHEMA: { TG: (await import("@/db/schema/tg")).schema },
}))
vi.mock("@/logger", () => ({ logger: { error: state.error } }))
vi.mock("@/utils/cipher", () => ({ DecryptError: class DecryptError extends Error {} }))
vi.mock("@/utils/users", () => ({
  decryptUser: vi.fn(),
  encryptUser: vi.fn(),
  normalizeTelegramUsername: vi.fn(),
  TgUserSchema: {},
  userCipher: {},
  usernameIndex: vi.fn(),
}))
vi.mock("@/idp/policies", () => ({
  botReadOrDashboard: vi.fn(),
  dashboard: (permission: string) => ({ user: { permission } }),
  SCOPE: { tgIngest: "tg:ingest" },
}))
vi.mock("@/trpc", () => {
  const procedure = {
    meta: () => procedure,
    input: () => procedure,
    output: () => procedure,
    query: (handler: unknown) => ({ handler }),
    mutation: (handler: unknown) => ({ handler }),
  }
  return {
    createTRPCRouter: <T>(router: T) => router,
    policy: () => procedure,
  }
})

const { default: usersRouter } = await import("@/routers/tg/users")
const history = usersRouter.getCreationHistory as unknown as { handler: () => Promise<unknown> }

beforeEach(() => {
  vi.clearAllMocks()
})

// `tests/tg-users-retention-postgres.fixture.ts` checks the counts themselves.
describe("getCreationHistory", () => {
  it("reads only dates and counts, by Europe/Rome day, in one statement", async () => {
    state.query.mockResolvedValueOnce({
      rows: [
        ["2026-10-10", 3],
        ["2026-10-11", 1],
      ],
    })
    await expect(history.handler()).resolves.toEqual({
      days: [
        { date: "2026-10-10", count: 3 },
        { date: "2026-10-11", count: 1 },
      ],
      error: null,
    })

    expect(state.query).toHaveBeenCalledTimes(1)
    const [statement] = state.query.mock.calls[0] ?? [""]
    expect(statement).toContain(`to_char("created_at" AT TIME ZONE 'Europe/Rome', 'YYYY-MM-DD')`)
    expect(statement).toContain(`from "tg_removed_user_days"`)
    expect(statement).not.toMatch(/user_id|name|lang_code/)
  })

  it("reports a database failure without throwing", async () => {
    state.query.mockRejectedValueOnce(new Error("connection lost"))

    await expect(history.handler()).resolves.toEqual({ error: "INTERNAL_SERVER_ERROR" })
    expect(state.error).toHaveBeenCalled()
  })
})
