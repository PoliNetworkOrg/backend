import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import type { Context, Policy } from "@/trpc"
import { procedureEntries } from "../scripts/agents/contract/inventory"
import { withMigrationDatabase } from "./fixtures/migration-postgres"

const checked: string[] = []
const INVITE = /(t|telegram)\.me(:\d+)?\/(\+|joinchat\/)|chat\.whatsapp\.com(:\d+)?\//i
const PREVIEW_TOKEN = "synthetic-preview-token"

/**
 * An input for every procedure a token with only `backend:public:read` may call, chosen so that the groups below come
 * back wherever they can. A new public procedure fails this suite until it is here.
 */
const PUBLIC_QUERIES: Record<string, unknown> = {
  "groups.recommend.forContext": { context: { course: "didattica.ing-ind-inf.lt.ingegneria-informatica" } },
  "groups.recommend.popular": {},
  "groups.recommend.related": { platform: "tg", groupId: -1 },
  "groups.search.getAll": undefined,
  "groups.search.search": { query: "gruppo", limit: 20 },
  "tg.groups.search": { query: "gruppo", limit: 20 },
  "web.acknowledgements.list": undefined,
  "web.associations.getAllAssociations": undefined,
  "web.associations.getUpcomingEvents": undefined,
  "web.documents.getCatalog": undefined,
  "web.documents.getDocument": { slug: "statuto" },
  "web.faqs.getAllFaqs": undefined,
  "web.freshman.getContent": undefined,
  "web.guides_matricole.getAllGuides": undefined,
  "web.guides_matricole.getLatestGuide": undefined,
  "web.posts.get": { slug: "articolo-di-prova" },
  "web.posts.index": undefined,
  "web.posts.list": {},
  "web.posts.preview": { token: PREVIEW_TOKEN },
  "web.posts.tags.published": undefined,
  "web.projects.getAllProjects": undefined,
  "web.projects.getProject": { id: 1 },
}
const PUBLIC_MUTATIONS = ["web.reports.create"]

await withMigrationDatabase("group_links_public", async (db) => {
  const { sql } = db
  await db.migrateAll()
  // The same id on both platforms, a hidden group, and one without an invite.
  await sql`INSERT INTO tg_groups (telegram_id, title, link, hide, tag) VALUES
    (-1, 'Gruppo Analisi', 'https://t.me/+analisi', false, 'analisi'),
    (-2, 'Gruppo Fisica', 'https://t.me/joinchat/fisica', false, NULL),
    (-3, 'Gruppo Nascosto', 'https://t.me/+nascosto', true, NULL),
    (-4, 'Gruppo Senza Invito', NULL, false, NULL),
    (1, 'Gruppo Chimica', 'https://t.me/+chimica', false, NULL)`
  await sql`INSERT INTO wa_groups (title, link) VALUES ('Gruppo Disegno', 'https://chat.whatsapp.com/disegno')`
  await sql`INSERT INTO common_group_labels (label, created_by_sub)
    VALUES ('didattica.ing-ind-inf.lt.ingegneria-informatica', 'fixture')`
  await sql`INSERT INTO tg_group_label_relations (group_id, label_id) SELECT -1, id FROM common_group_labels`
  await sql`INSERT INTO tg_group_exam_links (group_id, exam_code, source, created_by_sub)
    VALUES (-1, '085887', 'manual', 'fixture'), (-2, '085887', 'manual', 'fixture')`
  // One slot of the freshmen's page is linked to a group, the others keep the links of migration 0026.
  await sql`UPDATE web_freshman_cards SET telegram_group_id = -1, href = '' WHERE id = 'telegram-1'`
  await sql`UPDATE web_freshman_cards SET href = 'https://t.me:443/+porta' WHERE id = 'telegram-2'`
  await sql`UPDATE web_freshman_cards SET href = 'https://chat.whatsapp.com:443/risorsa' WHERE id = 'featured-1'`
  // A post online, with a link to its draft.
  const post = crypto.randomUUID()
  await sql`INSERT INTO web_posts (id, author_sub, title_it) VALUES (${post}, 'usr_1', 'Articolo di prova')`
  const [version] = await sql`INSERT INTO web_post_versions
    (post_id, title_it, tag_ids, image_ids, revision, author_name, published_by_sub, created_at)
    VALUES (${post}, 'Articolo di prova', '{}', '{}', 0, 'Autrice di prova', 'usr_1', now()) RETURNING id`
  await sql`UPDATE web_posts SET slug = 'articolo-di-prova', published_version_id = ${version.id},
    published_at = now(), first_published_at = now() WHERE id = ${post}`
  await sql`INSERT INTO web_post_preview_links (token_hash, post_id, expires_at)
    VALUES (${createHash("sha256").update(PREVIEW_TOKEN).digest("hex")}, ${post}, now() + interval '1 day')`

  Object.assign(process.env, {
    // Where the shortener is the in-memory one without any setting.
    NODE_ENV: "development",
    DB_HOST: db.connection.host,
    DB_PORT: String(db.connection.port),
    DB_USER: db.connection.user,
    DB_PASS: db.connection.password,
    DB_NAME: db.name,
    ENCRYPTION_KEY: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
    LOG_LEVEL: "silent",
  })
  const { DB } = await import("@/db")
  try {
    const { SCOPE } = await import("@/idp/policies")
    const { shortLinks } = await import("@/groups/short-links")
    const { switches } = await import("@/switches")
    const { appRouter } = await import("@/routers")

    const service = (client: string, scope: string) =>
      appRouter.createCaller({
        auth: { kind: "token", actor: { kind: "service", client }, scopes: new Set([scope]) },
      } satisfies Context)
    const website = service("website", SCOPE.publicRead)
    const bot = service("bot", SCOPE.tgRead)
    const user = appRouter.createCaller({
      auth: {
        kind: "token",
        actor: { kind: "user", sub: "usr_1", client: "admin", telegramId: "900" },
        scopes: new Set([SCOPE.admin]),
      },
      access: {
        has: () => true,
        current: () => null,
        subjectBySub: () => undefined,
        subjectByTelegramId: () => undefined,
        status: () => ({ lastSyncAt: 1, fresh: true, generation: 1, subjects: 1 }),
      },
    } satisfies Context)
    const shortLinksOnly = async (on: boolean) => {
      await sql`INSERT INTO common_switches (name, "on", changed_by, changed_at)
        VALUES ('groups-short-links-only', ${on}, 'usr_1', now()) ON CONFLICT (name) DO UPDATE SET "on" = excluded."on"`
      await switches.refresh()
    }
    /** The public queries whose answer has an invite link. */
    const leaks = async () => {
      const answers = await Promise.all(
        Object.entries(PUBLIC_QUERIES).map(async ([path, input]) => {
          const call = path.split(".").reduce<unknown>((node, key) => (node as Record<string, unknown>)[key], website)
          return { path, answer: JSON.stringify(await (call as (input: unknown) => Promise<unknown>)(input)) }
        })
      )
      return answers.filter(({ answer }) => INVITE.test(answer)).map(({ path }) => path)
    }
    const urlOf = async (type: "tg" | "wa", id: number) => {
      const [row] = await sql`SELECT code FROM groups_view WHERE type = ${type} AND telegram_id = ${id}`
      return `https://polinet.cc/g/${row.code}`
    }

    const open = procedureEntries(appRouter).filter(([, procedure]) => {
      const scope = (procedure._def.meta as { policy?: Policy } | undefined)?.policy?.service?.scope
      return [scope].flat().includes(SCOPE.publicRead)
    })
    const pathsOf = (type: string) =>
      open.flatMap(([path, procedure]) => (procedure._def.type === type ? [path] : [])).sort()
    assert.deepEqual(pathsOf("query"), Object.keys(PUBLIC_QUERIES).sort())
    assert.deepEqual(pathsOf("mutation"), PUBLIC_MUTATIONS)
    checked.push("every procedure of the public scope is covered here")

    // Nothing is on the shortener yet.
    const withGroups = ["groups.search.getAll", "groups.search.search", "tg.groups.search", "web.freshman.getContent"]
    assert.deepEqual(await leaks(), withGroups)
    await shortLinksOnly(true)
    assert.deepEqual(await leaks(), [])
    const unlinked = await website.groups.search.getAll()
    assert.equal(unlinked.length, 5)
    assert.ok(unlinked.every((group) => group.link === null && group.joinUrl === null))
    checked.push("a group without a short URL gives its invite, or nothing with the switch on")

    await shortLinks.pushPending()
    assert.deepEqual(await leaks(), [])
    await shortLinksOnly(false)
    const content = await website.web.freshman.getContent()
    assert.equal(content.resources[0].href, "https://chat.whatsapp.com:443/risorsa")
    const legacy = content.telegram.filter((slot) => INVITE.test(slot.href))
    assert.ok(legacy.length > 0 && legacy.every((slot) => slot.telegramGroup === null))
    assert.deepEqual(await leaks(), ["web.freshman.getContent"])
    const { isInviteLink } = await import("@/groups/join-urls")
    for (const link of [
      "https://t.me/+a",
      "https://t.me:443/+a",
      "https://T.me/%2Ba",
      "http://telegram.me/joinchat/a",
      "https://chat.whatsapp.com:443/a",
    ])
      assert.ok(isInviteLink(link), link)
    for (const link of [
      "https://t.me/polinetwork",
      "https://t.me.example.com/+a",
      "https://example.com/t.me/+a",
      "/guide",
      "",
    ])
      assert.ok(!isInviteLink(link), link)
    checked.push("with short URLs only links typed for the freshmen can be invites, until the switch is on")

    const [analisi, chimica, disegno] = [await urlOf("tg", -1), await urlOf("tg", 1), await urlOf("wa", 1)]
    const all = await website.groups.search.getAll()
    const linksOf = (groups: { title: string; link: string | null; joinUrl: string | null }[], title: string) =>
      groups.filter((group) => group.title === title).map(({ link, joinUrl }) => ({ link, joinUrl }))
    const searched = (await website.groups.search.search({ query: "gruppo", limit: 20 })).groups
    for (const groups of [all, searched]) {
      assert.equal(groups.length, 5)
      assert.deepEqual(linksOf(groups, "Gruppo Analisi"), [{ link: analisi, joinUrl: analisi }])
      assert.deepEqual(linksOf(groups, "Gruppo Chimica"), [{ link: chimica, joinUrl: chimica }])
      assert.deepEqual(linksOf(groups, "Gruppo Disegno"), [{ link: disegno, joinUrl: disegno }])
      assert.deepEqual(linksOf(groups, "Gruppo Senza Invito"), [{ link: null, joinUrl: null }])
    }
    const slot = (await website.web.freshman.getContent()).telegram[0]
    assert.deepEqual([slot.href, slot.telegramGroup?.link, slot.telegramGroup?.joinUrl], [analisi, analisi, analisi])
    checked.push("the website gets the short URL as link and joinUrl, of the right platform")

    const invite = "https://t.me/+analisi"
    const both = { link: invite, joinUrl: analisi }
    const pick = (group: { link: string | null; joinUrl: string | null } | null | undefined) =>
      group && { link: group.link, joinUrl: group.joinUrl }
    for (const { tg } of [bot, user]) {
      assert.deepEqual(pick((await tg.groups.search({ query: "analisi" })).groups[0]), both)
      const listed = await tg.groups.getAll()
      assert.equal(listed.length, 5)
      assert.deepEqual(pick(listed.find((group) => group.telegramId === -1)), both)
      assert.deepEqual(pick(await tg.groups.getById({ telegramId: -1 })), both)
      assert.deepEqual(pick(await tg.groups.getByTag({ tag: "@Analisi" })), both)
      assert.deepEqual(pick(await tg.groups.getByInviteLink({ inviteLink: invite })), both)
      assert.equal(await tg.groups.getById({ telegramId: -99 }), null)
    }
    const whatsapp = { link: "https://chat.whatsapp.com/disegno", joinUrl: disegno }
    assert.deepEqual((await user.wa.groups.getAll()).map(pick), [whatsapp])
    assert.deepEqual(pick(await user.wa.groups.getById({ id: 1 })), whatsapp)
    assert.deepEqual(pick(await user.wa.groups.getByInviteLink({ inviteLink: whatsapp.link })), whatsapp)
    assert.deepEqual(linksOf(await user.groups.search.getAll(), "Gruppo Analisi"), [both])
    assert.deepEqual(pick(await user.groups.search.getById({ telegramId: -1 })), both)
    assert.deepEqual(pick(await user.groups.search.getByInviteLink({ inviteLink: invite })), both)
    const card = (await user.web.freshman.getContent()).telegram[0]
    assert.deepEqual([card.href, pick(card.telegramGroup)], [invite, both])
    checked.push("the bot and the dashboard still get the invite, next to the short URL")

    const code = disegno.split("/").at(-1) as string
    const found = { id: 1, title: "Gruppo Disegno", hide: false, type: "wa", ...whatsapp }
    for (const caller of [bot, user]) {
      assert.deepEqual(await caller.groups.search.getByJoinCode({ code }), found)
      assert.deepEqual(await caller.groups.search.getByJoinCode({ code: ` ${code.toLowerCase()} ` }), found)
      assert.equal(await caller.groups.search.getByJoinCode({ code: "000000" }), null)
    }
    await assert.rejects(website.groups.search.getByJoinCode({ code }), { code: "FORBIDDEN" })
    checked.push("the bot and the dashboard find a group by its join code, the website doesn't")

    // A new invite that hasn't reached the shortener: the short URL would still lead to the old one.
    await sql`UPDATE tg_groups SET link = 'https://t.me/+analisi2' WHERE telegram_id = -1`
    const analisiNow = async () => linksOf(await website.groups.search.getAll(), "Gruppo Analisi")[0]
    assert.deepEqual(await analisiNow(), { link: "https://t.me/+analisi2", joinUrl: null })
    await shortLinksOnly(true)
    assert.deepEqual(await analisiNow(), { link: null, joinUrl: null })
    assert.deepEqual(linksOf((await website.tg.groups.search({ query: "analisi" })).groups, "Gruppo Analisi"), [
      { link: null, joinUrl: null },
    ])
    await shortLinks.pushPending()
    assert.deepEqual(await analisiNow(), { link: analisi, joinUrl: analisi })
    checked.push("a changed invite takes the short URL away until polinet.cc has it, and then it is the same one")

    // What the website showed is the short URL, which doesn't say which invite was broken.
    const report = (reportedLink: string) =>
      website.web.reports.create({ reportType: "broken_link", type: "wa", groupId: 1, reportedLink })
    assert.deepEqual(await report(disegno), { ok: true })
    assert.deepEqual(await report("https://chat.whatsapp.com/older"), { ok: true })
    await sql`INSERT INTO web_group_link_reports (group_id, type, report_type, reported_link)
      VALUES (1, 'wa', 'broken_link', 'https://chat.whatsapp.com/before')`
    const reportsOf = async (status: "pending" | "resolved") =>
      (await user.web.reports.list({ statuses: [status] }))
        .toSorted((a, b) => a.id - b.id)
        .map(({ reportedLink, inviteLink, groupTitle }) => [reportedLink, inviteLink, groupTitle])
    const reported = [
      [disegno, whatsapp.link, "Gruppo Disegno"],
      ["https://chat.whatsapp.com/older", "https://chat.whatsapp.com/older", "Gruppo Disegno"],
      ["https://chat.whatsapp.com/before", "https://chat.whatsapp.com/before", "Gruppo Disegno"],
    ]
    assert.deepEqual(await reportsOf("pending"), reported)
    // The same invite written in another way fixes nothing, so the report about it stays open.
    const modify = (link: string) => user.wa.groups.modify({ id: 1, title: "Gruppo Disegno", link })
    await modify("https://chat.whatsapp.com/disegno?mode=copy")
    assert.deepEqual(await reportsOf("pending"), reported)
    await modify("https://chat.whatsapp.com/disegno2")
    await shortLinks.pushPending()
    assert.deepEqual(await reportsOf("resolved"), reported)
    assert.deepEqual(await report(disegno), { ok: true })
    const [latest] = await reportsOf("pending")
    assert.deepEqual(latest, [disegno, "https://chat.whatsapp.com/disegno2", "Gruppo Disegno"])
    // The group has another invite, but the short URL still leads to the one before; then nobody knows where it leads.
    await sql`UPDATE wa_groups SET link = 'https://chat.whatsapp.com/disegno3' WHERE group_id = 1`
    await report(disegno)
    await sql`UPDATE common_group_join_links SET synced_target = '' WHERE platform = 'wa' AND group_id = 1`
    await report(disegno)
    assert.deepEqual(await reportsOf("pending"), [latest, latest, [disegno, null, "Gruppo Disegno"]])
    await assert.rejects(
      website.web.reports.create({ reportType: "broken_link", type: "wa", groupId: 99, reportedLink: disegno }),
      /Group not found/
    )
    checked.push("a report of a short URL keeps the invite it led to, and a new invite resolves it")
  } finally {
    await DB.$client.close()
  }
})
console.log(JSON.stringify({ checked }))
