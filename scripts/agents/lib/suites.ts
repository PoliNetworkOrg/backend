import { readdirSync, readFileSync } from "node:fs"
import { join, posix } from "node:path"
import type { Base, Change } from "./git"
import { touchedPaths } from "./git"
import { matchesAny, matchesGlob } from "./glob"

/**
 * Which test suites a change needs. Areas name their own suites so that an edit runs the tests that own the behavior,
 * not only the ones that import the file. Shared foundations, tooling and paths no rule knows run everything.
 */
export type Area = { name: string; paths: readonly string[]; tests: readonly string[]; contract?: boolean }

/** Paths whose change can break any procedure: run every suite. */
export const BROAD: ReadonlyArray<{ paths: readonly string[]; why: string }> = [
  { why: "shared tRPC, policy or audit middleware", paths: ["src/trpc.ts", "src/context.ts", "src/audit/**"] },
  { why: "shared authentication", paths: ["src/idp/**"] },
  { why: "database schema or migrations", paths: ["src/db/**", "drizzle/**", "drizzle.config.ts"] },
  {
    why: "process wiring",
    paths: ["src/server.ts", "src/index.ts", "src/env.ts", "src/logger.ts", "src/constants.ts", "src/routers/index.ts"],
  },
  {
    why: "shared utilities",
    paths: ["src/utils/db.ts", "src/utils/types.ts", "src/utils/reason.ts", "src/utils/wait.ts"],
  },
  {
    why: "package, lockfile or toolchain",
    paths: [
      "package.json",
      "bun.lock",
      "tsconfig.json",
      "tsconfig.*.json",
      "vitest.config.ts",
      "biome.jsonc",
      "tsup.npm.config.ts",
      "package/**",
    ],
  },
  {
    why: "CI or container definition",
    paths: [".github/**", "Dockerfile", "compose.yaml", "docker/**", ".env.example"],
  },
]

export const AREAS: readonly Area[] = [
  {
    name: "people",
    paths: ["src/people/**", "src/routers/people.ts"],
    tests: ["tests/people*.test.ts", "tests/account-merge*.test.ts", "tests/merged-subjects.test.ts"],
    contract: true,
  },
  {
    name: "group search",
    paths: ["src/groups/**", "src/routers/groups/**", "scripts/group-suggestions/**"],
    tests: [
      "tests/groups-*.test.ts",
      "tests/group-label-*.test.ts",
      "tests/group-llm-*.test.ts",
      "tests/group-matchers.test.ts",
      "tests/group-clicks*.test.ts",
      "tests/group-exam-names.test.ts",
      "tests/group-recommend*.test.ts",
      "tests/group-search-*.test.ts",
      "tests/group-suggestions*.test.ts",
      "tests/group-short-links*.test.ts",
      "tests/idp-policy.test.ts",
      "tests/tg-groups-*.test.ts",
    ],
    contract: true,
  },
  {
    name: "associations and delivery",
    paths: ["src/associations/**", "src/runtime/**"],
    // Delivery crash and interruption tests belong to this area whatever their prefix.
    tests: [
      "tests/association*.test.ts",
      "tests/*delivery*.test.ts",
      "tests/runtime*.test.ts",
      "tests/emails-cc.test.ts",
    ],
    contract: true,
  },
  {
    name: "telegram",
    paths: [
      "src/routers/tg/**",
      "src/websocket/**",
      "src/utils/cipher.ts",
      "src/utils/grants.ts",
      "src/utils/messages.ts",
      "src/utils/users.ts",
      "src/utils/audit-log.ts",
    ],
    tests: [
      "tests/tg-*.test.ts",
      "tests/telegram-*.test.ts",
      "tests/group-short-links-public*.test.ts",
      "tests/cipher.test.ts",
      "tests/idp-socket-auth.test.ts",
      "tests/cron-*.test.ts",
      "tests/audit-log-retention.test.ts",
    ],
    contract: true,
  },
  {
    name: "website",
    paths: ["src/routers/web/**", "src/utils/web.ts", "src/utils/slug.ts"],
    tests: [
      "tests/acknowledgements*.test.ts",
      "tests/documents*.test.ts",
      "tests/faqs*.test.ts",
      "tests/freshman.test.ts",
      "tests/group-short-links-public*.test.ts",
      "tests/guides*.test.ts",
      "tests/posts-*.test.ts",
      "tests/project*.test.ts",
    ],
    contract: true,
  },
  { name: "blog", paths: ["src/posts/**"], tests: ["tests/posts-*.test.ts"], contract: true },
  {
    name: "whatsapp",
    paths: ["src/routers/wa/**"],
    tests: ["tests/idp-router.test.ts", "tests/group-short-links*.test.ts"],
    contract: true,
  },
  {
    name: "azure",
    paths: ["src/azure/**", "src/routers/azure/**"],
    tests: ["tests/azure-*.test.ts"],
    contract: true,
  },
  {
    name: "e-signing",
    paths: ["src/esign/**", "src/routers/esign.ts"],
    tests: ["tests/esign-*.test.ts"],
    contract: true,
  },
  {
    name: "regulations",
    paths: ["src/regulations/**", "src/routers/regulations.ts", "src/collab.ts", "scripts/regulations/**"],
    tests: ["tests/regulations-*.test.ts", "tests/regulations-*.test.tsx"],
    contract: true,
  },
  {
    name: "soci",
    paths: ["src/soci/**", "src/routers/soci.ts", "scripts/soci-import-preview.ts"],
    tests: ["tests/soci*.test.ts", "tests/birthday-email.test.ts"],
    contract: true,
  },
  {
    name: "emails",
    paths: ["src/emails/**"],
    tests: [
      "tests/email-*.test.ts",
      "tests/emails-*.test.ts",
      "tests/problem-report-*.test.ts",
      "tests/secret-santa-*.test.ts",
      "tests/birthday-email.test.ts",
    ],
  },
  { name: "polimi", paths: ["src/polimi/**", "scripts/polimi-courses/**"], tests: ["tests/polimi-*.test.ts"] },
  {
    name: "short links",
    paths: ["src/polinetcc/**"],
    tests: ["tests/polinetcc.test.ts", "tests/group-short-links*.test.ts", "tests/posts-short-links*.test.ts"],
  },
  { name: "public routes", paths: ["src/public/**"], tests: ["tests/public-*.test.ts"] },
  {
    name: "audit and me routers",
    paths: ["src/routers/audit.ts", "src/routers/me.ts", "src/favorites/**"],
    tests: [
      "tests/audit-*.test.ts",
      "tests/idp-router.test.ts",
      "tests/favorites-*.test.ts",
      "tests/account-merge*.test.ts",
    ],
    contract: true,
  },
  {
    name: "switches",
    paths: ["src/switches/**", "src/routers/switches.ts"],
    tests: ["tests/switches*.test.ts", "tests/tg-moderation-*.test.ts"],
    contract: true,
  },
  { name: "cron", paths: ["src/cron.ts"], tests: ["tests/cron-*.test.ts"] },
  { name: "redis", paths: ["src/redis.ts"], tests: ["tests/redis*.test.ts"] },
  { name: "serve options", paths: ["src/serve-options.ts"], tests: ["tests/serve-options.test.ts"] },
  { name: "remaining utilities", paths: ["src/utils/password.ts"], tests: [] },
  { name: "database seed", paths: ["scripts/seed-db.ts"], tests: ["tests/seed-db.test.ts"] },
  { name: "SQL scripts", paths: ["scripts/sql/**"], tests: [] },
  { name: "examples", paths: ["scripts/examples/**"], tests: ["tests/soci-import*.test.ts"] },
  { name: "e-sign smoke", paths: ["scripts/esign-store-smoke.ts"], tests: ["tests/esign-*.test.ts"] },
  {
    name: "agent kit",
    paths: ["scripts/agents/**", ".agents/**", ".claude/**"],
    tests: ["tests/agent-*.test.ts"],
    contract: true,
  },
  { name: "docs", paths: ["**/*.md", "docs/**", "AGENTS.md", "CLAUDE.md"], tests: ["tests/agent-docs.test.ts"] },
  {
    name: "repository metadata",
    paths: [".gitignore", ".gitattributes", ".dockerignore", ".coderabbit.yaml", "release.config.mjs"],
    tests: [],
  },
]

/** One test file and what it needs to run for real. */
export type TestFile = {
  path: string
  /** `seed` needs `SEED_TEST_DB_PORT`, `freshman` its own `FRESHMAN_TEST_DB_PORT`. Without it the suite skips itself. */
  db: "seed" | "freshman" | null
  /** Repository paths it imports or names, without extension. */
  references: readonly string[]
}

const TEST_FILE = /\.test\.tsx?$/
const SPECIFIER = /(?:from\s+|import\s*\(\s*|vi\.mock\(\s*|require\(\s*)["']([^"']+)["']/g
const REPO_PATH = /["'`]((?:src|tests|scripts)\/[^"'`\s]+)["'`]/g

function withoutExtension(path: string): string {
  return path.replace(/\.(?:[cm]?[jt]sx?)$/, "").replace(/\/index$/, "")
}

/** What a test imports, as repository paths without extension: `@/x` is `src/x`, relative paths resolve from tests. */
export function testReferences(path: string, source: string): string[] {
  const found = new Set<string>()
  for (const match of source.matchAll(SPECIFIER)) {
    const specifier = match[1] as string
    if (specifier.startsWith("@/")) found.add(withoutExtension(`src/${specifier.slice(2)}`))
    else if (specifier.startsWith("."))
      found.add(withoutExtension(posix.normalize(posix.join(posix.dirname(path), specifier))))
  }
  // Fixtures and scripts that a test runs by path, such as `bun tests/x.fixture.ts`.
  for (const match of source.matchAll(REPO_PATH)) found.add(withoutExtension(match[1] as string))
  return [...found].sort()
}

export function describeTest(path: string, source: string): TestFile {
  const db = /process\.env\.FRESHMAN_TEST_DB_PORT\b/.test(source)
    ? "freshman"
    : /process\.env\.SEED_TEST_DB_PORT\b/.test(source)
      ? "seed"
      : null
  return { path, db, references: testReferences(path, source) }
}

/** Every test file under `tests/`, read once. */
export function loadTests(root: string): TestFile[] {
  const files: TestFile[] = []
  const walk = (dir: string) => {
    for (const entry of readdirSync(join(root, dir), { withFileTypes: true })) {
      const path = `${dir}/${entry.name}`
      if (entry.isDirectory()) walk(path)
      else if (TEST_FILE.test(entry.name)) files.push(describeTest(path, readFileSync(join(root, path), "utf8")))
    }
  }
  walk("tests")
  return files.sort((a, b) => a.path.localeCompare(b.path))
}

export type Reason = { path: string; rule: string; effect: "broad" | "targeted" | "none" }

export type Plan = {
  mode: "none" | "targeted" | "broad"
  /** Why the plan is broad, when it is. */
  broadBecause: string[]
  reasons: Reason[]
  /** Existing changed files Biome should check. */
  lintFiles: string[]
  /** Suites that run without a database. */
  tests: string[]
  /** Suites that need `SEED_TEST_DB_PORT`. */
  seedDbTests: string[]
  /** Suites that need `FRESHMAN_TEST_DB_PORT`. */
  freshmanDbTests: string[]
  /** Suites this change does not run. */
  skipped: string[]
  contract: boolean
  docs: boolean
  /** Changed TypeScript files for the architecture rules. */
  architectureFiles: string[]
}

const LINTABLE = /\.(?:[cm]?[jt]sx?|jsonc?)$/
const BIOME_ROOTS = ["src/**", "tests/**", "scripts/**", "release.config.mjs"]
const BIOME_EXCLUDED = [
  "tests/fixtures/polimi/**",
  "scripts/polimi-courses/.cache/**",
  "scripts/polimi-courses/data/exams/**",
]

/**
 * Decides what to run. `base.ok === false` (no merge base) runs everything: without a base the change set is unknown.
 */
export function planChecks(changes: readonly Change[], tests: readonly TestFile[], base: Base): Plan {
  const reasons: Reason[] = []
  const broadBecause: string[] = []
  const selected = new Set<string>()
  let contract = false
  let docs = false
  if (!base.ok) broadBecause.push(`no comparison base (${base.reason})`)

  const paths = touchedPaths(changes)
  for (const path of paths) {
    const broad = BROAD.find((rule) => matchesAny(path, rule.paths))
    if (broad) {
      reasons.push({ path, rule: broad.why, effect: "broad" })
      broadBecause.push(`${path}: ${broad.why}`)
      continue
    }
    if (path.startsWith("tests/")) {
      reasons.push({ path, rule: "test or test helper", effect: "targeted" })
      const own = TEST_FILE.test(path) ? path : path.replace(/\.fixture\.tsx?$/, ".test.ts")
      if (tests.some((test) => test.path === own)) selected.add(own)
      const id = withoutExtension(path)
      for (const test of tests) if (test.references.includes(id)) selected.add(test.path)
      continue
    }
    const area = AREAS.find((candidate) => matchesAny(path, candidate.paths))
    if (!area) {
      reasons.push({ path, rule: "no rule knows this path", effect: "broad" })
      broadBecause.push(`${path}: no rule knows this path`)
      continue
    }
    if (area.name === "docs") docs = true
    if (area.contract) contract = true
    const before = selected.size
    for (const test of tests) if (area.tests.some((pattern) => matchesGlob(test.path, pattern))) selected.add(test.path)
    // Direct importers outside the area's own suites, such as a router test that imports a store.
    const id = withoutExtension(path)
    for (const test of tests) if (test.references.includes(id)) selected.add(test.path)
    reasons.push({
      path,
      rule: `area: ${area.name}`,
      effect: selected.size > before || area.tests.length ? "targeted" : "none",
    })
  }

  const mode = broadBecause.length ? "broad" : selected.size || contract || docs || paths.length ? "targeted" : "none"
  if (mode === "broad") {
    for (const test of tests) selected.add(test.path)
    contract = true
    docs = true
  }
  const chosen = tests.filter((test) => selected.has(test.path))
  const existing = new Set(changes.filter((change) => change.status !== "deleted").map((change) => change.path))
  const lintFiles = paths.filter(
    (path) =>
      existing.has(path) &&
      LINTABLE.test(path) &&
      matchesAny(path, BIOME_ROOTS) !== undefined &&
      matchesAny(path, BIOME_EXCLUDED) === undefined
  )
  return {
    mode: paths.length === 0 && base.ok ? "none" : mode,
    broadBecause,
    reasons,
    lintFiles,
    tests: chosen.filter((test) => test.db === null).map((test) => test.path),
    seedDbTests: chosen.filter((test) => test.db === "seed").map((test) => test.path),
    // Freshman's suite is opt-in in CI too: a broad run does not demand its database.
    freshmanDbTests:
      mode === "broad" && !paths.some((path) => /freshman/.test(path))
        ? []
        : chosen.filter((test) => test.db === "freshman").map((test) => test.path),
    skipped: tests
      .filter(
        (test) =>
          !selected.has(test.path) ||
          (test.db === "freshman" && mode === "broad" && !paths.some((path) => /freshman/.test(path)))
      )
      .map((test) => test.path),
    contract,
    docs,
    architectureFiles: paths.filter((path) => existing.has(path) && /^(?:src|scripts)\/.*\.tsx?$/.test(path)),
  }
}
