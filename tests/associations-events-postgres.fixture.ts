import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { SQL } from "bun"
import { drizzle } from "drizzle-orm/bun-sql"
import { migrate } from "drizzle-orm/bun-sql/migrator"
import type { EventContent } from "@/associations/contract"
import { createEventService } from "@/associations/events"
import { createEventStore } from "@/associations/events-pg"
import { createHomeService, eventItems } from "@/associations/home"
import { applyAssociationMerge } from "@/associations/merge"
import { createAssociationService, type Viewer } from "@/associations/service"
import { createAssociationStore } from "@/associations/store-pg"
import { schema } from "@/db/schema"
import { associationMail } from "@/db/schema/web/association-portal"
import { romeDay } from "@/utils/calendar"
import { noPromotions } from "./associations-fixture"
import { drainWithEffect } from "./fixtures/effect-outbox"

// One run of the outbox's sender, the delivery-state worker.
const drainAssociationMail = drainWithEffect

const connection = {
  hostname: "127.0.0.1",
  port: Number(process.env.SEED_TEST_DB_PORT),
  username: "seed_test",
  password: "seed_test",
}
const admin = new SQL({ ...connection, database: "postgres" })
const name = `association_events_test_${process.pid}`
let created = false
let client: SQL | undefined
try {
  await admin.unsafe(`CREATE DATABASE ${name}`)
  created = true
  const sqlClient = new SQL({ ...connection, database: name })
  client = sqlClient
  const db = drizzle({ client, schema })
  await migrate(db, { migrationsFolder: "./drizzle" })
  const registry = createAssociationStore(db)
  const portal = createAssociationService(
    registry,
    "https://admin.example.org",
    undefined,
    undefined,
    (viewer, destinationId, moved) => events.afterMerge(viewer, destinationId, moved)
  )
  const staff: Viewer = { sub: "staff", name: "Staff", operator: true }
  const owner: Viewer = { sub: "owner", name: "Owner", email: "owner@example.org", operator: false }
  const partner: Viewer = { sub: "partner", name: "Partner", email: "partner@example.org", operator: false }
  const events = createEventService(
    createEventStore(db),
    registry,
    "https://admin.example.org",
    undefined,
    async (sub) => (sub === partner.sub ? partner : {})
  )
  const profile = {
    name: "Alfa",
    acronym: "",
    descriptionIt: "IT",
    descriptionEn: "EN",
    email: "",
    logo: null,
    links: [],
    courses: [],
    crossProgramme: false,
    campuses: [],
    contacts: [],
  }
  async function association(name: string, responsible = owner) {
    const { id } = await portal.create(responsible, {
      profile: { ...profile, name },
      explanation: "I represent it",
      submit: true,
      commandId: randomUUID(),
    })
    const r = (await registry.get(id))!
    await portal.command(staff, {
      id,
      revision: r.revision,
      commandId: randomUUID(),
      action: "review",
      requestId: r.requests[0].id,
      decision: "approve",
      reason: "Verified",
    })
    // Publish the profile too: the website lists only published associations.
    const revision = async () => (await registry.get(id))!.revision
    const command = (v: Viewer, action: object) =>
      portal.command(v, { id, revision: 0, commandId: randomUUID(), ...action } as never)
    await command(responsible, {
      revision: await revision(),
      action: "save",
      requestId: null,
      profile: { ...profile, name },
      explanation: "Profile",
    })
    const requestId = (await registry.get(id))!.requests.find((q) => q.kind === "content")!.id
    await command(responsible, { revision: await revision(), action: "submit", requestId })
    await command(staff, { revision: await revision(), action: "review", requestId, decision: "approve", reason: "Ok" })
    return id
  }
  const alfa = await association("Alfa")
  const beta = await association("Beta", partner)
  const start = new Date(Date.now() + 7 * 86_400_000).toISOString()
  const content: EventContent = {
    title: "Serata",
    descriptionIt: "IT",
    descriptionEn: "EN",
    startsAt: start,
    endsAt: null,
    online: true,
    venue: "",
    link: "",
    poster: null,
    coOrganizerIds: [beta],
  }
  const id = randomUUID()
  assert.deepEqual(await events.create(owner, { id, associationId: alfa, content }), { id, replayed: false })
  assert.deepEqual(await events.create(owner, { id, associationId: alfa, content }), { id, replayed: true })
  // A retry with other content would drop it silently: it is refused. jsonb reorders keys, which is not a change.
  await assert.rejects(
    events.create(owner, { id, associationId: alfa, content: { ...content, title: "Altro" } }),
    /already saved/
  )
  // The partner gets access only after the owner has sent the invitation.
  assert.deepEqual(await events.list(partner, beta), [])
  await events.command(owner, { id, revision: 0, action: "submit" })
  const [invited] = await events.list(partner, beta)
  assert.equal(invited?.id, id)
  assert.equal(invited.coOrganizers[0].canRespond, true)
  const sentInvites: string[] = []
  const send = async (mail: { to: string; event?: { outcome: string } }) => {
    if (mail.event?.outcome === "collaboration-invite") sentInvites.push(mail.to)
  }
  await drainAssociationMail(db, registry, send, events.resolveInvite)
  assert.deepEqual(sentInvites, ["partner@example.org"])
  await assert.rejects(events.command(staff, { id, revision: 1, action: "approve", note: "Bene" }), /must confirm/)
  await events.command(partner, { id, revision: 1, action: "respondCollaboration", associationId: beta, accept: true })
  assert.equal((await events.get(partner, id)).coOrganizers[0].decision, "confirmed")
  await events.command(staff, { id, revision: 2, action: "approve", note: "Bene" })
  assert.deepEqual(
    (await events.upcoming()).map((e) => [e.id, e.status, e.coOrganizers.map((c) => c.name)]),
    [[id, "approved", ["Beta"]]]
  )
  // PoliNetwork's approval and the confirmation reach the author, queued as jsonb objects the outbox can read. The
  // invitation, already sent, no longer carries its notice.
  const mails = await sqlClient.unsafe(
    `SELECT mail->>'to' AS "to", mail->'event'->>'outcome' AS outcome FROM web_association_mail WHERE mail ? 'event'`
  )
  assert.deepEqual(
    [...mails].sort((a, b) => a.outcome.localeCompare(b.outcome)),
    [
      { to: "owner@example.org", outcome: "approved" },
      { to: "owner@example.org", outcome: "collaboration-confirmed" },
    ]
  )
  // Sent while the recipient still represents the association; a notice for someone who no longer does is dropped.
  const gone = randomUUID()
  await db.insert(associationMail).values({
    id: gone,
    mail: {
      id: gone,
      to: "gone@example.org",
      subject: "Serata — Alfa",
      text: "",
      event: {
        outcome: "comment",
        recipientName: "Gone",
        associationName: "Alfa",
        title: "Serata",
        note: "",
        url: null,
      },
      recipient: { associationId: alfa, sub: "gone" },
    },
  })
  const sent: string[] = []
  await drainAssociationMail(db, registry, async (mail) => {
    if (mail.event) sent.push(mail.to)
  })
  assert.deepEqual(sent, ["owner@example.org", "owner@example.org"])
  // Closed notices keep neither the title, in their subject, nor the note.
  const [canceled] = await sqlClient.unsafe(
    `SELECT mail->>'text' AS text, mail->>'subject' AS subject FROM web_association_mail WHERE id = $1`,
    [gone]
  )
  assert.deepEqual(canceled, { text: "Canceled", subject: "" })
  const [{ left }] = await sqlClient.unsafe(
    `SELECT count(*)::int AS left FROM web_association_mail WHERE mail ? 'event' OR mail->>'subject' LIKE 'Serata%'`
  )
  assert.equal(left, 0)
  const transitions = await sqlClient.unsafe(
    `SELECT to_status FROM web_association_event_transition WHERE event_id = $1 ORDER BY at`,
    [id]
  )
  assert.deepEqual(
    transitions.map((t: { to_status: string }) => t.to_status),
    ["draft", "submitted", null, "approved"]
  )
  await assert.rejects(sqlClient.unsafe(`UPDATE web_association_event_transition SET note = 'x'`), /append-only/)
  await assert.rejects(sqlClient.unsafe(`DELETE FROM web_association_event_transition`), /append-only/)
  await assert.rejects(sqlClient.unsafe(`TRUNCATE web_association_event_transition`), /append-only/)
  await assert.rejects(sqlClient.unsafe(`TRUNCATE web_association_registry CASCADE`), /append-only/)
  await events.command(owner, { id, revision: 3, action: "cancel", note: "" })
  assert.equal((await events.upcoming())[0].status, "cancelled")
  // The author's account is merged into another one: the event follows.
  await db.transaction((tx) => applyAssociationMerge(tx as never, { from: "owner", into: "owner2" }))
  const [author] = await sqlClient.unsafe(`SELECT created_by, submitted_by FROM web_association_event WHERE id = $1`, [
    id,
  ])
  assert.deepEqual(author, { created_by: "owner2", submitted_by: "owner2" })
  const merged: Viewer = { ...owner, sub: "owner2" }
  await events.command(merged, { id, revision: 4, action: "delete", note: "Doppione" })
  assert.deepEqual(await events.upcoming(), [])
  assert.deepEqual(await events.list(merged, alfa), [])
  const [deletion] = await sqlClient.unsafe(
    `SELECT kind, from_status, to_status, note FROM web_association_event_transition WHERE event_id = $1 ORDER BY at DESC LIMIT 1`,
    [id]
  )
  assert.deepEqual(deletion, { kind: "deleted", from_status: "cancelled", to_status: null, note: "Doppione" })
  await assert.rejects(events.create(merged, { id, associationId: alfa, content }), /already in use/)
  await assert.rejects(
    sqlClient.unsafe(
      `INSERT INTO web_association_event_transition (id, event_id, kind, actor_name, at) VALUES ($1, $2, 'other', 'x', now())`,
      [randomUUID(), id]
    ),
    /web_association_event_transition_kind/
  )
  // A delivered invitation keeps no trace of who it was for; an unsent one follows its recipient's account merge, and
  // one whose address is unknown is retried rather than dropped.
  const [delivered] = await sqlClient.unsafe(
    `SELECT count(*)::int AS left FROM web_association_mail WHERE sent_at IS NOT NULL AND mail ? 'eventInvite'`
  )
  assert.equal(delivered.left, 0)
  const second = randomUUID()
  await events.create(merged, { id: second, associationId: alfa, content })
  await events.command(merged, { id: second, revision: 0, action: "submit" })
  await db.transaction((tx) => applyAssociationMerge(tx as never, { from: "partner", into: "partner2" }))
  const [queued] = await sqlClient.unsafe(
    `SELECT mail->'eventInvite'->>'recipientSub' AS sub, attempts FROM web_association_mail
     WHERE sent_at IS NULL AND mail->'eventInvite'->>'eventId' = $1`,
    [second]
  )
  assert.deepEqual(queued, { sub: "partner2", attempts: 0 })
  const resent: string[] = []
  await drainAssociationMail(db, registry, async (mail) => void resent.push(mail.to), events.resolveInvite)
  assert.deepEqual(resent, [])
  const [retried] = await sqlClient.unsafe(
    `SELECT sent_at, attempts FROM web_association_mail WHERE mail->'eventInvite'->>'eventId' = $1`,
    [second]
  )
  assert.deepEqual([retried.sent_at, retried.attempts], [null, 1])
  // A responsible asked to confirm an access request is still asked after their accounts are merged.
  const confirmation = randomUUID()
  await db.insert(associationMail).values({
    id: confirmation,
    mail: {
      id: confirmation,
      to: "responsible@example.org",
      subject: "Conferma",
      text: "",
      accessConfirmation: { associationId: alfa, requestId: randomUUID(), sub: "responsible-a" },
    },
  })
  await db.transaction((tx) => applyAssociationMerge(tx as never, { from: "responsible-a", into: "responsible-b" }))
  const [confirming] = await sqlClient.unsafe(
    `SELECT mail->'accessConfirmation'->>'sub' AS sub FROM web_association_mail WHERE id = $1`,
    [confirmation]
  )
  assert.equal(confirming.sub, "responsible-b")
  // A merge between the outbox claiming an invitation and resolving it: the claim is void, not a cancellation.
  const third = randomUUID()
  await events.create(merged, { id: third, associationId: alfa, content })
  await events.command(merged, { id: third, revision: 0, action: "submit" })
  let mergedDuringSend = false
  await drainAssociationMail(
    db,
    registry,
    async () => {},
    async (invitation) => {
      if (!mergedDuringSend) {
        mergedDuringSend = true
        await db.transaction((tx) => applyAssociationMerge(tx as never, { from: "partner2", into: "partner3" }))
      }
      return events.resolveInvite(invitation)
    }
  )
  const [requeued] = await sqlClient.unsafe(
    `SELECT sent_at, mail->'eventInvite'->>'recipientSub' AS sub FROM web_association_mail
     WHERE mail->'eventInvite'->>'eventId' = $1`,
    [third]
  )
  assert.deepEqual([mergedDuringSend, requeued.sent_at, requeued.sub], [true, null, "partner3"])

  // PoliNetwork's own event: no association, published as soon as the Direttivo sends it.
  const own = randomUUID()
  const ownContent = { ...content, coOrganizerIds: [] }
  await events.createAsPoliNetwork(staff, { id: own, associationId: null, content: ownContent })
  assert.deepEqual(await events.createAsPoliNetwork(staff, { id: own, associationId: null, content: ownContent }), {
    id: own,
    replayed: true,
  })
  await events.command(staff, { id: own, revision: 0, action: "submit" })
  const listedOwn = (await events.upcoming()).find((e) => e.id === own)
  assert.deepEqual([listedOwn?.associationId, listedOwn?.associationName], [null, "PoliNetwork"])
  // Only the Direttivo's events may have no association.
  await assert.rejects(
    sqlClient.unsafe(`UPDATE web_association_event SET managed_by = 'association' WHERE id = $1`, [own]),
    /web_association_event_owner/
  )

  // Merging associations moves their events in the same transaction: Gamma's own event and its place among Epsilon's
  // co-organizers go to Delta, which keeps Gamma's answer, and Gamma is deleted. Accounts of their own: earlier checks
  // merged the owner's and the partner's into others.
  const gammaOwner: Viewer = { sub: "gamma-owner", name: "Gamma owner", operator: false }
  const deltaOwner: Viewer = { sub: "delta-owner", name: "Delta owner", operator: false }
  const epsilonOwner: Viewer = { sub: "epsilon-owner", name: "Epsilon owner", operator: false }
  const gamma = await association("Gamma", gammaOwner)
  const delta = await association("Delta", deltaOwner)
  const epsilon = await association("Epsilon", epsilonOwner)
  const gammaEvent = randomUUID()
  await events.create(gammaOwner, { id: gammaEvent, associationId: gamma, content: { ...content, coOrganizerIds: [] } })
  const withGamma = randomUUID()
  await events.create(epsilonOwner, {
    id: withGamma,
    associationId: epsilon,
    content: { ...content, coOrganizerIds: [gamma] },
  })
  await events.command(epsilonOwner, { id: withGamma, revision: 0, action: "submit" })
  await events.command(gammaOwner, {
    id: withGamma,
    revision: 1,
    action: "respondCollaboration",
    associationId: gamma,
    accept: true,
  })
  // Another event still waits for Gamma's answer: Delta is asked in its place.
  const waitingGamma = randomUUID()
  await events.create(epsilonOwner, {
    id: waitingGamma,
    associationId: epsilon,
    content: { ...content, coOrganizerIds: [gamma] },
  })
  await events.command(epsilonOwner, { id: waitingGamma, revision: 0, action: "submit" })
  const gammaMerge = await portal.command(staff, {
    id: gamma,
    revision: (await registry.get(gamma))!.revision,
    commandId: randomUUID(),
    action: "merge",
    destinationId: delta,
    reason: "Doppione",
  })
  assert.deepEqual(
    gammaMerge.movedEvents?.sort((a, b) => a.id.localeCompare(b.id)),
    [
      { id: gammaEvent, invite: false, waiting: false },
      { id: withGamma, invite: false, waiting: true },
      { id: waitingGamma, invite: true, waiting: true },
    ].sort((a, b) => a.id.localeCompare(b.id))
  )
  const [deltaInvite] = await sqlClient.unsafe(
    `SELECT mail->'eventInvite'->>'recipientSub' AS sub FROM web_association_mail
     WHERE mail->'eventInvite'->>'eventId' = $1 AND mail->'eventInvite'->>'associationId' = $2`,
    [waitingGamma, delta]
  )
  assert.equal(deltaInvite?.sub, deltaOwner.sub)
  const [movedOwn] = await sqlClient.unsafe(`SELECT association_id FROM web_association_event WHERE id = $1`, [
    gammaEvent,
  ])
  const [movedShared] = await sqlClient.unsafe(
    `SELECT content->'coOrganizerIds' AS ids, collaboration_decisions AS decisions FROM web_association_event WHERE id = $1`,
    [withGamma]
  )
  assert.deepEqual(
    [movedOwn.association_id, movedShared.ids, movedShared.decisions],
    [delta, [delta], { [delta]: "confirmed" }]
  )
  const gammaRecord = (await registry.get(gamma))!
  assert.deepEqual([gammaRecord.mergedInto, gammaRecord.published, !!gammaRecord.deletedAt], [delta, null, true])
  assert.ok((await registry.get(delta))!.members.some((m) => m.sub === gammaOwner.sub && m.active))
  // Its legacy catalog row went with its published profile.
  const [catalog] = await sqlClient.unsafe(`SELECT count(*)::int AS n FROM web_associations WHERE name = 'Gamma'`)
  assert.equal(catalog.n, 0)

  // Home reads every association's events at once: the same items as from each calendar, with a bypassed event still
  // to answer after it started, a cancelled one and an old approved one among them.
  const bypassedEvent = randomUUID()
  await events.createAsPoliNetwork(staff, {
    id: bypassedEvent,
    associationId: epsilon,
    content: { ...content, coOrganizerIds: [delta] },
  })
  await events.command({ ...staff, override: true }, { id: bypassedEvent, revision: 0, action: "publish" })
  const takenBack = randomUUID()
  await events.createAsPoliNetwork(staff, {
    id: takenBack,
    associationId: epsilon,
    content: { ...content, coOrganizerIds: [] },
  })
  await events.command(staff, { id: takenBack, revision: 0, action: "submit" })
  await events.command(staff, { id: takenBack, revision: 1, action: "withdraw" })
  const draft = randomUUID()
  await events.create(epsilonOwner, { id: draft, associationId: epsilon, content: { ...content, coOrganizerIds: [] } })
  const cancelled = randomUUID()
  await events.create(epsilonOwner, {
    id: cancelled,
    associationId: epsilon,
    content: { ...content, coOrganizerIds: [delta] },
  })
  await events.command(epsilonOwner, { id: cancelled, revision: 0, action: "submit" })
  await events.command(staff, {
    id: cancelled,
    revision: 1,
    action: "approve",
    overrideConsent: true,
    note: "Confirmed by phone",
  })
  await events.command(epsilonOwner, { id: cancelled, revision: 2, action: "cancel", note: "" })
  await sqlClient.unsafe(
    `UPDATE web_association_event
     SET published = jsonb_set(published, '{content,startsAt}', to_jsonb('2020-01-01T10:00:00.000Z'::text)) WHERE id = $1`,
    [bypassedEvent]
  )
  const kindsFound = new Set<string>()
  const register = await registry.list()
  for (const viewer of [staff, owner, partner, merged, gammaOwner, deltaOwner, epsilonOwner]) {
    const pending = await events.forHome(viewer, register)
    for (const r of register) {
      if (r.deletedAt || (!viewer.operator && !r.members.some((m) => m.sub === viewer.sub && m.active))) {
        assert.equal(pending.get(r.id)?.length ?? 0, 0)
        continue
      }
      const byId = (items: ReturnType<typeof eventItems>) =>
        items
          // An approver's home never announces events, so they are not read.
          .filter((i) => !viewer.operator || i.kind !== "event.upcoming")
          .toSorted((a, b) => `${a.targetId}${a.kind}`.localeCompare(`${b.targetId}${b.kind}`))
      const found = byId(eventItems(pending.get(r.id) ?? [], r.id))
      const named = new Map(pending.get(r.id)?.map((e) => [e.id, e.organizerNamed]))
      const listed = (await events.list(viewer, r.id)).map((e) => ({ ...e, organizerNamed: named.get(e.id) ?? true }))
      assert.deepEqual(found, byId(eventItems(listed, r.id)))
      for (const item of found) kindsFound.add(`${item.kind} ${item.targetId}`)
    }
  }
  for (const expected of [
    `event.toAnswer ${bypassedEvent}`,
    `event.toAnswer ${waitingGamma}`,
    `event.draft ${takenBack}`,
    `event.draft ${draft}`,
  ])
    assert.ok(kindsFound.has(expected), expected)
  assert.ok(![...kindsFound].some((k) => k.endsWith(cancelled)))
  assert.equal(await events.countSubmitted(), (await events.queue(staff, "submitted")).length)

  // The home of a large register: one read of it and one of the events. The time is logged, not asserted.
  await sqlClient.unsafe(
    `INSERT INTO web_association_registry (id, state, creation_key)
     SELECT n.id, jsonb_set(r.state, '{id}', to_jsonb(n.id::text)), n.id::text
     FROM web_association_registry r, (SELECT gen_random_uuid() AS id FROM generate_series(1, 300)) n WHERE r.id = $1`,
    [epsilon]
  )
  const home = createHomeService(registry, events, noPromotions)
  await home.home(epsilonOwner)
  const startedAt = performance.now()
  const { items } = await home.home(epsilonOwner)
  const homeMs = Math.round(performance.now() - startedAt)
  assert.ok(items.some((i) => i.kind === "event.draft" && i.targetId === draft))
  // The dashboard's counts, against the directory and the queue they replace, with a deleted association's events.
  assert.equal((await portal.count()).count, (await portal.directory(staff)).length)
  assert.ok((await registry.list()).some((r) => r.deletedAt && r.registered))
  await sqlClient.unsafe(
    `UPDATE web_association_event SET status = 'approved', deleted_at = NULL WHERE starts_at IS NOT NULL`
  )
  const approved = (await events.queue(staff, "approved")).length
  // Some event left with an association deleted since: neither shows it.
  await sqlClient.unsafe(`UPDATE web_association_event SET managed_by = 'association', association_id =
      (SELECT id FROM web_association_registry WHERE state->>'deletedAt' IS NOT NULL LIMIT 1)
    WHERE id = (SELECT id FROM web_association_event WHERE status = 'approved' ORDER BY starts_at LIMIT 1)`)
  assert.equal((await events.queue(staff, "approved")).length, approved - 1)
  const starts = (await events.queue(staff, "approved")).flatMap((e) =>
    e.content.startsAt ? [romeDay(new Date(e.content.startsAt)).slice(0, 7)] : []
  )
  assert.ok(starts.length > 0)
  const byMonth = await events.approvedByMonth(staff, { months: 60, ahead: 12 })
  assert.equal(byMonth.length, 60)
  for (const { month, count } of byMonth) assert.equal(count, starts.filter((start) => start === month).length, month)
  const covered = starts.filter((start) => start >= byMonth[0].month && start <= byMonth[59].month)
  assert.equal(
    byMonth.reduce((total, { count }) => total + count, 0),
    covered.length
  )
  await assert.rejects(events.approvedByMonth(owner, { months: 12, ahead: 2 }), /approval is required/)

  console.log(
    JSON.stringify({
      homeMs,
      checked: [
        "counts for the dashboard",
        "create and replay",
        "co-organizer listing",
        "calendar",
        "outbox",
        "append-only",
        "merge",
        "deletion history",
        "invitations after delivery, merge and a missing address",
        "merge during delivery",
        "PoliNetwork's own event",
        "merge moves events",
        "home",
      ],
    })
  )
} finally {
  try {
    await client?.close()
  } finally {
    if (created) await admin.unsafe(`DROP DATABASE ${name}`)
    await admin.close()
  }
}
