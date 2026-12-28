import { bigint, integer, varchar } from "drizzle-orm/pg-core"
import { timeColumns } from "@/db/columns"
import { createTable } from "../create-table"

export const groupLinkReportTypes = ["broken_link", "missing"] as const
export const groupLinkReportStatuses = ["pending", "resolved", "dismissed"] as const

export const groupLinkReports = createTable.web("group_link_reports", {
  id: integer().primaryKey().generatedAlwaysAsIdentity(),
  groupId: bigint("group_id", { mode: "number" }),
  type: varchar("type", { length: 2, enum: ["tg", "wa"] }),
  reportType: varchar("report_type", { length: 32, enum: groupLinkReportTypes }).notNull(),
  /** What the website showed: the group's short URL, or an invite link. */
  reportedLink: varchar("reported_link", { length: 256 }),
  /**
   * The invite link a broken link is about: `reportedLink` if it is one, otherwise the one its short URL led to when it
   * was reported. Null if that was unknown, and in the reports from before this column, whose `reportedLink` is the invite.
   */
  inviteLink: varchar("invite_link", { length: 256 }),
  label: varchar("label", { length: 256 }),
  details: varchar("details", { length: 500 }),
  status: varchar("status", { length: 16, enum: groupLinkReportStatuses }).notNull().default("pending"),
  ...timeColumns,
})
