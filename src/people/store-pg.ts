import { and, asc, count, countDistinct, desc, eq, inArray, isNull, lt, lte, ne, or, sql } from "drizzle-orm"
import type { PgTable } from "drizzle-orm/pg-core"
import type { DB } from "@/db"
import { mergedSubjects } from "@/db/schema/common/account-merges"
import { activity, assignments, checklists, counters, invites, mail, persons, roleCommands } from "@/db/schema/people"
import { courses } from "@/db/schema/polimi"
import { monthEndRows } from "@/utils/calendar"
import { type Course, TEAM_IDS } from "./contract"
import { emptyState, MAIL_STUCK_MS, type OutboxDue, type PeopleState, type PeopleStore, type UnitOfWork } from "./types"

type Transaction = Parameters<Parameters<(typeof DB)["transaction"]>[0]>[0]
/** The database, or a transaction the People one runs inside (as a savepoint). */
type Database = Pick<Transaction, "transaction" | "select">
/**
 * Serializes People writes: the register is small, and syncing with Auth writes across records.
 *
 * Advisory locks of the backend's class 198074: 1 People (src/people/store-pg.ts), 2 account merges
 * (src/idp/account-merge-lock.ts). 3 is free: it was the Telegram re-encryption job of backend#136, removed. A new lock
 * takes the lowest free number and is added to this list in every file that takes one.
 */
const lockPeople = (tx: Transaction) => tx.execute(sql`select pg_advisory_xact_lock(198074, 1)`)

const iso = (value: Date | null) => value?.toISOString() ?? null
const time = (value: string | null) => (value ? new Date(value) : null)
/** Bun's driver reads a `date` as a `Date` at UTC midnight. Drizzle turns its columns into text, raw SQL does not. */
const day = (value: string | Date | null) => (value instanceof Date ? value.toISOString().slice(0, 10) : value)

/** Leaves out the roles in a team that no longer exists, as `assignmentsOf` (src/people/model.ts) does. */
const inExistingTeam = or(ne(assignments.kind, "team"), inArray(assignments.team, [...TEAM_IDS]))

/** How each collection of the state maps to its table, in an order that satisfies the foreign keys. */
const TABLES = [
  {
    kind: "persons",
    table: persons,
    id: persons.id,
    load: (r: typeof persons.$inferSelect) => ({
      ...r,
      linkedAt: iso(r.linkedAt),
      createdAt: r.createdAt.toISOString(),
      updatedAt: r.updatedAt.toISOString(),
    }),
    save: (p: PeopleState["persons"][string]) => ({
      ...p,
      linkedAt: time(p.linkedAt),
      createdAt: new Date(p.createdAt),
      updatedAt: new Date(p.updatedAt),
    }),
  },
  {
    kind: "commands",
    table: roleCommands,
    id: roleCommands.id,
    load: (r: typeof roleCommands.$inferSelect) => ({
      ...r,
      createdAt: r.createdAt.toISOString(),
      answeredAt: iso(r.answeredAt),
    }),
    save: (c: PeopleState["commands"][string]) => ({
      ...c,
      createdAt: new Date(c.createdAt),
      answeredAt: time(c.answeredAt),
    }),
  },
  {
    kind: "assignments",
    table: assignments,
    id: assignments.id,
    load: (r: typeof assignments.$inferSelect) => ({
      ...r,
      team: r.team as PeopleState["assignments"][string]["team"],
      since: day(r.since) as string,
      endedOn: day(r.endedOn),
    }),
    save: (a: PeopleState["assignments"][string]) => a,
  },
  {
    kind: "invites",
    table: invites,
    id: invites.id,
    load: (r: typeof invites.$inferSelect) => ({
      ...r,
      sentAt: r.sentAt.toISOString(),
      expiresAt: r.expiresAt.toISOString(),
      revokedAt: iso(r.revokedAt),
      acceptedAt: iso(r.acceptedAt),
    }),
    save: (i: PeopleState["invites"][string]) => ({
      ...i,
      sentAt: new Date(i.sentAt),
      expiresAt: new Date(i.expiresAt),
      revokedAt: time(i.revokedAt),
      acceptedAt: time(i.acceptedAt),
    }),
  },
  {
    kind: "mail",
    table: mail,
    id: mail.id,
    load: (r: typeof mail.$inferSelect) => ({ ...r, attemptedAt: iso(r.attemptedAt), retryAt: iso(r.retryAt) }),
    save: (m: PeopleState["mail"][string]) => ({ ...m, attemptedAt: time(m.attemptedAt), retryAt: time(m.retryAt) }),
  },
  {
    kind: "checklists",
    table: checklists,
    id: checklists.id,
    load: (r: typeof checklists.$inferSelect) => ({
      ...r,
      doneSince: iso(r.doneSince),
      updatedAt: r.updatedAt.toISOString(),
    }),
    save: (c: PeopleState["checklists"][string]) => ({
      ...c,
      doneSince: time(c.doneSince),
      updatedAt: new Date(c.updatedAt),
    }),
  },
] as const

async function loadState(tx: Transaction): Promise<PeopleState> {
  const state = emptyState()
  for (const { kind, table, load } of TABLES) {
    const rows = (await tx.select().from(table as PgTable)) as Parameters<typeof load>[0][]
    for (const r of rows) Object.assign(state[kind], { [r.id]: (load as (r: unknown) => unknown)(r) })
  }
  for (const r of await tx.select().from(counters)) state.counters[r.key] = r.value
  // Reference data: read with the register, never written back.
  for (const c of await readCourses(tx)) state.courses[c.code] = c
  return state
}

/** The columns of `polimi_courses` People shows: a course as `C.Course` has it. */
const courseColumns = {
  code: courses.code,
  name: courses.name,
  level: courses.level,
  school: courses.school,
  regulation: courses.regulation,
  campuses: courses.campuses,
  languages: courses.languages,
  active: courses.active,
}
const readCourses = (db: Pick<Transaction, "select">): Promise<Course[]> => db.select(courseColumns).from(courses)

const ends = (value: unknown, previous: unknown) =>
  !!(value as { endedOn?: string | null }).endedOn && !(previous as { endedOn?: string | null }).endedOn

/**
 * Writes what the transaction changed. Rows are never deleted, except records merged into another (`merges`), once
 * everything of theirs has moved, the duplicate assignments those merges dropped, records deleted (`deletes`) with
 * every row of theirs, and the checklist of an account merged into another.
 */
async function saveState(tx: Transaction, uow: UnitOfWork, before: PeopleState) {
  const { state, merges } = uow
  const gone = new Set([...merges.map((m) => m.from), ...uow.deletes])
  const deleted = new Set(uow.deletes)
  const merging = new Set(merges.flatMap((m) => [m.from, m.into]))
  const deletable = (kind: (typeof TABLES)[number]["kind"], row: { id: string; personId?: string }) =>
    kind === "persons"
      ? gone.has(row.id)
      : kind === "checklists"
        ? // An account merged in Auth: its checklist was folded into the other account's (`applyAccountMerge`).
          uow.mergedAccounts.includes(row.id)
        : deleted.has(row.personId as string) || (kind === "assignments" && merging.has(row.personId as string))
  // Free the merged records' accounts before another record takes them.
  for (const { from } of merges) await tx.update(persons).set({ accountSub: null }).where(eq(persons.id, from))
  for (const { kind, table, id, save } of TABLES) {
    const removed = Object.keys(before[kind]).filter((key) => !(key in state[kind]))
    const refused = removed.filter((key) => !deletable(kind, before[kind][key] as { id: string; personId?: string }))
    if (refused.length) throw new Error(`People never deletes ${kind}: ${refused.join(", ")}`)
    // A deleted row goes first: a duplicate assignment frees its concept before the one that stays moves over. A
    // record goes last, once nothing refers to it.
    if (kind !== "persons" && removed.length) await tx.delete(table).where(inArray(id, removed))
    const changed = Object.entries(state[kind]).filter(
      ([key, value]) => JSON.stringify(value) !== JSON.stringify(before[kind][key])
    )
    // Rows that end first, then other updates, then new rows: an assignment frees its concept before another
    // takes it, whether it is new or moves over from a merged record.
    const existing = changed
      .filter(([key]) => key in before[kind])
      .sort(([a, x], [b, y]) => Number(ends(y, before[kind][b])) - Number(ends(x, before[kind][a])))
    for (const [key, value] of existing)
      await tx
        .update(table)
        .set((save as (v: unknown) => Record<string, unknown>)(value))
        .where(eq(id, key))
    const added = changed.filter(([key]) => !(key in before[kind])).map(([, v]) => (save as (v: unknown) => object)(v))
    if (added.length) await tx.insert(table).values(added as never)
  }
  for (const [key, value] of Object.entries(state.counters))
    if (before.counters[key] !== value)
      await tx.insert(counters).values({ key, value }).onConflictDoUpdate({ target: counters.key, set: { value } })
  // A record merged in this transaction may never have been saved: its new entries go straight to `into`.
  const mergedInto = new Map(merges.map((m) => [m.from, m.into]))
  const survivor = (personId: string): string =>
    mergedInto.has(personId) ? survivor(mergedInto.get(personId) as string) : personId
  const entries = uow.activity
    .map((entry) => ({ ...entry, personId: survivor(entry.personId), at: new Date(entry.at) }))
    .filter((entry) => !deleted.has(entry.personId))
  if (entries.length) await tx.insert(activity).values(entries)
  for (const { from, into } of merges)
    await tx.update(activity).set({ personId: into }).where(eq(activity.personId, from))
  if (deleted.size) await tx.delete(activity).where(inArray(activity.personId, [...deleted]))
  if (gone.size) await tx.delete(persons).where(inArray(persons.id, [...gone]))
}

async function readActivity(db: Pick<Transaction, "select">, personId: string) {
  // By date, then by insertion: a merged record's history interleaves with the one it was merged into.
  const rows = await db
    .select()
    .from(activity)
    .where(eq(activity.personId, personId))
    .orderBy(desc(activity.at), desc(activity.id))
  return rows.map((r) => ({ personId: r.personId, actor: r.actor, text: r.text, at: r.at.toISOString() }))
}

async function readOutbox(db: Pick<Transaction, "select">, at: Date): Promise<OutboxDue> {
  const commands = await db
    .select({ id: roleCommands.id, createdAt: roleCommands.createdAt })
    .from(roleCommands)
    .where(eq(roleCommands.status, "queued"))
    .orderBy(asc(roleCommands.createdAt), asc(roleCommands.id))
  const due = and(eq(mail.status, "pending"), or(isNull(mail.retryAt), lte(mail.retryAt, at)))
  const stuck = and(eq(mail.status, "sending"), lt(mail.attemptedAt, new Date(at.getTime() - MAIL_STUCK_MS)))
  const [counts] = await db
    .select({
      mail: sql<number>`count(*) filter (where ${due})`.mapWith(Number),
      oldestMailAt: sql<Date | null>`min(${invites.sentAt}) filter (where ${due})`.mapWith(invites.sentAt),
      stuck: sql<number>`count(*) filter (where ${stuck})`.mapWith(Number),
    })
    .from(mail)
    // Every email is an invite's, `invite:<invite ID>`: it was queued when the invite was sent.
    .leftJoin(invites, eq(mail.id, sql`'invite:' || ${invites.id}`))
    .where(inArray(mail.status, ["pending", "sending"]))
  return {
    commands: commands.map((c) => ({ id: c.id, createdAt: c.createdAt.toISOString() })),
    mail: counts?.mail ?? 0,
    oldestMailAt: iso(counts?.oldestMailAt ?? null),
    stuck: counts?.stuck ?? 0,
  }
}

export function createPeoplePgStore(db: Database): PeopleStore {
  return {
    transaction: (fn) =>
      db.transaction(async (tx) => {
        await lockPeople(tx)
        const state = await loadState(tx)
        const before = structuredClone(state)
        const uow: UnitOfWork = {
          state,
          activity: [],
          merges: [],
          deletes: [],
          mergedAccounts: [],
          accountOf: async (sub) => {
            const [alias] = await tx
              .select({ intoSub: mergedSubjects.intoSub })
              .from(mergedSubjects)
              .where(eq(mergedSubjects.sub, sub))
            return alias?.intoSub ?? sub
          },
          history: (personId) => readActivity(tx, personId),
        }
        const result = await fn(uow)
        await saveState(tx, uow, before)
        return result
      }),
    activity: (personId) => readActivity(db, personId),
    listCourses: () => readCourses(db),
    roleRevision: async () => {
      const [row] = await db.select({ value: counters.value }).from(counters).where(eq(counters.key, "roleRevision"))
      return row?.value ?? 0
    },
    outbox: (at) => readOutbox(db, at),
    async counts() {
      const { personId, team, kind, endedOn } = assignments
      // One pass: a row for everyone, then one per team (and one, without a team, for the other roles).
      const rows = await db
        .select({
          all: sql`grouping(${team})`.mapWith(Number),
          team,
          people: countDistinct(personId),
          inTeams: sql`count(distinct ${personId}) filter (where ${kind} = 'team')`.mapWith(Number),
        })
        .from(assignments)
        .where(and(isNull(endedOn), inExistingTeam))
        .groupBy(sql`grouping sets ((), (${team}))`)
      const total = rows.find((row) => row.all === 1)
      return {
        volunteers: total?.people ?? 0,
        inTeams: total?.inTeams ?? 0,
        teams: TEAM_IDS.map((id) => ({
          team: id,
          people: rows.find((row) => row.all === 0 && row.team === id)?.people ?? 0,
        })),
      }
    },
    volunteersByMonth(now, months) {
      const { personId, since, endedOn } = assignments
      const held = and(
        sql`${since} <= measured.day`,
        or(isNull(endedOn), sql`${endedOn} > measured.day`),
        inExistingTeam
      )
      return db
        .select({ month: sql<string>`measured.month`, count: countDistinct(personId) })
        .from(monthEndRows(now, months).rows)
        .leftJoin(assignments, held)
        .groupBy(sql`measured.month`)
        .orderBy(sql`measured.month`)
    },
    async awaitingApproval() {
      const [row] = await db
        .select({ count: count() })
        .from(assignments)
        .where(and(isNull(assignments.endedOn), eq(assignments.status, "needs_approval")))
      return row?.count ?? 0
    },
  }
}
