import { isDeepStrictEqual } from "node:util"
import { TRPCError } from "@trpc/server"
import { and, count, eq, inArray, notInArray, or, sql } from "drizzle-orm"
import type { DB } from "@/db"
import { mergedSubjects } from "@/db/schema/common/account-merges"
import { associationEvent, associationMail, associationRegistry } from "@/db/schema/web/association-portal"
import { associations } from "@/db/schema/web/associations"
import { httpUrl, linkSchema, type Profile, profileSchema } from "./contract"
import { getsCredits } from "./credits"
import { beforeRegisteredInsert, settleCredits } from "./credits-pg"
import { moveEventAndInvitation } from "./events"
import { requireLiveAssociationActor } from "./live-actor"
import { sealInvitation } from "./mail-secret"
import { movePromotions, withdrawPromotions } from "./promotions-pg"
import type { ChangeEffects, MovedEvent, Record, Store } from "./service"

type Tx = Parameters<Parameters<typeof DB.transaction>[0]>[0]

/** Archived or deleted, an association can no longer be represented: its open promotions are withdrawn. */
const ended = (r: Record) => r.status === "archived" || !!r.deletedAt
/** PostgreSQL counts Unicode characters while the portal contract limits UTF-16 code units. */
const legacyText = (value: string, limit: number) =>
  value
    .trim()
    .slice(0, limit)
    .replace(/[\uD800-\uDBFF]$/, "")

/** A profile saved before courses, campuses and contacts existed lists none. */
function withDefaults(value: Profile): Profile {
  return {
    ...value,
    courses: value.courses ?? [],
    crossProgramme: value.crossProgramme ?? false,
    campuses: value.campuses ?? [],
    contacts: value.contacts ?? [],
  }
}

/** SQL prefilters legacy profiles. Enforce the portal's text limits and URL validity on read. */
export function readRecord(record: Record) {
  function profile(value: Profile) {
    return {
      ...withDefaults(value),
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
  for (const q of record.requests) if (q.profile) q.profile = withDefaults(q.profile)
  record.contacts ??= []
  record.collaboration ??= { open: false, contactId: null, updatedAt: null }
  record.handover ??= null
  return record
}

/** A migrated record's public text, kept apart from the published profile until it is published again. */
function withImportedText(record: Record) {
  if (record.published && record.importedPublicationText) {
    const text = record.importedPublicationText
    record.published = {
      ...record.published,
      ...text,
      name: text.name.trim() ? text.name : record.published.name,
    }
  }
  return record
}

/**
 * Preserves the old numeric public IDs and API shape: the approved version is copied into the old catalog, and removed
 * from it once the record stops being published.
 */
async function syncCatalog(tx: Tx, state: Record, previouslyPublished: Profile | null) {
  if (previouslyPublished && !state.published && state.legacyId !== null) {
    // A legacy reader after an application rollback must also stop seeing hidden content.
    await tx.delete(associations).where(eq(associations.id, state.legacyId))
  }
  if (state.published && state.published !== previouslyPublished) {
    const p = state.published
    const first = (platform: Profile["links"][number]["platform"]) =>
      p.links.find((link) => link.platform === platform)?.url ?? null
    const values = {
      name: p.name,
      descriptionIt: p.descriptionIt,
      descriptionEn: p.descriptionEn,
      logo: p.logo,
      email: p.email || null,
      website: first("website"),
      facebook: first("facebook"),
      instagram: first("instagram"),
      tiktok: first("tiktok"),
      x: first("x"),
      youtube: first("youtube"),
      telegram: first("telegram"),
      linkedin: first("linkedin"),
      spotify: first("spotify"),
    }
    if (state.legacyId !== null) {
      await tx
        .insert(associations)
        .overridingSystemValue()
        .values({ ...values, id: state.legacyId, createdBySub: state.creator })
        .onConflictDoUpdate({ target: associations.id, set: values })
    } else {
      const [created] = await tx
        .insert(associations)
        .values({ ...values, createdBySub: state.creator })
        .returning({ id: associations.id })
      state.legacyId = created.id
    }
  }
}

export function createAssociationStore(db: typeof DB): Store {
  return {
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
          sql`${associationRegistry.state}->'invitations' @> jsonb_build_array(jsonb_build_object('hash', ${hash}::text)) OR ${associationRegistry.state}->'acceptedInvitations' @> jsonb_build_array(jsonb_build_object('hash', ${hash}::text))`
        )
      return row ? readRecord(row.state) : null
    },
    async published() {
      const rows = await db
        .select({ state: associationRegistry.state })
        .from(associationRegistry)
        .where(
          sql`(${associationRegistry.state}->>'registered')::boolean AND jsonb_typeof(${associationRegistry.state}->'published') = 'object'`
        )
      return rows.map(({ state }) => withImportedText(readRecord(state)))
    },
    async active() {
      const rows = await db
        .select({ state: associationRegistry.state })
        .from(associationRegistry)
        .where(
          sql`(${associationRegistry.state}->>'registered')::boolean AND ${associationRegistry.state}->>'status' = 'active'`
        )
      return rows.map(({ state }) => withImportedText(readRecord(state)))
    },
    async countActive() {
      const { state } = associationRegistry
      const [row] = await db
        .select({ count: count() })
        .from(associationRegistry)
        .where(
          sql`(${state}->>'registered')::boolean AND ${state}->>'status' = 'active' AND ${state}->>'deletedAt' IS NULL`
        )
      return row?.count ?? 0
    },
    async create(state, commandId, actor, prepare) {
      const creationKey = `${actor}:${commandId}`
      /** The registrations this command already saved. */
      const saved = (on: Pick<Tx, "select">) => {
        // A retry can carry the same command after signing back in as the surviving account.
        const previousKeys = on
          .select({ key: sql<string>`${mergedSubjects.sub} || ':' || ${commandId}` })
          .from(mergedSubjects)
          .where(eq(mergedSubjects.intoSub, actor))
        return on
          .select({
            id: associationRegistry.id,
            key: associationRegistry.creationKey,
            fingerprint: sql<string | null>`${associationRegistry.state}->>'creationFingerprint'`,
          })
          .from(associationRegistry)
          .where(
            or(eq(associationRegistry.creationKey, creationKey), inArray(associationRegistry.creationKey, previousKeys))
          )
      }
      // Before the transaction: inside it, `prepare` would need a second connection while holding one, and registrations
      // arriving together could take every connection and wait for each other.
      const answered = !!prepare && (await saved(db)).length > 0
      const check = answered ? undefined : await prepare?.()
      return db.transaction(async (tx) => {
        await requireLiveAssociationActor(tx, actor)
        // Per-account lock bounds abandoned submissions and concurrent retries without blocking other applicants.
        await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${actor}, 0))`)
        const existing = await saved(tx)
        if (existing.length) {
          const direct = existing.find((row) => row.key === creationKey)
          const matches = (direct ? [direct] : existing).filter((row) => row.fingerprint === state.creationFingerprint)
          if (matches.length !== 1)
            throw new TRPCError({ code: "CONFLICT", message: "This registration command ID was already used." })
          return { id: matches[0].id, replayed: true }
        }
        // Never expected, as registrations are kept: a new one must not be saved unchecked.
        if (answered) throw new TRPCError({ code: "CONFLICT", message: "Reload before continuing." })
        check?.()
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
        if (state.registered) await beforeRegisteredInsert(tx)
        await tx.insert(associationRegistry).values({ id: state.id, state, creationKey })
        if (state.registered) await settleCredits(tx, state, actor)
        return { id: state.id, replayed: false }
      })
    },
    async transfer<T>(
      from: string,
      to: string,
      operation: (source: Record, destination: Record) => T,
      actor?: string,
      moveEvents?: (moved: MovedEvent[]) => void
    ) {
      return db.transaction(async (tx) => {
        if (actor) await requireLiveAssociationActor(tx, actor)
        const naming = (except: string[]) =>
          tx
            .select()
            .from(associationEvent)
            .where(
              and(
                or(
                  eq(associationEvent.associationId, from),
                  sql`${associationEvent.content}->'coOrganizerIds' @> jsonb_build_array(${from}::text)`,
                  sql`${associationEvent.published}->'content'->'coOrganizerIds' @> jsonb_build_array(${from}::text)`
                ),
                except.length ? notInArray(associationEvent.id, except) : undefined
              )
            )
            .orderBy(associationEvent.id)
            .for("update")
        // Events first, as an event's change locks it before its associations.
        const events = moveEvents ? await naming([]) : []
        const rows = await tx
          .select()
          .from(associationRegistry)
          .where(inArray(associationRegistry.id, [from, to]))
          .orderBy(associationRegistry.id)
          .for("update")
        const source = rows.find((r) => r.id === from)?.state
        const destination = rows.find((r) => r.id === to)?.state
        if (!source || !destination) throw new TRPCError({ code: "NOT_FOUND" })
        // An event created or changed to name the source just before these locks, committed while the merge waited for
        // them: it moves too. Its row is locked after the associations, unlike an event's own change, so a change racing
        // for it now ends in a deadlock PostgreSQL resolves by failing one of the two.
        if (moveEvents) events.push(...(await naming(events.map((e) => e.id))))
        readRecord(source)
        readRecord(destination)
        const before = new Map([source, destination].map((state) => [state.id, state.published]))
        const result = operation(source, destination)
        for (const state of [source, destination]) {
          // A merge unpublishes its source: the website's catalog follows, as after any change.
          await syncCatalog(tx, state, before.get(state.id) ?? null)
          await tx.update(associationRegistry).set({ state }).where(eq(associationRegistry.id, state.id))
        }
        const moved: MovedEvent[] = []
        for (const e of events) {
          const { changed, invite } = moveEventAndInvitation(e, from, to)
          if (!changed) continue
          const waiting = e.status === "submitted" && !e.deletedAt
          moved.push({ id: e.id, invite: invite && waiting, waiting })
          await tx
            .update(associationEvent)
            .set({
              associationId: e.associationId,
              content: e.content,
              collaborationDecisions: e.collaborationDecisions,
              published: e.published,
              // A page opened before the merge must reload before changing the event, or answering an invitation the
              // merge may have changed (a co-organizer that became the organizer).
              revision: e.revision + 1,
              submittedRevision: e.status === "submitted" ? e.revision + 1 : e.submittedRevision,
            })
            .where(eq(associationEvent.id, e.id))
        }
        if (moveEvents) await movePromotions(tx, from, to)
        moveEvents?.(moved)
        return result
      })
    },
    async change<T>(
      id: string,
      operation: (record: Record, effects: ChangeEffects) => T,
      options: { requester?: string; actor?: string; recipient?: string } = {}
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
              sql`q->>'by' = ${options.requester} AND q->>'kind' IN ('access', 'membership') AND q->>'createdAt' > ${since} AND q->>'staffProposal' IS DISTINCT FROM 'true' `
            )
          recentRequests = count
        }
        let recentInvitation = false
        if (options.recipient) {
          const recipient = options.recipient.toLowerCase()
          await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${recipient}, 1))`)
          const since = new Date(Date.now() - 86_400_000).toISOString()
          const [recent] = await tx
            .select({ found: sql`1` })
            .from(sql`${associationRegistry}, jsonb_array_elements(${associationRegistry.state}->'requests') q`)
            .where(
              sql`q->>'membershipSource' = 'invite' AND lower((q->>'email') COLLATE "C") = ${recipient} AND q->>'createdAt' > ${since}`
            )
            .limit(1)
          recentInvitation = !!recent
        }
        const [row] = await tx.select().from(associationRegistry).where(eq(associationRegistry.id, id)).for("update")
        if (!row) throw new TRPCError({ code: "NOT_FOUND", message: "Association not found" })
        const state = readRecord(row.state)
        const previouslyPublished = state.published
        const wasEnded = ended(state)
        const gotCredits = getsCredits(state)
        const effects: ChangeEffects = { mail: [], recentRequests, recentInvitation }
        const result = operation(state, effects)
        const { mail } = effects
        await syncCatalog(tx, state, previouslyPublished)
        await tx.update(associationRegistry).set({ state }).where(eq(associationRegistry.id, id))
        if (!gotCredits || !isDeepStrictEqual(previouslyPublished?.courses, state.published?.courses))
          await settleCredits(tx, state, options.actor ?? "system")
        if (!wasEnded && ended(state))
          await withdrawPromotions(tx, id, state.deletedAt ? "Associazione eliminata" : "Associazione archiviata")
        if (mail.length) {
          try {
            await tx.insert(associationMail).values(mail.map((m) => ({ id: m.id, mail: sealInvitation(m) })))
          } catch {
            // Drizzle's raw error parameters contain the unconsumed invitation link.
            throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "Could not queue the notification" })
          }
        }
        return result
      })
    },
  }
}
