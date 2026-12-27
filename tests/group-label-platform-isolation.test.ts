import { readFile } from "node:fs/promises"
import { beforeEach, expect, test, vi } from "vitest"

const state = vi.hoisted(() => {
  const tables = {
    groupLabels: { id: "group-labels.id", label: "group-labels.label" },
    tgRelations: { groupId: "tg-relations.group-id", labelId: "tg-relations.label-id" },
    waRelations: { groupId: "wa-relations.group-id", labelId: "wa-relations.label-id" },
    tgGroups: { telegramId: "tg-groups.telegram-id" },
    waGroups: { id: "wa-groups.id" },
  }

  const selectResults: unknown[][] = []
  const selectedTables: unknown[] = []
  const insertedTables: unknown[] = []
  const deletedTables: unknown[] = []

  const DB = {
    select: () => ({
      from: (table: unknown) => {
        selectedTables.push(table)
        return {
          where: () => ({
            limit: async () => selectResults.shift() ?? [],
            for: async () => [],
          }),
        }
      },
    }),
    insert: (table: unknown) => {
      insertedTables.push(table)
      return {
        values: (values: unknown) => ({
          onConflictDoNothing: () => ({ returning: async () => [values] }),
        }),
      }
    },
    delete: (table: unknown) => {
      deletedTables.push(table)
      return {
        where: () => ({
          returning: async () => [],
        }),
      }
    },
    execute: async () => [],
    transaction: (run: (tx: unknown) => unknown) => run(DB),
  }

  return { DB, deletedTables, insertedTables, selectResults, selectedTables, tables }
})

vi.mock("@/env", () => ({ env: { GROUPS_ACADEMIC_YEAR_SWITCH: "08-01" } }))
vi.mock("@/groups/cohorts", () => ({ missingCohorts: vi.fn() }))
vi.mock("drizzle-orm", () => ({
  and: () => undefined,
  eq: () => undefined,
  inArray: () => undefined,
  sql: () => undefined,
}))

vi.mock("@/db", () => ({
  DB: state.DB,
  SCHEMA: {
    COMMON: { groupLabels: state.tables.groupLabels },
    TG: { groups: state.tables.tgGroups, tgGroupLabelRelations: state.tables.tgRelations },
    WA: { waGroups: state.tables.waGroups, waGroupLabelRelations: state.tables.waRelations },
  },
}))

vi.mock("@/trpc", () => {
  const publicProcedure = {
    meta: () => publicProcedure,
    input: (schema: { parse: (input: unknown) => unknown }) => ({
      mutation: (handler: (args: { input: unknown; ctx: unknown }) => unknown) => ({
        execute: (input: unknown) =>
          handler({
            input: schema.parse(input),
            ctx: { actor: { kind: "user", sub: "usr_a" }, audit: { set: () => {}, skip: () => {} } },
          }),
      }),
      query: (handler: () => unknown) => ({ handler }),
    }),
    query: (handler: () => unknown) => ({ handler }),
  }
  return {
    createTRPCRouter: <T>(router: T) => router,
    policy: () => publicProcedure,
  }
})

const { default: labelsRouter } = await import("@/routers/groups/labels")
const mockedLabelsRouter = labelsRouter as unknown as {
  tagGroup: { execute: (input: unknown) => Promise<unknown> }
  untagGroup: { execute: (input: unknown) => Promise<unknown> }
}

beforeEach(() => {
  state.selectResults.length = 0
  state.selectedTables.length = 0
  state.insertedTables.length = 0
  state.deletedTables.length = 0
})

test("colliding group IDs are assigned labels only on the requested platform", async () => {
  state.selectResults.push([{ id: 7 }], [{ id: 3 }])
  await mockedLabelsRouter.tagGroup.execute({ groupId: 7, type: "tg", label: "students" })

  expect(state.selectedTables[0]).toBe(state.tables.tgGroups)
  expect(state.insertedTables).toEqual([state.tables.tgRelations])

  state.selectResults.push([{ id: 7 }], [{ id: 3 }])
  await mockedLabelsRouter.tagGroup.execute({ groupId: 7, type: "wa", label: "students" })

  expect(state.selectedTables[2]).toBe(state.tables.waGroups)
  expect(state.insertedTables).toEqual([state.tables.tgRelations, state.tables.waRelations])
})

test("colliding group IDs are untagged only on the requested platform", async () => {
  state.selectResults.push([{ id: 7 }], [{ id: 3 }])
  await mockedLabelsRouter.untagGroup.execute({ groupId: 7, type: "tg", label: "students" })

  expect(state.deletedTables).toEqual([state.tables.tgRelations])

  state.selectResults.push([{ id: 7 }], [{ id: 3 }])
  await mockedLabelsRouter.untagGroup.execute({ groupId: 7, type: "wa", label: "students" })

  expect(state.deletedTables).toEqual([state.tables.tgRelations, state.tables.waRelations])
})

test("group label searches join group ID and platform", async () => {
  const source = await readFile(new URL("../src/routers/groups/search.ts", import.meta.url), "utf8")

  expect(source).toMatch(/const samePlatform = sql`\$\{LABEL_RELATIONS\}\.type = \$\{GROUPS\}\.type`/)
  // `getAll`; `search` uses the shared search below.
  expect((source.match(/samePlatform/g) ?? []).length).toBe(2)

  // Each platform's groups read their labels from their own relations table (tests/groups-search-postgres.fixture.ts
  // checks it on groups with the same id).
  const shared = await readFile(new URL("../src/groups/search.ts", import.meta.url), "utf8")
  expect(shared).toMatch(/labelsOf\(TG_LABELS, sql`\$\{TG_GROUPS\.telegramId\}`\)/)
  expect(shared).toMatch(/labelsOf\(WA_LABELS, sql`\$\{WA_GROUPS\.id\}`\)/)
  expect((shared.match(/labelsOf\(/g) ?? []).length).toBe(2)
})
