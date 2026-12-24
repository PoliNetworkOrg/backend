import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { afterAll, describe, expect, it } from "vitest"
import { guide } from "../scripts/agents/effect-guide"

const root = mkdtempSync(join(tmpdir(), "agent-effect-guide-"))
afterAll(() => rmSync(root, { recursive: true, force: true }))
const write = (path: string, content: string) => {
  mkdirSync(dirname(join(root, path)), { recursive: true })
  writeFileSync(join(root, path), content)
}

describe("effect:guide", () => {
  it("says when Effect is not installed", () => {
    expect(guide(root, "Service")).toMatchObject({ installed: null, sources: [] })
  })

  it("resolves the installed version, its guides, the topic's source and the local service with its test", () => {
    write("node_modules/effect/package.json", JSON.stringify({ version: "4.2.1" }))
    write("node_modules/effect/AGENTS.md", "# Effect")
    write("node_modules/effect/ai-docs/src/index.md", "# Docs")
    write("node_modules/effect/src/Context.ts", "export const Service = 1")
    write(
      "src/runtime/association-delivery.ts",
      'import * as Context from "effect/Context"\nexport class AssociationDelivery extends Context.Service<AssociationDelivery>()("x") {}'
    )
    write("tests/association-delivery.test.ts", 'import "../src/runtime/association-delivery"')
    expect(guide(root, "Service")).toEqual({
      topic: "Service",
      installed: { version: "4.2.1", root: "node_modules/effect" },
      guides: ["node_modules/effect/AGENTS.md", "node_modules/effect/ai-docs/src/index.md"],
      sources: ["node_modules/effect/src/Context.ts"],
      local: ["src/runtime/association-delivery.ts"],
      tests: ["tests/association-delivery.test.ts"],
      notes: [],
    })
  })
})
