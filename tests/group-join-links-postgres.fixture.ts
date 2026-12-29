import assert from "node:assert/strict"
import type { Context } from "@/trpc"
import { withMigrationDatabase } from "./fixtures/migration-postgres"

const MIGRATION = "0087_group_join_links"
const CODE = /^[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{6}$/
const checked: string[] = []

type Row = { code: string; platform: "tg" | "wa"; id: number; removed: boolean; link: string | null }

await withMigrationDatabase("group_join_links", async (db) => {
  const { sql } = db
  await db.migrateBefore(MIGRATION)
  // The same id on both platforms, and groups without a link.
  await sql`INSERT INTO tg_groups (telegram_id, title, link)
    SELECT n, 'Group ' || n, CASE WHEN n > 10 THEN 'https://t.me/+' || n END FROM generate_series(1, 500) n`
  await sql`INSERT INTO wa_groups (title, link) SELECT 'WA ' || n, 'https://chat.whatsapp.com/' || n FROM generate_series(1, 50) n`
  await db.migrateAll()

  const rows = async (): Promise<Row[]> =>
    await sql`SELECT code, platform, group_id::int AS id, removed_at IS NOT NULL AS removed, removed_link AS link
      FROM common_group_join_links ORDER BY platform, group_id`
  const codeOf = async (platform: "tg" | "wa", id: number) =>
    (await rows()).find((row) => row.platform === platform && row.id === id && !row.removed)?.code
  const codeInView = async (platform: "tg" | "wa", id: number) => {
    const found = await sql`SELECT code FROM groups_view WHERE type = ${platform} AND telegram_id = ${id}`
    assert.equal(found.length, 1)
    return found[0].code
  }
  /** Every group has one code, no code is shared, and no other code is marked as in use. */
  const assertComplete = async () => {
    const [found] =
      await sql`SELECT count(*)::int AS groups, count(code)::int AS coded, count(DISTINCT code)::int AS codes,
      (SELECT count(*)::int FROM common_group_join_links WHERE removed_at IS NULL) AS used FROM groups_view`
    assert.deepEqual(found, { groups: found.groups, coded: found.groups, codes: found.groups, used: found.groups })
    return found.groups as number
  }

  assert.equal(await assertComplete(), 550)
  const backfilled = await rows()
  assert.ok(backfilled.every((row) => CODE.test(row.code)))
  assert.notEqual(await codeInView("tg", 1), await codeInView("wa", 1))
  const [again] = await sql`SELECT common_group_join_links_backfill() AS assigned`
  assert.equal(again.assigned, 0)
  assert.deepEqual(await rows(), backfilled)
  await sql`DELETE FROM common_group_join_links WHERE platform = 'wa' AND group_id <= 3`
  const [missing] = await sql`SELECT common_group_join_links_backfill() AS assigned`
  assert.equal(missing.assigned, 3)
  await assertComplete()
  checked.push("the migration gives every existing group one code, and a second backfill changes nothing")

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
    const { SCOPE } = await import("@/idp/policies")
    const { registerTelegram } = await import("@/websocket/registry")
    const { createTRPCRouter } = await import("@/trpc")
    const { tgRouter } = await import("@/routers/tg")
    const { waRouter } = await import("@/routers/wa")
    const { search } = await import("@/routers/groups/search")
    const router = createTRPCRouter({ tg: tgRouter, wa: waRouter, search })
    const bot = router.createCaller({
      auth: { kind: "token", actor: { kind: "service", client: "bot" }, scopes: new Set([SCOPE.tgGroupsSync]) },
    } satisfies Context).tg.groups
    const user = router.createCaller({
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

    await bot.create([{ telegramId: -1, title: "Analisi", link: "https://t.me/+a1" }])
    const analisi = await codeInView("tg", -1)
    assert.match(analisi, CODE)
    await bot.create([{ telegramId: -1, title: "Analisi 1", link: "https://t.me/+a2" }])
    assert.equal(await codeInView("tg", -1), analisi)
    const added = await user.wa.groups.add({ title: "Fisica", link: "https://chat.whatsapp.com/f1" })
    const fisica = await codeInView("wa", added.id)
    assert.match(fisica, CODE)
    await user.wa.groups.modify({ id: added.id, title: "Fisica", link: "https://chat.whatsapp.com/f2" })
    assert.equal(await codeInView("wa", added.id), fisica)
    checked.push("a new group gets a code, and another title or invite link keeps it")

    // Two chats migrate in one call, next to a new group.
    await bot.create([{ telegramId: -2, title: "Chimica", link: "https://t.me/+c1" }])
    const chimica = await codeInView("tg", -2)
    const before = (await rows()).length
    await bot.create([
      { telegramId: -1001, title: "Analisi 1", link: "https://t.me/+a2" },
      { telegramId: -1002, title: "Chimica", link: "https://t.me/+c1" },
      { telegramId: -1003, title: "Nuovo", link: "https://t.me/+n1" },
    ])
    assert.deepEqual([await codeInView("tg", -1001), await codeInView("tg", -1002)], [analisi, chimica])
    assert.equal(await codeOf("tg", -1), undefined)
    assert.equal((await rows()).length, before + 1)
    await assertComplete()
    checked.push("a chat that migrates to a supergroup keeps its code")

    // An id that has a code already takes over another group's link: both codes are permanent, so it keeps its own.
    const nuovo = await codeInView("tg", -1003)
    await bot.create([{ telegramId: -1003, title: "Nuovo", link: "https://t.me/+c1" }])
    assert.equal(await codeInView("tg", -1003), nuovo)
    const chimicaRow = (await rows()).find((row) => row.code === chimica)
    assert.deepEqual([chimicaRow?.id, chimicaRow?.removed], [-1002, true])
    checked.push("a group with a code keeps it when it takes the link of another")

    assert.equal(await bot.delete({ telegramId: -1001 }), true)
    const deleted = (await rows()).find((row) => row.code === analisi)
    assert.deepEqual([deleted?.id, deleted?.removed, deleted?.link], [-1001, true, "t.me/+a2"])
    await bot.create([{ telegramId: -1001, title: "Analisi 1", link: "https://t.me/+a3" }])
    assert.equal(await codeInView("tg", -1001), analisi)
    assert.deepEqual(await user.tg.groups.leaveChat({ chatId: -1001 }), { error: null })
    assert.equal(await codeOf("tg", -1001), undefined)
    await bot.create([{ telegramId: -1001, title: "Analisi 1", link: "https://t.me/+a4" }])
    assert.equal(await codeInView("tg", -1001), analisi)
    checked.push("a Telegram group that comes back has the code it had, even with another link")

    // A WhatsApp group added again has a new id: its invite link tells that it is the same one.
    await user.wa.groups.delete({ id: added.id })
    const other = await user.wa.groups.add({ title: "Fisica", link: "https://chat.whatsapp.com/f3" })
    assert.notEqual(await codeInView("wa", other.id), fisica)
    const back = await user.wa.groups.add({ title: "Fisica", link: "https://chat.whatsapp.com/f2" })
    assert.notEqual(back.id, added.id)
    assert.equal(await codeInView("wa", back.id), fisica)
    // The same invite, written in the other ways that WhatsApp and people share it; the invite code itself is exact.
    let last = back.id
    for (const link of [
      "https://chat.whatsapp.com/f2?mode=ems_copy_t",
      "https://chat.whatsapp.com/f2/#x",
      "http://Chat.WhatsApp.com/f2",
    ]) {
      await user.wa.groups.delete({ id: last })
      last = (await user.wa.groups.add({ title: "Fisica", link })).id
      assert.equal(await codeInView("wa", last), fisica)
    }
    await user.wa.groups.delete({ id: last })
    const cased = await user.wa.groups.add({ title: "Fisica", link: "https://chat.whatsapp.com/F2" })
    assert.notEqual(await codeInView("wa", cased.id), fisica)

    // Two groups added at the same time with that invite: one takes the code, the other waits and gets a new one.
    let second: Promise<unknown> = Promise.resolve()
    await sql.begin(async (tx) => {
      await tx`INSERT INTO wa_groups (title, link) VALUES ('Uno', 'https://chat.whatsapp.com/f2')`
      second = sql`INSERT INTO wa_groups (title, link) VALUES ('Due', 'https://chat.whatsapp.com/f2?x')`.execute()
      for (let waiting = 0; waiting === 0; ) {
        await Bun.sleep(20)
        const [found] = await sql`SELECT count(*)::int AS n FROM pg_stat_activity
          WHERE datname = current_database() AND wait_event_type = 'Lock'`
        waiting = found.n
      }
    })
    await second
    const [uno] = await sql`SELECT code FROM groups_view WHERE title = 'Uno'`
    assert.equal(uno.code, fisica)
    await assertComplete()
    checked.push("a WhatsApp group added again with its link has the code it had, one with another link does not")

    // The shortener is off here, so the dashboard's reads have no URL to put the code in.
    const byId = await user.search.getById({ telegramId: -1001 })
    assert.deepEqual(byId, {
      id: -1001,
      title: "Analisi 1",
      link: "https://t.me/+a4",
      hide: false,
      type: "tg",
      joinUrl: null,
    })
    assert.deepEqual(await user.search.getByInviteLink({ inviteLink: "https://t.me/+a4" }), byId)
    checked.push("no read returns the code while the shortener is off")

    // The short URL's state follows the code, so the next sync pushes the new link, or removes the short URL.
    await sql`UPDATE common_group_join_links SET synced_target = 'https://t.me/+a4', synced_at = now() WHERE code = ${analisi}`
    await bot.delete({ telegramId: -1001 })
    await bot.create([{ telegramId: -2001, title: "Analisi 1", link: "https://t.me/+a4" }])
    const [synced] = await sql`SELECT group_id::int AS id, synced_target, synced_at IS NOT NULL AS dated
      FROM common_group_join_links WHERE code = ${analisi}`
    assert.deepEqual(synced, { id: -2001, synced_target: "https://t.me/+a4", dated: true })
    checked.push("a code keeps what was last pushed to the shortener")

    await assert.rejects(
      sql.begin(async (tx) => {
        await tx`DELETE FROM tg_groups WHERE telegram_id = -2001`
        throw new Error("rolled back")
      }),
      /rolled back/
    )
    assert.equal(await codeInView("tg", -2001), analisi)
    checked.push("a deletion that rolls back leaves the code in use")
  } finally {
    await DB.$client.close()
  }

  // Codes drawn from a list whose first ones are taken: by a Telegram group, and by a deleted one.
  const all = await rows()
  const used = all.find((row) => row.platform === "tg" && !row.removed)?.code
  const retired = all.find((row) => row.removed)?.code
  assert.ok(used && retired)
  await sql.unsafe(`CREATE SEQUENCE draws;
    CREATE OR REPLACE FUNCTION public.common_group_join_links_random_code() RETURNS varchar LANGUAGE sql VOLATILE
      AS $$ SELECT (ARRAY['${used}', '${retired}', '${used}', 'ZZZZZ2'])[nextval('draws')] $$`)
  const [{ id }] = await sql`INSERT INTO wa_groups (title) VALUES ('Collisione') RETURNING group_id::int AS id`
  assert.equal(await codeInView("wa", id), "ZZZZZ2")
  await assertComplete()
  assert.equal((await rows()).length, all.length + 1)
  await assert.rejects(
    sql`INSERT INTO common_group_join_links (code, platform, group_id) VALUES (${used}, 'wa', 99999)`
  )
  await assert.rejects(
    sql`INSERT INTO common_group_join_links (code, platform, group_id) VALUES ('ABC0I1', 'wa', 99999)`
  )
  checked.push("a code already taken, on either platform or by a deleted group, is drawn again")
})
console.log(JSON.stringify({ checked }))
