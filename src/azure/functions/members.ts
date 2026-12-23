import { RetryHandlerOptions } from "@microsoft/microsoft-graph-client"
import { logger } from "@/logger"
import { generatePassword } from "@/utils/password"
import { withRetry } from "@/utils/wait"
import { getAzureClient } from "../client"
import { IncompleteMemberError, safeErrorDetail } from "../errors"
import { createGraphReads, type GraphGet } from "../graph-reads"
import { MAIL_DOMAIN } from "../mailbox"
import type {
  CreatedMember,
  CreateMemberInput,
  MemberCounts,
  MemberSummary,
  ParsedUser,
  ReadOptions,
  SociGroupMember,
  User,
} from "../types"

const GruppoSociID = "1c68dbb8-4ac3-4569-a886-283b5a825cbd"
const Licenses = {
  OFFICE_365: "3b555118-da6a-4418-894f-7df1e2096870",
  POWER_APPS: "5b631642-bd26-49fe-bd20-1daaa972ef80",
  POWER_AUTOMATE: "f30db892-07e9-47e9-837c-80727f46fd3d",
  NON_PROFIT_HUB: "aa2695c9-8d59-4800-9dc8-12e01f1735af",
} as const
const FlippedLicenses = Object.fromEntries(Object.entries(Licenses).map(([key, value]) => [value, key]))

/** Turns off the Graph client's own retries of 429, 503 and 504. */
const noClientRetries = () => [new RetryHandlerOptions(0, 0)]

/** GETs through the Graph client, which passes `signal` on to `fetch`. `graph-reads` retries them, not the client. */
const graphGet: GraphGet = (path, { headers, signal }) => {
  const request = getAzureClient().api(path).middlewareOptions(noClientRetries()).option("signal", signal)
  for (const [name, value] of Object.entries(headers)) request.header(name, value)
  return request.get()
}

/**
 * The process's directory reads. Every Graph write below goes through `reads.writeThrough`, so no listing read before
 * the write is shared with or kept for a caller after it.
 *
 * Writes are retried (by `withRetry`, or by the Graph client's own retries of 429/503/504) only when idempotent:
 * - `POST /users` (createMember) is not: a repeat could create a second account, or fail on the first one's address
 *   and have the caller delete a good account. Both kinds of retry are off.
 * - `POST /groups/{Soci}/members/$ref` is, as written here: "already exist" counts as done.
 * - `DELETE /groups/{Soci}/members/{id}/$ref` and `DELETE /users/{id}` are: 404 counts as done.
 * - `PATCH /users/{id}` sets the same `employeeId`, or the one password generated before the first try, every time.
 * - `POST /users/{id}/assignLicense` adds and removes the same licences every time.
 */
const reads = createGraphReads(graphGet)

const IN_POLINETWORK = "endswith(mail, '@polinetwork.org') or endswith(userPrincipalName, '@polinetwork.org')"
const PN_USERS =
  "/users?$select=displayName,mail,givenName,surname,id,assignedLicenses,employeeId" +
  `&$filter=${IN_POLINETWORK}&$count=true&$top=999`
/** Only the total: one id per request instead of every account and its licences. */
const countUsers = (filter: string) => `/users?$select=id&$filter=${filter}&$count=true&$top=1`
/** Advanced queries (`endswith`, `$count`) need it, on every page. */
const ADVANCED = { ConsistencyLevel: "eventual" }

const SUMMARY_FIELDS = ["id", "displayName", "givenName", "mail", "employeeId"]
const SOCI_USERS = `/groups/${GruppoSociID}/members/microsoft.graph.user?$select=${[...SUMMARY_FIELDS, "surname", "createdDateTime"].join(",")}&$top=999`

function hasId(value: unknown): value is { id: string } {
  return typeof value === "object" && value !== null && typeof (value as { id?: unknown }).id === "string"
}

function withIds<T>(operation: string, items: unknown[]): (Partial<T> & { id: string })[] {
  if (!items.every(hasId)) throw new Error(`Microsoft Graph ${operation} returned an object without an id`)
  return items as (Partial<T> & { id: string })[]
}

/** The users in Soci. A group can hold other objects, such as groups: `microsoft.graph.user` leaves them out. */
async function sociUsers(options: ReadOptions) {
  return withIds<SociGroupMember>("soci.members", await reads.list("soci.members", SOCI_USERS, {}, options))
}

/**
 * Every PoliNetwork account, with whether it is in Soci. The membership comes from the same read as
 * {@link getSociMembers}, so a page that needs both reads the group once.
 */
export async function getMembers(options: ReadOptions = {}): Promise<ParsedUser[]> {
  try {
    const [allPolinetworkUsers, members] = await Promise.all([
      reads
        .list("users.polinetwork", PN_USERS, ADVANCED, options)
        .then((items) => withIds<User>("users.polinetwork", items)),
      sociUsers(options),
    ])
    const memberIds = new Set(members.map((member) => member.id))

    logger.debug({ count: members.length }, "[Azure Graph API] Get members")

    return allPolinetworkUsers.map<ParsedUser>(({ assignedLicenses, ...u }) => ({
      id: u.id,
      displayName: u.displayName ?? null,
      mail: u.mail ?? null,
      givenName: u.givenName ?? null,
      surname: u.surname ?? null,
      employeeId: u.employeeId ?? null,
      isMember: memberIds.has(u.id),
      assignedLicensesIds: (assignedLicenses ?? []).map((al) => (al.skuId ? FlippedLicenses[al.skuId] : "UNKNOWN")),
    }))
  } catch (error) {
    logger.error({ error }, "[Azure Graph API] Could not get users")
    throw error
  }
}

/** How many accounts {@link getMembers} lists, and how many of them have a licence, for display. */
export async function countMembers(): Promise<MemberCounts> {
  const display = { freshness: "display" } as const
  const [accounts, licensed] = await Promise.all([
    reads.count("users.count", countUsers(IN_POLINETWORK), ADVANCED, display),
    reads.count(
      "users.countLicensed",
      countUsers(`(${IN_POLINETWORK}) and assignedLicenses/$count ne 0`),
      ADVANCED,
      display
    ),
  ])
  return { accounts, licensed }
}

/** How many groups the tenant has, for display. */
export async function countGroups(): Promise<number> {
  return reads.count("groups.count", "/groups?$select=id&$count=true&$top=1", ADVANCED, { freshness: "display" })
}

function toSummary(user: Partial<MemberSummary> & { id: string }): MemberSummary {
  return {
    id: user.id,
    displayName: user.displayName ?? null,
    givenName: user.givenName ?? null,
    mail: user.mail ?? null,
    employeeId: user.employeeId ?? null,
  }
}

/** Always read anew: the member-number workflow decides on it. */
export async function getMember(userId: string): Promise<MemberSummary | null> {
  const user = await reads.one("users.get", `/users/${encodeURIComponent(userId)}?$select=${SUMMARY_FIELDS.join(",")}`)
  return hasId(user) ? toSummary(user) : null
}

/**
 * Callers pass only validated values (integers, `localPartSchema` addresses), so the filter needs no escaping. A plain
 * filter, not an advanced query, which reads an index that can lag behind a write. Always read anew.
 */
async function findOne(operation: string, filter: string): Promise<MemberSummary | null> {
  const body = await reads.one(operation, `/users?$filter=${filter}&$select=${SUMMARY_FIELDS.join(",")}&$top=1`)
  const first = (body as { value?: unknown[] } | null)?.value?.[0]
  return hasId(first) ? toSummary(first) : null
}

export async function findByMemberNumber(assocNumber: number) {
  return findOne("users.byNumber", `employeeId eq '${assocNumber}'`)
}

export async function findByMail(mail: string) {
  return findOne("users.byMail", `userPrincipalName eq '${mail}' or mail eq '${mail}'`)
}

export async function setMemberNumber(userId: string, assocNumber: number) {
  try {
    const client = getAzureClient()
    await reads.writeThrough(() =>
      client.api(`/users/${userId}`).patch({
        employeeId: assocNumber.toString(),
      })
    )
    return { error: null }
  } catch (err) {
    return { error: JSON.stringify(err) }
  }
}

export function createMember(input: CreateMemberInput): Promise<CreatedMember> {
  return reads.writeThrough(() => provisionMember(input))
}

async function provisionMember({
  firstName,
  lastName,
  assocNumber,
  localPart,
}: CreateMemberInput): Promise<CreatedMember> {
  const client = getAzureClient()
  const password = generatePassword()
  const mail = `${localPart}@${MAIL_DOMAIN}`

  // Not idempotent: never retried, not even by the Graph client.
  const { id }: { id: string } = await client
    .api("/users")
    .middlewareOptions(noClientRetries())
    .post({
      accountEnabled: true,
      displayName: `${firstName} ${lastName}`,
      givenName: firstName,
      surname: lastName,
      usageLocation: "IT",
      employeeId: assocNumber.toString(),
      mailNickname: localPart,
      userPrincipalName: mail,
      passwordProfile: {
        forceChangePasswordNextSignIn: true,
        password,
      },
    })

  try {
    await joinSoci(id)
    await assignLicenses(id, ["OFFICE_365", "POWER_AUTOMATE"], [])
  } catch (error) {
    try {
      await removeUser(id)
    } catch (cleanupError) {
      logger.error({ error: safeErrorDetail(cleanupError), memberId: id }, "[AZURE] incomplete account cleanup failed")
      throw new IncompleteMemberError(
        { id, displayName: `${firstName} ${lastName}`, givenName: firstName, mail, employeeId: assocNumber.toString() },
        error
      )
    }
    throw error
  }

  return {
    firstName,
    lastName,
    mail,
    id,
    password,
  }
}

const statusOf = (error: unknown) => (error as { statusCode?: number }).statusCode

export async function getSociMembers(options: ReadOptions = {}): Promise<SociGroupMember[]> {
  return (await sociUsers(options)).map((user) => ({
    ...toSummary(user),
    surname: user.surname ?? null,
    createdDateTime: user.createdDateTime ?? null,
  }))
}

export async function addToSoci(userId: string) {
  await reads.writeThrough(() => joinSoci(userId))
  logger.info({ userId }, "[Azure Graph API] added to Soci")
}

/** Idempotent: a user already in Soci counts as added, so a retry after a lost answer succeeds. */
async function joinSoci(userId: string) {
  const client = getAzureClient()
  await withRetry(async () => {
    try {
      await client.api(`/groups/${GruppoSociID}/members/$ref`).post({
        "@odata.id": `https://graph.microsoft.com/v1.0/directoryObjects/${encodeURIComponent(userId)}`,
      })
    } catch (error) {
      // Graph refuses to add a member twice.
      if (statusOf(error) === 400 && /already exist/i.test((error as Error).message ?? "")) return
      throw error
    }
  })
}

export async function removeFromSoci(userId: string) {
  const client = getAzureClient()
  await reads.writeThrough(() =>
    withRetry(async () => {
      try {
        await client.api(`/groups/${GruppoSociID}/members/${encodeURIComponent(userId)}/$ref`).delete()
      } catch (error) {
        if (statusOf(error) !== 404) throw error
      }
    })
  )
  logger.info({ userId }, "[Azure Graph API] removed from Soci")
}

export async function deleteUser(userId: string) {
  await reads.writeThrough(() => removeUser(userId))
  logger.info({ userId }, "[Azure Graph API] user deleted")
}

/** Idempotent: a user already gone counts as deleted. */
async function removeUser(userId: string) {
  const client = getAzureClient()
  await withRetry(async () => {
    try {
      await client.api(`/users/${encodeURIComponent(userId)}`).delete()
    } catch (error) {
      if (statusOf(error) !== 404) throw error
    }
  })
}

export async function changePassword(userId: string) {
  const client = getAzureClient()
  const password = generatePassword()

  await reads
    .writeThrough(() =>
      withRetry(() =>
        client.api(`/users/${userId}`).patch({
          passwordProfile: {
            forceChangePasswordNextSignIn: true,
            password,
          },
        })
      )
    )
    .catch((e) => logger.error({ error: e }, "[Azure Graph API] members:changePassword ERROR"))
  logger.info("[Azure Graph API] members:changePassword OK")
}

export async function manageLicenses(
  userId: string,
  addLicenses: (keyof typeof Licenses)[],
  removeLicenses: (keyof typeof Licenses)[]
) {
  await reads.writeThrough(() => assignLicenses(userId, addLicenses, removeLicenses))
}

async function assignLicenses(
  userId: string,
  addLicenses: (keyof typeof Licenses)[],
  removeLicenses: (keyof typeof Licenses)[]
) {
  const client = getAzureClient()
  await withRetry(() =>
    client.api(`/users/${userId}/assignLicense`).post({
      addLicenses: addLicenses.map((l) => ({
        disabledPlans: [],
        skuId: Licenses[l],
      })),
      removeLicenses: removeLicenses.map((l) => Licenses[l]),
    })
  )
  logger.info("[Azure Graph API] members:manageLicenses OK")
}
