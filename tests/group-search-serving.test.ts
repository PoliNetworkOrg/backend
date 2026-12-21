import type { SQL } from "drizzle-orm"
import { PgDialect } from "drizzle-orm/pg-core"
import { beforeEach, describe, expect, it, vi } from "vitest"

vi.hoisted(() => {
  Object.assign(process.env, {
    NODE_ENV: "test",
    LOG_LEVEL: "silent",
    ENCRYPTION_KEY: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
    DB_HOST: "localhost",
    DB_USER: "postgres",
    DB_PASS: "postgres",
  })
})

const log = vi.hoisted(() => ({ error: vi.fn(), warn: vi.fn(), debug: vi.fn(), info: vi.fn() }))
vi.mock("@/logger", () => ({ logger: log }))
vi.mock("@/db", async () => ({
  DB: {},
  SCHEMA: {
    COMMON: (await import("@/db/schema/common")).schema,
    TG: (await import("@/db/schema/tg")).schema,
    WA: (await import("@/db/schema/wa")).schema,
  },
}))

const {
  COMPARE_SAMPLE_PERCENT,
  compareSearches,
  GROUP_SEARCH_SERVING,
  preparedEligible,
  preparedSearchState,
  recordDifference,
  resetPreparedSearch,
  searchPath,
  sqlState,
} = await import("@/groups/prepared-search")
const { searchGroups } = await import("@/groups/search")
const { createGroupSearchRefresher, refreshOnce } = await import("@/groups/search-refresh")
const { rankGroups } = await import("@/groups/ranking")

const dialect = new PgDialect()
const text = (query: SQL) => dialect.sqlToQuery(query).sql

beforeEach(() => {
  resetPreparedSearch()
  vi.clearAllMocks()
})

describe("production serving", () => {
  it("serves eligible searches from the prepared text and compares a fixed 1 % sample", () => {
    expect(COMPARE_SAMPLE_PERCENT).toBe(1)
    expect(GROUP_SEARCH_SERVING).toEqual({ mode: "prepared", percent: 99 })
    const at = (value: number) => () => value
    expect(searchPath(true, GROUP_SEARCH_SERVING, at(0))).toBe("prepared")
    expect(searchPath(true, GROUP_SEARCH_SERVING, at(0.9899))).toBe("prepared")
    expect(searchPath(true, GROUP_SEARCH_SERVING, at(0.99))).toBe("compare")
    expect(searchPath(true, GROUP_SEARCH_SERVING, at(0.9999))).toBe("compare")
    expect(searchPath(false, GROUP_SEARCH_SERVING, at(0.5))).toBe("live")
    expect(searchPath(false, GROUP_SEARCH_SERVING, at(0.995))).toBe("live")
  })

  it("compares about 1 % of eligible searches over many draws", () => {
    let seed = 42
    // A small deterministic generator: the sample's share, not its luck, is under test.
    const random = () => {
      seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648
      return seed / 2_147_483_648
    }
    const paths = Array.from({ length: 100_000 }, () => searchPath(true, GROUP_SEARCH_SERVING, random))
    const compared = paths.filter((path) => path === "compare").length
    expect(compared).toBeGreaterThan(800)
    expect(compared).toBeLessThan(1200)
  })
})

describe("which searches the prepared text serves", () => {
  const publicSearch = { includeHidden: false }
  it("only public searches with words and without label filters", () => {
    expect(preparedEligible(publicSearch, 1)).toBe(true)
    expect(preparedEligible({ ...publicSearch, requiredLabels: [], excludedLabels: [] }, 2)).toBe(true)
    expect(preparedEligible({ includeHidden: true }, 1)).toBe(false)
    expect(preparedEligible(publicSearch, 0)).toBe(false)
    expect(preparedEligible({ ...publicSearch, requiredLabels: ["ita"] }, 1)).toBe(false)
    expect(preparedEligible({ ...publicSearch, excludedLabels: ["no-reco"] }, 1)).toBe(false)
  })

  it("serves the given share of them in prepared mode and compares the rest", () => {
    const at = (value: number) => () => value
    expect(searchPath(true, { mode: "live", percent: 100 }, at(0))).toBe("live")
    expect(searchPath(false, { mode: "prepared", percent: 100 }, at(0))).toBe("live")
    expect(searchPath(true, { mode: "compare", percent: 100 }, at(0))).toBe("compare")
    expect(searchPath(true, { mode: "prepared", percent: 0 }, at(0))).toBe("compare")
    expect(searchPath(true, { mode: "prepared", percent: 30 }, at(0.29))).toBe("prepared")
    expect(searchPath(true, { mode: "prepared", percent: 30 }, at(0.3))).toBe("compare")
    expect(searchPath(true, { mode: "prepared", percent: 100 }, at(0.999))).toBe("prepared")
  })
})

type Group = Parameters<typeof rankGroups>[0][number] & { link: string | null; hide: boolean }
const group = (id: number, title: string, extra: Partial<Group> = {}): Group => ({
  id,
  type: "tg",
  title,
  tag: null,
  link: `https://t.me/+secret${id}`,
  hide: false,
  labels: [],
  similarity: 0.5,
  searchText: { title: title.toLowerCase(), otherWords: [] },
  ...extra,
})
const ranked = (groups: Group[]) => rankGroups(groups, "analisi", { academicYear: 2026 })

describe("comparing a live and a prepared search", () => {
  const shape = { platforms: ["tg", "wa"] as const, limit: 2 }
  const base = [group(1, "Analisi I"), group(2, "Analisi II"), group(3, "Analisi Matematica")]

  it("finds nothing when every field, score and position is equal", () => {
    expect(compareSearches(ranked(base), ranked(base.map((g) => ({ ...g }))), shape)).toBeNull()
  })

  it("counts what differs without naming the query or any group", () => {
    const prepared = [{ ...base[0], labels: ["leonardo"] }, base[1], group(4, "Analisi Segreta", { type: "wa" })]
    const difference = compareSearches(ranked(base), ranked(prepared), shape)
    expect(difference).toEqual({
      platforms: "tg+wa",
      limit: 2,
      candidates: { live: 3, prepared: 3 },
      missing: 1,
      extra: 1,
      changed: 1,
      fields: ["labels"],
      order: true,
      output: true,
    })
    expect(JSON.stringify(difference)).not.toMatch(/analisi|segreta|leonardo|secret|"id"/i)
  })

  it("names score parts and nested fields, also beyond the returned page", () => {
    const prepared = base.map((g) =>
      g.id === 3 ? { ...g, similarity: 0.25, searchText: { title: "matematica", otherWords: [] } } : g
    )
    const difference = compareSearches(ranked(base), ranked(prepared), { ...shape, limit: 1 })
    expect(difference?.fields).toEqual(["score.text", "score.total", "searchText.title", "similarity"])
    expect([difference?.changed, difference?.order, difference?.output]).toEqual([1, false, false])
  })

  it("stops serving the prepared text at the first difference, until reset", () => {
    const serving = GROUP_SEARCH_SERVING
    expect(searchPath(true, serving, () => 0)).toBe("prepared")
    const difference = compareSearches(ranked(base), ranked(base.slice(1)), shape)
    if (!difference) throw new Error("expected a difference")
    recordDifference(difference)
    recordDifference(difference)
    // Every eligible search now serves the live result, compared, until the process restarts.
    expect(searchPath(true, serving, () => 0)).toBe("compare")
    expect(preparedSearchState()).toMatchObject({ counters: { mismatches: 2 }, breaker: { reason: "mismatch" } })
    expect(log.error).toHaveBeenCalledTimes(1)
    resetPreparedSearch()
    expect(searchPath(true, serving, () => 0)).toBe("prepared")
  })
})

describe("searchGroups through the injected database", () => {
  type Row = Record<string, unknown>
  const row = (id: number, title: string, extra: Row = {}): Row => ({
    id: String(id),
    type: "tg",
    title,
    tag: null,
    link: `https://t.me/+secret${id}`,
    hide: false,
    labels: ["ita"],
    similarity: "0.5",
    search_title: title.toLowerCase(),
    search_other_words: ["ita"],
    ...extra,
  })
  const gate = (ready: boolean, stale: number | null = ready ? 0 : null) => ({ source: "gate", ready, stale })
  const GATE = "gate AS MATERIALIZED"
  const fake = (respond: (statement: string) => Row[] | Error) => {
    const statements: string[] = []
    const db = {
      execute: vi.fn(async (query: SQL) => {
        const statement = text(query)
        statements.push(statement)
        const result = respond(statement)
        if (result instanceof Error) throw result
        return result
      }),
    }
    return { db: db as unknown as NonNullable<Parameters<typeof searchGroups>[1]>["db"], statements }
  }
  const search = { query: "analisi", limit: 6, includeHidden: false, platforms: ["tg", "wa"] as const }
  const prepared = { mode: "prepared" as const, percent: 100 }

  it("sends the live query alone in live mode", async () => {
    const { db, statements } = fake(() => [row(1, "Analisi I")])
    const found = await searchGroups(search, { db, serving: { mode: "live", percent: 100 } })
    expect(found.map((g) => g.id)).toEqual([1])
    expect(statements).toHaveLength(1)
    expect(statements[0]).toContain("common_group_search_fold(")
    expect(statements[0]).not.toContain(GATE)
    expect(statements[0]).not.toContain("common_group_search_invalidations")
  })

  it("uses the production serving when none is given: prepared, and compared for the sample", async () => {
    const open = fake(() => [{ source: "prepared", ready: null, stale: null, ...row(2, "Analisi II") }, gate(true)])
    expect((await searchGroups(search, { db: open.db, random: () => 0 })).map((g) => g.id)).toEqual([2])
    expect(preparedSearchState().counters).toMatchObject({ prepared: 1 })
    const observe = { setVariant: vi.fn() }
    const sampled = fake(() => [gate(false)])
    await searchGroups(search, { db: sampled.db, random: () => 0.995, observe })
    expect(observe.setVariant).toHaveBeenCalledExactlyOnceWith("compare")
    expect(preparedSearchState().counters).toMatchObject({ prepared: 1, notReady: 1 })
  })

  it("serves the prepared rows when the gate is open, and the live rows when it is not", async () => {
    const open = fake(() => [{ source: "prepared", ready: null, stale: null, ...row(2, "Analisi II") }, gate(true)])
    expect((await searchGroups(search, { db: open.db, serving: prepared })).map((g) => g.id)).toEqual([2])
    expect(open.statements).toHaveLength(1)
    expect(open.statements[0].match(/gate AS MATERIALIZED/g)).toHaveLength(1)
    // The live query stays out of the served statement, so its cost never triggers JIT compilation. Groups named by an
    // invalidation are derived one at a time from the refresh's own view.
    expect(open.statements[0]).not.toContain("common_group_search_fold(")
    expect(open.statements[0]).toContain("FROM common_group_search_source source")
    expect(open.statements[0]).toMatch(/LIMIT 1001\s/)

    const closed = fake((statement) => (statement.includes(GATE) ? [gate(false)] : [row(3, "Analisi III")]))
    expect((await searchGroups(search, { db: closed.db, serving: prepared })).map((g) => g.id)).toEqual([3])
    expect(closed.statements.map((statement) => statement.includes(GATE))).toEqual([true, false])
    expect(preparedSearchState().counters).toMatchObject({ prepared: 1, partial: 0, fallback: 1 })
  })

  it("serves the prepared rows while invalidations name some groups, counting the search as partial", async () => {
    const partial = fake(() => [
      { source: "prepared", ready: null, stale: null, ...row(4, "Analisi IV") },
      gate(true, 3),
    ])
    expect((await searchGroups(search, { db: partial.db, serving: prepared })).map((g) => g.id)).toEqual([4])
    expect(partial.statements).toHaveLength(1)
    expect(preparedSearchState().counters).toMatchObject({ prepared: 1, partial: 1, fallback: 0 })
  })

  it("falls back only for whole-platform invalidations of the searched platforms, and derives only their groups", async () => {
    const { db, statements } = fake(() => [gate(true)])
    await searchGroups({ ...search, platforms: ["tg"] }, { db, serving: prepared })
    expect(statements[0]).toContain(`source_id IS NULL AND (platform IS NULL OR platform IN ('tg'))`)
    expect(statements[0]).toContain("stale_tg AS MATERIALIZED")
    expect(statements[0]).not.toContain("stale_wa")
    expect(statements[0]).not.toContain("wa_groups")
  })

  it("keeps the live query for hidden-inclusive, filtered, empty and punctuation-only searches", async () => {
    const { db, statements } = fake(() => [])
    await searchGroups({ ...search, includeHidden: true }, { db, serving: prepared })
    await searchGroups({ ...search, requiredLabels: ["ita"] }, { db, serving: prepared })
    await searchGroups({ ...search, query: undefined }, { db, serving: prepared })
    await searchGroups({ ...search, query: "???" }, { db, serving: prepared })
    expect(statements.every((statement) => !statement.includes(GATE))).toBe(true)
    expect(preparedSearchState().counters.live).toBe(4)
  })

  it("serves the live rows in compare mode, and records a difference", async () => {
    const live = [row(1, "Analisi I"), row(2, "Analisi II")]
    const same = fake(() => [
      ...live.map((r) => ({ source: "live", ready: null, stale: null, ...r })),
      ...live.map((r) => ({ source: "prepared", ready: null, stale: null, ...r })),
      gate(true),
    ])
    const found = await searchGroups(search, { db: same.db, serving: { mode: "compare", percent: 0 } })
    expect(found.map((g) => g.id)).toEqual([1, 2])
    expect(same.statements).toHaveLength(1)
    expect(same.statements[0]).toContain("common_group_search_fold(")
    expect(preparedSearchState()).toMatchObject({ counters: { compared: 1, mismatches: 0 }, breaker: null })

    const differing = fake(() => [
      ...live.map((r) => ({ source: "live", ready: null, stale: null, ...r })),
      { source: "prepared", ready: null, stale: null, ...live[0], labels: ["eng"] },
      gate(true),
    ])
    const served = await searchGroups(search, { db: differing.db, serving: { mode: "compare", percent: 0 } })
    expect(served.map((g) => [g.id, g.labels])).toEqual([
      [1, ["ita"]],
      [2, ["ita"]],
    ])
    expect(preparedSearchState()).toMatchObject({
      counters: { compared: 2, mismatches: 1 },
      breaker: { reason: "mismatch" },
      lastDifference: { missing: 1, changed: 1, fields: ["labels"] },
    })
  })

  it("names the text that served each search as the call's telemetry variant", async () => {
    const variants: string[] = []
    const observe = { setVariant: (variant: string) => void variants.push(variant) }
    const live = fake(() => [row(1, "Analisi I")])
    await searchGroups(search, { db: live.db, serving: { mode: "live", percent: 100 }, observe })
    const open = fake(() => [{ source: "prepared", ready: null, ...row(2, "Analisi II") }, gate(true)])
    await searchGroups(search, { db: open.db, serving: prepared, observe })
    const closed = fake((statement) =>
      statement.includes("common_group_search_ready") ? [gate(false)] : [row(3, "Analisi III")]
    )
    await searchGroups(search, { db: closed.db, serving: prepared, observe })
    const compared = fake(() => [{ source: "live", ready: null, ...row(1, "Analisi I") }, gate(false)])
    await searchGroups(search, { db: compared.db, serving: { mode: "compare", percent: 0 }, observe })
    const failing = fake((statement) =>
      statement.includes("common_group_search_ready") ? new Error("boom") : [row(1, "Analisi I")]
    )
    await searchGroups(search, { db: failing.db, serving: prepared, observe })
    expect(variants).toEqual(["live", "prepared", "fallback", "compare", "fallback"])
  })

  it("retries with the live query alone when the statement fails, logging only the SQLSTATE", async () => {
    const failure = Object.assign(new Error("Failed query: ... params: analisi"), {
      cause: Object.assign(new Error('relation "common_group_search_source" does not exist'), { errno: "42P01" }),
    })
    const { db, statements } = fake((statement) => (statement.includes(GATE) ? failure : [row(1, "Analisi I")]))
    expect((await searchGroups(search, { db, serving: prepared })).map((g) => g.id)).toEqual([1])
    expect(statements).toHaveLength(2)
    expect(preparedSearchState().counters.errors).toBe(1)
    expect(log.warn).toHaveBeenCalledWith({ code: "42P01" }, expect.any(String))
    expect(JSON.stringify(log.warn.mock.calls)).not.toContain("analisi")
  })
})

describe("refreshOnce", () => {
  const stateRow = {
    ready: true,
    servable: true,
    stale: 0,
    format_version: 1,
    rows: "3",
    age_ms: "1.5",
    backlog: "0",
    backlog_age_ms: null,
  }
  const serializationFailure = () => Object.assign(new Error("tx"), { cause: { errno: "40001" } })
  const fake = (transaction: () => Promise<unknown>, ready = false) => {
    const db = {
      execute: vi.fn(async (query: SQL) => (text(query).includes("FROM (SELECT 1) one") ? [stateRow] : [{ ready }])),
      transaction: vi.fn(async (run: (tx: unknown) => Promise<unknown>, config: unknown) => {
        expect(config).toEqual({ isolationLevel: "repeatable read" })
        await transaction()
        return run({ execute: async () => [{ result: { status: "refreshed", rows: 3, invalidations: 2 } }] })
      }),
    }
    return db as unknown as NonNullable<Parameters<typeof refreshOnce>[0]>["db"] & typeof db
  }

  it("does nothing when the prepared text is ready, unless forced", async () => {
    const db = fake(async () => {}, true)
    expect(await refreshOnce({ db })).toMatchObject({
      status: "clean",
      attempts: 0,
      ready: true,
      servable: true,
      stale: 0,
      rows: 3,
      backlog: 0,
    })
    expect(db.transaction).not.toHaveBeenCalled()
    expect(await refreshOnce({ db, force: true })).toMatchObject({ status: "refreshed", built: 3, cleared: 2 })
  })

  it("retries serialization failures, then reports a conflict instead of throwing", async () => {
    let failures = 2
    const flaky = fake(async () => {
      if (failures-- > 0) throw serializationFailure()
    })
    expect(await refreshOnce({ db: flaky, retryDelayMs: 0 })).toMatchObject({ status: "refreshed", attempts: 3 })
    const stuck = fake(async () => {
      throw serializationFailure()
    })
    expect(await refreshOnce({ db: stuck, retryDelayMs: 0, maxAttempts: 4 })).toMatchObject({
      status: "conflict",
      attempts: 4,
    })
    expect(stuck.transaction).toHaveBeenCalledTimes(4)
  })

  it("reports another worker as busy, and throws other errors", async () => {
    const busy = fake(async () => {})
    busy.transaction.mockImplementationOnce(async (run) =>
      run({ execute: async () => [{ result: { status: "busy" } }] })
    )
    expect(await refreshOnce({ db: busy })).toMatchObject({ status: "busy", attempts: 1 })
    const down = fake(async () => {
      throw Object.assign(new Error("connection refused"), { cause: { errno: "08006" } })
    })
    await expect(refreshOnce({ db: down })).rejects.toThrow("connection refused")
  })

  it("reads the SQLSTATE through the driver's wrappers", () => {
    expect(sqlState(serializationFailure())).toBe("40001")
    expect(sqlState(new Error("plain"))).toBeUndefined()
  })
})

describe("the scheduler-ready refresher", () => {
  const result = (status: "refreshed" | "clean" | "busy" | "conflict") =>
    ({
      status,
      attempts: 1,
      durationMs: 1,
      ready: true,
      servable: true,
      stale: 0,
      formatVersion: 1,
      expectedFormatVersion: 1,
      rows: 1,
      ageMs: 0,
      backlog: 0,
      backlogAgeMs: null,
    }) as const

  it("refreshes at most once an interval, and checks again at once after a clean tick", async () => {
    let clock = 0
    const refresh = vi.fn(async () => result("refreshed"))
    const refresher = createGroupSearchRefresher({ minIntervalMs: 5000, refresh, now: () => clock })
    expect((await refresher.tick()).status).toBe("refreshed")
    clock = 4999
    expect(await refresher.tick()).toEqual({ status: "waiting", retryInMs: 1 })
    clock = 5000
    refresh.mockResolvedValueOnce(result("clean"))
    expect((await refresher.tick()).status).toBe("clean")
    expect((await refresher.tick()).status).toBe("refreshed")
    expect(refresh).toHaveBeenCalledTimes(3)
  })

  it("never overlaps itself", async () => {
    let finish: (value: ReturnType<typeof result>) => void = () => {}
    const refresher = createGroupSearchRefresher({
      refresh: () =>
        new Promise((resolve) => {
          finish = resolve
        }),
    })
    const first = refresher.tick()
    expect(await refresher.tick()).toEqual({ status: "running" })
    finish(result("refreshed"))
    expect((await first).status).toBe("refreshed")
  })

  it("backs off after failures and conflicts, never throwing", async () => {
    let clock = 0
    const refresh = vi.fn(async () => {
      throw new Error("down")
    })
    const refresher = createGroupSearchRefresher({
      minIntervalMs: 1000,
      maxBackoffMs: 3000,
      refresh,
      now: () => clock,
    })
    expect(await refresher.tick()).toEqual({ status: "failed", failures: 1, retryInMs: 1000 })
    clock = 1000
    expect(await refresher.tick()).toEqual({ status: "failed", failures: 2, retryInMs: 2000 })
    clock = 3000
    expect(await refresher.tick()).toEqual({ status: "failed", failures: 3, retryInMs: 3000 })
    expect(log.error).toHaveBeenCalledTimes(3)
    clock = 6000
    refresh.mockResolvedValueOnce(result("conflict") as never)
    expect((await refresher.tick()).status).toBe("conflict")
    expect(refresher.status()).toMatchObject({ failures: 4, notBefore: 9000 })
    clock = 9000
    refresh.mockResolvedValueOnce(result("busy") as never)
    expect((await refresher.tick()).status).toBe("busy")
    expect(refresher.status()).toMatchObject({ failures: 0, notBefore: 10000 })
  })
})
