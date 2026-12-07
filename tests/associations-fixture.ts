import { randomUUID } from "node:crypto"
import type { Command, Profile } from "@/associations/contract"
import {
  createAssociationService,
  type Mail,
  type Record,
  type RoleIssue,
  type RoleSync,
  type Store,
  type Viewer,
} from "@/associations/service"

/** Holds the representative role in Auth, as once approved. */
export const owner: Viewer = { sub: "owner", name: "Owner", email: "owner@example.org", operator: false, manage: true }
export const staff: Viewer = { sub: "staff", name: "Staff", operator: true, manage: true }
export const outsider: Viewer = { sub: "outsider", name: "Outsider", operator: false, manage: false }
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
  const roles: RoleSync[] = []
  /** Open role issues, and how operators resolved them. */
  const issues: RoleIssue[] = []
  const resolved: { id: string; operator: string; action: string }[] = []
  const store: Store = {
    list: async () => structuredClone([...rows.values()]),
    get: async (id) => structuredClone(rows.get(id) ?? null),
    byInvitation: async (hash) =>
      structuredClone([...rows.values()].find((r) => r.invitations.some((i) => i.hash === hash)) ?? null),
    published: async () => structuredClone([...rows.values()].filter((r) => r.registered && r.published)),
    roleIssues: async () => structuredClone(issues),
    async resolveRoleIssue(id, operator, action) {
      const index = issues.findIndex((issue) => issue.id === id)
      if (index < 0) return null
      resolved.push({ id, operator, action })
      return issues.splice(index, 1)[0]
    },
    async create(r, command, actor) {
      const key = `${actor}:${command}`
      if (creation.has(key)) return creation.get(key)!
      rows.set(r.id, structuredClone(r))
      creation.set(key, r.id)
      return r.id
    },
    async change(id, fn, options) {
      const r = structuredClone(rows.get(id)!)
      const since = new Date(Date.now() - 86_400_000).toISOString()
      const recentRequests = options?.requester
        ? [...rows.values()]
            .flatMap((row) => row.requests)
            .filter(
              (q) => q.by === options.requester && ["access", "membership"].includes(q.kind) && q.createdAt > since
            ).length
        : 0
      const effects = { mail: [] as Mail[], roles: [] as RoleSync[], recentRequests }
      const result = fn(r, effects)
      rows.set(id, r)
      mails.push(...effects.mail)
      roles.push(...effects.roles)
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
  return { service, store, rows, mails, roles, issues, resolved, command, registered }
}
