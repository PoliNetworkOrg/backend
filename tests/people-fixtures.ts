import { vi } from "vitest"
import { type Course, TEAM_IDS } from "@/people/contract"
import { assignmentsOf, log, newPerson } from "@/people/model"
import { createPeopleService, type PeopleOptions } from "@/people/service"
import {
  type Account,
  type Activity,
  emptyState,
  MAIL_STUCK_MS,
  type PeopleState,
  type UnitOfWork,
  type Viewer,
} from "@/people/types"
import { monthEnds, romeMonths } from "@/utils/calendar"

type Merge = UnitOfWork["merges"][number]

import { fakeAuth } from "./people-auth"

export { BOUND, fakeAuth } from "./people-auth"

export const profile = (firstName = "Mario", lastName = "Rossi") => ({
  firstName,
  lastName,
  contactEmail: `${firstName.toLowerCase()}@example.org`,
  phone: "+3902000000",
})
/** Two versions of Ingegneria Informatica (the older one no longer offered), and a design course. */
export const COURSES: Course[] = [
  {
    code: 531,
    name: "Ingegneria Informatica",
    level: "bachelor",
    school: "3i",
    regulation: "96/23",
    campuses: ["Milano Leonardo", "Cremona"],
    languages: ["Italiano"],
    active: true,
  },
  {
    code: 358,
    name: "Ingegneria Informatica",
    level: "bachelor",
    school: "3i",
    regulation: "270",
    campuses: ["Milano Leonardo", "Cremona"],
    languages: ["Italiano"],
    active: false,
  },
  {
    code: 1162,
    name: "Design della Comunicazione",
    level: "bachelor",
    school: "design",
    regulation: "96/23",
    campuses: ["Milano Bovisa"],
    languages: ["Italiano"],
    active: true,
  },
]
/**
 * `snapshot` is the Telegram ID the access snapshot lists for each account, by sub; `objectIds` the Microsoft 365 object
 * ID of the PoliNetwork APS account linked to it.
 */
export const viewer = (
  sub: string,
  permissions: string[],
  roles: string[] = [],
  snapshot: Record<string, string> = {},
  objectIds: Record<string, string> = {}
): Viewer => ({
  sub,
  telegramId: snapshot[sub] ?? null,
  can: (key) => permissions.includes(key),
  holdsRole: (key) => roles.includes(key),
  access: () => null,
  linkedTelegram: (other) => snapshot[other] ?? null,
  entraObjectId: (other) => objectIds[other] ?? null,
})
export const permissions = [
  "admin:access",
  "people:self",
  "people:read",
  "people:write",
  "people:appoint",
  "people:link",
]
/** HR with every People permission, and nothing else Auth knows of. */
export const master = viewer("president", permissions)

/** By date, then by insertion, as the PostgreSQL store reads a record's history. */
const newestFirst = (entries: Activity[]) =>
  entries
    .map((entry, i) => ({ entry, i }))
    .sort((a, b) => (a.entry.at === b.entry.at ? b.i - a.i : a.entry.at < b.entry.at ? 1 : -1))
    .map(({ entry }) => entry)

/** A rollback-capable serialized unit of work; production concurrency is tested separately against PostgreSQL. */
export function harness(overrides: Partial<PeopleOptions> = {}) {
  let state = emptyState()
  for (const course of COURSES) state.courses[course.code] = course
  let history: Activity[] = []
  let tail: Promise<unknown> = Promise.resolve()
  /** `common_merged_subjects`: accounts Auth merged into another. */
  const mergedSubjects = new Map<string, string>()
  /** Whether a transaction is running, which holds People's lock in PostgreSQL. */
  let inTransaction = false
  let clock = new Date("2026-10-18T10:00:00Z")
  const accounts: Account[] = [
    { sub: "president", name: "Mario Rossi", email: "mario@example.org" },
    { sub: "vice", name: "Anna Bianchi", email: "anna@example.org" },
    { sub: "member", name: "Luca Verdi", email: "luca@example.org" },
  ]
  const store: PeopleOptions["store"] = {
    transaction(fn) {
      const run = tail.then(async () => {
        const draft: UnitOfWork = {
          state: structuredClone(state),
          activity: [] as Activity[],
          merges: [] as Merge[],
          deletes: [],
          mergedAccounts: [],
          accountOf: async (sub) => mergedSubjects.get(sub) ?? sub,
          history: async (personId) => newestFirst(history.filter((a) => a.personId === personId)),
        }
        inTransaction = true
        const result = await fn(draft).finally(() => {
          inTransaction = false
        })
        state = draft.state
        history = [...history, ...draft.activity]
          .map((a) => {
            const merge = draft.merges.find((m) => m.from === a.personId)
            return merge ? { ...a, personId: merge.into } : a
          })
          .filter((a) => !draft.deletes.includes(a.personId))
        return result
      })
      tail = run.catch(() => {})
      return run
    },
    async activity(personId) {
      return newestFirst(history.filter((a) => a.personId === personId))
    },
    // What the last transaction committed, without waiting for the one running: PostgreSQL reads courses outside the lock.
    async listCourses() {
      return structuredClone(Object.values(state.courses))
    },
    async roleRevision() {
      return state.counters.roleRevision ?? 0
    },
    async outbox(at) {
      const due = Object.values(state.mail).filter(
        (m) => m.status === "pending" && (!m.retryAt || m.retryAt <= at.toISOString())
      )
      const queuedAt = due
        .map((m) => state.invites[m.id.slice("invite:".length)]?.sentAt)
        .filter((sentAt): sentAt is string => !!sentAt)
        .sort()
      return {
        commands: Object.values(state.commands)
          .filter((c) => c.status === "queued")
          .sort((a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : a.id < b.id ? -1 : 1))
          .map((c) => ({ id: c.id, createdAt: c.createdAt })),
        mail: due.length,
        oldestMailAt: queuedAt[0] ?? null,
        stuck: Object.values(state.mail).filter(
          (m) => m.status === "sending" && m.attemptedAt && at.getTime() - Date.parse(m.attemptedAt) > MAIL_STUCK_MS
        ).length,
      }
    },
    async counts() {
      const people = (held: (a: PeopleState["assignments"][string]) => boolean) =>
        new Set(Object.keys(state.persons).filter((id) => assignmentsOf(state, id).some((a) => !a.endedOn && held(a))))
          .size
      return {
        volunteers: people(() => true),
        inTeams: people((a) => a.kind === "team"),
        teams: TEAM_IDS.map((team) => ({ team, people: people((a) => a.team === team) })),
      }
    },
    async volunteersByMonth(now, count) {
      const months = romeMonths(now, count)
      return monthEnds(now, months).map((day, index) => ({
        month: months[index],
        count: Object.keys(state.persons).filter((id) =>
          assignmentsOf(state, id).some((a) => a.since <= day && (!a.endedOn || a.endedOn > day))
        ).length,
      }))
    },
    async awaitingApproval() {
      return Object.values(state.assignments).filter((a) => !a.endedOn && a.status === "needs_approval").length
    },
  }
  const auth = fakeAuth()
  /** `tg_users`: the username the bot last saw for each Telegram ID, `null` for a user without one. */
  const telegramUsers = new Map<string, string | null>()
  const telegramUsernames = vi.fn<PeopleOptions["telegramUsernames"]>(async (ids) => {
    if (inTransaction) throw new Error("tg_users read while People's lock is held")
    return new Map(ids.flatMap((id) => (telegramUsers.has(id) ? [[id, telegramUsers.get(id) ?? null] as const] : [])))
  })
  const sendMail = vi.fn<PeopleOptions["sendMail"]>().mockResolvedValue(undefined)
  const service = createPeopleService({
    store,
    dashboardUrl: "https://admin.example.org",
    now: () => clock,
    directory: async () => accounts,
    peopleRoles: auth.auth,
    telegramUsernames,
    sendMail,
    ...overrides,
  })
  /** P-0001 Mario (president), P-0002 Anna (vice), P-0003 Luca (member), all linked. */
  async function seed(linked = true) {
    await store.transaction(async (u) => {
      const people = [profile(), profile("Anna", "Bianchi"), profile("Luca", "Verdi")].map((p) =>
        newPerson(u.state, p, "seed", clock)
      )
      for (const [i, p] of people.entries()) {
        if (linked) p.accountSub = accounts[i].sub
        log(u, p.id, "seed", "Seeded", clock)
      }
    })
  }
  return {
    service,
    store,
    auth,
    state: () => structuredClone(state),
    history: () => [...history],
    accounts,
    sendMail,
    telegramUsers,
    telegramUsernames,
    mergedSubjects,
    seed,
    advance: (ms: number) => {
      clock = new Date(clock.getTime() + ms)
    },
  }
}
