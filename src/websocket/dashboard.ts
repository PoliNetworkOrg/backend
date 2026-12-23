import type { Socket } from "socket.io-client"

/**
 * What the dashboard is told has changed: which list to read again, never what is in it. Reading it goes through its
 * procedure, with the caller's permissions. Group messages and the users the bot sees are left out: they change all the
 * time.
 */
export type LiveTopic =
  /** The bot's moderation cards (`tg.moderation.*`): a new report or review, or one that was decided. */
  | "tg.moderation"
  /** The moderation log (`tg.auditLog.*`): bans, kicks and mutes, by people and by the bot. */
  | "tg.auditLog"
  /** The groups the bot is in (`tg.groups.*`): joined, left, renamed, hidden. */
  | "tg.groups"
  /** Grants (`tg.grants.*`): given, or interrupted here or in Telegram. */
  | "tg.grants"
  /** Reports of broken links and missing groups, from the website (`web.reports.*`). */
  | "web.reports"

// the backend tells the dashboard's server, on the DASHBOARD_NAMESPACE namespace
export interface ToDashboard {
  changed: (topic: LiveTopic) => void
}

// the dashboard's server has nothing to say
export type FromDashboard = Record<string, never>

export type DashboardSocket = Socket<ToDashboard, FromDashboard>
