/**
 * The backend's switches: features that Master Admins turn on and off in Admin, without a deploy. README.md,
 * "Switches", says how to add one and how to remove one. No imports: routers and services load this without opening the
 * database.
 */

type Definition = {
  /** For Admin, in English, for someone who doesn't know the code. So is `description`. */
  readonly title: string
  readonly description: string
  /** The safe value, used while nothing is stored. */
  readonly default: boolean
  /** Turning it on starts deleting data. It then needs a count in `src/switches/deletions.ts`. */
  readonly deletes: boolean
  /** One sentence: what must be true before turning it on. */
  readonly waitsFor: string | null
  /** The issue or pull request that introduced it. */
  readonly issue: string
  /** The environment variable (`on` or `off`) that decided before, copied at startup until a person decides. */
  readonly legacyEnv?: string
}

/** A switch that isn't permanent says when ("YYYY-MM-DD") to remove it, and its losing path, from the code. */
export type SwitchDefinition = Definition &
  ({ readonly permanent: true; readonly reviewBy: null } | { readonly permanent: false; readonly reviewBy: string })

export type SwitchRegistry = Readonly<Record<string, SwitchDefinition>>

export const SWITCHES = {
  "tg-dashboard-actions": {
    title: "Telegram actions from Admin",
    description:
      "Lets moderators press a moderation card's buttons in Admin. Off, the cards stay visible and work in Telegram.",
    default: true,
    deletes: false,
    permanent: true,
    reviewBy: null,
    waitsFor: null,
    issue: "https://github.com/PoliNetworkOrg/backend/pull/282",
    legacyEnv: "TG_DASHBOARD_ACTIONS",
  },
} as const satisfies SwitchRegistry

export type SwitchName = keyof typeof SWITCHES

/** The switches that start deleting data when they are turned on. */
export type DeletingSwitchName = {
  [Name in SwitchName]: (typeof SWITCHES)[Name]["deletes"] extends true ? Name : never
}[SwitchName]

/** Names that were removed. Never use one again: an old row, and the audit log, still mean the old switch. */
export const RETIRED_SWITCHES: readonly string[] = []
