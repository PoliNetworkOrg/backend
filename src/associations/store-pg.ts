import { randomUUID } from "node:crypto"
import { TRPCError } from "@trpc/server"
import { and, asc, desc, eq, gte, inArray, isNotNull, isNull, lte, notInArray, or, sql } from "drizzle-orm"
import type { DB } from "@/db"
import { mergedSubjects } from "@/db/schema/common/account-merges"
import {
  associationCatalogue,
  associationMail,
  associationRegistry,
  associationRoleSync,
} from "@/db/schema/web/association-portal"
import { associations } from "@/db/schema/web/associations"
import { lockAccountMerge } from "@/idp/account-merge-lock"
import { httpUrl, linkSchema, type Profile, profileSchema } from "./contract"
import { type ChangeEffects, normalizeRecord, type Record, type RoleIssue, type Store } from "./service"

/** Unanswered attempts after which a role change is shown to operators as stuck; it keeps being retried. */
export const STUCK_ATTEMPTS = 3
/** Outcomes that need nothing more; any other is why Auth didn't change the role. */
const RECOVERED = ["applied", "skipped"]
const SETTLED = [...RECOVERED, "dismissed", "merged"]
type RoleSyncRow = typeof associationRoleSync.$inferSelect
type Tx = Parameters<Parameters<typeof DB.transaction>[0]>[0]

/** A retired account's permissions belong to its old session. Keep the subject live until the write commits. */
export async function requireLiveAssociationActor(tx: Tx, sub: string) {
  await lockAccountMerge(tx, "shared")
  const [alias] = await tx.select({ sub: mergedSubjects.sub }).from(mergedSubjects).where(eq(mergedSubjects.sub, sub))
  if (alias)
    throw new TRPCError({ code: "CONFLICT", message: "Your account was merged. Sign in again before continuing." })
}
/** Refusals and previously stuck changes remain visible until an operator acknowledges them. */
const openIssue = and(
  isNull(associationRoleSync.resolvedAt),
  or(
    and(isNotNull(associationRoleSync.doneAt), notInArray(associationRoleSync.outcome, SETTLED)),
    and(
      gte(associationRoleSync.attempts, STUCK_ATTEMPTS),
      or(isNull(associationRoleSync.doneAt), inArray(associationRoleSync.outcome, RECOVERED))
    )
  )
)
const issueOf = (r: RoleSyncRow): RoleIssue => ({
  id: r.id,
  sub: r.sub,
  // The table's check constraint admits only `give`, `drop` and `sync`.
  intent: r.intent as RoleIssue["intent"],
  state: !r.doneAt ? "stuck" : RECOVERED.includes(r.outcome ?? "") ? "recovered" : "refused",
  message: (r.doneAt ? r.outcome : r.lastError) ?? "",
  attempts: r.attempts,
  at: (r.doneAt ?? r.createdAt).toISOString(),
})

/**
 * Queues role changes inside `tx`. Each person's enqueue lock is taken first (in a stable order, so two transactions
 * can't wait on each other) and held until commit, so `seq`, assigned on insert, follows the order changes for one
 * person commit in, whichever transaction started first.
 */
export async function queueRoleSync(tx: Tx, rows: (typeof associationRoleSync.$inferInsert)[]) {
  if (!rows.length) return
  for (const sub of [...new Set(rows.map((row) => row.sub))].sort())
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`association-role:${sub}`}, 0))`)
  await tx.insert(associationRoleSync).values(rows)
}

/**
 * Leases the next due representative role change for `leaseMs`, in a short transaction of its own, under a new `lease`
 * token. A person's changes go one at a time, in `seq` order: a `give` waiting for a retry must not reach Auth after a
 * later `drop`, or it would bring back the role of someone revoked since. An earlier change still leased holds the
 * later ones even once closed (dismissed by an operator, or replaced by an account merge), since its attempt may still
 * reach Auth.
 */
export function claimRoleSync(db: typeof DB, leaseMs: number) {
  return db.transaction(async (tx) => {
    await lockAccountMerge(tx, "shared")
    const [claimed] = await tx
      .select()
      .from(associationRoleSync)
      .where(
        and(
          isNull(associationRoleSync.doneAt),
          lte(associationRoleSync.nextAttempt, sql`now()`),
          or(isNull(associationRoleSync.leasedUntil), lte(associationRoleSync.leasedUntil, sql`now()`)),
          sql`NOT EXISTS (SELECT 1 FROM ${associationRoleSync} AS other WHERE other.id <> ${associationRoleSync.id}
            AND (
              (other.sub = ${associationRoleSync.sub} AND other.done_at IS NULL
                AND (other.seq, other.id) < (${associationRoleSync.seq}, ${associationRoleSync.id}))
              OR
              (other.leased_until > now() AND (other.sub = ${associationRoleSync.sub}
                OR EXISTS (SELECT 1 FROM ${mergedSubjects} AS alias
                  WHERE alias.sub = other.sub AND alias.into_sub = ${associationRoleSync.sub})))
            ))`
        )
      )
      .orderBy(associationRoleSync.seq, associationRoleSync.id)
      .limit(1)
      .for("update", { skipLocked: true })
    if (!claimed) return undefined
    const lease = randomUUID()
    const [updated] = await tx
      .update(associationRoleSync)
      .set({ lease, retryRequested: false, leasedUntil: sql`now() + ${leaseMs} * interval '1 millisecond'` })
      .where(eq(associationRoleSync.id, claimed.id))
      .returning({ leasedUntil: associationRoleSync.leasedUntil })
    return { ...claimed, lease, leasedUntil: updated.leasedUntil }
  })
}

/**
 * Writes `values` to a claimed row only while `lease` still holds it and it is open: an attempt that lost its lease
 * (it stalled, and another took the row) or whose row was closed meanwhile changes nothing. Returns whether it wrote.
 */
export async function updateLeased(
  db: typeof DB,
  row: { id: string; lease: string },
  values: Partial<typeof associationRoleSync.$inferInsert>
) {
  const written = await db
    .update(associationRoleSync)
    .set({
      ...values,
      ...(values.nextAttempt
        ? {
            retryRequested: false,
            nextAttempt: sql`CASE WHEN ${associationRoleSync.retryRequested} THEN now() ELSE ${values.nextAttempt} END`,
          }
        : {}),
    })
    .where(
      and(
        eq(associationRoleSync.id, row.id),
        eq(associationRoleSync.lease, row.lease),
        isNull(associationRoleSync.doneAt)
      )
    )
    .returning({ id: associationRoleSync.id })
  return written.length > 0
}

/** PostgreSQL counts Unicode characters while the portal contract limits UTF-16 code units. */
const legacyText = (value: string, limit: number) =>
  value
    .trim()
    .slice(0, limit)
    .replace(/[\uD800-\uDBFF]$/, "")

/** SQL prefilters legacy profiles. Enforce the portal's text limits and URL validity on read. */
function readRecord(record: Record) {
  function profile(value: Profile) {
    return {
      ...value,
      name: legacyText(value.name, 200) || "Association",
      descriptionIt: legacyText(value.descriptionIt, 20_000),
      descriptionEn: legacyText(value.descriptionEn, 20_000),
      logo: httpUrl.safeParse(value.logo).success ? value.logo : null,
      email: profileSchema.shape.email.safeParse(value.email).success ? value.email : "",
      links: value.links.filter((link) => linkSchema.safeParse(link).success),
    }
  }
  record.profile = profile(record.profile)
  if (record.published) record.published = profile(record.published)
  return normalizeRecord(record)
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
      await db.transaction(async (tx) => {
        await requireLiveAssociationActor(tx, actor)
        await tx
          .insert(associationCatalogue)
          .values(values)
          .onConflictDoUpdate({ target: [associationCatalogue.kind, associationCatalogue.slug], set: values })
      })
    },
    async list() {
      return (await db.select().from(associationRegistry).orderBy(associationRegistry.id)).map((row) =>
        readRecord(row.state)
      )
    },
    async get(id) {
      const [row] = await db.select().from(associationRegistry).where(eq(associationRegistry.id, id))
      return row ? readRecord(row.state) : null
    },
    async byInvitation(hash) {
      const [row] = await db
        .select()
        .from(associationRegistry)
        // Built in SQL: a JSON text parameter cast to jsonb arrives from Bun SQL as a jsonb string and matches nothing.
        .where(
          sql`${associationRegistry.state}->'invitations' @> jsonb_build_array(jsonb_build_object('hash', ${hash}::text))`
        )
      return row ? readRecord(row.state) : null
    },
    async published() {
      const rows = await db
        .select({
          state: associationRegistry.state,
          legacy: {
            name: associations.name,
            descriptionIt: associations.descriptionIt,
            descriptionEn: associations.descriptionEn,
          },
        })
        .from(associationRegistry)
        .leftJoin(associations, sql`(${associationRegistry.state}->>'legacyId')::integer = ${associations.id}`)
        .where(
          sql`(${associationRegistry.state}->>'registered')::boolean AND jsonb_typeof(${associationRegistry.state}->'published') = 'object'`
        )
      return rows.map(({ state, legacy }) => {
        const record = readRecord(state)
        // The legacy row is written only on publication and preserves text imported before the editor's limits.
        if (record.published && legacy) record.published = { ...record.published, ...legacy }
        return record
      })
    },
    async roleIssues() {
      const rows = await db
        .select()
        .from(associationRoleSync)
        .where(openIssue)
        .orderBy(desc(associationRoleSync.createdAt))
      // All of them: an open issue may be holding back a person's later changes, so none may drop out of the list.
      return rows.map(issueOf)
    },
    async resolveRoleIssue(id, operator, action) {
      return db.transaction(async (tx) => {
        await requireLiveAssociationActor(tx, operator)
        const [row] = await tx
          .select()
          .from(associationRoleSync)
          .where(and(eq(associationRoleSync.id, id), openIssue))
          .for("update")
        if (!row) return null
        const now = new Date()
        if (!row.doneAt && action === "retry")
          // Same ID and payload: Auth applies a command once, so a late answer to an earlier attempt changes nothing.
          // An attempt still leased finishes first.
          await tx
            .update(associationRoleSync)
            .set({ nextAttempt: now, retryRequested: true })
            .where(eq(associationRoleSync.id, id))
        else {
          await tx
            .update(associationRoleSync)
            // A dismissed change keeps its lease: an attempt in flight may still reach Auth, so the person's later
            // changes wait for it to end (see `claimRoleSync`).
            .set(
              row.doneAt
                ? { resolvedAt: now, resolvedBy: operator }
                : { doneAt: now, outcome: "dismissed", resolvedAt: now, resolvedBy: operator }
            )
            .where(eq(associationRoleSync.id, id))
          // A refusal comes back as a new change acting as the operator, after the person's others, and decided
          // again at delivery: nothing is sent for someone who no longer needs it.
          if (action === "retry" && !RECOVERED.includes(row.outcome ?? "")) {
            const [alias] = await tx
              .select({ sub: mergedSubjects.intoSub })
              .from(mergedSubjects)
              .where(eq(mergedSubjects.sub, row.sub))
            await queueRoleSync(tx, [
              { id: randomUUID(), sub: alias?.sub ?? row.sub, actor: operator, intent: row.intent, reason: row.reason },
            ])
          }
        }
        return issueOf(row)
      })
    },
    async create(state, commandId, actor) {
      const creationKey = `${actor}:${commandId}`
      return db.transaction(async (tx) => {
        await requireLiveAssociationActor(tx, actor)
        // Per-account lock bounds abandoned submissions and concurrent retries without blocking other applicants.
        await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${actor}, 0))`)
        // A retry can carry the same command after signing back in as the surviving account.
        const previousKeys = tx
          .select({ key: sql<string>`${mergedSubjects.sub} || ':' || ${commandId}` })
          .from(mergedSubjects)
          .where(eq(mergedSubjects.intoSub, actor))
        const [existing] = await tx
          .select({ id: associationRegistry.id })
          .from(associationRegistry)
          .where(
            or(eq(associationRegistry.creationKey, creationKey), inArray(associationRegistry.creationKey, previousKeys))
          )
          .orderBy(desc(eq(associationRegistry.creationKey, creationKey)), associationRegistry.creationKey)
          .limit(1)
        if (existing) return existing.id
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
    async transfer<T>(from: string, to: string, operation: (source: Record, destination: Record) => T, actor?: string) {
      return db.transaction(async (tx) => {
        if (actor) await requireLiveAssociationActor(tx, actor)
        const rows = await tx
          .select()
          .from(associationRegistry)
          .where(inArray(associationRegistry.id, [from, to]))
          .orderBy(associationRegistry.id)
          .for("update")
        const sourceRow = rows.find((r) => r.id === from)
        const destinationRow = rows.find((r) => r.id === to)
        const source = sourceRow && readRecord(sourceRow.state)
        const destination = destinationRow && readRecord(destinationRow.state)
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
      options: { requester?: string; actor?: string } = {}
    ) {
      return db.transaction(async (tx) => {
        if (options.actor) await requireLiveAssociationActor(tx, options.actor)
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
        const state = readRecord(row.state)
        const previouslyPublished = state.published
        const effects: ChangeEffects = { mail: [], roles: [], recentRequests }
        const result = operation(state, effects)
        const { mail, roles } = effects
        // Preserve the old numeric public IDs and API shape. Only an approved version is copied into the old catalog.
        if (state.published && state.published !== previouslyPublished) {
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
        await queueRoleSync(tx, roles)
        return result
      })
    },
  }
}
