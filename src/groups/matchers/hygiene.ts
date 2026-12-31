import { duplicateKey, type GroupPlatform, NO_RECO_LABEL } from "@/groups/ranking"
import type { SuggestionConfidence } from "@/groups/suggestion-kinds"

/* Groups nobody should be sent to: tests, closed groups and copies (README.md, "Reserved labels"). */

export type JunkMatch = { confidence: SuggestionConfidence; reason: string }

const CLOSED = /\bgruppo chiuso\b|\b(?:closed group|group closed)\b|[([]\s*(?:chiuso|closed)\s*[)\]]/i
const COPY = /[([]\s*(?:duplicated?|duplicat[oi]|doppione)\s*[)\]]/i
const OTHER_GROUP = /\buse the other(?: group)?\b|\bus(?:a|ate) l['’]altro\b/i
/** A group made to try something: "TEST BOT TS", "gruppo test 2". */
const TRIAL = /^\P{L}*(?:(?:gruppo|group|search)\s+)?(?:di\s+)?test\b/iu
const TEST = /\bTEST\b/
/** Tests that people sit: the entrance test, by any of its names, and language ones. */
const REAL_TEST =
  /\b(?:ingress\w*|ammission\w*|admission\w*|tolc?|arched|ofa|preparazion\w*|architettura|design|ingegneria|engineering|medicina|inglese|english|toefl|ielts)\b/i
/** What is left of a trial's title when it says nothing else. */
const TRIAL_WORDS = /\b(?:gruppo|group|di|test|bot|prova|\d+)\b|\P{L}+/giu

/** Whether a title says that its group is a test, closed or replaced by another one. */
export function matchJunk(title: string): JunkMatch | null {
  if (CLOSED.test(title)) return { confidence: "high", reason: "The title says that the group is closed" }
  if (COPY.test(title)) return { confidence: "high", reason: "The title says that the group is a duplicate" }
  if (OTHER_GROUP.test(title)) return { confidence: "high", reason: "The title sends people to another group" }
  if ((TRIAL.test(title) || TEST.test(title)) && !REAL_TEST.test(title))
    return {
      confidence: title.replace(TRIAL_WORDS, "") === "" ? "high" : "medium",
      reason: "The title says that the group is a test",
    }
  return null
}

export type TitledGroup = {
  platform: GroupPlatform
  groupId: number
  title: string
  link: string | null
  labels: readonly string[]
}
export type DuplicateMatch = { group: TitledGroup; kind: "hide" | "no_reco"; reason: string }

/**
 * The groups of one platform with equal titles, all of them, so that a person picks the one to keep. A Telegram and a
 * WhatsApp group with one title are a pair, not copies, and so are two groups whose labels differ: they say what sets
 * the groups apart. Nobody can join a group without a link, so that one is proposed to be hidden.
 */
export function findDuplicates(groups: readonly TitledGroup[]): DuplicateMatch[] {
  const candidates = groups.filter(({ title, labels }) => duplicateKey(title) && !labels.includes(NO_RECO_LABEL))
  const sets = Map.groupBy(candidates, ({ platform, title }) => `${platform}:${duplicateKey(title)}`)
  const identity = (group: TitledGroup) => [...group.labels].sort().join(" ")
  return [...sets.values()].flatMap((set) =>
    set.flatMap((group) => {
      const copies = set.filter(
        (other) =>
          other !== group && (!other.labels.length || !group.labels.length || identity(other) === identity(group))
      )
      if (copies.length === 0) return []
      const others = copies.length === 1 ? "another group" : `${copies.length} other groups`
      const kind = group.link === null ? ("hide" as const) : ("no_reco" as const)
      const why = kind === "hide" ? ", and no link" : ""
      return [{ group, kind, reason: `Same title as ${others}${why}: keep one of them` }]
    })
  )
}
