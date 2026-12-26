import assert from "node:assert/strict"
import type { PolinetccClient } from "@/polinetcc"
import type { Context } from "@/trpc"
import { withMigrationDatabase } from "./fixtures/migration-postgres"

const checked: string[] = []
const HOUR = 60 * 60 * 1000

await withMigrationDatabase("group_short_links", async (db) => {
  const { sql } = db
  await db.migrateAll()
  // Groups from before the sync: hidden ones, one without an invite, and columns that hold something else.
  await sql`INSERT INTO tg_groups (telegram_id, title, link, hide)
    SELECT -n, 'Group ' || n, 'https://t.me/+' || n, n % 10 = 0 FROM generate_series(1, 1200) n`
  await sql`INSERT INTO wa_groups (title, link) SELECT 'WA ' || n, 'https://chat.whatsapp.com/' || n FROM generate_series(1, 50) n`
  await sql`INSERT INTO tg_groups (telegram_id, title, link) VALUES (-5001, 'No invite', NULL),
    (-5002, 'Elsewhere', 'https://example.com/t.me/+x'), (-5003, 'Look-alike', 'https://t.me.example.com/+x'),
    (-5004, 'User info', 'https://t.me@example.com/+x'), (-5005, 'Script', 'javascript:alert(1)'),
    (-5006, 'Bare', 'https://t.me/')`

  Object.assign(process.env, {
    // Where the shortener is the in-memory one without any setting: the routers below use it.
    NODE_ENV: "development",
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
    const { polinetcc } = await import("@/polinetcc")
    const { PolinetccError } = await import("@/polinetcc/types")
    const { createMemoryPolinetcc } = await import("@/polinetcc/memory")
    const { createShortLinkSync, shortLinks } = await import("@/groups/short-links")
    const { SCOPE } = await import("@/idp/policies")
    const { registerTelegram } = await import("@/websocket/registry")
    const { appRouter } = await import("@/routers")
    assert.ok(polinetcc)
    const shortener = polinetcc

    const bot = appRouter.createCaller({
      auth: { kind: "token", actor: { kind: "service", client: "bot" }, scopes: new Set([SCOPE.tgGroupsSync]) },
    } satisfies Context).tg.groups
    const user = appRouter.createCaller({
      auth: {
        kind: "token",
        actor: { kind: "user", sub: "usr_1", client: "admin", telegramId: "900" },
        scopes: new Set([SCOPE.admin]),
      },
      access: {
        has: () => true,
        current: () => null,
        subjectBySub: () => undefined,
        subjectByTelegramId: () => undefined,
        status: () => ({ lastSyncAt: 1, fresh: true, generation: 1, subjects: 1 }),
      },
    } satisfies Context)
    registerTelegram({ leaveChat: async () => true } as Partial<Parameters<typeof registerTelegram>[0]> as Parameters<
      typeof registerTelegram
    >[0])

    /** What the shortener must have: read from the groups alone, not from the sync's own state. */
    const expected = async () =>
      (
        await sql`SELECT code, link AS url, type FROM groups_view
          WHERE link LIKE 'https://t.me/+%' OR link LIKE 'https://chat.whatsapp.com/%' ORDER BY code COLLATE "C"`
      ).map(({ code, url, type }: { code: string; url: string; type: string }) => ({ code, url, tags: [type] }))
    const assertInStep = async () => assert.deepEqual(await shortener.list(), await expected())
    const codeOf = async (type: "tg" | "wa", id: number): Promise<string> =>
      (await sql`SELECT code FROM groups_view WHERE type = ${type} AND telegram_id = ${id}`)[0]?.code
    const urlOf = async (code: string) => (await shortener.list()).find((link) => link.code === code)?.url
    /** Waits for the push that a mutation started. */
    const pushed = async () => {
      for (const start = Date.now(); (await shortLinks.status()).pending > 0; await Bun.sleep(10))
        assert.ok(Date.now() - start < 10_000, "the links are still pending")
    }
    const down = () => {
      const { sync, remove, list } = shortener
      const fail = async () => {
        throw new PolinetccError("unavailable", { operation: "test", status: 503, attempts: 3, detail: "down" })
      }
      Object.assign(shortener, { sync: fail, remove: fail, list: fail })
      return () => Object.assign(shortener, { sync, remove, list })
    }

    assert.deepEqual(await user.groups.shortLinks.status(), { enabled: true, pending: 1250, lastSyncedAt: null })
    assert.deepEqual(await shortLinks.pushScheduled(), { pushed: 1250, removed: 0, pending: 0, error: null })
    await assertInStep()
    assert.deepEqual(await shortLinks.pushScheduled(), { pushed: 0, removed: 0, pending: 0, error: null })
    const synced = await user.groups.shortLinks.status()
    assert.equal(synced.pending, 0)
    assert.ok(synced.lastSyncedAt instanceof Date && Math.abs(Date.now() - synced.lastSyncedAt.getTime()) < 60_000)
    checked.push("the first run pushes every invite link, hidden groups' too, and nothing that is not one")

    const regenerate = async (prefix: string) => {
      const ids = Array.from({ length: 1200 }, (_, i) => i + 1)
      for (let start = 0; start < ids.length; start += 400)
        await bot.create(
          ids
            .slice(start, start + 400)
            .map((n) => ({ telegramId: -n, title: `Group ${n}`, link: `https://t.me/+${prefix}${n}` }))
        )
    }
    await regenerate("a")
    await pushed()
    await assertInStep()
    assert.equal(await urlOf(await codeOf("tg", -7)), "https://t.me/+a7")
    checked.push("regenerating every invite link moves every short link by itself")

    const [gone, left, moved] = [await codeOf("tg", -1), await codeOf("tg", -2), await codeOf("tg", -3)]
    await bot.delete({ telegramId: -1 })
    assert.deepEqual(await user.tg.groups.leaveChat({ chatId: -2 }), { error: null })
    await bot.create([{ telegramId: -10003, title: "Supergroup", link: "https://t.me/+a3" }])
    const added = await user.wa.groups.add({ title: "New", link: "https://chat.whatsapp.com/new" })
    const wa = await codeOf("wa", added.id)
    await user.wa.groups.modify({ id: added.id, title: "New", link: "https://chat.whatsapp.com/newer" })
    await pushed()
    await assertInStep()
    assert.deepEqual(
      [await urlOf(gone), await urlOf(left), await urlOf(moved), await urlOf(wa)],
      [undefined, undefined, "https://t.me/+a3", "https://chat.whatsapp.com/newer"]
    )
    await user.wa.groups.delete({ id: added.id })
    await sql`UPDATE tg_groups SET link = NULL WHERE telegram_id = -4`
    await shortLinks.pushScheduled()
    await assertInStep()
    checked.push("each mutation is followed, and a group deleted or without an invite has no short link")

    const restore = down()
    await regenerate("b")
    assert.equal(await bot.delete({ telegramId: -5 }), true)
    const offline = await user.wa.groups.add({ title: "Offline", link: "https://chat.whatsapp.com/offline" })
    await user.wa.groups.modify({ id: offline.id, title: "Offline", link: "https://chat.whatsapp.com/offline2" })
    assert.equal(await user.wa.groups.delete({ id: offline.id }), true)
    const failed = await shortLinks.pushScheduled()
    assert.ok(failed?.error instanceof PolinetccError)
    // The 1,200 of the regeneration, which put back the groups deleted above, and the one deleted now. The group added
    // and deleted meanwhile counts too if a push had tried to send it.
    assert.ok([1200, 1201].includes(failed.pending), `${failed.pending} pending`)
    assert.equal((await user.groups.shortLinks.status()).pending, failed.pending)
    restore()
    const recovered = await shortLinks.pushScheduled()
    assert.deepEqual([recovered?.pending, recovered?.error], [0, null])
    await assertInStep()
    checked.push("with the shortener down every mutation succeeds, and the next run after it catches up")

    // A run stopped halfway keeps what it has done.
    await regenerate("c")
    await pushed()
    const { sync } = shortener
    let calls = 0
    await sql`UPDATE tg_groups SET link = link || 'x' WHERE telegram_id BETWEEN -1200 AND -1`
    shortener.sync = async (...input) => {
      if (++calls === 2)
        throw new PolinetccError("rejected", { operation: "test", status: 403, attempts: 1, detail: "" })
      return sync(...input)
    }
    const partial = await shortLinks.pushPending()
    assert.equal(partial?.pushed, 500)
    assert.equal(partial.pending, 700)
    shortener.sync = sync
    await shortLinks.pushPending()
    await assertInStep()
    checked.push("a run that fails halfway is continued, not repeated")

    // While a push waits for the shortener, the same groups can change and be deleted, and nothing old is left behind.
    const [changing, deleting] = [await codeOf("tg", -10), await codeOf("tg", -11)]
    let release: () => void = () => {}
    const released = new Promise<void>((resolve) => {
      release = resolve
    })
    let asked: () => void = () => {}
    const waiting = new Promise<void>((resolve) => {
      asked = resolve
    })
    shortener.sync = async (...input) => {
      asked()
      await released
      return sync(...input)
    }
    await bot.create([
      { telegramId: -10, title: "Changing", link: "https://t.me/+d1" },
      { telegramId: -11, title: "Deleting", link: "https://t.me/+d2" },
    ])
    await waiting
    await bot.create([{ telegramId: -10, title: "Changing", link: "https://t.me/+d3" }])
    assert.equal(await bot.delete({ telegramId: -11 }), true)
    // Another process waits for its turn, or it could be overtaken by the older push.
    let overtook = false
    const other = createShortLinkSync({
      client: {
        ...shortener,
        sync: async (...input) => {
          overtook = true
          return sync(...input)
        },
      },
    }).pushPending()
    for (const start = Date.now(); ; await Bun.sleep(20)) {
      assert.equal(overtook, false)
      const [found] = await sql`SELECT count(*)::int AS n FROM pg_locks JOIN pg_stat_activity USING (pid)
        WHERE datname = current_database() AND locktype = 'advisory' AND NOT granted`
      if (found.n > 0) break
      assert.ok(Date.now() - start < 10_000, "the other process never waited for its turn")
    }
    release()
    await other
    await pushed()
    shortener.sync = sync
    assert.deepEqual([await urlOf(changing), await urlOf(deleting)], ["https://t.me/+d3", undefined])
    await assertInStep()
    checked.push("a slow shortener holds up no mutation, and pushes never overtake each other")

    // Whatever somebody changed on the shortener by hand.
    await shortener.upsert(changing, "https://t.me/+wrong", ["tg"])
    await shortener.upsert("STRANGER", "https://t.me/+stranger", [])
    await shortener.remove(await codeOf("tg", -12))
    await sql`DELETE FROM tg_groups WHERE telegram_id = -13`
    assert.deepEqual(await shortLinks.syncAll(), { pushed: 2, removed: 2, pending: 0, error: null })
    await assertInStep()
    assert.deepEqual(await shortLinks.syncAll(), { pushed: 0, removed: 0, pending: 0, error: null })
    checked.push("the nightly run repairs the shortener and removes what is not a group's")

    // The shortener takes a write, but the answer is lost: only the next run can tell what it has.
    const lost = async (method: "sync" | "remove", change: () => Promise<unknown>, back: () => Promise<unknown>) => {
      const original = shortener[method]
      await change()
      Object.assign(shortener, {
        [method]: async (...input: Parameters<typeof original>) => {
          await (original as (...input: unknown[]) => Promise<unknown>)(...input)
          throw new PolinetccError("unavailable", { operation: "test", status: null, attempts: 3, detail: "timed out" })
        },
      })
      assert.ok((await shortLinks.pushPending())?.error)
      Object.assign(shortener, { [method]: original })
      await back()
      assert.notDeepEqual(await shortener.list(), await expected())
      assert.equal((await shortLinks.pushPending())?.pending, 0)
      await assertInStep()
    }
    const setLink = (link: string | null) => () => sql`UPDATE tg_groups SET link = ${link} WHERE telegram_id = -14`
    const [{ link: before }] = await sql`SELECT link FROM tg_groups WHERE telegram_id = -14`
    await lost("sync", setLink("https://t.me/+lost"), setLink(before))
    await lost("remove", setLink(null), setLink(before))
    checked.push("a link put back after a write whose answer was lost is pushed again")

    // A database restored from an old backup lacks the newest groups: their links and clicks must survive the night.
    const strangers = Array.from({ length: 11 }, (_, n) => ({
      code: `NEWER${n}`,
      url: `https://t.me/+newer${n}`,
      tags: ["tg"],
    }))
    const wider: PolinetccClient = createMemoryPolinetcc({ links: [...(await shortener.list()), ...strangers] })
    const refusals: unknown[] = []
    const restored = createShortLinkSync({
      client: wider,
      logger: { info: () => {}, warn: () => {}, error: (fields: unknown) => refusals.push(fields) },
    })
    await sql`UPDATE tg_groups SET link = NULL WHERE telegram_id = -15`
    await sql`UPDATE tg_groups SET link = 'https://t.me/+night' WHERE telegram_id = -16`
    assert.deepEqual(await restored.syncAll(), { pushed: 1, removed: 1, pending: 0, error: null })
    assert.equal(refusals.length, 1)
    const isStranger = ({ code }: { code: string }) => code.startsWith("NEWER")
    assert.equal((await wider.list()).filter(isStranger).length, 11)
    assert.deepEqual(
      (await wider.list()).filter((link) => !isStranger(link)),
      await expected()
    )
    // Up to ten are what somebody added by hand.
    await wider.remove(strangers[0].code)
    assert.deepEqual(await restored.syncAll(), { pushed: 0, removed: 10, pending: 0, error: null })
    assert.equal(refusals.length, 1)
    await shortLinks.syncAll()
    await assertInStep()
    checked.push("the nightly run deletes no links when the shortener has many that the database never had")

    const errors: string[] = []
    let clock = 0
    const watched = createShortLinkSync({
      client: shortener,
      now: () => clock,
      logger: {
        info: () => {},
        warn: () => {},
        error: (_fields: unknown, message?: string) => errors.push(`${message}`),
      },
    })
    const recover = down()
    await sql`UPDATE tg_groups SET link = 'https://t.me/+late' WHERE telegram_id = -10`
    const alerts: number[] = []
    for (const at of [0, 0.9, 1.1, 1.5, 2.2]) {
      clock = at * HOUR
      await watched.pushScheduled()
      alerts.push(errors.length)
    }
    assert.deepEqual(alerts, [0, 0, 1, 1, 2])
    assert.match(errors[0], /out of date for more than an hour/)
    // A shutdown during a run is no error: the next process goes on with it.
    const interrupted = await watched.pushPending(AbortSignal.abort())
    assert.equal((interrupted?.error as Error).name, "AbortError")
    assert.equal(errors.length, 2)
    recover()
    clock = 4 * HOUR
    assert.equal((await watched.pushScheduled())?.pending, 0)
    assert.equal(errors.length, 2)
    checked.push("links pending for more than an hour are an error in the log, once an hour, until they are pushed")

    const calledOff = createShortLinkSync({ client: null })
    await sql`UPDATE tg_groups SET link = 'https://t.me/+off' WHERE telegram_id = -10`
    calledOff.changed()
    assert.deepEqual([await calledOff.pushScheduled(), await calledOff.syncAll()], [null, null])
    const off = await calledOff.status()
    assert.deepEqual([off.enabled, off.pending], [false, 0])
    // Without any group left, a full sync removes the codes it knows and empties nothing else.
    const namespace: PolinetccClient = createMemoryPolinetcc({ links: await shortener.list() })
    await namespace.upsert("STRANGER", "https://t.me/+stranger", [])
    // The code of a group deleted long ago, put back by hand.
    assert.equal(
      (await sql`SELECT synced_target FROM common_group_join_links WHERE code = ${wa}`)[0].synced_target,
      null
    )
    await namespace.upsert(wa, "https://t.me/+stranger", [])
    await sql`DELETE FROM tg_groups`
    await sql`DELETE FROM wa_groups`
    const emptied = await createShortLinkSync({ client: namespace }).syncAll()
    assert.deepEqual([emptied?.pending, emptied?.error], [0, null])
    assert.deepEqual(
      (await namespace.list()).map((link) => link.code),
      ["STRANGER"]
    )
    checked.push("it does nothing while off, and never empties the namespace")
  } finally {
    await DB.$client.close()
  }
})
console.log(JSON.stringify({ checked }))
