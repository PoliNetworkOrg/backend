import { Cron, type CronOptions } from "croner"
import { DB } from "./db"
import { logger } from "./logger"
import { regulationsConfig } from "./regulations/config"
import {
  cleanAuditEvents,
  cleanAuditLog,
  cleanMessages,
  cleanModerationItems,
  cleanPostImages,
  cleanProjectVerifications,
  cleanRegulationsCompiles,
  cleanTelegramUsers,
  countMessageDays,
} from "./retention"
import type { OpenWork, WorkTracker } from "./runtime/work"
import { recordJobAge } from "./telemetry"

/**
 * A recurring job. `run` handles its own errors; its signal aborts when shutdown stops waiting for it. `stopping` aborts
 * earlier, as shutdown begins: a job that works through a queue starts nothing more.
 */
export type ScheduledJob = {
  readonly name: string
  readonly pattern: string
  readonly options?: CronOptions
  readonly run: (signal: AbortSignal, stopping: AbortSignal) => Promise<void>
}

/** Starts calling `run` on `pattern`: croner in production, a fake in tests. */
export type Scheduler = (pattern: string, options: CronOptions, run: () => Promise<void>) => { stop(): void }

export type CronHandle = {
  readonly jobs: readonly string[]
  /** Stops scheduling: no job starts after this. Runs in progress go on, counted in the work tracker. */
  stop(): void
  /** The runs in progress. */
  open(): OpenWork[]
}

const croner: Scheduler = (pattern, options, run) => new Cron(pattern, options, run)

/**
 * Schedules `jobs`. Each run is counted in `work`, so that shutdown waits for it (and then aborts its signal), and a job
 * that throws is logged without stopping the others.
 */
export function schedule(
  jobs: readonly ScheduledJob[],
  deps: { readonly work: WorkTracker; readonly scheduler?: Scheduler }
): CronHandle {
  const scheduler = deps.scheduler ?? croner
  const stopping = new AbortController()
  const kinds = new Set(jobs.map((job) => `cron:${job.name}`))
  const handles = jobs.map((job) =>
    scheduler(job.pattern, job.options ?? {}, async () => {
      if (stopping.signal.aborted) return
      try {
        await deps.work.run(`cron:${job.name}`, (signal) => job.run(signal, stopping.signal))
      } catch (err) {
        logger.error(err, `[CRON] ${job.name}`)
      }
    })
  )
  return {
    jobs: jobs.map((job) => job.name),
    stop() {
      if (stopping.signal.aborted) return
      stopping.abort()
      for (const handle of handles) handle.stop()
      logger.info("[CRON] stopped scheduling")
    },
    open: () => deps.work.open().filter((item) => kinds.has(item.kind)),
  }
}

export type BackendJobDeps = {
  readonly associationDelivery: (signal: AbortSignal) => Promise<void>
}

/** The backend's jobs. Process-local: two processes run each one twice, so every job must tolerate overlap. */
export function backendJobs(deps: BackendJobDeps): ScheduledJob[] {
  return [
    {
      name: "retention",
      pattern: "0 23 4 * * *",
      run: async (signal) => {
        logger.info("[CRON] start")
        const options = { client: DB.$client, signal }
        // Before the messages it counts are deleted. They go even when it fails: the next night counts the week again.
        await countMessageDays(options)
        await cleanMessages(options)
        await cleanAuditLog(options)
        await cleanModerationItems(options)
        // After the moderation records, which keep the profiles of the people they name.
        await cleanTelegramUsers(options)
        await cleanAuditEvents(options)
        await cleanProjectVerifications(options)
        await cleanRegulationsCompiles(options)
        await cleanPostImages(options)
        logger.info("[CRON] end")
      },
    },
    {
      // Expired signing jobs drop their prepared PDFs; abandoned uploads go after a day.
      name: "esign-sweep",
      pattern: "0 */10 * * * *",
      run: async () => {
        try {
          const { esign } = await import("./esign")
          await esign.sweep()
        } catch (err) {
          logger.error(err, "[CRON] esign sweep")
        }
      },
    },
    {
      // Regulations: the GitHub webhook (/public/webhooks/github) drives emanations; this reconciles missed deliveries.
      name: "regulations-reconcile",
      pattern: "* * * * * *",
      options: { protect: true, interval: regulationsConfig.REGULATIONS_RECONCILE_SECONDS },
      run: async () => {
        try {
          const { regulationsEmanation } = await import("./regulations")
          await regulationsEmanation?.tick()
        } catch (err) {
          logger.error(err, "[CRON] regulations emanation")
        }
      },
    },
    {
      name: "webhook-deliveries",
      pattern: "0 41 4 * * *",
      run: async () => {
        try {
          const { pruneWebhookDeliveries } = await import("./public/github-webhook")
          await pruneWebhookDeliveries(DB)
        } catch (err) {
          logger.error(err, "[CRON] webhook deliveries")
        }
      },
    },
    // The delivery-state worker on the process runtime (src/runtime/association-delivery.ts).
    {
      name: "association-mail",
      pattern: "0 * * * * *",
      options: { protect: true },
      run: (signal) => deps.associationDelivery(signal),
    },
    {
      // The Progetti portal's outcome emails (src/projects/mail-outbox.ts), queued with each decision.
      name: "project-mail",
      pattern: "0 * * * * *",
      options: { protect: true },
      run: async () => {
        try {
          const { deliverProjectMail } = await import("./projects")
          await deliverProjectMail()
        } catch (err) {
          logger.error(err, "[CRON] Project mail outbox")
        }
      },
    },
    {
      // The promotions scheduled with the bot. A run lasts as long as its groups take: one at a time, up to a minute each.
      name: "association-promotions",
      pattern: "0 * * * * *",
      options: { protect: true },
      // One group may take longer than shutdown waits: none is asked for once it begins.
      run: async (_signal, stopping) => {
        try {
          const { deliverAssociationPromotions } = await import("./associations")
          await deliverAssociationPromotions(stopping)
        } catch (err) {
          logger.error(err, "[CRON] Association promotions")
        }
      },
    },
    {
      // A run that takes longer than a minute (many role commands for Auth) is never overlapped by the next one.
      name: "people-mail",
      pattern: "0 * * * * *",
      options: { protect: true },
      run: async () => {
        try {
          const { people } = await import("./people")
          const run = await people.deliverPending()
          // How long the oldest work had waited when the run started (pn_job_oldest_age_seconds).
          recordJobAge("people_commands", run.oldestCommandMs)
          recordJobAge("people_mail", run.oldestMailMs)
          if (!run.idle) logger.info({ outbox: run }, "[CRON] People outbox")
        } catch (err) {
          logger.error(err, "[CRON] People mail outbox")
        }
      },
    },
    {
      name: "soci-mail",
      pattern: "0 * * * * *",
      run: async () => {
        try {
          const { soci } = await import("./soci")
          await soci.deliverPending()
        } catch (err) {
          logger.error(err, "[CRON] Soci mail outbox")
        }
      },
    },
    {
      // Opens the fee year, sends the December reminders and the birthday emails. Idempotent, and a missed day is caught up the next one.
      name: "soci-daily",
      pattern: "0 0 8 * * *",
      options: { timezone: "Europe/Rome" },
      run: async () => {
        try {
          const { soci } = await import("./soci")
          await soci.runDaily()
        } catch (err) {
          logger.error(err, "[CRON] Soci daily fee run")
        }
        try {
          const { soci } = await import("./soci")
          await soci.sendBirthdays()
        } catch (err) {
          logger.error(err, "[CRON] Soci birthday emails")
        }
      },
    },
    {
      // Proposes exams for groups and courses for labels (README.md, "Suggestions"): what a new group or a new catalogue
      // adds is found the next night. One process at a time runs it, and running it again changes nothing.
      name: "group-matchers",
      pattern: "0 11 5 * * *",
      options: { protect: true },
      run: async () => {
        const { runMatchersNightly } = await import("./groups/suggestion-run")
        await runMatchersNightly()
      },
    },
    {
      // Pushes the groups' links that changed to polinet.cc: what the mutations could not (README.md, "Short links").
      name: "group-short-links",
      pattern: "0 */5 * * * *",
      options: { protect: true },
      run: async (signal) => {
        const { shortLinks } = await import("./groups/short-links")
        await shortLinks.pushScheduled(signal)
      },
    },
    {
      // Every link again, and none besides them. Off the minutes of the job above, though they wait for each other.
      name: "group-short-links-full",
      pattern: "0 47 4 * * *",
      options: { protect: true },
      run: async (signal) => {
        const { shortLinks } = await import("./groups/short-links")
        await shortLinks.syncAll(signal)
      },
    },
    {
      // Rebuilds the prepared group search text once writes have invalidated it (README.md, "Prepared search"). The
      // refresher never throws or overlaps itself, refreshes at most every 5 s and backs off after failures; processes
      // share the work through a try-lock.
      name: "group-search-refresh",
      pattern: "*/2 * * * * *",
      options: { protect: true },
      run: async () => {
        const { groupSearchRefresher } = await import("./groups/search-refresh")
        await groupSearchRefresher.tick()
      },
    },
  ]
}

/** Schedules the backend's jobs; called once the database, the runtime and the server are up. */
export function cron(
  deps: BackendJobDeps & { readonly work: WorkTracker; readonly scheduler?: Scheduler }
): CronHandle {
  const handle = schedule(backendJobs(deps), deps)
  logger.info({ jobs: handle.jobs }, "[CRON] scheduled")
  return handle
}
