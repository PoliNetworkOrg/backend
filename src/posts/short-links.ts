/**
 * The posts' short links on polinet.cc, `polinet.cc/b/<code>`, one for each language (README.md, "Blog").
 *
 * Posts know nothing of them: each run first gives a code to the posts that are online without one, and notes their
 * current addresses. So a scheduled post is found once its date has come, and nothing of a post that isn't online leaves
 * for the shortener. `src/polinetcc/sync.ts` does the rest.
 */
import { randomInt } from "node:crypto"
import { and, count, eq, inArray, isNotNull, lte, notExists, type SQL, sql } from "drizzle-orm"
import type { DB } from "@/db"
import { postShortLinks, posts } from "@/db/schema/web/posts"
import { logger as defaultLogger } from "@/logger"
import { createLinkSync, type LinkStore, type LinkSyncOptions, UNKNOWN } from "@/polinetcc/sync"

type Database = typeof DB
type Tx = Parameters<Parameters<Database["transaction"]>[0]>[0]

/** The groups' alphabet: no 0, O, 1, I and L. */
const ALPHABET = "23456789ABCDEFGHJKMNPQRSTUVWXYZ"
const CODE_LENGTH = 5
const randomCode = () => Array.from({ length: CODE_LENGTH }, () => ALPHABET[randomInt(ALPHABET.length)]).join("")
/** With 28 million codes one already given is rare, and ten in a row a fault. */
const MAX_ATTEMPTS = 10
const LANGUAGES = ["it", "en"] as const

export type ShortUrls = { shortUrlIt: string | null; shortUrlEn: string | null }
export const NO_SHORT_LINKS: ShortUrls = { shortUrlIt: null, shortUrlEn: null }

export type PostShortLinksOptions = Pick<LinkSyncOptions, "client" | "db"> &
  Partial<Pick<LinkSyncOptions, "logger" | "now">> & {
    /** The website's origin. */
    websiteUrl: string
    /** Draws a code; a test's own, to draw one twice. */
    drawCode?: () => string
  }

/**
 * Locks codes by their order, before anything that changes more than one: the sync and the deletion of a post would
 * otherwise take them in different orders, and could wait for each other.
 */
async function lockCodes(tx: Tx, where?: SQL) {
  await tx
    .select({ code: postShortLinks.code })
    .from(postShortLinks)
    .where(where)
    .orderBy(postShortLinks.code)
    .for("update")
}
/** Before a post is deleted, which leaves its codes without a post. */
export const lockShortLinks = (tx: Tx, postId: string) => lockCodes(tx, eq(postShortLinks.postId, postId))

export function createPostShortLinks({
  client,
  db,
  websiteUrl,
  logger = defaultLogger,
  now = Date.now,
  drawCode = randomCode,
}: PostShortLinksOptions) {
  const origin = websiteUrl.replace(/\/+$/, "")

  /** Gives the posts that are online their two codes, which they keep for good. */
  async function giveCodes(at: Date) {
    await db.transaction(async (tx) => {
      const missing = await tx
        .select({ id: posts.id })
        .from(posts)
        .where(
          and(
            isNotNull(posts.publishedVersionId),
            lte(posts.publishedAt, at),
            notExists(
              tx.select({ code: postShortLinks.code }).from(postShortLinks).where(eq(postShortLinks.postId, posts.id))
            )
          )
        )
        // None can be deleted before it has its codes.
        .for("key share")
      for (const { id } of missing) for (const language of LANGUAGES) await giveCode(tx, id, language)
    })
  }

  async function giveCode(tx: Tx, postId: string, language: (typeof LANGUAGES)[number]) {
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      const [given] = await tx
        .insert(postShortLinks)
        .values({ code: drawCode(), postId, language })
        .onConflictDoNothing({ target: postShortLinks.code })
        .returning({ code: postShortLinks.code })
      if (given) return
    }
    throw new Error("No free code for a post's short link")
  }

  /**
   * Notes the address each link should lead to. A post that isn't online keeps the one it had, whatever its address is
   * now: its link works again when it comes back. Without a link yet, it gets none. Nor does a deleted post.
   */
  async function noteTargets(at: Date) {
    const wanted = sql<string | null>`CASE
      WHEN ${posts.id} IS NULL THEN NULL
      WHEN ${posts.publishedAt} <= ${at.toISOString()}::timestamptz THEN
        ${origin}::text || CASE ${postShortLinks.language} WHEN 'en' THEN '/en/blog/' ELSE '/blog/' END || ${posts.slug}
      WHEN ${postShortLinks.syncedAt} IS NOT NULL THEN ${postShortLinks.target} END`
    await db.transaction(async (tx) => {
      await lockCodes(tx)
      const changed = tx
        .select({ code: postShortLinks.code, target: wanted.as("wanted") })
        .from(postShortLinks)
        .leftJoin(posts, eq(posts.id, postShortLinks.postId))
        .where(sql`${postShortLinks.target} IS DISTINCT FROM ${wanted}`)
        .as("changed")
      await tx
        .update(postShortLinks)
        .set({ target: sql`${changed.target}` })
        .from(changed)
        .where(eq(postShortLinks.code, changed.code))
    })
  }

  const isPending = sql`${postShortLinks.syncedTarget} IS DISTINCT FROM ${postShortLinks.target}`
  const read = async (where?: SQL) => {
    const rows = await db
      .select({
        code: postShortLinks.code,
        language: postShortLinks.language,
        target: postShortLinks.target,
        synced: postShortLinks.syncedTarget,
      })
      .from(postShortLinks)
      .where(where)
      .orderBy(postShortLinks.code)
    return rows.map(({ language, ...row }) => ({ ...row, tags: [language] }))
  }

  const store: LinkStore = {
    async prepare() {
      const at = new Date(now())
      await giveCodes(at)
      await noteTargets(at)
    },
    all: () => read(),
    pending: () => read(isPending),
    async countPending() {
      const [{ pending }] = await db.select({ pending: count() }).from(postShortLinks).where(isPending)
      return pending
    },
    async mark(marks) {
      if (marks.length === 0) return
      await db.transaction(async (tx) => {
        await lockCodes(
          tx,
          inArray(
            postShortLinks.code,
            marks.map(({ code }) => code)
          )
        )
        await tx.execute(sql`UPDATE ${postShortLinks}
          SET synced_target = pushed.target, synced_at = CASE WHEN pushed.target IS NOT NULL THEN now() END
          FROM jsonb_to_recordset(${JSON.stringify(marks)}::text::jsonb) AS pushed(code text, target text)
          WHERE ${postShortLinks.code} = pushed.code`)
      })
    },
    async forget(codes) {
      if (codes.length === 0) return
      const known = inArray(postShortLinks.code, [...codes])
      await db.transaction(async (tx) => {
        await lockCodes(tx, known)
        await tx.update(postShortLinks).set({ syncedTarget: UNKNOWN }).where(known)
      })
    },
  }

  /**
   * The short links of these posts, for those that have any: null until the shortener has taken them, and always while it
   * is off. After a change of address they stay: until the next push they lead to the old one, which redirects.
   */
  async function urls(postIds: string[]): Promise<Map<string, ShortUrls>> {
    const urls = new Map<string, ShortUrls>()
    if (!client || !postIds.length) return urls
    const rows = await db
      .select({ postId: postShortLinks.postId, code: postShortLinks.code, language: postShortLinks.language })
      .from(postShortLinks)
      .where(and(inArray(postShortLinks.postId, postIds), isNotNull(postShortLinks.syncedAt)))
    for (const { postId, code, language } of rows) {
      if (!postId) continue
      const field = language === "it" ? "shortUrlIt" : "shortUrlEn"
      urls.set(postId, { ...(urls.get(postId) ?? NO_SHORT_LINKS), [field]: client.joinUrl(code) })
    }
    return urls
  }

  return {
    ...createLinkSync({
      client,
      db,
      store,
      queue: "blog_short_links",
      label: "[posts] short links",
      // Two posts: even an old backup lacks only a few, and deleting their links would lose the clicks for good.
      maxStrangers: 4,
      logger,
      now,
    }),
    enabled: client !== null,
    urls,
  }
}
export type PostShortLinks = ReturnType<typeof createPostShortLinks>
