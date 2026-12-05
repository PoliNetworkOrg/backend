import { execFile } from "node:child_process"
import { promisify } from "node:util"
import { describe, expect, it } from "vitest"
import { freeSlug, projectSlugFromTitle, projectSlugSchema } from "@/utils/slug"

describe("projectSlugFromTitle", () => {
  it("gives the old website's project pages their addresses back", () => {
    // Google indexed these as old.polinetwork.org/{it,en}/projects/<slug>/
    expect(
      Object.fromEntries(
        ["WeBeepSync", "PoliAuth", "PoliDL", "PoliMi Webex Enhancer", "PoliPlease", "WebexHelper", "PoliBeepSync"].map(
          (title) => [title, projectSlugFromTitle(title)]
        )
      )
    ).toEqual({
      WeBeepSync: "webeepsync",
      PoliAuth: "poliauth",
      PoliDL: "polidl",
      "PoliMi Webex Enhancer": "polimi-webex-enhancer",
      PoliPlease: "poliplease",
      WebexHelper: "webexhelper",
      PoliBeepSync: "polibeepsync",
    })
  })

  it("drops accents, symbols and spare dashes", () => {
    expect(projectSlugFromTitle("@alpolimibot")).toBe("alpolimibot")
    expect(projectSlugFromTitle("The TOL Project")).toBe("the-tol-project")
    expect(projectSlugFromTitle("  Città  Studi — più aule!  ")).toBe("citta-studi-piu-aule")
    expect(projectSlugFromTitle(`${"a".repeat(99)} b`)).toBe("a".repeat(99))
  })

  it("always has a letter, so it can't be mistaken for an old numeric address", () => {
    expect(projectSlugFromTitle("2048")).toBe("project-2048")
    expect(projectSlugFromTitle("!!!")).toBe("project")
    expect(projectSlugFromTitle("")).toBe("project")
  })

  it("only suggests slugs that follow the rule", () => {
    for (const title of ["WeBeepSync", "2048", "!!!", "Città", "x".repeat(300), `${"1".repeat(98)} z`]) {
      expect(projectSlugSchema.safeParse(projectSlugFromTitle(title)).success, title).toBe(true)
    }
  })
})

describe("projectSlugSchema", () => {
  it.each(["webeepsync", "polimi-webex-enhancer", "app2", "2fa-helper"])("takes %s", (slug) => {
    expect(projectSlugSchema.safeParse(slug).success).toBe(true)
  })

  it.each([
    "",
    "17",
    "2-3",
    "WeBeepSync",
    "-app",
    "app-",
    "a--b",
    "città",
    "a b",
    "a".repeat(101),
  ])("refuses %j", (slug) => {
    expect(projectSlugSchema.safeParse(slug).success).toBe(false)
  })
})

describe("freeSlug", () => {
  it("numbers a taken slug from 2", () => {
    expect(freeSlug("app", new Set())).toBe("app")
    expect(freeSlug("app", new Set(["app"]))).toBe("app-2")
    expect(freeSlug("app", new Set(["app", "app-2", "app-3"]))).toBe("app-4")
  })

  it("stays within the maximum length", () => {
    const long = "a".repeat(100)
    expect(freeSlug(long, new Set([long]))).toBe(`${"a".repeat(98)}-2`)
    expect(freeSlug(long, new Set([long, `${"a".repeat(98)}-2`]))).toBe(`${"a".repeat(98)}-3`)
    const tenth = `${"a".repeat(97)}-10`
    expect(freeSlug(long, new Set([long, ...[2, 3, 4, 5, 6, 7, 8, 9].map((n) => `${"a".repeat(98)}-${n}`)]))).toBe(
      tenth
    )
  })

  it("keeps a letter when shortening would leave only digits", () => {
    const digits = `${"1".repeat(98)}-a`
    expect(freeSlug(digits, new Set([digits]))).toBe("project-2")
    expect(freeSlug(digits, new Set([digits, "project-2"]))).toBe("project-3")
    expect(projectSlugSchema.safeParse(freeSlug(digits, new Set([digits]))).success).toBe(true)
  })
})

it.skipIf(!process.env.SEED_TEST_DB_PORT)(
  "fills in existing projects' slugs, and finds, adds and edits projects by slug on real PostgreSQL",
  async () => {
    await promisify(execFile)("bun", ["--no-env-file", "tests/fixtures/project-slugs-postgres.ts"], {
      env: { PATH: process.env.PATH, SEED_TEST_DB_PORT: process.env.SEED_TEST_DB_PORT },
      timeout: 30000,
    })
  },
  35000
)
