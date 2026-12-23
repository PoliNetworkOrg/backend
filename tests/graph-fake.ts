/**
 * A fake Microsoft Graph tenant behind the SDK client's request builder, for tests that count provider pages. It
 * answers the reads and writes `src/azure/functions/members.ts` makes, pages like Graph (100 items by default, `$top`
 * up to 999, `@odata.nextLink` with a skip token), and records every request. No network, no credentials.
 */

export const SOCI_GROUP_ID = "1c68dbb8-4ac3-4569-a886-283b5a825cbd"
const ORIGIN = "https://graph.microsoft.com"
const BASE = `${ORIGIN}/v1.0`

export type FakeUser = {
  id: string
  displayName: string
  mail: string
  userPrincipalName: string
  givenName: string
  surname: string
  employeeId: string | null
  createdDateTime: string
  assignedLicenses: { skuId: string }[]
}

export type GraphCall = {
  method: "GET" | "POST" | "PATCH" | "DELETE"
  path: string
  query: Record<string, string>
  headers: Record<string, string>
  signal: AbortSignal | null
  retries: "default" | "off"
}

/** What a test can make the next matching GET do instead of answering. */
export type GetFault = { status: number; retryAfter?: string } | { hang: true } | { network: true }

export class FakeGraphError extends Error {
  readonly headers: Headers
  constructor(
    readonly statusCode: number,
    message: string,
    headers: Record<string, string> = {}
  ) {
    super(message)
    this.name = "GraphError"
    this.headers = new Headers(headers)
  }
}

function pageSize(query: Record<string, string>) {
  const top = Number(query.$top)
  return Number.isInteger(top) && top > 0 ? Math.min(top, 999) : 100
}

function pick(record: Record<string, unknown>, select: string | undefined) {
  if (!select) return { ...record }
  return Object.fromEntries(select.split(",").map((key) => [key.trim(), record[key.trim()] ?? null]))
}

export function fakeTenant(options: { users?: number; soci?: number; otherMembers?: number; groups?: number } = {}) {
  const users = new Map<string, FakeUser>()
  const soci: string[] = []
  const calls: GraphCall[] = []
  const faults: Array<{ match: (call: GraphCall) => boolean; fault: GetFault }> = []
  let nextId = 0

  const addUser = (overrides: Partial<FakeUser> = {}) => {
    const n = ++nextId
    const local = `user${n}`
    const user: FakeUser = {
      id: `user-${n}`,
      displayName: `User ${n}`,
      mail: `${local}@polinetwork.org`,
      userPrincipalName: `${local}@polinetwork.org`,
      givenName: "User",
      surname: String(n),
      employeeId: null,
      createdDateTime: "2025-01-01T00:00:00Z",
      assignedLicenses: [],
      ...overrides,
    }
    users.set(user.id, user)
    return user
  }

  for (let i = 0; i < (options.users ?? 0); i++) {
    const user = addUser({ employeeId: i < (options.soci ?? 0) ? String(1000 + i) : null })
    if (i < (options.soci ?? 0)) soci.push(user.id)
  }
  // Groups and devices can be members too: only `/members/microsoft.graph.user` leaves them out.
  const others = Array.from({ length: options.otherMembers ?? 0 }, (_, i) => `nested-group-${i}`)

  const groups = Array.from({ length: options.groups ?? 0 }, (_, i) => ({ id: `group-${i}` }))

  function page(call: GraphCall, items: Record<string, unknown>[]) {
    const size = pageSize(call.query)
    const offset = Number(call.query.$skiptoken ?? 0)
    const value = items.slice(offset, offset + size).map((item) => pick(item, call.query.$select))
    const next = offset + size < items.length ? offset + size : null
    // On the first page, for an advanced query that asks for it.
    const total =
      call.query.$count === "true" && call.headers.ConsistencyLevel === "eventual" && offset === 0
        ? { "@odata.count": items.length }
        : {}
    if (next === null) return { ...total, value }
    const params = new URLSearchParams({ ...call.query, $skiptoken: String(next) })
    return { ...total, value, "@odata.nextLink": `${BASE}${call.path}?${params}` }
  }

  function filterUsers(filter: string): FakeUser[] {
    const all = [...users.values()]
    const licensed = filter.match(/^\((.+)\) and assignedLicenses\/\$count ne 0$/)
    if (licensed) return filterUsers(licensed[1]).filter((u) => u.assignedLicenses.length > 0)
    const number = filter.match(/^employeeId eq '([^']+)'$/)
    if (number) return all.filter((u) => u.employeeId === number[1])
    const mail = filter.match(/^userPrincipalName eq '([^']+)' or mail eq '([^']+)'$/)
    if (mail) return all.filter((u) => u.userPrincipalName === mail[1] || u.mail === mail[2])
    if (/endswith\(mail, ?'@polinetwork\.org'\)/.test(filter))
      return all.filter((u) => u.mail.endsWith("@polinetwork.org") || u.userPrincipalName.endsWith("@polinetwork.org"))
    throw new Error(`Unexpected filter: ${filter}`)
  }

  function answerGet(call: GraphCall): unknown {
    const { path, query } = call
    if (path === "/users") {
      if (!query.$filter) throw new Error("Unfiltered /users read")
      const found = filterUsers(query.$filter)
      if (/endswith/.test(query.$filter) && call.headers.ConsistencyLevel !== "eventual")
        throw new FakeGraphError(400, "Advanced query header missing")
      return page(call, found)
    }
    if (path === "/groups") return page(call, groups)
    if (path.startsWith("/users/")) {
      const user = users.get(decodeURIComponent(path.slice("/users/".length)))
      if (!user) throw new FakeGraphError(404, "Request_ResourceNotFound")
      return pick(user, query.$select)
    }
    if (path === `/groups/${SOCI_GROUP_ID}/members`)
      return page(call, [...soci.map((id) => users.get(id) as FakeUser), ...others.map((id) => ({ id }))])
    if (path === `/groups/${SOCI_GROUP_ID}/members/microsoft.graph.user`)
      return page(
        call,
        soci.map((id) => users.get(id) as FakeUser)
      )
    throw new Error(`Unexpected Graph read: ${path}`)
  }

  function answerWrite(call: GraphCall, body: Record<string, unknown> | undefined): unknown {
    const { method, path } = call
    if (method === "POST" && path === "/users") {
      const upn = String(body?.userPrincipalName)
      if ([...users.values()].some((u) => u.userPrincipalName === upn))
        throw new FakeGraphError(
          400,
          "Another object with the same value for property userPrincipalName already exists."
        )
      const user = addUser({
        displayName: String(body?.displayName),
        mail: upn,
        userPrincipalName: upn,
        givenName: String(body?.givenName),
        surname: String(body?.surname),
        employeeId: typeof body?.employeeId === "string" ? body.employeeId : null,
      })
      return { id: user.id }
    }
    if (method === "POST" && path === `/groups/${SOCI_GROUP_ID}/members/$ref`) {
      const id = String(body?.["@odata.id"]).split("/").at(-1) as string
      if (soci.includes(id))
        throw new FakeGraphError(
          400,
          "One or more added object references already exist for the following modified properties: 'members'."
        )
      soci.push(id)
      return undefined
    }
    const memberRef = path.match(new RegExp(`^/groups/${SOCI_GROUP_ID}/members/([^/]+)/\\$ref$`))
    if (method === "DELETE" && memberRef) {
      const index = soci.indexOf(decodeURIComponent(memberRef[1]))
      if (index < 0) throw new FakeGraphError(404, "Request_ResourceNotFound")
      soci.splice(index, 1)
      return undefined
    }
    if (method === "POST" && /^\/users\/[^/]+\/assignLicense$/.test(path)) return undefined
    const userPath = path.match(/^\/users\/([^/]+)$/)
    if (userPath) {
      const id = decodeURIComponent(userPath[1])
      const user = users.get(id)
      if (!user) throw new FakeGraphError(404, "Request_ResourceNotFound")
      if (method === "PATCH") {
        users.set(id, { ...user, ...(body as Partial<FakeUser>) })
        return undefined
      }
      if (method === "DELETE") {
        users.delete(id)
        const index = soci.indexOf(id)
        if (index >= 0) soci.splice(index, 1)
        return undefined
      }
    }
    throw new Error(`Unexpected Graph write: ${method} ${path}`)
  }

  const client = {
    api(resource: string) {
      const url = new URL(resource, `${BASE}/`)
      const path = url.pathname.replace(/^\/v1\.0/, "")
      const query: Record<string, string> = Object.fromEntries(url.searchParams)
      const headers: Record<string, string> = {}
      let signal: AbortSignal | null = null
      let retries: GraphCall["retries"] = "default"
      const record = (method: GraphCall["method"]): GraphCall => {
        const call = { method, path, query: { ...query }, headers: { ...headers }, signal, retries }
        calls.push(call)
        return call
      }
      const request = {
        header(name: string, value: string) {
          headers[name] = value
          return request
        },
        headers(values: Record<string, string>) {
          Object.assign(headers, values)
          return request
        },
        count(enabled: boolean) {
          if (enabled) query.$count = "true"
          return request
        },
        select(fields: string | string[]) {
          query.$select = Array.isArray(fields) ? fields.join(",") : fields
          return request
        },
        filter(value: string) {
          query.$filter = value
          return request
        },
        top(n: number) {
          query.$top = String(n)
          return request
        },
        option(name: string, value: unknown) {
          if (name === "signal") signal = value as AbortSignal
          return request
        },
        middlewareOptions(options: Array<{ maxRetries?: number }>) {
          if (options.some((o) => o.maxRetries === 0)) retries = "off"
          return request
        },
        async get() {
          const call = record("GET")
          const index = faults.findIndex((f) => f.match(call))
          if (index >= 0) {
            const [{ fault }] = faults.splice(index, 1)
            if ("hang" in fault)
              return new Promise((_, reject) => {
                call.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")))
              })
            if ("network" in fault) throw new FakeGraphError(-1, "fetch failed")
            throw new FakeGraphError(
              fault.status,
              "Throttled",
              fault.retryAfter === undefined ? {} : { "Retry-After": fault.retryAfter }
            )
          }
          return answerGet(call)
        },
        async post(body: Record<string, unknown>) {
          return answerWrite(record("POST"), body)
        },
        async patch(body: Record<string, unknown>) {
          return answerWrite(record("PATCH"), body)
        },
        async delete() {
          return answerWrite(record("DELETE"), undefined)
        },
      }
      return request
    },
  }

  return {
    client,
    users,
    soci,
    calls,
    addUser,
    /** The next GET that `match` accepts fails (or hangs) as described, once. */
    failNext(match: (call: GraphCall) => boolean, fault: GetFault) {
      faults.push({ match, fault })
    },
    /** GETs since the last reset: one per provider page. */
    pages: () => calls.filter((c) => c.method === "GET").length,
    writes: () => calls.filter((c) => c.method !== "GET").length,
    reset() {
      calls.length = 0
    },
  }
}

export type FakeTenant = ReturnType<typeof fakeTenant>
