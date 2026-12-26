import { afterEach, describe, expect, it, vi } from "vitest"
import { createDeletions } from "@/switches/deletions"
import { RETIRED_SWITCHES, SWITCHES, type SwitchRegistry } from "@/switches/registry"
import { createSwitches, type StoredSwitch } from "@/switches/service"
import { memoryStore, REGISTRY, recordingLog } from "./switches-fixtures"

const NOW = new Date("2026-12-26T12:00:00Z")
const by = (changedBy: string | null, on: boolean, reason = "Before"): Omit<StoredSwitch, "name"> => ({
  on,
  reason,
  changedBy,
  changedAt: new Date("2026-12-01T00:00:00Z"),
})

function harness(options: { now?: Date; count?: () => Promise<number>; limitMs?: number } = {}) {
  const memory = memoryStore()
  const { lines, log } = recordingLog()
  const count = options.count ?? (async () => 12)
  const switches = createSwitches({
    registry: REGISTRY,
    deletions: { purge: async () => ({ count: await count(), unit: "synthetic records" }) },
    store: memory.store,
    log,
    now: () => options.now ?? NOW,
    limitMs: options.limitMs,
  })
  const put = (name: string, value: Omit<StoredSwitch, "name">) => memory.rows.set(name, { name, ...value })
  return { ...memory, lines, switches, put }
}

const refused = (code: string, reason: string) => ({ code, cause: { reason } })

describe("the registry", () => {
  it("declares each switch in full", () => {
    for (const [name, definition] of Object.entries<SwitchRegistry[string]>(SWITCHES)) {
      expect(name).toMatch(/^[a-z][a-z0-9]*(-[a-z0-9]+)*$/)
      expect(RETIRED_SWITCHES, name).not.toContain(name)
      expect(definition.title.trim(), name).not.toBe("")
      expect(definition.description.trim(), name).not.toBe("")
      expect(definition.issue, name).toMatch(/^https:\/\/github\.com\/PoliNetworkOrg\/[\w.-]+\/(issues|pull)\/\d+$/)
      // A date that exists. One in the past is fine: Admin shows it as due, and the tests go on.
      if (definition.reviewBy !== null)
        expect(new Date(`${definition.reviewBy}T00:00:00Z`).toISOString().slice(0, 10), name).toBe(definition.reviewBy)
      if (definition.deletes) expect(definition.default, `${name} deletes data: its safe value is off`).toBe(false)
    }
  })

  it("counts what each switch that deletes data would delete, and no other", () => {
    const deleting = Object.entries<SwitchRegistry[string]>(SWITCHES).filter(([, { deletes }]) => deletes)
    expect(Object.keys(createDeletions({ begin: () => Promise.reject(new Error("no database")) })).sort()).toEqual(
      deleting.map(([name]) => name).sort()
    )
  })
})

describe("reading", () => {
  afterEach(() => vi.useRealTimers())

  it("answers the default until a value is stored, and ignores names that left the registry", async () => {
    const { switches, put } = harness()
    expect([switches.isOn("safe"), switches.isOn("purge")]).toEqual([true, false])
    put("safe", by("usr_1", false))
    put("gone", by("usr_1", true))
    await switches.refresh()
    expect([switches.isOn("safe"), switches.isOn("purge")]).toEqual([false, false])
    expect((await switches.list()).map((state) => state.name)).toEqual(["safe", "purge"])
    expect(await switches.isOnNow("safe")).toBe(false)
  })

  it("keeps the last values while the database is unreachable, but takes a deleting job's switch as off", async () => {
    const { switches, put, state, lines } = harness()
    put("purge", by("usr_1", true))
    await switches.refresh()
    expect(await switches.isOnNow("purge")).toBe(true)

    state.fail = true
    await switches.refresh()
    await switches.refresh()
    expect(switches.isOn("purge")).toBe(true)
    expect(await switches.isOnNow("purge")).toBe(false)
    state.fail = false
    await switches.refresh()
    state.fail = true
    await switches.refresh()
    // One warning per outage.
    expect(lines).toEqual([
      "warn [SWITCHES] cannot read the switches: keeping the last values",
      "error [SWITCHES] cannot read a switch: taking it as off",
      "info [SWITCHES] reading the switches again",
      "warn [SWITCHES] cannot read the switches: keeping the last values",
    ])
  })

  it("counts a read that never answers as failed", async () => {
    const { switches, store } = harness({ limitMs: 5 })
    const signals: AbortSignal[] = []
    const never = (signal: AbortSignal) => {
      signals.push(signal)
      return new Promise<never>(() => {})
    }
    store.find = (_, signal) => never(signal)
    store.all = never
    expect(await switches.isOnNow("safe")).toBe(false)
    await switches.refresh()
    expect(switches.isOn("safe")).toBe(true)
    // Told to stop, so that it doesn't hold a connection.
    expect(signals.map((signal) => signal.aborted)).toEqual([true, true])
  })

  it("never lets a read that started before a change bring the old value back", async () => {
    const { switches, store } = harness()
    const read = store.all
    let release = () => {}
    const stale = new Promise<StoredSwitch[]>((resolve) => {
      release = () => resolve([])
    })
    store.all = () => {
      store.all = read
      return stale
    }
    const refreshing = switches.refresh()
    await switches.set({ name: "safe", on: false, expected: true, reason: "Incident" }, "usr_1")
    expect(switches.isOn("safe")).toBe(false)
    release()
    await refreshing
    expect(switches.isOn("safe")).toBe(false)
  })

  it("reads again every 5 seconds from the start to the stop", async () => {
    vi.useFakeTimers()
    const { switches, put } = harness()
    put("safe", by("usr_1", false))
    const running = await switches.start({ env: {} })
    expect(switches.isOn("safe")).toBe(false)
    put("safe", by("usr_1", true))
    await vi.advanceTimersByTimeAsync(5_000)
    expect(switches.isOn("safe")).toBe(true)
    await running.stop()
    put("safe", by("usr_1", false))
    await vi.advanceTimersByTimeAsync(20_000)
    expect(switches.isOn("safe")).toBe(true)
  })

  it("doesn't start without a first read", async () => {
    const { switches, state } = harness()
    state.fail = true
    await expect(switches.start({ env: {} })).rejects.toThrow("connection refused")
  })

  it("is due for review from its review date, in Rome", async () => {
    const due = async (now: string) => (await harness({ now: new Date(now) }).switches.list()).map((s) => s.reviewDue)
    // 23:59 on 30 March and midnight on the 31st, in Rome.
    expect(await due("2027-03-30T21:59:00Z")).toEqual([false, false])
    expect(await due("2027-03-30T22:00:00Z")).toEqual([false, true])
    expect(await due("2028-01-01T00:00:00Z")).toEqual([false, true])
  })
})

describe("environment values", () => {
  it("ignores what is neither on nor off, and says so", async () => {
    const { switches, rows, lines } = harness()
    const running = await switches.start({ env: { SAFE_FEATURE: "false", PURGE_FEATURE: "" } })
    await running.stop()
    expect(rows.size).toBe(0)
    expect(lines).toEqual(["warn [SWITCHES] ignoring a variable that is neither on nor off"])
  })
})

describe("a copy that never ends", () => {
  it("fails the startup", async () => {
    const { switches, store } = harness({ limitMs: 5 })
    store.update = () => new Promise(() => {})
    await expect(switches.start({ env: { SAFE_FEATURE: "off" } })).rejects.toThrow("no answer in 5 ms")
  })
})

describe("changing", () => {
  const purge = { name: "purge", on: true, expected: false, reason: "The policy is published" }

  it("turns on a switch that deletes data only with its name, and says how many records go", async () => {
    const { switches, rows } = harness()
    for (const confirm of [undefined, "", "Purge", "safe"])
      await expect(switches.set({ ...purge, confirm }, "usr_1")).rejects.toMatchObject(
        refused("BAD_REQUEST", "confirm_mismatch")
      )
    expect(rows.size).toBe(0)
    expect(await switches.preview("purge")).toEqual({ count: 12, unit: "synthetic records" })
    expect(await switches.set({ ...purge, confirm: "purge" }, "usr_1")).toMatchObject({
      changed: true,
      wouldDelete: 12,
      state: { on: true },
    })
    // Off again, at once.
    expect(await switches.set({ ...purge, on: false, expected: true }, "usr_1")).toMatchObject({
      changed: true,
      wouldDelete: null,
      state: { on: false },
    })
  })

  it("can't be turned on by claiming that it was on already", async () => {
    const { switches, rows } = harness()
    await expect(switches.set({ ...purge, expected: true }, "usr_1")).rejects.toMatchObject(
      refused("CONFLICT", "switch_changed")
    )
    expect(rows.size).toBe(0)
  })

  it("stays off when the records can't be counted", async () => {
    const { switches, rows } = harness({ count: () => Promise.reject(new Error("statement timeout")) })
    const failure = refused("SERVICE_UNAVAILABLE", "count_unavailable")
    await expect(switches.preview("purge")).rejects.toMatchObject(failure)
    await expect(switches.set({ ...purge, confirm: "purge" }, "usr_1")).rejects.toMatchObject(failure)
    expect(rows.size).toBe(0)
    expect(switches.isOn("purge")).toBe(false)
  })

  it("saves the same value as a person's decision once, and then changes nothing", async () => {
    const { switches, put, rows } = harness()
    const keep = { name: "safe", on: true, expected: true, reason: "Checked with IT" }
    expect((await switches.set(keep, "usr_1")).changed).toBe(true)
    expect((await switches.set({ ...keep, reason: "Again" }, "usr_2")).changed).toBe(false)
    expect(rows.get("safe")).toMatchObject({ changedBy: "usr_1", reason: "Checked with IT" })
    put("safe", by(null, true, "Copied from SAFE_FEATURE"))
    expect((await switches.set(keep, "usr_2")).changed).toBe(true)
    expect(rows.get("safe")).toMatchObject({ changedBy: "usr_2" })
  })

  it("knows only the registry's own names", async () => {
    const { switches } = harness()
    for (const name of ["missing", "constructor", "__proto__"]) {
      await expect(switches.preview(name)).rejects.toMatchObject(refused("NOT_FOUND", "unknown_switch"))
      await expect(switches.set({ name, on: true, expected: false, reason: "Why not" }, "usr_1")).rejects.toMatchObject(
        refused("NOT_FOUND", "unknown_switch")
      )
    }
  })
})
