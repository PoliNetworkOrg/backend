import { TRPCError } from "@trpc/server"
import { asc, desc, eq, inArray, or, sql } from "drizzle-orm"
import type { DB } from "@/db"
import { mergedSubjects } from "@/db/schema/common/account-merges"
import { associationCatalogue, associationMail, associationRegistry } from "@/db/schema/web/association-portal"
import { associations } from "@/db/schema/web/associations"
import { lockAccountMerge } from "@/idp/account-merge-lock"
import { httpUrl, linkSchema, type Profile, profileSchema } from "./contract"
import { type ChangeEffects, normalizeRecord, type Record, type Store } from "./service"

type Tx = Parameters<Parameters<typeof DB.transaction>[0]>[0]

/** A retired account's permissions belong to its old session. Keep the subject live until the write commits. */
export async function requireLiveAssociationActor(tx: Tx, sub: string) {
  await lockAccountMerge(tx, "shared")
  const [alias] = await tx.select({ sub: mergedSubjects.sub }).from(mergedSubjects).where(eq(mergedSubjects.sub, sub))
  if (alias)
    throw new TRPCError({ code: "CONFLICT", message: "Your account was merged. Sign in again before continuing." })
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
        const effects: ChangeEffects = { mail: [], recentRequests }
        const result = operation(state, effects)
        const { mail } = effects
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
        return result
      })
    },
  }
}
