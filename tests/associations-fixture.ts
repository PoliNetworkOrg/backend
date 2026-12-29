import { randomUUID } from "node:crypto"
import { TRPCError } from "@trpc/server"
import type { Command, EventCommand, EventContent, Profile } from "@/associations/contract"
import type { CourseCatalogue } from "@/associations/courses"
import { type CalendarEvent, createEventService, type EventStore, moveEventAndInvitation } from "@/associations/events"
import { createHomeService } from "@/associations/home"
import {
  type Account,
  createAssociationService,
  type Mail,
  type MovedEvent,
  type Record,
  type Store,
  type Viewer,
} from "@/associations/service"
import { uploadedImages } from "@/associations/uploads"
import { romeDay } from "@/utils/calendar"

export const owner: Viewer = { sub: "owner", name: "Owner", email: "owner@example.org", operator: false }
export const staff: Viewer = { sub: "staff", name: "Staff", operator: true }
export const outsider: Viewer = { sub: "outsider", name: "Outsider", operator: false }
export const profile: Profile = {
  name: "Association",
  acronym: "A",
  descriptionIt: "Descrizione",
  descriptionEn: "Description",
  email: "info@example.org",
  logo: null,
  links: [{ platform: "telegram", label: "Canale", url: "https://t.me/example" }],
  courses: [],
  crossProgramme: false,
  campuses: [],
  contacts: [],
}
/** For the parts of the home that are not about promotions. */
export const noPromotions = {
  forHome: async () => [],
  counts: async () => ({ promotions: 0, promotionsToSchedule: 0, promotionsOverdue: 0, promotionsToCheck: 0 }),
}
export function harness(
  options: {
    afterMerge?: (v: Viewer, destinationId: string, moved: MovedEvent[]) => Promise<void>
    /** Replaces the directory lookup, e.g. to make it fail. */
    findAccount?: (email: string) => Promise<Account | null>
    /** The names accounts have in Auth now, by account. */
    names?: Map<string, string>
    /** Politecnico's courses, for profiles that name some. */
    catalogue?: CourseCatalogue
  } = {}
) {
  const rows = new Map<string, Record>()
  const creation = new Map<string, string>()
  const mails: Mail[] = []
  const store: Store = {
    list: async () => structuredClone([...rows.values()]),
    get: async (id) => structuredClone(rows.get(id) ?? null),
    byInvitation: async (hash) =>
      structuredClone(
        [...rows.values()].find(
          (r) => r.invitations.some((i) => i.hash === hash) || !!r.acceptedInvitations?.some((i) => i.hash === hash)
        ) ?? null
      ),
    published: async () => structuredClone([...rows.values()].filter((r) => r.registered && r.published)),
    active: async () => structuredClone([...rows.values()].filter((r) => r.registered && r.status === "active")),
    countActive: async () =>
      [...rows.values()].filter((r) => r.registered && r.status === "active" && !r.deletedAt).length,
    async create(r, command, actor, prepare) {
      const key = `${actor}:${command}`
      const previous = creation.get(key)
      if (previous) {
        if (rows.get(previous)?.creationFingerprint !== r.creationFingerprint) throw new TRPCError({ code: "CONFLICT" })
        return { id: previous, replayed: true }
      }
      const check = await prepare?.()
      check?.()
      rows.set(r.id, structuredClone(r))
      creation.set(key, r.id)
      return { id: r.id, replayed: false }
    },
    async change(id, fn, options) {
      const r = structuredClone(rows.get(id)!)
      const since = new Date(Date.now() - 86_400_000).toISOString()
      const recentRequests = options?.requester
        ? [...rows.values()]
            .flatMap((row) => row.requests)
            .filter(
              (q) =>
                q.by === options.requester &&
                ["access", "membership"].includes(q.kind) &&
                q.createdAt > since &&
                !q.staffProposal
            ).length
        : 0
      const recipient = options?.recipient?.toLowerCase()
      const recentInvitation =
        !!recipient &&
        [...rows.values()].some((row) =>
          row.requests.some(
            (q) => q.membershipSource === "invite" && q.email.toLowerCase() === recipient && q.createdAt > since
          )
        )
      const effects = { mail: [] as Mail[], recentRequests, recentInvitation }
      const result = fn(r, effects)
      rows.set(id, r)
      mails.push(...effects.mail)
      return result
    },
    async transfer(from, to, fn) {
      const a = structuredClone(rows.get(from)!)
      const b = structuredClone(rows.get(to)!)
      const result = fn(a, b)
      rows.set(from, a)
      rows.set(to, b)
      return result
    },
  }
  // The accounts PoliNetwork Auth knows, by address, for representatives the Direttivo adds directly.
  const findAccount = async (email: string) => {
    const account = [owner, collaborator, partner, stranger].find((v) => v.email === email.toLowerCase())
    return account ? { sub: account.sub, name: account.name, email: account.email ?? null } : null
  }
  // Their addresses, for the responsibles asked to confirm an access request.
  const contact = async (sub: string) => ({
    email: [owner, collaborator, partner, stranger].find((v) => v.sub === sub)?.email,
    name: options.names?.get(sub),
  })
  const service = createAssociationService(
    store,
    "https://admin.example.org",
    uploaded,
    options.findAccount ?? findAccount,
    options.afterMerge,
    contact,
    options.catalogue
  )
  async function command(
    v: Viewer,
    id: string,
    action: Command extends infer T ? (T extends Command ? Omit<T, "id" | "revision" | "commandId"> : never) : never
  ) {
    return service.command(v, { ...action, id, revision: rows.get(id)!.revision, commandId: randomUUID() } as Command)
  }
  async function registered() {
    const { id } = await service.create(owner, {
      profile,
      explanation: "I represent this association",
      submit: true,
      commandId: randomUUID(),
    })
    const requestId = rows.get(id)!.requests[0].id
    await command(staff, id, { action: "review", requestId, decision: "approve", reason: "Verified official contact" })
    return id
  }
  return { service, store, rows, mails, command, registered }
}

export const collaborator: Viewer = {
  sub: "collaborator",
  name: "Collaborator",
  email: "co@example.org",
  operator: false,
}
export const partner: Viewer = { sub: "partner", name: "Partner", email: "partner@example.org", operator: false }
export const stranger: Viewer = { sub: "stranger", name: "Stranger", email: "stranger@example.org", operator: false }
const inAWeek = (hours = 0) => new Date(Date.now() + 7 * 86_400_000 + hours * 3_600_000).toISOString()
export const content = (patch: Partial<EventContent> = {}): EventContent => ({
  title: "Serata giochi",
  descriptionIt: "Giochi da tavolo",
  descriptionEn: "Board games",
  startsAt: inAWeek(),
  endsAt: inAWeek(3),
  online: false,
  venue: "Aula B.2.1",
  link: "",
  poster: null,
  coOrganizerIds: [],
  ...patch,
})

/** Where the tests' uploads live: `uploaded(url)` as in production, for this account and container. */
export const uploaded = uploadedImages("teststorage", "uploads")
export const uploadedUrl = (name = "AbCdEfGhIjKlMnOpQrStU.png") =>
  `https://teststorage.blob.core.windows.net/uploads/${name}`

/** Calendar events over an in-memory store, on top of `harness()`. */
export function eventHarness() {
  const h = harness({ afterMerge: (v, destinationId, moved) => events.afterMerge(v, destinationId, moved) })
  const rows = new Map<string, CalendarEvent>()
  const mails: Mail[] = []
  const visible = (e: CalendarEvent) => !e.deletedAt
  const store: EventStore = {
    events: async ({ associationId, status }) =>
      structuredClone(
        [...rows.values()].filter(
          (e) =>
            visible(e) &&
            (!associationId ||
              e.associationId === associationId ||
              e.content.coOrganizerIds.includes(associationId) ||
              !!e.published?.content.coOrganizerIds.includes(associationId)) &&
            (!status || e.status === status)
        )
      ),
    // Every event of theirs: which ones need attention is decided by the service, PostgreSQL only skips the others.
    pending: async ({ associationIds, ownDrafts }) =>
      structuredClone(
        [...rows.values()].filter(
          (e) =>
            visible(e) &&
            (associationIds.some((id) =>
              [e.associationId, ...e.content.coOrganizerIds, ...(e.published?.content.coOrganizerIds ?? [])].includes(
                id
              )
            ) ||
              (ownDrafts && e.managedBy === "polinetwork" && ["draft", "changes_requested"].includes(e.status)))
        )
      ),
    countSubmitted: async () =>
      [...rows.values()].filter(
        (e) => visible(e) && e.status === "submitted" && !(e.associationId && h.rows.get(e.associationId)?.deletedAt)
      ).length,
    approvedByMonth: async (months) =>
      months.map((month) => ({
        month,
        count: [...rows.values()].filter(
          (e) =>
            visible(e) &&
            e.status === "approved" &&
            !(e.associationId && h.rows.get(e.associationId)?.deletedAt) &&
            e.content.startsAt &&
            romeDay(new Date(e.content.startsAt)).startsWith(month)
        ).length,
      })),
    upcoming: async () =>
      structuredClone(
        [...rows.values()].filter((e) => visible(e) && Date.parse(e.published?.content.startsAt ?? "") > 0)
      ),
    event: async (id) => structuredClone([...rows.values()].find((e) => e.id === id && visible(e)) ?? null),
    async create(id, associationId, actor, operation) {
      const existing = rows.get(id)
      const e = operation(associationId ? structuredClone(h.rows.get(associationId)!) : null, !!existing)
      if (existing) {
        if (existing.createdBy !== actor || existing.deletedAt) throw new Error("conflict")
        if (JSON.stringify(existing.content) !== JSON.stringify(e.content)) throw new Error("conflict: other content")
        return { id: e.id, replayed: true }
      }
      rows.set(e.id, structuredClone(e))
      return { id: e.id, replayed: false }
    },
    async change(id, _actor, additionalAssociationIds, operation) {
      const e = structuredClone(rows.get(id))
      if (!e || e.deletedAt) throw new Error("not found")
      const associations = new Map(
        [
          ...(e.associationId ? [e.associationId] : []),
          ...e.content.coOrganizerIds,
          ...(e.published?.content.coOrganizerIds ?? []),
          ...additionalAssociationIds,
        ].flatMap((associationId) => {
          const association = h.rows.get(associationId)
          return association ? [[associationId, structuredClone(association)]] : []
        })
      )
      mails.push(...operation(e, associations))
      rows.set(id, e)
    },
  }
  // A merge of associations moves their events, as the PostgreSQL store does in the same transaction.
  const transfer = h.store.transfer
  h.store.transfer = async (from, to, fn, actor, moveEvents) => {
    const result = await transfer(from, to, fn, actor, moveEvents)
    if (moveEvents) {
      const moved: MovedEvent[] = []
      for (const e of rows.values()) {
        const { changed, invite } = moveEventAndInvitation(e, from, to)
        if (!changed) continue
        e.revision++
        if (e.status === "submitted") e.submittedRevision = e.revision
        const waiting = e.status === "submitted" && !e.deletedAt
        moved.push({ id: e.id, invite: invite && waiting, waiting })
      }
      moveEvents(moved)
    }
    return result
  }
  const events = createEventService(
    store,
    h.store,
    "https://admin.example.org",
    uploaded,
    async (sub) => [owner, collaborator, partner, stranger].find((viewer) => viewer.sub === sub) ?? {}
  )
  /** A registered association whose representatives are `owner` (responsible) and `collaborator`. */
  async function association() {
    const id = await h.registered()
    const r = h.rows.get(id)!
    r.members.push({ sub: collaborator.sub, name: collaborator.name, role: "collaborator", active: true })
    r.published = r.profile
    r.legacyId = h.rows.size
    return id
  }
  async function command(
    v: Viewer,
    id: string,
    action: EventCommand extends infer T ? (T extends EventCommand ? Omit<T, "id" | "revision"> : never) : never
  ) {
    return events.command(v, { ...action, id, revision: rows.get(id)!.revision } as EventCommand)
  }
  async function submitted(associationId: string, patch: Partial<EventContent> = {}) {
    const { id } = await events.create(collaborator, { id: randomUUID(), associationId, content: content(patch) })
    await command(owner, id, { action: "submit" })
    return id
  }
  const home = createHomeService(h.store, events, noPromotions)
  return { h, rows, mails, events, home, association, command, submitted }
}
