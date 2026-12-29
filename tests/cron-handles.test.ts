import type { CronOptions } from "croner"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { WorkTracker } from "@/runtime/work"

const state = vi.hoisted(() => ({
  client: { name: "bun sql" },
  retention: [] as { name: string; signal: AbortSignal; client: unknown }[],
  logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn() },
  outbox: {
    idle: false,
    commands: 2,
    mail: 1,
    stuck: 0,
    oldestCommandMs: 90_000 as number | null,
    oldestMailMs: null as number | null,
  },
  ticks: 0,
  matcherRuns: 0,
  promotions: [] as AbortSignal[],
  shortLinks: [] as { name: string; signal: AbortSignal }[],
}))

vi.mock("@/db", () => ({ DB: { $client: state.client } }))
vi.mock("@/logger", () => ({ logger: state.logger }))
vi.mock("@/regulations/config", () => ({ regulationsConfig: { REGULATIONS_RECONCILE_SECONDS: 60 } }))
vi.mock("@/people", () => ({ people: { deliverPending: async () => state.outbox } }))
vi.mock("@/associations", () => ({
  deliverAssociationPromotions: async (signal: AbortSignal) => void state.promotions.push(signal),
}))
vi.mock("@/groups/search-refresh", () => ({
  groupSearchRefresher: {
    tick: async () => {
      state.ticks++
      return { status: "disabled" }
    },
  },
}))
vi.mock("@/groups/suggestion-run", () => ({
  runMatchersNightly: async () => {
    state.matcherRuns++
  },
}))
vi.mock("@/groups/short-links", () => ({
  shortLinks: {
    pushScheduled: async (signal: AbortSignal) => void state.shortLinks.push({ name: "push", signal }),
    syncAll: async (signal: AbortSignal) => void state.shortLinks.push({ name: "full", signal }),
  },
}))
vi.mock("@/retention", () => {
  const record = (name: string) => async (options: { signal: AbortSignal; client: unknown }) =>
    void state.retention.push({ name, ...options })
  return {
    countMessageDays: record("messageDays"),
    cleanMessages: record("messages"),
    cleanAuditLog: record("auditLog"),
    cleanModerationItems: record("moderationItems"),
    cleanTelegramUsers: record("telegramUsers"),
    cleanAuditEvents: record("auditEvents"),
    cleanProjectVerifications: record("projectVerifications"),
    cleanRegulationsCompiles: record("regulationsCompiles"),
    cleanPostImages: record("postImages"),
  }
})

const { cron, schedule } = await import("@/cron")
const { loadTelemetryConfig, shutdown, startTelemetry, telemetryRegistry } = await import("@/telemetry")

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
      "project-mail",
      "association-promotions",
      "people-mail",
      "soci-mail",
      "soci-daily",
      "group-matchers",
      "group-short-links",
      "group-short-links-full",
      "group-search-refresh",
    ])
    expect(jobs.map((job) => [job.pattern, job.options])).toEqual([
      ["0 23 4 * * *", {}],
      ["0 */10 * * * *", {}],
      ["* * * * * *", { protect: true, interval: 60 }],
      ["0 41 4 * * *", {}],
      ["0 * * * * *", { protect: true }],
      ["0 * * * * *", { protect: true }],
      ["0 * * * * *", { protect: true }],
      ["0 * * * * *", { protect: true }],
      ["0 * * * * *", {}],
      ["0 0 8 * * *", { timezone: "Europe/Rome" }],
      ["0 11 5 * * *", { protect: true }],
      ["0 */5 * * * *", { protect: true }],
      ["0 47 4 * * *", { protect: true }],
      ["*/2 * * * * *", { protect: true }],
    ])

    await jobs[4].run()
    expect(associationDelivery).toHaveBeenCalledWith(expect.any(AbortSignal))

    state.logger.error.mockClear()
    await jobs[0].run()
    // A step that throws ends the run early: the job only logs it.
    expect(state.logger.error).not.toHaveBeenCalled()
    expect(state.retention.map((call) => call.name)).toEqual([
      // Counted before they are deleted.
      "messageDays",
      "messages",
      "auditLog",
      "moderationItems",
      "telegramUsers",
      "auditEvents",
      "projectVerifications",
      "regulationsCompiles",
      "postImages",
    ])
    expect(state.retention.every((call) => call.client === state.client && call.signal instanceof AbortSignal)).toBe(
      true
    )
    handle.stop()
  })
})

describe("wiring other lanes' jobs", () => {
  it("ticks the group search refresher every 2 s without overlap, in every server process", async () => {
    const { jobs, scheduler } = fakeScheduler()
    const handle = cron({ work: new WorkTracker(), associationDelivery: async () => {}, scheduler })
    expect(handle.jobs).toHaveLength(14)
    expect(handle.jobs.at(-1)).toBe("group-search-refresh")
    const refresh = jobs.at(-1)
    expect([refresh?.pattern, refresh?.options]).toEqual(["*/2 * * * * *", { protect: true }])
    await refresh?.run()
    expect(state.ticks).toBe(1)
    handle.stop()
  })

  it("has the bot post the scheduled promotions every minute, with the signal of shutdown", async () => {
    const { jobs, scheduler } = fakeScheduler()
    const handle = cron({ work: new WorkTracker(), associationDelivery: async () => {}, scheduler })
    await jobs[handle.jobs.indexOf("association-promotions")].run()
    expect(state.promotions).toEqual([expect.any(AbortSignal)])
    // As shutdown begins, not once it stops waiting: the bot is not asked for another group meanwhile.
    expect(state.promotions[0].aborted).toBe(false)
    handle.stop()
    expect(state.promotions[0].aborted).toBe(true)
  })

  it("runs the group matchers each night", async () => {
    const { jobs, scheduler } = fakeScheduler()
    const handle = cron({ work: new WorkTracker(), associationDelivery: async () => {}, scheduler })
    await jobs[handle.jobs.indexOf("group-matchers")].run()
    expect(state.matcherRuns).toBe(1)
    handle.stop()
  })

  it("pushes the changed short links every five minutes, and all of them each night", async () => {
    const { jobs, scheduler } = fakeScheduler()
    const handle = cron({ work: new WorkTracker(), associationDelivery: async () => {}, scheduler })
    await jobs[handle.jobs.indexOf("group-short-links")].run()
    await jobs[handle.jobs.indexOf("group-short-links-full")].run()
    expect(state.shortLinks).toEqual([
      { name: "push", signal: expect.any(AbortSignal) },
      { name: "full", signal: expect.any(AbortSignal) },
    ])
    handle.stop()
  })

  it("exports how long the People outbox's oldest work waited", async () => {
    const { config } = loadTelemetryConfig({ METRICS_PORT: "1" })
    await startTelemetry({ config, logger: state.logger, processMetrics: false })
    try {
      const { jobs, scheduler } = fakeScheduler()
      const handle = cron({ work: new WorkTracker(), associationDelivery: async () => {}, scheduler })
      await jobs[handle.jobs.indexOf("people-mail")].run()
      const rendered = telemetryRegistry().render()
      expect(rendered).toContain('pn_job_oldest_age_seconds{queue="people_commands",release="unknown"} 90')
      expect(rendered).toContain('pn_job_oldest_age_seconds{queue="people_mail",release="unknown"} 0')
      expect(state.logger.info).toHaveBeenCalledWith({ outbox: state.outbox }, "[CRON] People outbox")
      handle.stop()
    } finally {
      await shutdown()
    }
  })
})
