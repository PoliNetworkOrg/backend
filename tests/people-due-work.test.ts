import { describe, expect, it, vi } from "vitest"
import { DIRECTORY_TTL_MS } from "@/people/service"
import { harness, master } from "./people-fixtures"

const since = "2026-10-01"
const graphError = (statusCode: number, message: string) =>
  Object.assign(new Error(message), { statusCode, headers: new Headers() })
/** A People transaction left open until `release`, as a long write holds the lock. */
function hold(h: ReturnType<typeof harness>, fn: Parameters<typeof h.store.transaction>[0] = async () => {}) {
  let release = () => {}
  const released = new Promise<void>((resolve) => {
    release = resolve
  })
  let entered = () => {}
  const holding = new Promise<void>((resolve) => {
    entered = resolve
  })
  const done = h.store.transaction(async (u) => {
    await fn(u)
    entered()
    await released
  })
  return {
    holding,
    release: () => {
      release()
      return done
    },
  }
}

describe("the role revision", () => {
  it("is read without a People transaction before asking Auth", async () => {
    const h = harness()
    await h.seed()
    const transaction = vi.spyOn(h.store, "transaction")
    const roleRevision = vi.spyOn(h.store, "roleRevision")
    await h.service.listPeople(master)
    expect(roleRevision).toHaveBeenCalledTimes(1)
    // Only the read itself: the revision no longer costs a transaction of its own.
    expect(transaction).toHaveBeenCalledTimes(1)
  })

  it("is the committed one while a transaction runs", async () => {
    const h = harness()
    const { holding, release } = hold(h, async (u) => {
      u.state.counters.roleRevision = 7
    })
    await holding
    expect(await h.store.roleRevision()).toBe(0)
    await release()
    expect(await h.store.roleRevision()).toBe(7)
  })

  it("doesn't lay over the register an answer read while a confirmation was being saved", async () => {
    const h = harness()
    await h.seed()
    expect((await h.service.listTeams(master)).find((t) => t.id === "it")?.members).toHaveLength(0)
    h.auth.give("member", "it-member")
    h.advance(DIRECTORY_TTL_MS + 1)
    // Auth confirms a role change, and People is saving its answer: the revision advances when it commits.
    const { holding, release } = hold(h, async (u) => {
      u.state.counters.roleRevision = (u.state.counters.roleRevision ?? 0) + 1
    })
    await holding
    const reads = h.auth.state.reads
    const listing = h.service.listPeople(master)
    await vi.waitFor(() => expect(h.auth.state.reads).toBe(reads + 1))
    await release()
    await listing
    // Read before the confirmation committed: not applied, and read again next time.
    expect(h.state().assignments).toEqual({})
    expect((await h.service.listTeams(master)).find((t) => t.id === "it")?.members).toHaveLength(1)
    expect(h.auth.state.reads).toBe(reads + 2)
  })
})

describe("the minute's outbox run", () => {
  it("enters no People transaction when nothing is due", async () => {
    const h = harness()
    await h.seed()
    const transaction = vi.spyOn(h.store, "transaction")
    expect(await h.service.deliverPending()).toEqual({
      idle: true,
      commands: 0,
      mail: 0,
      stuck: 0,
      oldestCommandMs: null,
      oldestMailMs: null,
    })
    expect(transaction).not.toHaveBeenCalled()
    expect(h.sendMail).not.toHaveBeenCalled()
  })

  it("answers while a People transaction holds the register, when nothing is due", async () => {
    const h = harness()
    const { holding, release } = hold(h)
    await holding
    expect(await h.service.deliverPending()).toMatchObject({ idle: true })
    await release()
  })

  it("sends a queued role command, and says how long it waited", async () => {
    const h = harness()
    await h.seed()
    await h.service.listPeople(master)
    h.auth.state.mode = "down"
    await h.service.assignAdmin(master, { personId: "P-0003", since, capoId: null })
    expect(Object.values(h.state().commands)).toMatchObject([{ status: "queued" }])
    h.advance(5 * 60_000)
    h.auth.state.mode = "up"
    expect(await h.service.deliverPending()).toEqual({
      idle: false,
      commands: 1,
      mail: 0,
      stuck: 0,
      oldestCommandMs: 5 * 60_000,
      oldestMailMs: null,
    })
    expect(Object.values(h.state().commands)).toMatchObject([{ status: "applied" }])
    expect(await h.service.deliverPending()).toMatchObject({ idle: true })
  })

  it("only reports a command answered after the check", async () => {
    const h = harness()
    await h.seed()
    await h.service.listPeople(master)
    h.auth.state.mode = "down"
    await h.service.assignAdmin(master, { personId: "P-0003", since, capoId: null })
    h.auth.state.mode = "up"
    const [command] = Object.values(h.state().commands)
    const outbox = h.store.outbox.bind(h.store)
    // Another instance delivers it between this run's check and its transaction.
    vi.spyOn(h.store, "outbox").mockImplementationOnce(async (at) => {
      const due = await outbox(at)
      await h.service.deliverPending()
      return due
    })
    const sent = () => h.auth.state.calls.filter((c) => c.id === command.id).length
    const before = sent()
    expect(await h.service.deliverPending()).toMatchObject({ commands: 1 })
    // Sent once, by the other instance.
    expect(sent()).toBe(before + 1)
    expect(h.state().commands[command.id]).toMatchObject({ status: "applied" })
  })

  it("sends due mail, waits for a retry's time, and says how long the oldest waited", async () => {
    const h = harness()
    await h.seed(false)
    await h.service.sendInvite(master, { personId: "P-0003" })
    h.advance(90_000)
    h.sendMail.mockRejectedValueOnce(graphError(503, "Unavailable"))
    expect(await h.service.deliverPending()).toMatchObject({ idle: false, mail: 1, oldestMailMs: 90_000 })
    const [mail] = Object.values(h.state().mail)
    expect(mail).toMatchObject({ status: "pending", retryAt: "2026-10-18T10:02:30.000Z" })
    // Not due yet: nothing to do.
    const transaction = vi.spyOn(h.store, "transaction")
    h.advance(30_000)
    expect(await h.service.deliverPending()).toMatchObject({ idle: true, mail: 0 })
    expect(transaction).not.toHaveBeenCalled()
    h.advance(30_000)
    expect(await h.service.deliverPending()).toMatchObject({ idle: false, mail: 1, oldestMailMs: 150_000 })
    expect(h.state().mail[mail.id]).toMatchObject({ status: "sent" })
    expect(h.sendMail).toHaveBeenCalledTimes(2)
  })

  it("settles an email an interrupted run left sending, with nothing else due", async () => {
    const h = harness()
    await h.seed(false)
    await h.service.sendInvite(master, { personId: "P-0003" })
    const [mail] = Object.values(h.state().mail)
    await h.store.transaction(async (u) => {
      Object.assign(u.state.mail[mail.id], { status: "sending", attemptedAt: "2026-10-18T10:00:00.000Z", attempts: 1 })
    })
    h.advance(10 * 60_000)
    expect(await h.service.deliverPending()).toMatchObject({ idle: true, stuck: 0 })
    h.advance(1)
    expect(await h.service.deliverPending()).toMatchObject({ idle: false, mail: 0, stuck: 1 })
    expect(h.state().mail[mail.id]).toMatchObject({ status: "failed" })
    expect(h.sendMail).not.toHaveBeenCalled()
  })
})
