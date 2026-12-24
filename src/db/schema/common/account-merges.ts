import { index, jsonb, text, timestamp } from "drizzle-orm/pg-core"
import { createTable } from "../create-table"

const at = (name: string) => timestamp(name, { withTimezone: true, mode: "date" })

/** What one account merge changed in the backend, kept with the event that announced it. */
export type AccountMergeSummary = {
  people: string[]
  regulations: { memberships: number; mergedMemberships: number; deleghe: number; revokedDeleghe: number }
  esign: { profile: "copied" | "kept" | "none"; signers: number; jobs: number }
  /** Association records that named `from`; absent on merges applied before the portal. */
  associations?: number
  /** Projects `from` managed and requests it sent; absent on merges applied before the Progetti portal. */
  projects?: { owners: number; requests: number; closedClaims: number }
  /** Dashboard sections `from` had starred; absent on merges applied before favorites. */
  favorites?: number
}

/**
 * The account-merged events PoliNetwork Auth sent, by `jti`: each one is applied once (auth-kit `docs/contract.md`
 * §3.2). Written in the transaction that applies the merge, so a row means it was applied.
 */
export const accountMerges = createTable.common("account_merges", {
  jti: text().primaryKey(),
  fromSub: text("from_sub").notNull(),
  intoSub: text("into_sub").notNull(),
  appliedAt: at("applied_at").notNull(),
  summary: jsonb().$type<AccountMergeSummary>().notNull(),
})

/**
 * Subjects of IdP users merged into another, and the user they now belong to, as Auth keeps them. Columns recording
 * who did something keep the old subject: names and rights resolve it through this table. A chain of merges
 * (`B` into `A`, then `A` into `C`) always points at the last user.
 */
export const mergedSubjects = createTable.common(
  "merged_subjects",
  {
    sub: text().primaryKey(),
    intoSub: text("into_sub").notNull(),
    mergedAt: at("merged_at").notNull(),
  },
  (t) => [index("common_merged_subjects_into_idx").on(t.intoSub)]
)
