import type { User as TUser } from "@microsoft/microsoft-graph-types"

// this is returned when `/users` is called without `$select` query
export type BasicUser = Pick<
  Required<TUser>,
  | "businessPhones"
  | "displayName"
  | "givenName"
  | "id"
  | "jobTitle"
  | "mail"
  | "mobilePhone"
  | "officeLocation"
  | "preferredLanguage"
  | "surname"
  | "userPrincipalName"
>

// this is the type representing our call to `/users`
export type User = Pick<
  Required<TUser>,
  "displayName" | "mail" | "givenName" | "surname" | "id" | "assignedLicenses" | "employeeId"
>

export type ParsedUser = {
  id: string
  displayName: string | null
  mail: string | null
  givenName: string | null
  surname: string | null
  employeeId: string | null
  isMember: boolean
  assignedLicensesIds: string[]
}

export type ParsedGroup = {
  id: string
  displayName: string
  mailAddress: string | null
  members: Array<{
    id: string
    displayName: string
  }>
}

export type CreateMemberInput = {
  firstName: string
  lastName: string
  assocNumber: number
  /** The part before `@polinetwork.org`, already validated. */
  localPart: string
}

/** The directory fields the member number workflow reads. */
export type MemberSummary = Pick<ParsedUser, "id" | "displayName" | "givenName" | "mail" | "employeeId">

/** A user in the Soci group. */
export type SociGroupMember = MemberSummary & {
  surname: string | null
  /** ISO timestamp of the account's creation. */
  createdDateTime: string | null
}

export type CreatedMember = {
  firstName: string
  lastName: string
  id: string
  mail: string
  password: string
}

/**
 * `display`: what a page shows. It may reuse a listing read moments ago, or join one in flight, unless a write through
 * the backend came after that read started. `decision`: what a write depends on (admission, member numbers): always
 * read anew. See `graph-reads.ts`.
 */
export type Freshness = "display" | "decision"

export type ReadOptions = {
  /** Defaults to `decision`. */
  freshness?: Freshness
  /** Gives up waiting; the read itself stops once every caller waiting for it has given up. */
  signal?: AbortSignal
}

export type MemberCounts = { accounts: number; licensed: number }

export type AzureDirectory = {
  /** Every PoliNetwork account. `freshness` defaults to `decision`: see {@link ReadOptions}. */
  getMembers(options?: ReadOptions): Promise<ParsedUser[]>
  /** Null when no user has this id. */
  getMember(userId: string): Promise<MemberSummary | null>
  /** Any user whose `employeeId` is this number. */
  findByMemberNumber(assocNumber: number): Promise<MemberSummary | null>
  /** Any user whose sign-in name or mail is this address. */
  findByMail(mail: string): Promise<MemberSummary | null>
  setMemberNumber(userId: string, assocNumber: number): Promise<{ error: string | null }>
  createMember(input: CreateMemberInput): Promise<CreatedMember>
  getAllGroups(): Promise<ParsedGroup[]>
  /** For display: totals Graph counts itself, without listing the accounts or the groups. */
  countMembers(): Promise<MemberCounts>
  countGroups(): Promise<number>
  /** The users in the Soci group. `freshness` defaults to `decision`: see {@link ReadOptions}. */
  getSociMembers(options?: ReadOptions): Promise<SociGroupMember[]>
  /** Adds an existing user to the Soci group; a user already in it is left as is. */
  addToSoci(userId: string): Promise<void>
  /** Removes a user from the Soci group; a user not in it is left as is. */
  removeFromSoci(userId: string): Promise<void>
  /** Deletes a user, which releases their licences; a user already gone counts as deleted. */
  deleteUser(userId: string): Promise<void>
}
