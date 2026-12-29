import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import type { PolinetccClient } from "@/polinetcc"
import type { Viewer } from "@/posts/service"
import { withMigrationDatabase } from "./fixtures/migration-postgres"

const checked: string[] = []
const HOUR = 60 * 60 * 1000
const SITE = "https://www.example.org"

await withMigrationDatabase("post_short_links", async (db) => {
  const { sql } = db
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
    const { createMemoryPolinetcc } = await import("@/polinetcc/memory")
    const { PolinetccError } = await import("@/polinetcc/types")
    const { createPostsService } = await import("@/posts/service")
    const { createPostShortLinks } = await import("@/posts/short-links")

    let now = Date.parse("2026-12-29T10:00:00.000Z")
    const shortener = createMemoryPolinetcc({ publicUrl: "https://short.example", namespace: "b" })
    const errors: string[] = []
    const logger = { info() {}, warn() {}, error: (_: unknown, message?: string) => void errors.push(`${message}`) }
    const links = createPostShortLinks({ client: shortener, db: DB, websiteUrl: `${SITE}/`, logger, now: () => now })
    const serviceWith = (shortLinks: typeof links) =>
      createPostsService({
        db: DB,
        accounts: {
          resolve: async (sub) => sub,
          former: async () => [],
          name: async (sub) => sub,
          currentName: async (sub) => sub,
        },
        images: {
          reserve: async () => true,
          store: async () => assert.fail("no images here"),
          remove: async () => {},
        },
        website: SITE,
        shortLinks,
        now: () => new Date(now),
      })
    const service = serviceWith(links)
    const viewer: Viewer = { sub: "it", write: true, publish: true, manage: true }

    /** A complete draft, whose address is its name. */
    async function write(name: string) {
      const id = randomUUID()
      await service.create(viewer, id)
      await service.saveDraft(viewer, {
        id,
        revision: 0,
        draft: {
          titleIt: name,
          titleEn: `${name} in English`,
          summaryIt: "Un riassunto",
          summaryEn: "A summary",
          bodyIt: "Un testo",
          bodyEn: "A text",
          tagIds: [],
          cover: null,
        },
      })
      return id
    }
    const publish = async (id: string, at?: string) =>
      (await service.publish(viewer, { id, revision: (await service.get(viewer, id)).revision, at })).post
    const setSlug = async (id: string, slug: string) =>
      service.setSlug(viewer, { id, revision: (await service.get(viewer, id)).revision, slug })
    const inHours = (hours: number) => new Date(now + hours * HOUR).toISOString()

    type Codes = { it: string; en: string }
    const codesOf = async (id: string): Promise<Codes | null> => {
      const rows = await sql`SELECT language, code FROM web_post_short_links WHERE post_id = ${id}`
      const codeIn = (language: string) => rows.find((row: { language: string }) => row.language === language)?.code
      return rows.length ? { it: codeIn("it"), en: codeIn("en") } : null
    }
    const givenCodes = async (id: string) => (await codesOf(id)) ?? assert.fail("the post has no codes")
    const at = (codes: Codes, slug: string) =>
      [
        { code: codes.it, url: `${SITE}/blog/${slug}`, tags: ["it"] },
        { code: codes.en, url: `${SITE}/en/blog/${slug}`, tags: ["en"] },
      ].sort((a, b) => (a.code < b.code ? -1 : 1))
    const shown = async (id: string) => {
      const { shortUrlIt, shortUrlEn } = await service.get(viewer, id)
      return [shortUrlIt, shortUrlEn]
    }
    const urls = (codes: Codes) => [`https://short.example/b/${codes.it}`, `https://short.example/b/${codes.en}`]
    async function until(done: () => Promise<boolean>, what: string) {
      for (const start = Date.now(); !(await done()); await Bun.sleep(10))
        assert.ok(Date.now() - start < 10_000, `${what} never happened`)
    }
    const NOTHING = { pushed: 0, removed: 0, pending: 0, error: null }
    /** Pushes whatever the pushes that the changes started haven't, after those already running. */
    const settle = async () => {
      const run = await links.pushPending()
      assert.deepEqual([run?.pending, run?.error], [0, null])
    }
    const failing = async (): Promise<never> => {
      throw new PolinetccError("unavailable", { operation: "test", status: 503, attempts: 3, detail: "down" })
    }
    const original = { ...shortener }
    const down = () => {
      Object.assign(shortener, { sync: failing, remove: failing, list: failing })
      return () => Object.assign(shortener, original)
    }

    const first = await write("primo")
    let restore = down()
    const post = await publish(first)
    assert.deepEqual([post.state, post.shortLinksEnabled], ["published", true])
    assert.deepEqual([post.shortUrlIt, post.shortUrlEn], [null, null])
    assert.ok((await links.pushScheduled())?.error instanceof PolinetccError)
    assert.deepEqual(await shown(first), [null, null])
    assert.equal((await links.pushScheduled())?.pending, 2)
    restore()
    assert.deepEqual(await links.pushScheduled(), { ...NOTHING, pushed: 2 })
    const codes = await givenCodes(first)
    for (const code of Object.values(codes)) assert.match(code, /^[2-9A-HJKMNP-Z]{5}$/)
    assert.deepEqual(await original.list(), at(codes, "primo"))
    assert.deepEqual(await shown(first), urls(codes))
    const online = await service.public.get("primo")
    assert.deepEqual([online.shortUrlIt, online.shortUrlEn], urls(codes))
    const [listed] = (await service.list(viewer, { page: 1, limit: 10 })).items
    assert.deepEqual([listed.shortUrlIt, listed.shortUrlEn], urls(codes))
    checked.push("publishing succeeds with the shortener down, and the job then gives each language its link")

    const second = await write("secondo")
    await publish(second)
    await until(async () => (await shown(second))[0] !== null, "the push of the publication")
    await setSlug(first, "primo-nuovo")
    await until(
      async () => (await original.list()).some(({ url }) => url.endsWith("primo-nuovo")),
      "the push of the slug"
    )
    await settle()
    assert.deepEqual(await givenCodes(first), codes)
    assert.deepEqual(
      (await original.list()).filter(({ code }) => Object.values(codes).includes(code)),
      at(codes, "primo-nuovo")
    )
    checked.push("publishing and changing the address push by themselves, and the codes stay")

    // While a push waits for the shortener, the address changes again and the other post is deleted.
    let release = () => {}
    const released = new Promise<void>((resolve) => {
      release = resolve
    })
    let asked = () => {}
    const waiting = new Promise<void>((resolve) => {
      asked = resolve
    })
    shortener.sync = async (...input) => {
      asked()
      await released
      return original.sync(...input)
    }
    await setSlug(first, "primo-a")
    await waiting
    // Its link still works meanwhile: it leads to the old address, which redirects.
    assert.deepEqual(await shown(first), urls(codes))
    await setSlug(first, "primo-b")
    await setSlug(second, "secondo-a")
    await service.remove(viewer, second)
    // Another process waits for its turn, or the older push could overtake it.
    let overtook = false
    const other = createPostShortLinks({
      client: {
        ...original,
        sync: async (...input) => {
          overtook = true
          return original.sync(...input)
        },
      },
      db: DB,
      websiteUrl: SITE,
      logger,
      now: () => now,
    })
    const otherRun = other.pushPending()
    await until(async () => {
      const [{ n }] = await sql`SELECT count(*)::int AS n FROM pg_locks JOIN pg_stat_activity USING (pid)
        WHERE datname = current_database() AND locktype = 'advisory' AND NOT granted`
      return n > 0
    }, "the wait of the other process")
    assert.equal(overtook, false)
    release()
    assert.equal((await otherRun)?.error, null)
    Object.assign(shortener, original)
    await settle()
    assert.deepEqual(await original.list(), at(codes, "primo-b"))
    checked.push("a slow shortener holds up no change, and pushes never overtake each other, across processes too")

    // Two processes at once give each post one code per language.
    const many = await Promise.all(["uno", "due", "tre"].map(write))
    const silent = serviceWith({ ...links, changed: () => {} })
    for (const id of many) await silent.publish(viewer, { id, revision: 1 })
    const runs = await Promise.all([links.pushPending(), other.pushPending()])
    assert.deepEqual(runs.map((run) => run?.pushed).sort(), [0, 6])
    assert.equal((await original.list()).length, 8)
    for (const id of many) await service.remove(viewer, id)
    await settle()
    assert.deepEqual(await original.list(), at(codes, "primo-b"))
    checked.push("two processes at once push each link once")

    const scheduled = await write("programmato")
    await publish(scheduled, inHours(2))
    await setSlug(scheduled, "programmato-dopo")
    await links.pushScheduled()
    await links.syncAll()
    assert.deepEqual(await original.list(), at(codes, "primo-b"))
    assert.equal(await codesOf(scheduled), null)
    const cancelled = await write("annullato")
    await publish(cancelled, inHours(1))
    await service.unpublish(viewer, cancelled)
    now += 2 * HOUR
    assert.deepEqual(await links.pushScheduled(), { ...NOTHING, pushed: 2 })
    const scheduledCodes = await givenCodes(scheduled)
    assert.deepEqual(await shown(scheduled), urls(scheduledCodes))
    assert.equal(await codesOf(cancelled), null)
    const byCode = (a: { code: string }, b: { code: string }) => (a.code < b.code ? -1 : 1)
    const both = () => [...at(codes, "primo-b"), ...at(scheduledCodes, "programmato-dopo")].sort(byCode)
    assert.deepEqual(await original.list(), both())
    checked.push("a scheduled post's address reaches the shortener only once its date has come")

    // Offline, even at another address or scheduled again, the links stay as they were, also overnight.
    await service.unpublish(viewer, first)
    await setSlug(first, "primo-segreto")
    await publish(first, inHours(3))
    await links.pushScheduled()
    assert.deepEqual(await links.syncAll(), NOTHING)
    assert.deepEqual(await original.list(), both())
    assert.deepEqual(await shown(first), urls(codes))
    await service.unpublish(viewer, first)
    await publish(first)
    await settle()
    assert.deepEqual(await givenCodes(first), codes)
    const all = () => [...at(codes, "primo-segreto"), ...at(scheduledCodes, "programmato-dopo")].sort(byCode)
    assert.deepEqual(await original.list(), all())
    checked.push("an unpublished post keeps its links, and they follow it when it comes back")

    // Taken offline before the shortener ever had its links, or could say so.
    const hasty = await write("frettoloso")
    restore = down()
    await publish(hasty)
    assert.ok((await links.pushPending())?.error)
    await service.unpublish(viewer, hasty)
    await links.pushPending()
    restore()
    const sync = shortener.sync
    shortener.sync = async () => assert.fail("an offline post was sent")
    assert.deepEqual(await links.pushPending(), { ...NOTHING, removed: 2 })
    shortener.sync = sync
    assert.deepEqual(await original.list(), all())
    assert.deepEqual(await shown(hasty), [null, null])
    const hastyCodes = await givenCodes(hasty)
    restore = down()
    await publish(hasty)
    await links.pushPending()
    assert.deepEqual(await shown(hasty), [null, null])
    restore()
    await links.pushPending()
    assert.deepEqual(await shown(hasty), urls(hastyCodes))
    checked.push("a post unpublished before it had its links gets them only when it is back online")

    // Deleting never waits for the shortener, and never leaves a link behind.
    restore = down()
    await service.remove(viewer, hasty)
    assert.ok((await links.pushPending())?.error)
    assert.equal((await links.pushPending())?.pending, 2)
    restore()
    assert.equal((await original.list()).length, 6)
    assert.deepEqual(await links.pushScheduled(), { ...NOTHING, removed: 2 })
    assert.deepEqual(await original.list(), all())
    // The shortener takes the write, but the answer is lost.
    await setSlug(first, "primo-perso")
    await settle()
    shortener.sync = async (...input) => {
      await original.sync(...input)
      return failing()
    }
    await setSlug(first, "primo-ancora")
    assert.ok((await links.pushPending())?.error)
    await setSlug(first, "primo-perso")
    Object.assign(shortener, original)
    await links.pushPending()
    await setSlug(first, "primo-segreto")
    await settle()
    assert.deepEqual(await original.list(), all())
    checked.push(
      "a post deleted with the shortener down loses its links once it is back, and no lost answer is trusted"
    )

    // The draws give codes already given: to a post, in the other language, and to a deleted post.
    const draws = [codes.it, scheduledCodes.en, hastyCodes.it, "AAAAA", "AAAAA", hastyCodes.en, "BBBBB"]
    const unlucky = createPostShortLinks({
      client: shortener,
      db: DB,
      websiteUrl: SITE,
      logger,
      now: () => now,
      drawCode: () => draws.shift() ?? assert.fail("no more draws"),
    })
    const third = await write("terzo")
    await serviceWith({ ...links, changed: () => {} }).publish(viewer, { id: third, revision: 1 })
    assert.equal((await unlucky.pushPending())?.pushed, 2)
    assert.deepEqual(await givenCodes(third), { it: "AAAAA", en: "BBBBB" })
    // Not even to a post created again with the id of a deleted one.
    await service.remove(viewer, third)
    await service.create(viewer, third)
    await settle()
    assert.equal(await codesOf(third), null)
    assert.deepEqual(await original.list(), all())
    checked.push("a code is never given twice, not even across languages or after its post is deleted")

    // Whatever somebody changed on the shortener by hand; and a database that lost its newest posts.
    await original.upsert(codes.it, "https://example.org/wrong", [])
    await original.remove(codes.en)
    await original.upsert("BY-HAND", "https://example.org/", [])
    assert.deepEqual(await links.syncAll(), { ...NOTHING, pushed: 2, removed: 1 })
    assert.deepEqual(await original.list(), all())
    assert.deepEqual(errors, [])
    for (let n = 0; n < 11; n++) await original.upsert(`NEWER${n}`, `${SITE}/blog/${n}`, ["it"])
    await links.syncAll()
    assert.equal((await original.list()).length, 15)
    assert.equal(errors.length, 1)
    assert.match(errors[0], /^\[posts\] short links: .*none of them was deleted$/)
    checked.push("the nightly run repairs the shortener, and deletes nothing when the database has lost posts")

    // Deleting a post while the sync writes the same codes: neither waits for the other for good.
    const crowd = await Promise.all(Array.from({ length: 12 }, (_, n) => write(`folla ${n}`)))
    for (const id of crowd) await service.publish(viewer, { id, revision: 1 })
    await links.pushPending()
    const churn = links.syncAll()
    await Promise.all(crowd.map((id) => service.remove(viewer, id)))
    assert.equal((await churn)?.error, null)
    await links.pushPending()
    assert.equal((await original.list()).length, 15)
    checked.push("posts are deleted while the sync runs")

    const off = createPostShortLinks({ client: null, db: DB, websiteUrl: SITE, logger })
    const without = serviceWith(off)
    const quiet = await write("senza")
    assert.equal((await without.publish(viewer, { id: quiet, revision: 1 })).post.shortLinksEnabled, false)
    const { shortUrlIt, shortUrlEn } = await without.get(viewer, first)
    assert.deepEqual([shortUrlIt, shortUrlEn], [null, null])
    assert.deepEqual([await off.pushScheduled(), await off.syncAll()], [null, null])
    // Once it is on, the first run finds every post. With no post left, only the codes given here are removed.
    assert.equal((await links.pushPending())?.pushed, 2)
    const namespace: PolinetccClient = createMemoryPolinetcc({ links: await original.list() })
    await sql`DELETE FROM web_posts`
    const emptied = createPostShortLinks({ client: namespace, db: DB, websiteUrl: SITE, logger, now: () => now })
    for (let n = 0; n < 10; n++) await namespace.remove(`NEWER${n}`)
    assert.equal((await emptied.syncAll())?.pending, 0)
    assert.deepEqual(
      (await namespace.list()).map(({ code }) => code),
      ["NEWER10"]
    )
    checked.push("it does nothing while off, catches up once on, and never empties the namespace")
  } finally {
    await DB.$client.close()
  }
})
console.log(JSON.stringify({ checked }))
