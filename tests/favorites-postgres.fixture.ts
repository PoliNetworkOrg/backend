import assert from "node:assert/strict"
import { SQL } from "bun"
import type { Context } from "@/trpc"
import { migratedDb } from "./fixtures/migrated-db"

// A disposable database on the integration server, with the fixed test credentials used in CI. Synthetic data only.
const config = { hostname: "127.0.0.1", port: Number(process.env.SEED_TEST_DB_PORT), username: "seed_test" }
const password = "seed_test"
const database = `favorites_test_${process.pid}`
const admin = new SQL({ ...config, password, database: "postgres" })
await admin.unsafe(`CREATE DATABASE ${database}`)
const checked: string[] = []
let closeBackend: (() => Promise<void>) | undefined
try {
  Object.assign(process.env, {
    NODE_ENV: "test",
    DB_HOST: config.hostname,
    DB_PORT: String(config.port),
    DB_USER: config.username,
    DB_PASS: password,
    DB_NAME: database,
    ENCRYPTION_KEY: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
    LOG_LEVEL: "silent",
  })
  const { DB, SCHEMA } = await migratedDb()
  closeBackend = () => DB.$client.close()
  const { appRouter } = await import("@/routers")
  const { MAX_FAVORITES } = await import("@/favorites/contract")
  const { applyAccountMerge } = await import("@/idp/account-merge")

  /** An account holding no permission at all: favorites need none. */
  const as = (sub: string) =>
    appRouter.createCaller({
      auth: {
        kind: "token",
        actor: { kind: "user", sub, client: "admin", telegramId: null },
        scopes: new Set(["backend:admin"]),
      },
      access: null,
    } satisfies Context).me.favorites
  const star = (sub: string, section: string) => as(sub).set({ section, favorite: true })

  assert.deepEqual(await as("ada").list(), { sections: [] })
  await star("ada", "telegram/users")
  await star("ada", "people/soci")
  assert.deepEqual(await star("ada", "audit/audit-log"), {
    sections: ["telegram/users", "people/soci", "audit/audit-log"],
  })
  assert.deepEqual(await as("ada").list(), { sections: ["telegram/users", "people/soci", "audit/audit-log"] })
  checked.push("an account without permissions stars sections, listed in the order it added them")

  assert.deepEqual(await star("ada", "telegram/users"), {
    sections: ["telegram/users", "people/soci", "audit/audit-log"],
  })
  assert.deepEqual(await as("ada").set({ section: "people/soci", favorite: false }), {
    sections: ["telegram/users", "audit/audit-log"],
  })
  assert.deepEqual(await as("ada").set({ section: "people/soci", favorite: false }), {
    sections: ["telegram/users", "audit/audit-log"],
  })
  await Promise.all([star("ada", "web/faqs"), star("ada", "web/faqs")])
  assert.deepEqual(await as("ada").list(), { sections: ["telegram/users", "audit/audit-log", "web/faqs"] })
  checked.push("asking twice, or from two devices at once, changes nothing more")

  assert.deepEqual(await as("bob").list(), { sections: [] })
  await star("bob", "telegram/groups")
  assert.deepEqual(await as("ada").list(), { sections: ["telegram/users", "audit/audit-log", "web/faqs"] })
  checked.push("each account has its own")

  for (const section of ["telegram", "telegram/users/1", "Telegram/Users", "/dashboard/telegram", "", "a/ b"])
    await assert.rejects(star("ada", section), { code: "BAD_REQUEST" }, section)
  const full = Array.from({ length: MAX_FAVORITES }, (_, i) => ({ sub: "full", section: `web/page-${i}` }))
  await DB.insert(SCHEMA.COMMON.dashboardFavorites).values(full)
  await assert.rejects(star("full", "web/one-more"), { code: "BAD_REQUEST" })
  assert.equal((await star("full", "web/page-0")).sections.length, MAX_FAVORITES)
  checked.push("only names of sections are kept, up to a maximum")

  // Bob's account becomes part of Ada's, who had starred one of his two sections already.
  await star("bob", "web/faqs")
  const summary = await applyAccountMerge({ jti: "merge-1", from: "bob", into: "ada" })
  assert.equal(summary?.favorites, 2)
  const merged = ["telegram/users", "audit/audit-log", "web/faqs", "telegram/groups"]
  assert.deepEqual(await as("ada").list(), { sections: merged })
  // His session still open somewhere reads and changes the account he became.
  assert.deepEqual(await as("bob").list(), { sections: merged })
  assert.deepEqual(await as("bob").set({ section: "telegram/groups", favorite: false }), {
    sections: ["telegram/users", "audit/audit-log", "web/faqs"],
  })
  assert.deepEqual(await star("bob", "esign/inbox"), {
    sections: ["telegram/users", "audit/audit-log", "web/faqs", "esign/inbox"],
  })
  const rows = await DB.select().from(SCHEMA.COMMON.dashboardFavorites)
  assert.equal(rows.filter((row) => row.sub === "bob").length, 0)
  checked.push("favorites follow an account merged into another, whose sections stay once")

  const events = await DB.select().from(SCHEMA.COMMON.auditEvents)
  assert.deepEqual(
    events.map((event) => event.action),
    ["people.accountMerged"]
  )
  checked.push("the audit log leaves them out")

  console.log(JSON.stringify({ checked }))
} finally {
  await closeBackend?.()
  await admin.unsafe(`DROP DATABASE ${database} WITH (FORCE)`)
  await admin.close()
}
