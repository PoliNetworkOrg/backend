import assert from "node:assert/strict"
import { createHash, randomUUID } from "node:crypto"
import type { Actor } from "@polinetwork/auth-kit"
import type { PostDraft } from "@/posts/contract"
import { withMigrationDatabase } from "./fixtures/migration-postgres"

const checked: string[] = []
const OLD_POST = "00000000-0000-4000-8000-000000000001"

await withMigrationDatabase("posts_public", async (db) => {
  // A post that was published before the reading time was kept.
  await db.migrateBefore("0098_blog_public_reads")
  await db.sql.unsafe(`
    insert into web_posts (id, slug, author_sub, title_it, title_en) values ('${OLD_POST}', 'vecchio', 'ada', 'Vecchio', 'Old');
    insert into web_post_versions
      (post_id, title_it, title_en, body_it, body_en, tag_ids, revision, author_name, published_by_sub, created_at)
      values ('${OLD_POST}', 'Vecchio', 'Old', '${"parola ".repeat(700)}', 'word', '{}', 0, 'Ada', 'lead', '2026-01-01');
    update web_posts set published_version_id = (select id from web_post_versions),
      published_at = '2026-01-01', first_published_at = '2026-01-01'`)
  await db.migrateAll()
  Object.assign(process.env, {
    NODE_ENV: "test",
    DB_HOST: db.connection.host,
    DB_PORT: String(db.connection.port),
    DB_USER: db.connection.user,
    DB_PASS: db.connection.password,
    DB_NAME: db.name,
    ENCRYPTION_KEY: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
    LOG_LEVEL: "silent",
  })
  const { DB } = await import("@/db")
  try {
    const { eq } = await import("drizzle-orm")
    const { createPostsService, MAX_PREVIEW_LINKS } = await import("@/posts/service")
    const { createPostsRouter } = await import("@/posts/router")
    const { postImages, postPreviewLinks } = await import("@/db/schema/web/posts")
    const { SCOPE } = await import("@/idp/policies")

    let now = new Date("2026-12-29T10:00:00.000Z")
    const start = now.toISOString()
    const later = (hours: number) => {
      now = new Date(now.getTime() + hours * 3_600_000)
    }
    const inHours = (hours: number) => new Date(now.getTime() + hours * 3_600_000).toISOString()
    const names = new Map([["usr_ada", "Ada"]])
    const router = createPostsRouter(
      createPostsService({
        db: DB,
        accounts: {
          resolve: async (sub) => sub,
          former: async () => [],
          name: async (sub) => names.get(sub) ?? null,
          currentName: async (sub) => names.get(sub) ?? null,
        },
        images: { reserve: async () => true, store: async () => "", remove: async () => {} },
        website: "https://sito.example.org",
        now: () => now,
      })
    )
    const caller = (actor: Actor, scope: string) =>
      router.createCaller({
        auth: { kind: "token", actor, scopes: new Set([scope]) },
        access: {
          has: () => actor.kind === "user",
          current: () => null,
          subjectBySub: () => undefined,
          subjectByTelegramId: () => undefined,
          status: () => ({ lastSyncAt: 1, fresh: true, generation: 1, subjects: 1 }),
        },
      })
    const { admin, tags } = caller(
      { kind: "user", client: "admin-dashboard", sub: "usr_ada", telegramId: null },
      SCOPE.admin
    )
    const web = caller({ kind: "service", client: "website" }, SCOPE.publicRead)

    const code = async (call: Promise<unknown>) =>
      call.then(
        () => "ok",
        (error: { code: string; cause?: { reason?: string } }) => error.cause?.reason ?? error.code
      )
    const text = (name: string, fields: Partial<PostDraft> = {}): PostDraft => ({
      titleIt: `${name} it`,
      titleEn: `${name} en`,
      summaryIt: "Un riassunto",
      summaryEn: "A summary",
      bodyIt: `Corpo di ${name}.`,
      bodyEn: `Body of ${name}.`,
      tagIds: [],
      cover: null,
      ...fields,
    })
    async function write(draft: PostDraft) {
      const id = randomUUID()
      await admin.create({ id })
      await admin.saveDraft({ id, revision: 0, draft })
      return id
    }
    const slugs = async (input: Parameters<typeof web.list>[0] = {}) =>
      (await web.list(input)).items.map((post) => post.slug)
    /** Everything a visitor can read about the blog, as text. */
    async function everything() {
      const [list, index, published] = [await web.list({ limit: 50 }), await web.index(), await web.tags.published()]
      const posts = await Promise.all(index.map(({ slug }) => web.get({ slug })))
      return JSON.stringify({ list, index, published, posts })
    }
    /** Of the uploaded files the database only knows the addresses. */
    async function image(postId: string, name: string) {
      const file = (kind: string) => `https://files.example.org/${name}-${kind}`
      const [row] = await DB.insert(postImages)
        .values({
          postId,
          width: 640,
          height: 320,
          copies: [{ url: file("640.webp"), width: 640, height: 320 }],
          linkPreviewUrl: file("preview.jpg"),
          uploadedBySub: "usr_ada",
        })
        .returning({ id: postImages.id })
      return row.id
    }

    {
      const [old] = (await web.list({})).items
      assert.deepEqual([old.slug, old.readingMinutesIt, old.readingMinutesEn], ["vecchio", 4, 1])
      await admin.delete({ id: OLD_POST })
      assert.deepEqual(await web.list({}), { items: [], total: 0 })
      assert.deepEqual([await web.index(), await web.tags.published()], [[], []])
    }
    checked.push("a version from before gets a reading time from the migration")

    // One post through its whole life: what a visitor finds at each step.
    const news = await tags.create({ slug: "novita", nameIt: "Novità", nameEn: "News" })
    const guides = await tags.create({ slug: "guide", nameIt: "Guide", nameEn: "Guides" })
    await tags.create({ slug: "vuoto", nameIt: "Vuoto", nameEn: "Empty" })
    {
      const id = await write(text("SEGRETO", { tagIds: [news.id] }))
      const nothing = async (step: string) => {
        assert.deepEqual(await web.list({}), { items: [], total: 0 }, step)
        assert.deepEqual(await web.list({ tag: "novita" }), { items: [], total: 0 }, step)
        assert.deepEqual([await web.index(), await web.tags.published()], [[], []], step)
        const { slug } = await admin.get({ id })
        if (slug) assert.equal(await code(web.get({ slug })), "POST_NOT_FOUND", step)
      }
      await nothing("a draft")
      await admin.setSlug({ id, revision: 1, slug: "articolo" })
      await admin.requestReview({ id, revision: 2 })
      await nothing("in review")
      const at = "2026-12-31T09:00:00.000Z"
      await admin.publish({ id, revision: 2, at })
      await nothing("scheduled")
      assert.equal((await admin.published({ id }))?.titleIt, "SEGRETO it")

      // Nothing runs: only the clock moves.
      now = new Date(at)
      const post = await web.get({ slug: "articolo" })
      assert.deepEqual([post.publishedAt, post.updatedAt], [at, at])
      assert.deepEqual(post.tags, [{ slug: "novita", nameIt: "Novità", nameEn: "News" }])
      assert.deepEqual(await web.index(), [{ slug: "articolo", updatedAt: at }])
      assert.deepEqual(await web.tags.published(), [{ slug: "novita", nameIt: "Novità", nameEn: "News", posts: 1 }])
      // No shortener here, so no short links; the list never has them.
      assert.deepEqual([post.shortUrlIt, post.shortUrlEn], [null, null])
      const {
        id: _id,
        bodyIt: _it,
        bodyEn: _en,
        images: _images,
        shortUrlIt: _short,
        shortUrlEn: _shortEn,
        ...summary
      } = post
      assert.deepEqual(await web.list({ tag: "novita" }), { items: [summary], total: 1 })

      // Published again, then changed: only what was published shows, tags included.
      await admin.saveDraft({ id, revision: 2, draft: text("Pubblico", { tagIds: [news.id] }) })
      later(1)
      await admin.publish({ id, revision: 3 })
      const before = await everything()
      const changed = text("SEGRETO", { summaryIt: "SEGRETO", tagIds: [guides.id] })
      await admin.saveDraft({ id, revision: 3, draft: changed })
      await admin.requestReview({ id, revision: 4 })
      await admin.sendBack({ id, note: "SEGRETA" })
      assert.equal(await everything(), before)
      assert.equal(JSON.parse(before).posts[0].updatedAt, now.toISOString())
      assert.doesNotMatch(before, /SEGRET|usr_/)
      assert.deepEqual(await web.list({ tag: "guide" }), { items: [], total: 0 })

      // The dashboard compares the two.
      const online = await admin.published({ id })
      assert.deepEqual([online?.titleIt, online?.tags, online?.authorName], ["Pubblico it", [news], "Ada"])
      assert.equal((await admin.get({ id })).draft.titleIt, "SEGRETO it")

      await admin.unpublish({ id })
      await nothing("unpublished")
      assert.equal(await admin.published({ id }), null)
      await admin.publish({ id, revision: 4, at: inHours(1) })
      await nothing("scheduled again")
      await admin.delete({ id })
      assert.equal(await code(web.get({ slug: "articolo" })), "POST_NOT_FOUND")
      assert.equal(await code(admin.published({ id })), "POST_NOT_FOUND")
    }
    checked.push("only what is published shows, from its date on and with nothing running")

    now = new Date(start)
    const ids: string[] = []
    {
      for (const [index, name] of ["uno", "due", "tre", "quattro", "cinque"].entries()) {
        const tagIds = index % 2 ? [guides.id, news.id] : [news.id]
        const id = await write(text(name, { tagIds }))
        ids.push(id)
        // The last two at the same moment.
        if (index < 4) later(1)
        await admin.publish({ id, revision: 1 })
      }
      const [uno, , , quattro, cinque] = ids
      const tied = quattro > cinque ? ["quattro-it", "cinque-it"] : ["cinque-it", "quattro-it"]
      const newest = [...tied, "tre-it", "due-it", "uno-it"]
      assert.deepEqual(await slugs(), newest)
      const pages = [await web.list({ limit: 2 }), await web.list({ limit: 2, page: 2 }), await web.list({ page: 9 })]
      assert.deepEqual(
        pages.map((page) => [page.items.map((post) => post.slug), page.total]),
        [
          [newest.slice(0, 2), 5],
          [newest.slice(2, 4), 5],
          [[], 5],
        ]
      )
      // An update moves nothing: the order is by first publication.
      later(1)
      await admin.saveDraft({ id: uno, revision: 1, draft: text("uno", { bodyIt: "Altro.", tagIds: [news.id] }) })
      await admin.publish({ id: uno, revision: 2 })
      assert.deepEqual(await slugs(), newest)
      assert.deepEqual(
        (await web.index()).map((post) => post.slug),
        newest
      )
      assert.equal((await web.index()).at(-1)?.updatedAt, now.toISOString())

      assert.deepEqual(await slugs({ tag: "guide" }), ["quattro-it", "due-it"])
      for (const tag of ["sconosciuto", "vuoto", "NOVITA", "a\u0000b", "' or true --"])
        assert.deepEqual(await web.list({ tag }), { items: [], total: 0 }, tag)
    }
    checked.push("the list is ordered by first publication, in pages and by tag")
    // A tag has today's name on what was published before, and a deleted one is gone from it.
    await tags.update({ id: guides.id, slug: "guida", nameIt: "Zeta" })
    assert.deepEqual(await web.tags.published(), [
      { slug: "novita", nameIt: "Novità", nameEn: "News", posts: 5 },
      { slug: "guida", nameIt: "Zeta", nameEn: "Guides", posts: 2 },
    ])
    assert.deepEqual(
      (await web.get({ slug: "due-it" })).tags.map((tag) => tag.slug),
      ["novita", "guida"]
    )
    assert.deepEqual(await slugs({ tag: "guide" }), [])
    await tags.delete({ id: guides.id })
    assert.deepEqual(
      (await web.get({ slug: "due-it" })).tags.map((tag) => tag.slug),
      ["novita"]
    )
    assert.deepEqual(
      (await web.tags.published()).map((tag) => tag.slug),
      ["novita"]
    )
    checked.push("tags have the names they have today")

    {
      const [id] = ids
      await admin.setSlug({ id, revision: 2, slug: "secondo" })
      await admin.setSlug({ id, revision: 2, slug: "terzo" })
      for (const slug of ["uno-it", "secondo", "terzo"]) {
        const post = await web.get({ slug })
        assert.deepEqual([post.id, post.slug], [id, "terzo"], slug)
      }
      const { urlIt, urlEn } = await admin.get({ id })
      assert.deepEqual(
        [urlIt, urlEn],
        ["https://sito.example.org/blog/terzo", "https://sito.example.org/en/blog/terzo"]
      )
      const fresh = await admin.create({ id: randomUUID() })
      assert.deepEqual([fresh.urlIt, fresh.urlEn], [null, null])

      for (const slug of ["mai-esistito", "UNO-IT", "a\u0000b", "../terzo"])
        assert.equal(await code(web.get({ slug })), "POST_NOT_FOUND", slug)
      // Offline or deleted, the former addresses say nothing either.
      await admin.unpublish({ id })
      for (const slug of ["uno-it", "terzo"]) assert.equal(await code(web.get({ slug })), "POST_NOT_FOUND")
      await admin.delete({ id })
      for (const slug of ["uno-it", "terzo"]) assert.equal(await code(web.get({ slug })), "POST_NOT_FOUND")
    }
    checked.push("a former address leads to the current one, also after two changes")

    {
      const id = randomUUID()
      await admin.create({ id })
      const [cover, inIt, inEn, unused] = [
        await image(id, "cover"),
        await image(id, "it"),
        await image(id, "en"),
        await image(id, "unused"),
      ]
      const draft = text("Foto", {
        bodyIt: `${"parola ".repeat(500)}\n\n![Un cortile](image:${inIt})`,
        bodyEn: `![A courtyard](image:${inEn})\n\n**bold**`,
        cover: { imageId: cover, altIt: "Copertina", altEn: "Cover" },
      })
      await admin.saveDraft({ id, revision: 0, draft })
      await admin.publish({ id, revision: 1 })
      const post = await web.get({ slug: "foto-it" })
      assert.deepEqual([post.readingMinutesIt, post.readingMinutesEn], [3, 1])
      assert.deepEqual([post.cover?.image.id, post.cover?.altIt, post.cover?.altEn], [cover, "Copertina", "Cover"])
      assert.deepEqual([post.bodyIt, post.bodyEn], [draft.bodyIt, draft.bodyEn])
      assert.deepEqual(
        post.images.map(({ id }) => id),
        [cover, inIt, inEn]
      )
      assert.ok(!(await everything()).includes("unused-640"), `image ${unused} is of no text`)
      const [listed] = (await web.list({ limit: 1 })).items
      assert.deepEqual(listed.cover, post.cover)
      assert.deepEqual([listed.readingMinutesIt, listed.readingMinutesEn], [3, 1])
      assert.ok(!("bodyIt" in listed) && !("id" in listed))

      // The draft stops showing them: what is online still does.
      await admin.saveDraft({ id, revision: 1, draft: text("Foto") })
      assert.deepEqual(await web.get({ slug: "foto-it" }), post)
      assert.deepEqual(
        (await admin.published({ id }))?.images.map(({ id }) => id),
        [cover, inIt, inEn]
      )
    }
    checked.push("a post comes with its cover, its images and its reading time")

    const tokenOf = (url: string) => {
      const [, token] = /^https:\/\/sito\.example\.org\/blog\/anteprima\/([\w-]{43})$/.exec(url) ?? []
      assert.ok(token, url)
      return token
    }
    const links = async (id: string) => (await admin.get({ id })).previewLinks
    {
      const id = randomUUID()
      await admin.create({ id })
      const link = await admin.createPreviewLink({ id })
      const token = tokenOf(link.url)
      assert.equal(link.expiresAt, inHours(7 * 24))
      // An empty draft has a preview too, with all it lacks.
      const empty = await web.preview({ token })
      assert.deepEqual([empty.slug, empty.titleIt, empty.publishedAt, empty.readingMinutesIt], [null, "", null, 1])
      assert.equal(empty.missing.length, 6)

      const shown = await image(id, "draft")
      const draft = text("Bozza", {
        bodyIt: `Testo\n\n![](image:${shown})`,
        tagIds: [news.id],
        cover: { imageId: shown, altIt: "Copertina", altEn: "" },
      })
      await admin.saveDraft({ id, revision: 0, draft })
      const preview = await web.preview({ token })
      const [updated] = (await admin.list({ search: "Bozza" })).items
      assert.deepEqual(preview, {
        slug: null,
        titleIt: "Bozza it",
        titleEn: "Bozza en",
        summaryIt: "Un riassunto",
        summaryEn: "A summary",
        bodyIt: draft.bodyIt,
        bodyEn: draft.bodyEn,
        cover: { image: preview.images[0], altIt: "Copertina", altEn: "" },
        tags: [{ slug: "novita", nameIt: "Novità", nameEn: "News" }],
        authorName: "Ada",
        publishedAt: null,
        updatedAt: updated.updatedAt,
        readingMinutesIt: 1,
        readingMinutesEn: 1,
        shortUrlIt: null,
        shortUrlEn: null,
        images: [preview.images[0]],
        missing: ["coverAltEn"],
        missingAlts: [{ field: "bodyIt", line: 3 }],
      })
      assert.equal(preview.images[0].id, shown)

      // The draft, not what is online; and no word of a schedule or of the reviewer's note.
      await admin.saveDraft({ id, revision: 1, draft: text("Bozza") })
      await admin.requestReview({ id, revision: 2 })
      await admin.sendBack({ id, note: "SEGRETA" })
      const at = inHours(5)
      await admin.publish({ id, revision: 2, at })
      const scheduled = await web.preview({ token })
      assert.equal(scheduled.publishedAt, null)
      assert.doesNotMatch(JSON.stringify(scheduled), new RegExp(`SEGRETA|usr_|${at}`))
      later(5)
      await admin.saveDraft({ id, revision: 2, draft: text("Dopo") })
      const after = await web.preview({ token })
      assert.deepEqual([after.titleIt, after.slug, after.publishedAt], ["Dopo it", "bozza-it", at])

      // Only the hash is stored.
      const stored = await DB.select().from(postPreviewLinks).where(eq(postPreviewLinks.postId, id))
      assert.deepEqual(
        stored.map((row) => row.tokenHash),
        [createHash("sha256").update(token).digest("hex")]
      )
      assert.equal(await code(web.preview({ token: stored[0].tokenHash })), "POST_NOT_FOUND")
      assert.equal(await code(web.preview({ token: `${token}x` })), "POST_NOT_FOUND")

      // Seven days to the moment, whatever happens in the meantime.
      later(7 * 24 - 5 - 1)
      assert.deepEqual([await links(id), await code(web.preview({ token }))], [1, "ok"])
      later(1)
      assert.deepEqual([await links(id), await code(web.preview({ token }))], [0, "POST_NOT_FOUND"])
      assert.deepEqual(await admin.revokePreviewLinks({ id }), { revoked: 0 })
    }
    checked.push("a link shows the draft for seven days")

    {
      const [, first, second] = ids
      const one = tokenOf((await admin.createPreviewLink({ id: first })).url)
      const two = tokenOf((await admin.createPreviewLink({ id: first })).url)
      const other = tokenOf((await admin.createPreviewLink({ id: second })).url)
      assert.equal(new Set([one, two, other]).size, 3)
      assert.equal(await links(first), 2)
      assert.deepEqual(await admin.revokePreviewLinks({ id: first }), { revoked: 2 })
      assert.deepEqual(await admin.revokePreviewLinks({ id: first }), { revoked: 0 })
      assert.equal(await links(first), 0)
      const outcomes = await Promise.all([one, two, other].map((token) => code(web.preview({ token }))))
      assert.deepEqual(outcomes, ["POST_NOT_FOUND", "POST_NOT_FOUND", "ok"])
      await admin.delete({ id: second })
      assert.equal(await code(web.preview({ token: other })), "POST_NOT_FOUND")
      assert.equal(await DB.$count(postPreviewLinks, eq(postPreviewLinks.postId, second)), 0)
    }
    checked.push("revoking ends every link of a post, and deleting it too")

    {
      const [, , , id] = ids
      const oldest = tokenOf((await admin.createPreviewLink({ id })).url)
      later(1)
      const next = tokenOf((await admin.createPreviewLink({ id })).url)
      later(1)
      // Together, so that two at once can't go past the limit.
      await Promise.all(Array.from({ length: MAX_PREVIEW_LINKS - 1 }, () => admin.createPreviewLink({ id })))
      assert.equal(await links(id), MAX_PREVIEW_LINKS)
      assert.deepEqual(
        [await code(web.preview({ token: oldest })), await code(web.preview({ token: next }))],
        ["POST_NOT_FOUND", "ok"]
      )
    }
    checked.push("a new link past the limit takes the place of the oldest")

    console.log(JSON.stringify({ checked }))
  } finally {
    await DB.$client.close()
  }
})
