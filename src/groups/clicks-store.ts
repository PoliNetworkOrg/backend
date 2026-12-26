/**
 * The daily clicks of the groups' short links, `common_group_signals_daily`: what the score reads (`./clicks.ts`), and
 * the move to a supergroup's new id. README.md, "Click signals".
 */
import { and, eq, inArray, type SQL, sql } from "drizzle-orm"
import { DB, SCHEMA } from "@/db"
import { runCancellable } from "@/runtime/sql"
import { addDays, dayOf, romeDay } from "@/utils/calendar"
import { CLICKS, type ClickData, type DayClicks, type GroupClicks } from "./clicks"
import { type GroupKey, type GroupPlatform, groupKey } from "./ranking"

const SIGNALS = SCHEMA.COMMON.groupSignalsDaily
const LABELS = SCHEMA.COMMON.groupLabels
const TG_GROUPS = SCHEMA.TG.groups
const TG_LABELS = SCHEMA.TG.tgGroupLabelRelations
const WA_GROUPS = SCHEMA.WA.waGroups
const WA_LABELS = SCHEMA.WA.waGroupLabelRelations

type Tx = Parameters<Parameters<typeof DB.transaction>[0]>[0]

const DAY_MS = 24 * 60 * 60 * 1000
/** How many days `day` is before `last`; negative after it. */
const daysBefore = (last: string, day: string) => Math.round((Date.parse(last) - Date.parse(day)) / DAY_MS)

type GroupRow = {
  platform: GroupPlatform
  id: number | string
  listed: string
  cohorts: string[]
  first: string | null
}
type ClicksRow = {
  platform: GroupPlatform
  id: number | string
  last_year: boolean
  ages: ArrayLike<number>
  clicks: ArrayLike<number>
}

/** How long PostgreSQL may take for each of the two reads; they take about 0.15 s with three years of clicks. */
const READ_DEADLINES = { statementTimeoutMs: 2_000, lockTimeoutMs: 1_000 }

/** Every listed group with its clicks in the score's window, and in the same days a year earlier. */
export async function loadClickData(now: Date, signal: AbortSignal): Promise<ClickData> {
  // Today's total still grows, so the window ends yesterday.
  const last = addDays(romeDay(now), -1)
  const lastYear = addDays(last, -CLICKS.yearDays)
  const window = (end: string) =>
    sql`${SIGNALS.day} BETWEEN ${addDays(end, 1 - CLICKS.windowDays)}::text::date AND ${end}::text::date`
  const cohortsOf = (relations: typeof TG_LABELS | typeof WA_LABELS, groupId: SQL) =>
    sql`ARRAY(SELECT ${LABELS.label}::text FROM ${relations} JOIN ${LABELS} ON ${LABELS.id} = ${relations.labelId}
      WHERE ${relations.groupId} = ${groupId} AND ${LABELS.label} ~ '\\.[0-9]{2}-[0-9]{2}$')`

  const read = <Row>(query: SQL) => runCancellable<Row>(DB.$client, query, { ...READ_DEADLINES, signal })
  const [groupRows, clicksRows] = await Promise.all([
    read<GroupRow>(sql`SELECT listed.*, (SELECT min(${SIGNALS.day})::text FROM ${SIGNALS}) AS first FROM (
        SELECT 'tg' AS platform, ${TG_GROUPS.telegramId} AS id, ${dayOf(TG_GROUPS.createdAt)} AS listed,
          ${cohortsOf(TG_LABELS, sql`${TG_GROUPS.telegramId}`)} AS cohorts FROM ${TG_GROUPS}
        UNION ALL
        SELECT 'wa', ${WA_GROUPS.id}, ${dayOf(WA_GROUPS.createdAt)}, ${cohortsOf(WA_LABELS, sql`${WA_GROUPS.id}`)}
          FROM ${WA_GROUPS}
      ) listed`),
    read<ClicksRow>(sql`SELECT platform, id, last_year, array_agg(age ORDER BY age) AS ages, array_agg(clicks ORDER BY age) AS clicks
      FROM (
        SELECT ${SIGNALS.platform} AS platform, ${SIGNALS.groupId} AS id, false AS last_year,
          ${last}::text::date - ${SIGNALS.day} AS age, ${SIGNALS.clicks} AS clicks FROM ${SIGNALS} WHERE ${window(last)}
        UNION ALL
        SELECT ${SIGNALS.platform}, ${SIGNALS.groupId}, true,
          ${lastYear}::text::date - ${SIGNALS.day}, ${SIGNALS.clicks} FROM ${SIGNALS} WHERE ${window(lastYear)}
      ) windows GROUP BY platform, id, last_year`),
  ])

  const groups = new Map<GroupKey, GroupClicks>()
  for (const row of groupRows)
    groups.set(groupKey({ type: row.platform, id: Number(row.id) }), {
      listedDays: Math.max(0, daysBefore(last, row.listed) + 1),
      cohorts: row.cohorts,
      recent: [],
      lastYear: [],
    })
  for (const row of clicksRows) {
    // The rows of a deleted group stay, but it is in no search.
    const group = groups.get(groupKey({ type: row.platform, id: Number(row.id) }))
    if (!group) continue
    const days: DayClicks[] = Array.from(row.ages, (age, i) => ({ age: Number(age), clicks: Number(row.clicks[i]) }))
    if (row.last_year) group.lastYear = days
    else group.recent = days
  }
  const first = groupRows[0]?.first
  return { groups, collectedDays: first ? Math.max(0, daysBefore(last, first) + 1) : 0 }
}

/** Moves the clicks of the Telegram groups `fromIds` to `toId`; the days both have are added up. */
export async function moveGroupClicks(tx: Tx, fromIds: number[], toId: number) {
  const moved = await tx
    .delete(SIGNALS)
    .where(and(eq(SIGNALS.platform, "tg"), inArray(SIGNALS.groupId, fromIds)))
    .returning({ day: SIGNALS.day, clicks: SIGNALS.clicks })
  if (moved.length === 0) return
  // One row a day, since an upsert can't touch a row twice.
  const byDay = new Map<string, number>()
  for (const { day, clicks } of moved) byDay.set(day, (byDay.get(day) ?? 0) + clicks)
  const rows = [...byDay].map(([day, clicks]) => ({ platform: "tg" as const, groupId: toId, day, clicks }))
  // Years of days, within PostgreSQL's limit of 65,535 parameters a statement.
  for (let start = 0; start < rows.length; start += 1000)
    await tx
      .insert(SIGNALS)
      .values(rows.slice(start, start + 1000))
      .onConflictDoUpdate({
        target: [SIGNALS.platform, SIGNALS.groupId, SIGNALS.day],
        set: { clicks: sql`${SIGNALS.clicks} + excluded.clicks` },
      })
}
