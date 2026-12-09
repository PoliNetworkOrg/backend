import { isDeepStrictEqual } from "node:util"
import { TRPCError } from "@trpc/server"
import { and, asc, eq, inArray, isNull, or, type SQL, sql } from "drizzle-orm"
import type { DB } from "@/db"
import {
  associationEvent,
  associationEventTransition,
  associationMail,
  associationRegistry,
} from "@/db/schema/web/association-portal"
import type { CalendarEvent, EventStore } from "./events"
import type { Mail } from "./service"
import { requireLiveAssociationActor } from "./store-pg"

type Tx = Parameters<Parameters<typeof DB.transaction>[0]>[0]
type Row = typeof associationEvent.$inferSelect
type TransitionRow = typeof associationEventTransition.$inferSelect

const toEvent = (row: Row, transitions: TransitionRow[]): CalendarEvent => ({
  id: row.id,
  associationId: row.associationId,
  status: row.status,
  revision: row.revision,
  content: row.content,
  createdBy: row.createdBy,
  createdByName: row.createdByName,
  createdByEmail: row.createdByEmail,
  submittedBy: row.submittedBy,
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
  async function withTransitions(rows: Row[]) {
    if (!rows.length) return []
    const transitions = await db
      .select()
      .from(associationEventTransition)
      .where(
        inArray(
          associationEventTransition.eventId,
          rows.map((r) => r.id)
        )
      )
      .orderBy(asc(associationEventTransition.at))
    return rows.map((row) =>
      toEvent(
        row,
        transitions.filter((t) => t.eventId === row.id)
      )
    )
  }
  function rows(...where: (SQL | undefined)[]) {
    return db
      .select()
      .from(associationEvent)
      .where(and(isNull(associationEvent.deletedAt), ...where))
      .orderBy(sql`${associationEvent.startsAt} ASC NULLS LAST`, asc(associationEvent.createdAt))
  }
  const select = async (...where: (SQL | undefined)[]) => withTransitions(await rows(...where))
  return {
    events: ({ associationId, status }) =>
      select(
        associationId
          ? or(
              eq(associationEvent.associationId, associationId),
              // Built in SQL: a JSON parameter cast to jsonb arrives from Bun SQL as a jsonb string and matches nothing.
              sql`${associationEvent.content}->'coOrganizerIds' @> jsonb_build_array(${associationId}::text)`
            )
          : undefined,
        status ? eq(associationEvent.status, status) : undefined
      ),
    // Not over yet: an event without an end counts as over a day after it starts. The public calendar shows no history,
    // so it is not read.
    upcoming: async () =>
      (
        await rows(
          inArray(associationEvent.status, ["approved", "cancelled"]),
          sql`coalesce(${associationEvent.endsAt}, ${associationEvent.startsAt} + interval '1 day') >= now()`
        )
      ).map((row) => toEvent(row, [])),
    async event(id) {
      return (await select(eq(associationEvent.id, id)))[0] ?? null
    },
    async create(associationId, actor, operation) {
      return db.transaction(async (tx) => {
        await requireLiveAssociationActor(tx, actor)
        const e = operation(await lockOwner(tx, associationId))
        const [inserted] = await tx
          .insert(associationEvent)
          .values(toRow(e))
          .onConflictDoNothing({ target: associationEvent.id })
          .returning({ id: associationEvent.id })
        if (inserted) {
          await insertTransitions(tx, e, 0)
          return { id: e.id, replayed: false }
        }
        const [existing] = await tx
          .select({
            associationId: associationEvent.associationId,
            createdBy: associationEvent.createdBy,
            content: associationEvent.content,
            deletedAt: associationEvent.deletedAt,
          })
          .from(associationEvent)
          .where(eq(associationEvent.id, e.id))
        if (existing?.associationId !== associationId || existing.createdBy !== actor || existing.deletedAt)
          throw new TRPCError({ code: "CONFLICT", message: "This event ID is already in use. Reload and try again." })
        // A retry that carries other content would lose it silently: the event was saved, but not with these changes.
        if (!isDeepStrictEqual(existing.content, e.content))
          throw new TRPCError({
            code: "CONFLICT",
            message: "The event was already saved. Reload it before changing it.",
          })
        return { id: e.id, replayed: true }
      })
    },
    async change(id, actor, operation) {
      await db.transaction(async (tx) => {
        await requireLiveAssociationActor(tx, actor)
        const [head] = await tx
          .select({ associationId: associationEvent.associationId })
          .from(associationEvent)
          .where(and(eq(associationEvent.id, id), isNull(associationEvent.deletedAt)))
        if (!head) throw new TRPCError({ code: "NOT_FOUND", message: "Event not found" })
        const owner = await lockOwner(tx, head.associationId)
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
        const mail = operation(e, owner)
        await tx.update(associationEvent).set(toRow(e)).where(eq(associationEvent.id, id))
        await insertTransitions(tx, e, stored.length)
        await queue(tx, mail)
      })
    },
  }
}
