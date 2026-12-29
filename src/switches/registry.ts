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
  },
  "tg-users-cleanup": {
    title: "Delete old Telegram profiles",
    description:
      "Every night, deletes the stored profile (name, username, language) of the Telegram users the bot has not seen for 365 days. Those that a moderation record or a current grant needs stay.",
    default: false,
    deletes: true,
    permanent: false,
    reviewBy: "2027-03-31",
    waitsFor: null,
    issue: "https://github.com/PoliNetworkOrg/backend/pull/297",
  },
  "regulations-compile-cleanup": {
    title: "Delete old regulation previews",
    description:
      "Every night, deletes the regulations editor's preview compiles that nobody used for 30 days, with their PDFs. What a draft shows now, the published versions and the comparisons stay.",
    default: false,
    deletes: true,
    permanent: false,
    reviewBy: "2027-03-31",
    waitsFor:
      "The dates of use must be complete, 30 days after they started being saved in production: not before 23 January 2027.",
    issue: "https://github.com/PoliNetworkOrg/backend/pull/290",
  },
  "post-images-cleanup": {
    title: "Delete unused blog images",
    description:
      "Every night, deletes the images uploaded for a blog post that its draft hasn't shown for 7 days and no version ever published shows, with their files.",
    default: false,
    deletes: true,
    permanent: false,
    reviewBy: "2027-06-30",
    waitsFor: null,
    issue: "https://github.com/PoliNetworkOrg/backend/issues/324",
  },
  "groups-click-signals": {
    title: "Rank groups by clicks",
    description:
      "Group search also ranks by the anonymous clicks on the groups' short links, and marks the popular groups. Off, the stored clicks are ignored.",
    default: false,
    deletes: false,
    permanent: false,
    reviewBy: "2027-06-30",
    waitsFor: "The daily clicks must be collected from polinet.cc (PoliNetworkOrg/backend#214).",
    issue: "https://github.com/PoliNetworkOrg/backend/pull/304",
  },
  "groups-exam-name-search": {
    title: "Search groups by exam name",
    description:
      'Group search, on the website and in the bot, also finds the groups linked to an exam by the exam\'s Italian or English name: "Calculus 1" finds the group of Analisi e Geometria 1. Off, it reads only titles, tags and labels.',
    default: false,
    deletes: false,
    permanent: false,
    reviewBy: "2027-06-30",
    waitsFor: "Groups must be linked to their exams: the matchers' links and suggestions reviewed in Admin.",
    issue: "https://github.com/PoliNetworkOrg/backend/issues/211",
  },
  "groups-short-links-only": {
    title: "Never give the website an invite link",
    description:
      "The website gets each group's short link (polinet.cc). This decides about a group that has none, or whose new invite hasn't reached polinet.cc yet. On, the website gets no link and leaves the group out until it does. Off, it gets the Telegram or WhatsApp invite, which anyone can then collect.",
    default: false,
    deletes: false,
    permanent: false,
    reviewBy: "2027-06-30",
    waitsFor:
      "The website's groups must already open polinet.cc links, and no group's link may be pending. If polinet.cc is off, nothing is pending either, and every group would disappear.",
    issue: "https://github.com/PoliNetworkOrg/backend/issues/149",
  },
  "groups-label-auto-accept": {
    title: "Label course groups without review",
    description:
      "Every night, gives a group its course's label, or its cohort's if that label exists, when its title is the course's name, like 'Polimi Aerospaziale', and only one label fits. The website then lists the group on that course's page. Off, every label waits in the suggestions.",
    default: false,
    deletes: false,
    permanent: false,
    reviewBy: "2027-10-31",
    waitsFor: "A person must have reviewed the first run's label suggestions and found the exact ones right.",
    issue: "https://github.com/PoliNetworkOrg/backend/issues/209",
  },
  "association-credits": {
    title: "Association credits",
    description:
      "Promotions asked by associations cost credits: the request shows the cost, sending it checks the balance and approving it charges it. Off, promotions are free and nothing is checked or charged. Prices, semesters and sanctions stay on the Crediti page, where each semester is still opened by hand.",
    default: false,
    deletes: false,
    permanent: true,
    reviewBy: null,
    waitsFor: "The Direttivo must have approved the prices and the semesters on the Crediti page.",
    issue: "https://github.com/PoliNetworkOrg/backend/issues/320",
  },
  "association-promotions-bot": {
    title: "Association promotions posted by the bot",
    description:
      "A reviewer who schedules a promotion can let the bot post it in its Telegram groups at the scheduled time, and sees what happened in each. Off, no one can choose the bot and nothing is posted, not even the promotions already scheduled: turning it off stops one between a group and the next.",
    default: false,
    deletes: false,
    permanent: true,
    reviewBy: null,
    waitsFor:
      "The bot in use must answer postPromotion (telegram#177): an older one never does, and every group would need a check. Start with one promotion in one group, checked by hand.",
    issue: "https://github.com/PoliNetworkOrg/backend/issues/322",
  },
} as const satisfies SwitchRegistry

export type SwitchName = keyof typeof SWITCHES

/** The switches that start deleting data when they are turned on. */
export type DeletingSwitchName = {
  [Name in SwitchName]: (typeof SWITCHES)[Name]["deletes"] extends true ? Name : never
}[SwitchName]

/** Names that were removed. Never use one again: an old row, and the audit log, still mean the old switch. */
export const RETIRED_SWITCHES: readonly string[] = []
