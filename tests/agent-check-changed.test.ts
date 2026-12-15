import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { buildSteps, main, type Report } from "../scripts/agents/check-changed"
import { listChanges, resolveBase } from "../scripts/agents/lib/git"
import { firstDiagnostic, runSteps } from "../scripts/agents/lib/run"
import { describeTest, loadTests, planChecks } from "../scripts/agents/lib/suites"

const ROOT = join(import.meta.dirname, "..")
// Spelled in pieces so that this file does not look like a PostgreSQL suite itself.
const SEED_ENV = ["process", "env", "SEED_TEST_DB_PORT"].join(".")
const FRESHMAN_ENV = ["process", "env", "FRESHMAN_TEST_DB_PORT"].join(".")
const scratch = mkdtempSync(join(tmpdir(), "agent-check-changed-"))
afterAll(() => rmSync(scratch, { recursive: true, force: true }))

function sh(cwd: string, ...args: string[]) {
  return execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", ...args], {
    cwd,
    encoding: "utf8",
  })
}
function write(root: string, path: string, content: string) {
  mkdirSync(dirname(join(root, path)), { recursive: true })
  writeFileSync(join(root, path), content)
}

/** A repository on branch `feature` with one change of every kind since `main`. */
function fixtureRepo(): string {
  const root = mkdtempSync(join(scratch, "repo-"))
  sh(root, "init", "-q", "-b", "main")
  write(root, "src/people/service.ts", "export const a = 1\n")
  write(root, "src/groups/search.ts", `export const search = ${JSON.stringify("x".repeat(200))}\n`)
  write(root, "src/associations/mail-outbox.ts", "export const outbox = 1\n")
  write(root, "docs/a b.md", "# Doc\n")
  write(root, "tests/people.test.ts", 'import "@/people/service"\n')
  write(root, "tests/groups-postgres.test.ts", `it.skipIf(!${SEED_ENV})\n`)
  sh(root, "add", "-A")
  sh(root, "commit", "-q", "-m", "base")
  sh(root, "checkout", "-q", "-b", "feature")
  write(root, "src/people/service.ts", "export const a = 2\n")
  sh(root, "commit", "-qam", "committed")
  write(root, "src/people/new file.ts", "export const b = 1\n")
  sh(root, "add", "src/people/new file.ts")
  write(root, "docs/a b.md", "# Doc, edited\n")
  sh(root, "mv", "src/groups/search.ts", "src/groups/search engine.ts")
  rmSync(join(root, "src/associations/mail-outbox.ts"))
  write(root, "tests/my test.test.ts", "export {}\n")
  return root
}

let repo: string
beforeAll(() => {
  repo = fixtureRepo()
})

describe("changed paths", () => {
  it("lists committed, staged, unstaged, renamed, deleted and untracked paths, spaces included", () => {
    const base = resolveBase(repo, "main")
    expect(base.ok).toBe(true)
    if (!base.ok) return
    expect(listChanges(repo, base.sha)).toEqual([
      { path: "docs/a b.md", status: "modified" },
      { path: "src/associations/mail-outbox.ts", status: "deleted" },
      { path: "src/groups/search engine.ts", status: "renamed", from: "src/groups/search.ts" },
      { path: "src/people/new file.ts", status: "added" },
      { path: "src/people/service.ts", status: "modified" },
      { path: "tests/my test.test.ts", status: "untracked" },
    ])
  })

  it("reports a missing base instead of throwing, and plans broad checks", () => {
    const base = resolveBase(repo, "origin/main")
    expect(base).toMatchObject({ ok: false, ref: "origin/main" })
    const plan = planChecks([{ path: "docs/a b.md", status: "modified" }], loadTests(repo), base)
    expect(plan.mode).toBe("broad")
    expect(plan.broadBecause[0]).toMatch(/no comparison base/)
    expect(plan.tests).toEqual(["tests/my test.test.ts", "tests/people.test.ts"])
  })
})

describe("suite selection", () => {
  const tests = loadTests(ROOT)
  const base = { ok: true as const, ref: "origin/main", sha: "0".repeat(40) }
  const plan = (...paths: string[]) =>
    planChecks(
      paths.map((path) => ({ path, status: "modified" as const })),
      tests,
      base
    )

  it("maps a People edit to the People and merge suites", () => {
    const result = plan("src/people/service.ts")
    expect(result.mode).toBe("targeted")
    expect(result.tests).toEqual(expect.arrayContaining(["tests/people.test.ts", "tests/people-merge.test.ts"]))
    expect(result.seedDbTests).toEqual(
      expect.arrayContaining(["tests/people-postgres.test.ts", "tests/account-merge-postgres.test.ts"])
    )
    expect(result.tests).not.toContain("tests/esign-service.test.ts")
    expect(result.contract).toBe(true)
  })

  it("maps a search edit to ranking, PostgreSQL and policy suites", () => {
    const result = plan("src/groups/search.ts")
    expect(result.tests).toEqual(expect.arrayContaining(["tests/groups-ranking.test.ts", "tests/idp-policy.test.ts"]))
    expect(result.seedDbTests).toContain("tests/groups-search-postgres.test.ts")
  })

  it("maps an outbox edit to the association suites", () => {
    const result = plan("src/associations/mail-outbox.ts")
    expect(result.tests).toEqual(
      expect.arrayContaining(["tests/associations.test.ts", "tests/association-mail-secret.test.ts"])
    )
    expect(result.seedDbTests).toContain("tests/associations-postgres.test.ts")
    expect(result.tests).not.toContain("tests/people.test.ts")
  })

  it("runs a fixture's own test and the tests that import a helper", () => {
    expect(plan("tests/people-postgres.fixture.ts").seedDbTests).toEqual(["tests/people-postgres.test.ts"])
    expect(plan("tests/people-fixtures.ts").tests.length).toBeGreaterThan(1)
  })

  it.each([
    ["src/trpc.ts"],
    ["src/idp/auth.ts"],
    ["src/db/schema/tg/users.ts"],
    ["drizzle/meta/_journal.json"],
    ["package.json"],
    ["bun.lock"],
    ["biome.jsonc"],
    ["somewhere/new.txt"],
  ])("runs everything for %s", (path) => {
    const result = plan(path)
    expect(result.mode).toBe("broad")
    expect(result.skipped.filter((test) => !test.includes("freshman"))).toEqual([])
    expect(result.seedDbTests).toContain("tests/seed-db.test.ts")
    // Freshman's own database stays opt-in, as in CI.
    expect(result.freshmanDbTests).toEqual([])
  })

  it("lists every suite a targeted change skips", () => {
    const result = plan("src/people/service.ts")
    const run = new Set([...result.tests, ...result.seedDbTests, ...result.freshmanDbTests])
    expect(result.skipped.length).toBe(tests.length - run.size)
    expect(result.skipped).toContain("tests/esign-service.test.ts")
  })

  it("classifies database suites from the variables they read", () => {
    expect(describeTest("tests/x.test.ts", `it.skipIf(!${SEED_ENV})`).db).toBe("seed")
    expect(describeTest("tests/x.test.ts", `const port = ${FRESHMAN_ENV}`).db).toBe("freshman")
    expect(describeTest("tests/x.test.ts", 'import { x } from "../src/a/b"').references).toEqual(["src/a/b"])
  })
})

describe("the command", () => {
  async function run(args: string[], env: NodeJS.ProcessEnv = {}) {
    const lines: string[] = []
    const code = await main(args, { root: repo, env, write: (text) => lines.push(text) })
    return { code, text: lines.join("\n") }
  }

  it("explains the plan as JSON without running it", async () => {
    const { code, text } = await run(["--explain", "--json", "--base", "main"], { SEED_TEST_DB_PORT: "1" })
    expect(code).toBe(0)
    const report = JSON.parse(text) as Report
    expect(report.mode).toBe("targeted")
    expect(report.base).toMatchObject({ ref: "main" })
    expect(report.changes.map((change) => change.path)).toContain("src/people/new file.ts")
    expect(report.reasons).toContainEqual({ path: "src/people/new file.ts", rule: "area: people", effect: "targeted" })
    expect(report.steps.map((step) => [step.name, step.status])).toEqual([
      ["typecheck", "planned"],
      ["biome", "planned"],
      ["contract", "planned"],
      ["architecture", "planned"],
      ["vitest", "planned"],
      ["vitest-db", "planned"],
    ])
    expect(report.steps.find((step) => step.name === "vitest")?.command).toContain("tests/my test.test.ts")
  })

  it("fails when the change needs PostgreSQL and no test database is set", async () => {
    const { code, text } = await run(["--explain", "--json", "--base", "main"])
    expect(code).toBe(1)
    const report = JSON.parse(text) as Report
    expect(report.ok).toBe(false)
    expect(report.steps.find((step) => step.name === "vitest-db")).toMatchObject({ status: "missing-db" })
    expect((await run(["--explain", "--json", "--base", "main", "--allow-missing-db"])).code).toBe(0)
  })

  it("goes broad without a base, and explains why in text", async () => {
    const { text } = await run(["--explain", "--base", "origin/nowhere"], { SEED_TEST_DB_PORT: "1" })
    expect(text).toMatch(/no base \(origin\/nowhere does not name a commit here\): broad/)
    expect(text).toMatch(/^ {2}biome: node_modules\/\.bin\/biome ci \.$/m)
    expect(text).toMatch(/vitest: .*"tests\/my test\.test\.ts"/)
  })

  it("refuses unknown flags", async () => {
    expect((await run(["--nope"])).code).toBe(2)
  })

  it("lists only existing lintable files for Biome", () => {
    const steps = buildSteps(
      planChecks(
        [
          { path: "src/people/a b.ts", status: "modified" },
          { path: "src/people/gone.ts", status: "deleted" },
        ],
        [],
        { ok: true, ref: "main", sha: "x" }
      ),
      { root: ROOT, env: {}, maxWorkers: 2 }
    )
    expect(steps.find((step) => step.name === "biome")?.command.slice(-1)).toEqual(["src/people/a b.ts"])
  })
})

describe("running steps", { timeout: 20_000 }, () => {
  const node = process.execPath
  const marker = (file: string, ms: number) => [
    node,
    "-e",
    `const fs=require("fs");fs.appendFileSync(${JSON.stringify(file)},"s\\n");setTimeout(()=>fs.appendFileSync(${JSON.stringify(file)},"e\\n"),${ms})`,
  ]
  const maxOverlap = (file: string) => {
    let current = 0
    let max = 0
    for (const event of readFileSync(file, "utf8").trim().split("\n")) {
      current += event === "s" ? 1 : -1
      max = Math.max(max, current)
    }
    return max
  }

  it("caps parallelism and serializes a group", async () => {
    const free = join(scratch, "free.log")
    const grouped = join(scratch, "grouped.log")
    const steps = [
      ...Array.from({ length: 5 }, (_, index) => ({ name: `free-${index}`, command: marker(free, 150) })),
      ...Array.from({ length: 3 }, (_, index) => ({
        name: `grouped-${index}`,
        command: marker(grouped, 50),
        group: "g",
      })),
    ]
    const results = await runSteps(steps, {
      cwd: scratch,
      logDir: join(scratch, "logs-cap"),
      concurrency: 2,
      timeoutMs: 10_000,
    })
    expect(results.every((result) => result.status === "pass")).toBe(true)
    expect(maxOverlap(free)).toBeLessThanOrEqual(2)
    expect(maxOverlap(grouped)).toBe(1)
  })

  it("kills a step past its timeout and keeps the failure's first diagnostic and log", async () => {
    const [timedOut, failed] = await runSteps(
      [
        { name: "hang", command: [node, "-e", "setTimeout(() => {}, 60000)"] },
        {
          name: "fail",
          command: [node, "-e", 'console.log("ok line"); console.error("error TS2322: bad"); process.exit(1)'],
        },
      ],
      { cwd: scratch, logDir: join(scratch, "logs-fail"), concurrency: 2, timeoutMs: 300 }
    )
    expect(timedOut?.status).toBe("timeout")
    expect(failed).toMatchObject({ status: "fail", diagnostic: "error TS2322: bad" })
    expect(readFileSync(failed?.log as string, "utf8")).toContain("ok line")
  })

  it("stops running steps when interrupted", async () => {
    const controller = new AbortController()
    setTimeout(() => controller.abort(), 200)
    const [result] = await runSteps([{ name: "hang", command: [node, "-e", "setTimeout(() => {}, 60000)"] }], {
      cwd: scratch,
      logDir: join(scratch, "logs-abort"),
      concurrency: 1,
      timeoutMs: 60_000,
      signal: controller.signal,
    })
    expect(result?.status).toBe("interrupted")
  })

  it("reports a passing suite without its database as missing coverage, and a failing one as a failure", async () => {
    const degrade = { status: "missing-db" as const, note: "needs SEED_TEST_DB_PORT" }
    const [passed, failed] = await runSteps(
      [
        { name: "db-pass", command: [node, "-e", ""], degrade },
        { name: "db-fail", command: [node, "-e", "process.exit(1)"], degrade },
      ],
      { cwd: scratch, logDir: join(scratch, "logs-degrade"), concurrency: 2, timeoutMs: 10_000 }
    )
    expect(passed).toMatchObject({ status: "missing-db", note: "needs SEED_TEST_DB_PORT" })
    expect(failed?.status).toBe("fail")
  })

  it("finds the first actionable line", () => {
    expect(firstDiagnostic("RUN v4\n ✓ a\n FAIL  tests/a.test.ts > breaks\nAssertionError: x")).toBe(
      "FAIL  tests/a.test.ts > breaks"
    )
    expect(firstDiagnostic("just\nlast line\n")).toBe("last line")
  })
})
