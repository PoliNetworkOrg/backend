import type { CronOptions } from "croner"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { WorkTracker } from "@/runtime/work"

const state = vi.hoisted(() => ({
  client: { name: "bun sql" },
  retention: [] as { name: string; signal: AbortSignal; client: unknown }[],
  logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn() },
}))

vi.mock("@/db", () => ({ DB: { $client: state.client } }))
vi.mock("@/logger", () => ({ logger: state.logger }))
vi.mock("@/regulations/config", () => ({ regulationsConfig: { REGULATIONS_RECONCILE_SECONDS: 60 } }))
vi.mock("@/retention", () => {
  const record = (name: string) => async (options: { signal: AbortSignal; client: unknown }) =>
    void state.retention.push({ name, ...options })
  return {
    cleanMessages: record("messages"),
    cleanAuditLog: record("auditLog"),
    cleanAuditEvents: record("auditEvents"),
  }
})

const { cron, schedule } = await import("@/cron")

/** A scheduler the test fires by hand. */
function fakeScheduler() {
  const jobs: { pattern: string; options: CronOptions; run: () => Promise<void>; stopped: boolean }[] = []
  return {
    jobs,
    scheduler: (pattern: string, options: CronOptions, run: () => Promise<void>) => {
      const job = { pattern, options, run, stopped: false }
      jobs.push(job)
      return {
        stop: () => {
          job.stopped = true
        },
      }
    },
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  state.retention.length = 0
})

describe("schedule", () => {
  it("counts each run as work, lists it while it runs and logs a job that throws", async () => {
    const { jobs, scheduler } = fakeScheduler()
    const work = new WorkTracker()
    let finish: () => void = () => {}
    const handle = schedule(
      [
        {
          name: "slow",
          pattern: "0 * * * * *",
          run: () =>
            new Promise<void>((resolve) => {
              finish = resolve
            }),
        },
        {
          name: "broken",
          pattern: "0 * * * * *",
          run: async () => {
            throw new Error("boom")
          },
        },
      ],
      { work, scheduler }
    )
    expect(handle.jobs).toEqual(["slow", "broken"])
    const slow = jobs[0].run()
    await Promise.resolve()
    expect(handle.open()).toEqual([{ kind: "cron:slow", ageMs: expect.any(Number) }])
    await jobs[1].run()
    expect(state.logger.error).toHaveBeenCalledWith(expect.any(Error), "[CRON] broken")
    finish()
    await slow
    expect(handle.open()).toEqual([])
  })

  it("stops scheduling: no run starts after stop, runs in progress go on", async () => {
    const { jobs, scheduler } = fakeScheduler()
    const work = new WorkTracker()
    const run = vi.fn(async (_signal: AbortSignal) => {})
    let finish: () => void = () => {}
    const handle = schedule(
      [
        { name: "a", pattern: "0 * * * * *", run },
        {
          name: "long",
          pattern: "0 * * * * *",
          run: () =>
            new Promise<void>((resolve) => {
              finish = resolve
            }),
        },
      ],
      { work, scheduler }
    )
    const running = jobs[1].run()
    handle.stop()
    handle.stop()
    expect(jobs.every((job) => job.stopped)).toBe(true)
    await jobs[0].run()
    expect(run).not.toHaveBeenCalled()
    expect(handle.open()).toHaveLength(1)
    finish()
    await running
  })

  it("passes each run a signal that shutdown aborts", async () => {
    const { jobs, scheduler } = fakeScheduler()
    const work = new WorkTracker()
    let seen: AbortSignal | undefined
    schedule(
      [
        {
          name: "drain",
          pattern: "0 * * * * *",
          run: (signal) => {
            seen = signal
            return new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve()))
          },
        },
      ],
      { work, scheduler }
    )
    const running = jobs[0].run()
    work.abortAll()
    await running
    expect(seen?.aborted).toBe(true)
  })
})

describe("cron", () => {
  it("schedules the backend's jobs with their patterns and runs retention with the signal", async () => {
    const { jobs, scheduler } = fakeScheduler()
    const work = new WorkTracker()
    const associationDelivery = vi.fn(async (_signal: AbortSignal) => {})
    const handle = cron({ work, associationDelivery, scheduler })
    expect(handle.jobs).toEqual([
      "retention",
      "esign-sweep",
      "regulations-reconcile",
      "webhook-deliveries",
      "association-mail",
      "people-mail",
      "soci-mail",
      "soci-daily",
    ])
    expect(jobs.map((job) => [job.pattern, job.options])).toEqual([
      ["0 23 4 * * *", {}],
      ["0 */10 * * * *", {}],
      ["* * * * * *", { protect: true, interval: 60 }],
      ["0 41 4 * * *", {}],
      ["0 * * * * *", { protect: true }],
      ["0 * * * * *", { protect: true }],
      ["0 * * * * *", {}],
      ["0 0 8 * * *", { timezone: "Europe/Rome" }],
    ])

    await jobs[4].run()
    expect(associationDelivery).toHaveBeenCalledWith(expect.any(AbortSignal))

    await jobs[0].run()
    expect(state.retention.map((call) => call.name)).toEqual(["messages", "auditLog", "auditEvents"])
    expect(state.retention.every((call) => call.client === state.client && call.signal instanceof AbortSignal)).toBe(
      true
    )
    handle.stop()
  })
})
