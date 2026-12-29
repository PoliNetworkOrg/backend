import type { Actor } from "@polinetwork/auth-kit"
import { TRPCError } from "@trpc/server"
import { getErrorShape } from "@trpc/server/unstable-core-do-not-import"
import { beforeAll, describe, expect, it, vi } from "vitest"
import { newAssignment } from "@/people/model"
import type { Context } from "@/trpc"
import { harness, master, permissions, profile } from "./people-fixtures"

const events = vi.hoisted(() => ({ write: vi.fn() }))
vi.mock("@/audit/store", () => ({ writeAuditEvent: events.write }))

Object.assign(process.env, {
  NODE_ENV: "test",
  BETTER_AUTH_SECRET: "test-secret-with-at-least-thirty-two-characters",
  ENCRYPTION_KEY: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
  DB_HOST: "localhost",
  DB_USER: "postgres",
  DB_PASS: "postgres",
  DB_NAME: "people_test",
})
let makeRouter: typeof import("@/people/router").createPeopleRouter
let DENIED_REASONS: typeof import("@/people/router").DENIED_REASONS
beforeAll(async () => {
  ;({ createPeopleRouter: makeRouter, DENIED_REASONS } = await import("@/people/router"))
})
function context(
  granted = permissions,
  actor: Actor = { kind: "user", sub: "president", client: "admin-dashboard", telegramId: "101" },
  scopes = ["backend:admin"]
): Context {
  return {
    auth: { kind: "token", actor, scopes: new Set(scopes) },
    access: {
      has: (_, p) => granted.includes(p),
      current: () => null,
      subjectBySub: () => undefined,
      subjectByTelegramId: () => undefined,
      status: () => ({ fresh: true, generation: 1, subjects: 1, lastSyncAt: 1 }),
    },
  }
}
describe("People tRPC contract", () => {
  it("refuses tokenless, service, Telegram and wrong-scope callers before reaching People", async () => {
    const h = harness()
    const r = makeRouter(h.service)
    await expect(r.createCaller({}).me.get()).rejects.toMatchObject({ code: "UNAUTHORIZED" })
    await expect(
      r.createCaller(context(permissions, { kind: "service", client: "bot" })).me.get()
    ).rejects.toMatchObject({ code: "FORBIDDEN" })
    await expect(
      r
        .createCaller(context(permissions, { kind: "telegram", client: "bot", sub: "president", telegramId: "101" }))
        .me.get()
    ).rejects.toMatchObject({ code: "FORBIDDEN" })
    await expect(
      r.createCaller(context(permissions, undefined, ["backend:public:read"])).me.get()
    ).rejects.toMatchObject({ code: "FORBIDDEN" })
  })
  it("reads a Telegram ID from the access snapshot, and filters the lists by it", async () => {
    const h = harness()
    await h.seed()
    const ctx = context()
    const subjects: Record<string, string | null> = { president: null, vice: "202" }
    ;(ctx.access as { current: () => unknown }).current = () => ({
      bySub: (sub: string) => (sub in subjects ? { sub, telegramId: subjects[sub] } : undefined),
      hasRole: () => false,
    })
    const caller = makeRouter(h.service).createCaller(ctx)
    expect((await caller.persons.list()).map((p) => [p.id, p.telegram])).toEqual([
      ["P-0001", null],
      ["P-0002", { id: "202", username: null }],
      ["P-0003", null],
    ])
    expect((await caller.persons.list({ telegram: "linked" })).map((p) => p.id)).toEqual(["P-0002"])
    expect(await caller.admins.list({ telegram: "not_linked" })).toEqual([])
    await expect(caller.persons.list({ telegram: "maybe" } as never)).rejects.toMatchObject({ code: "BAD_REQUEST" })
  })
  it("reads the PoliNetwork APS account from the access snapshot, and joins People to Soci by it", async () => {
    const h = harness({
      socios: async (ids) =>
        new Map(
          ids.includes("oid-luca")
            ? [
                [
                  "oid-luca",
                  {
                    number: 1002,
                    status: "active" as const,
                    endReason: null,
                    admittedOn: "2025-03-14",
                    endedOn: null,
                    currentFee: { year: 2026, label: "2026/27", status: "due" as const },
                  },
                ],
              ]
            : []
        ),
    })
    await h.seed()
    const subjects: Record<string, string | null> = { president: null, member: "oid-luca" }
    const caller = (granted: string[], sub = "president") => {
      const ctx = context(granted, { kind: "user", sub, client: "admin-dashboard", telegramId: null })
      ;(ctx.access as { current: () => unknown }).current = () => ({
        bySub: (s: string) => (s in subjects ? { sub: s, telegramId: null, entraObjectId: subjects[s] } : undefined),
        hasRole: () => false,
      })
      return makeRouter(h.service).createCaller(ctx)
    }
    const hr = caller([...permissions, "soci:read"])
    expect(await hr.persons.get({ id: "P-0003" })).toMatchObject({
      identity: { name: "Luca Verdi", email: "luca@example.org", telegram: null, microsoft365Linked: true },
      socio: { number: 1002, status: "active", currentFee: { status: "due" } },
    })
    expect((await hr.persons.list()).map((p) => p.socioNumber)).toEqual([null, null, 1002])
    await hr.admins.assign({ personId: "P-0003", since: "2026-10-01", capoId: null })
    expect((await hr.admins.list()).map((a) => [a.person.id, a.person.socioNumber])).toEqual([["P-0003", 1002]])
    expect(await caller(permissions).persons.get({ id: "P-0003" })).not.toHaveProperty("socio")
    expect((await caller(["people:self"], "member").me.get()).identity).toEqual({
      telegramLinked: false,
      microsoft365Linked: true,
      socio: true,
    })
  })
  it("uses the validated mutation target when extra ids are stripped", async () => {
    const h = harness()
    await h.seed()
    const person = await h.service.createPerson(master, profile())
    events.write.mockClear()
    await makeRouter(h.service)
      .createCaller(context())
      .persons.setNote({
        id: person.id,
        personId: "P-9999",
        note: "Updated",
      } as never)
    expect(events.write).toHaveBeenCalledWith(expect.objectContaining({ targetId: person.id }))
  })
  it.each(["approve", "adopt"] as const)("audits the saved people in a mixed %s call", async (operation) => {
    const h = harness()
    const assignmentIds = Array.from({ length: 5 }, () => crypto.randomUUID())
    const rows = [
      { index: 0, assignmentId: assignmentIds[0], personId: "P-0002", status: "done" as const, message: "done" },
      { index: 1, assignmentId: assignmentIds[1], personId: "P-0002", status: "done" as const, message: "done" },
      { index: 2, assignmentId: assignmentIds[2], personId: "P-0003", status: "done" as const, message: "done" },
      { index: 3, assignmentId: assignmentIds[3], personId: "P-0004", status: "skipped" as const, message: "no" },
      { index: 4, assignmentId: assignmentIds[4], personId: null, status: "failed" as const, message: "no" },
    ]
    vi.spyOn(h.service, operation === "approve" ? "approveAssignments" : "adoptAssignments").mockResolvedValue(rows)
    const caller = makeRouter(h.service).createCaller(context())
    events.write.mockClear()
    expect(await caller.assignments[operation]({ assignmentIds, personId: "P-9999" } as never)).toEqual(rows)
    expect(events.write).toHaveBeenCalledOnce()
    expect(events.write).toHaveBeenCalledWith(
      expect.objectContaining({ targetType: "people.person", targetId: "P-0002,P-0003", input: null, after: null })
    )
    events.write.mockClear()
    await caller.assignments[operation]({ assignmentIds, dryRun: true })
    expect(events.write).not.toHaveBeenCalled()
    vi.spyOn(h.service, operation === "approve" ? "approveAssignments" : "adoptAssignments").mockResolvedValue(
      rows.map((row) => ({ ...row, status: "skipped" as const }))
    )
    await caller.assignments[operation]({ assignmentIds })
    expect(events.write).not.toHaveBeenCalled()
  })
  it("keeps all affected people in the target for the largest bulk call", async () => {
    const h = harness()
    const assignmentIds = Array.from({ length: 500 }, () => crypto.randomUUID())
    const ids = assignmentIds.map((_, index) => `P-${String(index + 1).padStart(4, "0")}`)
    vi.spyOn(h.service, "adoptAssignments").mockResolvedValue(
      assignmentIds.map((assignmentId, index) => ({
        index,
        assignmentId,
        personId: ids[index],
        status: "done",
        message: "done",
      }))
    )
    events.write.mockClear()
    await makeRouter(h.service).createCaller(context()).assignments.adopt({ assignmentIds })
    expect(events.write).toHaveBeenCalledWith(
      expect.objectContaining({
        targetId: ids.slice(0, 250).join(","),
        targetLabel: `Also: ${ids.slice(250).join(",")}`,
      })
    )
  })
  it("audits an approval that Auth refuses after the record was saved", async () => {
    const h = harness()
    await h.seed()
    const assignment = await h.store.transaction(async ({ state }) =>
      newAssignment(state, {
        personId: "P-0003",
        kind: "admin",
        since: "2026-10-18",
        assignedBy: "vice",
        status: "needs_approval",
      })
    )
    h.auth.state.refusal = { status: 403, message: "refused" }
    events.write.mockClear()
    const rows = await makeRouter(h.service)
      .createCaller(context())
      .assignments.approve({ assignmentIds: [assignment.id] })
    expect(rows).toMatchObject([{ status: "failed", reason: "auth_refused" }])
    expect(h.state().assignments[assignment.id].assignedBy).toBe("president")
    expect(events.write).toHaveBeenCalledWith(
      expect.objectContaining({ targetType: "people.person", targetId: "P-0003" })
    )
  })
  it("records each row of a bulk call as its single-row procedure does, then the call with its counts", async () => {
    const h = harness()
    await h.seed(false)
    await h.store.transaction(async (u) => {
      u.state.persons["P-0002"].contactEmail = null
    })
    await h.service.sendInvite(master, { personId: "P-0003" })
    const caller = makeRouter(h.service).createCaller(context())
    const personIds = ["P-0001", "P-0002", "P-0003"]
    events.write.mockClear()
    expect((await caller.linking.sendInvites({ personIds, dryRun: true })).rows).toHaveLength(3)
    expect(events.write).not.toHaveBeenCalled()
    expect(Object.values(h.state().mail)).toHaveLength(1)

    await caller.linking.sendInvites({ personIds })
    expect(events.write).toHaveBeenCalledOnce()
    const [batch, ...rows] = events.write.mock.calls[0][0]
    expect(batch).toMatchObject({
      action: "linking.sendInvites",
      actorSub: "president",
      targetType: "people.person",
      targetId: null,
      targetLabel: "1 done, 1 skipped, 1 failed",
      outcome: "success",
    })
    expect(rows).toEqual([
      expect.objectContaining({
        action: "linking.sendInvite",
        actorSub: "president",
        targetType: "people.person",
        targetId: "P-0001",
        outcome: "success",
        error: null,
        input: null,
      }),
      expect.objectContaining({
        action: "linking.sendInvite",
        targetId: "P-0002",
        outcome: "failure",
        // The code only: the message names the person.
        error: "no_contact_email",
      }),
    ])
    // The single-row call records the same entry for its record.
    events.write.mockClear()
    await caller.linking.sendInvite({ personId: "P-0001" })
    expect(events.write).toHaveBeenCalledWith(
      expect.objectContaining({ action: "linking.sendInvite", targetType: "people.person", targetId: "P-0001" })
    )
    // Nothing to do: nothing recorded.
    events.write.mockClear()
    await caller.linking.sendInvites({ personIds: ["P-0001", "P-0003"] })
    expect(events.write).not.toHaveBeenCalled()
  })
  it("records a bulk row refused for a missing permission as denied, as a single-row call would be", async () => {
    const h = harness()
    await h.seed(false)
    const caller = makeRouter(h.service).createCaller(context(["admin:access", "people:write", "people:self"]))
    events.write.mockClear()
    const rows = await caller.teams
      .addMembers({
        teamId: "it",
        since: "2026-10-01",
        members: [
          { personId: "P-0001", role: "member" },
          { personId: "P-0002", role: "lead" },
          { personId: "P-0003", role: "member", fields: { nope: "x" } },
        ],
      })
      .then((r) => r.rows)
    expect(rows.map((row) => [row.status, row.reason])).toEqual([
      ["done", undefined],
      ["failed", "role_change_forbidden"],
      ["failed", "team_field_invalid"],
    ])
    const [batch, ...entries] = events.write.mock.calls[0][0]
    expect(batch).toMatchObject({ action: "teams.addMembers", outcome: "success" })
    expect(
      entries.map((e: { action: string; targetId: string; outcome: string }) => [e.action, e.targetId, e.outcome])
    ).toEqual([
      ["teams.addMember", "P-0001", "success"],
      ["teams.addMember", "P-0002", "denied"],
      ["teams.addMember", "P-0003", "failure"],
    ])
    // The same refusal, one record at a time.
    events.write.mockClear()
    await expect(
      caller.teams.addMember({ teamId: "it", personId: "P-0002", role: "lead", since: "2026-10-01", fields: {} })
    ).rejects.toMatchObject({ code: "FORBIDDEN" })
    expect(events.write).toHaveBeenCalledWith(expect.objectContaining({ action: "teams.addMember", outcome: "denied" }))
  })
  it.each([
    ["admins.assignMany", "admins.assign"],
    ["linking.revokeInvites", "linking.revokeInvite"],
  ] as const)("records each row of %s as %s", async (bulk, single) => {
    const h = harness()
    await h.seed(false)
    await h.service.sendInvite(master, { personId: "P-0003" })
    const caller = makeRouter(h.service).createCaller(context())
    events.write.mockClear()
    if (bulk === "admins.assignMany") await caller.admins.assignMany({ personIds: ["P-0003"], since: "2026-10-01" })
    else await caller.linking.revokeInvites({ personIds: ["P-0003"] })
    const [batch, ...entries] = events.write.mock.calls[0][0]
    expect(batch).toMatchObject({ action: bulk, targetLabel: "1 done, 0 skipped, 0 failed" })
    expect(entries).toEqual([expect.objectContaining({ action: single, targetId: "P-0003", outcome: "success" })])
  })
  it("lists as denied exactly the reasons People gives with FORBIDDEN", async () => {
    const { readdir, readFile } = await import("node:fs/promises")
    const codes = new Map<string, Set<string>>()
    for (const file of await readdir("src/people")) {
      const source = await readFile(`src/people/${file}`, "utf8")
      for (const [, code, reason] of source.matchAll(/fail\(\s*"([A-Z_]+)",\s*"([a-z_]+)"/g))
        codes.set(reason, new Set([...(codes.get(reason) ?? []), code]))
    }
    const forbidden = [...codes].filter(([, set]) => set.has("FORBIDDEN"))
    expect(forbidden.every(([, set]) => set.size === 1)).toBe(true)
    expect(forbidden.map(([reason]) => reason).sort()).toEqual([...DENIED_REASONS].sort())
  })
  it("names the records a bulk creation made, keeping their data out of the log", async () => {
    const h = harness()
    const caller = makeRouter(h.service).createCaller(context())
    events.write.mockClear()
    const rows = await caller.persons.createMany({ people: [profile(), profile("Anna", "Bianchi"), profile()] })
    expect(rows.map((row) => row.status)).toEqual(["done", "done", "skipped"])
    const [batch, ...entries] = events.write.mock.calls[0][0]
    expect(batch).toMatchObject({
      action: "persons.createMany",
      targetLabel: "2 done, 1 skipped, 0 failed",
      input: null,
    })
    expect(entries.map((e: { action: string; targetId: string }) => [e.action, e.targetId])).toEqual([
      ["persons.create", "P-0001"],
      ["persons.create", "P-0002"],
    ])
    expect(JSON.stringify(events.write.mock.calls)).not.toContain("Bianchi")
  })
  it("refuses a bulk call over 500 rows before reaching People", async () => {
    const h = harness()
    const createPeople = vi.spyOn(h.service, "createPeople")
    const people = Array.from({ length: 501 }, (_, i) => profile(`Nome${i}`, "Rossi"))
    await expect(makeRouter(h.service).createCaller(context()).persons.createMany({ people })).rejects.toMatchObject({
      code: "BAD_REQUEST",
    })
    expect(createPeople).not.toHaveBeenCalled()
  })
  it("validates profiles before reaching People", async () => {
    const h = harness()
    await h.seed()
    const r = makeRouter(h.service)
    await expect(
      r.createCaller(context()).persons.create({ ...profile(), firstName: "X".repeat(81) })
    ).rejects.toMatchObject({ code: "BAD_REQUEST" })
    expect(Object.keys(h.state().persons)).toHaveLength(3)
  })
  it("lets a signed-in account without People permissions open and accept an invite", async () => {
    const h = harness()
    await h.seed(false)
    await h.service.sendInvite(master, { personId: "P-0003" })
    const token = Object.values(h.state().mail)[0].text.match(/invite\?token=([A-Za-z0-9_-]{43})/)?.[1] ?? ""
    const actor: Actor = { kind: "user", sub: "newcomer", client: "admin-dashboard", telegramId: null }
    const caller = makeRouter(h.service).createCaller(context([], actor))
    await expect(caller.me.get()).rejects.toMatchObject({ code: "FORBIDDEN" })
    expect(await caller.me.invite({ token })).toMatchObject({ name: "Luca Verdi" })
    events.write.mockClear()
    await caller.me.acceptInvite({ token })
    expect(events.write).toHaveBeenCalledWith(
      expect.objectContaining({
        targetType: "people.person",
        targetId: "P-0003",
        input: null,
      })
    )
    expect(h.state().persons["P-0003"].accountSub).toBe("newcomer")
    expect(await caller.me.status()).toEqual({ person: { id: "P-0003", name: "Luca Verdi" }, assignments: [] })
    await expect(caller.linking.approvals()).rejects.toMatchObject({ code: "FORBIDDEN" })
  })
  it("keeps an account's checklist choices, recording a change on the account and nothing when unchanged", async () => {
    const h = harness()
    const actor: Actor = { kind: "user", sub: "socio-only", client: "admin-dashboard", telegramId: null }
    const caller = makeRouter(h.service).createCaller(context(["people:self"], actor))
    await expect(caller.me.updateChecklist({})).rejects.toMatchObject({ code: "BAD_REQUEST" })
    events.write.mockClear()
    expect(await caller.me.updateChecklist({ notSocio: true })).toEqual({
      notSocio: true,
      passkeyDismissed: false,
      doneSince: null,
    })
    expect(events.write).toHaveBeenCalledWith(
      expect.objectContaining({
        targetType: "people.checklist",
        targetId: "socio-only",
        input: { notSocio: true },
        before: { notSocio: false, passkeyDismissed: false, doneSince: null },
        after: { notSocio: true, passkeyDismissed: false, doneSince: null },
      })
    )
    events.write.mockClear()
    await caller.me.updateChecklist({ notSocio: true })
    expect(events.write).not.toHaveBeenCalled()
    expect(await caller.me.get()).toMatchObject({ state: "none", checklist: { notSocio: true } })
    await expect(
      makeRouter(h.service).createCaller(context([], actor)).me.updateChecklist({ passkeyDismissed: true })
    ).rejects.toMatchObject({ code: "FORBIDDEN" })
  })
  it("sends the reason of a People error to the client, as error.data.reason", async () => {
    const h = harness()
    await h.seed(false)
    const r = makeRouter(h.service)
    const error = await r
      .createCaller(context([]))
      .me.invite({ token: "x".repeat(43) })
      .catch((e: unknown) => e)
    expect(error).toBeInstanceOf(TRPCError)
    const shape = getErrorShape({
      config: r._def._config,
      error: error as TRPCError,
      type: "query",
      path: "me.invite",
      input: undefined,
      ctx: undefined,
    })
    expect(shape.data).toMatchObject({ code: "NOT_FOUND", reason: "invite_invalid" })
    // Errors that don't say why keep a null reason
    const plain = getErrorShape({
      config: r._def._config,
      error: new TRPCError({ code: "BAD_REQUEST" }),
      type: "query",
      path: "x",
      input: undefined,
      ctx: undefined,
    })
    expect(plain.data).toMatchObject({ reason: null, issues: null })
  })
  it("records a deletion with what was deleted, keeping its free text and profile out of the log", async () => {
    const h = harness()
    await h.seed(false)
    await h.service.setNote(master, { id: "P-0003", note: "Private HR note" })
    const caller = makeRouter(h.service).createCaller(context([...permissions, "people:delete"]))
    events.write.mockClear()
    await caller.persons.delete({ personId: "P-0003", dryRun: true })
    expect(events.write).not.toHaveBeenCalled()
    expect(await caller.persons.delete({ personId: "P-0003" })).toMatchObject({
      person: { id: "P-0003", name: "Luca Verdi" },
      note: true,
    })
    expect(events.write).toHaveBeenCalledOnce()
    const event = events.write.mock.calls[0][0]
    expect(event).toMatchObject({
      action: "persons.delete",
      outcome: "success",
      targetType: "people.person",
      targetId: "P-0003",
      targetLabel: "Luca Verdi",
      input: { personId: "P-0003" },
      before: {
        id: "P-0003",
        name: "Luca Verdi",
        contactEmail: "luca@example.org",
        assignments: [],
        counts: { note: 1, phone: 1, profileFields: 0 },
      },
      after: null,
    })
    expect(JSON.stringify(event)).not.toContain("Private HR note")

    // Refused or denied: no snapshot.
    await expect(caller.persons.delete({ personId: "P-9999" })).rejects.toMatchObject({ code: "NOT_FOUND" })
    expect(events.write).toHaveBeenLastCalledWith(
      expect.objectContaining({ outcome: "failure", targetId: "P-9999", before: null })
    )
    await expect(
      makeRouter(h.service).createCaller(context()).persons.delete({ personId: "P-0004" })
    ).rejects.toMatchObject({ code: "FORBIDDEN" })
    expect(events.write).toHaveBeenLastCalledWith(
      expect.objectContaining({ outcome: "denied", before: null, input: null })
    )
  })
  it("records a merge on the kept record, naming the one merged into it", async () => {
    const h = harness()
    await h.seed(false)
    const caller = makeRouter(h.service).createCaller(context())
    events.write.mockClear()
    const preview = await caller.persons.merge({ keepId: "P-0002", removeId: "P-0003", dryRun: true })
    expect(events.write).not.toHaveBeenCalled()
    expect(await caller.persons.merge({ keepId: "P-0002", removeId: "P-0003" })).toEqual(preview)
    expect(events.write).toHaveBeenCalledOnce()
    expect(events.write).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "persons.merge",
        outcome: "success",
        targetType: "people.person",
        targetId: "P-0002",
        targetLabel: "Merged P-0003 into P-0002",
        input: null,
        before: null,
      })
    )
    await expect(caller.persons.merge({ keepId: "P-0002", removeId: "P-0002" })).rejects.toMatchObject({
      code: "BAD_REQUEST",
    })
  })
  it("records nothing for a dry run, even one People refuses", async () => {
    const h = harness()
    await h.seed()
    const caller = makeRouter(h.service).createCaller(context([...permissions, "people:delete"]))
    events.write.mockClear()
    await expect(caller.persons.delete({ personId: "P-0003", dryRun: true })).rejects.toMatchObject({
      cause: { reason: "record_was_linked" },
    })
    await expect(caller.persons.merge({ keepId: "P-0002", removeId: "P-0003", dryRun: true })).rejects.toMatchObject({
      cause: { reason: "records_both_linked" },
    })
    expect(events.write).not.toHaveBeenCalled()
    await expect(caller.persons.merge({ keepId: "P-0002", removeId: "P-0003" })).rejects.toMatchObject({
      cause: { reason: "records_both_linked" },
    })
    expect(events.write).toHaveBeenCalledWith(
      expect.objectContaining({ action: "persons.merge", outcome: "failure", targetId: "P-0002" })
    )
  })
  it("mounts every People procedure with a dashboard policy", () => {
    const r = makeRouter(harness().service)
    const procedures = (r as unknown as { _def: { procedures: Record<string, { _def: { meta: unknown } }> } })._def
      .procedures
    const defs = Object.entries(procedures)
    for (const [, proc] of defs) expect(proc._def.meta).toMatchObject({ policy: { user: { scope: "backend:admin" } } })
    expect(Object.keys(procedures).sort()).toEqual([
      "admins.assign",
      "admins.assignMany",
      "admins.end",
      "admins.list",
      "admins.setCapoOfReference",
      "assignments.adopt",
      "assignments.approve",
      "assignments.checkPending",
      "associations.suggest",
      "batches.get",
      "capo.get",
      "capos.appoint",
      "capos.end",
      "capos.list",
      "capos.setScope",
      "courses.list",
      "linking.approvals",
      "linking.approvalsCount",
      "linking.attention",
      "linking.dismissAttention",
      "linking.invites",
      "linking.link",
      "linking.recent",
      "linking.revokeInvite",
      "linking.revokeInvites",
      "linking.searchAccounts",
      "linking.sendInvite",
      "linking.sendInvites",
      "linking.unlink",
      "me.acceptInvite",
      "me.get",
      "me.invite",
      "me.roles",
      "me.status",
      "me.updateChecklist",
      "persons.counts",
      "persons.create",
      "persons.createMany",
      "persons.delete",
      "persons.get",
      "persons.history",
      "persons.list",
      "persons.merge",
      "persons.setNote",
      "persons.update",
      "teams.addMember",
      "teams.addMembers",
      "teams.candidates",
      "teams.endMembership",
      "teams.list",
      "teams.updateFields",
    ])
  })
})
