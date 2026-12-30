// The blog's contract (`web.posts`): permissions, limits, inputs and outputs.
import { z } from "zod"
import { PROJECT_SLUG_MAX_LENGTH, projectSlugSchema } from "@/utils/slug"

/** Create posts, edit one's own drafts, ask for a review, delete one's own posts that were never published. */
export const POSTS_WRITE = "web:posts:write"
/** Open every post, publish, schedule and unpublish it, or send it back. Alone it changes no text. */
export const POSTS_PUBLISH = "web:posts:publish"
/** Edit and delete anyone's posts, manage the tags. In PoliNetwork Auth it implies the other two. */
export const POSTS_MANAGE = "web:posts:manage"

/** The longest each text can be, in UTF-16 units as browsers count them. */
export const POST_LIMITS = {
  title: 150,
  summary: 400,
  body: 50_000,
  coverAlt: 300,
  reviewNote: 2_000,
  slug: PROJECT_SLUG_MAX_LENGTH,
  tagName: 50,
  /** Tags on a post. */
  tags: 10,
} as const

/** The largest image file, and how many pixels it can have: more than a 48 megapixel phone photo. */
export const MAX_POST_IMAGE_BYTES = 10 * 1024 * 1024
export const MAX_POST_IMAGE_PIXELS = 50_000_000
export const MAX_POST_IMAGE_SIDE = 20_000
/** The most pixels of a progressive JPEG or an interlaced PNG, which have to be decoded whole in memory. */
export const MAX_POST_PROGRESSIVE_IMAGE_PIXELS = 16_000_000

/** A draft's preview is `/blog/anteprima/<token>`. */
export const PREVIEW_SLUG = "anteprima"
/** Pages of the website under `/blog`, which no post can take. */
export const RESERVED_POST_SLUGS = [PREVIEW_SLUG] as const

/**
 * Why a call failed, in `error.data.reason`; the message says the same in English. Clients map the reason to their own
 * copy.
 */
export const POST_REASONS = [
  /** No such post, or not one the caller may read. */
  "POST_NOT_FOUND",
  /** The caller can open the post, but not do this to it. */
  "NOT_ALLOWED",
  /** Someone else's post already has the id. */
  "POST_ID_TAKEN",
  /** The draft changed since it was read: reload it. */
  "STALE_REVISION",
  /** Texts, or images' alternative texts, missing to publish: all of them in `error.data.issues`. */
  "INCOMPLETE",
  /** A body contains what a post can't, each with its line in `error.data.issues`. */
  "INVALID_MARKDOWN",
  /** The cover is not an image uploaded for this post. */
  "COVER_NOT_FOUND",
  /** The file isn't a readable PNG or JPEG, or has too many pixels. */
  "INVALID_IMAGE",
  /** The account uploaded too many images in the last hour. A tRPC `TOO_MANY_REQUESTS`. */
  "TOO_MANY_UPLOADS",
  "TAG_NOT_FOUND",
  /** Another post has, or had, this address, or the website uses it for something else. */
  "SLUG_TAKEN",
  "TAG_SLUG_TAKEN",
  /** The post isn't waiting for a review. */
  "NOT_IN_REVIEW",
  /** The draft is what is already published or scheduled: there is nothing to review. */
  "NO_CHANGES",
  /** The post is neither online nor scheduled. */
  "NOT_PUBLISHED",
  /** Only a post that isn't online can be scheduled. */
  "ALREADY_ONLINE",
  /** The date to publish at has passed. */
  "DATE_IN_PAST",
  /** The author's account has no name in PoliNetwork Auth, or is no longer there. */
  "AUTHOR_WITHOUT_NAME",
  /** PoliNetwork Auth can't say the author's name now: try again later. A tRPC `SERVICE_UNAVAILABLE`. */
  "DIRECTORY_UNAVAILABLE",
] as const
export type PostReason = (typeof POST_REASONS)[number]

/** What a body can't contain; `docs/blog.md` has the syntax. */
export const MARKDOWN_PROBLEMS = [
  "RAW_HTML",
  /** The title is the page's level 1. */
  "HEADING_LEVEL",
  /** Not http(s), mailto or a path of the site. */
  "LINK_ADDRESS",
  /** Not `image:<id>`. */
  "IMAGE_ADDRESS",
  /** Not an image uploaded for this post. */
  "IMAGE_NOT_FOUND",
  /** Too many lines, or too much nesting or formatting in one place. */
  "TOO_COMPLEX",
] as const
export type MarkdownProblem = (typeof MARKDOWN_PROBLEMS)[number]
/**
 * One of `error.data.issues`: `missing` is empty, or an English text identical to the Italian one; `missingAlt` is an
 * image without alternative text on that line of a body, which can be saved but not published.
 */
export type PostIssue =
  | { field: PostField; problem: "missing" }
  | { field: PostField; problem: MarkdownProblem | "missingAlt"; line: number }

const storedText = <T extends z.ZodType<string>>(schema: T) =>
  schema
    .refine((value) => !value.includes("\u0000"), "Text cannot contain NUL characters")
    .refine((value) => value.isWellFormed(), "Text must be valid Unicode")
const line = (max: number) =>
  storedText(
    z
      .string()
      .trim()
      .max(max)
      .regex(/^[^\r\n]*$/, "Use a single line")
  )
/** The id columns are PostgreSQL integers. */
const idSchema = z.int32().positive()
const at = z.iso.datetime()

export const postSlugSchema = projectSlugSchema.refine(
  (slug) => !(RESERVED_POST_SLUGS as readonly string[]).includes(slug),
  "The website uses this address"
)

export const POST_FIELDS = [
  "titleIt",
  "titleEn",
  "summaryIt",
  "summaryEn",
  "bodyIt",
  "bodyEn",
  "coverAltIt",
  "coverAltEn",
] as const
export type PostField = (typeof POST_FIELDS)[number]

/** A working draft: any text can be empty until the post is published. */
export const postDraftSchema = z.object({
  titleIt: line(POST_LIMITS.title),
  titleEn: line(POST_LIMITS.title),
  /** Plain text, for the list and the link previews. */
  summaryIt: storedText(z.string().trim().max(POST_LIMITS.summary)),
  summaryEn: storedText(z.string().trim().max(POST_LIMITS.summary)),
  /** Markdown, as `docs/blog.md` describes. */
  bodyIt: storedText(z.string().max(POST_LIMITS.body)),
  bodyEn: storedText(z.string().max(POST_LIMITS.body)),
  tagIds: z
    .array(idSchema)
    .max(POST_LIMITS.tags)
    .refine((ids) => new Set(ids).size === ids.length, "Duplicate tags"),
  /** An image uploaded for the post, with its alternative text. */
  cover: z
    .object({ imageId: idSchema, altIt: line(POST_LIMITS.coverAlt), altEn: line(POST_LIMITS.coverAlt) })
    .nullable(),
})
export type PostDraft = z.infer<typeof postDraftSchema>

/**
 * Worked out when the post is read. `review` wins over the others, so that it lists what waits for a review; whether
 * the post is online meanwhile is in `publication`. `changed` is online, with a draft that isn't published yet.
 */
export const POST_STATES = ["draft", "review", "scheduled", "published", "changed"] as const
export const postStateSchema = z.enum(POST_STATES)
export type PostState = z.infer<typeof postStateSchema>

export const postRefSchema = z.object({ id: z.uuid().toLowerCase() })
const revision = z.int32().nonnegative()
/** The post, and the `revision` of the draft the caller read. */
export const postRevisionSchema = postRefSchema.extend({ revision })
export const saveDraftSchema = postRevisionSchema.extend({ draft: postDraftSchema })
export const sendBackSchema = postRefSchema.extend({
  note: storedText(z.string().trim().min(1).max(POST_LIMITS.reviewNote)),
})
export const publishSchema = postRevisionSchema.extend({
  /** When it goes online, only for a post that isn't online; now when left out. */
  at: z.iso.datetime({ offset: true }).optional(),
})
export const setSlugSchema = postRevisionSchema.extend({ slug: postSlugSchema })
/** Sent as a form (`FormData`): the post's `id` and the `file`. */
export const uploadImageSchema = postRefSchema.extend({
  file: z.file().min(1).max(MAX_POST_IMAGE_BYTES).mime(["image/png", "image/jpeg"]),
})
export const listPostsSchema = z.object({
  state: postStateSchema.optional(),
  author: z.string().min(1).max(200).optional(),
  tagId: idSchema.optional(),
  /** Part of either title. */
  search: storedText(z.string().trim().max(POST_LIMITS.title)).optional(),
  page: z.int32().positive().max(10_000).default(1),
  limit: z.int32().positive().max(100).default(25),
})

/** Who did something. `name` is null when PoliNetwork Auth has none: then a post can't be published. */
const personSchema = z.object({ sub: z.string(), name: z.string().nullable() })
export const tagSchema = z.object({ id: idSchema, slug: z.string(), nameIt: z.string(), nameEn: z.string() })
export type PostTag = z.infer<typeof tagSchema>

const imageCopySchema = z.object({ url: z.url(), width: z.int().positive(), height: z.int().positive() })
export type PostImageCopy = z.infer<typeof imageCopySchema>
/** An uploaded image: a body shows it as `![alternative text](image:<id>)`. */
export const postImageSchema = z.object({
  id: idSchema,
  /** Of the uploaded image, for its proportions: no copy is larger. */
  width: z.int().positive(),
  height: z.int().positive(),
  /** WebP, the narrowest first: at least one. */
  copies: z.array(imageCopySchema),
  /** A 1200×630 JPEG cropped around the centre, for the link previews when it is the cover. */
  linkPreviewUrl: z.url(),
})
export type PostImage = z.infer<typeof postImageSchema>

/** A post without its texts, as the list shows it and every change returns it. */
export const postSummarySchema = z.object({
  id: z.uuid(),
  titleIt: z.string(),
  titleEn: z.string(),
  /** The address, `/blog/<slug>` and `/en/blog/<slug>`; null until someone sets it or the post is published. */
  slug: z.string().nullable(),
  author: personSchema,
  /** Whether the caller is the author. */
  mine: z.boolean(),
  tags: z.array(tagSchema),
  state: postStateSchema,
  revision,
  reviewRequestedAt: at.nullable(),
  /** What is online or scheduled; null for a post that is neither. */
  publication: z
    .object({
      online: z.boolean(),
      /** When it goes, or went, online. */
      at,
      /** When the post was first published: publishing it again never changes it. */
      firstAt: at,
      /** When what is online was last published: later than `firstAt` once the post has been updated. */
      updatedAt: at,
      /** The draft isn't what is published. */
      hasChanges: z.boolean(),
    })
    .nullable(),
  /**
   * The article's addresses on the website, null without a slug. They work only while the post is online.
   */
  urlIt: z.url().nullable(),
  urlEn: z.url().nullable(),
  /**
   * Its short links on polinet.cc, one for each language: null until the shortener has them, and always while
   * `shortLinksEnabled` is false. An unpublished post keeps them, though they lead to a page that isn't there.
   */
  shortUrlIt: z.url().nullable(),
  shortUrlEn: z.url().nullable(),
  shortLinksEnabled: z.boolean(),
  createdAt: at,
  updatedAt: at,
})
export type PostSummary = z.infer<typeof postSummarySchema>

export const postDetailSchema = postSummarySchema.extend({
  draft: postDraftSchema,
  /** The address that publishing gives a post without one, from its Italian title; null without a title. */
  suggestedSlug: z.string().nullable(),
  /** The last note of whoever sent the post back, until it is published. */
  reviewNote: z.object({ text: z.string(), by: personSchema, at }).nullable(),
  /** Texts still missing to publish. */
  missing: z.array(z.enum(POST_FIELDS)),
  /** The bodies' images without alternative text, also needed to publish, by their line. */
  missingAlts: z.array(z.object({ field: z.enum(["bodyIt", "bodyEn"]), line: z.int().positive() })),
  /** The images the draft shows, its cover too. */
  images: z.array(postImageSchema),
  /** Preview links that still work. */
  previewLinks: z.int().nonnegative(),
  /** What the caller can do to it. */
  can: z.object({ edit: z.boolean(), publish: z.boolean(), setSlug: z.boolean(), delete: z.boolean() }),
})
export type PostDetail = z.infer<typeof postDetailSchema>

export const postListSchema = z.object({ items: z.array(postSummarySchema), total: z.int().nonnegative() })
/** What is online or scheduled, to compare it with the draft; null for a post that is neither. */
export const publishedContentSchema = postDraftSchema
  .omit({ tagIds: true })
  .extend({ tags: z.array(tagSchema), authorName: z.string(), images: z.array(postImageSchema) })
  .nullable()
export type PublishedContent = z.infer<typeof publishedContentSchema>

/** A link that shows the draft on the website to whoever has it. It is given only once: just its hash is stored. */
export const previewLinkSchema = z.object({ url: z.url(), expiresAt: at })

const publicTagSchema = tagSchema.omit({ id: true })
/** A published post without its bodies, as anyone can read it: nothing about its draft or its accounts. */
export const publicPostSummarySchema = z.object({
  slug: z.string(),
  titleIt: z.string(),
  titleEn: z.string(),
  summaryIt: z.string(),
  summaryEn: z.string(),
  cover: z.object({ image: postImageSchema, altIt: z.string(), altEn: z.string() }).nullable(),
  tags: z.array(publicTagSchema),
  authorName: z.string(),
  /** When it was first published. */
  publishedAt: at,
  /** When what is online was published: the same as `publishedAt` for a post that was never updated. */
  updatedAt: at,
  readingMinutesIt: z.int().positive(),
  readingMinutesEn: z.int().positive(),
})
export type PublicPostSummary = z.infer<typeof publicPostSummarySchema>
export const publicPostSchema = publicPostSummarySchema.extend({
  /** Never changes, unlike the address: a feed tells the posts apart by it. */
  id: z.uuid(),
  bodyIt: z.string(),
  bodyEn: z.string(),
  /** Its short links, null while there are none. */
  shortUrlIt: z.url().nullable(),
  shortUrlEn: z.url().nullable(),
  /** The images of both bodies, by the id in their `image:<id>` addresses. The cover may be among them. */
  images: z.array(postImageSchema),
})
export type PublicPost = z.infer<typeof publicPostSchema>
/** A draft in the shape of a published post, with what it still lacks: any text can be empty. */
export const postPreviewSchema = publicPostSchema.omit({ id: true }).extend({
  slug: z.string().nullable(),
  authorName: z.string().nullable(),
  /** Null until the post has been online: a date that is only scheduled isn't told. */
  publishedAt: at.nullable(),
  missing: z.array(z.enum(POST_FIELDS)),
  missingAlts: z.array(z.object({ field: z.enum(["bodyIt", "bodyEn"]), line: z.int().positive() })),
})
export type PostPreview = z.infer<typeof postPreviewSchema>

export const publicListSchema = z.object({
  /** A tag's slug. */
  tag: z.string().min(1).max(PROJECT_SLUG_MAX_LENGTH).optional(),
  page: z.int32().positive().max(10_000).default(1),
  limit: z.int32().positive().max(50).default(12),
})
export const publicPostListSchema = z.object({
  items: z.array(publicPostSummarySchema),
  total: z.int().nonnegative(),
})
export const publicPostRefSchema = z.object({ slug: z.string().min(1).max(PROJECT_SLUG_MAX_LENGTH) })
/** Tags with published posts, and how many. */
export const publicTagListSchema = z.array(publicTagSchema.extend({ posts: z.int().positive() }))
export const publicIndexSchema = z.array(z.object({ slug: z.string(), updatedAt: at }))
export const previewRefSchema = z.object({ token: z.string().min(1).max(200) })

export const savedDraftSchema = z.object({ id: z.uuid(), revision })

const tagName = line(POST_LIMITS.tagName).refine((name) => name !== "", "Write a name")
export const createTagSchema = z.object({ slug: projectSlugSchema, nameIt: tagName, nameEn: tagName })
export const updateTagSchema = createTagSchema.partial().extend({ id: idSchema })
export const tagRefSchema = z.object({ id: idSchema })
/** `posts`: how many drafts have the tag. */
export const tagListSchema = z.array(tagSchema.extend({ posts: z.int().nonnegative() }))
