import { isDeepStrictEqual } from "node:util"
import { TRPCError } from "@trpc/server"
import { and, asc, count, eq, inArray, isNotNull, isNull, ne, or, type SQL, sql } from "drizzle-orm"
import type { DB } from "@/db"
import {
  associationEvent,
  associationEventTransition,
  associationMail,
  associationRegistry,
} from "@/db/schema/web/association-portal"
import { addMonths, monthOf, monthStart } from "@/utils/calendar"
import type { CalendarEvent, EventStore } from "./events"
import { requireLiveAssociationActor } from "./live-actor"
import type { Mail } from "./service"

type Tx = Parameters<Parameters<typeof DB.transaction>[0]>[0]
type Row = typeof associationEvent.$inferSelect
type TransitionRow = typeof associationEventTransition.$inferSelect

const toEvent = (row: Row, transitions: TransitionRow[]): CalendarEvent => ({
  id: row.id,
  associationId: row.associationId,
  managedBy: row.managedBy,
  status: row.status,
  revision: row.revision,
  content: row.content,
  collaborationDecisions: row.collaborationDecisions,
  published: row.published ?? null,
  createdBy: row.createdBy,
  createdByName: row.createdByName,
  createdByEmail: row.createdByEmail,
  submittedBy: row.submittedBy,
  submissionId: row.submissionId,
  submittedRevision: row.submittedRevision,
  submittedByName: row.submittedByName,
  submittedByEmail: row.submittedByEmail,
  createdAt: row.createdAt.toISOString(),
  updatedAt: row.updatedAt.toISOString(),
  deletedAt: row.deletedAt?.toISOString() ?? null,
  transitions: transitions.map((t) => ({
    id: t.id,
    kind: t.kind,
    from: t.fromStatus,
    to: t.toStatus,
    at: t.at.toISOString(),
    actorName: t.actorName,
    note: t.note,
    internal: t.internal,
  })),
})
const toRow = ({ transitions: _, ...e }: CalendarEvent) => ({
  ...e,
  startsAt: e.content.startsAt ? new Date(e.content.startsAt) : null,
  endsAt: e.content.endsAt ? new Date(e.content.endsAt) : null,
  createdAt: new Date(e.createdAt),
  updatedAt: new Date(e.updatedAt),
  deletedAt: e.deletedAt ? new Date(e.deletedAt) : null,
})
/** Only the transitions the operation added: the stored ones never change. */
async function insertTransitions(tx: Tx, e: CalendarEvent, stored: number) {
  const added = e.transitions.slice(stored)
  if (added.length)
    await tx.insert(associationEventTransition).values(
      added.map((t) => ({
        id: t.id,
        eventId: e.id,
        kind: t.kind,
        fromStatus: t.from,
        toStatus: t.to,
        actorName: t.actorName,
        note: t.note,
        internal: t.internal,
        at: new Date(t.at),
      }))
    )
}
/** Shared: events of one association wait for a change to its membership, and the reverse, but not for each other. */
async function lockOwner(tx: Tx, associationId: string) {
  const [row] = await tx
    .select({ state: associationRegistry.state })
    .from(associationRegistry)
    .where(eq(associationRegistry.id, associationId))
    .for("share")
  if (!row) throw new TRPCError({ code: "NOT_FOUND", message: "Association not found" })
  return row.state
}
async function queue(tx: Tx, mail: Mail[]) {
  if (mail.length) await tx.insert(associationMail).values(mail.map((m) => ({ id: m.id, mail: m })))
}

export function createEventStore(db: typeof DB): EventStore {
  async function withTransitions(tx: Tx, rows: Row[]) {
    if (!rows.length) return []
    const transitions = await tx
      .select()
      .from(associationEventTransition)
      .where(
        inArray(
          associationEventTransition.eventId,
          rows.map((r) => r.id)
        )
      )
      .orderBy(asc(associationEventTransition.at))
    const byEvent = new Map<string, TransitionRow[]>()
    for (const t of transitions) {
      const group = byEvent.get(t.eventId)
      if (group) group.push(t)
      else byEvent.set(t.eventId, [t])
    }
    return rows.map((row) => toEvent(row, byEvent.get(row.id) ?? []))
  }
  function rows(reader: Tx | typeof DB, ...where: (SQL | undefined)[]) {
    return reader
      .select()
      .from(associationEvent)
      .where(and(isNull(associationEvent.deletedAt), ...where))
      .orderBy(sql`${associationEvent.startsAt} ASC NULLS LAST`, asc(associationEvent.createdAt))
  }
  // One snapshot, so that an event's status and revision match the history returned with it.
  const select = (...where: (SQL | undefined)[]) =>
    db.transaction(async (tx) => withTransitions(tx, await rows(tx, ...where)), {
      isolationLevel: "repeatable read",
      accessMode: "read only",
    })
  return {
    events: ({ associationId, status }) =>
      select(
        associationId
          ? or(
              eq(associationEvent.associationId, associationId),
              // Built in SQL: a JSON parameter cast to jsonb arrives from Bun SQL as a jsonb string and matches nothing.
              sql`${associationEvent.content}->'coOrganizerIds' @> jsonb_build_array(${associationId}::text)`,
              sql`${associationEvent.published}->'content'->'coOrganizerIds' @> jsonb_build_array(${associationId}::text)`
            )
          : undefined,
        status ? eq(associationEvent.status, status) : undefined
      ),
    pending: ({ associationIds, ownDrafts }) => {
      // Built in SQL, as above: `?|` takes a text array and uses the same indexes as `@>`.
      const ids = sql`ARRAY[${sql.join(
        associationIds.map((id) => sql`${id}`),
        sql`, `
      )}]::text[]`
      const theirs = associationIds.length
        ? or(
            inArray(associationEvent.associationId, associationIds),
            sql`${associationEvent.content}->'coOrganizerIds' ?| ${ids}`,
            sql`${associationEvent.published}->'content'->'coOrganizerIds' ?| ${ids}`
          )
        : undefined
      const drafts = ownDrafts
        ? and(
            eq(associationEvent.managedBy, "polinetwork"),
            isNotNull(associationEvent.associationId),
            inArray(associationEvent.status, ["draft", "changes_requested"])
          )
        : undefined
      if (!theirs && !drafts) return Promise.resolve([])
      // An association credited by the Master Admin's bypass can answer for as long as the event is online.
      const bypassed = sql`'$.* ? (@ == "polinetwork")'`
      return select(
        ne(associationEvent.status, "cancelled"),
        or(theirs, drafts),
        or(
          inArray(associationEvent.status, ["draft", "changes_requested", "submitted"]),
          sql`(${associationEvent.published}->'content'->>'startsAt')::timestamptz >= now()`,
          sql`jsonb_path_exists(${associationEvent.collaborationDecisions}, ${bypassed})`,
          sql`jsonb_path_exists(${associationEvent.published}->'collaborationDecisions', ${bypassed})`
        )
      )
    },
    async countSubmitted() {
      const [row] = await db
        .select({ count: count() })
        .from(associationEvent)
        .leftJoin(associationRegistry, eq(associationRegistry.id, associationEvent.associationId))
        .where(
          and(
            eq(associationEvent.status, "submitted"),
            isNull(associationEvent.deletedAt),
            sql`${associationRegistry.state}->>'deletedAt' IS NULL`
          )
        )
      return row.count
    },
    approvedByMonth(months) {
      const { status, startsAt, deletedAt, associationId } = associationEvent
      const month = monthOf(startsAt)
      return db
        .select({ month, count: count() })
        .from(associationEvent)
        .leftJoin(associationRegistry, eq(associationRegistry.id, associationId))
        .where(
          and(
            eq(status, "approved"),
            isNull(deletedAt),
            sql`${associationRegistry.state}->>'deletedAt' IS NULL`,
            sql`${startsAt} >= ${monthStart(months[0])}`,
            sql`${startsAt} < ${monthStart(addMonths(months[months.length - 1], 1))}`
          )
        )
        .groupBy(month)
    },
    // The published version, not over yet: one without an end counts as over a day after it starts. Its times are read
    // from the published content, since the columns follow a change under review. The public calendar shows no history,
    // so it is not read.
    upcoming: async () => {
      const startsAt = sql`(${associationEvent.published}->'content'->>'startsAt')::timestamptz`
      const endsAt = sql`(${associationEvent.published}->'content'->>'endsAt')::timestamptz`
      return (
        await db
          .select()
          .from(associationEvent)
          .where(
            and(
              isNull(associationEvent.deletedAt),
              isNotNull(associationEvent.published),
              // 24 elapsed hours, as approval counts them: '1 day' would follow the session's daylight saving changes.
              sql`coalesce(${endsAt}, ${startsAt} + interval '24 hours') >= now()`
            )
          )
          .orderBy(sql`${startsAt} ASC NULLS LAST`, asc(associationEvent.createdAt))
      ).map((row) => toEvent(row, []))
    },
    async event(id) {
      return (await select(eq(associationEvent.id, id)))[0] ?? null
    },
    async create(id, associationId, actor, operation) {
      return db.transaction(async (tx) => {
        await requireLiveAssociationActor(tx, actor)
        // PoliNetwork's own event locks no association.
        const owner = associationId ? await lockOwner(tx, associationId) : null
        const stored = async () =>
          (
            await tx
              .select({
                associationId: associationEvent.associationId,
                createdBy: associationEvent.createdBy,
                managedBy: associationEvent.managedBy,
                content: associationEvent.content,
                deletedAt: associationEvent.deletedAt,
              })
              .from(associationEvent)
              .where(eq(associationEvent.id, id))
          )[0]
        const replay = (existing: Awaited<ReturnType<typeof stored>>, e: CalendarEvent) => {
          if (
            existing?.associationId !== associationId ||
            existing.createdBy !== actor ||
            existing.managedBy !== e.managedBy ||
            existing.deletedAt
          )
            throw new TRPCError({ code: "CONFLICT", message: "This event ID is already in use. Reload and try again." })
          // A retry that carries other content would lose it silently: the event was saved, but not with these changes.
          if (!isDeepStrictEqual(existing.content, e.content))
            throw new TRPCError({
              code: "CONFLICT",
              message: "The event was already saved. Reload it before changing it.",
            })
          return { id, replayed: true }
        }
        // A retry finds the saved event before the content is checked again, so it still confirms the save after,
        // say, a co-organizer was suspended.
        const existing = await stored()
        const e = operation(owner, !!existing)
        if (existing) return replay(existing, e)
        const [inserted] = await tx
          .insert(associationEvent)
          .values(toRow(e))
          .onConflictDoNothing({ target: associationEvent.id })
          .returning({ id: associationEvent.id })
        if (inserted) {
          await insertTransitions(tx, e, 0)
          return { id, replayed: false }
        }
        return replay(await stored(), e)
      })
    },
    async change(id, actor, additionalAssociationIds, operation) {
      await db.transaction(async (tx) => {
        await requireLiveAssociationActor(tx, actor)
        const [row] = await tx
          .select()
          .from(associationEvent)
          .where(and(eq(associationEvent.id, id), isNull(associationEvent.deletedAt)))
          .for("update")
        if (!row) throw new TRPCError({ code: "NOT_FOUND", message: "Event not found" })
        const stored = await tx
          .select()
          .from(associationEventTransition)
          .where(eq(associationEventTransition.eventId, id))
          .orderBy(asc(associationEventTransition.at))
        const e = toEvent(row, stored)
        const ids = [
          ...new Set([
            ...(e.associationId ? [e.associationId] : []),
            ...e.content.coOrganizerIds,
            ...(e.published?.content.coOrganizerIds ?? []),
            ...additionalAssociationIds,
          ]),
        ]
        const associations = await tx
          .select({ state: associationRegistry.state })
          .from(associationRegistry)
          .where(inArray(associationRegistry.id, ids))
          .orderBy(asc(associationRegistry.id))
          .for("share")
        const mail = operation(e, new Map(associations.map(({ state }) => [state.id, state])))
        await tx.update(associationEvent).set(toRow(e)).where(eq(associationEvent.id, id))
        await insertTransitions(tx, e, stored.length)
        await queue(tx, mail)
      })
    },
  }
}
