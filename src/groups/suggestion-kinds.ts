/** What a suggestion proposes (README.md, "Suggestions"). No imports: the schema and the matchers share it. */
export const SUGGESTION_KIND = ["exam", "label", "label_course", "hide", "no_reco"] as const
export type SuggestionKind = (typeof SUGGESTION_KIND)[number]

export const SUGGESTION_STATUS = ["pending", "accepted", "rejected"] as const
export type SuggestionStatus = (typeof SUGGESTION_STATUS)[number]

/** Who proposed it. A link can also be made by hand. */
export const SUGGESTION_SOURCE = ["matcher", "llm"] as const
export type SuggestionSource = (typeof SUGGESTION_SOURCE)[number]
export const LINK_SOURCE = ["manual", ...SUGGESTION_SOURCE] as const
export type LinkSource = (typeof LINK_SOURCE)[number]

/** Best first. The exam matcher's three levels are the first three: exact name, fuzzy name, acronym. */
export const SUGGESTION_CONFIDENCE = ["exact", "high", "medium", "low"] as const
export type SuggestionConfidence = (typeof SUGGESTION_CONFIDENCE)[number]

/**
 * A `no_reco` suggestion's `value` says why: `no-reco` for a cohort that is over, this for a group with another's title.
 * They are two suggestions, so that keeping a copy today doesn't stop the other one when its cohort ends.
 */
export const DUPLICATE_VALUE = "no-reco:duplicate"
