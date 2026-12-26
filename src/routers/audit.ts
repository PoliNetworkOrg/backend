import { and, count, desc, eq, gte, ilike, lt, or, type SQL, sql } from "drizzle-orm"
import { z } from "zod"
import { telegramNames, userNames } from "@/audit/names"
import { DB, SCHEMA } from "@/db"
import { AUDIT_OUTCOME } from "@/db/schema/common/audit-events"
import { dashboard } from "@/idp/policies"
import { createTRPCRouter, policy } from "@/trpc"
import { DaysSchema, dayOf, dayStart, firstOfDays } from "@/utils/calendar"

const EVENTS = SCHEMA.COMMON.auditEvents

/** The first segment of an action: where in the ecosystem the change was made. A test keeps it in step with the routers. */
export const AUDIT_AREAS = [
  "associationCredits",
  "associationEvents",
  "associationPortal",
  "associationPromotions",
  "azure",
  "esign",
  "groups",
  "me",
  "people",
  "regulations",
  "soci",
  "switches",
  "tg",
  "wa",
  "web",
] as const

/** The day and the area of an event. Without parameters, so that `GROUP BY` repeats the same expressions. */
const day = dayOf(EVENTS.createdAt)
const area = sql<string>`split_part(${EVENTS.action}, '.', 1)`

const escapeLike = (value: string) => value.replace(/[\\%_]/g, (char) => `\\${char}`)

export const auditRouter = createTRPCRouter({
  /**
   * Every change made through the backend, newest first: who made it, on what, the state before and after, and the
   * outcome. Pages with `cursor`, the `nextCursor` of the previous page; `from` is inclusive, `to` exclusive.
   */
  list: policy(dashboard("audit:read"))
    .input(
      z.object({
        cursor: z.number().int().positive().optional(),
        limit: z.number().int().min(1).max(100).default(50),
        area: z.enum(AUDIT_AREAS).optional(),
        outcome: z.enum(Object.values(AUDIT_OUTCOME)).optional(),
        /** Matched against the action, the target, the reason and the error. */
        search: z.string().trim().max(100).optional(),
        target: z.object({ type: z.string().min(1), id: z.string().min(1) }).optional(),
        /** Who made the changes: an IdP subject, or a Telegram user. */
        actor: z
          .union([
            z.object({ sub: z.string().min(1) }),
            z.object({ telegramId: z.number().int().positive().max(Number.MAX_SAFE_INTEGER) }),
          ])
          .optional(),
        from: z.date().optional(),
        to: z.date().optional(),
      })
    )
    .query(async ({ input }) => {
      const conditions: SQL[] = []
      if (input.cursor) conditions.push(lt(EVENTS.id, input.cursor))
      if (input.area) conditions.push(ilike(EVENTS.action, `${input.area}.%`))
      if (input.outcome) conditions.push(eq(EVENTS.outcome, input.outcome))
      if (input.target) conditions.push(eq(EVENTS.targetType, input.target.type), eq(EVENTS.targetId, input.target.id))
      if (input.actor)
        conditions.push(
          "sub" in input.actor ? eq(EVENTS.actorSub, input.actor.sub) : eq(EVENTS.actorTgId, input.actor.telegramId)
        )
      if (input.from) conditions.push(gte(EVENTS.createdAt, input.from))
      if (input.to) conditions.push(lt(EVENTS.createdAt, input.to))
      if (input.search) {
        const pattern = `%${escapeLike(input.search)}%`
        const matches = or(
          ilike(EVENTS.action, pattern),
          ilike(EVENTS.targetLabel, pattern),
          ilike(EVENTS.targetId, pattern),
          ilike(EVENTS.reason, pattern),
          ilike(EVENTS.error, pattern)
        )
        if (matches) conditions.push(matches)
      }

      const rows = await DB.select()
        .from(EVENTS)
        .where(and(...conditions))
        .orderBy(desc(EVENTS.id))
        .limit(input.limit + 1)
      const page = rows.slice(0, input.limit)

      const subs = [...new Set(page.flatMap((row) => (row.actorSub ? [row.actorSub] : [])))]
      const telegramIds = new Set(page.flatMap((row) => (row.actorTgId === null ? [] : [row.actorTgId])))
      for (const row of page)
        if (row.targetType === "tg.user" && row.targetId && Number.isSafeInteger(Number(row.targetId)))
          telegramIds.add(Number(row.targetId))
      const [people, telegram] = await Promise.all([userNames(subs), telegramNames([...telegramIds])])

      return {
        events: page.map((row) => ({
          ...row,
          actorName:
            (row.actorSub ? people.get(row.actorSub) : undefined) ??
            (row.actorTgId === null ? undefined : telegram.get(row.actorTgId)) ??
            null,
          targetLabel:
            row.targetLabel ?? (row.targetType === "tg.user" ? (telegram.get(Number(row.targetId)) ?? null) : null),
        })),
        nextCursor: rows.length > input.limit ? (page.at(-1)?.id ?? null) : null,
      }
    }),

  /**
   * How many successful changes were made on each of the last `days` days (Europe/Rome) in each area, oldest day first:
   * `list` with `outcome: "success"`, counted. A day or an area without changes is left out. `area` is a string because
   * an area whose router is gone stays in the log.
   */
  activity: policy(dashboard("audit:read"))
    .input(DaysSchema)
    .output(z.array(z.object({ date: z.string(), area: z.string(), count: z.int().nonnegative() })))
    .query(({ input }) =>
      DB.select({ date: day, area, count: count() })
        .from(EVENTS)
        .where(
          and(
            eq(EVENTS.outcome, AUDIT_OUTCOME.SUCCESS),
            sql`${EVENTS.createdAt} >= ${dayStart(firstOfDays(new Date(), input.days))}`
          )
        )
        .groupBy(day, area)
        .orderBy(day, area)
    ),
})
