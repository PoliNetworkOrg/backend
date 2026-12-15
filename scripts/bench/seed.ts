import type { DatasetName, DatasetShape } from "./scenarios"

/**
 * Seeds one data set into a freshly migrated database. Runs inside the host (host.ts) of the revision under test, so
 * encrypted rows use that revision's own ciphers; plain rows use SQL on tables every compared revision has. The rows
 * follow the 2026-12 study (docs/backend-scaling-evidence.zip) and do not depend on the seed: only call schedules do.
 */
export type SeedTools = {
  /** Raw SQL on the app's connection. */
  unsafe: (query: string, params?: unknown[]) => Promise<unknown>
  insertUsers: (ids: number[]) => Promise<void>
  insertMessages: (
    rows: Array<{ chatId: number; messageId: number; authorId: number; timestamp: Date }>
  ) => Promise<void>
}

async function seedGroups(sql: SeedTools["unsafe"], shape: DatasetShape, platforms: Array<"tg" | "wa">) {
  await sql(
    `INSERT INTO common_group_labels (label, created_by_sub) SELECT 'lab-course-' || i, 'fixture' FROM generate_series(1, ${shape.labels}) i`
  )
  for (const platform of platforms) {
    const key = platform === "tg" ? "telegram_id" : "group_id"
    const total = platform === "tg" ? shape.tgGroups : shape.waGroups
    await sql(`INSERT INTO ${platform}_groups (${key}, title, hide, link) OVERRIDING SYSTEM VALUE SELECT i,
      CASE WHEN i % 12 = 0 THEN 'Ingegneria Informatica' WHEN i % 13 = 0 THEN 'Basi di Dati' WHEN i % 11 = 0 THEN 'Analisi I'
      ELSE 'Laboratorio' END || ' ' || i, i % 20 = 0, 'https://example.test/' || i FROM generate_series(1, ${total}) i`)
    await sql(`INSERT INTO ${platform}_group_label_relations (group_id, label_id)
      SELECT g.${key}, l.id FROM ${platform}_groups g CROSS JOIN common_group_labels l WHERE (g.${key} + l.id) % 50 = 0`)
  }
}

// Tables each data set writes; their creation and update times are then pinned, so both arms return the same rows.
const TABLES: Record<DatasetName, string[]> = {
  groups: ["common_group_labels", "tg_groups", "wa_groups", "tg_group_label_relations", "wa_group_label_relations"],
  people: ["people_persons"],
  messages: ["tg_groups", "tg_messages"],
  overview: [
    "common_group_labels",
    "tg_groups",
    "tg_group_label_relations",
    "tg_users",
    "web_group_link_reports",
    "tg_grants",
  ],
}

async function pinTimes(sql: SeedTools["unsafe"], tables: string[]) {
  const columns = (await sql(
    `SELECT table_name, column_name FROM information_schema.columns
     WHERE table_schema = 'public' AND table_name IN (${tables.map((t) => `'${t}'`).join(", ")})
       AND column_name IN ('created_at', 'updated_at')`
  )) as Array<{ table_name: string; column_name: string }>
  for (const { table_name, column_name } of columns)
    await sql(`UPDATE ${table_name} SET ${column_name} = timestamptz '2026-12-01 00:00:00+00'`)
}

export async function seedDataset(tools: SeedTools, dataset: DatasetName, shape: DatasetShape) {
  await fill(tools, dataset, shape)
  await pinTimes(tools.unsafe, TABLES[dataset])
}

async function fill(tools: SeedTools, dataset: DatasetName, shape: DatasetShape) {
  const sql = tools.unsafe
  switch (dataset) {
    case "groups":
      await seedGroups(sql, shape, ["tg", "wa"])
      break
    case "people":
      await sql(`INSERT INTO people_persons (id, first_name, last_name, created_by, updated_by, created_at, updated_at)
        SELECT 'person_' || i, 'Test', 'Student', 'fixture', 'fixture', timestamptz '2026-12-01', timestamptz '2026-12-01'
        FROM generate_series(1, ${shape.persons}) i`)
      break
    case "messages": {
      await sql(`INSERT INTO tg_groups (telegram_id, title) SELECT -i, 'Lab ' || i FROM generate_series(1, 100) i`)
      const perAuthor = Math.max(1, Math.round(shape.messages / shape.authors))
      for (let start = 0; start < shape.messages; start += 1000) {
        const rows = []
        for (let n = start; n < Math.min(start + 1000, shape.messages); n++) {
          // Each author writes in several chats, spread over time, as in the study.
          const authorId = (n % shape.authors) + 1
          const chat = (n % 100) + Math.floor(n / (shape.authors * Math.max(1, Math.floor(perAuthor / 5))))
          rows.push({
            authorId,
            chatId: -1 - (chat % 100),
            messageId: n + 1,
            timestamp: new Date(Date.UTC(2026, 11, 1) + n * 1000),
          })
        }
        await tools.insertMessages(rows)
      }
      break
    }
    case "overview": {
      await seedGroups(sql, shape, ["tg"])
      for (let start = 1; start <= shape.users; start += 500)
        await tools.insertUsers(Array.from({ length: Math.min(500, shape.users - start + 1) }, (_, i) => start + i))
      await sql(`INSERT INTO web_group_link_reports (group_id, type, report_type, reported_link, label, details, status)
        SELECT i, 'tg', CASE WHEN i % 2 = 0 THEN 'broken_link' ELSE 'missing' END, 'https://example.test/' || i, 'Report ' || i,
        'Synthetic report', CASE WHEN i % 4 = 0 THEN 'resolved' WHEN i % 4 = 1 THEN 'dismissed' ELSE 'pending' END
        FROM generate_series(1, ${shape.reports}) i`)
      // Half active, a quarter expired, a quarter interrupted; fixed dates, so both arms read the same rows.
      await sql(`INSERT INTO tg_grants (telegram_user_id, valid_since, valid_until, reason, granted_by_sub, granted_via_client, interrupted_at)
        SELECT i, timestamptz '2026-01-01', CASE WHEN i % 4 = 1 THEN timestamptz '2026-01-02' ELSE timestamptz '2099-01-01' END,
        'Synthetic grant', 'fixture', 'bench', CASE WHEN i % 4 = 3 THEN timestamptz '2026-01-01 12:00' END
        FROM generate_series(1, ${shape.grants}) i`)
      break
    }
  }
}
