import { type SQL, type SQLWrapper, sql } from "drizzle-orm"
import { z } from "zod"

/**
 * Days ("2026-10-11") and months ("2026-10") in the association's time zone, for the dashboard's charts: a row counts
 * in the day it happened in Rome, whatever the server's time zone.
 */
const romeDate = new Intl.DateTimeFormat("en-CA", {
  timeZone: "Europe/Rome",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
})

export const romeDay = (at: Date) => romeDate.format(at)

/** The day `offset` days after `day`. */
export function addDays(day: string, offset: number) {
  const at = new Date(`${day}T00:00:00Z`)
  at.setUTCDate(at.getUTCDate() + offset)
  return at.toISOString().slice(0, 10)
}

/** The month `offset` months after `month`. */
export function addMonths(month: string, offset: number) {
  const [year, number] = month.split("-").map(Number)
  return new Date(Date.UTC(year, number - 1 + offset, 1)).toISOString().slice(0, 7)
}

/** The `count` months that end `ahead` months after the current one, oldest first. */
export function romeMonths(now: Date, count: number, ahead = 0): string[] {
  const current = romeDay(now).slice(0, 7)
  return Array.from({ length: count }, (_, index) => addMonths(current, 1 - count + index + ahead))
}

/** The last day of `month`. */
const monthEnd = (month: string) => addDays(`${addMonths(month, 1)}-01`, -1)

/** The day each month is measured on: its last one, or today for the current one. */
export function monthEnds(now: Date, months: readonly string[]): string[] {
  const today = romeDay(now)
  return months.map((month) => {
    const end = monthEnd(month)
    return end < today ? end : today
  })
}

/** The day, or the month, of a `timestamptz` column. Without parameters, so that it can be repeated in `GROUP BY`. */
export const dayOf = (column: SQLWrapper) => sql<string>`to_char(${column} AT TIME ZONE 'Europe/Rome', 'YYYY-MM-DD')`
export const monthOf = (column: SQLWrapper) => sql<string>`to_char(${column} AT TIME ZONE 'Europe/Rome', 'YYYY-MM')`

/** The instant a day starts, to compare a `timestamptz` column with (and so use its index). */
export const dayStart = (day: string): SQL => sql`(${day}::text::timestamp AT TIME ZONE 'Europe/Rome')`
export const monthStart = (month: string): SQL => dayStart(`${month}-01`)

/** The instant after a day ends, from a `date` expression. */
export const dayAfter = (day: SQL): SQL => sql`((${day} + 1)::timestamp AT TIME ZONE 'Europe/Rome')`

/** How many months a chart shows, the current one included. */
export const MonthsSchema = z.object({ months: z.int().min(1).max(60).default(12) }).prefault({})
/** The same, for what is planned: the last `ahead` of them haven't started yet. */
export const MonthsAheadSchema = z
  .object({ months: z.int().min(1).max(60).default(12), ahead: z.int().min(0).max(12).default(0) })
  .prefault({})
/** How many days a chart shows, today included. */
export const DaysSchema = z.object({ days: z.int().min(1).max(731).default(90) }).prefault({})

/** The first of the last `days` days, today included. */
export const firstOfDays = (now: Date, days: number) => addDays(romeDay(now), 1 - days)

const amount = z.int().nonnegative()
export const DayCountsSchema = z.array(z.object({ date: z.string(), count: amount }))
export const MonthCountsSchema = z.array(z.object({ month: z.string(), count: amount }))
export type MonthCounts = z.infer<typeof MonthCountsSchema>

/** One entry per month of `months`, zero for those `rows` leaves out. */
export function everyMonth(months: readonly string[], rows: readonly { month: string; count: number }[]): MonthCounts {
  const counts = new Map(rows.map((row) => [row.month, row.count]))
  return months.map((month) => ({ month, count: counts.get(month) ?? 0 }))
}

/** `(month, day)` rows to join with, one for each month and the day it is measured on. */
export function monthEndRows(now: Date, count: number) {
  const months = romeMonths(now, count)
  const days = monthEnds(now, months)
  const values = months.map((month, index) => sql`(${month}::text, ${days[index]}::text::date)`)
  return { months, rows: sql`(VALUES ${sql.join(values, sql`, `)}) AS measured(month, day)` }
}
