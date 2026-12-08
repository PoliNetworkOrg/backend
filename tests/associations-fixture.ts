import { randomUUID } from "node:crypto"
import { TRPCError } from "@trpc/server"
import type { Command, Profile } from "@/associations/contract"
import { createAssociationService, type Mail, type Record, type Store, type Viewer } from "@/associations/service"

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
}
export function harness() {
  const rows = new Map<string, Record>()
  const creation = new Map<string, string>()
  const mails: Mail[] = []
  const store: Store = {
    list: async () => structuredClone([...rows.values()]),
    get: async (id) => structuredClone(rows.get(id) ?? null),
    byInvitation: async (hash) =>
      structuredClone([...rows.values()].find((r) => r.invitations.some((i) => i.hash === hash)) ?? null),
    published: async () => structuredClone([...rows.values()].filter((r) => r.registered && r.published)),
    async create(r, command, actor) {
      const key = `${actor}:${command}`
      const previous = creation.get(key)
      if (previous) {
        if (rows.get(previous)?.creationFingerprint !== r.creationFingerprint) throw new TRPCError({ code: "CONFLICT" })
        return { id: previous, replayed: true }
      }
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
  const service = createAssociationService(store, "https://admin.example.org")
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
