import { createHash, randomBytes } from "node:crypto"
import { TRPCError } from "@trpc/server"
import {
  and,
  asc,
  count,
  desc,
  eq,
  exists,
  getTableColumns,
  gt,
  inArray,
  isNotNull,
  isNull,
  lte,
  ne,
  or,
  type SQL,
  sql,
} from "drizzle-orm"
import type { AuditTarget } from "@/audit/option"
import { POST_PREVIEW_LINK_DAYS } from "@/constants"
import type { DB } from "@/db"
import {
  postImages,
  postPreviewLinks,
  postSlugs,
  posts,
  postTagLinks,
  postTags,
  postVersions,
} from "@/db/schema/web/posts"
import { violatedUnique } from "@/utils/db"
import { ReasonError } from "@/utils/reason"
import { freeSlug, projectSlugSchema, slugFromTitle } from "@/utils/slug"
import {
  type PostDetail,
  type PostDraft,
  type PostField,
  type PostImage,
  type PostIssue,
  type PostPreview,
  type PostReason,
  type PostState,
  type PostSummary,
  type PostTag,
  PREVIEW_SLUG,
  type PublicPost,
  type PublicPostSummary,
  type PublishedContent,
  RESERVED_POST_SLUGS,
} from "./contract"
import { type ImageFile, type PreparedImage, prepareImage } from "./images"
import { MAX_ISSUES, readingMinutes, readMarkdown } from "./markdown"
import { lockShortLinks, NO_SHORT_LINKS, type PostShortLinks } from "./short-links"

/** Who is calling, with the posts permissions they hold. `manage` comes with the other two (see `contract.ts`). */
export type Viewer = { sub: string; write: boolean; publish: boolean; manage: boolean }

type Database = typeof DB
type Tx = Parameters<Parameters<Database["transaction"]>[0]>[0]

export type PostsDependencies = {
  db: Database
  accounts: {
    /** The account a subject belongs to now, after the merges in PoliNetwork Auth. */
    resolve(sub: string): Promise<string>
    /** The subjects merged into an account, which its older posts still have. */
    former(sub: string): Promise<string[]>
    /** An account's name to show, null when it has none or it can't be known now. */
    name(sub: string): Promise<string | null>
    /**
     * The name to publish under, read from PoliNetwork Auth for this call. Null when the account has none or no longer
     * exists; fails with `DIRECTORY_UNAVAILABLE` when Auth doesn't answer.
     */
    currentName(sub: string): Promise<string | null>
  }
  images: {
    /** Counts an upload in the account's hourly limit: false once it is reached. */
    reserve(sub: string): Promise<boolean>
    /** Stores a file and returns its public address. */
    store(file: ImageFile): Promise<string>
    /** Deletes stored files. Never fails: their rows are gone already. */
    remove(urls: string[]): Promise<void>
  }
  /** The website's origin, for the addresses of its pages. */
  website: string
  /** The posts' short links; none without it. */
  shortLinks?: Pick<PostShortLinks, "enabled" | "urls" | "changed">
  now?: () => Date
}

/** Preview links of a post that work at the same time: one more takes the place of the first to expire. */
export const MAX_PREVIEW_LINKS = 20
const hashToken = (token: string) => createHash("sha256").update(token).digest("hex")

const FAILURES: Record<
  PostReason,
  ["BAD_REQUEST" | "FORBIDDEN" | "NOT_FOUND" | "CONFLICT" | "TOO_MANY_REQUESTS" | "SERVICE_UNAVAILABLE", string]
> = {
  POST_NOT_FOUND: ["NOT_FOUND", "Post not found"],
  NOT_ALLOWED: ["FORBIDDEN", "This account can't do this to the post"],
  POST_ID_TAKEN: ["CONFLICT", "Another post already has this id"],
  STALE_REVISION: ["CONFLICT", "The draft changed in the meantime. Reload it before continuing."],
  INCOMPLETE: ["BAD_REQUEST", "Italian and English are both required to publish, with every image's alternative text"],
  INVALID_MARKDOWN: ["BAD_REQUEST", "The text contains something a post can't"],
  COVER_NOT_FOUND: ["BAD_REQUEST", "The cover is not an image uploaded for this post"],
  INVALID_IMAGE: [
    "BAD_REQUEST",
    "Choose a valid PNG or JPEG image up to 10 MiB and 50 megapixels, 16 if it is progressive or interlaced",
  ],
  TOO_MANY_UPLOADS: ["TOO_MANY_REQUESTS", "Too many images uploaded: try again later"],
  TAG_NOT_FOUND: ["NOT_FOUND", "Tag not found"],
  SLUG_TAKEN: ["CONFLICT", "Another post has, or had, this address"],
  TAG_SLUG_TAKEN: ["CONFLICT", "Another tag already uses this slug"],
  NOT_IN_REVIEW: ["CONFLICT", "The post isn't waiting for a review"],
  NO_CHANGES: ["CONFLICT", "The draft is what is already published"],
  NOT_PUBLISHED: ["CONFLICT", "The post is neither online nor scheduled"],
  ALREADY_ONLINE: ["CONFLICT", "Only a post that isn't online can be scheduled"],
  DATE_IN_PAST: ["BAD_REQUEST", "The date to publish at has passed"],
  AUTHOR_WITHOUT_NAME: ["CONFLICT", "The author's account has no name in PoliNetwork Auth"],
  DIRECTORY_UNAVAILABLE: ["SERVICE_UNAVAILABLE", "PoliNetwork Auth can't be read now: try again later"],
}

/** Fails a call with a stable reason (`error.data.reason`) and what it is about (`error.data.issues`). */
export function fail(reason: PostReason, issues?: PostIssue[]): never {
  const [code, text] = FAILURES[reason]
  const details = issues?.map((issue) =>
    issue.problem === "missing" ? issue.field : `${issue.field} line ${issue.line} ${issue.problem}`
  )
  const message = details ? `${text}: ${details.join(", ")}` : text
  throw new TRPCError({ code, message, cause: new ReasonError(reason, message, issues) })
}

const draftColumns = {
  titleIt: posts.titleIt,
  titleEn: posts.titleEn,
  summaryIt: posts.summaryIt,
  summaryEn: posts.summaryEn,
  bodyIt: posts.bodyIt,
  bodyEn: posts.bodyEn,
  coverImageId: posts.coverImageId,
  coverAltIt: posts.coverAltIt,
  coverAltEn: posts.coverAltEn,
}
/** What the list and every rule need: all but the texts. */
const headColumns = {
  id: posts.id,
  titleIt: posts.titleIt,
  titleEn: posts.titleEn,
  slug: posts.slug,
  authorSub: posts.authorSub,
  revision: posts.revision,
  reviewRequestedAt: posts.reviewRequestedAt,
  publishedAt: posts.publishedAt,
  firstPublishedAt: posts.firstPublishedAt,
  versionRevision: postVersions.revision,
  versionAuthorName: postVersions.authorName,
  versionCreatedAt: postVersions.createdAt,
  createdAt: posts.createdAt,
  updatedAt: posts.updatedAt,
}
const fullColumns = {
  ...headColumns,
  ...draftColumns,
  imageIds: posts.imageIds,
  reviewNote: posts.reviewNote,
  reviewNoteBySub: posts.reviewNoteBySub,
  reviewNoteAt: posts.reviewNoteAt,
}

/** A post's state in SQL, for the list to show it and to filter by it alike. */
const stateAt = (now: Date) => sql<PostState>`CASE
  WHEN ${posts.reviewRequestedAt} IS NOT NULL THEN 'review'
  WHEN ${posts.publishedVersionId} IS NULL THEN 'draft'
  WHEN ${posts.publishedAt} > ${now.toISOString()}::timestamptz THEN 'scheduled'
  WHEN ${posts.revision} <> ${postVersions.revision} THEN 'changed'
  ELSE 'published' END`

const headQuery = (tx: Pick<Tx, "select">, now: Date) =>
  tx
    .select({ ...headColumns, state: stateAt(now) })
    .from(posts)
    .leftJoin(postVersions, eq(posts.publishedVersionId, postVersions.id))
const fullQuery = (tx: Pick<Tx, "select">, now: Date) =>
  tx
    .select({ ...fullColumns, state: stateAt(now) })
    .from(posts)
    .leftJoin(postVersions, eq(posts.publishedVersionId, postVersions.id))
type Head = Awaited<ReturnType<typeof headQuery>>[number]
type Full = Awaited<ReturnType<typeof fullQuery>>[number]

const imageColumns = {
  id: postImages.id,
  width: postImages.width,
  height: postImages.height,
  copies: postImages.copies,
  linkPreviewUrl: postImages.linkPreviewUrl,
}
const imageFiles = (image: Pick<PostImage, "copies" | "linkPreviewUrl">) => [
  ...image.copies.map((copy) => copy.url),
  image.linkPreviewUrl,
]
/** Those of these images that were uploaded for the post. */
const imagesOf = (tx: Pick<Tx, "select">, postId: string, ids: number[]) =>
  tx
    .select(imageColumns)
    .from(postImages)
    .where(and(eq(postImages.postId, postId), inArray(postImages.id, ids)))
    .orderBy(asc(postImages.id))

/** What the website shows of a post, without its bodies. */
const publicColumns = {
  id: posts.id,
  versionId: postVersions.id,
  slug: posts.slug,
  publishedAt: posts.publishedAt,
  firstPublishedAt: posts.firstPublishedAt,
  versionCreatedAt: postVersions.createdAt,
  titleIt: postVersions.titleIt,
  titleEn: postVersions.titleEn,
  summaryIt: postVersions.summaryIt,
  summaryEn: postVersions.summaryEn,
  coverAltIt: postVersions.coverAltIt,
  coverAltEn: postVersions.coverAltEn,
  tagIds: postVersions.tagIds,
  authorName: postVersions.authorName,
  readingMinutesIt: postVersions.readingMinutesIt,
  readingMinutesEn: postVersions.readingMinutesEn,
  cover: imageColumns,
}
const publicQuery = (tx: Pick<Tx, "select">) =>
  tx
    .select(publicColumns)
    .from(posts)
    .innerJoin(postVersions, eq(posts.publishedVersionId, postVersions.id))
    .leftJoin(postImages, eq(postImages.id, postVersions.coverImageId))
type PublicRow = Awaited<ReturnType<typeof publicQuery>>[number]
/** What makes a post public. A scheduled one becomes so by itself, once its date has passed. */
const onlineAt = (now: Date) => and(isNotNull(posts.publishedVersionId), lte(posts.publishedAt, now))
const NEWEST_FIRST = [desc(posts.firstPublishedAt), desc(posts.id)]
const SNAPSHOT = { isolationLevel: "repeatable read", accessMode: "read only" } as const

const tagColumns = { id: postTags.id, slug: postTags.slug, nameIt: postTags.nameIt, nameEn: postTags.nameEn }

type Dates = Pick<Head, "publishedAt" | "firstPublishedAt" | "versionCreatedAt">
const isOnline = (row: Dates, now: Date) => row.publishedAt !== null && row.publishedAt <= now
/** Whether its address has ever been public. A post scheduled for later has a first date, but not yet. */
const wasOnline = (row: Dates, now: Date) => row.firstPublishedAt !== null && row.firstPublishedAt <= now

/** When what is online was published: a scheduled post is new on the day it goes online, not when it was scheduled. */
const contentDate = (publishedAt: Date, versionCreatedAt: Date) =>
  versionCreatedAt > publishedAt ? versionCreatedAt : publishedAt

function publicationOf(row: Head, now: Date): PostSummary["publication"] {
  if (!row.publishedAt || !row.firstPublishedAt || !row.versionCreatedAt) return null
  return {
    online: isOnline(row, now),
    at: row.publishedAt.toISOString(),
    firstAt: row.firstPublishedAt.toISOString(),
    updatedAt: contentDate(row.publishedAt, row.versionCreatedAt).toISOString(),
    hasChanges: row.revision !== row.versionRevision,
  }
}

/** The address and the dates of a post that is online. The table's check keeps them there with its version. */
function onlineOf({ slug, publishedAt, firstPublishedAt, versionCreatedAt }: Dates & { slug: string | null }) {
  if (!slug || !publishedAt || !firstPublishedAt || !versionCreatedAt)
    throw new Error("A published post lacks its address or a date")
  return {
    slug,
    publishedAt: firstPublishedAt.toISOString(),
    updatedAt: contentDate(publishedAt, versionCreatedAt).toISOString(),
  }
}

const sameText = (a: string, b: string) => a.trim().replace(/\s+/g, " ") === b.trim().replace(/\s+/g, " ")

/**
 * The texts a draft still lacks to be published: both languages are required, with the cover's alternative text when
 * there is a cover. An English text that is the Italian one was copied, not translated.
 */
export function missingTexts(draft: PostDraft): PostField[] {
  const pairs: [PostField, string, PostField, string][] = [
    ["titleIt", draft.titleIt, "titleEn", draft.titleEn],
    ["summaryIt", draft.summaryIt, "summaryEn", draft.summaryEn],
    ["bodyIt", draft.bodyIt, "bodyEn", draft.bodyEn],
  ]
  if (draft.cover) pairs.push(["coverAltIt", draft.cover.altIt, "coverAltEn", draft.cover.altEn])
  return pairs.flatMap(([it, italian, en, english]) => [
    ...(italian.trim() ? [] : [it]),
    ...(english.trim() && !sameText(italian, english) ? [] : [en]),
  ])
}

const readBodies = (draft: Pick<PostDraft, "bodyIt" | "bodyEn">) =>
  (["bodyIt", "bodyEn"] as const).map((field) => ({ field, ...readMarkdown(draft[field]) }))
type Bodies = ReturnType<typeof readBodies>
/** The first images of each body without alternative text: a body in each language shows its own. */
const missingAlts = (bodies: Bodies) =>
  bodies.flatMap(({ field, images }) =>
    images
      .filter((image) => !image.hasAlt)
      .slice(0, MAX_ISSUES)
      .map(({ line }) => ({ field, line }))
  )

type DraftRow = Pick<Full, keyof typeof draftColumns>
const draftOf = (row: DraftRow, tagIds: number[]): PostDraft => ({
  titleIt: row.titleIt,
  titleEn: row.titleEn,
  summaryIt: row.summaryIt,
  summaryEn: row.summaryEn,
  bodyIt: row.bodyIt,
  bodyEn: row.bodyEn,
  tagIds,
  cover: row.coverImageId === null ? null : { imageId: row.coverImageId, altIt: row.coverAltIt, altEn: row.coverAltEn },
})
/** The columns a draft is saved in, tags apart. */
const contentOf = ({ tagIds: _, cover, ...texts }: PostDraft) => ({
  ...texts,
  coverImageId: cover?.imageId ?? null,
  coverAltIt: cover?.altIt ?? "",
  coverAltEn: cover?.altEn ?? "",
})
function sameDraft(a: PostDraft, b: PostDraft) {
  const [left, right] = [contentOf(a), contentOf(b)]
  return (
    (Object.keys(left) as (keyof typeof left)[]).every((key) => left[key] === right[key]) &&
    a.tagIds.length === b.tagIds.length &&
    a.tagIds.every((id) => b.tagIds.includes(id))
  )
}

const postTarget = (row: { id: string; titleIt: string; titleEn: string }): AuditTarget => ({
  type: "web.post",
  id: row.id,
  label: row.titleIt || row.titleEn || null,
})
const tagTarget = (tag: PostTag): AuditTarget => ({ type: "web.postTag", id: tag.id, label: tag.nameIt })
/** What the audit log keeps of a post: never its texts. */
const auditState = (row: Head) => ({
  state: row.state,
  slug: row.slug,
  revision: row.revision,
  publishedAt: row.publishedAt,
  firstPublishedAt: row.firstPublishedAt,
})

/**
 * The addresses in use: every write that gives, changes or retires one takes this lock, since a post's current and
 * former addresses are in two tables.
 */
const lockSlugs = (tx: Tx) => tx.execute(sql`select pg_advisory_xact_lock(hashtext('web_post_slugs'))`)

/** The first free address for a title. Every address is read, as `web.projects` does: `freeSlug` may shorten it. */
async function slugFor(tx: Tx, post: { id: string; titleIt: string }) {
  const rows = await tx
    .select({ slug: posts.slug })
    .from(posts)
    .where(and(isNotNull(posts.slug), ne(posts.id, post.id)))
    .unionAll(tx.select({ slug: postSlugs.slug }).from(postSlugs))
  const taken = new Set([...RESERVED_POST_SLUGS, ...rows.flatMap((row) => row.slug ?? [])])
  return freeSlug(slugFromTitle(post.titleIt, "post"), taken, "post")
}

/** Tags by their ids, with the names they have today, in the order they are shown. A deleted one is left out. */
const tagsById = (tx: Pick<Tx, "select">, ids: number[]) =>
  tx.select(tagColumns).from(postTags).where(inArray(postTags.id, ids)).orderBy(asc(postTags.nameIt), asc(postTags.id))
const publicTag = ({ id: _, ...tag }: PostTag) => tag

/** Anything else is no address, and PostgreSQL refuses some of it. */
const isSlug = (slug: string) => projectSlugSchema.safeParse(slug).success
const hasTag = (tx: Pick<Tx, "select">, slug: string) =>
  isSlug(slug)
    ? exists(
        tx
          .select({ one: sql`1` })
          .from(postTags)
          .where(and(eq(postTags.slug, slug), sql`${postTags.id} = ANY(${postVersions.tagIds})`))
      )
    : sql`false`

async function publicSummaries(tx: Pick<Tx, "select">, rows: PublicRow[]): Promise<PublicPostSummary[]> {
  const tags = await tagsById(tx, [...new Set(rows.flatMap((row) => row.tagIds))])
  return rows.map((row) => ({
    ...onlineOf(row),
    titleIt: row.titleIt,
    titleEn: row.titleEn,
    summaryIt: row.summaryIt,
    summaryEn: row.summaryEn,
    cover: row.cover && { image: row.cover, altIt: row.coverAltIt, altEn: row.coverAltEn },
    tags: tags.filter((tag) => row.tagIds.includes(tag.id)).map(publicTag),
    authorName: row.authorName,
    readingMinutesIt: row.readingMinutesIt,
    readingMinutesEn: row.readingMinutesEn,
  }))
}

/** The blog's posts and tags, for the dashboard and for the website (`public`); see README.md, "Blog". */
export function createPostsService({
  db,
  accounts,
  images,
  website,
  shortLinks,
  now: clock = () => new Date(),
}: PostsDependencies) {
  const page = (path: string) => new URL(path, website).href
  const shortUrlsOf = async (id: string) => (await shortLinks?.urls([id]))?.get(id) ?? NO_SHORT_LINKS

  /** The viewer with every subject their posts may have: a merge in PoliNetwork Auth leaves the posts as they are. */
  async function identify(viewer: Viewer) {
    const sub = await accounts.resolve(viewer.sub)
    const subs = [sub, ...(await accounts.former(sub))]
    return { ...viewer, sub, subs, owns: (row: Head) => subs.includes(row.authorSub) }
  }
  type Identified = Awaited<ReturnType<typeof identify>>

  const canOpen = (viewer: Identified, row: Head) => viewer.publish || (viewer.write && viewer.owns(row))
  const canEdit = (viewer: Identified, row: Head) => viewer.manage || (viewer.write && viewer.owns(row))
  /** Before the first publication the address is part of the draft; after it, it is what the website shows. */
  const canSetSlug = (viewer: Identified, row: Head) => (row.firstPublishedAt ? viewer.publish : canEdit(viewer, row))
  const canDelete = (viewer: Identified, row: Head) =>
    viewer.manage || (viewer.write && viewer.owns(row) && !row.firstPublishedAt)

  async function person(sub: string) {
    const current = await accounts.resolve(sub)
    return { sub: current, name: await accounts.name(current) }
  }

  async function tagsOf(tx: Pick<Tx, "select">, ids: string[]) {
    const tags = new Map<string, PostTag[]>()
    if (!ids.length) return tags
    const rows = await tx
      .select({ postId: postTagLinks.postId, tag: tagColumns })
      .from(postTagLinks)
      .innerJoin(postTags, eq(postTagLinks.tagId, postTags.id))
      .where(inArray(postTagLinks.postId, ids))
      .orderBy(asc(postTags.nameIt), asc(postTags.id))
    for (const { postId, tag } of rows) tags.set(postId, [...(tags.get(postId) ?? []), tag])
    return tags
  }

  async function summarize(viewer: Identified, rows: Head[], tags: Map<string, PostTag[]>, now: Date) {
    const authors = new Map(
      await Promise.all(
        [...new Set(rows.map((row) => row.authorSub))].map(async (sub) => [sub, await person(sub)] as const)
      )
    )
    const shortUrls = await shortLinks?.urls(rows.map((row) => row.id))
    return rows.map(
      (row): PostSummary => ({
        id: row.id,
        titleIt: row.titleIt,
        titleEn: row.titleEn,
        slug: row.slug,
        author: authors.get(row.authorSub) ?? { sub: row.authorSub, name: null },
        mine: viewer.owns(row),
        tags: tags.get(row.id) ?? [],
        state: row.state,
        revision: row.revision,
        reviewRequestedAt: row.reviewRequestedAt?.toISOString() ?? null,
        publication: publicationOf(row, now),
        urlIt: row.slug && page(`/blog/${row.slug}`),
        urlEn: row.slug && page(`/en/blog/${row.slug}`),
        ...(shortUrls?.get(row.id) ?? NO_SHORT_LINKS),
        shortLinksEnabled: shortLinks?.enabled ?? false,
        createdAt: row.createdAt.toISOString(),
        updatedAt: (row.updatedAt ?? row.createdAt).toISOString(),
      })
    )
  }

  /**
   * Locks a post the viewer can open for a change, and reads it as the lock found it. The time is the lock's too: while
   * the change waited, a scheduled post may have gone online.
   */
  async function lock(tx: Tx, viewer: Identified, id: string) {
    // Apart from the read: a locked row waits for another change, whose version a joined read would not see.
    await tx.select({ id: posts.id }).from(posts).where(eq(posts.id, id)).for("update")
    const now = clock()
    const [row] = await fullQuery(tx, now).where(eq(posts.id, id))
    if (!row || !canOpen(viewer, row)) fail("POST_NOT_FOUND")
    return { row, now }
  }

  /**
   * Changes one post under its lock. `work` returns the columns to change, or null when nothing changes: then the call
   * is a repeated one, and the audit log skips it.
   */
  async function change(
    caller: Viewer,
    id: string,
    work: (tx: Tx, row: Full, viewer: Identified, now: Date) => Promise<Partial<typeof posts.$inferInsert> | null>
  ) {
    const viewer = await identify(caller)
    const { before, after, tags, now } = await db.transaction(async (tx) => {
      const { row: before, now } = await lock(tx, viewer, id)
      const values = await work(tx, before, viewer, now)
      if (values) await tx.update(posts).set(values).where(eq(posts.id, id))
      const [after] = values ? await headQuery(tx, now).where(eq(posts.id, id)) : [before]
      if (!after) throw new Error("The post disappeared under its lock")
      return { before, after: values ? after : null, tags: await tagsOf(tx, [id]), now }
    })
    // It may be online now, or at another address. The job finds a scheduled one when its date comes.
    if (after?.publishedAt) shortLinks?.changed()
    const [post] = await summarize(viewer, [after ?? before], tags, now)
    return {
      post,
      target: postTarget(before),
      before: auditState(before),
      /** Null when nothing changed. */
      after: after && auditState(after),
    }
  }

  const sameRevision = (row: Head, revision: number) => {
    if (row.revision !== revision) fail("STALE_REVISION")
  }

  /**
   * Refuses a body with something a post can't contain, or an image that isn't the post's, and returns every image the
   * draft shows. The post is locked, so the cleanup deletes none of them meanwhile (`cleanPostImages`).
   */
  async function checkImages(tx: Tx, postId: string, bodies: Bodies, cover: PostDraft["cover"]) {
    const ids = [
      ...new Set([
        ...bodies.flatMap((body) => body.images.map((image) => image.id)),
        ...(cover ? [cover.imageId] : []),
      ]),
    ]
    const known = new Set(ids.length ? (await imagesOf(tx, postId, ids)).map((image) => image.id) : [])
    const issues = bodies.flatMap(({ field, issues, images }): PostIssue[] =>
      [
        ...issues.map((issue) => ({ field, ...issue })),
        ...images
          .filter((image) => !known.has(image.id))
          .map(({ line }) => ({ field, problem: "IMAGE_NOT_FOUND" as const, line })),
      ].slice(0, MAX_ISSUES)
    )
    if (issues.length) fail("INVALID_MARKDOWN", issues)
    if (cover && !known.has(cover.imageId)) fail("COVER_NOT_FOUND")
    return ids
  }

  /** Stores every file of an image, or none. */
  async function storeImage({ width, height, copies, linkPreview }: PreparedImage) {
    const results = await Promise.allSettled([...copies, linkPreview].map((file) => images.store(file)))
    const urls = results.flatMap((result) => (result.status === "fulfilled" ? [result.value] : []))
    const failed = results.find((result) => result.status === "rejected")
    if (failed) {
      await images.remove(urls)
      throw failed.reason
    }
    return {
      width,
      height,
      copies: copies.map((copy, index) => ({ url: urls[index], width: copy.width, height: copy.height })),
      linkPreviewUrl: urls[copies.length],
    }
  }

  return {
    async list(
      caller: Viewer,
      input: { state?: PostState; author?: string; tagId?: number; search?: string; page: number; limit: number }
    ) {
      const viewer = await identify(caller)
      const now = clock()
      const conditions: (SQL | undefined)[] = []
      if (!viewer.publish) conditions.push(inArray(posts.authorSub, viewer.subs))
      if (input.author) {
        const author = await accounts.resolve(input.author)
        conditions.push(inArray(posts.authorSub, [author, ...(await accounts.former(author))]))
      }
      if (input.state) conditions.push(sql`${stateAt(now)} = ${input.state}`)
      if (input.tagId)
        conditions.push(
          exists(
            db
              .select({ one: sql`1` })
              .from(postTagLinks)
              .where(and(eq(postTagLinks.postId, posts.id), eq(postTagLinks.tagId, input.tagId)))
          )
        )
      if (input.search) {
        const pattern = `%${input.search.replace(/[\\%_]/g, (char) => `\\${char}`)}%`
        conditions.push(or(sql`${posts.titleIt} ILIKE ${pattern}`, sql`${posts.titleEn} ILIKE ${pattern}`))
      }
      const { rows, total, tags } = await db.transaction(async (tx) => {
        const rows = await headQuery(tx, now)
          .where(and(...conditions))
          .orderBy(desc(sql`coalesce(${posts.updatedAt}, ${posts.createdAt})`), desc(posts.id))
          .limit(input.limit)
          .offset((input.page - 1) * input.limit)
        const [{ total }] = await tx
          .select({ total: count() })
          .from(posts)
          .leftJoin(postVersions, eq(posts.publishedVersionId, postVersions.id))
          .where(and(...conditions))
        return {
          rows,
          total,
          tags: await tagsOf(
            tx,
            rows.map((row) => row.id)
          ),
        }
      }, SNAPSHOT)
      return { items: await summarize(viewer, rows, tags, now), total }
    },

    async get(caller: Viewer, id: string): Promise<PostDetail> {
      const viewer = await identify(caller)
      const now = clock()
      // One snapshot, so that the revision is the one of these tags too.
      const { row, tags, shown, suggestedSlug, previewLinks } = await db.transaction(async (tx) => {
        const [row] = await fullQuery(tx, now).where(eq(posts.id, id))
        if (!row || !canOpen(viewer, row)) fail("POST_NOT_FOUND")
        return {
          row,
          tags: await tagsOf(tx, [id]),
          shown: row.imageIds.length ? await imagesOf(tx, id, row.imageIds) : [],
          suggestedSlug: row.titleIt.trim() ? await slugFor(tx, row) : null,
          previewLinks: await tx.$count(
            postPreviewLinks,
            and(eq(postPreviewLinks.postId, id), gt(postPreviewLinks.expiresAt, now))
          ),
        }
      }, SNAPSHOT)
      const [summary] = await summarize(viewer, [row], tags, now)
      const draft = draftOf(
        row,
        summary.tags.map((tag) => tag.id)
      )
      return {
        ...summary,
        draft,
        suggestedSlug,
        reviewNote:
          row.reviewNote !== null && row.reviewNoteBySub && row.reviewNoteAt
            ? { text: row.reviewNote, by: await person(row.reviewNoteBySub), at: row.reviewNoteAt.toISOString() }
            : null,
        missing: missingTexts(draft),
        // Only a draft that shows images is worth reading again.
        missingAlts: shown.length ? missingAlts(readBodies(draft)) : [],
        images: shown,
        previewLinks,
        can: {
          edit: canEdit(viewer, row),
          publish: viewer.publish,
          setSlug: canSetSlug(viewer, row),
          delete: canDelete(viewer, row),
        },
      }
    },

    /** An empty draft under the id the browser generated: the same call again finds it. */
    async create(caller: Viewer, id: string) {
      const viewer = await identify(caller)
      const now = clock()
      const [created] = await db
        .insert(posts)
        .values({ id, authorSub: viewer.sub })
        .onConflictDoNothing({ target: posts.id })
        .returning({ id: posts.id })
      const [row] = await headQuery(db, now).where(eq(posts.id, id))
      if (!row || !viewer.owns(row)) fail("POST_ID_TAKEN")
      const [post] = await summarize(viewer, [row], await tagsOf(db, [id]), now)
      return { post, target: postTarget(row), after: created ? auditState(row) : null }
    },

    /** Saves the whole draft. The same draft again changes nothing, so a retry whose answer was lost succeeds. */
    async saveDraft(caller: Viewer, { id, revision, draft }: { id: string; revision: number; draft: PostDraft }) {
      const viewer = await identify(caller)
      // Before the lock: a long text takes a while to parse.
      const bodies = readBodies(draft)
      return db.transaction(async (tx) => {
        const { row } = await lock(tx, viewer, id)
        if (!canEdit(viewer, row)) fail("NOT_ALLOWED")
        const tags = (await tagsOf(tx, [id])).get(id) ?? []
        const saved = draftOf(
          row,
          tags.map((tag) => tag.id)
        )
        if (sameDraft(saved, draft)) return { id, revision: row.revision }
        sameRevision(row, revision)
        const imageIds = await checkImages(tx, id, bodies, draft.cover)
        const dropped = row.imageIds.filter((imageId) => !imageIds.includes(imageId))
        if (dropped.length)
          await tx.update(postImages).set({ unusedSince: clock() }).where(inArray(postImages.id, dropped))
        if (draft.tagIds.length) {
          // Shared locks: a tag deleted meanwhile would fail the insert below instead.
          const found = await tx
            .select({ id: postTags.id })
            .from(postTags)
            .where(inArray(postTags.id, draft.tagIds))
            .for("key share")
          if (found.length !== draft.tagIds.length) fail("TAG_NOT_FOUND")
        }
        await tx.delete(postTagLinks).where(eq(postTagLinks.postId, id))
        if (draft.tagIds.length)
          await tx.insert(postTagLinks).values(draft.tagIds.map((tagId) => ({ postId: id, tagId })))
        await tx
          .update(posts)
          .set({ ...contentOf(draft), imageIds, revision: row.revision + 1 })
          .where(eq(posts.id, id))
        return { id, revision: row.revision + 1 }
      })
    },

    requestReview: (caller: Viewer, { id, revision }: { id: string; revision: number }) =>
      change(caller, id, async (_, row, viewer, now) => {
        if (!canEdit(viewer, row)) fail("NOT_ALLOWED")
        sameRevision(row, revision)
        if (row.reviewRequestedAt) return null
        if (row.publishedAt && row.revision === row.versionRevision) fail("NO_CHANGES")
        return { reviewRequestedAt: now }
      }),

    withdrawReview: (caller: Viewer, id: string) =>
      change(caller, id, async (_, row, viewer) => {
        if (!canEdit(viewer, row)) fail("NOT_ALLOWED")
        return row.reviewRequestedAt ? { reviewRequestedAt: null } : null
      }),

    sendBack: (caller: Viewer, { id, note }: { id: string; note: string }) =>
      change(caller, id, async (_, row, viewer, now) => {
        if (!viewer.publish) fail("NOT_ALLOWED")
        if (!row.reviewRequestedAt) fail("NOT_IN_REVIEW")
        return { reviewRequestedAt: null, reviewNote: note, reviewNoteBySub: viewer.sub, reviewNoteAt: now }
      }),

    /**
     * Puts the draft the caller reviewed online, now or at a date. A post that is online already changes at once, and
     * keeps its dates.
     */
    async publish(caller: Viewer, { id, revision, at: date }: { id: string; revision: number; at?: string }) {
      const at = date ? new Date(date) : null
      const viewer = await identify(caller)
      const [found] = await headQuery(db, clock()).where(eq(posts.id, id))
      if (!found || !canOpen(viewer, found)) fail("POST_NOT_FOUND")
      if (!viewer.publish) fail("NOT_ALLOWED")
      // Before the lock, which must not wait for Auth. An answer that may not be needed is judged only after the rest.
      const authorName = await accounts.currentName(found.authorSub).then(
        (name) => ({ name }),
        (error: unknown) => ({ error })
      )
      return change(caller, id, async (tx, row, _, now) => {
        sameRevision(row, revision)
        const online = isOnline(row, now)
        const repeated =
          row.publishedAt !== null &&
          row.versionRevision === revision &&
          !row.reviewRequestedAt &&
          (at ? at.getTime() === row.publishedAt.getTime() : online) &&
          "name" in authorName &&
          authorName.name === row.versionAuthorName
        if (repeated) return null
        if (at && online) fail("ALREADY_ONLINE")
        if (at && at <= now) fail("DATE_IN_PAST")
        const tagIds = ((await tagsOf(tx, [id])).get(id) ?? []).map((tag) => tag.id)
        const draft = draftOf(row, tagIds)
        const bodies = readBodies(draft)
        const missing: PostIssue[] = [
          ...missingTexts(draft).map((field) => ({ field, problem: "missing" as const })),
          ...missingAlts(bodies).map((alt) => ({
            ...alt,
            problem: "missingAlt" as const,
          })),
        ]
        if (missing.length) fail("INCOMPLETE", missing)
        if ("error" in authorName) throw authorName.error
        if (!authorName.name) fail("AUTHOR_WITHOUT_NAME")

        let slug = row.slug
        if (!slug) {
          await lockSlugs(tx)
          slug = await slugFor(tx, row)
        }
        const [version] = await tx
          .insert(postVersions)
          .values({
            postId: id,
            ...contentOf(draft),
            imageIds: row.imageIds,
            tagIds,
            revision,
            authorName: authorName.name,
            publishedBySub: viewer.sub,
            readingMinutesIt: readingMinutes(bodies[0].words),
            readingMinutesEn: readingMinutes(bodies[1].words),
            createdAt: now,
          })
          .returning({ id: postVersions.id })
        const publishedAt = online && row.publishedAt ? row.publishedAt : (at ?? now)
        return {
          slug,
          publishedVersionId: version.id,
          publishedAt,
          // The date of a schedule that never came is no publication.
          firstPublishedAt: wasOnline(row, now) ? row.firstPublishedAt : publishedAt,
          reviewRequestedAt: null,
          reviewNote: null,
          reviewNoteBySub: null,
          reviewNoteAt: null,
        }
      })
    },

    /** Takes a post offline, or cancels its schedule: its draft and its versions stay. */
    unpublish: (caller: Viewer, id: string) =>
      change(caller, id, async (_, row, viewer, now) => {
        if (!viewer.publish) fail("NOT_ALLOWED")
        if (!row.publishedAt) fail("NOT_PUBLISHED")
        return {
          publishedVersionId: null,
          publishedAt: null,
          firstPublishedAt: wasOnline(row, now) ? row.firstPublishedAt : null,
        }
      }),

    /**
     * Changes the address, the same in both languages. Until the first publication it is part of what is reviewed, so
     * it raises the revision; after it, it changes at once and the old one leads to the post.
     */
    setSlug: (caller: Viewer, { id, revision, slug }: { id: string; revision: number; slug: string }) =>
      change(caller, id, async (tx, row, viewer, now) => {
        if (!canSetSlug(viewer, row)) fail("NOT_ALLOWED")
        sameRevision(row, revision)
        if (row.slug === slug) return null
        await lockSlugs(tx)
        const [current] = await tx
          .select({ id: posts.id })
          .from(posts)
          .where(and(eq(posts.slug, slug), ne(posts.id, id)))
        const [former] = await tx
          .select({ slug: postSlugs.slug })
          .from(postSlugs)
          .where(and(eq(postSlugs.slug, slug), or(isNull(postSlugs.postId), ne(postSlugs.postId, id))))
        if (current || former) fail("SLUG_TAKEN")
        // The post can take back an address of its own.
        await tx.delete(postSlugs).where(eq(postSlugs.slug, slug))
        if (row.slug && wasOnline(row, now)) await tx.insert(postSlugs).values({ slug: row.slug, postId: id })
        return { slug, ...(row.firstPublishedAt ? {} : { revision: row.revision + 1 }) }
      }),

    /** Deletes a post with its versions and its images. An address that was online is never given to another post. */
    async remove(caller: Viewer, id: string) {
      const viewer = await identify(caller)
      const { row, files } = await db.transaction(async (tx) => {
        const { row, now } = await lock(tx, viewer, id)
        if (!canDelete(viewer, row)) fail("NOT_ALLOWED")
        const uploaded = await tx.select(imageColumns).from(postImages).where(eq(postImages.postId, id))
        await lockShortLinks(tx, id)
        await tx.delete(posts).where(eq(posts.id, id))
        if (row.slug && wasOnline(row, now)) {
          await lockSlugs(tx)
          await tx.insert(postSlugs).values({ slug: row.slug })
        }
        return { row, files: uploaded.flatMap(imageFiles) }
      })
      shortLinks?.changed()
      await images.remove(files)
      return { target: postTarget(row), before: auditState(row) }
    },

    /** Adds an image to a post, for whoever can edit it. The draft shows it once it is saved with its id. */
    async uploadImage(caller: Viewer, { id, file }: { id: string; file: File }) {
      const viewer = await identify(caller)
      const [found] = await headQuery(db, clock()).where(eq(posts.id, id))
      if (!found || !canOpen(viewer, found)) fail("POST_NOT_FOUND")
      if (!canEdit(viewer, found)) fail("NOT_ALLOWED")
      if (!(await images.reserve(viewer.sub))) fail("TOO_MANY_UPLOADS")
      const prepared = await prepareImage(Buffer.from(await file.arrayBuffer()), file.type)
      if (!prepared) fail("INVALID_IMAGE")
      const stored = await storeImage(prepared)
      try {
        return await db.transaction(async (tx) => {
          // It may have been deleted while the files were uploading.
          const { row, now } = await lock(tx, viewer, id)
          const [image] = await tx
            .insert(postImages)
            .values({ postId: id, ...stored, uploadedBySub: viewer.sub, unusedSince: now, createdAt: now })
            .returning(imageColumns)
          return { image, target: postTarget(row) }
        })
      } catch (error) {
        await images.remove(imageFiles(stored))
        throw error
      }
    },

    /** Posts waiting for a review. */
    async pendingCount() {
      const [{ pending }] = await db.select({ pending: count() }).from(posts).where(isNotNull(posts.reviewRequestedAt))
      return pending
    },

    /** What is online or scheduled, for whoever can open the post. */
    async published(caller: Viewer, id: string): Promise<PublishedContent> {
      const viewer = await identify(caller)
      return db.transaction(async (tx) => {
        const [row] = await headQuery(tx, clock()).where(eq(posts.id, id))
        if (!row || !canOpen(viewer, row)) fail("POST_NOT_FOUND")
        const [version] = await tx
          .select(getTableColumns(postVersions))
          .from(postVersions)
          .innerJoin(posts, eq(posts.publishedVersionId, postVersions.id))
          .where(eq(posts.id, id))
        if (!version) return null
        const { tagIds, ...content } = draftOf(version, version.tagIds)
        return {
          ...content,
          tags: await tagsById(tx, tagIds),
          authorName: version.authorName,
          images: await imagesOf(tx, id, version.imageIds),
        }
      }, SNAPSHOT)
    },

    /** A new link to the draft. Its token is only in the answer: the database has its hash. */
    async createPreviewLink(caller: Viewer, id: string) {
      const viewer = await identify(caller)
      const token = randomBytes(32).toString("base64url")
      const { row, expiresAt } = await db.transaction(async (tx) => {
        const { row, now } = await lock(tx, viewer, id)
        const expiresAt = new Date(now.getTime() + POST_PREVIEW_LINK_DAYS * 86_400_000)
        // Expired ones are the first to go.
        const surplus = tx
          .select({ tokenHash: postPreviewLinks.tokenHash })
          .from(postPreviewLinks)
          .where(eq(postPreviewLinks.postId, id))
          .orderBy(desc(postPreviewLinks.expiresAt), asc(postPreviewLinks.tokenHash))
          .offset(MAX_PREVIEW_LINKS - 1)
        await tx.delete(postPreviewLinks).where(inArray(postPreviewLinks.tokenHash, surplus))
        await tx.insert(postPreviewLinks).values({ tokenHash: hashToken(token), postId: id, expiresAt })
        return { row, expiresAt }
      })
      return {
        link: { url: page(`/blog/${PREVIEW_SLUG}/${token}`), expiresAt: expiresAt.toISOString() },
        target: postTarget(row),
      }
    },

    /** Ends every link to the draft, and says how many still worked. */
    async revokePreviewLinks(caller: Viewer, id: string) {
      const viewer = await identify(caller)
      return db.transaction(async (tx) => {
        const { row, now } = await lock(tx, viewer, id)
        const gone = await tx
          .delete(postPreviewLinks)
          .where(eq(postPreviewLinks.postId, id))
          .returning({ expiresAt: postPreviewLinks.expiresAt })
        return { revoked: gone.filter((link) => link.expiresAt > now).length, target: postTarget(row) }
      })
    },

    /** The website's reads. Nothing here tells a post that isn't online from one that doesn't exist. */
    public: {
      async list(input: { tag?: string; page: number; limit: number }) {
        const where = and(onlineAt(clock()), input.tag === undefined ? undefined : hasTag(db, input.tag))
        return db.transaction(async (tx) => {
          const rows = await publicQuery(tx)
            .where(where)
            .orderBy(...NEWEST_FIRST)
            .limit(input.limit)
            .offset((input.page - 1) * input.limit)
          const [{ total }] = await tx
            .select({ total: count() })
            .from(posts)
            .innerJoin(postVersions, eq(posts.publishedVersionId, postVersions.id))
            .where(where)
          return { items: await publicSummaries(tx, rows), total }
        }, SNAPSHOT)
      },

      /** By the post's address, or by one it had before. */
      async get(slug: string): Promise<PublicPost> {
        if (!isSlug(slug)) fail("POST_NOT_FOUND")
        const post = await db.transaction(async (tx) => {
          const former = tx.select({ id: postSlugs.postId }).from(postSlugs).where(eq(postSlugs.slug, slug))
          const [row] = await publicQuery(tx).where(
            and(onlineAt(clock()), or(eq(posts.slug, slug), inArray(posts.id, former)))
          )
          if (!row) fail("POST_NOT_FOUND")
          const [summary] = await publicSummaries(tx, [row])
          const [{ imageIds, ...bodies }] = await tx
            .select({ bodyIt: postVersions.bodyIt, bodyEn: postVersions.bodyEn, imageIds: postVersions.imageIds })
            .from(postVersions)
            .where(eq(postVersions.id, row.versionId))
          return { id: row.id, ...summary, ...bodies, images: await imagesOf(tx, row.id, imageIds) }
        }, SNAPSHOT)
        return { ...post, ...(await shortUrlsOf(post.id)) }
      },

      async index() {
        const rows = await db
          .select({
            slug: posts.slug,
            publishedAt: posts.publishedAt,
            firstPublishedAt: posts.firstPublishedAt,
            versionCreatedAt: postVersions.createdAt,
          })
          .from(posts)
          .innerJoin(postVersions, eq(posts.publishedVersionId, postVersions.id))
          .where(onlineAt(clock()))
          .orderBy(...NEWEST_FIRST)
        return rows.map((row) => {
          const { slug, updatedAt } = onlineOf(row)
          return { slug, updatedAt }
        })
      },

      async tags() {
        const rows = await db
          .select({ ...tagColumns, posts: count(posts.id) })
          .from(posts)
          .innerJoin(postVersions, eq(posts.publishedVersionId, postVersions.id))
          .innerJoin(postTags, sql`${postTags.id} = ANY(${postVersions.tagIds})`)
          .where(onlineAt(clock()))
          .groupBy(postTags.id)
          .orderBy(asc(postTags.nameIt), asc(postTags.id))
        return rows.map(({ id: _, ...tag }) => tag)
      },

      /** The draft as it is now, for whoever has a link to it. */
      async preview(token: string): Promise<PostPreview> {
        const now = clock()
        const { row, tags, shown } = await db.transaction(async (tx) => {
          const [link] = await tx
            .select({ postId: postPreviewLinks.postId })
            .from(postPreviewLinks)
            .where(and(eq(postPreviewLinks.tokenHash, hashToken(token)), gt(postPreviewLinks.expiresAt, now)))
          const [row] = link ? await fullQuery(tx, now).where(eq(posts.id, link.postId)) : []
          if (!row) fail("POST_NOT_FOUND")
          return {
            row,
            tags: (await tagsOf(tx, [row.id])).get(row.id) ?? [],
            shown: await imagesOf(tx, row.id, row.imageIds),
          }
        }, SNAPSHOT)
        const draft = draftOf(row, [])
        const { tagIds: _, cover, ...texts } = draft
        const bodies = readBodies(draft)
        const image = shown.find(({ id }) => id === cover?.imageId)
        return {
          ...texts,
          slug: row.slug,
          cover: cover && image ? { image, altIt: cover.altIt, altEn: cover.altEn } : null,
          tags: tags.map(publicTag),
          authorName: (await person(row.authorSub)).name,
          // A date that hasn't come yet would tell that the post is scheduled.
          publishedAt: (wasOnline(row, now) && row.firstPublishedAt?.toISOString()) || null,
          updatedAt: (row.updatedAt ?? row.createdAt).toISOString(),
          readingMinutesIt: readingMinutes(bodies[0].words),
          readingMinutesEn: readingMinutes(bodies[1].words),
          ...(await shortUrlsOf(row.id)),
          images: shown,
          missing: missingTexts(draft),
          missingAlts: missingAlts(bodies),
        }
      },
    },

    tags: {
      list: () =>
        db
          .select({ ...tagColumns, posts: count(postTagLinks.postId) })
          .from(postTags)
          .leftJoin(postTagLinks, eq(postTagLinks.tagId, postTags.id))
          .groupBy(postTags.id)
          .orderBy(asc(postTags.nameIt), asc(postTags.id)),

      async create(caller: Viewer, input: Omit<PostTag, "id">) {
        const [tag] = await db
          .insert(postTags)
          .values({ ...input, createdBySub: caller.sub })
          .onConflictDoNothing({ target: postTags.slug })
          .returning(tagColumns)
        if (!tag) fail("TAG_SLUG_TAKEN")
        return { tag, target: tagTarget(tag) }
      },

      async update(caller: Viewer, { id, ...fields }: { id: number } & Partial<Omit<PostTag, "id">>) {
        const { before, tag } = await db
          .transaction(async (tx) => {
            const [before] = await tx.select(tagColumns).from(postTags).where(eq(postTags.id, id)).for("update")
            if (!before) fail("TAG_NOT_FOUND")
            const [tag] = await tx
              .update(postTags)
              .set({ ...fields, modifiedBySub: caller.sub })
              .where(eq(postTags.id, id))
              .returning(tagColumns)
            return { before, tag }
          })
          .catch((error: unknown) => {
            if (violatedUnique(error) === "web_post_tags_slug_unique") fail("TAG_SLUG_TAKEN")
            throw error
          })
        return { tag, before, target: tagTarget(tag) }
      },

      /** Takes the tag off every post, published versions included: they name it by its id. */
      async remove(id: number) {
        const [before] = await db.delete(postTags).where(eq(postTags.id, id)).returning(tagColumns)
        if (!before) fail("TAG_NOT_FOUND")
        return { before, target: tagTarget(before) }
      },
    },
  }
}
export type PostsService = ReturnType<typeof createPostsService>
