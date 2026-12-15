import { prng, zipf } from "./stats"

/**
 * The four experiments of the 2026-12 scaling study (docs/backend-scaling-evidence.zip), as benchmark scenarios. Each
 * names the dataset it needs, the calls a consumer makes and how to tell a failed answer. Calls go through the real
 * tRPC router over HTTP (see host.ts), so the same definition measures any revision that keeps the public contract.
 */

/** Who calls: the website and the bot are services with their scopes, Admin a dashboard user (every permission). */
export type BenchActor = "web" | "bot" | "admin" | "ingest"

export type ProcedureCall = { path: string; input?: unknown }

/** One logical call: one HTTP request, a batch when it carries several procedures. */
export type Call = { actor: BenchActor; procedures: ProcedureCall[]; key: string }

/** Data sets the scenarios read; each is seeded once per revision into a template database (see seed.ts). */
export type DatasetName = "groups" | "people" | "messages" | "overview"

/** How large a data set is. `smoke` runs in seconds; `full` matches the study; `scale` multiplies either. */
export type Size = "smoke" | "full"

export type DatasetShape = {
  /** Groups: Telegram and WhatsApp counts, labels. */
  tgGroups: number
  waGroups: number
  labels: number
  persons: number
  messages: number
  authors: number
  users: number
  reports: number
  grants: number
}

export function datasetShape(size: Size, scale = 1): DatasetShape {
  const base: DatasetShape =
    size === "full"
      ? {
          tgGroups: 1500,
          waGroups: 500,
          labels: 100,
          persons: 1000,
          messages: 500_000,
          authors: 10_000,
          users: 10_000,
          reports: 200,
          grants: 100,
        }
      : {
          tgGroups: 1500,
          waGroups: 500,
          labels: 100,
          persons: 1000,
          messages: 20_000,
          authors: 400,
          users: 1000,
          reports: 20,
          grants: 10,
        }
  const scaled = Object.fromEntries(
    Object.entries(base).map(([key, value]) => [key, key === "labels" ? value : Math.round(value * scale)])
  )
  return scaled as DatasetShape
}

export type CallContext = {
  seed: number
  shape: DatasetShape
  /** Procedure paths the revision's router has, to pick additive procedures where they exist. */
  has: (path: string) => boolean
  options: ScenarioOptions
}

export type ScenarioOptions = {
  /** Draw history authors from a Zipf distribution (popular authors) instead of uniformly. */
  skew?: boolean
  /** Admin overview: `lists` (today's four lists), `counts` (A6's totals) or `auto` (counts where all four exist). */
  overview?: "auto" | "lists" | "counts"
}

export type Scenario = {
  name: string
  description: string
  dataset: DatasetName
  defaults: { calls: number; concurrency: number; warmup: number }
  /** The `index`-th call of a trial; deterministic for a seed, so both arms send the same sequence. */
  plan: (context: CallContext) => (index: number) => Call
  /** Rows to report, by table, so a reader can check both arms read equivalent data. */
  tables: string[]
  /** Read-only fixture reads to EXPLAIN (ANALYZE, BUFFERS) after a trial; equivalent SQL, not the ORM's own text. */
  explain?: (shape: DatasetShape) => Record<string, string>
  /** A background write load, `index` counting from 0, run at `--churn` per second during the measured calls. */
  churn?: (index: number, shape: DatasetShape) => { call: Call } | { sql: string }
}

// The study cycled five repeated terms, one of them a typo and one with no match.
const SEARCH_TERMS = ["basi dati", "informatica", "analisi 1", "informtica", "zzzzz"]

const searchPlan =
  (actor: BenchActor, path: string, limit: number) =>
  ({ seed }: CallContext) => {
    const offset = seed % SEARCH_TERMS.length
    return (index: number): Call => {
      const query = SEARCH_TERMS[(index + offset) % SEARCH_TERMS.length] as string
      return { actor, key: query, procedures: [{ path, input: { query, limit } }] }
    }
  }

// Label churn on the groups the search reads: toggle one relation per write.
const labelChurn = (index: number, shape: DatasetShape) => {
  const group = (index * 37) % shape.tgGroups
  const label = (index % shape.labels) + 1
  return {
    sql: `WITH removed AS (DELETE FROM tg_group_label_relations WHERE group_id = ${group + 1} AND label_id = ${label} RETURNING 1)
      INSERT INTO tg_group_label_relations (group_id, label_id) SELECT ${group + 1}, ${label} WHERE NOT EXISTS (SELECT 1 FROM removed)`,
  }
}

const OVERVIEW_LISTS: ProcedureCall[] = [
  { path: "tg.groups.getAll" },
  { path: "tg.users.getAll" },
  { path: "web.reports.list", input: { statuses: ["pending"] } },
  { path: "tg.grants.getOngoing" },
]
// Frozen in plan.md (A6). `tg.users.storedCount` counts stored rows, which differs from the readable users listed.
const OVERVIEW_COUNTS: ProcedureCall[] = [
  { path: "tg.groups.count" },
  { path: "tg.users.storedCount" },
  { path: "web.reports.pendingCount" },
  { path: "tg.grants.activeCount" },
]

export const SCENARIOS: Record<string, Scenario> = {
  "search.web": {
    name: "search.web",
    description: "Website group search, both platforms, six results (groups.search.search)",
    dataset: "groups",
    defaults: { calls: 60, concurrency: 1, warmup: 5 },
    plan: searchPlan("web", "groups.search.search", 6),
    tables: ["tg_groups", "wa_groups", "common_group_labels", "tg_group_label_relations", "wa_group_label_relations"],
    churn: labelChurn,
  },
  "search.bot": {
    name: "search.bot",
    description: "Bot /search, Telegram only, nine results (tg.groups.search)",
    dataset: "groups",
    defaults: { calls: 60, concurrency: 1, warmup: 5 },
    plan: searchPlan("bot", "tg.groups.search", 9),
    tables: ["tg_groups", "common_group_labels", "tg_group_label_relations"],
    churn: labelChurn,
  },
  "people.courses": {
    name: "people.courses",
    description: "People course list as Admin loads it (people.courses.list), four calls at once",
    dataset: "people",
    defaults: { calls: 60, concurrency: 4, warmup: 4 },
    plan: () => () => ({ actor: "admin", key: "list", procedures: [{ path: "people.courses.list" }] }),
    tables: ["people_persons", "polimi_courses"],
    explain: () => ({
      courses: `SELECT code, name, level, school, regulation, campuses, languages, active FROM polimi_courses`,
    }),
  },
  "admin.history": {
    name: "admin.history",
    description: "Admin message history: latest 15 by author across chats (tg.messages.getLastByUser)",
    dataset: "messages",
    defaults: { calls: 60, concurrency: 1, warmup: 8 },
    plan: ({ seed, shape, options }) => {
      const random = prng(seed)
      const popular = zipf(shape.authors, 1.1, random)
      return (index) => {
        // Every tenth call asks for an author with no messages: the empty result.
        const userId =
          index % 10 === 9
            ? shape.authors + 1 + index
            : options.skew
              ? popular()
              : (((index + 9) * 79) % shape.authors) + 1
        return {
          actor: "admin",
          key: String(userId),
          procedures: [{ path: "tg.messages.getLastByUser", input: { userId, limit: 15 } }],
        }
      }
    },
    tables: ["tg_messages", "tg_groups"],
    explain: () => ({
      author: `SELECT * FROM tg_messages m LEFT JOIN tg_groups g ON m.chat_id = g.telegram_id WHERE m.author_id = 42 ORDER BY m.timestamp DESC LIMIT 15`,
      chatAuthor: `SELECT * FROM tg_messages m LEFT JOIN tg_groups g ON m.chat_id = g.telegram_id WHERE m.author_id = 42 AND m.chat_id = -1 ORDER BY m.timestamp DESC LIMIT 15`,
    }),
    // Concurrent bot ingestion through the real mutation (encrypted, as the bot writes).
    churn: (index, shape) => {
      const messageId = 10_000_000 + index
      return {
        call: {
          actor: "ingest",
          key: "add",
          procedures: [
            {
              path: "tg.messages.add",
              input: {
                messages: [
                  {
                    chatId: -1 - (index % 100),
                    messageId,
                    authorId: (index % shape.authors) + 1,
                    message: "x".repeat(80),
                    timestamp: new Date(Date.UTC(2026, 11, 14) + index * 1000),
                  },
                ],
              },
            },
          ],
        },
      }
    },
  },
  "admin.overview": {
    name: "admin.overview",
    description: "Admin overview totals: four procedures in one batch (lists today, A6 counts where present)",
    dataset: "overview",
    defaults: { calls: 60, concurrency: 1, warmup: 5 },
    plan: ({ has, options }) => {
      const mode = options.overview ?? "auto"
      const counts = mode === "counts" || (mode === "auto" && OVERVIEW_COUNTS.every((call) => has(call.path)))
      const procedures = counts ? OVERVIEW_COUNTS : OVERVIEW_LISTS
      return () => ({ actor: "admin", key: counts ? "counts" : "lists", procedures })
    },
    tables: ["tg_users", "tg_groups", "web_group_link_reports", "tg_grants"],
    explain: () => ({
      users: `SELECT * FROM tg_users`,
      usersCount: `SELECT count(*) FROM tg_users`,
    }),
  },
}

export const SCENARIO_NAMES = Object.keys(SCENARIOS)

export function scenario(name: string): Scenario {
  const found = SCENARIOS[name]
  if (!found) throw new Error(`Unknown scenario ${name}: use one of ${SCENARIO_NAMES.join(", ")}`)
  return found
}
