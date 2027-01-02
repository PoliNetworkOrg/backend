import assert from "node:assert/strict"
import type { RegenerateAnswer } from "@/groups/invite-links"
import type { Context } from "@/trpc"
import type { RegenerateGroupLinks } from "@/websocket/telegram"
import { withMigrationDatabase } from "./fixtures/migration-postgres"

const checked: string[] = []

await withMigrationDatabase("group_invite_links", async (db) => {
  const { sql } = db
  await db.migrateAll()
  await sql`INSERT INTO tg_groups (telegram_id, title, link)
    SELECT -n, 'Group ' || n, 'https://t.me/+old' || n FROM generate_series(1, 30) n`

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
    const { appRouter } = await import("@/routers")
    const bot = appRouter.createCaller({
      auth: { kind: "token", actor: { kind: "service", client: "bot" }, scopes: new Set([SCOPE.tgGroupsSync]) },
    } satisfies Context).tg.groups
    const userWith = (permissions: string[]) =>
      appRouter.createCaller({
        auth: {
          kind: "token",
          actor: { kind: "user", sub: "usr_1", client: "admin", telegramId: null },
          scopes: new Set([SCOPE.admin]),
        },
        access: {
          has: (_sub, permission) => permissions.includes(permission),
          current: () => null,
          subjectBySub: () => undefined,
          subjectByTelegramId: () => undefined,
          status: () => ({ lastSyncAt: 1, fresh: true, generation: 1, subjects: 1 }),
        },
      } satisfies Context).tg.groups
    const user = userWith(["admin:access", "tg:groups:manage"])

    const asked: RegenerateGroupLinks[] = []
    let answer: (data: RegenerateGroupLinks) => Promise<RegenerateAnswer>
    registerTelegram({
      regenerateGroupLinks: async (data: RegenerateGroupLinks) => {
        asked.push(data)
        return answer(data)
      },
    } as Partial<Parameters<typeof registerTelegram>[0]> as Parameters<typeof registerTelegram>[0])

    type Event = { action: string; id: string | null; label: string | null; outcome: string; error: string | null }
    const events = async (): Promise<Event[]> => {
      // Events are written after the call answers.
      await Bun.sleep(100)
      const rows = await sql`SELECT action, target_id AS id, target_label AS label, outcome, error
        FROM common_audit_events WHERE actor_kind = 'user' ORDER BY common_audit_events.id`
      await sql`DELETE FROM common_audit_events`
      return rows.map((row: Event) => ({ ...row }))
    }
    const linkOf = async (id: number) => (await sql`SELECT link FROM tg_groups WHERE telegram_id = ${id}`)[0]?.link

    answer = async ({ telegramIds }) => {
      await bot.create(
        telegramIds.map((id) => ({ telegramId: id, title: `Group ${-id}`, link: `https://t.me/+new${-id}` }))
      )
      return {
        error: null,
        results: telegramIds.map((telegramId) => ({ telegramId, status: "regenerated", reason: null })),
      }
    }
    assert.deepEqual(await user.regenerateLinks({ telegramIds: [-1] }), {
      error: null,
      groups: [{ telegramId: -1, status: "regenerated", reason: null }],
    })
    assert.equal(await linkOf(-1), "https://t.me/+new1")
    assert.deepEqual(asked.pop(), {
      telegramIds: [-1],
      performer: { sub: "usr_1", telegramId: null, displayName: "usr_1" },
    })
    assert.deepEqual(await events(), [
      {
        action: "tg.groups.regenerateLinks",
        id: null,
        label: "1 replaced",
        outcome: "success",
        error: null,
      },
      { action: "tg.groups.regenerateLink", id: "-1", label: "Group 1", outcome: "success", error: null },
    ])
    checked.push("one group gets its new link, which the bot saves during the call")

    // In another order, without one of the groups, and with one nobody asked about.
    answer = async () => ({
      error: null,
      results: [
        { telegramId: -3, status: "refused", reason: "not enough rights" },
        { telegramId: -2, status: "regenerated", reason: null },
        { telegramId: -9, status: "regenerated", reason: null },
        { telegramId: -7, status: "unsaved", reason: null },
      ],
    })
    assert.deepEqual(await user.regenerateLinks({ telegramIds: [-2, -3, -4, -999, -7] }), {
      error: null,
      groups: [
        { telegramId: -2, status: "regenerated", reason: null },
        { telegramId: -3, status: "refused", reason: "not enough rights" },
        { telegramId: -4, status: "unknown", reason: null },
        { telegramId: -999, status: "not_found", reason: null },
        { telegramId: -7, status: "unsaved", reason: null },
      ],
    })
    assert.deepEqual(asked.pop()?.telegramIds, [-2, -3, -4, -7])
    const rows = await events()
    assert.deepEqual(
      rows.map(({ id, outcome, error }) => [id, outcome, error]),
      [
        [null, "success", null],
        ["-2", "success", null],
        ["-3", "failure", "refused: not enough rights"],
        ["-4", "failure", "unknown"],
        ["-999", "failure", "not_found"],
        ["-7", "failure", "unsaved"],
      ]
    )
    assert.equal(rows[0].label, "1 replaced, 1 replaced but not saved yet, 1 unknown, 2 not replaced")
    checked.push("every group asked gets a result, in order, and an event of its own")

    answer = async () => ({ error: null, results: "nonsense" })
    assert.deepEqual((await user.regenerateLinks({ telegramIds: [-5] })).groups, [
      { telegramId: -5, status: "unknown", reason: null },
    ])
    asked.length = 0
    assert.equal((await user.regenerateLinks({ telegramIds: [-999] })).groups[0].status, "not_found")
    assert.equal(asked.length, 0)
    await events()
    checked.push("an answer that makes no sense is unknown, and the bot isn't asked about unknown groups")

    for (const error of ["offline", "timeout"] as const) {
      answer = async () => ({ error, results: null })
      assert.deepEqual(await user.regenerateLinks({ telegramIds: [-6, -8, -999] }), { error, groups: [] })
      const action = "tg.groups.regenerateLink"
      assert.deepEqual(await events(), [
        { action: "tg.groups.regenerateLinks", id: null, label: "3 groups", outcome: "failure", error },
        { action, id: "-6", label: "Group 6", outcome: "failure", error },
        { action, id: "-8", label: "Group 8", outcome: "failure", error },
        { action, id: "-999", label: null, outcome: "failure", error: "not_found" },
      ])
    }
    checked.push("a bot that is offline or doesn't answer is a failure in the history of every group")

    asked.length = 0
    await assert.rejects(user.regenerateLinks({ telegramIds: [] }))
    await assert.rejects(user.regenerateLinks({ telegramIds: [-1, -1] }))
    await assert.rejects(user.regenerateLinks({ telegramIds: Array.from({ length: 26 }, (_, n) => -n - 1) }))
    checked.push("no groups, the same one twice or more than 25 are refused")

    await assert.rejects(userWith(["admin:access"]).regenerateLinks({ telegramIds: [-1] }), { code: "FORBIDDEN" })
    assert.equal(asked.length, 0)
    checked.push("it needs tg:groups:manage")
  } finally {
    await DB.$client.close()
  }
})
console.log(JSON.stringify({ checked }))
