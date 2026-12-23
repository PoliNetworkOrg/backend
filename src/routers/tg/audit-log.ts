import { TRPCError } from "@trpc/server"
import { and, desc, eq, isNotNull, lt, ne } from "drizzle-orm"
import { alias } from "drizzle-orm/pg-core"
import { z } from "zod"
import { telegramNames } from "@/audit/names"
import { audit } from "@/audit/option"
import { DB, SCHEMA } from "@/db"
import {
  ARRAY_AUDIT_TYPE,
  AUDIT_BASIS,
  AUDIT_REVIEW,
  type TAuditReview,
  type TAuditType,
} from "@/db/schema/tg/audit-log"
import { dashboard, SCOPE } from "@/idp/policies"
import { createTRPCRouter, policy } from "@/trpc"
import { revokedMeasures } from "@/utils/audit-log"
import { decryptUser } from "@/utils/users"
import { announce } from "@/websocket/live"

const AUDIT_LOG = SCHEMA.TG.auditLog

type StoredUser = typeof SCHEMA.TG.users.$inferSelect

/**
 * `decryptUser` for the rows of one request, each distinct stored user decrypted once: an actor appears on every record
 * they made. The key is every column `decryptUser` reads, the id its cipher context binds included, so rows that
 * differ in any of them are decrypted separately. Unreadable users are null. The memo lives only as long as the request.
 */
function decryptUsersOnce() {
  const decrypted = new Map<string, Promise<Awaited<ReturnType<typeof decryptUser>> | null>>()
  return (user: StoredUser) => {
    const key = JSON.stringify([user.userId, user.firstName, user.lastName, user.username, user.isBot, user.langCode])
    let result = decrypted.get(key)
    if (!result) {
      result = decryptUser(user).catch(() => null)
      decrypted.set(key, result)
    }
    return result
  }
}

function copy<T extends object>(value: T | null): T | null {
  return value && { ...value }
}

/** The permission an `idp_permission` action claims (RFC v3 §4.1). */
const CLAIMED_PERMISSION: Record<TAuditType, string> = {
  ban: "tg:moderate",
  unban: "tg:moderate",
  kick: "tg:moderate",
  mute: "tg:moderate",
  unmute: "tg:moderate",
  ban_all: "tg:moderate:global",
  unban_all: "tg:moderate:global",
}

/** Bases the bot reports (RFC v3 §10.2); `legacy` is only for old rows. */
const RECORDED_BASES = [
  AUDIT_BASIS.IDP_PERMISSION,
  AUDIT_BASIS.TELEGRAM_CHAT_ADMIN,
  AUDIT_BASIS.AUTOMATIC,
  AUDIT_BASIS.TELEGRAM_UI,
] as const

export default createTRPCRouter({
  /**
   * Records a moderation action that already happened on Telegram (RFC v3 §9.2). It is never
   * rejected for the actor's permissions, which would only lose history: an `idp_permission`
   * action the snapshot does not back is stored and flagged for review instead. A repeated
   * `idempotencyKey` records nothing and returns the first record.
   */
  record: policy({ service: { scope: SCOPE.tgAudit } })
    .meta(audit.none("Moderation is kept in tg_audit_log, under its own retention rules"))
    .input(
      z
        .object({
          idempotencyKey: z.string().min(1).max(128),
          type: z.enum(ARRAY_AUDIT_TYPE),
          targetId: z.number().int(),
          groupId: z.number().int().nullable(), // NULL in "*_ALL" audit types
          until: z.date().nullable(),
          reason: z.string().max(256).optional(),
          basis: z.enum(RECORDED_BASES),
          /** Who acted; null only for automatic actions and changes made in Telegram's UI. */
          actorTelegramId: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).nullable(),
        })
        .refine(
          (input) =>
            input.actorTelegramId !== null ||
            input.basis === AUDIT_BASIS.AUTOMATIC ||
            input.basis === AUDIT_BASIS.TELEGRAM_UI,
          { message: "This basis needs an actor", path: ["actorTelegramId"] }
        )
    )
    .output(z.object({ id: z.number(), duplicate: z.boolean() }))
    .mutation(async ({ input, ctx }) => {
      const { actor, access } = ctx

      const telegramId = input.actorTelegramId === null ? null : String(input.actorTelegramId)
      const subject = telegramId ? access?.subjectByTelegramId(telegramId) : undefined
      let review: TAuditReview | null = null
      if (input.basis === AUDIT_BASIS.IDP_PERMISSION && telegramId) {
        const claimed = CLAIMED_PERMISSION[input.type]
        const backed = access?.has(
          { kind: "telegram", client: actor.client, telegramId, sub: subject?.sub ?? null },
          claimed
        )
        if (!access?.status().fresh) review = AUDIT_REVIEW.UNVERIFIED
        else if (!backed) review = AUDIT_REVIEW.PERMISSION_MISSING
      }

      // A revocation deletes the records of the measures it lifts, in the same transaction so a
      // failed delete is retried with the record instead of being skipped as a duplicate.
      const inserted = await DB.transaction(async (tx) => {
        const [row] = await tx
          .insert(AUDIT_LOG)
          .values({
            actorTgId: input.actorTelegramId,
            actorSub: subject?.sub ?? null,
            targetId: input.targetId,
            groupId: input.groupId,
            type: input.type,
            until: input.until,
            reason: input.reason,
            client: actor.client,
            basis: input.basis,
            review,
            idempotencyKey: input.idempotencyKey,
          })
          .onConflictDoNothing({ target: AUDIT_LOG.idempotencyKey })
          .returning({ id: AUDIT_LOG.id })
        const revoked = row && revokedMeasures({ ...input, id: row.id })
        if (revoked) await tx.delete(AUDIT_LOG).where(revoked)
        return row
      })
      if (inserted) {
        announce("tg.auditLog")
        return { id: inserted.id, duplicate: false }
      }

      const [existing] = await DB.select({ id: AUDIT_LOG.id })
        .from(AUDIT_LOG)
        .where(eq(AUDIT_LOG.idempotencyKey, input.idempotencyKey))
        .limit(1)
      if (!existing) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "Audit record not stored" })
      return { id: existing.id, duplicate: true }
    }),

  getById: policy({
    service: { scope: SCOPE.tgRead },
    telegram: { scope: SCOPE.tgRead, permission: "tg:audit:read" },
    ...dashboard("tg:audit:read"),
  })
    .input(
      z.object({
        targetId: z.number(),
      })
    )
    .query(async ({ input }) => {
      const admin = alias(SCHEMA.TG.users, "admin")

      const res = await DB.select()
        .from(AUDIT_LOG)
        .where((t) => eq(t.targetId, input.targetId))
        .leftJoin(SCHEMA.TG.groups, eq(AUDIT_LOG.groupId, SCHEMA.TG.groups.telegramId))
        .leftJoin(admin, eq(AUDIT_LOG.actorTgId, admin.userId))
        .orderBy(desc(AUDIT_LOG.createdAt))

      const decrypt = decryptUsersOnce()
      return await Promise.all(
        res.map(async (e) => ({
          ...e.audit_log,
          groupTitle: e.groups?.title,
          // A copy per row, so the response is serialized as before, without shared references.
          admin: e.admin ? copy(await decrypt(e.admin)) : null,
        }))
      )
    }),

  /**
   * Every recorded moderation action, newest first, paged by `cursor` (the previous page's `nextCursor`). `by` keeps the
   * automatic ones or those people took; `review` only the ones flagged for a human look.
   */
  list: policy(dashboard("tg:audit:read"))
    .input(
      z.object({
        cursor: z.number().int().positive().optional(),
        limit: z.number().int().min(1).max(100).default(50),
        type: z.enum(ARRAY_AUDIT_TYPE).optional(),
        by: z.enum(["people", "automatic"]).optional(),
        targetId: z.number().int().optional(),
        review: z.boolean().default(false),
      })
    )
    .query(async ({ input }) => {
      const rows = await DB.select({ record: AUDIT_LOG, groupTitle: SCHEMA.TG.groups.title })
        .from(AUDIT_LOG)
        .leftJoin(SCHEMA.TG.groups, eq(AUDIT_LOG.groupId, SCHEMA.TG.groups.telegramId))
        .where(
          and(
            input.cursor ? lt(AUDIT_LOG.id, input.cursor) : undefined,
            input.type ? eq(AUDIT_LOG.type, input.type) : undefined,
            input.by ? (input.by === "automatic" ? eq : ne)(AUDIT_LOG.basis, AUDIT_BASIS.AUTOMATIC) : undefined,
            input.targetId === undefined ? undefined : eq(AUDIT_LOG.targetId, input.targetId),
            input.review ? isNotNull(AUDIT_LOG.review) : undefined
          )
        )
        .orderBy(desc(AUDIT_LOG.id))
        .limit(input.limit + 1)
      const page = rows.slice(0, input.limit)
      const names = await telegramNames([
        ...new Set(
          page.flatMap(({ record }) => [record.targetId, ...(record.actorTgId === null ? [] : [record.actorTgId])])
        ),
      ])
      return {
        records: page.map(({ record, groupTitle }) => ({
          id: record.id,
          createdAt: record.createdAt,
          type: record.type,
          target: { id: record.targetId, name: names.get(record.targetId) ?? null },
          /** Null for the actions on every group. */
          group: record.groupId === null ? null : { id: record.groupId, title: groupTitle },
          until: record.until,
          reason: record.reason,
          basis: record.basis,
          review: record.review,
          /** Null for an automatic action, and for one made in Telegram whose author is unknown. */
          actor: record.actorTgId === null ? null : { id: record.actorTgId, name: names.get(record.actorTgId) ?? null },
        })),
        nextCursor: rows.length > input.limit ? (page.at(-1)?.record.id ?? null) : null,
      }
    }),
})
