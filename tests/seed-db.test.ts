import { execFile } from "node:child_process"
import { promisify } from "node:util"
import { beforeAll, beforeEach, describe, expect, it } from "vitest"

const exec = promisify(execFile)
const testPort = process.env.SEED_TEST_DB_PORT
const seedEnv = {
  PATH: process.env.PATH,
  NODE_ENV: "test",
  DB_HOST: "127.0.0.1",
  DB_PORT: testPort,
  DB_USER: "seed_test",
  DB_PASS: "seed_test",
  DB_NAME: "seed_review_test",
  ENCRYPTION_KEY: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
}

/** Runs the production CLI against the disposable integration database. */
async function seed(force = false) {
  return exec("bun", ["scripts/seed-db.ts", ...(force ? ["--force"] : [])], { env: seedEnv })
}

/** Uses a Bun subprocess so Vitest can query PostgreSQL with the production SQL driver. */
async function query(sql: string): Promise<Record<string, unknown>[]> {
  const { stdout } = await exec(
    "bun",
    [
      "-e",
      `import { SQL } from "bun";
      const db = new SQL({ hostname: process.env.DB_HOST, port: Number(process.env.DB_PORT),
        username: process.env.DB_USER, password: process.env.DB_PASS, database: process.env.DB_NAME });
      console.log(JSON.stringify(await db.unsafe(process.argv[1])));
      await db.close();`,
      sql,
    ],
    { env: seedEnv }
  )
  return JSON.parse(stdout)
}

// The port opts into a disposable PostgreSQL database with the fixed test credentials above.
describe.skipIf(!testPort)("database seed", () => {
  // Only the schema has to exist: every test truncates the tables first. The pre-deploy migration applies it, with
  // the same DB_* variables only.
  beforeAll(async () => {
    await exec("bun", ["--no-env-file", "src/db/deploy.ts"], { env: seedEnv })
  }, 60_000)

  beforeEach(async () => {
    // As a replica, so that the trigger keeping the association event history append-only lets it be emptied too.
    await query(`DO $$ DECLARE tables text; BEGIN
      PERFORM set_config('session_replication_role', 'replica', true);
      SELECT string_agg(quote_ident(tablename), ', ') INTO tables FROM pg_tables WHERE schemaname = 'public';
      EXECUTE 'TRUNCATE ' || tables || ' RESTART IDENTITY CASCADE';
    END $$`)
  })

  it("seeds missing groups and messages without granting privileges to retained users", async () => {
    await query(`INSERT INTO tg_users (user_id, first_name, is_bot) VALUES (100000001, 'retained', false)`)

    await seed()

    expect(await query("SELECT user_id, first_name FROM tg_users")).toEqual([
      { user_id: "100000001", first_name: "retained" },
    ])
    expect(await query("SELECT count(*)::int AS count FROM tg_groups")).toEqual([{ count: 1006 }])
    expect(await query("SELECT DISTINCT author_id FROM tg_messages")).toEqual([{ author_id: "100000001" }])
    expect(await query("SELECT count(*)::int AS count FROM tg_messages")).toEqual([{ count: 30 }])
    expect(await query("SELECT * FROM tg_grants")).toEqual([])
    // Made-up clicks, on complete days only.
    expect(
      await query(`SELECT count(DISTINCT group_id) > 900 AS spread, min(clicks) AS least,
        max(day) = (now() AT TIME ZONE 'Europe/Rome')::date - 1 AS complete FROM common_group_signals_daily`)
    ).toEqual([{ spread: true, least: 1, complete: true }])
    expect(await query("SELECT DISTINCT target_id FROM tg_audit_log")).toEqual([{ target_id: "100000001" }])
  }, 30_000)

  it("seeds project resources with IdP authors after the legacy permission table was removed", async () => {
    await seed()
    const resources = await query(`SELECT r.kind, r.url, r.created_by_sub, p.title
      FROM web_project_resources r JOIN web_projects p ON p.id = r.project_id
      ORDER BY r."order", r.id`)
    expect(resources).toHaveLength(8)
    expect(resources.every((row) => typeof row.created_by_sub === "string" && row.created_by_sub.length > 0)).toBe(true)
    expect(resources.slice(0, 3).map((row) => row.kind)).toEqual(["android", "ios", "source"])
    await seed()
    expect(await query("SELECT count(*)::int AS count FROM web_project_resources")).toEqual([{ count: 8 }])
    await query("DELETE FROM web_projects")
    expect(await query("SELECT count(*)::int AS count FROM web_project_resources")).toEqual([{ count: 0 }])
  }, 30_000)

  it("uses retained groups for messages", async () => {
    await query(`INSERT INTO tg_groups (telegram_id, title) VALUES (-1000000000001, 'retained')`)

    await seed()

    expect(await query("SELECT title FROM tg_groups WHERE telegram_id = -1000000000001")).toEqual([
      { title: "retained" },
    ])
    expect(await query("SELECT count(*)::int AS count FROM tg_groups")).toEqual([{ count: 7 }])
    expect(await query("SELECT DISTINCT chat_id FROM tg_messages")).toEqual([{ chat_id: "-1000000000001" }])
  }, 30_000)

  it("fills empty users and groups while preserving existing messages", async () => {
    await query(`INSERT INTO tg_messages (chat_id, message_id, author_id, timestamp, message)
      VALUES (-42, 1, 42, now(), 'retained')`)

    await seed()

    expect(await query("SELECT chat_id, message_id, author_id, message FROM tg_messages")).toEqual([
      { chat_id: "-42", message_id: "1", author_id: "42", message: "retained" },
    ])
    expect(await query("SELECT count(*)::int AS count FROM tg_users")).toEqual([{ count: 2000 }])
    expect(await query("SELECT count(*)::int AS count FROM tg_groups")).toEqual([{ count: 1006 }])
  }, 30_000)

  it("does not add grants when Telegram activity already exists", async () => {
    await query(`INSERT INTO tg_users (user_id, first_name, is_bot) VALUES (100000001, 'retained', false);
      INSERT INTO tg_groups (telegram_id, title) VALUES (-1000000000001, 'retained');
      INSERT INTO tg_messages (chat_id, message_id, author_id, timestamp, message)
        VALUES (-1000000000001, 1, 100000001, now(), 'retained')`)

    await seed()

    expect(await query("SELECT * FROM tg_grants")).toEqual([])
    expect(await query("SELECT count(*)::int AS count FROM tg_messages")).toEqual([{ count: 1 }])
  }, 30_000)

  it.each([false, true])("reconciles FAQ categories with a matching category present: %s", async (matching) => {
    await query(`INSERT INTO web_faq_categories (title_it, title_en, created_by_sub)
      VALUES ('Custom', 'Custom', 'retained')`)
    if (matching) {
      await query(`INSERT INTO web_faq_categories (title_it, title_en, created_by_sub)
        VALUES ('Gruppi', 'Existing groups', 'retained')`)
    }

    await seed()

    expect(await query("SELECT count(*)::int AS count FROM web_faqs")).toEqual([{ count: 9 }])
    expect(await query("SELECT count(*)::int AS count FROM web_faq_categories")).toEqual([{ count: 5 }])
    expect(await query("SELECT title_en FROM web_faq_categories WHERE title_it = 'Custom'")).toEqual([
      { title_en: "Custom" },
    ])
    if (matching) {
      expect(await query("SELECT title_en FROM web_faq_categories WHERE title_it = 'Gruppi'")).toEqual([
        { title_en: "Existing groups" },
      ])
      expect(await query("SELECT count(*)::int AS count FROM web_faqs WHERE category_id = 2")).toEqual([{ count: 3 }])
    }
  }, 30_000)

  it("restores the unlisted category on a free slug, and --force survives a sample moved into it", async () => {
    // A listed category already uses the preferred slug, and there is no unlisted category
    await query(`INSERT INTO web_document_categories (slug, title, description, created_by_sub)
      VALUES ('non-pubblicati', 'Listed', '', 'someone')`)

    await seed()

    expect(
      await query("SELECT slug, listed FROM web_document_categories WHERE slug LIKE 'non-pubblicati%' ORDER BY id")
    ).toEqual([
      { slug: "non-pubblicati", listed: true },
      { slug: "non-pubblicati-2", listed: false },
    ])
    // A listed category made the first run skip the samples: a forced one adds them, keeping the unlisted category
    await seed(true)
    const sampleCategory = async () =>
      query(`SELECT c.listed FROM web_documents d JOIN web_document_categories c ON c.id = d.category_id
        WHERE d.slug = 'esempio-regolamento'`)
    expect(await sampleCategory()).toEqual([{ listed: true }])
    // An editor moves a sample document into the unlisted category; a forced reseed still completes
    await query(`UPDATE web_documents SET category_id = (SELECT id FROM web_document_categories WHERE NOT listed)
      WHERE slug = 'esempio-regolamento'`)
    expect(await sampleCategory()).toEqual([{ listed: false }])
    await seed(true)

    expect(
      await query(`SELECT c.listed FROM web_documents d JOIN web_document_categories c ON c.id = d.category_id
        WHERE d.slug = 'esempio-regolamento'`)
    ).toEqual([{ listed: true }])
    expect(await query("SELECT count(*)::int AS count FROM web_document_categories WHERE NOT listed")).toEqual([
      { count: 1 },
    ])
  }, 30_000)

  it("keeps the blog's tags and reserved addresses without --force, even with no posts left", async () => {
    await query(`INSERT INTO web_post_tags (slug, name_it, name_en, created_by_sub)
        VALUES ('sessione', 'Sessione', 'Exams', 'someone');
      INSERT INTO web_post_slugs (slug) VALUES ('articolo-eliminato')`)
    const tags = async () => query("SELECT slug FROM web_post_tags ORDER BY slug")
    const reserved = async () => query("SELECT slug FROM web_post_slugs WHERE slug = 'articolo-eliminato'")
    const posts = async () => query("SELECT count(*)::int AS count FROM web_posts")

    await seed()

    expect(await tags()).toEqual([{ slug: "sessione" }])
    expect(await reserved()).toEqual([{ slug: "articolo-eliminato" }])
    expect(await posts()).toEqual([{ count: 0 }])

    await seed(true)

    expect(await tags()).toEqual([{ slug: "eventi" }, { slug: "guide" }])
    expect(await reserved()).toEqual([])
    expect(await posts()).toEqual([{ count: 4 }])
  }, 30_000)

  it("preserves samples on reruns and replaces populated sample tables with --force", async () => {
    await seed()
    const counts = async () =>
      query(`SELECT 'users' AS name, count(*)::int AS count FROM tg_users
        UNION ALL SELECT 'messages', count(*)::int FROM tg_messages
        UNION ALL SELECT 'faqs', count(*)::int FROM web_faqs
        UNION ALL SELECT 'acknowledgements', count(*)::int FROM web_acknowledgement_credits
        UNION ALL SELECT 'document_versions', count(*)::int FROM web_document_versions
        UNION ALL SELECT 'grants', count(*)::int FROM tg_grants
        UNION ALL SELECT 'posts_online', count(*)::int FROM web_posts WHERE published_at <= now()
        UNION ALL SELECT 'posts', count(*)::int FROM web_posts
        ORDER BY name`)
    const expected = [
      { name: "acknowledgements", count: 25 },
      // Three sample versions, plus the unlisted privacy notice
      { name: "document_versions", count: 4 },
      { name: "faqs", count: 9 },
      { name: "grants", count: 11 },
      { name: "messages", count: 60000 },
      { name: "posts", count: 4 },
      { name: "posts_online", count: 2 },
      { name: "users", count: 2000 },
    ]
    expect(await counts()).toEqual(expected)
    const fingerprints = async () =>
      query(`SELECT tablename, data AS fingerprint FROM (
        SELECT 'tg_messages' AS tablename, md5(string_agg(row_to_json(m)::text, ',' ORDER BY chat_id, message_id)) AS data
          FROM tg_messages m
        UNION ALL SELECT 'web_acknowledgement_projects', md5(string_agg(row_to_json(p)::text, ',' ORDER BY id))
          FROM web_acknowledgement_projects p
        UNION ALL SELECT 'web_acknowledgement_sections', md5(string_agg(row_to_json(s)::text, ',' ORDER BY id))
          FROM web_acknowledgement_sections s
        UNION ALL SELECT 'web_acknowledgement_credits', md5(string_agg(row_to_json(a)::text, ',' ORDER BY id))
          FROM web_acknowledgement_credits a
        UNION ALL SELECT 'web_faqs', md5(string_agg(row_to_json(f)::text, ',' ORDER BY id)) FROM web_faqs f
        UNION ALL SELECT 'tg_grants', md5(string_agg(row_to_json(g)::text, ',' ORDER BY id)) FROM tg_grants g
        UNION ALL SELECT 'common_group_signals_daily',
          md5(string_agg(row_to_json(c)::text, ',' ORDER BY platform, group_id, day)) FROM common_group_signals_daily c
      ) t ORDER BY tablename`)
    const before = await fingerprints()

    await seed()

    expect(await counts()).toEqual(expected)
    expect(await fingerprints()).toEqual(before)

    await query(`UPDATE tg_users SET first_name = 'replace-me';
      UPDATE web_faq_categories SET title_it = 'replace-me';
      UPDATE web_projects SET title = 'replace-me';
      UPDATE web_document_categories SET title = 'replace-me' WHERE listed;
      UPDATE web_acknowledgement_projects SET name = 'replace-me'`)
    await seed(true)

    expect(await counts()).toEqual(expected)
    expect(await query("SELECT * FROM tg_users WHERE first_name = 'replace-me'")).toEqual([])
    expect(await query("SELECT * FROM web_faq_categories WHERE title_it = 'replace-me'")).toEqual([])
    expect(await query("SELECT * FROM web_projects WHERE title = 'replace-me'")).toEqual([])
    expect(await query("SELECT * FROM web_document_categories WHERE title = 'replace-me'")).toEqual([])
    expect(await query("SELECT * FROM web_acknowledgement_projects WHERE name = 'replace-me'")).toEqual([])
    // The unlisted category and its notice are not sample content: --force keeps them, once
    expect(
      await query(`SELECT c.slug, c.listed, d.slug AS document FROM web_document_categories c
        JOIN web_documents d ON d.category_id = c.id WHERE NOT c.listed`)
    ).toEqual([{ slug: "non-pubblicati", listed: false, document: "esempio-informativa-privacy" }])
  }, 30_000)
})
