import type { MonthCounts } from "@/utils/calendar"
import type * as C from "./contract"
import type { RoleCommand } from "./roles"

/** The signed-in dashboard user, as the access snapshot sees them. */
export type Viewer = {
  sub: string
  telegramId: string | null
  can: (permission: string) => boolean
  /** Whether they hold the role in Auth, directly or through a parent role. */
  holdsRole: (role: string) => boolean
  /** Another account's permissions and roles now, from the same snapshot; null when there is none to read. */
  access: (sub: string) => Actor | null
  /**
   * The Telegram ID the snapshot lists for an account; null when it lists none. The snapshot leaves out accounts
   * without a permission, so People asks it only about those the role directory doesn't list.
   */
  linkedTelegram: (sub: string) => string | null
  /**
   * The Microsoft 365 object ID of the PoliNetwork APS account linked to an account, as the snapshot lists it; null when
   * it lists none. Like `linkedTelegram`, the snapshot leaves out accounts without a permission.
   */
  entraObjectId: (sub: string) => string | null
}
/** Whoever a role change acts as, as Auth checks it. */
export type Actor = Pick<Viewer, "sub" | "can" | "holdsRole">

export type Person = {
  id: string
  firstName: string
  lastName: string
  /** Only for sending invites. Never used to match accounts. */
  contactEmail: string | null
  phone: string | null
  notes: string | null
  /** The login account the record is linked to. */
  accountSub: string | null
  /** When and how it was linked, and by whom (`auth` for a record created from a role held in Auth). */
  linkedAt: string | null
  linkedBy: string | null
  linkMethod: "invite" | "manual" | "auth" | null
  createdBy: string
  createdAt: string
  updatedBy: string
  updatedAt: string
  /** Their Politecnico course (`courses`), or null. */
  courseCode: number | null
  campus: C.CampusId | null
  otherAssociations: string[]
  representativeRoles: C.RepresentativeRole[]
  /** The seat, with the `other` role. */
  representativeOther: string | null
  /** Why HR should look at the record (e.g. after an account merge), or null. */
  needsAttention: string | null
}

export type Assignment = {
  id: string
  personId: string
  kind: (typeof C.ASSIGNMENT_KINDS)[number]
  team: C.TeamId | null
  teamRole: (typeof C.TEAM_ROLES)[number] | null
  capoScope: string | null
  /** For `admin`: the person record of their Capo Admin. */
  capoOfReferenceId: string | null
  fields: C.TeamFields
  since: string
  endedOn: string | null
  endReason: string | null
  /** The sub of whoever made it; `auth` when it was made by hand in PoliNetwork Auth. */
  assignedBy: string
  change: "start" | "end"
  status: (typeof C.ASSIGNMENT_STATUSES)[number]
  refusal: string | null
  /** The role command that carries `change` to Auth, while `status` is `sent`. */
  commandId: string | null
}

/** A role command waiting in, or answered from, the outbox to PoliNetwork Auth. */
export type StoredCommand = {
  id: string
  personId: string
  request: RoleCommand
  /**
   * `grant` sends roles that waited for the account (at linking, or approved since): Auth refusing one leaves it
   * waiting for approval instead of ending it. `unlink` revokes the record's roles, then detaches the account once
   * Auth confirms.
   */
  purpose: "roles" | "grant" | "unlink"
  status: "queued" | "applied" | "refused"
  attempts: number
  error: string | null
  createdAt: string
  answeredAt: string | null
  /** The bulk call that queued it; null for a single-row call. */
  batchId: string | null
}

export type InviteRevokeReason = "linked" | "replaced" | "revoked"

export type Invite = {
  id: string
  personId: string
  tokenHash: string
  email: string
  sentBy: string
  sentAt: string
  expiresAt: string
  revokedAt: string | null
  /** Why it closed before being accepted: linked by other means, replaced by a newer invite, or withdrawn. */
  revokeReason: InviteRevokeReason | null
  acceptedAt: string | null
  acceptedBy: string | null
}

export type Mail = {
  id: string
  personId: string
  to: string
  subject: string
  /** The body. An invite's link is redacted once the email is sent, failed or cancelled: see `settleMail`. */
  text: string
  /**
   * `pending` also while it waits to be tried again after a transient failure (`error` says which, `retryAt` when);
   * `cancelled`: never sent, since what it was for closed first (an invite withdrawn or replaced).
   */
  status: "pending" | "sending" | "sent" | "failed" | "cancelled"
  attemptedAt: string | null
  error: string | null
  /** How many times the outbox has tried to send it. */
  attempts: number
  /** Not before this, after a transient failure. */
  retryAt: string | null
}

export type Activity = { personId: string; actor: string; text: string; at: string }

/** My area's setup checklist choices of one account, whether or not it has a record (see `C.MyChecklist`). */
export type Checklist = {
  /** The account's `sub`. */
  id: string
  notSocio: boolean
  passkeyDismissed: boolean
  doneSince: string | null
  updatedAt: string
}

/** Everything but the activity history, which is append-only and read per person. */
export type PeopleState = {
  persons: Record<string, Person>
  assignments: Record<string, Assignment>
  commands: Record<string, StoredCommand>
  invites: Record<string, Invite>
  mail: Record<string, Mail>
  /** By account `sub`. */
  checklists: Record<string, Checklist>
  /** Politecnico's courses by code: reference data People reads and never writes. */
  courses: Record<string, C.Course>
  /**
   * `roleRevision` advances whenever Auth confirms or refuses a role change; `person` is the last person ID
   * given; `directoryReadAt` is when the last directory read applied to the register started, in milliseconds.
   */
  counters: Record<string, number>
}
export const emptyState = (): PeopleState => ({
  persons: {},
  assignments: {},
  commands: {},
  invites: {},
  mail: {},
  checklists: {},
  courses: {},
  counters: {},
})

export type UnitOfWork = {
  state: PeopleState
  /** Activity entries written in this transaction; the store only ever appends them. */
  activity: Activity[]
  /**
   * Records folded into another in this transaction (see `absorb` and `persons.merge`): their history moves to `into`,
   * and the store deletes them. Their rows must have moved to `into` first, except duplicate assignments of either
   * record, which the store deletes.
   */
  merges: { from: string; into: string }[]
  /**
   * Records deleted in this transaction (`persons.delete`), with every row of theirs removed from the state: the store
   * deletes them and their history. Records merged into another and these are the only rows the store ever deletes.
   */
  deletes: string[]
  /**
   * Accounts merged into another in Auth in this transaction (`applyAccountMerge`): their checklist, folded into the
   * other account's, is the only checklist row the store deletes.
   */
  mergedAccounts: string[]
  /**
   * The account a subject belongs to now, read in this transaction: itself, unless Auth merged it into another
   * (`common_merged_subjects`). A merge committed while this transaction waited for People's lock is seen.
   */
  accountOf: (sub: string) => Promise<string>
  /** A record's saved history, newest first, read in this transaction. */
  history: (personId: string) => Promise<Activity[]>
}
export interface PeopleStore {
  /** One serialized write transaction over the register. */
  transaction<T>(fn: (uow: UnitOfWork) => Promise<T>): Promise<T>
  /** A person's activity history, newest first. */
  activity(personId: string): Promise<Activity[]>
  /**
   * Politecnico's courses, active or not, in no particular order: one read of the reference table, outside the
   * register's transaction and its lock. People never writes them, so nothing a People transaction holds can change
   * them. Each call returns new objects the caller may change.
   */
  listCourses(): Promise<C.Course[]>
  /**
   * `counters.roleRevision` as last committed, without the register's lock: it may be older than a transaction still
   * running, never newer. Read before asking Auth, an older one only makes that answer look stale.
   */
  roleRevision(): Promise<number>
  /**
   * What the outbox has to do at `at`, as last committed, without the register's lock. A hint: the transactions that
   * act on it check each row again under the lock, and work committed after this read waits for the next run.
   */
  outbox(at: Date): Promise<OutboxDue>
  /**
   * The dashboard's numbers, each one statement over `people_assignments` as last committed, without the register's
   * lock. Roles in a team that no longer exists are left out of the volunteers, as everywhere they are listed.
   */
  counts(): Promise<C.PeopleCounts>
  /** How many volunteers there were at the end of each of the last `months` months (now, for the current one). */
  volunteersByMonth(now: Date, months: number): Promise<MonthCounts>
  /** Current roles waiting for approval. */
  awaitingApproval(): Promise<number>
}

/** How long an email may stay `sending` before the outbox settles it as failed with an unknown outcome. */
export const MAIL_STUCK_MS = 10 * 60_000

/** The outbox's due work, read by {@link PeopleStore.outbox}. */
export type OutboxDue = {
  /** Queued role commands, oldest first. */
  commands: { id: string; createdAt: string }[]
  /** Pending emails due: never tried, or whose retry time has come. */
  mail: number
  /** When the oldest of them was queued (its invite's `sentAt`); null when none is due. */
  oldestMailAt: string | null
  /** Emails `sending` for longer than {@link MAIL_STUCK_MS}, whose outcome the outbox settles as unknown. */
  stuck: number
}

/** A login account in the IdP directory. */
export type Account = {
  sub: string
  name: string
  email: string | null
  /** True for the association's directory name, false for a self-declared one; absent when Auth doesn't say. */
  nameVerified?: boolean
}
