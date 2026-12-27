/**
 * Asks a language model what the groups that the matchers can't place are about, and leaves its answers in the
 * suggestion queue for a person. Run by hand; README.md, "Language model pass", says when and how:
 *
 *   bun scripts/group-suggestions/llm.ts --print-payload [--deny <file>]   shows what would be sent, sends nothing
 *   bun scripts/group-suggestions/llm.ts --dry-run [--deny <file>]         asks and reports, writes nothing
 *   bun scripts/group-suggestions/llm.ts [--deny <file>]                   asks, writes the suggestions and reports
 *
 * It reads the DB_* and GROUPS_LLM_* variables. The report goes to stdout and the rest to stderr.
 */
import { readFile } from "node:fs/promises"
import { parseArgs } from "node:util"
import { modelFromEnv } from "./model"
import { NO_DENYLIST, parseDenylist } from "./title-filter"

async function main() {
  const { values: args } = parseArgs({
    options: {
      "print-payload": { type: "boolean", default: false },
      "dry-run": { type: "boolean", default: false },
      deny: { type: "string" },
    },
  })
  if (args["print-payload"] && args["dry-run"]) throw new Error("Choose --print-payload or --dry-run")
  const mode = args["print-payload"] ? "print-payload" : args["dry-run"] ? "dry-run" : "write"
  const model = modelFromEnv(process.env, mode)
  const denylist = args.deny === undefined ? NO_DENYLIST : parseDenylist(await readFile(args.deny, "utf8"))

  const { DB } = await import("@/db")
  const { describePass, describePlan, planPass, runPass } = await import("./run")
  try {
    const plan = await planPass(DB, denylist)
    console.error(describePlan(plan, { ids: true }))
    if (mode === "print-payload") {
      console.log(
        JSON.stringify(
          plan.requests.map((questions) => model.payload(questions)),
          null,
          2
        )
      )
      return
    }
    const result = await runPass({ db: DB, plan, model, denylist, dryRun: mode === "dry-run" })
    console.log(describePass(plan, model, result))
    if (result.failures.length > 0) process.exitCode = 1
  } finally {
    await DB.$client.close()
  }
}

await main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error)
  process.exitCode = 1
})
