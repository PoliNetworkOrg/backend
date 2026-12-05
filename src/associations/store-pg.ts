import { randomUUID } from "node:crypto"
import { TRPCError } from "@trpc/server"
import { and, asc, desc, eq, gte, inArray, isNotNull, isNull, lte, notInArray, or, sql } from "drizzle-orm"
import type { DB } from "@/db"
import {
  associationCatalogue,
  associationMail,
  associationRegistry,
  associationRoleSync,
} from "@/db/schema/web/association-portal"
import { associations } from "@/db/schema/web/associations"
import { type ChangeEffects, normalizeRecord, type Record, type RoleIssue, type Store } from "./service"

/** Unanswered attempts after which a role change is shown to operators as stuck; it keeps being retried. */
export const STUCK_ATTEMPTS = 3
/** Outcomes that need nothing more; any other is Auth's refusal. */
const SETTLED = ["applied", "skipped", "dismissed"]
type RoleSyncRow = typeof associationRoleSync.$inferSelect
/** Refused and not yet resolved, or still open after `STUCK_ATTEMPTS` unanswered attempts. */
const openIssue = or(
  and(
    isNotNull(associationRoleSync.doneAt),
    isNull(associationRoleSync.resolvedAt),
    notInArray(associationRoleSync.outcome, SETTLED)
  ),
  and(isNull(associationRoleSync.doneAt), gte(associationRoleSync.attempts, STUCK_ATTEMPTS))
)
const issueOf = (r: RoleSyncRow): RoleIssue => ({
  id: r.id,
  sub: r.sub,
  // The table's check constraint admits only `give` and `drop`.
  intent: r.intent as RoleIssue["intent"],
  state: r.doneAt ? "refused" : "stuck",
  message: (r.doneAt ? r.outcome : r.lastError) ?? "",
  attempts: r.attempts,
  at: (r.doneAt ?? r.createdAt).toISOString(),
})

/**
 * Leases the next due representative role change for `leaseMs`, in a short transaction of its own. A person's changes go
 * one at a time, in the order they were made: a `give` waiting for a retry must not reach Auth after a later `drop` was
 * delivered, or it would bring back the role of someone revoked since.
 */
export function claimRoleSync(db: typeof DB, leaseMs: number) {
  return db.transaction(async (tx) => {
    const [claimed] = await tx
      .select()
      .from(associationRoleSync)
      .where(
        and(
          isNull(associationRoleSync.doneAt),
          lte(associationRoleSync.nextAttempt, new Date()),
          sql`NOT EXISTS (SELECT 1 FROM ${associationRoleSync} AS earlier WHERE earlier.sub = ${associationRoleSync.sub}
            AND earlier.done_at IS NULL
            AND (earlier.created_at, earlier.id) < (${associationRoleSync.createdAt}, ${associationRoleSync.id}))`
        )
      )
      .orderBy(associationRoleSync.createdAt, associationRoleSync.id)
      .limit(1)
      .for("update", { skipLocked: true })
    if (claimed)
      await tx
        .update(associationRoleSync)
        .set({ nextAttempt: new Date(Date.now() + leaseMs) })
        .where(eq(associationRoleSync.id, claimed.id))
    return claimed
  })
}

export function createAssociationStore(db: typeof DB): Store {
  return {
    async catalogue() {
      return (
        await db
          .select()
          .from(associationCatalogue)
          .orderBy(asc(associationCatalogue.kind), asc(associationCatalogue.nameIt))
      ).map(({ kind, slug, nameIt, nameEn, active }) => ({ kind, slug, nameIt, nameEn, active }))
    },
    async saveCatalogue(entry, actor) {
      const values = { ...entry, updatedBySub: actor, updatedAt: new Date() }
      await db
        .insert(associationCatalogue)
        .values(values)
        .onConflictDoUpdate({ target: [associationCatalogue.kind, associationCatalogue.slug], set: values })
    },
    async list() {
      return (await db.select().from(associationRegistry).orderBy(associationRegistry.id)).map((row) =>
        normalizeRecord(row.state)
      )
    },
    async get(id) {
      const [row] = await db.select().from(associationRegistry).where(eq(associationRegistry.id, id))
      return row ? normalizeRecord(row.state) : null
    },
    async byInvitation(hash) {
      const [row] = await db
        .select()
        .from(associationRegistry)
        // Built in SQL: a JSON text parameter cast to jsonb arrives from Bun SQL as a jsonb string and matches nothing.
        .where(
          sql`${associationRegistry.state}->'invitations' @> jsonb_build_array(jsonb_build_object('hash', ${hash}::text))`
        )
      return row ? normalizeRecord(row.state) : null
    },
    async published() {
      const rows = await db
        .select()
        .from(associationRegistry)
        .where(
          sql`(${associationRegistry.state}->>'registered')::boolean AND jsonb_typeof(${associationRegistry.state}->'published') = 'object'`
        )
      return rows.map((row) => normalizeRecord(row.state))
    },
    async roleIssues() {
      const rows = await db
        .select()
        .from(associationRoleSync)
        .where(openIssue)
        .orderBy(desc(associationRoleSync.createdAt))
        .limit(50)
      return rows.map(issueOf)
    },
    async resolveRoleIssue(id, operator, action) {
      return db.transaction(async (tx) => {
        const [row] = await tx
          .select()
          .from(associationRoleSync)
          .where(and(eq(associationRoleSync.id, id), openIssue))
          .for("update")
        if (!row) return null
        const now = new Date()
        if (!row.doneAt && action === "retry")
          // Same ID and actor: Auth applies a command once, so a late answer to an earlier attempt changes nothing.
          await tx.update(associationRoleSync).set({ nextAttempt: now }).where(eq(associationRoleSync.id, id))
        else {
          await tx
            .update(associationRoleSync)
            .set(
              row.doneAt
                ? { resolvedAt: now, resolvedBy: operator }
                : { doneAt: now, outcome: "dismissed", resolvedAt: now, resolvedBy: operator }
            )
            .where(eq(associationRoleSync.id, id))
          // A refusal comes back as a new change acting as the operator, after the person's others, and decided
          // again at delivery: nothing is sent for someone who no longer needs it.
          if (action === "retry")
            await tx.insert(associationRoleSync).values({
              id: randomUUID(),
              sub: row.sub,
              actor: operator,
              intent: row.intent,
              reason: row.reason,
            })
        }
        return issueOf(row)
      })
    },
    async create(state, commandId, actor) {
      const creationKey = `${actor}:${commandId}`
      return db.transaction(async (tx) => {
        // Per-account lock bounds abandoned submissions and concurrent retries without blocking other applicants.
        await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${actor}, 0))`)
        const existing = await tx
          .select()
          .from(associationRegistry)
          .where(eq(associationRegistry.creationKey, creationKey))
        if (existing[0]) return existing[0].id
        // Only open applications count: rejected, withdrawn and redirected ones must not lock a user out for good.
        const [{ count }] = await tx
          .select({ count: sql<number>`count(*)::int` })
          .from(associationRegistry)
          .where(
            sql`${associationRegistry.state}->>'creator' = ${actor} AND (${associationRegistry.state}->>'registered')::boolean = false AND EXISTS (
              SELECT 1 FROM jsonb_array_elements(${associationRegistry.state}->'requests') q
              WHERE q->>'kind' = 'registration' AND q->>'by' = ${actor} AND q->>'status' IN ('draft', 'submitted', 'changes'))`
          )
        if (count >= 10)
          throw new TRPCError({
            code: "TOO_MANY_REQUESTS",
            message: "You already have ten registration drafts or requests. Contact PoliNetwork.",
          })
        await tx.insert(associationRegistry).values({ id: state.id, state, creationKey })
        return state.id
      })
    },
    async transfer<T>(from: string, to: string, operation: (source: Record, destination: Record) => T) {
      return db.transaction(async (tx) => {
        const rows = await tx
          .select()
          .from(associationRegistry)
          .where(inArray(associationRegistry.id, [from, to]))
          .orderBy(associationRegistry.id)
          .for("update")
        const sourceRow = rows.find((r) => r.id === from)
        const destinationRow = rows.find((r) => r.id === to)
        const source = sourceRow && normalizeRecord(sourceRow.state)
        const destination = destinationRow && normalizeRecord(destinationRow.state)
        if (!source || !destination) throw new TRPCError({ code: "NOT_FOUND" })
        const result = operation(source, destination)
        for (const state of [source, destination])
          await tx.update(associationRegistry).set({ state }).where(eq(associationRegistry.id, state.id))
        return result
      })
    },
    async change<T>(
      id: string,
      operation: (record: Record, effects: ChangeEffects) => T,
      options: { requester?: string } = {}
    ) {
      return db.transaction(async (tx) => {
        let recentRequests = 0
        if (options.requester) {
          // The same per-account lock as create, taken before the row lock: one requester's requests are counted and
          // added one at a time, across associations.
          await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${options.requester}, 0))`)
          const since = new Date(Date.now() - 86_400_000).toISOString()
          const [{ count }] = await tx
            .select({ count: sql<number>`count(*)::int` })
            .from(sql`${associationRegistry}, jsonb_array_elements(${associationRegistry.state}->'requests') q`)
            .where(
              sql`q->>'by' = ${options.requester} AND q->>'kind' IN ('access', 'membership') AND q->>'createdAt' > ${since}`
            )
          recentRequests = count
        }
        const [row] = await tx.select().from(associationRegistry).where(eq(associationRegistry.id, id)).for("update")
        if (!row) throw new TRPCError({ code: "NOT_FOUND", message: "Association not found" })
        const state = normalizeRecord(row.state)
        const effects: ChangeEffects = { mail: [], roles: [], recentRequests }
        const result = operation(state, effects)
        const { mail, roles } = effects
        // Preserve the old numeric public IDs and API shape. Only an approved version is copied into the old catalog.
        if (state.published) {
          const p = state.published
          const links = Object.fromEntries(p.links.map((link) => [link.platform, link.url]))
          const values = {
            name: p.name,
            descriptionIt: p.descriptionIt,
            descriptionEn: p.descriptionEn,
            logo: p.logo,
            email: p.email || null,
            website: links.website ?? null,
            facebook: links.facebook ?? null,
            instagram: links.instagram ?? null,
            tiktok: links.tiktok ?? null,
            x: links.x ?? null,
            youtube: links.youtube ?? null,
            telegram: links.telegram ?? null,
            linkedin: links.linkedin ?? null,
            spotify: links.spotify ?? null,
          }
          if (state.legacyId) await tx.update(associations).set(values).where(eq(associations.id, state.legacyId))
          else {
            const [created] = await tx
              .insert(associations)
              .values({ ...values, createdBySub: state.creator })
              .returning({ id: associations.id })
            state.legacyId = created.id
          }
        }
        await tx.update(associationRegistry).set({ state }).where(eq(associationRegistry.id, id))
        if (mail.length) await tx.insert(associationMail).values(mail.map((m) => ({ id: m.id, mail: m })))
        if (roles.length) await tx.insert(associationRoleSync).values(roles)
        return result
      })
    },
  }
}
