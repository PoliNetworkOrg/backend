import { TRPCError } from "@trpc/server"
import { z } from "zod"
import { audit } from "@/audit/option"
import { publicData, SCOPE } from "@/idp/policies"
import { createTRPCRouter, policy } from "@/trpc"
import * as C from "./contract"
import type { PostsService, Viewer } from "./service"

type Changed = Awaited<ReturnType<PostsService["requestReview"]>>
/** Records a change to a post, or nothing for a repeated call. The texts are the draft's to keep, never the log's. */
function recorded(
  recorder: { set: (note: Pick<Changed, "target" | "before" | "after">) => void; skip: () => void },
  { post, target, before, after }: Changed
) {
  if (after) recorder.set({ target, before, after })
  else recorder.skip()
  return post
}

/**
 * `web.posts`: the blog. Every call needs `admin:access` with one of the three permissions in `contract.ts`; whose post
 * it is, and whether it was ever published, is the service's to check. In PoliNetwork Auth `manage` implies the others.
 */
export function createPostsRouter(service: PostsService) {
  /** Callers with `permission`, or with any posts permission without one. */
  const allowed = (permission?: string) =>
    policy({ user: { scope: SCOPE.admin, permission: permission ?? "admin:access" } }).use(({ ctx, next }) => {
      const manage = ctx.can(C.POSTS_MANAGE)
      const viewer = { write: manage || ctx.can(C.POSTS_WRITE), publish: manage || ctx.can(C.POSTS_PUBLISH), manage }
      if (ctx.actor.kind !== "user" || !ctx.can("admin:access") || !(viewer.write || viewer.publish))
        throw new TRPCError({ code: "FORBIDDEN", message: "Missing permission" })
      return next({ ctx: { viewer: { sub: ctx.actor.sub, ...viewer } satisfies Viewer } })
    })
  const anyone = allowed()
  const write = allowed(C.POSTS_WRITE)
  const publish = allowed(C.POSTS_PUBLISH)
  const manage = allowed(C.POSTS_MANAGE)

  return createTRPCRouter({
    admin: createTRPCRouter({
      /** One's own posts, or everyone's with `publish`: the last changed first. */
      list: anyone
        .input(C.listPostsSchema)
        .output(C.postListSchema)
        .query(({ ctx, input }) => service.list(ctx.viewer, input)),
      get: anyone
        .input(C.postRefSchema)
        .output(C.postDetailSchema)
        .query(({ ctx, input }) => service.get(ctx.viewer, input.id)),
      /** What the website shows, or will show at its date, to compare the draft with. */
      published: anyone
        .input(C.postRefSchema)
        .output(C.publishedContentSchema)
        .query(({ ctx, input }) => service.published(ctx.viewer, input.id)),
      /** Posts waiting for a review. */
      pendingCount: publish.output(z.int()).query(() => service.pendingCount()),

      create: write
        .meta(audit.full({ fields: ["id"] }))
        .input(C.postRefSchema)
        .output(C.postSummarySchema)
        .mutation(async ({ ctx, input }) => {
          const { post, target, after } = await service.create(ctx.viewer, input.id)
          if (after) ctx.audit.set({ target, after })
          else ctx.audit.skip()
          return post
        }),
      saveDraft: write
        .meta(audit.none("The editor saves every few seconds while someone writes; publishing is recorded"))
        .input(C.saveDraftSchema)
        .output(C.savedDraftSchema)
        .mutation(({ ctx, input }) => service.saveDraft(ctx.viewer, input)),
      requestReview: write
        .meta(audit.full({ fields: ["id", "revision"] }))
        .input(C.postRevisionSchema)
        .output(C.postSummarySchema)
        .mutation(async ({ ctx, input }) => recorded(ctx.audit, await service.requestReview(ctx.viewer, input))),
      withdrawReview: write
        .meta(audit.full({ fields: ["id"] }))
        .input(C.postRefSchema)
        .output(C.postSummarySchema)
        .mutation(async ({ ctx, input }) => recorded(ctx.audit, await service.withdrawReview(ctx.viewer, input.id))),
      /** Back to its author, with a note that only the post keeps. */
      sendBack: publish
        .meta(audit.full({ fields: ["id"] }))
        .input(C.sendBackSchema)
        .output(C.postSummarySchema)
        .mutation(async ({ ctx, input }) => recorded(ctx.audit, await service.sendBack(ctx.viewer, input))),
      publish: publish
        .meta(audit.full({ fields: ["id", "revision", "at"] }))
        .input(C.publishSchema)
        .output(C.postSummarySchema)
        .mutation(async ({ ctx, input }) => recorded(ctx.audit, await service.publish(ctx.viewer, input))),
      unpublish: publish
        .meta(audit.full({ fields: ["id"] }))
        .input(C.postRefSchema)
        .output(C.postSummarySchema)
        .mutation(async ({ ctx, input }) => recorded(ctx.audit, await service.unpublish(ctx.viewer, input.id))),
      setSlug: anyone
        .meta(audit.full({ fields: ["id", "revision", "slug"] }))
        .input(C.setSlugSchema)
        .output(C.postSummarySchema)
        .mutation(async ({ ctx, input }) => recorded(ctx.audit, await service.setSlug(ctx.viewer, input))),
      delete: write
        .meta(audit.full({ fields: ["id"] }))
        .input(C.postRefSchema)
        .output(z.object({ id: z.uuid() }))
        .mutation(async ({ ctx, input }) => {
          ctx.audit.set(await service.remove(ctx.viewer, input.id))
          return { id: input.id }
        }),
      /** For whoever can open the post: it works for 7 days, without an account. */
      createPreviewLink: anyone
        .meta(audit.full({ fields: ["id"] }))
        .input(C.postRefSchema)
        .output(C.previewLinkSchema)
        .mutation(async ({ ctx, input }) => {
          const { link, target } = await service.createPreviewLink(ctx.viewer, input.id)
          ctx.audit.set({ target, after: { expiresAt: link.expiresAt } })
          return link
        }),
      revokePreviewLinks: anyone
        .meta(audit.full({ fields: ["id"] }))
        .input(C.postRefSchema)
        .output(z.object({ revoked: z.int().nonnegative() }))
        .mutation(async ({ ctx, input }) => {
          const { revoked, target } = await service.revokePreviewLinks(ctx.viewer, input.id)
          if (revoked) ctx.audit.set({ target, after: { revoked } })
          else ctx.audit.skip()
          return { revoked }
        }),
    }),

    /** Published posts, the newest first. */
    list: policy(publicData)
      .input(C.publicListSchema)
      .output(C.publicPostListSchema)
      .query(({ input }) => service.public.list(input)),
    /** A published post by its address. A former address answers with the post, whose `slug` is the current one. */
    get: policy(publicData)
      .input(C.publicPostRefSchema)
      .output(C.publicPostSchema)
      .query(({ input }) => service.public.get(input.slug)),
    /** Every published post, for the sitemap. */
    index: policy(publicData)
      .output(C.publicIndexSchema)
      .query(() => service.public.index()),
    /** The draft a preview link shows. An unknown, expired or revoked token is the same `POST_NOT_FOUND`. */
    preview: policy(publicData)
      .input(C.previewRefSchema)
      .output(C.postPreviewSchema)
      .query(({ input }) => service.public.preview(input.token)),

    images: createTRPCRouter({
      /** A PNG or JPEG for the caller's draft; its address in a body is `image:<id>`. */
      upload: write
        .meta(audit.full({ fields: ["id"] }))
        .input(
          z
            .instanceof(FormData)
            .transform((form) => ({ id: form.get("id"), file: form.get("file") }))
            .pipe(C.uploadImageSchema)
        )
        .output(C.postImageSchema)
        .mutation(async ({ ctx, input }) => {
          const { image, target } = await service.uploadImage(ctx.viewer, input)
          ctx.audit.set({ target, after: { imageId: image.id, width: image.width, height: image.height } })
          return image
        }),
    }),

    tags: createTRPCRouter({
      list: anyone.output(C.tagListSchema).query(() => service.tags.list()),
      /** The website's: only the tags of published posts. */
      published: policy(publicData)
        .output(C.publicTagListSchema)
        .query(() => service.public.tags()),
      create: manage
        .meta(audit.full())
        .input(C.createTagSchema)
        .output(C.tagSchema)
        .mutation(async ({ ctx, input }) => {
          const { tag, target } = await service.tags.create(ctx.viewer, input)
          ctx.audit.set({ target, after: tag })
          return tag
        }),
      update: manage
        .meta(audit.full())
        .input(C.updateTagSchema)
        .output(C.tagSchema)
        .mutation(async ({ ctx, input }) => {
          const { tag, before, target } = await service.tags.update(ctx.viewer, input)
          ctx.audit.set({ target, before, after: tag })
          return tag
        }),
      delete: manage
        .meta(audit.full())
        .input(C.tagRefSchema)
        .output(C.tagRefSchema)
        .mutation(async ({ ctx, input }) => {
          ctx.audit.set(await service.tags.remove(input.id))
          return { id: input.id }
        }),
    }),
  })
}
