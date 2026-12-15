import { spawnSync } from "node:child_process"
import { lstatSync, readdirSync, readFileSync, readlinkSync, realpathSync } from "node:fs"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { anchors, brokenLinks, slug, wordCount } from "../scripts/agents/lib/markdown"

const ROOT = join(import.meta.dirname, "..")
const read = (path: string) => readFileSync(join(ROOT, path), "utf8")
const SKILLS = readdirSync(join(ROOT, ".agents/skills")).sort()
const INTERNALS = ["architecture", "effect", "contracts", "database", "testing", "performance"]
const MARKDOWN = [
  "AGENTS.md",
  "CONTRIBUTING.md",
  "README.md",
  ...readdirSync(join(ROOT, "docs"), { recursive: true })
    .map(String)
    .filter((path) => path.endsWith(".md"))
    .map((path) => `docs/${path}`),
  ...SKILLS.map((name) => `.agents/skills/${name}/SKILL.md`),
]
/** Commands the docs may name before their owning lane lands them. Remove an entry once the script exists. */
const PENDING: Record<string, string> = { "db:verify": "plan lane A3", bench: "plan lane A9" }

describe("agent instructions", () => {
  it("keep CLAUDE.md a link to AGENTS.md", () => {
    expect(lstatSync(join(ROOT, "CLAUDE.md")).isSymbolicLink()).toBe(true)
    expect(readlinkSync(join(ROOT, "CLAUDE.md"))).toBe("AGENTS.md")
  })

  it("keep AGENTS.md within its 1,500-word budget", () => {
    expect(wordCount(read("AGENTS.md"))).toBeLessThanOrEqual(1500)
  })

  it("keep the audit log requirements in AGENTS.md", () => {
    const agents = read("AGENTS.md")
    for (const requirement of [
      "audit.full({ fields?, target? })",
      "audit.minimal({ target? })",
      "audit.none(why)",
      "`fields` allowlist",
      "ctx.audit.set({ target:",
      "Read `before` in the same transaction as the write",
      "(hidden)",
      "ctx.audit.add({ action, target, error })",
      "ctx.audit.skip()",
      "`AUDIT_AREAS` in `src/routers/audit.ts`",
      'list it under "Audit log" in `README.md`',
      "mock `@/audit/store`",
    ])
      expect(agents, requirement).toContain(requirement)
  })

  it("keep each instruction in one place", () => {
    // The audit checklist lives in AGENTS.md; other pages link to it.
    const owners = MARKDOWN.filter((path) => read(path).includes("Declare how it is recorded in its procedure meta"))
    expect(owners).toEqual(["AGENTS.md"])
  })

  it("name only commands that exist, or that a lane still owes", () => {
    const scripts = Object.keys(JSON.parse(read("package.json")).scripts as Record<string, string>)
    const named = new Set<string>()
    for (const path of MARKDOWN.filter(
      (file) => file === "AGENTS.md" || file.startsWith("docs/internals") || file.startsWith(".agents")
    ))
      for (const match of read(path).matchAll(/\bbun run ([a-z][\w:-]*)/g)) named.add(match[1] as string)
    const unknown = [...named].filter((name) => !scripts.includes(name) && !(name in PENDING))
    expect(unknown).toEqual([])
    const landed = Object.keys(PENDING).filter((name) => scripts.includes(name))
    expect(landed, "remove landed commands from PENDING and the pending notes in the docs").toEqual([])
  })

  it("link only to files and headings that exist", () => {
    expect(MARKDOWN.flatMap((path) => brokenLinks(ROOT, path))).toEqual([])
  })

  it("detect a broken link and a missing anchor", () => {
    expect(slug("Or use the stand-in for Auth")).toBe("or-use-the-stand-in-for-auth")
    expect(anchors("# A\n## A\n```\n# not a heading\n```\n").has("a-1")).toBe(true)
    const broken = brokenLinks(ROOT, "tests/fixtures/agent-kit/broken-links.md").map((link) => link.target)
    expect(broken).toEqual(["../../../missing.md", "../../../AGENTS.md#no-such-heading"])
  })
})

describe("internals docs", () => {
  it.each(INTERNALS)("%s states a decision, its invariant and what enforces it", (name) => {
    const doc = read(`docs/internals/${name}.md`)
    for (const heading of ["## Decision", "## Invariant", "## Where it is enforced"])
      expect(doc, heading).toContain(heading)
  })
})

describe("skills", () => {
  it("are the five workflows, each with every section", () => {
    expect(SKILLS).toEqual([
      "backend-sandbox",
      "change-procedure",
      "effect-service",
      "performance-regression",
      "postgres-change",
    ])
    for (const name of SKILLS) {
      const skill = read(`.agents/skills/${name}/SKILL.md`)
      const front = /^---\nname: (.+)\ndescription: (.+)\n---\n/.exec(skill)
      expect(front?.[1], name).toBe(name)
      expect(front?.[2]?.length, name).toBeGreaterThan(40)
      for (const section of [
        "## Trigger",
        "## Inputs",
        "## Commands",
        "## Stop when",
        "## Expected output",
        "## Cleanup",
      ])
        expect(skill, `${name}: ${section}`).toContain(section)
    }
  })

  it("are discoverable from .claude/skills in a clean checkout", () => {
    expect(realpathSync(join(ROOT, ".claude/skills"))).toBe(realpathSync(join(ROOT, ".agents/skills")))
    expect(readlinkSync(join(ROOT, ".claude/skills"))).toBe("../.agents/skills")
    // Not ignored, so a clone gets them.
    const paths = [".claude/skills", ...SKILLS.map((name) => `.agents/skills/${name}/SKILL.md`)]
    // check-ignore exits 1 when nothing is ignored; --non-matching prints "::" for those.
    const ignored = spawnSync("git", ["check-ignore", "--no-index", "-v", "--non-matching", ...paths], {
      cwd: ROOT,
      encoding: "utf8",
    })
      .stdout.split("\n")
      .filter((line) => line && !line.startsWith("::"))
    expect(ignored).toEqual([])
  })
})
