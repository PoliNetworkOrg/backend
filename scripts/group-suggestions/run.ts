import type { DB } from "@/db"
import type { SuggestionModel, Usage } from "./model"
import { type Outcome, type Proposal, type Question, readAnswers } from "./questions"
import { checkProposals, readState, type Sorted, type State, saveProposals, shortlist } from "./store"
import type { Denylist } from "./title-filter"

/** Groups in one request. More of them share the instructions, but a failed request loses them all. */
const PER_REQUEST = 10

export type Plan = { state: State; requests: Question[][]; withoutCandidates: number }

/** Reads the groups to ask about and what to ask. It writes nothing and calls nobody. */
export async function planPass(db: Pick<typeof DB, "transaction">, denylist: Denylist): Promise<Plan> {
  return db.transaction(async (tx) => {
    const state = await readState(tx, denylist)
    const all = await shortlist(tx, state)
    // With nothing to choose from the answer can only be none.
    const questions = all.filter(({ exams, labels }) => exams.length + labels.length > 0)
    const requests = Array.from({ length: Math.ceil(questions.length / PER_REQUEST) }, (_, i) =>
      questions.slice(i * PER_REQUEST, (i + 1) * PER_REQUEST)
    )
    return { state, requests, withoutCandidates: all.length - questions.length }
  })
}

export type PassResult = {
  written: boolean
  outcomes: Outcome[]
  sorted: Sorted
  usage: Usage
  /** Why some requests have no answers, with how many groups each was about. */
  failures: { groups: number; reason: string }[]
}

/** Asks the model about every group of the plan, one request at a time, then writes what is new, unless `dryRun`. */
export async function runPass(options: {
  db: Pick<typeof DB, "transaction">
  plan: Plan
  model: SuggestionModel
  denylist: Denylist
  dryRun: boolean
}): Promise<PassResult> {
  const { db, plan, model, denylist, dryRun } = options
  const outcomes: Outcome[] = []
  const failures: PassResult["failures"] = []
  const usage: Usage = { inputTokens: 0, outputTokens: 0 }
  for (const questions of plan.requests) {
    try {
      const reply = await model.ask(questions)
      usage.inputTokens += reply.usage.inputTokens
      usage.outputTokens += reply.usage.outputTokens
      if (reply.failed) failures.push({ groups: questions.length, reason: reply.failed })
      else outcomes.push(...readAnswers(questions, reply.answers, plan.state.index))
    } catch (error) {
      // What the other requests found is paid for: keep it. The next run asks about these groups again.
      failures.push({ groups: questions.length, reason: error instanceof Error ? error.message : String(error) })
    }
  }
  const proposals = outcomes.flatMap((outcome) => (outcome.status === "proposed" ? outcome.proposals : []))
  const sorted = await (dryRun ? checkProposals : saveProposals)(db, proposals, denylist)
  return { written: !dryRun, outcomes, sorted, usage, failures }
}

// --- What the script prints ---

const cell = (text: string) => text.replace(/\s+/g, " ").replaceAll("|", "\\|").trim()
/** Text that the provider wrote, as code: on GitHub it can't become a link or mention anybody. */
const quoted = (text: string) => (cell(text) ? `\`${cell(text).replaceAll("`", "'")}\`` : "")

/**
 * How many groups were left out. Never a title: it may be a person's name, and the report goes on GitHub. The ids of the
 * groups, to look them up in Admin, are for the terminal only.
 */
export function describePlan({ state, requests, withoutCandidates }: Plan, { ids }: { ids: boolean }): string {
  const skipped = [...Map.groupBy(state.skipped, ({ reason }) => reason)].map(([reason, groups]) => {
    const list = ids ? `: ${groups.map(({ platform, groupId }) => `${platform}:${groupId}`).join(", ")}` : ""
    return `- Not sent (${reason}): ${groups.length}${list}`
  })
  return [
    `- Groups asked about: ${requests.flat().length}, in ${requests.length} requests`,
    `- Without candidates, not sent: ${withoutCandidates}`,
    ...skipped,
  ].join("\n")
}

/** The report of a run, in Markdown, ready for the issue. */
export function describePass(plan: Plan, model: SuggestionModel, result: PassResult): string {
  const { outcomes, sorted, usage, failures, written } = result
  const count = (status: Outcome["status"]) => outcomes.filter((outcome) => outcome.status === status).length
  const stateOf = new Map<Proposal, string>([
    ...sorted.fresh.map((proposal) => [proposal, written ? "written" : "new"] as const),
    ...sorted.waiting.map((proposal) => [proposal, "already waiting"] as const),
    ...sorted.stale.map((proposal) => [proposal, "out of date"] as const),
  ])
  const proposed = outcomes.flatMap((outcome) => (outcome.status === "proposed" ? [outcome.proposals] : []))
  const none = outcomes.flatMap((outcome) => (outcome.status === "none" ? [outcome] : []))
  return [
    `# Group suggestions from the language model${written ? "" : " (dry run, nothing written)"}`,
    "",
    `- Model: ${model.provider}${model.model ? `, ${model.model}` : ""}`,
    describePlan(plan, { ids: false }),
    `- Proposed: ${proposed.length}; none: ${count("none")}; invalid, dropped: ${count("invalid")}; unanswered: ${count("unanswered")}`,
    `- Suggestions ${written ? "written" : "to write"}: ${sorted.fresh.length}; already waiting: ${sorted.waiting.length}; out of date: ${sorted.stale.length}`,
    `- Tokens: ${usage.inputTokens} in, ${usage.outputTokens} out`,
    ...failures.map(
      ({ groups, reason }) => `- **Failed request**, ${groups} groups without an answer: ${quoted(reason)}`
    ),
    ...(proposed.length > 0
      ? [
          "",
          "| Group | Suggestion | Codes | Confidence | Reason | State |",
          "| --- | --- | --- | --- | --- | --- |",
          ...proposed.map((proposals) => {
            const [{ group, kind, name, confidence, reason }] = proposals
            const codes = kind === "exam" ? proposals.map(({ value }) => value).join(", ") : ""
            const states = [...new Set(proposals.map((proposal) => stateOf.get(proposal) ?? ""))].join(", ")
            return `| ${[...[group.title, name, codes, confidence].map(cell), quoted(reason), states].join(" | ")} |`
          }),
        ]
      : []),
    ...(none.length > 0
      ? ["", "None:", "", ...none.map(({ group, reason }) => `- ${cell(group.title)}: ${quoted(reason)}`)]
      : []),
  ].join("\n")
}
