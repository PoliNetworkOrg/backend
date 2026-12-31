import assert from "node:assert/strict"
import { createHash, randomUUID } from "node:crypto"
import type { Actor } from "@polinetwork/auth-kit"
import type { PostDraft, PostImage } from "@/posts/contract"
import type { ImageFile } from "@/posts/images"
import type { PostsDependencies } from "@/posts/service"
import type { ReasonIssue } from "@/utils/reason"
import { withMigrationDatabase } from "./fixtures/migration-postgres"

const checked: string[] = []

await withMigrationDatabase("posts", async (db) => {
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
  const { DB, SCHEMA } = await import("@/db")
  try {
    const { and, asc, eq, sql } = await import("drizzle-orm")
    const { default: sharp } = await import("sharp")
    const { createPostsService, fail } = await import("@/posts/service")
    const { createPostsRouter } = await import("@/posts/router")
    const { formerSubjects, invalidateMergedSubjects, resolveSubject } = await import("@/idp/merged-subjects")
    const { postImages, posts, postSlugs, postVersions } = await import("@/db/schema/web/posts")

    const names = new Map(["ada", "bruno", "carla", "lead", "it"].map((sub) => [sub, `Nome ${sub}`]))
    const directory = { up: true }
    let now = new Date("2026-12-29T10:00:00.000Z")
    const later = (hours: number) => {
      now = new Date(now.getTime() + hours * 3_600_000)
    }
    const inHours = (hours: number) => new Date(now.getTime() + hours * 3_600_000).toISOString()
    const accounts: PostsDependencies["accounts"] = {
      resolve: resolveSubject,
      former: formerSubjects,
      name: async (sub) => names.get(sub) ?? null,
      currentName: async (sub) =>
        directory.up ? (names.get(await resolveSubject(sub)) ?? null) : fail("DIRECTORY_UNAVAILABLE"),
    }
    /** The stored files, by address. `room` is how many more it takes, `uploads` how many more an account can send. */
    const storage = { files: new Map<string, ImageFile>(), room: Infinity, uploads: Infinity }
    const images: PostsDependencies["images"] = {
      reserve: async () => storage.uploads-- > 0,
      store: async (file) => {
        if (storage.room-- <= 0) throw new Error("storage is down")
        const url = `https://files.example.org/${randomUUID()}.${file.extension}`
        storage.files.set(url, file)
        return url
      },
      remove: async (urls) => {
        for (const url of urls) assert.ok(storage.files.delete(url), `${url} is deleted once`)
      },
    }
    const router = createPostsRouter(
      createPostsService({ db: DB, accounts, images, website: "https://sito.example.org", now: () => now })
    )
    const as = (sub: string, ...permissions: string[]) =>
      router.createCaller({
        auth: {
          kind: "token",
          actor: { kind: "user", client: "admin-dashboard", sub, telegramId: null } satisfies Actor,
          scopes: new Set(["backend:admin"]),
        },
        access: {
          has: (_: Actor, permission: string) => permissions.includes(permission),
          current: () => null,
          subjectBySub: () => undefined,
          subjectByTelegramId: () => undefined,
          status: () => ({ lastSyncAt: 1, fresh: true, generation: 1, subjects: 1 }),
        },
      })
    type Caller = ReturnType<typeof as>
    const WRITE = "web:posts:write"
    const PUBLISH = "web:posts:publish"
    const MANAGE = "web:posts:manage"
    const ada = as("ada", "admin:access", WRITE)
    const bruno = as("bruno", "admin:access", WRITE)
    const lead = as("lead", "admin:access", PUBLISH)
    // As PoliNetwork Auth sends it: `manage` implies the other two.
    const it = as("it", "admin:access", WRITE, PUBLISH, MANAGE)

    /** How a call failed: its reason, or its tRPC code when it gives none, with what it was about. */
    async function failure(call: Promise<unknown>) {
      try {
        await call
      } catch (error) {
        const { code, cause } = error as { code: string; cause?: { reason?: string; issues?: ReasonIssue[] } }
        return { code, reason: cause?.reason ?? code, issues: cause?.issues ?? null }
      }
      assert.fail("expected the call to fail")
    }
    const reason = async (call: Promise<unknown>) => (await failure(call)).reason

    const text = (name: string): PostDraft => ({
      titleIt: `${name} in italiano`,
      titleEn: `${name} in English`,
      summaryIt: "Un riassunto",
      summaryEn: "A summary",
      bodyIt: "## Titolo\n\nTesto con un [link](https://polinetwork.org).",
      bodyEn: "## Heading\n\nText with a [link](/progetti).",
      tagIds: [],
      cover: null,
    })
    /** A post of the caller's with this draft, at revision 1. */
    async function write(caller: Caller, draft: PostDraft) {
      const id = randomUUID()
      await caller.admin.create({ id })
      assert.deepEqual(await caller.admin.saveDraft({ id, revision: 0, draft }), { id, revision: 1 })
      return id
    }
    const png = await sharp({ create: { width: 700, height: 350, channels: 3, background: "#1156ae" } })
      .png()
      .toBuffer()
    const upload = (caller: Caller, id: string, file = new File([png], "a.png", { type: "image/png" })) => {
      const form = new FormData()
      form.set("id", id)
      form.set("file", file)
      return caller.images.upload(form)
    }
    const filesOf = (image: PostImage) => [...image.copies.map((copy) => copy.url), image.linkPreviewUrl]
    const published = async (id: string) => {
      const [row] = await DB.select({ version: postVersions })
        .from(posts)
        .innerJoin(postVersions, eq(posts.publishedVersionId, postVersions.id))
        .where(eq(posts.id, id))
      return row?.version
    }

    // Creating again finds the same draft, and an id is never somebody else's post.
    {
      const id = randomUUID()
      const created = await ada.admin.create({ id: id.toUpperCase() })
      assert.deepEqual([created.id, created.state, created.revision, created.mine], [id, "draft", 0, true])
      assert.deepEqual(created.author, { sub: "ada", name: "Nome ada" })
      const draft = text("Bozza")
      await ada.admin.saveDraft({ id, revision: 0, draft })
      assert.equal((await ada.admin.create({ id })).revision, 1)
      assert.equal(await reason(bruno.admin.create({ id })), "POST_ID_TAKEN")

      // Two tabs: the second to save is refused, unless it says the same.
      assert.deepEqual(await ada.admin.saveDraft({ id, revision: 0, draft }), { id, revision: 1 })
      const stale = await failure(ada.admin.saveDraft({ id, revision: 0, draft: text("Altra") }))
      assert.deepEqual([stale.code, stale.reason], ["CONFLICT", "STALE_REVISION"])
      const race = await Promise.allSettled(
        ["Prima", "Seconda"].map((name) => ada.admin.saveDraft({ id, revision: 1, draft: text(name) }))
      )
      assert.deepEqual(race.map((result) => result.status).sort(), ["fulfilled", "rejected"])
      assert.equal((await ada.admin.get({ id })).revision, 2)
      await ada.admin.delete({ id })
      assert.equal(await reason(ada.admin.get({ id })), "POST_NOT_FOUND")
    }
    checked.push("create is repeatable, and a draft is never saved over another change")

    // Every permission alone against every procedure, on one's own and somebody else's post. "alone" lacks admin:access.
    {
      const DENIED = "FORBIDDEN"
      const tag = await it.tags.create({ slug: "prova", nameIt: "Prova", nameEn: "Test" })
      /** What each procedure answers, on a new draft waiting for a review. */
      const attempts: Record<string, (caller: Caller, id: string) => Promise<unknown>> = {
        get: (c, id) => c.admin.get({ id }),
        saveDraft: (c, id) => c.admin.saveDraft({ id, revision: 1, draft: text("Nuovo") }),
        uploadImage: (c, id) => upload(c, id),
        requestReview: (c, id) => c.admin.requestReview({ id, revision: 1 }),
        withdrawReview: (c, id) => c.admin.withdrawReview({ id }),
        sendBack: (c, id) => c.admin.sendBack({ id, note: "Da rivedere" }),
        publish: (c, id) => c.admin.publish({ id, revision: 1 }),
        unpublish: async (c, id) => {
          await it.admin.publish({ id, revision: 1 })
          return c.admin.unpublish({ id })
        },
        setSlug: (c, id) => c.admin.setSlug({ id, revision: 1, slug: `s-${id}` }),
        setSlugOnline: async (c, id) => {
          await it.admin.publish({ id, revision: 1 })
          return c.admin.setSlug({ id, revision: 1, slug: `s-${id}` })
        },
        delete: (c, id) => c.admin.delete({ id }),
        deleteOnline: async (c, id) => {
          await it.admin.publish({ id, revision: 1 })
          return c.admin.delete({ id })
        },
        published: (c, id) => c.admin.published({ id }),
        createPreviewLink: (c, id) => c.admin.createPreviewLink({ id }),
        revokePreviewLinks: (c, id) => c.admin.revokePreviewLinks({ id }),
        list: (c) => c.admin.list({}),
        pendingCount: (c) => c.admin.pendingCount(),
        create: (c) => c.admin.create({ id: randomUUID() }),
        "tags.list": (c) => c.tags.list(),
        "tags.create": (c) => c.tags.create({ slug: `t-${randomUUID()}`, nameIt: "A", nameEn: "B" }),
        "tags.update": (c) => c.tags.update({ id: tag.id, nameEn: "Trial" }),
        "tags.delete": async (c) => {
          const { id } = await it.tags.create({ slug: `t-${randomUUID()}`, nameIt: "A", nameEn: "B" })
          return c.tags.delete({ id })
        },
      }
      const all = Object.keys(attempts)
      const only = (...names: string[]) =>
        Object.fromEntries(all.map((name) => [name, names.includes(name) ? "ok" : DENIED]))
      const anywhere = ["list", "tags.list"]
      const anyOpened = ["get", "published", "createPreviewLink", "revokePreviewLinks"]
      const writerOwn = only(
        ...anywhere,
        ...anyOpened,
        ...["create", "saveDraft", "uploadImage", "requestReview", "withdrawReview", "setSlug", "delete"]
      )
      const publisher = [...anywhere, ...anyOpened, "pendingCount", "sendBack", "publish", "unpublish", "setSlugOnline"]
      const callers: [string, string[], { own: Record<string, string>; other: Record<string, string> }][] = [
        ["nothing", ["admin:access", "web:content:write"], { own: only(), other: only() }],
        ["alone", [WRITE, PUBLISH, MANAGE], { own: only(), other: only() }],
        [
          "write",
          ["admin:access", WRITE],
          {
            own: { ...writerOwn, setSlugOnline: "NOT_ALLOWED", deleteOnline: "NOT_ALLOWED" },
            other: {
              ...only(...anywhere, "create"),
              // Somebody else's post might as well not exist.
              ...Object.fromEntries(
                ["get", "saveDraft", "uploadImage", "requestReview", "withdrawReview", "setSlug", "setSlugOnline"]
                  .concat("delete", "deleteOnline", ...anyOpened)
                  .map((name) => [name, "POST_NOT_FOUND"])
              ),
            },
          },
        ],
        [
          "publish",
          ["admin:access", PUBLISH],
          // Not a word of any text, not even of a post they wrote when they could.
          {
            own: { ...only(...publisher), setSlug: "NOT_ALLOWED" },
            other: { ...only(...publisher), setSlug: "NOT_ALLOWED" },
          },
        ],
        ["manage", ["admin:access", WRITE, PUBLISH, MANAGE], { own: only(...all), other: only(...all) }],
      ]
      for (const [name, permissions, expected] of callers)
        for (const whose of ["own", "other"] as const) {
          const caller = as("carla", ...permissions)
          const author = as(whose === "own" ? "carla" : "ada", "admin:access", WRITE)
          const outcomes: Record<string, string> = {}
          for (const [procedure, attempt] of Object.entries(attempts)) {
            const id = await write(author, text(`${name} ${whose} ${procedure}`))
            await author.admin.requestReview({ id, revision: 1 })
            outcomes[procedure] = await attempt(caller, id).then(
              () => "ok",
              (error) => error.cause?.reason ?? error.code
            )
          }
          assert.deepEqual(outcomes, expected[whose], `${name} on ${whose}`)
        }
      // What the dashboard is told agrees with what is refused.
      const id = await write(ada, text("Permessi"))
      assert.deepEqual((await ada.admin.get({ id })).can, { edit: true, publish: false, setSlug: true, delete: true })
      assert.deepEqual((await lead.admin.get({ id })).can, {
        edit: false,
        publish: true,
        setSlug: false,
        delete: false,
      })
      // Nor is there a list of somebody else's posts for a writer, whatever they filter by.
      assert.ok((await bruno.admin.list({ limit: 100 })).items.every((post) => post.mine))
      assert.equal((await bruno.admin.list({ author: "ada" })).total, 0)
      assert.ok((await lead.admin.list({ author: "ada" })).total > 0)
      await DB.delete(posts)
      await DB.delete(postSlugs)
    }
    checked.push("each permission alone does what it says, on one's own posts and on others'")

    // Both languages, all of them named at once.
    {
      const id = randomUUID()
      const empty = { ...text(""), titleIt: "", titleEn: "", summaryIt: "", summaryEn: "", bodyIt: "", bodyEn: " \n" }
      await ada.admin.create({ id })
      const missing = async (draft: PostDraft) => {
        const { revision } = await ada.admin.get({ id })
        const saved = await ada.admin.saveDraft({ id, revision, draft })
        const refused = await failure(lead.admin.publish({ id, revision: saved.revision }))
        assert.deepEqual([refused.code, refused.reason], ["BAD_REQUEST", "INCOMPLETE"])
        assert.ok(refused.issues?.every((issue) => issue.problem === "missing"))
        const fields = refused.issues?.map((issue) => issue.field)
        assert.deepEqual((await ada.admin.get({ id })).missing, fields)
        return fields
      }
      const full = text("Completo")
      const english = { titleEn: "", summaryEn: "", bodyEn: "" }
      const every = ["titleIt", "titleEn", "summaryIt", "summaryEn", "bodyIt", "bodyEn"]
      assert.deepEqual(await missing(empty), every)
      assert.deepEqual(await missing({ ...full, ...english }), ["titleEn", "summaryEn", "bodyEn"])
      assert.deepEqual(await missing({ ...full, summaryEn: "" }), ["summaryEn"])
      assert.deepEqual(
        await missing({ ...full, titleEn: full.titleIt, summaryEn: "Un  riassunto", bodyEn: `${full.bodyIt}\n` }),
        ["titleEn", "summaryEn", "bodyEn"]
      )
      const cover = { imageId: (await upload(ada, id)).id, altIt: "Il cortile", altEn: "" }
      assert.deepEqual(await missing({ ...full, cover }), ["coverAltEn"])
      assert.deepEqual(await missing({ ...full, cover: { ...cover, altIt: "" } }), ["coverAltIt", "coverAltEn"])
      assert.equal(await published(id), undefined)

      const { revision } = await ada.admin.get({ id })
      const draft = { ...full, cover: { ...cover, altEn: "The courtyard" } }
      await ada.admin.saveDraft({ id, revision, draft })
      assert.equal((await lead.admin.publish({ id, revision: revision + 1 })).state, "published")
      assert.equal((await published(id))?.coverAltEn, "The courtyard")
      const { id: imageId } = await upload(ada, await write(ada, text("Altro")))
      assert.equal(
        await reason(
          ada.admin.saveDraft({ id, revision: revision + 1, draft: { ...draft, cover: { ...cover, imageId } } })
        ),
        "COVER_NOT_FOUND"
      )
    }
    checked.push("nothing is published without both languages, and every missing text is named")

    // What was reviewed is what goes online.
    {
      const id = await write(ada, text("Revisione"))
      const requested = await ada.admin.requestReview({ id, revision: 1 })
      assert.deepEqual([requested.state, requested.reviewRequestedAt], ["review", now.toISOString()])
      assert.equal(await lead.admin.pendingCount(), 1)
      const opened = await lead.admin.get({ id })
      await ada.admin.saveDraft({ id, revision: 1, draft: { ...text("Revisione"), bodyIt: "Cambiato dopo" } })
      const refused = await failure(lead.admin.publish({ id, revision: opened.revision }))
      assert.deepEqual([refused.code, refused.reason], ["CONFLICT", "STALE_REVISION"])
      // The address is reviewed too.
      const { revision } = await lead.admin.get({ id })
      await ada.admin.setSlug({ id, revision, slug: "scelto-dopo" })
      assert.equal(await reason(lead.admin.publish({ id, revision })), "STALE_REVISION")

      const back = await lead.admin.sendBack({ id, note: "Manca la fonte" })
      assert.equal(back.state, "draft")
      assert.deepEqual((await ada.admin.get({ id })).reviewNote, {
        text: "Manca la fonte",
        by: { sub: "lead", name: "Nome lead" },
        at: now.toISOString(),
      })
      assert.equal(await reason(lead.admin.sendBack({ id, note: "Ancora" })), "NOT_IN_REVIEW")
      await ada.admin.requestReview({ id, revision: revision + 1 })
      await ada.admin.withdrawReview({ id })
      assert.equal(await lead.admin.pendingCount(), 0)
      await ada.admin.requestReview({ id, revision: revision + 1 })
      const live = await lead.admin.publish({ id, revision: revision + 1 })
      assert.deepEqual([live.state, live.slug, live.reviewRequestedAt], ["published", "scelto-dopo", null])
      assert.equal((await ada.admin.get({ id })).reviewNote, null)
      assert.equal(await reason(ada.admin.requestReview({ id, revision: revision + 1 })), "NO_CHANGES")
    }
    checked.push("a draft that changed after the reviewer opened it isn't published")

    // A published post edited: the website keeps what was published.
    {
      const id = await write(ada, text("Online"))
      const first = await lead.admin.publish({ id, revision: 1 })
      const before = await published(id)
      const day = now.toISOString()
      assert.deepEqual(first.publication, { online: true, at: day, firstAt: day, updatedAt: day, hasChanges: false })
      later(24)
      const edited = { ...text("Online"), bodyIt: "Aggiornato" }
      await ada.admin.saveDraft({ id, revision: 1, draft: edited })
      assert.deepEqual(await published(id), before)
      const changed = await ada.admin.get({ id })
      assert.deepEqual([changed.state, changed.publication?.hasChanges], ["changed", true])
      const waiting = await ada.admin.requestReview({ id, revision: 2 })
      assert.deepEqual([waiting.state, waiting.publication?.online], ["review", true])

      // Only a post that isn't online can be scheduled: this one changes at once, and keeps its dates.
      assert.equal(await reason(lead.admin.publish({ id, revision: 2, at: inHours(5) })), "ALREADY_ONLINE")
      const again = await lead.admin.publish({ id, revision: 2 })
      const dates = { at: day, firstAt: day, updatedAt: now.toISOString() }
      assert.deepEqual(again.publication, { online: true, hasChanges: false, ...dates })
      assert.equal((await published(id))?.bodyIt, "Aggiornato")
      const versions = await DB.select()
        .from(postVersions)
        .where(eq(postVersions.postId, id))
        .orderBy(asc(postVersions.id))
      assert.equal(versions.length, 2)
      assert.deepEqual(versions[0], before)

      // The answer was lost and the call comes again: nothing is published twice, unless the author's name changed.
      later(1)
      assert.deepEqual((await lead.admin.publish({ id, revision: 2 })).publication, again.publication)
      names.set("ada", "Ada Lovelace")
      await lead.admin.publish({ id, revision: 2 })
      assert.equal((await published(id))?.authorName, "Ada Lovelace")
      names.set("ada", "Nome ada")

      later(24)
      const offline = await lead.admin.unpublish({ id })
      assert.deepEqual([offline.state, offline.publication, offline.slug], ["draft", null, "online-in-italiano"])
      assert.equal(await reason(lead.admin.unpublish({ id })), "NOT_PUBLISHED")
      assert.equal((await ada.admin.get({ id })).draft.bodyIt, "Aggiornato")
      // It was online once: it is not its author's alone to delete, and its first date stays.
      assert.equal(await reason(ada.admin.delete({ id })), "NOT_ALLOWED")
      const at = inHours(10)
      const back = await lead.admin.publish({ id, revision: 2, at })
      assert.deepEqual(back.publication, { online: false, at, firstAt: day, updatedAt: at, hasChanges: false })
    }
    checked.push("editing a published post changes only its draft, and its first date never changes")

    // A schedule needs no job, and one that is cancelled leaves nothing.
    {
      const id = await write(ada, text("Programmato"))
      assert.equal(await reason(lead.admin.publish({ id, revision: 1, at: inHours(-1) })), "DATE_IN_PAST")
      const at = inHours(48)
      const scheduled = await lead.admin.publish({ id, revision: 1, at })
      assert.deepEqual([scheduled.state, scheduled.publication?.online], ["scheduled", false])
      assert.equal((await lead.admin.publish({ id, revision: 1, at })).state, "scheduled")
      assert.equal(
        (await DB.$count(postVersions, eq(postVersions.postId, id))) as number,
        1,
        "the same schedule again is the same version"
      )
      const moved = await lead.admin.publish({ id, revision: 1, at: inHours(24) })
      assert.equal(moved.publication?.firstAt, inHours(24))
      assert.equal(await reason(ada.admin.delete({ id })), "NOT_ALLOWED")
      const cancelled = await lead.admin.unpublish({ id })
      assert.deepEqual([cancelled.state, cancelled.publication], ["draft", null])
      // Nobody saw it: its address is the author's to change again, and the old one is free.
      await ada.admin.setSlug({ id, revision: 1, slug: "programmato-bis" })
      assert.equal(await DB.$count(postSlugs, eq(postSlugs.postId, id)), 0)
      await lead.admin.publish({ id, revision: 2, at: inHours(24) })
      later(25)
      const online = await ada.admin.get({ id })
      assert.deepEqual([online.state, online.publication?.online], ["published", true])
      assert.equal(online.publication?.updatedAt, online.publication?.at)
      assert.equal((await lead.admin.list({ state: "published" })).items.filter((p) => p.id === id).length, 1)
      await it.admin.delete({ id })

      // The date passes while a change waits for another one: the post was online, whatever the time when it was asked.
      for (const [name, act] of [
        ["Attesa", (id: string) => lead.admin.unpublish({ id })],
        ["Attesa cancellata", (id: string) => it.admin.delete({ id })],
      ] as const) {
        const id = await write(ada, text(name))
        const at = inHours(1)
        const { slug } = await lead.admin.publish({ id, revision: 1, at })
        let waiting: Promise<unknown> | undefined
        await DB.transaction(async (tx) => {
          await tx.select({ id: posts.id }).from(posts).where(eq(posts.id, id)).for("update")
          waiting = act(id)
          // Handled below: a failure while the lock is held must not end the process first.
          waiting.catch(() => undefined)
          const blocked = sql`select 1 from pg_stat_activity
            where datname = current_database() and wait_event_type = 'Lock' and query ilike '%web_posts%for update%'`
          const deadline = performance.now() + 5_000
          // Outside the transaction, where every read of pg_stat_activity repeats the first one.
          while (![...(await DB.execute(blocked))].length) {
            assert.ok(performance.now() < deadline, "the change never waited for the lock")
            await new Promise((resolve) => setTimeout(resolve, 20))
          }
          later(2)
        })
        await waiting
        const [row] = await DB.select({ first: posts.firstPublishedAt }).from(posts).where(eq(posts.id, id))
        if (row) {
          assert.equal(row.first?.toISOString(), at)
          await lead.admin.setSlug({ id, revision: 1, slug: "attesa-finita" })
        }
        const taker = await write(bruno, text("Altro"))
        assert.ok(slug)
        // It was online under this address, so neither a move nor a deletion frees it.
        assert.equal(await reason(bruno.admin.setSlug({ id: taker, revision: 1, slug })), "SLUG_TAKEN")
      }
    }
    checked.push("a scheduled post goes online by its date alone")

    // Addresses.
    {
      const id = await write(ada, text("Città Studi"))
      const other = await write(bruno, text("Città Studi"))
      assert.deepEqual(
        [(await ada.admin.get({ id })).slug, (await ada.admin.get({ id })).suggestedSlug],
        [null, "citta-studi-in-italiano"]
      )
      assert.equal((await lead.admin.publish({ id, revision: 1 })).slug, "citta-studi-in-italiano")
      assert.equal((await bruno.admin.get({ id: other })).suggestedSlug, "citta-studi-in-italiano-2")
      const move = (slug: string) => lead.admin.setSlug({ id, revision: 1, slug })
      assert.equal((await move("citta")).revision, 1)
      await move("citta-studi")
      // Former addresses lead to the post, and stay its own.
      const former = async () =>
        (await DB.select().from(postSlugs).where(eq(postSlugs.postId, id))).map((row) => row.slug).sort()
      assert.deepEqual(await former(), ["citta", "citta-studi-in-italiano"])
      const take = (slug: string) => bruno.admin.setSlug({ id: other, revision: 1, slug })
      for (const slug of ["citta", "citta-studi"]) assert.equal(await reason(take(slug)), "SLUG_TAKEN")
      for (const slug of ["anteprima", "Maiuscole", "123", "feed.xml"])
        assert.equal(await reason(take(slug)), "BAD_REQUEST", slug)
      assert.equal((await bruno.admin.get({ id: other })).suggestedSlug, "citta-studi-in-italiano-2")
      await move("citta")
      assert.deepEqual(await former(), ["citta-studi", "citta-studi-in-italiano"])
      // Not even once the post is gone.
      await it.admin.delete({ id })
      for (const slug of ["citta", "citta-studi"]) assert.equal(await reason(take(slug)), "SLUG_TAKEN")
      // A title that is the website's own page, or that has no letters.
      for (const [titleIt, slug] of [
        ["Anteprima", "anteprima-2"],
        ["2027", "post-2027"],
      ]) {
        const id = await write(ada, { ...text("x"), titleIt })
        assert.equal((await ada.admin.get({ id })).suggestedSlug, slug)
      }
      // Two at once: one gets it.
      const rivals = await Promise.all(["Uno", "Due"].map((name) => write(ada, text(name))))
      const race = await Promise.allSettled(rivals.map((id) => ada.admin.setSlug({ id, revision: 1, slug: "contesa" })))
      assert.deepEqual(race.map((result) => result.status).sort(), ["fulfilled", "rejected"])
      // Two published at once under the same title: both get one.
      const twins = await Promise.all([1, 2].map(() => write(ada, text("Gemelli"))))
      const slugs = await Promise.all(twins.map(async (id) => (await lead.admin.publish({ id, revision: 1 })).slug))
      assert.deepEqual(slugs.sort(), ["gemelli-in-italiano", "gemelli-in-italiano-2"])
    }
    checked.push("an address that was online is never given to another post")

    // Accounts.
    {
      const id = await write(as("anonimo", "admin:access", WRITE), text("Senza nome"))
      assert.equal((await lead.admin.get({ id })).author.name, null)
      assert.equal(await reason(lead.admin.publish({ id, revision: 1 })), "AUTHOR_WITHOUT_NAME")
      directory.up = false
      const down = await failure(lead.admin.publish({ id, revision: 1 }))
      assert.deepEqual([down.code, down.reason], ["SERVICE_UNAVAILABLE", "DIRECTORY_UNAVAILABLE"])
      directory.up = true

      const old = as("bruno-google", "admin:access", WRITE)
      const own = await write(old, text("Unito"))
      assert.equal(await reason(bruno.admin.get({ id: own })), "POST_NOT_FOUND")
      await DB.insert(SCHEMA.COMMON.mergedSubjects).values({ sub: "bruno-google", intoSub: "bruno", mergedAt: now })
      invalidateMergedSubjects()
      const post = await bruno.admin.get({ id: own })
      assert.deepEqual([post.mine, post.author], [true, { sub: "bruno", name: "Nome bruno" }])
      assert.ok((await bruno.admin.list({ limit: 100 })).items.some((item) => item.id === own))
      for (const author of ["bruno", "bruno-google"])
        assert.ok((await lead.admin.list({ author, limit: 100 })).items.some((item) => item.id === own))
      await bruno.admin.saveDraft({ id: own, revision: 1, draft: text("Dopo l'unione") })
      await lead.admin.publish({ id: own, revision: 2 })
      assert.equal((await published(own))?.authorName, "Nome bruno")
      assert.equal((await published(own))?.publishedBySub, "lead")
    }
    checked.push("a merged account keeps its posts, and one without a name publishes nothing")

    // Bodies.
    {
      const id = await write(ada, text("Markdown"))
      const own = await upload(ada, id)
      const other = await upload(ada, await write(ada, text("Un altro")))
      const save = (body: Partial<PostDraft>) =>
        ada.admin.saveDraft({ id, revision: 1, draft: { ...text("Markdown"), ...body } })
      const refused = await failure(
        save({
          bodyIt: "Testo\n\n<script>alert(1)</script>\n\n[qui](javascript:alert(1))",
          bodyEn: `# Title\n\n![x](https://example.org/x.png) ![y](image:${other.id}) ![z](image:${own.id})`,
        })
      )
      assert.deepEqual([refused.code, refused.reason], ["BAD_REQUEST", "INVALID_MARKDOWN"])
      assert.deepEqual(refused.issues, [
        { field: "bodyIt", problem: "RAW_HTML", line: 3 },
        { field: "bodyIt", problem: "LINK_ADDRESS", line: 5 },
        { field: "bodyEn", problem: "HEADING_LEVEL", line: 1 },
        { field: "bodyEn", problem: "IMAGE_ADDRESS", line: 3 },
        { field: "bodyEn", problem: "IMAGE_NOT_FOUND", line: 3 },
      ])
      assert.equal((await ada.admin.get({ id })).revision, 1)
      // Twenty for each body, whatever they are.
      const many = `![x](image:${other.id})\n\n`.repeat(21)
      const capped = await failure(save({ bodyIt: `# Uno\n\n${many}`, bodyEn: many }))
      const fields = capped.issues?.map((issue) => `${issue.field} ${issue.problem}`) ?? []
      assert.equal(fields[0], "bodyIt HEADING_LEVEL")
      assert.equal(fields.filter((field) => field === "bodyIt IMAGE_NOT_FOUND").length, 19)
      assert.equal(fields.filter((field) => field === "bodyEn IMAGE_NOT_FOUND").length, 20)
      assert.equal(fields.length, 40)
      await save({ bodyIt: `![Il cortile](image:${own.id})` })
      for (const draft of [
        { titleIt: "x".repeat(151) },
        { summaryEn: "x".repeat(401) },
        { bodyIt: "x".repeat(50_001) },
        { bodyIt: "a\u0000b" },
        { titleEn: "due\nrighe" },
      ])
        assert.equal(await reason(save(draft)), "BAD_REQUEST")
    }
    checked.push("raw HTML, other sites' images and unsafe links are refused, with their line")

    // Images.
    {
      await DB.delete(posts)
      storage.files.clear()
      const id = await write(ada, text("Foto"))
      const image = await upload(ada, id)
      assert.deepEqual(
        [image.width, image.height, image.copies.map((copy) => [copy.width, copy.height])],
        [
          700,
          350,
          [
            [640, 320],
            [700, 350],
          ],
        ]
      )
      assert.deepEqual([...storage.files.keys()].sort(), filesOf(image).sort())
      const [stored] = await DB.select().from(postImages)
      assert.deepEqual([stored.postId, stored.uploadedBySub, stored.createdAt], [id, "ada", now])

      // Refused without a file or a row left behind.
      const svg = new File(["<svg/>"], "a.svg", { type: "image/svg+xml" })
      assert.equal(await reason(upload(ada, id, svg)), "BAD_REQUEST")
      assert.equal(await reason(upload(ada, id, new File(["<svg/>"], "a.png", { type: "image/png" }))), "INVALID_IMAGE")
      storage.uploads = 0
      const limited = await failure(upload(ada, id))
      assert.deepEqual([limited.code, limited.reason], ["TOO_MANY_REQUESTS", "TOO_MANY_UPLOADS"])
      storage.uploads = Infinity
      storage.room = 2
      await assert.rejects(upload(ada, id), /storage is down/)
      storage.room = Infinity
      // The post is deleted while its image is being stored.
      const gone = await write(ada, text("Eliminato"))
      const store = images.store
      images.store = async (file) => {
        await DB.delete(posts).where(eq(posts.id, gone))
        return store(file)
      }
      assert.equal(await reason(upload(ada, gone)), "POST_NOT_FOUND")
      images.store = store
      assert.deepEqual([...storage.files.keys()].sort(), filesOf(image).sort())
      assert.equal(await DB.$count(postImages), 1)

      // A draft can be saved without alternative text, not published. Two images: a body in each language, one the cover.
      const cover = await upload(ada, id)
      const unused = await upload(ada, id)
      const draft = {
        ...text("Foto"),
        bodyIt: `Testo\n\n![](image:${image.id})\n\n![Il cortile](image&colon;${image.id} "Ieri")`,
        bodyEn: `![ ](image:${image.id})`,
        cover: { imageId: cover.id, altIt: "Aula", altEn: "" },
      }
      await ada.admin.saveDraft({ id, revision: 1, draft })
      const detail = await ada.admin.get({ id })
      assert.deepEqual(detail.images, [image, cover])
      assert.deepEqual(detail.missing, ["coverAltEn"])
      assert.deepEqual(detail.missingAlts, [
        { field: "bodyIt", line: 3 },
        { field: "bodyEn", line: 1 },
      ])
      const refused = await failure(lead.admin.publish({ id, revision: 2 }))
      assert.equal(refused.reason, "INCOMPLETE")
      assert.deepEqual(refused.issues, [
        { field: "coverAltEn", problem: "missing" },
        { field: "bodyIt", problem: "missingAlt", line: 3 },
        { field: "bodyEn", problem: "missingAlt", line: 1 },
      ])
      // Like the other problems, no more than 20 for each body.
      const many = { ...draft, bodyIt: `![](image:${image.id})\n\n`.repeat(30) }
      await ada.admin.saveDraft({ id, revision: 2, draft: many })
      const listed = (await ada.admin.get({ id })).missingAlts
      assert.deepEqual(
        [listed.length, listed[19], listed[20]],
        [21, { field: "bodyIt", line: 39 }, { field: "bodyEn", line: 1 }]
      )
      assert.equal((await failure(lead.admin.publish({ id, revision: 3 }))).issues?.length, 22)
      await ada.admin.saveDraft({ id, revision: 3, draft })
      const complete = {
        ...draft,
        bodyIt: `![Il cortile](image:${image.id})`,
        bodyEn: `![The courtyard](image:${image.id})`,
        cover: { ...draft.cover, altEn: "Classroom" },
      }
      await ada.admin.saveDraft({ id, revision: 4, draft: complete })
      await lead.admin.publish({ id, revision: 5 })
      assert.deepEqual((await published(id))?.imageIds.sort(), [image.id, cover.id].sort())
      // Removing one starts its days, so that the cleanup leaves time to undo; the others keep theirs.
      const unusedSince = async () =>
        (await DB.select().from(postImages).orderBy(asc(postImages.id))).map((row) => row.unusedSince.toISOString())
      const uploadedAt = inHours(0)
      later(24)
      // What only an older version shows isn't in the draft any more, but it is in that version.
      await ada.admin.saveDraft({ id, revision: 5, draft: text("Senza foto") })
      assert.deepEqual(await unusedSince(), [inHours(0), inHours(0), uploadedAt])
      assert.deepEqual((await ada.admin.get({ id })).images, [])
      assert.deepEqual((await published(id))?.imageIds.length, 2)

      // Deleting the post deletes every file, also of an image it never showed.
      assert.equal(storage.files.size, [image, cover, unused].flatMap(filesOf).length)
      await it.admin.delete({ id })
      assert.equal(storage.files.size, 0)
      assert.equal(await DB.$count(postImages), 0)
    }
    checked.push("images are stored in smaller copies, need alternative text to be published, and go with their post")

    // Tags.
    {
      const tag = await it.tags.create({ slug: "eventi", nameIt: "Eventi", nameEn: "Events" })
      const guides = await it.tags.create({ slug: "guide", nameIt: "Guide", nameEn: "Guides" })
      assert.equal(await reason(it.tags.create({ slug: "eventi", nameIt: "X", nameEn: "X" })), "TAG_SLUG_TAKEN")
      assert.equal(await reason(it.tags.update({ id: guides.id, slug: "eventi" })), "TAG_SLUG_TAKEN")
      assert.equal(await reason(it.tags.update({ id: 9999, nameIt: "X" })), "TAG_NOT_FOUND")
      const draft = { ...text("Etichette"), tagIds: [guides.id, tag.id] }
      const id = await write(ada, draft)
      // The order they are sent in changes nothing.
      assert.equal(
        (await ada.admin.saveDraft({ id, revision: 1, draft: { ...draft, tagIds: [tag.id, guides.id] } })).revision,
        1
      )
      assert.equal(
        await reason(ada.admin.saveDraft({ id, revision: 1, draft: { ...draft, tagIds: [9999] } })),
        "TAG_NOT_FOUND"
      )
      await lead.admin.publish({ id, revision: 1 })
      assert.deepEqual((await published(id))?.tagIds, [tag.id, guides.id])
      assert.deepEqual(
        (await lead.admin.list({ tagId: tag.id })).items.map((post) => [post.id, post.tags.map((t) => t.slug)]),
        [[id, ["eventi", "guide"]]]
      )
      assert.equal((await ada.tags.list()).find((t) => t.id === tag.id)?.posts, 1)
      assert.equal((await it.tags.update({ id: tag.id, nameEn: "What's on" })).nameEn, "What's on")
      await it.tags.delete({ id: tag.id })
      const after = await ada.admin.get({ id })
      assert.deepEqual([after.draft.tagIds, after.state], [[guides.id], "published"])
    }
    checked.push("tags are shared, renamed and deleted by those who manage the blog")

    // The list.
    {
      await DB.delete(posts)
      for (const name of ["Uno", "Due 100%", "Tre"]) {
        await write(ada, text(name))
        await DB.execute(sql`UPDATE web_posts SET updated_at = updated_at - interval '1 hour'`)
      }
      const titles = async (input: Parameters<typeof lead.admin.list>[0]) => {
        const { items, total } = await lead.admin.list(input)
        return [items.map((item) => item.titleIt.split(" ")[0]), total]
      }
      assert.deepEqual(await titles({}), [["Tre", "Due", "Uno"], 3])
      assert.deepEqual(await titles({ limit: 2, page: 2 }), [["Uno"], 3])
      assert.deepEqual(await titles({ limit: 2, page: 9 }), [[], 3])
      assert.deepEqual(await titles({ search: "UNO in eng" }), [["Uno"], 1])
      assert.deepEqual(await titles({ search: "100%" }), [["Due"], 1])
      assert.deepEqual(await titles({ search: "%" }), [["Due"], 1])
      const { items } = await lead.admin.list({})
      await ada.admin.requestReview({ id: items[1].id, revision: 1 })
      await lead.admin.publish({ id: items[2].id, revision: 1 })
      assert.deepEqual(await titles({ state: "review" }), [["Due"], 1])
      assert.deepEqual(await titles({ state: "published" }), [["Uno"], 1])
      assert.deepEqual(await titles({ state: "draft" }), [["Tre"], 1])
      assert.deepEqual(await titles({ state: "scheduled" }), [[], 0])
      assert.ok(items.every((item) => !("draft" in item) && !("bodyIt" in item)))
    }
    checked.push("the list filters, searches and pages")

    // The audit log: what happened to which post, never what it says.
    {
      const events = SCHEMA.COMMON.auditEvents
      await DB.delete(events)
      const id = randomUUID()
      const draft = { ...text("Registro"), bodyIt: "SEGRETO", bodyEn: "SECRET", summaryIt: "SEGRETO" }
      await ada.admin.create({ id })
      await ada.admin.create({ id })
      await ada.admin.saveDraft({ id, revision: 0, draft })
      const image = await upload(ada, id)
      await ada.admin.requestReview({ id, revision: 1 })
      await ada.admin.requestReview({ id, revision: 1 })
      await lead.admin.sendBack({ id, note: "SEGRETO" })
      const link = await ada.admin.createPreviewLink({ id })
      await lead.admin.revokePreviewLinks({ id })
      await lead.admin.revokePreviewLinks({ id })
      const at = inHours(2)
      await lead.admin.publish({ id, revision: 1, at })
      await reason(ada.admin.delete({ id }))
      await it.admin.delete({ id })
      const rows = await DB.select().from(events).orderBy(asc(events.id))
      assert.deepEqual(
        rows.map((row) => [row.action, row.outcome]),
        [
          ["admin.create", "success"],
          ["images.upload", "success"],
          ["admin.requestReview", "success"],
          ["admin.sendBack", "success"],
          ["admin.createPreviewLink", "success"],
          ["admin.revokePreviewLinks", "success"],
          ["admin.publish", "success"],
          ["admin.delete", "denied"],
          ["admin.delete", "success"],
        ]
      )
      const [uploaded] = rows.filter((row) => row.action === "images.upload")
      assert.deepEqual([uploaded.targetType, uploaded.targetId, uploaded.input], ["web.post", id, { id }])
      assert.deepEqual(uploaded.after, { imageId: image.id, width: 700, height: 350 })
      const [published] = rows.filter((row) => row.action === "admin.publish")
      assert.deepEqual([published.targetType, published.targetId], ["web.post", id])
      assert.equal(published.targetLabel, draft.titleIt)
      assert.deepEqual(published.input, { id, revision: 1, at })
      assert.deepEqual(published.after, {
        state: "scheduled",
        slug: "registro-in-italiano",
        revision: 1,
        publishedAt: at,
        firstPublishedAt: at,
      })
      assert.doesNotMatch(JSON.stringify(rows), /SEGRETO|SECRET/)
      const [made] = rows.filter((row) => row.action === "admin.createPreviewLink")
      assert.deepEqual([made.targetId, made.input, made.after], [id, { id }, { expiresAt: link.expiresAt }])
      const token = link.url.split("/").at(-1) ?? ""
      for (const secret of [token, createHash("sha256").update(token).digest("hex")])
        assert.ok(!JSON.stringify(rows).includes(secret))
      // The schedule was never reached: its address is free.
      assert.equal(await DB.$count(postSlugs, and(eq(postSlugs.slug, "registro-in-italiano"))), 0)
    }
    checked.push("the audit log names the post and keeps none of its texts")

    console.log(JSON.stringify({ checked }))
  } finally {
    await DB.$client.close()
  }
})
