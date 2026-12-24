import { randomBytes, randomUUID } from "node:crypto"
import { TRPCError } from "@trpc/server"
import type { AccountSocio } from "@/soci/contract"
import { ReasonError } from "@/utils/reason"
import {
  type DeletedSnapshot,
  deletedSnapshot,
  deleteRecord,
  deletionProblem,
  mergeProblem,
  mergeRecords,
} from "./cleanup"
import * as C from "./contract"
import { UNLINK_CANCELLED } from "./merge"
import {
  absorb,
  applyProfile,
  assignmentsOf,
  assignmentView,
  automatic,
  checklistOf,
  clearCapoReferences,
  closeInvite,
  confirmed,
  confirmedOf,
  current,
  fail,
  find,
  general,
  hash,
  inviteMail,
  lastInvite,
  leadsOf,
  log,
  nameOf,
  newAssignment,
  newPerson,
  newProfile,
  openInvite,
  own,
  queueMail,
  record,
  ref,
  requireGeneral,
  requireOwn,
  requireSelf,
  romeDay,
  row,
  settleMail,
  type TelegramLinks,
  telegramOf,
  today,
  touch,
  validateFields,
  waiting,
} from "./model"
import {
  bindingsOf,
  type Concept,
  conceptOf,
  isBound,
  type PeopleRoles,
  RoleChangeError,
  type RoleCommand,
  type RoleDirectory,
  type RoleResult,
  rolesFor,
} from "./roles"
import { type BoundRole, peopleRoleChangeProblem } from "./rules"
import { reconcile, syncDirectory } from "./sync"
import {
  type Account,
  type Actor,
  type Assignment,
  MAIL_STUCK_MS,
  type PeopleStore,
  type Person,
  type StoredCommand,
  type UnitOfWork,
  type Viewer,
} from "./types"

/** The Libro Soci entries of some PoliNetwork APS accounts, by Microsoft 365 object ID; one without is left out. */
export type SocioLookup = (entraObjectIds: string[]) => Promise<Map<string, AccountSocio>>

const longDate = (iso: string) =>
  new Intl.DateTimeFormat("it-IT", { timeZone: "Europe/Rome", day: "numeric", month: "long", year: "numeric" }).format(
    new Date(iso)
  )
/** A date in the (English) error messages, in Rome like the rest of People: "1 November 2026". */
const messageDate = (iso: string) =>
  new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Rome", day: "numeric", month: "long", year: "numeric" }).format(
    new Date(iso)
  )
/** The invite email. Any account will do: the link is the proof, not the address it was sent to. */
function inviteText(p: Person, url: string, expiresAt: string) {
  return [
    `Ciao ${p.firstName},`,
    "",
    "ti abbiamo aggiunto al registro delle persone di PoliNetwork. Per collegarlo al tuo account, apri questo link e accedi:",
    "",
    url,
    "",
    "Usa l'account con cui entrerai nella dashboard: quello PoliNetwork se fai parte dei soci, altrimenti un qualsiasi account Google. Non deve per forza essere questo indirizzo.",
    "",
    `Il link funziona una sola volta e scade il ${longDate(expiresAt)}. Se non sai di cosa si tratta, ignora questa email.`,
  ].join("\n")
}

export type PeopleOptions = {
  store: PeopleStore
  /** Dashboard origin, for links in emails. */
  dashboardUrl: string
  now?: () => Date
  /** IdP login accounts, to link a record by hand. */
  directory: () => Promise<Account[]>
  /** Who holds the roles bound to People, and changes to them; null when Auth isn't configured. */
  peopleRoles: PeopleRoles | null
  /**
   * The current username of each Telegram user the bot knows (`tg_users`), by Telegram ID: `null` for a user it knows
   * without one. A user the bot never saw is left out.
   */
  telegramUsernames: (ids: string[]) => Promise<Map<string, string | null>>
  /**
   * The Libro Soci, to show whether a person is a socio. The join is made at read time through the linked account's
   * PoliNetwork APS account, never stored. Without it, nobody is.
   */
  socios?: SocioLookup
  /**
   * Sends an email, or throws Graph's error. It doesn't retry on its own: the outbox does, and aborts `signal` when it
   * stops waiting, so that a request it gave up on isn't sent later.
   */
  sendMail: (
    mail: { id: string; to: string; subject: string; text: string },
    options: { signal: AbortSignal }
  ) => Promise<void>
  /**
   * How many emails the outbox sends a minute (default {@link MAIL_PER_MINUTE}): Exchange Online accepts about 30 a
   * minute from one mailbox.
   */
  mailPerMinute?: number
  /** How long to wait for `sendMail` before trying the email again later (default {@link MAIL_TIMEOUT_MS}). */
  mailTimeoutMs?: number
  /**
   * How long a call sends its role commands to Auth before answering (default {@link DELIVERY_BUDGET_MS}); the outbox
   * sends the rest, and a bulk call's batch ID tells how they went.
   */
  deliveryBudgetMs?: number
}

/** The outbox's default pace, under Exchange Online's limit of about 30 messages a minute per mailbox. */
export const MAIL_PER_MINUTE = 20
/** How many times the outbox tries to send an email that fails for a transient reason, all within an hour. */
export const MAIL_ATTEMPTS = 5
/** The longest wait before the next attempt, even when Graph asks for a longer one: 4 waits stay well under an hour. */
const MAIL_MAX_BACKOFF_MS = 12 * 60_000
/** How long the outbox waits for Graph to take an email, before trying it again later. */
export const MAIL_TIMEOUT_MS = 30_000
class MailTimeout extends Error {
  constructor(ms: number) {
    super(`Microsoft Graph didn't answer within ${ms / 1000} seconds`)
  }
}
/** Runs `send`, and cancels it after `ms`: it then fails with a {@link MailTimeout}. */
async function withTimeout(send: (signal: AbortSignal) => Promise<void>, ms: number) {
  const controller = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.race([
      send(controller.signal),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new MailTimeout(ms))
          controller.abort()
        }, ms)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}
/** The HTTP status of a Graph error; -1 when the request got no answer. */
const statusOf = (error: unknown) =>
  typeof error === "object" && error && "statusCode" in error && typeof error.statusCode === "number"
    ? error.statusCode
    : null
/** Graph's message, or its HTTP status when it gave none (e.g. a gateway's HTML error page). */
function messageOf(error: unknown) {
  if (error instanceof Error && error.message) return error.message
  const status = statusOf(error)
  return status !== null && status > 0 ? `Microsoft Graph answered HTTP ${status}` : String(error)
}
/**
 * Whether a failed send may work later: Graph's throttling (429), its server errors (5xx), no answer, or a timeout.
 * Anything else (an address Graph refuses, the sender's mailbox refused) fails the email for good.
 */
function transient(error: unknown) {
  if (error instanceof MailTimeout) return true
  const status = statusOf(error)
  return status !== null && (status === 429 || status >= 500 || status === -1)
}
/** How long to wait after the `attempt`th failure: 1, 2, 4, 8 minutes, or what Graph's Retry-After asks, at most 12. */
function backoff(attempt: number, error: unknown) {
  const headers = (typeof error === "object" && error && "headers" in error ? error.headers : null) as {
    get?: (name: string) => string | null
  } | null
  const asked = typeof headers?.get === "function" ? Number(headers.get("retry-after")) * 1000 : Number.NaN
  return Math.min(MAIL_MAX_BACKOFF_MS, Math.max(2 ** (attempt - 1) * 60_000, Number.isFinite(asked) ? asked : 0))
}
/** How many of Auth's answers to role commands are saved together. */
const DELIVERY_CHUNK = 25
/** Well within the dashboard's request timeout, even for a slow Auth. */
export const DELIVERY_BUDGET_MS = 20_000
/** How long the minute's sweep sends role commands, before it sends the mail. */
const SWEEP_BUDGET_MS = 30_000
/** What the outbox found due when a {@link PeopleService.deliverPending} run started. */
export type OutboxRun = {
  /** Nothing was due: the run entered no People transaction. */
  idle: boolean
  /** Queued role commands. */
  commands: number
  /** Emails due. */
  mail: number
  /** Emails left `sending` by an interrupted run, settled as failed. */
  stuck: number
  /** How long the oldest queued role command had waited, in milliseconds; null when none. */
  oldestCommandMs: number | null
  /** How long the oldest email due had waited since it was queued, in milliseconds; null when none. */
  oldestMailMs: number | null
}
/** Thrown inside a dry run's transaction with its result, so that nothing it changed is saved. */
class DryRun<T> {
  constructor(readonly result: T) {}
}
/** Where each delivered command stands, by ID, with Auth's refusal (or a still-held unlink) when there is one. */
type Delivered = Map<string, { refusal: RoleChangeError | null; status: StoredCommand["status"]; error: string | null }>
/** A bulk row without its index. */
type Outcome = Omit<C.PersonBulkRow, "index">
/** Lowercase, without accents and repeated spaces: how two spellings of a name are compared. */
const fold = (value: string) => value.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().replace(/\s+/g, " ").trim()

/** How long People reuses Auth's answer about who holds which role. It stores no copy of it. */
export const DIRECTORY_TTL_MS = 15_000
/** Past this without an answer, People refuses to work rather than decide who holds a role from an old one. */
export const DIRECTORY_MAX_AGE_MS = 60 * 60_000
const WAITING = "A role change for this person is still waiting for PoliNetwork Auth: try again in a minute."
/** Why an assignment ended when Auth took its role back for an unlink that then found other roles held. */
const TAKEN_BACK = "Taken back in PoliNetwork Auth to unlink the account"

const AUTH_DOWN =
  "PoliNetwork Auth can't be reached, so People can't tell who holds which role. Try again in a few minutes."
/** The binding of an assignment's role, e.g. `team:it:lead`. */
const bindingOf = (a: Assignment) => (a.kind === "team" ? `team:${a.team}:${a.teamRole}` : a.kind)
/** A failed check as a bulk row's reason and message. */
function rowFailure(error: unknown): { reason?: C.PeopleReason; message: string } {
  if (error instanceof TRPCError && error.cause instanceof ReasonError)
    return { reason: error.cause.reason as C.PeopleReason, message: error.message }
  throw error
}
/**
 * Runs one row of a bulk call: a failed check makes the row `failed`, or `skipped` for the reasons that mean it is done
 * already, and any other error fails the whole call.
 */
function attempt(personId: string | null, fn: () => Outcome, done: C.PeopleReason[] = []): Outcome {
  try {
    return fn()
  } catch (error) {
    const failure = rowFailure(error)
    return { personId, status: failure.reason && done.includes(failure.reason) ? "skipped" : "failed", ...failure }
  }
}
const refusalCode = (status: number) =>
  status === 403 ? "FORBIDDEN" : status === 404 ? "NOT_FOUND" : status === 409 ? "CONFLICT" : "PRECONDITION_FAILED"

export function createPeopleService(options: PeopleOptions) {
  const { store, dashboardUrl, peopleRoles } = options
  const lookup: SocioLookup = options.socios ?? (async () => new Map())
  /**
   * The Libro Soci entries of some accounts, or null when the register can't be read: callers then leave the socio out,
   * as for a viewer without `soci:read`, rather than say the person isn't one, and still serve the rest.
   */
  async function socios(entraObjectIds: string[]): Promise<Map<string, AccountSocio> | null> {
    if (!entraObjectIds.length) return new Map()
    try {
      return await lookup(entraObjectIds)
    } catch (error) {
      console.error("[PEOPLE] cannot read the Libro Soci, leaving the socio out:", error)
      return null
    }
  }
  const now = options.now ?? (() => new Date())
  const mailPerMinute = options.mailPerMinute ?? MAIL_PER_MINUTE
  const mailTimeout = options.mailTimeoutMs ?? MAIL_TIMEOUT_MS
  const deliveryBudget = options.deliveryBudgetMs ?? DELIVERY_BUDGET_MS
  const date = () => today(now())
  const clock = () => ({ date: date(), now: now() })

  type Read = { value: RoleDirectory; at: number; revision: number }
  /** The last good answer. Kept while stale, as the fallback during an outage. */
  let directoryRead: Read | null = null
  let stale = false
  /** Auth's answer, from cache for {@link DIRECTORY_TTL_MS}, or the last one during a short outage. */
  async function readDirectory(fresh = false): Promise<Read | null> {
    if (!peopleRoles) return null
    const at = now().getTime()
    if (!fresh && !stale && directoryRead && at - directoryRead.at < DIRECTORY_TTL_MS) return directoryRead
    // A role change Auth confirms while it answers makes this answer older than the register. Read without the lock:
    // a revision older than a change still being saved makes this answer look stale, never the reverse.
    const revision = await store.roleRevision()
    try {
      const value = await peopleRoles.directory()
      // Answers can arrive out of order: one from a read that started earlier never replaces a later one.
      if (directoryRead && at < directoryRead.at) return directoryRead
      directoryRead = { value, at, revision }
      stale = false
    } catch (error) {
      if (fresh || !directoryRead || at - directoryRead.at > DIRECTORY_MAX_AGE_MS)
        fail("PRECONDITION_FAILED", "auth_unavailable", AUTH_DOWN)
      console.error(error)
    }
    return directoryRead
  }
  const bumpRevision = (u: UnitOfWork) => {
    u.state.counters.roleRevision = (u.state.counters.roleRevision ?? 0) + 1
  }

  /** Finds the Telegram account linked to the login accounts of some records, in a {@link read}. */
  type LinkTelegram = (persons: Person[]) => TelegramLinks
  /**
   * A People transaction that shows records with their Telegram. Inside it, `telegram` finds the Telegram ID linked to
   * each record's account: from Auth's role directory, with the username Auth saw at linking, or from the access
   * snapshot, which has no username, for an account the directory doesn't list (one without a bound role). An account
   * neither lists (no bound role and no permission, e.g. one whose roles wait for approval) shows none. Once the
   * transaction is over, and its lock released, the usernames are updated from the bot's `tg_users`, which it keeps
   * current: a user it knows without a username has none. A user it never saw, or a lookup that fails, keeps Auth's.
   */
  async function read<T>(v: Viewer, fn: (u: UnitOfWork, ctx: Ctx, telegram: LinkTelegram) => T): Promise<T> {
    const found = new Map<string, NonNullable<C.Telegram>>()
    const result = await tx((u, ctx) => {
      const users = new Map(ctx.directory?.users.map((user) => [user.sub, user]))
      return fn(u, ctx, (persons) => {
        for (const p of persons) {
          if (!p.accountSub || found.has(p.accountSub)) continue
          const user = users.get(p.accountSub)
          const id = user ? user.telegramId : v.linkedTelegram(p.accountSub)
          if (id) found.set(p.accountSub, { id, username: user?.telegramUsername ?? null })
        }
        return found
      })
    })
    if (!found.size) return result
    const current = await options
      .telegramUsernames([...new Set([...found.values()].map((link) => link.id))])
      .catch((error: unknown) => {
        // Not the error itself: the query's parameters, which it quotes, are People's Telegram IDs.
        const cause = error instanceof Error && error.cause instanceof Error ? error.cause.message : null
        console.error("[PEOPLE] cannot read Telegram usernames from tg_users, showing Auth's:", cause)
        return new Map<string, string | null>()
      })
    for (const link of found.values()) {
      const username = current.get(link.id)
      if (username !== undefined) link.username = username
    }
    return result
  }
  /** Whether a row passes the list filter. */
  const kept = (filter: C.ListFilter, person: C.PersonRow) =>
    !filter?.telegram || (filter.telegram === "linked") === !!person.telegram

  /**
   * Fills each list row's `socioNumber` for a viewer with `soci:read`, through its linked account's PoliNetwork APS
   * account; leaves it out for anyone else. Rows come from a {@link read} by a People reader, so they show the account.
   */
  async function withSocioNumbers(v: Viewer, rows: C.PersonRow[]) {
    if (!general(v, "soci:read")) return
    const objectIds = new Map<C.PersonRow, string>()
    for (const r of rows) {
      const id = r.account.status === "linked" ? v.entraObjectId(r.account.sub) : null
      if (id) objectIds.set(r, id)
    }
    const found = await socios([...new Set(objectIds.values())])
    if (!found) return
    for (const r of rows) {
      const id = objectIds.get(r)
      r.socioNumber = (id ? found.get(id)?.number : null) ?? null
    }
  }
  /** Auth's name and email for an account, from the role directory or, for one it doesn't list, the account search. */
  async function accountOf(sub: string, listed: Account | undefined): Promise<Account | null> {
    if (listed) return listed
    try {
      return (await options.directory()).find((a) => a.sub === sub) ?? null
    } catch (error) {
      // The rest of the record is still worth showing: the identity says the name is unknown.
      if (!(error instanceof TRPCError)) console.error("[PEOPLE] cannot read PoliNetwork Auth's accounts:", error)
      return null
    }
  }

  type Ctx = {
    /** Auth's answer; null without Auth. */
    directory: RoleDirectory | null
    /** Sends the command once the transaction commits; `strict` fails the call when Auth refuses it. */
    send: (personId: string, command: RoleCommand, strict: boolean, purpose?: StoredCommand["purpose"]) => void
  }
  /**
   * A People transaction that first lays Auth's answer over the register, then delivers the role commands it queued.
   * `fresh` asks Auth again instead of using the cache, and fails rather than fall back on an older answer. `dryRun`
   * runs it and returns its result, then rolls it back: nothing is saved, and no command is sent. `delivered` receives
   * where each command stands once delivered, and `batchId` tags the commands it queues. Commands still queued when the
   * delivery budget runs out are left to the outbox.
   */
  async function tx<T>(
    fn: (u: UnitOfWork, ctx: Ctx) => Promise<T> | T,
    {
      fresh = false,
      dryRun = false,
      delivered,
      batchId = null,
    }: { fresh?: boolean; dryRun?: boolean; delivered?: Delivered; batchId?: string | null } = {}
  ): Promise<T> {
    const read = await readDirectory(fresh)
    const deliveries: { id: string; strict: boolean }[] = []
    const run = store.transaction(async (u) => {
      if (read) {
        // An older answer than the register's last confirmation, or than the last answer applied (by this or
        // another instance), would undo it: read again next time.
        const { roleRevision = 0, directoryReadAt = 0 } = u.state.counters
        if (read.revision !== roleRevision || read.at < directoryReadAt) {
          stale = true
          if (fresh)
            fail("CONFLICT", "auth_changed", "PoliNetwork Auth changed a role while People was reading it: try again.")
        } else {
          syncDirectory(u, read.value, clock())
          u.state.counters.directoryReadAt = read.at
        }
      }
      const result = await fn(u, {
        directory: read?.value ?? null,
        send(personId, command, strict, purpose = "roles") {
          u.state.commands[command.id] = {
            id: command.id,
            personId,
            request: command,
            purpose,
            status: "queued",
            attempts: 0,
            error: null,
            createdAt: now().toISOString(),
            answeredAt: null,
            batchId,
          }
          deliveries.push({ id: command.id, strict })
        },
      })
      if (dryRun) throw new DryRun(result)
      return result
    })
    const result = await run.catch((error: unknown) => {
      if (error instanceof DryRun) return error.result as T
      throw error
    })
    if (dryRun) return result
    const answers = await deliver(
      deliveries.map((delivery) => delivery.id),
      deliveryBudget
    )
    for (const [id, answer] of answers) delivered?.set(id, answer)
    for (const delivery of deliveries) {
      const refused = answers.get(delivery.id)?.refusal
      if (refused && delivery.strict)
        fail(refusalCode(refused.status), "auth_refused", `PoliNetwork Auth refused the change: ${refused.message}`)
    }
    return result
  }

  /**
   * Sends queued role commands to Auth, one after the other, and applies its answers. The register is read once before,
   * and written once per {@link DELIVERY_CHUNK} answers, so that a crash midway loses at most that many. A command without an answer stays queued, and the sweep
   * sends it again with the same ID, which Auth applies at most once. Returns where each command stands, with Auth's
   * refusal, if any. Once `budget` milliseconds have passed, it sends no further command (always the first one): the rest
   * stay queued for the outbox.
   */
  async function deliver(ids: string[], budget: number): Promise<Delivered> {
    const deadline = now().getTime() + budget
    const delivered: Delivered = new Map()
    if (!ids.length) return delivered
    const [pending, revision] = await store.transaction(async (u) => {
      const queued: StoredCommand[] = []
      for (const id of ids) {
        const command = u.state.commands[id]
        if (command?.status === "queued") queued.push(structuredClone(command))
        // Answered meanwhile (by the sweep, or another instance): say how.
        else if (command) delivered.set(id, { refusal: null, status: command.status, error: command.error })
      }
      return [queued, u.state.counters.roleRevision ?? 0] as const
    })
    if (!pending.length || !peopleRoles) return delivered
    let expected = revision
    let sent = 0
    for (let start = 0; start < pending.length && sent === start; start += DELIVERY_CHUNK) {
      const answers: ({ id: string } & ({ result: RoleResult } | { failure: RoleChangeError }))[] = []
      for (const command of pending.slice(start, start + DELIVERY_CHUNK)) {
        if (sent && now().getTime() >= deadline) break
        sent++
        try {
          answers.push({ id: command.id, result: await peopleRoles.change(command.request) })
        } catch (error) {
          if (!(error instanceof RoleChangeError)) console.error(error)
          answers.push({
            id: command.id,
            failure: error instanceof RoleChangeError ? error : new RoleChangeError(503, "No answer"),
          })
        }
      }
      expected = await store.transaction(async (u) => {
        // Each answer is newer than the ones before it. An answer applied by another instance since may be newer than
        // these: then what Auth holds is left to the next directory read.
        const latest = (u.state.counters.roleRevision ?? 0) === expected
        for (const answer of answers) {
          const refusal =
            "failure" in answer ? refused(u, answer.id, answer.failure) : applied(u, answer.id, answer.result, latest)
          const command = u.state.commands[answer.id]
          delivered.set(answer.id, { refusal, status: command?.status ?? "queued", error: command?.error ?? null })
        }
        // Another instance's answer makes the next chunk's older than it too.
        return latest ? (u.state.counters.roleRevision ?? 0) : -1
      })
      stale = true
    }
    // Not sent in time: the outbox sends them.
    for (const command of pending.slice(sent))
      delivered.set(command.id, { refusal: null, status: "queued", error: null })
    return delivered
  }
  /** Applies Auth's refusal of a command, or counts an attempt it didn't answer; returns the refusal. */
  function refused(u: UnitOfWork, id: string, failure: RoleChangeError): RoleChangeError | null {
    const command = u.state.commands[id]
    const answer = failure.unanswered ? null : failure
    // Answered meanwhile (by the sweep, or another instance): what was saved is the answer.
    if (command?.status !== "queued") return command?.status === "refused" ? answer : null
    command.attempts += 1
    command.error = failure.message
    if (failure.unanswered) {
      if (command.attempts === 1)
        log(
          u,
          command.personId,
          "system",
          `PoliNetwork Auth didn't answer (${failure.message}); the change will be sent again`,
          now()
        )
      return answer
    }
    command.status = "refused"
    command.answeredAt = now().toISOString()
    if (command.purpose === "unlink") {
      // The account stays linked, with the roles Auth still holds, and any earlier refusal still shown.
      for (const a of Object.values(u.state.assignments).filter((a) => a.commandId === id))
        Object.assign(a, { status: a.refusal ? "refused" : "applied", commandId: null })
      log(u, command.personId, command.request.actor, `PoliNetwork Auth refused to unlink: ${failure.message}`, now())
      bumpRevision(u)
      return answer
    }
    const p = u.state.persons[command.personId]
    for (const a of Object.values(u.state.assignments).filter((a) => a.commandId === id)) {
      // A role that waited for the account stays, until someone who may give it approves it.
      if (command.purpose === "grant" && a.change === "start")
        Object.assign(a, { status: "needs_approval", refusal: failure.message, commandId: null })
      else {
        // A refused start never took effect; a refused end leaves the role held.
        if (a.change === "start") Object.assign(a, { endedOn: date(), endReason: "Refused by PoliNetwork Auth" })
        else Object.assign(a, { endedOn: null, endReason: null })
        Object.assign(a, { status: "refused", refusal: failure.message, commandId: null })
      }
      // A record an account merge unlinked meanwhile: the role it keeps waits for the next link, like the others.
      if (!a.endedOn && p && !p.accountSub) Object.assign(a, { status: "pending", change: "start", refusal: null })
    }
    log(
      u,
      command.personId,
      command.request.actor,
      command.purpose === "grant"
        ? `PoliNetwork Auth refused, so it waits for approval: ${failure.message}`
        : `PoliNetwork Auth refused: ${failure.message}`,
      now()
    )
    bumpRevision(u)
    return answer
  }
  /**
   * Applies Auth's confirmation of a command; `latest` when no other answer was applied since the command was read, so
   * what Auth says it holds now wins. Returns an error when an unlink found roles Auth still holds.
   */
  function applied(u: UnitOfWork, id: string, result: RoleResult, latest: boolean): RoleChangeError | null {
    const command = u.state.commands[id]
    if (command?.purpose === "unlink" && command.status === "refused" && command.error === UNLINK_CANCELLED) {
      // An account merge cancelled the unlink while it was on its way, and Auth applied it anyway: to the account
      // the record's was merged into, which no longer holds the record's roles. The record is unlinked already,
      // with its roles pending as after any unlink; the next directory read shows what that account holds now.
      Object.assign(command, { status: "applied", answeredAt: now().toISOString(), error: null })
      command.attempts += 1
      log(
        u,
        command.personId,
        "system",
        "PoliNetwork Auth applied the unlink before the merge could cancel it: the account the record's was merged into no longer holds the record's roles",
        now()
      )
      bumpRevision(u)
      return null
    }
    if (command?.status !== "queued") return null
    Object.assign(command, { status: "applied", answeredAt: now().toISOString(), error: null })
    command.attempts += 1
    const p = u.state.persons[command.personId]
    if (command.purpose === "unlink") {
      bumpRevision(u)
      if (!p) return null
      // Auth may still hold roles for the account, given since (by hand, or in Auth before a retry).
      // Detaching then would leave it that access: keep the link and show what Auth holds.
      if (bindingsOf(result.roles, result.held).length) {
        // Auth took these back, so they end while the account stays linked; `detach` brings them back as
        // pending once it is unlinked, as if this unlink had gone through.
        for (const a of Object.values(u.state.assignments).filter((a) => a.commandId === id))
          Object.assign(a, {
            endedOn: date(),
            endReason: TAKEN_BACK,
            change: "end",
            status: "applied",
            refusal: null,
            commandId: null,
          })
        // Unless another answer arrived meanwhile: this one may be older, and the next directory read settles it.
        if (latest) reconcile(u, p, result.roles, result.held, clock())
        log(u, p.id, command.request.actor, "Not unlinked: PoliNetwork Auth still holds roles for the account", now())
        return new RoleChangeError(409, "PoliNetwork Auth still holds roles for this account: unlink again")
      }
      detach(u, p, command.request.actor, command.request.reason.slice(C.UNLINK_REASON.length))
      return null
    }
    // A record unlinked by an account merge while the change was on its way: Auth applied it to the account the
    // record's was merged into, and the record's current roles wait for its next link like the others.
    const unlinked = !!p && !p.accountSub
    for (const a of Object.values(u.state.assignments).filter((a) => a.commandId === id))
      Object.assign(a, { status: unlinked && !a.endedOn ? "pending" : "applied", refusal: null, commandId: null })
    if (command.request.changes.some((c) => c.kind === "capo" && !c.active))
      clearCapoReferences(u, command.personId, command.request.actor, now())
    log(u, command.personId, command.request.actor, `PoliNetwork Auth confirmed: ${command.request.reason}`, now())
    // What Auth holds afterwards wins, for example a role still held through a parent role. Unless another
    // answer arrived meanwhile: this one may be older, and the next directory read settles it.
    if (p && latest) reconcile(u, p, result.roles, result.held, clock())
    bumpRevision(u)
    return null
  }

  /** The single role Auth binds to `binding`, or why People can't use it. */
  function boundRole(directory: RoleDirectory | null, binding: string, action: "assign" | "unassign"): BoundRole {
    if (!directory)
      fail(
        "PRECONDITION_FAILED",
        "auth_not_configured",
        "PoliNetwork Auth isn't configured here: People can't change roles."
      )
    const roles = rolesFor(directory.roles, binding)
    if (roles.length > 1)
      fail(
        "CONFLICT",
        "role_ambiguous",
        `More than one role is bound to ${binding} in PoliNetwork Auth: ask IT to keep only one.`
      )
    if (roles[0]) return roles[0]
    // An assignment from before its concept was bound only ever existed in People.
    if (action === "unassign") return { key: "", name: binding, binding, permissions: [] }
    return fail(
      "BAD_REQUEST",
      "role_unbound",
      `No role is bound to ${binding} in PoliNetwork Auth, so it can't be assigned yet: ask IT to bind one.`
    )
  }
  /** The gate for every role change, with the same rules as Auth: see `rules.ts`. */
  function authorize(ctx: Ctx, u: UnitOfWork, v: Viewer, p: Person, binding: string, action: "assign" | "unassign") {
    const role = boundRole(ctx.directory, binding, action)
    const directory = ctx.directory as RoleDirectory
    const problem = peopleRoleChangeProblem({
      actor: v,
      held: heldBy(directory, v),
      targetSub: p.accountSub,
      role,
      action,
      unknownPermissions: p.accountSub ? "defer" : "refuse",
    })
    if (problem) fail("FORBIDDEN", "role_change_forbidden", problem)
    if (waiting(u.state, p.id)) fail("CONFLICT", "auth_pending", WAITING)
  }
  /**
   * Why `actor` can't give `a` to the record's account now, by the same rules as Auth; null when they can, or when
   * only Auth can tell (no access snapshot, or a role People can't name), which then checks it when it is sent.
   */
  function grantProblem(directory: RoleDirectory | null, p: Person, a: Assignment, actor: Actor | null) {
    if (!directory || !actor) return null
    const role = rolesFor(directory.roles, bindingOf(a))
    if (role.length !== 1) return null
    return peopleRoleChangeProblem({
      actor,
      held: heldBy(directory, actor),
      targetSub: p.accountSub,
      role: role[0],
      action: "assign",
      unknownPermissions: "defer",
    })
  }

  /** What the record now wants for each concept, as Auth's command expects it. */
  function desired(u: UnitOfWork, p: Person, concepts: Concept[]): RoleCommand["changes"] {
    return concepts.map((concept) => {
      const a = current(u.state, p.id, concept)
      if (concept === "admin" || concept === "capo") return { kind: concept, active: !!a }
      return { kind: "team", team: concept.slice("team:".length) as C.TeamId, role: a?.teamRole ?? null }
    })
  }
  /**
   * After the assignments of `p` changed: a linked record sends them to Auth as one command, acting as `actor`;
   * one that isn't linked keeps them pending.
   */
  function push(
    u: UnitOfWork,
    ctx: Ctx,
    p: Person,
    changed: Assignment[],
    actor: string,
    reason: string,
    strict = true
  ) {
    // Auth never held one waiting for approval: ending it is People's alone, and keeps why it waited.
    const unheld = changed.filter((a) => a.endedOn && a.status === "needs_approval")
    for (const a of unheld) a.status = "refused"
    changed = changed.filter((a) => !unheld.includes(a))
    if (!changed.length) return
    if (!p.accountSub) {
      for (const a of changed) a.status = "pending"
      return
    }
    const id = randomUUID()
    const concepts = [...new Set(changed.map(conceptOf))]
    ctx.send(
      p.id,
      { id, actor, sub: p.accountSub, reason: reason.slice(0, 500), changes: desired(u, p, concepts) },
      strict
    )
    for (const a of changed) Object.assign(a, { status: "sent", refusal: null, commandId: id })
  }
  function start(
    u: UnitOfWork,
    v: Viewer,
    p: Person,
    fields: Pick<Assignment, "kind" | "since"> & Partial<Assignment>
  ) {
    if (fields.since > date())
      fail("BAD_REQUEST", "start_in_future", "The start date is in the future: use today or earlier.")
    return newAssignment(u.state, { personId: p.id, assignedBy: v.sub, status: "pending", ...fields })
  }
  function end(a: Assignment, reason: string) {
    Object.assign(a, { endedOn: date(), endReason: reason, change: "end" })
    return a
  }
  /**
   * Sends a just-linked record's pending assignments to Auth, each acting as `actorOf` it. One its actor can no longer
   * give (they lost a permission since, or it would be their own) isn't sent: it waits for approval, as one Auth
   * refuses does, and keeps its start date.
   */
  function sendPending(
    u: UnitOfWork,
    ctx: Ctx,
    v: Viewer,
    p: Person,
    actorOf: (a: Assignment) => string,
    reason: string
  ) {
    const byActor = new Map<string, Assignment[]>()
    for (const a of assignmentsOf(u.state, p.id)) {
      if (a.endedOn || a.status !== "pending") continue
      const actor = actorOf(a)
      const problem = grantProblem(ctx.directory, p, a, actor === v.sub ? v : v.access(actor))
      if (problem) {
        Object.assign(a, { status: "needs_approval", refusal: problem })
        log(u, p.id, actor, `Not given in PoliNetwork Auth, so ${bindingOf(a)} waits for approval: ${problem}`, now())
        continue
      }
      byActor.set(actor, [...(byActor.get(actor) ?? []), a])
    }
    // One command per actor, since Auth checks each against whoever acts.
    for (const [actor, assignments] of byActor) grant(u, ctx, p, assignments, actor, reason)
  }
  /** Sends roles that waited for the account to Auth as one command: a refusal leaves them waiting for approval. */
  function grant(u: UnitOfWork, ctx: Ctx, p: Person, assignments: Assignment[], actor: string, reason: string) {
    const id = randomUUID()
    const concepts = [...new Set(assignments.map(conceptOf))]
    const command = { id, actor, sub: p.accountSub as string, reason: reason.slice(0, 500) }
    ctx.send(p.id, { ...command, changes: desired(u, p, concepts) }, false, "grant")
    for (const a of assignments) Object.assign(a, { status: "sent", refusal: null, commandId: id })
    return id
  }
  function link(u: UnitOfWork, p: Person, sub: string, actor: string, method: "invite" | "manual", how: string) {
    if (p.accountSub)
      fail(
        "CONFLICT",
        "record_linked",
        p.accountSub === sub
          ? `${nameOf(p)} is already linked to this account: nothing to do.`
          : `${nameOf(p)} is already linked to another account: unlink it first.`
      )
    // Account merges can leave an unlinked record waiting for Auth to settle its roles.
    if (waiting(u.state, p.id)) fail("CONFLICT", "auth_pending", WAITING)
    const other = Object.values(u.state.persons).find((o) => o.id !== p.id && o.accountSub === sub)
    if (other && !automatic(u, other))
      fail(
        "CONFLICT",
        "account_linked",
        method === "invite"
          ? `This account is already linked to ${nameOf(other)} (${other.id}). Sign out and use another account, or tell HR if both are you.`
          : `This account is already linked to ${nameOf(other)} (${other.id}): unlink it there first, or choose another account.`
      )
    if (other) {
      other.accountSub = null
      absorb(u, p, other, actor, clock())
    }
    Object.assign(p, {
      accountSub: sub,
      linkedAt: now().toISOString(),
      linkedBy: actor,
      linkMethod: method,
      needsAttention: null,
    })
    // Keep why the record's other open invites closed.
    for (const invite of Object.values(u.state.invites))
      if (invite.personId === p.id && !invite.revokedAt && !invite.acceptedAt)
        closeInvite(u.state, invite, "linked", now())
    touch(p, actor, now())
    log(u, p.id, actor, `Linked account ${sub} (${method === "invite" ? "email invite" : "by hand"}): ${how}`, now())
    return p
  }
  /** Auth no longer holds the record's roles: its current assignments wait for the next link, as pending. */
  function detach(u: UnitOfWork, p: Person, actor: string, reason: string) {
    // What an earlier attempt to unlink this link took back comes back too, unless it was given again since.
    for (const a of assignmentsOf(u.state, p.id))
      if (
        a.endReason === TAKEN_BACK &&
        (a.endedOn as string) >= (p.linkedAt ? romeDay(p.linkedAt) : "") &&
        !current(u.state, p.id, conceptOf(a))
      )
        Object.assign(a, { endedOn: null, endReason: null })
    for (const a of assignmentsOf(u.state, p.id)) {
      if (a.endedOn) continue
      Object.assign(a, { status: "pending", change: "start", refusal: null, commandId: null })
      // Auth will need a real person to act for it at the next link: whoever unlinked takes it over.
      if (a.assignedBy === "auth") {
        a.assignedBy = actor
        log(u, p.id, actor, `Took over the ${conceptOf(a)} assignment given in PoliNetwork Auth`, now())
      }
    }
    log(u, p.id, actor, `Unlinked account ${p.accountSub}: ${reason}`, now())
    Object.assign(p, { accountSub: null, linkedAt: null, linkedBy: null, linkMethod: null })
    touch(p, actor, now())
  }
  /** Auth's account directory, or `auth_unavailable` when it can't be read (a missing configuration says so itself). */
  async function accountsOrFail() {
    try {
      return await options.directory()
    } catch (error) {
      if (error instanceof TRPCError) throw error
      console.error(error)
      return fail(
        "PRECONDITION_FAILED",
        "auth_unavailable",
        "PoliNetwork Auth's account directory can't be reached. Try again in a few minutes."
      )
    }
  }
  /** Who may invite to a record: People writers, or the Lead of one of the person's teams. */
  function inviteAccess(ctx: Ctx, u: UnitOfWork, v: Viewer, p: Person) {
    if (general(v, "people:write")) return
    const teams = assignmentsOf(u.state, p.id).flatMap((a) => (a.kind === "team" && !a.endedOn ? [a.team] : []))
    if (!teams.some((team) => leads(ctx, u, v, team as C.TeamId))) noInviteAccess()
  }
  function noInviteAccess(): never {
    return fail(
      "FORBIDDEN",
      "missing_permission",
      "Inviting needs the people:write and admin:access permissions, or leading one of the person's teams."
    )
  }
  /**
   * The record a bulk invite row is for, if the viewer may invite to it. To someone who can't read the register, a
   * record that doesn't exist answers like one they may not invite to, so that rows don't tell which IDs exist.
   */
  function inviteTarget(ctx: Ctx, u: UnitOfWork, v: Viewer, personId: string) {
    const p = u.state.persons[personId]
    if (!p) return general(v, "people:read") ? find(u.state, personId) : noInviteAccess()
    inviteAccess(ctx, u, v, p)
    return p
  }
  /** The open invite a link is for, or why it can't be used: each closed invite says how it closed. */
  function inviteFor(u: UnitOfWork, token: string) {
    const invite =
      Object.values(u.state.invites).find((i) => i.tokenHash === hash(token)) ??
      fail(
        "NOT_FOUND",
        "invite_invalid",
        "This invite link isn't valid. Check that you opened the whole link from the email, or ask HR for a new one."
      )
    const p = u.state.persons[invite.personId]
    if (invite.acceptedAt)
      fail(
        "NOT_FOUND",
        "invite_used",
        `This invite was already used on ${messageDate(invite.acceptedAt)}. If that wasn't you, tell HR.`
      )
    // What the record is now comes first: an invite's own history may be older than the last link or unlink
    if (p?.accountSub)
      fail(
        "NOT_FOUND",
        "record_linked",
        `${nameOf(p)} is already linked to an account. Sign in with that account; if you can't, tell HR.`
      )
    if (invite.revokeReason === "replaced") {
      const newer = openInvite(u.state, invite.personId, now())
      if (newer)
        fail(
          "NOT_FOUND",
          "invite_replaced",
          `A newer invite was sent to you on ${messageDate(newer.sentAt)}. Use the link in that email.`
        )
      fail(
        "NOT_FOUND",
        "invite_revoked",
        "This invite was replaced by a newer one, which no longer works either. Ask HR for a new invite."
      )
    }
    if (invite.revokeReason === "linked")
      fail(
        "NOT_FOUND",
        "invite_revoked",
        "This invite closed when your record was linked to an account, which has been unlinked since. Ask HR for a new invite."
      )
    if (invite.revokedAt)
      fail("NOT_FOUND", "invite_revoked", "This invite was withdrawn. Ask HR if you still need one.")
    if (invite.expiresAt <= now().toISOString())
      fail(
        "NOT_FOUND",
        "invite_expired",
        `This invite expired on ${messageDate(invite.expiresAt)}. Ask whoever invited you for a new one.`
      )
    return invite
  }

  function capoOf(u: UnitOfWork, capoId: string | null, personId: string) {
    if (!capoId) return null
    const capo = find(u.state, capoId)
    if (capo.id === personId || !confirmedOf(u.state, capo.id, "capo"))
      fail("BAD_REQUEST", "capo_invalid", "Choose a current Capo Admin, other than the person themselves.")
    return capo.id
  }
  function activeOrFail(u: UnitOfWork, personId: string, concept: Concept, reason: C.PeopleReason, message: string) {
    return current(u.state, personId, concept) ?? fail("CONFLICT", reason, message)
  }
  /** The People bindings of the roles the viewer holds in Auth. */
  function heldBy(directory: RoleDirectory, v: Pick<Viewer, "sub">) {
    return bindingsOf(directory.roles, directory.users.find((user) => user.sub === v.sub)?.roles ?? [])
  }
  /** Whether the viewer leads `team`: as Auth says, or as their own record says when Auth isn't configured. */
  function leads(ctx: Ctx, u: UnitOfWork, v: Viewer, team: C.TeamId) {
    if (!v.can("people:self")) return false
    if (ctx.directory)
      return heldBy(ctx.directory, v).some((b) => b.kind === "team" && b.team === team && b.role === "lead")
    const mine = own(u.state, v)
    return !!mine && leadsOf(u.state, mine.id).includes(team)
  }
  /** Whether a Lead or a People writer may work on a team's data. */
  function teamAccess(ctx: Ctx, u: UnitOfWork, v: Viewer, team: C.TeamId, write: boolean) {
    if (general(v, write ? "people:write" : "people:read")) return
    if (!leads(ctx, u, v, team))
      fail(
        "FORBIDDEN",
        "not_team_lead",
        "Only the team's Lead, or HR with admin:access and people:read (people:write to change it), can do this."
      )
  }

  /** Creates a record; one that fails a check leaves nothing behind, not even its ID. */
  function create(u: UnitOfWork, v: Viewer, input: C.CreatePersonInput) {
    const counter = u.state.counters.person
    const p = newPerson(u.state, input, v.sub, now())
    try {
      const profile = applyProfile(u.state, p, input)
      log(u, p.id, v.sub, "Created the record", now())
      for (const text of profile) log(u, p.id, v.sub, text, now())
      return p
    } catch (error) {
      delete u.state.persons[p.id]
      if (counter === undefined) delete u.state.counters.person
      else u.state.counters.person = counter
      throw error
    }
  }
  /** Every check comes before the first change, so a bulk row that fails one leaves the register as it was. */
  function makeAdmin(
    u: UnitOfWork,
    ctx: Ctx,
    v: Viewer,
    p: Person,
    input: Omit<C.AssignAdminInput, "personId">,
    strict = true
  ) {
    authorize(ctx, u, v, p, "admin", "assign")
    if (current(u.state, p.id, "admin")) fail("CONFLICT", "already_admin", `${nameOf(p)} is already an admin.`)
    const a = start(u, v, p, {
      kind: "admin",
      since: input.since,
      capoOfReferenceId: capoOf(u, input.capoId, p.id),
    })
    log(u, p.id, v.sub, "Made admin", now())
    push(u, ctx, p, [a], v.sub, "Made admin from People", strict)
    return a
  }
  function joinTeam(
    u: UnitOfWork,
    ctx: Ctx,
    v: Viewer,
    p: Person,
    input: Omit<C.AddTeamMemberInput, "personId">,
    strict = true
  ) {
    authorize(ctx, u, v, p, `team:${input.teamId}:${input.role}`, "assign")
    validateFields(input.teamId, input.fields)
    if (current(u.state, p.id, `team:${input.teamId}`))
      fail("CONFLICT", "already_in_team", `${nameOf(p)} is already in ${C.TEAMS[input.teamId].name}.`)
    if (
      input.role === "lead" &&
      Object.values(u.state.persons).some((o) => current(u.state, o.id, `team:${input.teamId}`)?.teamRole === "lead")
    )
      fail("CONFLICT", "lead_taken", `${C.TEAMS[input.teamId].name} already has a Lead: end that appointment first.`)
    const a = start(u, v, p, {
      kind: "team",
      team: input.teamId,
      teamRole: input.role,
      since: input.since,
      fields: input.fields,
    })
    log(u, p.id, v.sub, `Joined ${input.teamId} as ${input.role}`, now())
    push(u, ctx, p, [a], v.sub, `Joined ${input.teamId} as ${input.role} from People`, strict)
    return a
  }
  /** Queues an invite email to the record's contact email, replacing its open invite, if any. */
  function invite(ctx: Ctx, u: UnitOfWork, v: Viewer, p: Person) {
    inviteAccess(ctx, u, v, p)
    if (p.accountSub)
      fail("CONFLICT", "record_linked", `${nameOf(p)} is already linked to an account: no invite is needed.`)
    if (!p.contactEmail)
      fail("CONFLICT", "no_contact_email", `${nameOf(p)} has no contact email: add one to send an invite.`)
    // An expired one too: its link then says that a newer invite was sent.
    const previous = lastInvite(u.state, p.id)
    if (previous) closeInvite(u.state, previous, "replaced", now())
    const token = randomBytes(32).toString("base64url")
    const invite = {
      id: randomUUID(),
      personId: p.id,
      tokenHash: hash(token),
      email: p.contactEmail,
      sentBy: v.sub,
      sentAt: now().toISOString(),
      expiresAt: new Date(now().getTime() + 14 * 86_400_000).toISOString(),
      revokedAt: null,
      revokeReason: null,
      acceptedAt: null,
      acceptedBy: null,
    }
    u.state.invites[invite.id] = invite
    queueMail(
      u.state,
      p.id,
      `invite:${invite.id}`,
      p.contactEmail,
      "PoliNetwork · collega il tuo account",
      inviteText(p, `${dashboardUrl}/people/invite?token=${token}`, invite.expiresAt)
    )
    log(u, p.id, v.sub, "Queued an account invite", now())
  }
  function revoke(ctx: Ctx, u: UnitOfWork, v: Viewer, p: Person) {
    inviteAccess(ctx, u, v, p)
    // An expired one too, to take it off the invites list.
    const invite =
      lastInvite(u.state, p.id) ?? fail("CONFLICT", "invite_not_open", `${nameOf(p)} has no invite to withdraw.`)
    closeInvite(u.state, invite, "revoked", now())
    log(u, p.id, v.sub, "Revoked the account invite", now())
  }
  /** An existing record the new one looks like: the same contact email, or the same first and last name. */
  function lookalike(u: UnitOfWork, input: C.CreatePersonInput) {
    const email = input.contactEmail.trim().toLowerCase()
    const name = fold(`${input.firstName} ${input.lastName}`)
    for (const p of Object.values(u.state.persons)) {
      if (email && p.contactEmail?.toLowerCase() === email) return { p, same: "contact email" }
      if (fold(nameOf(p)) === name) return { p, same: "name" }
    }
    return null
  }
  /**
   * Once the commands a bulk call queued have been delivered (`delivered`): a row whose role Auth refused fails with
   * Auth's reason, and one Auth hasn't answered yet says it is sent again.
   */
  function settle<R extends C.PersonBulkRow>(
    rows: R[],
    commandOf: (row: R) => string | null | undefined,
    delivered: Delivered,
    given: string,
    /** For a command Auth hasn't answered yet. */
    waiting = "Sent to PoliNetwork Auth, which hasn't answered yet: the batch shows when it does."
  ): R[] {
    return rows.map((row): R => {
      const id = commandOf(row)
      const command = id ? delivered.get(id) : undefined
      if (!command) return row
      if (command.status === "refused")
        return {
          ...row,
          status: "failed",
          reason: "auth_refused",
          message: `PoliNetwork Auth refused the change: ${command.error}`,
        } as R
      if (command.status === "queued") return { ...row, message: waiting }
      return { ...row, message: given }
    })
  }
  /** About how long until the outbox has sent `queued` emails, a batch at the start of each minute. */
  function sendingTime(queued: number) {
    if (!queued) return 0
    const toNextMinute = 60 - now().getUTCSeconds()
    return toNextMinute + (Math.ceil(queued / mailPerMinute) - 1) * 60
  }

  return {
    async listPeople(v: Viewer, filter?: C.ListFilter) {
      requireGeneral(v, "people:read")
      const rows = await read(v, (u, _, telegram) => {
        const persons = Object.values(u.state.persons)
        const links = telegram(persons)
        return persons.map((p) => row(u.state, p, v, now(), links)).filter((person) => kept(filter, person))
      })
      await withSocioNumbers(v, rows)
      return rows
    },
    /** {@link listPeople}'s totals, without loading the register or syncing it with Auth: as last saved. */
    async countPeople(v: Viewer) {
      requireGeneral(v, "people:read")
      return store.counts()
    },
    async volunteersByMonth(v: Viewer, months: number) {
      requireGeneral(v, "people:read")
      return store.volunteersByMonth(now(), months)
    },
    /** How many roles {@link listApprovals} returns. */
    async countApprovals(v: Viewer) {
      requireGeneral(v, "people:read")
      return { count: await store.awaitingApproval() }
    },
    /**
     * A record with its linked account (`identity`) and, for a viewer with `soci:read`, its socio record, joined at read
     * time: record → account → its PoliNetwork APS account in the access snapshot → `soci_members`.
     */
    async getPerson(v: Viewer, input: { id: string }): Promise<C.PersonDetail> {
      requireGeneral(v, "people:read")
      const activity = await store.activity(input.id)
      const { view, account, deletion } = await read(v, (u, ctx, telegram) => {
        const p = find(u.state, input.id)
        const sub = p.accountSub
        const problem = deletionProblem(u.state, p, activity)
        return {
          view: record(u.state, p, v, activity, now(), telegram([p])),
          account: sub ? { sub, listed: ctx.directory?.users.find((user) => user.sub === sub) } : null,
          deletion: { allowed: !problem, reason: problem?.reason ?? null, message: problem?.message ?? null },
        }
      })
      const showSocio = general(v, "soci:read")
      if (!account) return { ...view, identity: null, deletion, ...(showSocio ? { socio: null } : {}) }
      const objectId = v.entraObjectId(account.sub)
      const [found, socio] = await Promise.all([
        accountOf(account.sub, account.listed),
        // undefined: the register couldn't be read.
        showSocio && objectId ? socios([objectId]).then((m) => (m ? (m.get(objectId) ?? null) : undefined)) : null,
      ])
      return {
        ...view,
        identity: {
          name: found?.name ?? null,
          email: found?.email ?? null,
          ...(found?.nameVerified === undefined ? {} : { nameVerified: found.nameVerified }),
          telegram: view.telegram,
          microsoft365Linked: !!objectId,
        },
        deletion,
        ...(showSocio && socio !== undefined ? { socio } : {}),
      }
    },
    async createPerson(v: Viewer, input: C.CreatePersonInput) {
      requireGeneral(v, "people:write")
      return tx((u) => ({ id: create(u, v, input).id }))
    },
    /**
     * Creates each record on its own, with the checks of `createPerson`. A row that looks like an existing record or an
     * earlier row is skipped, unless `allowDuplicates` lists it.
     */
    async createPeople(v: Viewer, input: C.CreatePeopleInput): Promise<C.PersonBulkRow[]> {
      requireGeneral(v, "people:write")
      const allowed = new Set(input.allowDuplicates)
      return tx(
        (u) => {
          /** The row each record created in this call came from. */
          const rowOf = new Map<string, number>()
          return input.people.map((person, index): C.PersonBulkRow => {
            const outcome = attempt(null, (): Outcome => {
              // The row's own checks first, so that a row flagged as a duplicate is one that can be created anyway.
              applyProfile(u.state, newProfile(), person)
              const like = allowed.has(index) ? null : lookalike(u, person)
              if (like) {
                const earlier = rowOf.get(like.p.id)
                // Which record, only to those who may read the register.
                const which = !general(v, "people:read")
                  ? null
                  : earlier === undefined
                    ? `already in People as ${like.p.id}`
                    : `the same person as row ${earlier + 1}`
                return {
                  personId: which && earlier === undefined ? like.p.id : null,
                  status: "skipped",
                  reason: "possible_duplicate",
                  message: `Possibly ${which ?? "already in People"}, with the same ${like.same}. If it's someone else, create it anyway.`,
                }
              }
              const p = create(u, v, person)
              rowOf.set(p.id, index)
              return input.dryRun
                ? { personId: null, status: "done", message: "Will be created." }
                : { personId: p.id, status: "done", message: `Created as ${p.id}.` }
            })
            return { index, ...outcome }
          })
        },
        { dryRun: input.dryRun }
      )
    },
    async updatePerson(v: Viewer, input: C.UpdatePersonInput) {
      requireGeneral(v, "people:write")
      return tx((u) => {
        const p = find(u.state, input.id)
        Object.assign(p, {
          firstName: input.firstName,
          lastName: input.lastName,
          contactEmail: input.contactEmail || null,
          phone: input.phone || null,
        })
        const profile = applyProfile(u.state, p, input)
        touch(p, v.sub, now())
        log(u, p.id, v.sub, "Updated the record", now())
        for (const text of profile) log(u, p.id, v.sub, text, now())
      })
    },
    /** Every course, active or not: records may still point to one no longer offered. */
    async listCourses(v: Viewer): Promise<C.Course[]> {
      requireGeneral(v, "people:read")
      // Reference data People never writes: read on its own, without the register or its lock.
      const courses = await store.listCourses()
      return courses.sort(
        (a, b) =>
          C.SCHOOL_IDS.indexOf(a.school) - C.SCHOOL_IDS.indexOf(b.school) ||
          C.COURSE_LEVELS.indexOf(a.level) - C.COURSE_LEVELS.indexOf(b.level) ||
          a.name.localeCompare(b.name, "it") ||
          a.code - b.code
      )
    },
    /** The association names on records, most used first, so the dashboard suggests one spelling of each. */
    async suggestAssociations(v: Viewer): Promise<string[]> {
      requireGeneral(v, "people:read")
      const names = await store.transaction(async (u) =>
        Object.values(u.state.persons).flatMap((p) => p.otherAssociations)
      )
      // Names that differ only in case are one association, shown with its most used spelling.
      const groups = new Map<string, { uses: number; spellings: Map<string, number> }>()
      for (const name of names) {
        const group = groups.get(name.toLowerCase()) ?? { uses: 0, spellings: new Map<string, number>() }
        group.uses++
        group.spellings.set(name, (group.spellings.get(name) ?? 0) + 1)
        groups.set(name.toLowerCase(), group)
      }
      return [...groups.values()]
        .map(({ uses, spellings }) => ({
          uses,
          name: [...spellings].reduce((best, next) => (next[1] > best[1] ? next : best))[0],
        }))
        .sort((a, b) => b.uses - a.uses || a.name.localeCompare(b.name, "it"))
        .map(({ name }) => name)
    },
    async setNote(v: Viewer, input: C.SetNoteInput) {
      requireGeneral(v, "people:write")
      return tx((u) => {
        const p = find(u.state, input.id)
        p.notes = input.note || null
        touch(p, v.sub, now())
        log(u, p.id, v.sub, "Updated the HR note", now())
      })
    },
    /**
     * Deletes a record that never became real (see `deletionProblem`): its open invites are withdrawn, then it goes
     * with its assignments, invites, emails, note and history. Returns what went, and what the audit log keeps of it.
     */
    async deletePerson(
      v: Viewer,
      input: C.DeletePersonInput
    ): Promise<{ deleted: C.DeletedPerson; snapshot: DeletedSnapshot }> {
      requireGeneral(v, "people:delete")
      return tx(
        async (u) => {
          const p = find(u.state, input.personId)
          const history = await u.history(p.id)
          // With what this transaction logged already, e.g. laying Auth's answer over the register.
          const problem = deletionProblem(u.state, p, [...u.activity.filter((a) => a.personId === p.id), ...history])
          if (problem) fail("CONFLICT", problem.reason, problem.message)
          const snapshot = deletedSnapshot(u.state, p, history, now())
          return { deleted: deleteRecord(u, p, history, v.sub, now()), snapshot }
        },
        { dryRun: input.dryRun }
      )
    },
    /**
     * Folds `removeId` into `keepId`, two records of the same person (see `mergeRecords`). Moving a link needs
     * `people:link` too. Once merged, a linked record's pending roles are sent to Auth acting as whoever merged, as
     * after linking by hand: one they can't give waits for approval.
     */
    async mergePersons(v: Viewer, input: C.MergePersonsInput): Promise<C.MergeResult> {
      requireGeneral(v, "people:write")
      return tx(
        (u, ctx) => {
          const keep = find(u.state, input.keepId)
          const remove = find(u.state, input.removeId)
          const problem = mergeProblem(keep, remove)
          if (problem) fail("CONFLICT", problem.reason, problem.message)
          if (remove.accountSub) requireGeneral(v, "people:link")
          const sub = keep.accountSub ?? remove.accountSub
          // Its roles would be sent as self-grants, which Auth refuses.
          if (sub && sub === v.sub)
            fail(
              "FORBIDDEN",
              "self_link",
              "One of these records is linked to your own account, so you can't merge them: ask someone else in HR to do it."
            )
          if (waiting(u.state, keep.id) || waiting(u.state, remove.id)) fail("CONFLICT", "auth_pending", WAITING)
          const result = mergeRecords(u, keep, remove, v.sub, clock())
          if (keep.accountSub) {
            sendPending(u, ctx, v, keep, () => v.sub, `Merged ${remove.id} into ${keep.id} in People`)
            // Where the roles stand once sent.
            const statuses = new Map(assignmentsOf(u.state, keep.id, true).map((a) => [a.id, a]))
            for (const a of result.assignments) {
              const saved = statuses.get(a.id)
              if (saved) Object.assign(a, { status: saved.status, refusal: saved.refusal })
            }
          }
          return result
        },
        { dryRun: input.dryRun }
      )
    },

    async listAdmins(v: Viewer, filter?: C.ListFilter): Promise<C.AdminSummary[]> {
      requireGeneral(v, "people:read")
      const admins = await read(v, (u, _, telegram) => {
        const admins = Object.values(u.state.persons).filter((p) => current(u.state, p.id, "admin"))
        const links = telegram(admins)
        return admins.flatMap((p) => {
          const view = row(u.state, p, v, now(), links)
          if (!kept(filter, view)) return []
          const pick = (a: Assignment | null) => (a ? (view.assignments.find((x) => x.id === a.id) ?? null) : null)
          return [
            {
              person: view,
              admin: pick(current(u.state, p.id, "admin")) as C.Assignment,
              capo: pick(current(u.state, p.id, "capo")),
            },
          ]
        })
      })
      await withSocioNumbers(
        v,
        admins.map((a) => a.person)
      )
      return admins
    },
    async assignAdmin(v: Viewer, input: C.AssignAdminInput) {
      return tx((u, ctx) => {
        makeAdmin(u, ctx, v, find(u.state, input.personId), input)
      })
    },
    /** Makes each person an admin on their own, with the checks of `assignAdmin`; one already an admin is skipped. */
    async assignAdmins(v: Viewer, input: C.AssignAdminsInput): Promise<C.RoleBatch> {
      const commandIds = new Map<number, string | null>()
      const delivered: Delivered = new Map()
      const batchId = randomUUID()
      const rows = await tx(
        (u, ctx) =>
          input.personIds.map((personId, index): C.PersonBulkRow => {
            const outcome = attempt(personId, () => {
              const a = makeAdmin(u, ctx, v, find(u.state, personId), input, false)
              commandIds.set(index, a.commandId)
              if (input.dryRun) return { personId, status: "done", message: "Will be made admin." }
              return {
                personId,
                status: "done",
                message:
                  a.status === "pending"
                    ? "Made admin: given in PoliNetwork Auth once the record is linked."
                    : "Made admin.",
              }
            }, ["already_admin"])
            return { index, ...outcome }
          }),
        { dryRun: input.dryRun, delivered, batchId }
      )
      return {
        batchId: [...commandIds.values()].some(Boolean) && !input.dryRun ? batchId : null,
        rows: settle(rows, (row) => commandIds.get(row.index), delivered, "Made admin in PoliNetwork Auth."),
      }
    },
    async endAdmin(v: Viewer, input: C.EndAssignmentInput) {
      return tx((u, ctx) => {
        const p = find(u.state, input.personId)
        const a = activeOrFail(u, p.id, "admin", "not_admin", `${nameOf(p)} isn't a current admin.`)
        authorize(ctx, u, v, p, "admin", "unassign")
        if (current(u.state, p.id, "capo"))
          fail("CONFLICT", "end_capo_first", `${nameOf(p)} is a Capo Admin: end that appointment first.`)
        end(a, input.reason)
        log(u, p.id, v.sub, `Ended admin: ${input.reason}`, now())
        push(u, ctx, p, [a], v.sub, `Ended admin from People: ${input.reason}`)
      })
    },
    async setCapoOfReference(v: Viewer, input: C.CapoRefInput) {
      requireGeneral(v, "people:write")
      return tx((u) => {
        const p = find(u.state, input.personId)
        const a = activeOrFail(u, p.id, "admin", "not_admin", `${nameOf(p)} isn't a current admin.`)
        a.capoOfReferenceId = capoOf(u, input.capoId, p.id)
        touch(p, v.sub, now())
        log(
          u,
          p.id,
          v.sub,
          input.capoId ? `Capo Admin of reference: ${input.capoId}` : "Cleared the Capo Admin of reference",
          now()
        )
      })
    },

    async listCapos(v: Viewer): Promise<C.CapoSummary[]> {
      requireGeneral(v, "people:read")
      return read(v, (u, _, telegram) => {
        const capos = Object.values(u.state.persons).filter((p) => current(u.state, p.id, "capo"))
        const links = telegram(capos)
        return capos.flatMap((p) => {
          const capo = current(u.state, p.id, "capo")
          if (!capo) return []
          const view = row(u.state, p, v, now(), links)
          const admins = Object.values(u.state.persons).filter(
            (other) => current(u.state, other.id, "admin")?.capoOfReferenceId === p.id
          )
          return [
            {
              person: view,
              capo: view.assignments.find((x) => x.id === capo.id) as C.Assignment,
              admins: admins.map(ref),
            },
          ]
        })
      })
    },
    async appointCapo(v: Viewer, input: C.AppointCapoInput) {
      return tx((u, ctx) => {
        const p = find(u.state, input.personId)
        authorize(ctx, u, v, p, "capo", "assign")
        if (!current(u.state, p.id, "admin"))
          fail("CONFLICT", "admin_first", `${nameOf(p)} isn't an admin: make them one first.`)
        if (current(u.state, p.id, "capo")) fail("CONFLICT", "already_capo", `${nameOf(p)} is already a Capo Admin.`)
        const a = start(u, v, p, { kind: "capo", since: input.since, capoScope: input.scope })
        log(u, p.id, v.sub, `Appointed Capo Admin for ${input.scope}`, now())
        push(u, ctx, p, [a], v.sub, `Appointed Capo Admin from People (${input.scope})`)
      })
    },
    async setCapoScope(v: Viewer, input: C.CapoScopeInput) {
      requireGeneral(v, "people:appoint")
      return tx((u) => {
        const p = find(u.state, input.personId)
        activeOrFail(u, p.id, "capo", "not_capo", `${nameOf(p)} isn't a current Capo Admin.`).capoScope = input.scope
        touch(p, v.sub, now())
        log(u, p.id, v.sub, `Capo Admin scope: ${input.scope}`, now())
      })
    },
    async endCapo(v: Viewer, input: C.EndAssignmentInput) {
      return tx((u, ctx) => {
        const p = find(u.state, input.personId)
        const a = activeOrFail(u, p.id, "capo", "not_capo", `${nameOf(p)} isn't a current Capo Admin.`)
        authorize(ctx, u, v, p, "capo", "unassign")
        // Auth never held one waiting for approval, so nothing will confirm its end: clear the references now.
        const unheld = !p.accountSub || a.status === "needs_approval"
        end(a, input.reason)
        // For a linked record, once Auth confirms: a refusal keeps them Capo Admin of the same admins.
        if (unheld) clearCapoReferences(u, p.id, v.sub, now())
        log(u, p.id, v.sub, `Ended Capo Admin: ${input.reason}`, now())
        push(u, ctx, p, [a], v.sub, `Ended Capo Admin from People: ${input.reason}`)
      })
    },

    async listTeams(v: Viewer): Promise<C.TeamSummary[]> {
      return read(v, (u, ctx, telegram) => {
        const full = general(v, "people:read")
        const allowed = C.TEAM_IDS.filter((team) => {
          if (full) return true
          try {
            teamAccess(ctx, u, v, team, false)
            return true
          } catch {
            return false
          }
        })
        if (!allowed.length)
          fail(
            "FORBIDDEN",
            "no_readable_teams",
            "You don't lead a team, and you don't have people:read: no team to show."
          )
        const roles = ctx.directory?.roles ?? []
        const peopleOf = (id: C.TeamId) =>
          Object.values(u.state.persons).filter((p) =>
            assignmentsOf(u.state, p.id).some((a) => a.team === id && (full || confirmed(a)))
          )
        const links = telegram(allowed.flatMap(peopleOf))
        return allowed.map((id) => {
          const people = peopleOf(id)
          const lead = people.find((p) => leadsOf(u.state, p.id).includes(id))
          return {
            id,
            name: C.TEAMS[id].name,
            assignable: {
              member: rolesFor(roles, `team:${id}:member`).length === 1,
              lead: rolesFor(roles, `team:${id}:lead`).length === 1,
            },
            lead: lead ? ref(lead) : null,
            members: people.map((p) => {
              const result = row(u.state, p, v, now(), links, true)
              if (!full) result.assignments = result.assignments.filter((a) => a.team === id && !a.endedOn)
              return result
            }),
          }
        })
      })
    },
    async listTeamCandidates(v: Viewer, input: C.TeamCandidatesInput) {
      return tx((u, ctx) => {
        teamAccess(ctx, u, v, input.teamId, false)
        return Object.values(u.state.persons)
          .filter((p) => !current(u.state, p.id, `team:${input.teamId}`))
          .map(ref)
      })
    },
    async addTeamMember(v: Viewer, input: C.AddTeamMemberInput) {
      return tx((u, ctx) => {
        joinTeam(u, ctx, v, find(u.state, input.personId), input)
      })
    },
    /** Adds each person to the team on their own, with the checks of `addTeamMember`; one already in it is skipped. */
    async addTeamMembers(v: Viewer, input: C.AddTeamMembersInput): Promise<C.RoleBatch> {
      const team = C.TEAMS[input.teamId].name
      const commandIds = new Map<number, string | null>()
      const delivered: Delivered = new Map()
      const batchId = randomUUID()
      const rows = await tx(
        (u, ctx) =>
          input.members.map(({ personId, role, fields }, index): C.PersonBulkRow => {
            const outcome = attempt(personId, () => {
              const member = { teamId: input.teamId, since: input.since, role, fields }
              const a = joinTeam(u, ctx, v, find(u.state, personId), member, false)
              commandIds.set(index, a.commandId)
              if (input.dryRun) return { personId, status: "done", message: `Will join ${team} as ${role}.` }
              return {
                personId,
                status: "done",
                message:
                  a.status === "pending"
                    ? `Joined ${team} as ${role}: given in PoliNetwork Auth once the record is linked.`
                    : `Joined ${team} as ${role}.`,
              }
            }, ["already_in_team"])
            return { index, ...outcome }
          }),
        { dryRun: input.dryRun, delivered, batchId }
      )
      return {
        batchId: [...commandIds.values()].some(Boolean) && !input.dryRun ? batchId : null,
        rows: settle(rows, (row) => commandIds.get(row.index), delivered, "Given in PoliNetwork Auth."),
      }
    },
    async updateTeamFields(v: Viewer, input: C.TeamFieldsInput) {
      return tx((u, ctx) => {
        teamAccess(ctx, u, v, input.teamId, true)
        validateFields(input.teamId, input.fields)
        const p = find(u.state, input.personId)
        activeOrFail(
          u,
          p.id,
          `team:${input.teamId}`,
          "not_in_team",
          `${nameOf(p)} isn't in ${C.TEAMS[input.teamId].name}.`
        ).fields = input.fields
        touch(p, v.sub, now())
        log(u, p.id, v.sub, `Updated ${input.teamId} fields`, now())
      })
    },
    async endTeamMembership(v: Viewer, input: C.EndTeamInput) {
      return tx((u, ctx) => {
        const p = find(u.state, input.personId)
        const a = activeOrFail(
          u,
          p.id,
          `team:${input.teamId}`,
          "not_in_team",
          `${nameOf(p)} isn't in ${C.TEAMS[input.teamId].name}.`
        )
        authorize(ctx, u, v, p, `team:${input.teamId}:${a.teamRole}`, "unassign")
        end(a, input.reason)
        log(u, p.id, v.sub, `Left ${input.teamId}: ${input.reason}`, now())
        push(u, ctx, p, [a], v.sub, `Left ${input.teamId} from People: ${input.reason}`)
      })
    },

    async listInvites(v: Viewer): Promise<C.Invite[]> {
      requireGeneral(v, "people:read")
      return tx((u) =>
        Object.values(u.state.persons).flatMap((p) => {
          const invite = p.accountSub ? null : lastInvite(u.state, p.id)
          return invite
            ? [
                {
                  personId: p.id,
                  name: nameOf(p),
                  email: invite.email,
                  sentOn: romeDay(invite.sentAt),
                  expiresOn: romeDay(invite.expiresAt),
                  sentBy: invite.sentBy,
                  status: openInvite(u.state, p.id, now()) ? ("open" as const) : ("expired" as const),
                  mail: inviteMail(u.state, invite),
                },
              ]
            : []
        })
      )
    },
    async sendInvite(v: Viewer, input: { personId: string }) {
      return tx((u, ctx) => invite(ctx, u, v, find(u.state, input.personId)))
    },
    async revokeInvite(v: Viewer, input: { personId: string }) {
      return tx((u, ctx) => revoke(ctx, u, v, find(u.state, input.personId)))
    },
    /**
     * Invites each person on their own, with the checks of `sendInvite`. A record already linked, or with an invite
     * that still works, is skipped: `sendInvite` sends that one again. An expired invite, or one whose email failed,
     * is replaced. Says how long the outbox will take to send them.
     */
    async sendInvites(v: Viewer, input: C.PersonIdsInput): Promise<C.SentInvites> {
      return tx(
        (u, ctx) => {
          const rows = input.personIds.map((personId, index): C.PersonBulkRow => {
            const outcome = attempt(personId, () => {
              const p = inviteTarget(ctx, u, v, personId)
              if (p.accountSub)
                return {
                  personId,
                  status: "skipped",
                  reason: "record_linked",
                  message: `${nameOf(p)} is already linked to an account.`,
                }
              const open = openInvite(u.state, p.id, now())
              const failed = open && inviteMail(u.state, open).status === "failed"
              if (open && !failed)
                return {
                  personId,
                  status: "skipped",
                  reason: "invite_open",
                  message: `${nameOf(p)} already has an invite, sent on ${messageDate(open.sentAt)}: send it again from their record to replace it.`,
                }
              invite(ctx, u, v, p)
              const again = failed ? " again: the last email failed" : ""
              return {
                personId,
                status: "done",
                message: input.dryRun ? `Will be invited${again}.` : `Invite queued${again}.`,
              }
            })
            return { index, ...outcome }
          })
          // Only this call's emails: the outbox's other mail is no business of a Lead inviting their team. They wait at
          // most behind all of it, whose order the outbox doesn't keep.
          const queuedEmails = rows.filter((row) => row.status === "done").length
          const waiting = Object.values(u.state.mail).filter((m) => m.status === "pending").length
          return { rows, queuedEmails, estimatedSeconds: queuedEmails ? sendingTime(waiting) : 0 }
        },
        { dryRun: input.dryRun }
      )
    },
    /**
     * Withdraws each person's invite on their own, open or expired, with the checks of `revokeInvite`; none is skipped.
     */
    async revokeInvites(v: Viewer, input: C.PersonIdsInput): Promise<C.PersonBulkRow[]> {
      return tx(
        (u, ctx) =>
          input.personIds.map((personId, index): C.PersonBulkRow => {
            const outcome = attempt(personId, () => {
              const p = inviteTarget(ctx, u, v, personId)
              if (!lastInvite(u.state, p.id))
                return {
                  personId,
                  status: "skipped",
                  reason: "invite_not_open",
                  message: `${nameOf(p)} has no invite to withdraw.`,
                }
              revoke(ctx, u, v, p)
              return { personId, status: "done", message: input.dryRun ? "Will be withdrawn." : "Invite withdrawn." }
            })
            return { index, ...outcome }
          }),
        { dryRun: input.dryRun }
      )
    },
    async searchAccounts(v: Viewer, input: C.SearchAccountsInput): Promise<C.AccountMatch[]> {
      requireGeneral(v, "people:link")
      const accounts = await accountsOrFail()
      return tx((u) => {
        const q = input.query.toLowerCase()
        return accounts
          .filter((a) => !q || `${a.name} ${a.email ?? ""} ${a.sub}`.toLowerCase().includes(q))
          .slice(0, 100)
          .map((a) => {
            const linked = Object.values(u.state.persons).find((p) => p.accountSub === a.sub)
            return { id: a.sub, name: a.name, email: a.email ?? "", linkedTo: linked ? ref(linked) : null }
          })
      })
    },
    /** Links by hand, then sends the record's pending assignments to Auth acting as whoever linked it. */
    async linkAccount(v: Viewer, input: C.LinkAccountInput) {
      requireGeneral(v, "people:link")
      const account = (await accountsOrFail()).find((a) => a.sub === input.accountId)
      if (!account)
        fail("NOT_FOUND", "account_not_found", "That account is no longer in PoliNetwork Auth: search again.")
      // Its pending assignments would be sent as self-grants, which Auth refuses.
      if (account.sub === v.sub)
        fail("FORBIDDEN", "self_link", "You can't link your own account: ask someone else in HR to do it.")
      return tx((u, ctx) => {
        const p = link(u, find(u.state, input.personId), account.sub, v.sub, "manual", input.reason)
        sendPending(u, ctx, v, p, () => v.sub, `Linked from People: ${input.reason}`)
      })
    },
    /**
     * Takes the record's roles back from the account in Auth, then detaches it; its assignments go back to
     * `pending` for the next link. Without roles Auth holds, it detaches at once: it asks Auth afresh to tell,
     * since a role given by hand in Auth since the last answer would otherwise stay with the detached account.
     */
    async unlinkAccount(v: Viewer, input: C.UnlinkAccountInput) {
      requireGeneral(v, "people:link")
      return tx(
        (u, ctx) => {
          const p = find(u.state, input.personId)
          if (!p.accountSub)
            fail("CONFLICT", "record_not_linked", `${nameOf(p)} isn't linked to an account: nothing to unlink.`)
          if (waiting(u.state, p.id)) fail("CONFLICT", "auth_pending", WAITING)
          // One waiting for approval isn't held: it goes back to pending with the rest.
          const held = assignmentsOf(u.state, p.id).filter(
            (a) =>
              !a.endedOn &&
              a.status !== "needs_approval" &&
              !!ctx.directory &&
              isBound(ctx.directory.roles, conceptOf(a))
          )
          for (const a of held) authorize(ctx, u, v, p, bindingOf(a), "unassign")
          if (!held.length) return detach(u, p, v.sub, input.reason)
          const id = randomUUID()
          const changes = desired(u, p, [...new Set(held.map(conceptOf))]).map((c) =>
            c.kind === "team" ? { ...c, role: null } : { ...c, active: false }
          )
          const reason = `${C.UNLINK_REASON}${input.reason}`
          ctx.send(p.id, { id, actor: v.sub, sub: p.accountSub, reason, changes }, true, "unlink")
          // An earlier refusal to end one stays: it shows again if Auth refuses the unlink.
          for (const a of held) Object.assign(a, { status: "sent", commandId: id })
          log(u, p.id, v.sub, "Asked PoliNetwork Auth to take the record's roles back before unlinking", now())
        },
        { fresh: true }
      )
    },
    /** Records flagged for HR, e.g. unlinked by an account merge in PoliNetwork Auth until they are merged. */
    async listAttention(v: Viewer): Promise<C.Attention[]> {
      requireGeneral(v, "people:read")
      return tx((u) =>
        Object.values(u.state.persons)
          .flatMap((p) => (p.needsAttention ? [{ person: ref(p), reason: p.needsAttention }] : []))
          .sort((a, b) => a.person.id.localeCompare(b.person.id))
      )
    },
    /** Clears a record's flag once HR has dealt with it some other way; linking the record clears it too. */
    async dismissAttention(v: Viewer, input: C.DismissAttentionInput) {
      requireGeneral(v, "people:link")
      return tx((u) => {
        const p = find(u.state, input.personId)
        if (!p.needsAttention) fail("CONFLICT", "record_not_flagged", "The record isn't flagged")
        p.needsAttention = null
        touch(p, v.sub, now())
        log(u, p.id, v.sub, `Dismissed the attention flag: ${input.reason}`, now())
      })
    },
    async listRecentLinks(v: Viewer): Promise<C.RecentLink[]> {
      requireGeneral(v, "people:read")
      const since = new Date(now().getTime() - 30 * 86_400_000).toISOString()
      const links = await tx((u) =>
        Object.values(u.state.persons)
          .filter((p) => p.accountSub && p.linkedAt && p.linkedAt >= since)
          .sort((a, b) => ((a.linkedAt as string) < (b.linkedAt as string) ? 1 : -1))
          .map((p) => ({
            person: ref(p),
            sub: p.accountSub as string,
            method: p.linkMethod ?? "manual",
            linkedOn: romeDay(p.linkedAt as string),
            linkedBy: p.linkedBy,
          }))
      )
      if (!links.length) return []
      // The emails are only a hint for spotting a forwarded invite: without the directory, the list still shows.
      const accounts = await options.directory().catch((error) => {
        console.error(error)
        return [] as Account[]
      })
      return links.map((link) => ({ ...link, email: accounts.find((a) => a.sub === link.sub)?.email ?? null }))
    },
    /**
     * The record an invite is for, so the landing page can ask "Link this account to <name>?", and whether the
     * signed-in account is already linked to another record, so it can warn before the click. It only reads the
     * register, so it neither waits for Auth nor lays Auth's answer over it.
     */
    async previewInvite(v: Viewer, input: { token: string }): Promise<C.InvitePreview> {
      return store.transaction(async (u) => {
        const invite = inviteFor(u, input.token)
        const p = find(u.state, invite.personId)
        // A record People made on its own for the account's roles is folded into this one on accepting: no conflict
        const other = Object.values(u.state.persons).find(
          (o) => o.id !== p.id && o.accountSub === v.sub && !automatic(u, o)
        )
        return {
          personId: p.id,
          name: nameOf(p),
          expiresOn: romeDay(invite.expiresAt),
          account: { linkedTo: other ? ref(other) : null },
        }
      })
    },
    /**
     * Links the signed-in account to the invited record. Any signed-in account may accept: the single-use token is
     * the proof, not the account's email, since people often sign in with another account than the one we know.
     * Recently linked lists it, in case an invite was forwarded. Each pending assignment is sent acting as whoever
     * made it: Auth refuses self-grants, so the invitee can't be the actor.
     */
    async acceptInvite(v: Viewer, input: { token: string }) {
      return tx((u, ctx) => {
        const invite = inviteFor(u, input.token)
        const p = link(u, find(u.state, invite.personId), v.sub, v.sub, "invite", "Accepted the email invite")
        // `link` closed it with the record's other open invites: this one was accepted instead
        Object.assign(invite, {
          revokedAt: null,
          revokeReason: null,
          acceptedAt: now().toISOString(),
          acceptedBy: v.sub,
        })
        // An assignment made in Auth (kept by a record an account merge unlinked) has no person to act for it: whoever
        // sent the invite does.
        sendPending(
          u,
          ctx,
          v,
          p,
          (a) => (a.assignedBy === "auth" ? invite.sentBy : a.assignedBy),
          "Linked by accepting an invite in People"
        )
        return p.id
      })
    },

    /** Roles waiting for someone who may give them: their assigner couldn't when the record was linked. */
    async listApprovals(v: Viewer): Promise<C.AssignmentIssue[]> {
      requireGeneral(v, "people:read")
      return tx((u) =>
        Object.values(u.state.assignments)
          .filter((a) => !a.endedOn && a.status === "needs_approval")
          .map((a) => ({
            person: ref(u.state.persons[a.personId]),
            assignment: assignmentView(u.state, a),
            problem: a.refusal ?? "",
          }))
          .sort((a, b) => a.person.id.localeCompare(b.person.id))
      )
    },
    /**
     * Gives roles waiting for approval, acting as the viewer, who must pass the same rules as for giving them, and
     * takes them over (`assignedBy`). One command per record; a role Auth refuses still waits.
     */
    async approveAssignments(v: Viewer, input: C.AssignmentsInput): Promise<C.BulkRow[]> {
      const commandIds = new Map<string, string>()
      const delivered: Delivered = new Map()
      const rows = await tx(
        (u, ctx) => {
          const rows: C.BulkRow[] = []
          const approved = new Map<Person, Assignment[]>()
          input.assignmentIds.forEach((assignmentId, index) => {
            const a = u.state.assignments[assignmentId]
            const row = { index, assignmentId, personId: a?.personId ?? null }
            if (!a) {
              rows.push({ ...row, status: "failed", reason: "assignment_not_found", message: "No such assignment." })
              return
            }
            if (a.endedOn || a.status !== "needs_approval") {
              const message = a.endedOn ? "It has ended." : "It isn't waiting for approval."
              rows.push({ ...row, status: "skipped", reason: "not_awaiting_approval", message })
              return
            }
            const p = u.state.persons[a.personId]
            try {
              authorize(ctx, u, v, p, bindingOf(a), "assign")
            } catch (error) {
              rows.push({ ...row, status: "failed", ...rowFailure(error) })
              return
            }
            approved.set(p, [...(approved.get(p) ?? []), a])
            rows.push({ ...row, status: "done", message: "It can be approved." })
          })
          if (input.dryRun) return rows
          for (const [p, assignments] of approved) {
            for (const a of assignments) {
              log(u, p.id, v.sub, `Approved ${bindingOf(a)}, assigned by ${a.assignedBy}`, now())
              a.assignedBy = v.sub
            }
            touch(p, v.sub, now())
            const commandId = grant(u, ctx, p, assignments, v.sub, "Approved in People")
            for (const a of assignments) commandIds.set(a.id, commandId)
          }
          return rows
        },
        { delivered }
      )
      // The assignment can go back to pending after a merge; the command still records Auth's answer.
      return settle(
        rows,
        (row) => commandIds.get(row.assignmentId),
        delivered,
        "Given in PoliNetwork Auth.",
        "Sent to PoliNetwork Auth, which hasn't answered yet: it is sent again."
      )
    },
    /**
     * Roles on records not linked yet that won't be given when their invite is accepted: each is sent acting as its
     * assigner (whoever sent the invite, for one given in Auth), whom Auth checks then. A record linked by hand sends
     * them all acting as whoever links it instead.
     */
    async checkPending(v: Viewer): Promise<C.AssignmentIssue[]> {
      requireGeneral(v, "people:read")
      if (!v.access(v.sub))
        fail(
          "PRECONDITION_FAILED",
          "auth_unavailable",
          "PoliNetwork Auth's access snapshot isn't available, so People can't tell who may give what. Try again in a few minutes."
        )
      return tx((u, ctx) => {
        if (!ctx.directory)
          fail(
            "PRECONDITION_FAILED",
            "auth_not_configured",
            "PoliNetwork Auth isn't configured here: nothing to check."
          )
        return Object.values(u.state.assignments)
          .flatMap((a) => {
            const p = u.state.persons[a.personId]
            if (a.endedOn || a.status !== "pending" || !p || p.accountSub) return []
            const actor = a.assignedBy === "auth" ? openInvite(u.state, p.id, now())?.sentBy : a.assignedBy
            if (!actor) return []
            const problem = grantProblem(ctx.directory, p, a, actor === v.sub ? v : v.access(actor))
            return problem ? [{ person: ref(p), assignment: assignmentView(u.state, a), problem }] : []
          })
          .sort((a, b) => a.person.id.localeCompare(b.person.id))
      })
    },
    /**
     * Takes over roles waiting for their record's link, so they are given acting as the viewer, who must pass the same
     * rules as for giving them now.
     */
    async adoptAssignments(v: Viewer, input: C.AssignmentsInput): Promise<C.BulkRow[]> {
      return tx((u, ctx) =>
        input.assignmentIds.map((assignmentId, index): C.BulkRow => {
          const a = u.state.assignments[assignmentId]
          const row = { index, assignmentId, personId: a?.personId ?? null }
          if (!a) return { ...row, status: "failed", reason: "assignment_not_found", message: "No such assignment." }
          if (a.endedOn || a.status !== "pending")
            return {
              ...row,
              status: "skipped",
              reason: "not_pending",
              message: "It isn't waiting for its record to be linked.",
            }
          if (a.assignedBy === v.sub) return { ...row, status: "skipped", message: "You assigned it already." }
          const p = u.state.persons[a.personId]
          try {
            authorize(ctx, u, v, p, bindingOf(a), "assign")
          } catch (error) {
            return { ...row, status: "failed", ...rowFailure(error) }
          }
          if (!input.dryRun) {
            log(u, p.id, v.sub, `Took over ${bindingOf(a)}, assigned by ${a.assignedBy}`, now())
            a.assignedBy = v.sub
            touch(p, v.sub, now())
          }
          return { ...row, status: "done", message: "It will be given acting as you." }
        })
      )
    },
    async getMyStatus(v: Viewer): Promise<C.MyStatus> {
      return tx((u) => {
        const p = own(u.state, v)
        if (!p) return { person: null, assignments: [] }
        const assignments = assignmentsOf(u.state, p.id)
        const latest = new Map(assignments.map((a) => [conceptOf(a), a]))
        const currentRoles = new Set(assignments.filter((a) => !a.endedOn).map(conceptOf))
        return {
          person: ref(p),
          assignments: assignments
            .filter(
              (a) =>
                !a.endedOn ||
                (a.status === "refused" &&
                  a.change === "start" &&
                  latest.get(conceptOf(a)) === a &&
                  !currentRoles.has(conceptOf(a)))
            )
            .map(({ kind, team, teamRole, since, status, refusal }) => ({
              kind,
              team,
              teamRole,
              since,
              status,
              refusal,
            })),
        }
      })
    },

    async getMyRoles(v: Viewer): Promise<C.MyRoles> {
      requireSelf(v)
      return tx((u) => {
        const p = own(u.state, v)
        return {
          capoScope: p ? (confirmedOf(u.state, p.id, "capo")?.capoScope ?? null) : null,
          leads: p ? leadsOf(u.state, p.id) : [],
        }
      })
    },
    async getMyArea(v: Viewer): Promise<C.MyArea> {
      requireSelf(v)
      const objectId = v.entraObjectId(v.sub)
      // About the account, so also without a record: a socio with no People role sees the checklist too.
      const [[mine, checklist], socio] = await Promise.all([
        tx((u) => [own(u.state, v), checklistOf(u.state, v.sub)] as const),
        objectId ? socios([objectId]).then((m) => (m ? m.has(objectId) : null)) : false,
      ])
      const identity: C.MyIdentity = { telegramLinked: !!v.telegramId, microsoft365Linked: !!objectId, socio }
      if (!mine) return { state: "none", identity, checklist }
      const activity = await store.activity(mine.id)
      return read(v, (u, _, telegram): C.MyArea => {
        const p = own(u.state, v)
        if (!p) return { state: "none", identity, checklist }
        const teams = assignmentsOf(u.state, p.id).flatMap((a) =>
          a.kind === "team" && confirmed(a) ? [a.team as C.TeamId] : []
        )
        const found: { role: "capo" | "lead" | "hr"; person: Person; team: C.TeamId | null }[] = []
        const capoId = confirmedOf(u.state, p.id, "admin")?.capoOfReferenceId
        const capo = capoId && confirmedOf(u.state, capoId, "capo") ? u.state.persons[capoId] : null
        if (capo) found.push({ role: "capo", person: capo, team: null })
        for (const other of Object.values(u.state.persons)) {
          for (const team of leadsOf(u.state, other.id).filter((team) => teams.includes(team)))
            found.push({ role: "lead", person: other, team })
          if (confirmedOf(u.state, other.id, "team:hr")) found.push({ role: "hr", person: other, team: "hr" })
        }
        const team = teams[0]
        const members = team
          ? Object.values(u.state.persons).flatMap((other) => {
              const a = confirmedOf(u.state, other.id, `team:${team}`)
              return a ? [{ person: other, role: a.teamRole as "member" | "lead" }] : []
            })
          : []
        const links = telegram([p, ...found.map((c) => c.person), ...members.map((m) => m.person)])
        return {
          state: "linked",
          identity,
          checklist,
          person: record(u.state, p, v, activity, now(), links),
          contacts: found.map((c) => ({
            role: c.role,
            name: nameOf(c.person),
            telegram: telegramOf(c.person, links),
            team: c.team,
          })),
          roster: team
            ? {
                team,
                members: members.map((m) => ({
                  ...ref(m.person),
                  role: m.role,
                  telegram: telegramOf(m.person, links),
                })),
              }
            : null,
        }
      })
    },
    /**
     * My area's setup checklist choices of the signed-in account. Returns them, and whether anything changed. Kept
     * whether or not the account has a record: a socio without one sees the checklist too.
     */
    async updateMyChecklist(
      v: Viewer,
      input: C.UpdateMyChecklistInput
    ): Promise<{ before: C.MyChecklist; checklist: C.MyChecklist; changed: boolean }> {
      requireSelf(v)
      return tx(async (u) => {
        // A merge in Auth that committed while this waited for the lock: the choice goes to the account `v.sub` became,
        // rather than a row for an account that no longer exists, which the merge has already folded.
        const sub = await u.accountOf(v.sub)
        const before = checklistOf(u.state, sub)
        const at = now().toISOString()
        const after: C.MyChecklist = {
          notSocio: input.notSocio ?? before.notSocio,
          passkeyDismissed: input.passkeyDismissed ?? before.passkeyDismissed,
          doneSince: input.done === undefined ? before.doneSince : input.done ? (before.doneSince ?? at) : null,
        }
        const changed = JSON.stringify(after) !== JSON.stringify(before)
        if (changed) u.state.checklists[sub] = { id: sub, ...after, updatedAt: at }
        return { before, checklist: after, changed }
      })
    },
    /**
     * The record linked to the account whose PoliNetwork APS account is `entraObjectId`, for the socio's page in Soci:
     * `entraObjectIdOf` reads each linked account's from the access snapshot. The caller checks `people:read`. Reads
     * only the register, so it answers while Auth can't be reached.
     */
    async volunteerOf(
      entraObjectId: string,
      entraObjectIdOf: (sub: string) => string | null
    ): Promise<C.Volunteer | null> {
      return store.transaction(async (u) => {
        const p = Object.values(u.state.persons).find(
          (p) => p.accountSub !== null && entraObjectIdOf(p.accountSub) === entraObjectId
        )
        if (!p) return null
        return {
          ...ref(p),
          roles: assignmentsOf(u.state, p.id)
            .filter((a) => !a.endedOn)
            .map(({ kind, team, teamRole, capoScope }) => ({ kind, team, teamRole, capoScope })),
        }
      })
    },
    async getCapoArea(v: Viewer): Promise<C.CapoArea> {
      requireSelf(v)
      return read(v, (u, _, telegram) => {
        const p = requireOwn(u.state, v)
        const scope = confirmedOf(u.state, p.id, "capo")?.capoScope
        if (!scope) fail("FORBIDDEN", "not_current_capo", "This area is for current Capo Admins.")
        const admins = Object.values(u.state.persons).filter(
          (other) => confirmedOf(u.state, other.id, "admin")?.capoOfReferenceId === p.id
        )
        const links = telegram(admins)
        return {
          scope,
          admins: admins.map((other) => ({
            ...row(u.state, other, v, now(), links, true),
            contactEmail: null,
            phone: null,
          })),
        }
      })
    },

    /**
     * Where the role changes of a bulk call stand with Auth, one row per record, as the outbox delivers them. Open to
     * People readers and to whoever made the call; anyone else is told there is no such batch.
     */
    async getBatch(v: Viewer, input: C.BatchInput): Promise<C.BatchStatus> {
      return store.transaction(async (u) => {
        const commands = Object.values(u.state.commands)
          .filter((c) => c.batchId === input.batchId)
          .sort((a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0))
        if (!commands.length || !(general(v, "people:read") || commands.every((c) => c.request.actor === v.sub)))
          fail("NOT_FOUND", "batch_not_found", "No such batch: check its ID, which the bulk call returned.")
        return {
          batchId: input.batchId,
          rows: commands.map((c): C.BatchRow => {
            if (c.status === "applied")
              return { personId: c.personId, status: "done", message: "Given in PoliNetwork Auth." }
            if (c.status === "refused")
              return {
                personId: c.personId,
                status: "failed",
                reason: "auth_refused",
                message: `PoliNetwork Auth refused the change: ${c.error}`,
              }
            return {
              personId: c.personId,
              status: "waiting",
              message: c.attempts
                ? `PoliNetwork Auth hasn't answered yet (${c.error ?? "no answer"}): it is sent again.`
                : "Waiting to be sent to PoliNetwork Auth.",
            }
          }),
        }
      })
    },

    /**
     * Sends queued mail and role commands; the cron calls it every minute. It first reads what is due without the
     * register's lock, and enters no People transaction when nothing is. Returns what was due, and how long the oldest
     * of it had waited.
     */
    async deliverPending(): Promise<OutboxRun> {
      const at = now()
      const due = await store.outbox(at)
      const age = (since: string | null) => (since === null ? null : Math.max(0, at.getTime() - Date.parse(since)))
      const run: OutboxRun = {
        idle: !due.commands.length && !due.mail && !due.stuck,
        commands: due.commands.length,
        mail: due.mail,
        stuck: due.stuck,
        oldestCommandMs: age(due.commands[0]?.createdAt ?? null),
        oldestMailMs: age(due.oldestMailAt),
      }
      // Each command is checked again under the lock: one answered since is only reported.
      if (due.commands.length)
        await deliver(
          due.commands.map((c) => c.id),
          SWEEP_BUDGET_MS
        )
      if (!due.mail && !due.stuck) return run

      // Claim and record intent before network I/O, one email at a time: an invite withdrawn while earlier emails go out
      // is never sent. A transient failure is tried again later; an unknown outcome is not.
      for (let count = 0; count < mailPerMinute; count++) {
        const mail = await store.transaction(async (u) => {
          const at = now()
          if (count === 0)
            for (const mail of Object.values(u.state.mail))
              if (
                mail.status === "sending" &&
                mail.attemptedAt &&
                at.getTime() - Date.parse(mail.attemptedAt) > MAIL_STUCK_MS
              ) {
                settleMail(
                  mail,
                  "failed",
                  "Delivery outcome unknown after interruption; check the mailbox before retrying"
                )
                log(u, mail.personId, "system", `Email failed: ${mail.error}`, at)
              }
          // Retries first, the longest due first, so that each stays within its hour however long the queue.
          const due = Object.values(u.state.mail)
            .filter((m) => m.status === "pending" && (!m.retryAt || m.retryAt <= at.toISOString()))
            // Without a retry time, after every retry: ISO timestamps sort before "~".
            .sort((a, b) => ((a.retryAt ?? "~") < (b.retryAt ?? "~") ? -1 : 1))
          for (const mail of due) {
            // Its link would no longer work.
            const invite = mail.id.startsWith("invite:") ? u.state.invites[mail.id.slice("invite:".length)] : null
            if (invite && (invite.revokedAt || invite.acceptedAt || invite.expiresAt <= at.toISOString())) {
              settleMail(mail, "cancelled", "Not sent: the invite had closed")
              continue
            }
            Object.assign(mail, { status: "sending", attemptedAt: at.toISOString(), attempts: mail.attempts + 1 })
            return structuredClone(mail)
          }
          return null
        })
        if (!mail) break
        let sent = false
        let error: unknown = null
        try {
          await withTimeout(
            (signal) =>
              options.sendMail({ id: mail.id, to: mail.to, subject: mail.subject, text: mail.text }, { signal }),
            mailTimeout
          )
          sent = true
        } catch (err) {
          error = err
        }
        const retryIn =
          !sent && transient(error) && mail.attempts < MAIL_ATTEMPTS ? backoff(mail.attempts, error) : null
        await store.transaction(async (u) => {
          // Its record may have been merged into another meanwhile: the email moved with it.
          const current = u.state.mail[mail.id]
          if (current?.status !== "sending" || current.attemptedAt !== mail.attemptedAt) return
          if (sent) {
            settleMail(current, "sent", null)
            log(u, current.personId, "system", `Sent email: ${mail.subject}`, now())
          } else if (retryIn !== null)
            Object.assign(current, {
              status: "pending",
              error: messageOf(error),
              retryAt: new Date(now().getTime() + retryIn).toISOString(),
            })
          else {
            const message =
              mail.attempts > 1 ? `${messageOf(error)} (gave up after ${mail.attempts} attempts)` : messageOf(error)
            settleMail(current, "failed", message)
            log(u, current.personId, "system", `Email failed: ${message}`, now())
          }
        })
        // Throttled, or Graph is down: the rest wait for the next minute rather than each wait for a timeout.
        if (!sent && transient(error)) break
      }
      return run
    },
  }
}
export type PeopleService = ReturnType<typeof createPeopleService>
