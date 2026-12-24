import { TRPCError } from "@trpc/server"
import { and, asc, count, desc, eq, exists, getTableColumns, gt, inArray, isNull, ne, or, sql } from "drizzle-orm"
import { nanoid } from "nanoid"
import {
  assignments,
  blobs,
  collabTickets,
  comments,
  deleghe,
  delibere,
  diffs,
  documents,
  drafts,
  emanations,
  merges,
  snapshots,
  versions,
  ydocs,
} from "@/db/schema/regulations"
import type { CollabControl } from "./collab/internal-client"
import { createYjsPersistence, saveSnapshot } from "./collab/persistence"
import { issueTicket } from "./collab/tickets"
import { decodeFiles, encodeFiles } from "./collab/ydoc"
import { sharedAssets } from "./compile/assets"
import { type AssetBundle, bundleHash, sourceHash } from "./compile/protocol"
import { readCompilePdf, readCompileStatus } from "./compile/store-pg"
import type * as C from "./contract"
import { FINAL_STATES, MAX_UPLOAD_BYTES, OPEN_STATES, REGULATION_PERMISSIONS as P } from "./contract"
import { type RegulationsDb, type RegulationsTx, sha256, storedAgain } from "./db"
import type { Directory } from "./directory"
import { isEditable } from "./draft-context"
import { merge3, parseDocument, structureOf } from "./latex"
import { type LegalSource, ManifestError, type ManifestTemplate } from "./legal-source"
import {
  deadlineAt,
  emanateRule,
  type ProcedureConfig,
  procedureOf,
  procedureView,
  type TransitionRule,
  todayInItaly,
} from "./procedure"
import { strayFiles, strayFilesMessage, strayIssues } from "./sources"
import { fillSkeleton, placementOf, TemplateError } from "./templates"

/** The signed-in dashboard user. */
export type Viewer = {
  sub: string
  can: (permission: string) => boolean
  person: C.PersonRef
  /** Subjects merged into the viewer's in PoliNetwork Auth: drafts and comments made under them are the viewer's. */
  formerSubs?: readonly string[]
}

type DraftRow = typeof drafts.$inferSelect
type DocumentRow = typeof documents.$inferSelect

// Lists show titles and states: a document's sources weigh hundreds of kilobytes, so they are never read for one.
const { baseFiles: _baseFiles, frozenFiles: _frozenFiles, ...draftHeadColumns } = getTableColumns(drafts)
/** A draft without its text. */
type DraftHead = Omit<DraftRow, "baseFiles" | "frozenFiles">

const { files: _files, ...versionColumns } = getTableColumns(versions)
const versionHeadColumns = {
  ...versionColumns,
  /**
   * Whether its entry file is among its sources, looked at only for a version without a PDF, whose answer depends on it
   * (`versionSummary`). Drizzle's `jsonb()` with Bun SQL stores the sources as a jsonb string, which is parsed first.
   */
  hasEntry: sql<boolean>`case when ${versions.pdfBlob} is null and ${versions.assetsBlob} is not null and ${versions.entry} is not null
    then jsonb_exists(case jsonb_typeof(${versions.files}) when 'string' then (${versions.files} #>> '{}')::jsonb else ${versions.files} end, ${versions.entry})
    else true end`,
}
/** A version without its text. */
type VersionHead = Omit<typeof versions.$inferSelect, "files"> & { hasEntry: boolean }

/** Refusals carry an Italian message the dashboard shows as-is. */
export function fail(code: TRPCError["code"], message: string): never {
  throw new TRPCError({ code, message })
}

export type RegulationsHooks = {
  /** A draft was sent to approval (generate the LLM diff). */
  sentToApproval?: (draftId: string, by: C.PersonRef) => Promise<void>
  /** A delega was created or revoked (email the Direttivo). */
  delegaChanged?: (delegaId: string, change: "created" | "revoked") => Promise<void>
}

export type RegulationsDeps = {
  db: RegulationsDb
  directory: Directory
  /** The collab service; without it the stored Yjs state is read directly and drafts can't be frozen live. */
  collab: CollabControl | null
  /** Public websocket URL of the collab service, for tickets. */
  collabUrl: string | null
  legal: LegalSource | null
  /** Compiles a published version's PDF when there is no official one yet (and stores it as the version's PDF). */
  compileVersion?: (version: {
    id: string
    entry: string
    files: C.Files
    assets: string
  }) => Promise<Uint8Array | null>
  hooks?: RegulationsHooks
  now?: () => Date
  /** Where best-effort failures (the collab service down) are reported. */
  log?: { warn: (details: object, message: string) => void }
}

const iso = (d: Date | null | undefined) => d?.toISOString() ?? null
const isFinal = (state: C.StateKey) => (FINAL_STATES as readonly string[]).includes(state)
const PDF_MAGIC = "%PDF-"
const day = (value: string | Date) => (value instanceof Date ? value.toISOString().slice(0, 10) : value)
const ROLE_RANK: Record<C.DraftRole, number> = { viewer: 0, commenter: 1, editor: 2 }
/** Why a secret draft's procedure can't move. */
export const SECRET_BLOCK = "La bozza è segreta: rendila visibile prima di avviare la procedura."
/** Whether a recorded author is the viewer, now or before an account merge. */
const isViewer = (viewer: Viewer, sub: string) => sub === viewer.sub || !!viewer.formerSubs?.includes(sub)
const isCreator = (viewer: Viewer, draft: Pick<DraftRow, "createdBy">) => isViewer(viewer, draft.createdBy.id)

export function createRegulationsService(deps: RegulationsDeps) {
  const { db, directory } = deps
  const now = deps.now ?? (() => new Date())
  const persistence = createYjsPersistence(db)

  // ------------------------------------------------------------------------------------------------------------------
  // Access
  // ------------------------------------------------------------------------------------------------------------------

  async function activeDeleghe(sub: string) {
    return db
      .select()
      .from(deleghe)
      .where(
        and(
          eq(deleghe.granteeSub, sub),
          isNull(deleghe.revokedAt),
          or(isNull(deleghe.expiresAt), gt(deleghe.expiresAt, now()))
        )
      )
  }

  /** The Segretario's permission, or an active delega covering the document. */
  async function rectifyRight(viewer: Viewer, documentKey: string) {
    if (viewer.can(P.rectify)) return { delega: null }
    const delega = (await activeDeleghe(viewer.sub)).find(
      (d) => d.documentKey === null || d.documentKey === documentKey
    )
    return delega ? { delega } : null
  }

  async function assignmentOf(draftId: string, sub: string) {
    const [row] = await db
      .select()
      .from(assignments)
      .where(and(eq(assignments.draftId, draftId), eq(assignments.userSub, sub)))
    return row ?? null
  }

  async function roleOf(viewer: Viewer, draft: DraftHead): Promise<C.DraftRole | null> {
    // A secret draft: its creator and the members they added, whatever their permissions.
    if (draft.secret)
      return isCreator(viewer, draft) ? "editor" : ((await assignmentOf(draft.id, viewer.sub))?.role ?? null)
    if (viewer.can(P.write)) return "editor"
    const assigned = (await assignmentOf(draft.id, viewer.sub))?.role ?? null
    if (viewer.can(P.read)) return assigned && ROLE_RANK[assigned] > 0 ? assigned : "viewer"
    return assigned
  }

  async function loadDraft(draftId: string): Promise<DraftRow> {
    const [draft] = await db.select().from(drafts).where(eq(drafts.id, draftId))
    if (!draft || draft.deletedAt) fail("NOT_FOUND", "Bozza non trovata.")
    return draft
  }

  async function loadDocument(key: string): Promise<DocumentRow> {
    const [document] = await db.select().from(documents).where(eq(documents.key, key))
    if (!document) fail("NOT_FOUND", "Documento non trovato.")
    return document
  }

  /** The document's procedure; a read-only one (sola consultazione) has none. */
  function procedureFor(document: DocumentRow): ProcedureConfig {
    if (!document.procedure) fail("PRECONDITION_FAILED", "Il documento è in sola consultazione: non si modifica.")
    return procedureOf(document.procedure)
  }

  /**
   * The procedure a draft is shown with: its document's, or, when the document's procedure changed since (sync only
   * allows that once its drafts are closed), the one its state belongs to, so a closed draft still opens.
   */
  function procedureOfDraft(document: DocumentRow, draft: DraftRow): ProcedureConfig {
    const current = document.procedure ? procedureOf(document.procedure) : null
    if (current?.states.some((s) => s.key === draft.state)) return current
    return procedureOf(draft.state === "pubblicata" ? "documento" : "rri")
  }

  /** Why drafts can't be created for the document, or null. */
  function notEditableReason(document: DocumentRow): string | null {
    if (document.status !== "active") return "Il documento è ancora in creazione."
    if (document.origin === "upload") return "Un PDF caricato non si modifica: carica una nuova versione."
    if (!document.procedure) return "Il documento è in sola consultazione: non si modifica."
    return null
  }

  /** The draft and the caller's role, at least `min`. Drafts the caller can't see don't exist for them. */
  async function access(viewer: Viewer, draftId: string, min: C.DraftRole = "viewer") {
    const draft = await loadDraft(draftId)
    const role = await roleOf(viewer, draft)
    if (!role) fail("NOT_FOUND", "Bozza non trovata.")
    if (ROLE_RANK[role] < ROLE_RANK[min])
      fail(
        "FORBIDDEN",
        min === "editor" ? "Serve il ruolo di editor su questa bozza." : "Serve almeno il ruolo di commentatore."
      )
    return { draft, role }
  }

  function requirePermission(viewer: Viewer, permission: string, message: string) {
    if (!viewer.can(permission)) fail("FORBIDDEN", message)
  }

  // ------------------------------------------------------------------------------------------------------------------
  // Text
  // ------------------------------------------------------------------------------------------------------------------

  /** The draft's current text: frozen, live from the collab service, or from the stored Yjs state. */
  async function currentFiles(draft: DraftRow): Promise<C.Files> {
    if (draft.frozenFiles) return draft.frozenFiles
    if (deps.collab) return deps.collab.text(draft.id)
    const state = await persistence.load(draft.id)
    return state ? decodeFiles(state) : draft.baseFiles
  }

  async function versionRow(id: string) {
    const [version] = await db.select().from(versions).where(eq(versions.id, id))
    if (!version) fail("NOT_FOUND", "Versione non trovata.")
    return version
  }

  /** The published version a draft's lineage starts from. */
  /**
   * Why the draft can't go forward because a newer version was published after it started (it would undo it), or
   * null. A draft is current when the latest version is the one its lineage starts from, or was merged into it (or
   * into a draft it descends from).
   */
  async function supersededReason(draft: DraftRow, viewer: Viewer): Promise<string | null> {
    const [latest] = await db
      .select()
      .from(versions)
      .where(eq(versions.documentKey, draft.documentKey))
      .orderBy(desc(versions.publishedAt))
      .limit(1)
    if (!latest || latest.draftId === draft.id) return null
    let cursor: DraftRow | undefined = draft
    for (let depth = 0; cursor && depth < 50; depth++) {
      if (cursor.baseVersionId === latest.id) return null
      const [merged] = await db
        .select({ id: merges.id })
        .from(merges)
        .where(
          and(eq(merges.targetDraftId, cursor.id), eq(merges.sourceKind, "version"), eq(merges.sourceId, latest.id))
        )
        .limit(1)
      if (merged) return null
      if (!cursor.baseDraftId) break
      ;[cursor] = await db.select().from(drafts).where(eq(drafts.id, cursor.baseDraftId))
    }
    const root = await rootVersion(draft)
    const lead = `La bozza parte da una versione superata (${root.label}):`
    // Say what this caller can do about it: merging needs regulations:write.
    if (viewer.can(P.write)) return `${lead} unisci prima la versione in vigore ${latest.label}.`
    if (draft.kind === "rettifica") return `${lead} crea una nuova rettifica dalla versione in vigore ${latest.label}.`
    return `${lead} chiedi al Consiglio Direttivo di unire la versione in vigore ${latest.label}.`
  }

  async function rootVersion(draft: DraftRow) {
    let cursor: DraftRow = draft
    for (let depth = 0; depth < 50; depth++) {
      if (cursor.baseVersionId) return versionRow(cursor.baseVersionId)
      if (!cursor.baseDraftId) break
      const [parent] = await db.select().from(drafts).where(eq(drafts.id, cursor.baseDraftId))
      if (!parent) break
      cursor = parent
    }
    fail("PRECONDITION_FAILED", "La bozza non discende da nessuna versione pubblicata.")
  }

  // ------------------------------------------------------------------------------------------------------------------
  // Views
  // ------------------------------------------------------------------------------------------------------------------

  async function versionSummary(row: VersionHead): Promise<C.VersionSummary> {
    let delibera: C.Delibera | null = null
    if (row.draftId) {
      const [d] = await db
        .select()
        .from(delibere)
        .where(and(eq(delibere.draftId, row.draftId), isNull(delibere.withdrawnAt)))
      if (d) delibera = deliberaView(d)
    }
    return {
      id: row.id,
      documentKey: row.documentKey,
      tag: row.tag,
      label: row.label,
      origin: row.origin,
      delibera,
      publishedAt: row.publishedAt.toISOString(),
      releaseUrl: row.releaseUrl,
      pdfAvailable: row.pdfBlob !== null || (!!deps.compileVersion && row.assetsBlob !== null && row.hasEntry),
      draftId: row.draftId,
    }
  }

  function deliberaView(d: typeof delibere.$inferSelect): C.Delibera {
    if (d.kind === "approvazione")
      return {
        kind: "approvazione",
        body: d.body as C.DeliberaBody,
        date: day(d.date),
        verbaleUrl: d.verbaleUrl,
        recordedBy: d.recordedBy,
        recordedAt: d.recordedAt.toISOString(),
      }
    return {
      kind: "rettifica",
      date: day(d.date),
      rectifiedBy: d.recordedBy,
      onBehalfOf: d.onBehalfOf,
      delegaId: d.delegaId,
    }
  }

  async function baseOf(draft: DraftHead): Promise<C.DraftBase> {
    if (draft.baseVersionId) {
      const [v] = await db.select({ label: versions.label }).from(versions).where(eq(versions.id, draft.baseVersionId))
      return { kind: "version", id: draft.baseVersionId, label: v?.label ?? draft.baseVersionId }
    }
    const [d] = await db
      .select({ title: drafts.title, secret: drafts.secret })
      .from(drafts)
      .where(eq(drafts.id, draft.baseDraftId as string))
    // Its members may not be this draft's.
    return { kind: "draft", id: draft.baseDraftId as string, title: d?.secret ? "Bozza segreta" : (d?.title ?? "") }
  }

  async function summary(draft: DraftHead, role: C.DraftRole): Promise<C.DraftSummary> {
    return {
      id: draft.id,
      documentKey: draft.documentKey,
      title: draft.title,
      kind: draft.kind,
      state: draft.state,
      base: await baseOf(draft),
      myRole: role,
      secret: draft.secret,
      createdBy: draft.createdBy,
      createdAt: draft.createdAt.toISOString(),
      updatedAt: draft.updatedAt.toISOString(),
      stateChangedAt: draft.stateChangedAt.toISOString(),
      parses: draft.parses,
    }
  }

  async function diffStatusOf(draftId: string): Promise<C.Draft["diffStatus"]> {
    const [d] = await db
      .select({ status: diffs.status })
      .from(diffs)
      .where(eq(diffs.draftId, draftId))
      .orderBy(desc(diffs.generation))
      .limit(1)
    return d?.status ?? "none"
  }

  async function emanationOf(draftId: string) {
    const [e] = await db.select().from(emanations).where(eq(emanations.draftId, draftId))
    return e ?? null
  }

  async function inApproval(documentKey: string, except?: string) {
    const [row] = await db
      .select({ id: drafts.id, title: drafts.title })
      .from(drafts)
      .where(and(eq(drafts.documentKey, documentKey), eq(drafts.state, "in_approvazione"), isNull(drafts.deletedAt)))
    return row && row.id !== except ? row : null
  }

  function allowed(viewer: Viewer, who: TransitionRule["who"], rectify: boolean) {
    if (who === "write") return viewer.can(P.write)
    if (who === "manage") return viewer.can(P.manage)
    return rectify
  }

  async function draftView(viewer: Viewer, draft: DraftRow, role: C.DraftRole): Promise<C.Draft> {
    const document = await loadDocument(draft.documentKey)
    const config = procedureOfDraft(document, draft)
    const [deliberaRow] = await db
      .select()
      .from(delibere)
      .where(and(eq(delibere.draftId, draft.id), isNull(delibere.withdrawnAt)))
    const emanation = await emanationOf(draft.id)
    const diffStatus = await diffStatusOf(draft.id)
    const rectify = (await rectifyRight(viewer, draft.documentKey)) !== null
    const editable = isEditable(draft) && !emanation
    const other = await inApproval(draft.documentKey, draft.id)
    const versionId = emanation?.versionId ?? null
    // Only drafts still on their way: an emanated one is the latest version itself.
    const superseded = isFinal(draft.state) || emanation ? null : await supersededReason(draft, viewer)

    const transitions: C.Capabilities["transitions"] = []
    for (const rule of config.transitions) {
      if (rule.from !== draft.state || !rule.kinds.includes(draft.kind) || rule.effect === "emanate") continue
      if (!allowed(viewer, rule.who, rectify)) continue
      let blockedBy: string | null = null
      if (rule.requires.includes("parses") && draft.parses === false)
        blockedBy = "Il testo non è valido: correggi gli errori prima."
      if (rule.to === "in_approvazione" && other) blockedBy = `C'è già una bozza in approvazione: «${other.title}».`
      if (rule.effect === "freeze" && superseded) blockedBy = superseded
      if (emanation) blockedBy = "L'emanazione è in corso."
      if (draft.secret) blockedBy = SECRET_BLOCK
      transitions.push({
        to: rule.to,
        label: rule.label,
        requires: rule.requires.includes("delibera") ? ["delibera"] : [],
        blockedBy,
      })
    }
    const finalRule = emanateRule(config, draft.kind)
    const emanateNow = finalRule && finalRule.from === draft.state ? finalRule : null
    const verb = config.key === "documento" ? "pubblicare" : "emanare"
    let emanateBlockedBy: string | null = null
    if (emanateNow && !emanation && allowed(viewer, emanateNow.who, rectify)) {
      if (draft.secret) emanateBlockedBy = SECRET_BLOCK
      else if (superseded) emanateBlockedBy = superseded
      else if (emanateNow.requires.includes("parses") && draft.parses === false)
        emanateBlockedBy = `Il testo non è valido: correggi gli errori prima di ${verb}.`
      // The rri procedure's ordinary path needs the LLM differences; rettifiche generate them while emanating.
      else if (config.key === "rri" && draft.kind === "modifica" && diffStatus !== "ready")
        emanateBlockedBy =
          diffStatus === "pending"
            ? "Le differenze sono ancora in generazione."
            : "Mancano le differenze: generale prima di emanare."
    }
    const emanate = !!emanateNow && !emanation && allowed(viewer, emanateNow.who, rectify) && !emanateBlockedBy

    const deadlines: C.Deadline[] = []
    for (const rule of config.deadlines) {
      if (!rule.states.includes(draft.state) || !rule.kinds.includes(draft.kind)) continue
      const start =
        rule.from === "delibera"
          ? deliberaRow
            ? day(deliberaRow.date)
            : null
          : draft.notifiedAt
            ? new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Rome" }).format(draft.notifiedAt)
            : null
      if (!start) continue
      const due = deadlineAt(start, rule.days)
      deadlines.push({
        key: rule.key,
        label: rule.label,
        dueAt: due.toISOString(),
        severity: rule.severity,
        overdue: rule.severity === "warning" && now() > due && !draft.emanatedAt && !emanation,
      })
    }

    return {
      ...(await summary(draft, role)),
      can: {
        edit: role === "editor" && editable,
        comment: ROLE_RANK[role] >= ROLE_RANK.commenter && !isFinal(draft.state),
        assign: (draft.secret ? isCreator(viewer, draft) : viewer.can(P.write)) && !isFinal(draft.state),
        merge: viewer.can(P.write) && role === "editor" && editable,
        transitions,
        approve: transitions.some((t) => t.to === "approvata" && !t.blockedBy),
        emanate,
        emanateBlockedBy,
        rectify,
        regenerateDiff:
          !draft.secret &&
          config.key === "rri" &&
          document.storage === "repo" &&
          viewer.can(P.manage) &&
          (diffStatus === "ready" ||
            diffStatus === "failed" ||
            (diffStatus === "none" && draft.state === "approvata")) &&
          !draft.notifiedAt &&
          !emanation,
        delete:
          (draft.secret
            ? isCreator(viewer, draft)
            : viewer.can(P.write) || (draft.kind === "rettifica" && isCreator(viewer, draft))) &&
          draft.state === "bozza" &&
          !emanation,
        rename: role === "editor" && !isFinal(draft.state),
        snapshot: role === "editor",
        restore: role === "editor" && editable,
        reveal: draft.secret && isCreator(viewer, draft),
      },
      procedure: procedureView(config),
      deadlines,
      delibera: deliberaRow ? deliberaView(deliberaRow) : null,
      diffStatus,
      emanationStatus: emanation?.status ?? "none",
      versionId,
      approvedAt: iso(draft.approvedAt),
      emanatedAt: iso(draft.emanatedAt),
      notifiedAt: iso(draft.notifiedAt),
    }
  }

  // ------------------------------------------------------------------------------------------------------------------
  // Me, users, documents, versions
  // ------------------------------------------------------------------------------------------------------------------

  async function latestVersion(documentKey: string) {
    const [row] = await db
      .select()
      .from(versions)
      .where(eq(versions.documentKey, documentKey))
      .orderBy(desc(versions.publishedAt))
      .limit(1)
    return row ?? null
  }

  /** As {@link latestVersion}, without its text. */
  async function latestVersionHead(documentKey: string): Promise<VersionHead | null> {
    const [row] = await db
      .select(versionHeadColumns)
      .from(versions)
      .where(eq(versions.documentKey, documentKey))
      .orderBy(desc(versions.publishedAt))
      .limit(1)
    return row ?? null
  }

  async function me(viewer: Viewer): Promise<C.Me> {
    const [{ assigned }] = await db
      .select({ assigned: count() })
      .from(assignments)
      .innerJoin(drafts, eq(drafts.id, assignments.draftId))
      .where(and(eq(assignments.userSub, viewer.sub), isNull(drafts.deletedAt)))
    const held = await activeDeleghe(viewer.sub)
    // Rettifiche exist only in the rri procedure.
    const all = (await db.select().from(documents).orderBy(asc(documents.key))).filter(
      (d) => d.procedure === "rri" && d.status === "active"
    )
    const scope = viewer.can(P.rectify)
      ? all
      : all.filter((d) => held.some((h) => h.documentKey === null || h.documentKey === d.key))
    const rectifiable = []
    for (const document of scope) {
      const latest = await latestVersionHead(document.key)
      rectifiable.push({
        documentKey: document.key,
        title: document.title,
        latestVersionId: latest?.id ?? null,
        latestVersionLabel: latest?.label ?? null,
      })
    }
    return {
      assignedDrafts: assigned,
      deleghe: held.length,
      permissions: {
        read: viewer.can(P.read),
        write: viewer.can(P.write),
        manage: viewer.can(P.manage),
        rectify: viewer.can(P.rectify),
      },
      rectifiable,
    }
  }

  async function openDraftCount(documentKey: string) {
    const [{ open }] = await db
      .select({ open: count() })
      .from(drafts)
      .where(
        and(
          eq(drafts.documentKey, documentKey),
          isNull(drafts.deletedAt),
          eq(drafts.secret, false),
          inArray(drafts.state, [...OPEN_STATES])
        )
      )
    return open
  }

  async function unfinishedEmanations(documentKey: string) {
    const [{ running }] = await db
      .select({ running: count() })
      .from(emanations)
      .innerJoin(drafts, eq(drafts.id, emanations.draftId))
      .where(and(eq(drafts.documentKey, documentKey), ne(emanations.status, "done")))
    return running
  }

  function kindOf(row: DocumentRow): C.DocumentKind {
    if (row.storage === "private") return "privato"
    if (!row.procedure) return "consultazione"
    return row.procedure === "rri" || row.template === "regolamento" ? "regolamento" : "generale"
  }

  async function documentView(row: DocumentRow): Promise<C.DocumentInfo> {
    const latest = await latestVersionHead(row.key)
    return {
      key: row.key,
      title: row.title,
      kind: kindOf(row),
      storage: row.storage,
      origin: row.origin,
      template: row.template,
      procedureKey: row.procedure,
      procedure: row.procedure ? procedureView(procedureOf(row.procedure)) : null,
      editable: notEditableReason(row) === null,
      status: row.status,
      creation: row.creation
        ? {
            prNumber: row.creation.prNumber,
            prUrl: row.creation.prUrl,
            error: row.creation.error,
            startedAt: row.creation.startedAt,
            startedBy: row.creation.startedBy,
          }
        : null,
      tagPrefix: row.tagPrefix,
      latestVersion: latest ? await versionSummary(latest) : null,
      openDrafts: await openDraftCount(row.key),
      inApproval: await inApproval(row.key),
    }
  }

  async function manifestOrFail() {
    if (!deps.legal) fail("PRECONDITION_FAILED", "Il repository dei documenti non è configurato.")
    try {
      return await deps.legal.manifest()
    } catch (error) {
      if (error instanceof ManifestError) fail("PRECONDITION_FAILED", error.message)
      throw error
    }
  }

  const sameFiles = (a: C.Files, b: C.Files) => {
    const keys = Object.keys(a).sort()
    return keys.length === Object.keys(b).length && keys.every((k) => k in b && a[k] === b[k])
  }

  /**
   * Imports documents.json: each repository document's row and, for a document without versions, its current sources
   * as the first version. A read-only document (no procedure) follows the repository: when its sources change, the
   * head becomes a new version. A private document is never touched (a manifest entry with its key is skipped), and a
   * document with open drafts keeps its procedure.
   */
  async function syncDocuments(viewer: Viewer): Promise<C.SyncResult> {
    requirePermission(viewer, P.manage, "Serve il permesso regulations:manage.")
    if (!deps.legal) fail("PRECONDITION_FAILED", "Il repository dei documenti non è configurato.")
    const legal = deps.legal
    const head = await legal.head()
    const manifest = await manifestOrFail()
    const result: C.SyncResult = { documents: [], imported: [], updated: [], skipped: [] }
    for (const doc of manifest.documents) {
      const [existing] = await db.select().from(documents).where(eq(documents.key, doc.key))
      if (existing?.storage === "private") {
        result.skipped.push({ key: doc.key, reason: "La chiave è già di un documento privato." })
        continue
      }
      // Open drafts, or an emanation still running (an RRI one is `emanata` before its notices go out), keep the
      // procedure they started with.
      if (
        existing &&
        existing.procedure !== doc.procedure &&
        ((await openDraftCount(doc.key)) > 0 || (await unfinishedEmanations(doc.key)) > 0)
      ) {
        result.skipped.push({
          key: doc.key,
          reason: `Ha bozze aperte o un'emanazione in corso: la procedura resta ${existing.procedure ?? "nessuna"} finché non si chiudono.`,
        })
        continue
      }
      const template = doc.template ? manifest.templates[doc.template] : null
      const { sources, assets } = await legal.readDocument(doc, template)
      const assetsHash = await storeAssets(assets)
      const values = {
        title: doc.title,
        dir: doc.dir,
        entry: doc.entry,
        sources: doc.sources,
        outputs: doc.outputs,
        tagPrefix: doc.tagPrefix,
        procedure: doc.procedure,
        template: doc.template,
        storage: "repo" as const,
        origin: "latex" as const,
        status: "active" as const,
        creation: null,
        updatedAt: now(),
      }
      await db
        .insert(documents)
        .values({ key: doc.key, ...values })
        .onConflictDoUpdate({ target: documents.key, set: values })
      const latest = await latestVersion(doc.key)
      const importVersion = async () =>
        db.insert(versions).values({
          id: nanoid(16),
          documentKey: doc.key,
          tag: null,
          label: head.label,
          origin: "import",
          entry: doc.entry,
          files: sources,
          sourceHash: await sourceHash({ entry: doc.entry, files: sources, assets: assetsHash }),
          commitSha: head.sha,
          publishedAt: now(),
          assetsBlob: assetsHash,
        })
      if (!latest) {
        await importVersion()
        result.imported.push(doc.key)
      } else if (doc.procedure === null && !sameFiles(latest.files, sources)) {
        // Edited by hand in the repository: its head is the version in force.
        await importVersion()
        result.updated.push(doc.key)
      } else if (latest.assetsBlob !== assetsHash) {
        // Fonts or the shared files changed in the repository: compile with the new ones.
        await switchAssets(latest, assetsHash)
      }
      result.documents.push(doc.key)
    }
    return result
  }

  /**
   * Points a version at other assets. An imported version's PDF is only ever compiled here from its sources and
   * assets, so it's dropped and compiled again on the next download; an emanated version keeps its release's PDF.
   */
  async function switchAssets(version: Pick<VersionHead, "id" | "tag">, assetsHash: string) {
    await db
      .update(versions)
      .set(version.tag === null ? { assetsBlob: assetsHash, pdfBlob: null } : { assetsBlob: assetsHash })
      .where(eq(versions.id, version.id))
  }

  async function storeAssets(assets: AssetBundle): Promise<string> {
    const hash = await bundleHash(assets)
    await db
      .insert(blobs)
      .values({ hash, contentType: "application/json", content: new TextEncoder().encode(JSON.stringify(assets)) })
      .onConflictDoNothing()
    return hash
  }

  /**
   * What `syncDocuments` does to the assets, without importing anything: for each repository document already imported,
   * read its files and its template's shared tree at the repository's head and point its latest version at them when
   * they differ. Run at boot, so a version whose stored assets are wrong (fonts once read as UTF-8 text, a shared tree
   * that changed) compiles again after a deploy.
   */
  async function refreshAssets(): Promise<{ updated: string[] }> {
    if (!deps.legal) return { updated: [] }
    await deps.legal.head()
    const manifest = await deps.legal.manifest()
    const updated: string[] = []
    for (const doc of manifest.documents) {
      const [row] = await db.select().from(documents).where(eq(documents.key, doc.key))
      if (!row || row.storage !== "repo") continue
      const latest = await latestVersionHead(doc.key)
      if (!latest) continue
      const { assets } = await deps.legal.readDocument(doc, doc.template ? manifest.templates[doc.template] : null)
      const assetsHash = await storeAssets(assets)
      if (latest.assetsBlob === assetsHash) continue
      await switchAssets(latest, assetsHash)
      updated.push(doc.key)
    }
    return { updated }
  }

  async function versionPdf(viewer: Viewer, versionId: string): Promise<C.BinaryFile> {
    requirePermission(viewer, P.read, "Serve il permesso regulations:read.")
    const version = await versionRow(versionId)
    let content: Uint8Array | null = null
    if (version.pdfBlob) {
      const [blob] = await db.select().from(blobs).where(eq(blobs.hash, version.pdfBlob))
      content = blob?.content ?? null
    } else if (deps.compileVersion && version.assetsBlob) {
      // The entry it was published with (older rows have none: the document's).
      const entry = version.entry ?? (await loadDocument(version.documentKey)).entry
      content = await deps.compileVersion({
        id: version.id,
        entry,
        files: version.files,
        assets: version.assetsBlob,
      })
    }
    if (!content) fail("NOT_FOUND", "Il PDF di questa versione non è disponibile.")
    return {
      fileName: `${version.documentKey}-${(version.tag ?? version.label).replace(/[^\w.-]+/g, "_")}.pdf`,
      contentType: "application/pdf",
      base64: Buffer.from(content).toString("base64"),
    }
  }

  // ------------------------------------------------------------------------------------------------------------------
  // Drafts
  // ------------------------------------------------------------------------------------------------------------------

  async function createDraft(
    viewer: Viewer,
    input: Omit<C.CreateDraftInput, "secret"> & { secret?: boolean }
  ): Promise<C.Draft> {
    const document = await loadDocument(input.documentKey)
    const blocked = notEditableReason(document)
    if (blocked) fail("PRECONDITION_FAILED", blocked)
    if (input.kind === "rettifica") {
      if (document.procedure !== "rri")
        fail("BAD_REQUEST", "La rettifica esiste solo per i documenti con la procedura dei regolamenti (RRI).")
      if (!(await rectifyRight(viewer, document.key)))
        fail("FORBIDDEN", "Solo il Segretario o chi ha una sua delega può avviare una rettifica.")
    } else requirePermission(viewer, P.write, "Serve il permesso regulations:write per creare bozze.")
    let baseFiles: C.Files
    let baseVersionId: string | null = null
    let baseDraftId: string | null = null
    let secret = input.secret ?? false
    if (input.from.kind === "version") {
      const version = await versionRow(input.from.id)
      if (version.documentKey !== document.key) fail("BAD_REQUEST", "La versione è di un altro documento.")
      baseFiles = version.files
      baseVersionId = version.id
    } else {
      const { draft: source } = await access(viewer, input.from.id)
      if (source.documentKey !== document.key) fail("BAD_REQUEST", "La bozza di origine è di un altro documento.")
      baseFiles = await currentFiles(source)
      baseDraftId = source.id
      // Its text would show what the secret draft says.
      secret ||= source.secret
    }
    const id = nanoid(12)
    const at = now()
    await db.transaction(async (tx) => {
      await tx.insert(drafts).values({
        id,
        documentKey: document.key,
        title: input.title,
        kind: input.kind,
        state: "bozza",
        baseVersionId,
        baseDraftId,
        baseFiles,
        parses: parseDocument(baseFiles, document.entry).parses,
        secret,
        createdBy: viewer.person,
        createdAt: at,
        updatedAt: at,
        stateChangedAt: at,
      })
      await tx.insert(ydocs).values({ draftId: id, state: encodeFiles(baseFiles), updatedAt: at })
      await tx.insert(assignments).values({
        draftId: id,
        userSub: viewer.sub,
        user: viewer.person,
        role: "editor",
        assignedBy: viewer.person,
        assignedAt: at,
      })
    })
    await saveSnapshot(db, { draftId: id, kind: "base", name: "Creazione", files: baseFiles, by: viewer.person })
    const draft = await loadDraft(id)
    return draftView(viewer, draft, "editor")
  }

  async function listDrafts(viewer: Viewer, input: { documentKey?: string; includeClosed: boolean }) {
    const filters = [isNull(drafts.deletedAt)]
    if (input.documentKey) filters.push(eq(drafts.documentKey, input.documentKey))
    if (!input.includeClosed) filters.push(inArray(drafts.state, [...OPEN_STATES]))
    let rows: DraftHead[]
    if (viewer.can(P.read) || viewer.can(P.write))
      rows = await db
        .select(draftHeadColumns)
        .from(drafts)
        .where(and(...filters))
    else
      rows = (
        await db
          .select({ draft: draftHeadColumns })
          .from(drafts)
          .innerJoin(assignments, and(eq(assignments.draftId, drafts.id), eq(assignments.userSub, viewer.sub)))
          .where(and(...filters))
      ).map((r) => r.draft)
    rows.sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime())
    const out: C.DraftSummary[] = []
    for (const draft of rows) {
      const role = await roleOf(viewer, draft)
      if (role) out.push(await summary(draft, role))
    }
    return out
  }

  /** How many open drafts {@link listDrafts} returns in each state: the same visibility as `roleOf`, in one statement. */
  async function countDrafts(viewer: Viewer): Promise<C.DraftCounts> {
    const assigned = exists(
      db
        .select({ one: sql`1` })
        .from(assignments)
        .where(and(eq(assignments.draftId, drafts.id), eq(assignments.userSub, viewer.sub)))
    )
    // Stored as a JSON string by Drizzle's bun-sql driver: `#>> '{}'` reads that and a plain object alike.
    const creator = sql`(${drafts.createdBy} #>> '{}')::jsonb ->> 'id'`
    const visible =
      viewer.can(P.read) || viewer.can(P.write)
        ? or(eq(drafts.secret, false), inArray(creator, [viewer.sub, ...(viewer.formerSubs ?? [])]), assigned)
        : assigned
    const rows = await db
      .select({ state: drafts.state, count: count() })
      .from(drafts)
      .where(and(isNull(drafts.deletedAt), inArray(drafts.state, [...OPEN_STATES]), visible))
      .groupBy(drafts.state)
    const of = (state: C.StateKey) => rows.find((row) => row.state === state)?.count ?? 0
    return { bozza: of("bozza"), in_approvazione: of("in_approvazione"), approvata: of("approvata") }
  }

  async function getDraft(viewer: Viewer, draftId: string) {
    const { draft, role } = await access(viewer, draftId)
    return draftView(viewer, draft, role)
  }

  async function renameDraft(viewer: Viewer, input: { draftId: string; title: string }) {
    const { draft } = await access(viewer, input.draftId, "editor")
    if (isFinal(draft.state)) fail("PRECONDITION_FAILED", "Una bozza emanata o pubblicata non si rinomina.")
    await db.update(drafts).set({ title: input.title, updatedAt: now() }).where(eq(drafts.id, draft.id))
  }

  async function deleteDraft(viewer: Viewer, draftId: string) {
    const { draft, role } = await access(viewer, draftId)
    const view = await draftView(viewer, draft, role)
    if (!view.can.delete) fail("FORBIDDEN", "Questa bozza non può essere eliminata.")
    await db.update(drafts).set({ deletedAt: now(), deletedBy: viewer.person }).where(eq(drafts.id, draft.id))
    await endCollabAccess(draft.id)
  }

  /** A secret draft becomes an ordinary one, seen by `regulations:read`, with its procedure open. For good. */
  async function revealDraft(viewer: Viewer, draftId: string) {
    const { draft, role } = await access(viewer, draftId)
    if (!draft.secret) fail("PRECONDITION_FAILED", "La bozza è già visibile.")
    if (!isCreator(viewer, draft)) fail("FORBIDDEN", "Solo chi ha creato la bozza segreta la rende visibile.")
    await db.update(drafts).set({ secret: false, updatedAt: now() }).where(eq(drafts.id, draft.id))
    const revealed = await loadDraft(draft.id)
    return draftView(viewer, revealed, (await roleOf(viewer, revealed)) ?? role)
  }

  async function draftFiles(viewer: Viewer, draftId: string) {
    const { draft } = await access(viewer, draftId)
    const document = await loadDocument(draft.documentKey)
    const files = await currentFiles(draft)
    const structure = structureOf(files, document.entry)
    const stray = strayIssues(files, document.sources)
    return {
      files,
      structure: stray.length ? { ...structure, parses: false, issues: [...stray, ...structure.issues] } : structure,
      sources: document.sources,
    }
  }

  async function transition(viewer: Viewer, input: C.TransitionInput) {
    const { draft, role } = await access(viewer, input.draftId)
    if (draft.secret) fail("PRECONDITION_FAILED", SECRET_BLOCK)
    const document = await loadDocument(draft.documentKey)
    const config = procedureFor(document)
    const rule = config.transitions.find(
      (r) => r.from === draft.state && r.to === input.to && r.kinds.includes(draft.kind)
    )
    if (!rule) fail("BAD_REQUEST", "Passaggio di stato non previsto dalla procedura.")
    if (rule.effect === "emanate") fail("BAD_REQUEST", `Per questo passaggio usa «${rule.label}».`)
    const rectify = (await rectifyRight(viewer, draft.documentKey)) !== null
    if (!allowed(viewer, rule.who, rectify)) fail("FORBIDDEN", "Non hai il permesso per questo passaggio di stato.")
    if (await emanationOf(draft.id)) fail("PRECONDITION_FAILED", "L'emanazione è in corso.")
    const at = now()
    const stateLabel = config.states.find((s) => s.key === rule.to)?.label ?? rule.to

    if (rule.effect === "freeze") {
      const other = await inApproval(draft.documentKey, draft.id)
      if (other) fail("CONFLICT", `C'è già una bozza in approvazione per questo documento: «${other.title}».`)
      const superseded = await supersededReason(draft, viewer)
      if (superseded) fail("PRECONDITION_FAILED", superseded)
      let files: C.Files
      let parses: boolean
      if (deps.collab) ({ files, parses } = await deps.collab.freeze(draft.id))
      else {
        files = await currentFiles(draft)
        parses = parseDocument(files, document.entry).parses
      }
      if (!parses) {
        await deps.collab?.reopen(draft.id)
        fail("PRECONDITION_FAILED", "Il testo non è valido: correggi gli errori prima di inviarlo in approvazione.")
      }
      const stray = strayFiles(files, document.sources)
      if (stray.length) {
        await deps.collab?.reopen(draft.id)
        fail("PRECONDITION_FAILED", strayFilesMessage(stray, document.sources))
      }
      try {
        await db
          .update(drafts)
          .set({ state: rule.to, frozenFiles: files, parses, stateChangedAt: at, updatedAt: at })
          .where(and(eq(drafts.id, draft.id), eq(drafts.state, draft.state)))
      } catch (error) {
        await deps.collab?.reopen(draft.id)
        if (String((error as { code?: string }).code ?? error).includes("23505"))
          fail("CONFLICT", "C'è già una bozza in approvazione per questo documento.")
        throw error
      }
      await saveSnapshot(db, { draftId: draft.id, kind: "state", name: stateLabel, files, by: viewer.person })
      await deps.hooks?.sentToApproval?.(draft.id, viewer.person)
    } else if (rule.effect === "reopen") {
      await db
        .update(drafts)
        .set({ state: rule.to, frozenFiles: null, stateChangedAt: at, updatedAt: at })
        .where(eq(drafts.id, draft.id))
      await deps.collab?.reopen(draft.id)
      await saveSnapshot(db, {
        draftId: draft.id,
        kind: "state",
        name: stateLabel,
        files: await currentFiles({ ...draft, frozenFiles: null }),
        by: viewer.person,
      })
    } else if (rule.effect === "approve") {
      if (!input.delibera) fail("BAD_REQUEST", "Indica l'organo, la data della delibera e, se c'è, il verbale.")
      if (input.delibera.date > new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Rome" }).format(at))
        fail("BAD_REQUEST", "La data della delibera non può essere nel futuro.")
      await db.transaction(async (tx) => {
        await tx.insert(delibere).values({
          id: nanoid(16),
          draftId: draft.id,
          kind: "approvazione",
          body: input.delibera?.body,
          date: input.delibera?.date as string,
          verbaleUrl: input.delibera?.verbaleUrl ?? null,
          recordedBy: viewer.person,
          recordedAt: at,
        })
        await tx
          .update(drafts)
          .set({ state: rule.to, approvedAt: at, stateChangedAt: at, updatedAt: at })
          .where(eq(drafts.id, draft.id))
      })
      await saveSnapshot(db, {
        draftId: draft.id,
        kind: "state",
        name: stateLabel,
        files: draft.frozenFiles ?? (await currentFiles(draft)),
        by: viewer.person,
      })
    } else if (rule.effect === "withdraw") {
      // The delibera stops counting but stays in history; the frozen text becomes editable again.
      const [current] = await db
        .select()
        .from(delibere)
        .where(and(eq(delibere.draftId, draft.id), isNull(delibere.withdrawnAt)))
      await db.transaction(async (tx) => {
        if (current)
          await tx
            .update(delibere)
            .set({ withdrawnAt: at, withdrawnBy: viewer.person })
            .where(eq(delibere.id, current.id))
        await tx
          .update(drafts)
          .set({ state: rule.to, frozenFiles: null, approvedAt: null, stateChangedAt: at, updatedAt: at })
          .where(eq(drafts.id, draft.id))
      })
      await deps.collab?.reopen(draft.id)
      const approved = current
        ? ` (delibera ${current.body === "assemblea" ? "dell'Assemblea" : "del Consiglio Direttivo"} del ${day(current.date).split("-").reverse().join("/")})`
        : ""
      await saveSnapshot(db, {
        draftId: draft.id,
        kind: "state",
        name: `Approvazione annullata${approved}`,
        files: draft.frozenFiles ?? (await currentFiles(draft)),
        by: viewer.person,
      })
    }
    await deps.collab?.broadcast(draft.id, { type: "state", state: rule.to }).catch(() => {})
    return draftView(viewer, await loadDraft(draft.id), role)
  }

  // ------------------------------------------------------------------------------------------------------------------
  // Assignments, tickets, compile
  // ------------------------------------------------------------------------------------------------------------------

  async function listAssignments(viewer: Viewer, draftId: string): Promise<C.Assignment[]> {
    await access(viewer, draftId)
    const rows = await db
      .select()
      .from(assignments)
      .where(eq(assignments.draftId, draftId))
      .orderBy(asc(assignments.assignedAt))
    return rows.map((r) => ({
      user: r.user,
      role: r.role,
      assignedBy: r.assignedBy,
      assignedAt: r.assignedAt.toISOString(),
    }))
  }

  /** The Direttivo assigns members; in a secret draft, its creator alone (and others don't see it at all). */
  async function assignable(viewer: Viewer, draftId: string) {
    const draft = await loadDraft(draftId)
    if (draft.secret) {
      await access(viewer, draftId)
      if (!isCreator(viewer, draft)) fail("FORBIDDEN", "Solo chi ha creato la bozza segreta sceglie chi la vede.")
    } else requirePermission(viewer, P.write, "Solo il Direttivo assegna le persone alle bozze.")
    return draft
  }

  /** Whether a subject is the draft's creator, now or before an account merge, listed in the directory or not. */
  async function isSecretCreator(draft: DraftRow, sub: string) {
    if (sub === draft.createdBy.id) return true
    const [creator, user] = await Promise.all([directory.resolve(draft.createdBy.id), directory.resolve(sub)])
    return creator === user
  }

  async function setAssignment(viewer: Viewer, input: { draftId: string; userId: string; role: C.DraftRole }) {
    const draft = await assignable(viewer, input.draftId)
    if (draft.secret && (await isSecretCreator(draft, input.userId)))
      fail("BAD_REQUEST", "Chi ha creato la bozza segreta ne resta editor.")
    if (isFinal(draft.state)) fail("PRECONDITION_FAILED", "La bozza è già emanata o pubblicata.")
    const user = await directory.find(input.userId)
    if (!user) fail("NOT_FOUND", "Account non trovato tra quelli di PoliNetwork.")
    const values = { user, role: input.role, assignedBy: viewer.person, assignedAt: now() }
    const previous = await assignmentOf(draft.id, user.id)
    await db
      .insert(assignments)
      .values({ draftId: draft.id, userSub: user.id, ...values })
      .onConflictDoUpdate({ target: [assignments.draftId, assignments.userSub], set: values })
    if (previous?.role !== input.role) await endCollabAccess(draft.id, [input.userId, user.id])
  }

  async function removeAssignment(viewer: Viewer, input: { draftId: string; userId: string }) {
    const draft = await assignable(viewer, input.draftId)
    if (draft.secret && (await isSecretCreator(draft, input.userId)))
      fail("BAD_REQUEST", "Chi ha creato la bozza segreta ne resta editor.")
    // `setAssignment` stores the user an old subject was merged into; rows from before the merge keep the old one.
    const sub = await directory.resolve(input.userId)
    await db
      .delete(assignments)
      .where(
        and(eq(assignments.draftId, input.draftId), inArray(assignments.userSub, [...new Set([input.userId, sub])]))
      )
    await endCollabAccess(draft.id, [input.userId, sub])
  }

  /**
   * After someone's access to a draft changed (`users`; everyone's when the draft is deleted): their unused collab
   * tickets are dropped and their open connections closed, so they reconnect with a ticket for the role they have now,
   * or are refused. The collab service is told on a best-effort basis: the change in the database stands without it.
   */
  async function endCollabAccess(draftId: string, users?: string[]) {
    const ids = users ? [...new Set(users)] : undefined
    const unused = await db
      .select({ hash: collabTickets.hash, user: collabTickets.user })
      .from(collabTickets)
      .where(and(eq(collabTickets.draftId, draftId), isNull(collabTickets.usedAt)))
    const stale = unused.filter((ticket) => !ids || ids.includes(ticket.user.id)).map((ticket) => ticket.hash)
    if (stale.length) await db.delete(collabTickets).where(inArray(collabTickets.hash, stale))
    await deps.collab
      ?.disconnect(draftId, ids)
      .catch((err) => deps.log?.warn({ err, draftId }, "[REGULATIONS] Could not close collab connections"))
  }

  async function collabTicket(viewer: Viewer, draftId: string): Promise<C.CollabTicket> {
    for (let attempt = 1; ; attempt++) {
      const { draft, role } = await access(viewer, draftId)
      if (!deps.collabUrl) fail("PRECONDITION_FAILED", "Il servizio di collaborazione non è configurato.")
      const readOnly = role !== "editor" || !isEditable(draft) || (await emanationOf(draft.id)) !== null
      const { ticket, expiresAt } = await issueTicket(db, { draftId: draft.id, user: viewer.person, role, readOnly })
      // Access can change between the check above and the insert, and `endCollabAccess` deletes only the tickets that
      // exist when it runs: read the role again now. A ticket inserted before that delete is gone; one inserted after
      // it is checked here against the new role, and withdrawn if access is gone or lower.
      const now = await loadDraft(draft.id)
        .then((current) => roleOf(viewer, current))
        .catch(() => null)
      if (now && ROLE_RANK[now] >= ROLE_RANK[role])
        return {
          url: deps.collabUrl,
          documentName: draft.id,
          ticket,
          role,
          readOnly,
          expiresAt: expiresAt.toISOString(),
        }
      await db.delete(collabTickets).where(eq(collabTickets.hash, sha256(ticket)))
      if (attempt === 3) fail("CONFLICT", "L'accesso alla bozza è appena cambiato: riprova.")
    }
  }

  async function compileStatus(viewer: Viewer, draftId: string) {
    await access(viewer, draftId)
    return readCompileStatus(db, draftId)
  }

  async function compilePdf(viewer: Viewer, input: { draftId: string; hash: string }): Promise<C.BinaryFile> {
    const { draft } = await access(viewer, input.draftId)
    const content = await readCompilePdf(db, draft.id, input.hash)
    if (!content) fail("NOT_FOUND", "PDF non disponibile per questa versione del testo.")
    return {
      fileName: `${draft.documentKey}-${draft.id}.pdf`,
      contentType: "application/pdf",
      base64: Buffer.from(content).toString("base64"),
    }
  }

  // ------------------------------------------------------------------------------------------------------------------
  // Snapshots
  // ------------------------------------------------------------------------------------------------------------------

  const snapshotView = (s: typeof snapshots.$inferSelect): C.Snapshot => ({
    id: s.id,
    draftId: s.draftId,
    kind: s.kind,
    name: s.name,
    createdAt: s.createdAt.toISOString(),
    createdBy: s.createdBy,
  })

  async function listSnapshots(viewer: Viewer, draftId: string) {
    await access(viewer, draftId)
    const rows = await db
      .select()
      .from(snapshots)
      .where(eq(snapshots.draftId, draftId))
      .orderBy(desc(snapshots.createdAt))
    return rows.map(snapshotView)
  }

  async function snapshotRow(viewer: Viewer, snapshotId: string, min: C.DraftRole = "viewer") {
    const [row] = await db.select().from(snapshots).where(eq(snapshots.id, snapshotId))
    if (!row) fail("NOT_FOUND", "Versione della cronologia non trovata.")
    const { draft } = await access(viewer, row.draftId, min)
    return { row, draft }
  }

  async function getSnapshot(viewer: Viewer, snapshotId: string) {
    const { row } = await snapshotRow(viewer, snapshotId)
    return { ...snapshotView(row), files: row.files }
  }

  async function createSnapshot(viewer: Viewer, input: { draftId: string; name: string }) {
    const { draft } = await access(viewer, input.draftId, "editor")
    const id = await saveSnapshot(db, {
      draftId: draft.id,
      kind: "named",
      name: input.name,
      files: await currentFiles(draft),
      by: viewer.person,
    })
    const [row] = await db.select().from(snapshots).where(eq(snapshots.id, id))
    return snapshotView(row)
  }

  /** Never destructive: the current text is kept as a snapshot, then the old one comes back as a new edit. */
  async function restoreSnapshot(viewer: Viewer, snapshotId: string) {
    const { row, draft } = await snapshotRow(viewer, snapshotId, "editor")
    if (!isEditable(draft) || (await emanationOf(draft.id)))
      fail("PRECONDITION_FAILED", "La bozza non è modificabile in questo stato.")
    if (!deps.collab) fail("PRECONDITION_FAILED", "Il servizio di collaborazione non è configurato.")
    const label =
      row.name ??
      new Intl.DateTimeFormat("it-IT", { dateStyle: "short", timeStyle: "short", timeZone: "Europe/Rome" }).format(
        row.createdAt
      )
    await saveSnapshot(db, {
      draftId: draft.id,
      kind: "restore",
      name: `Prima del ripristino di «${label}»`,
      files: await currentFiles(draft),
      by: viewer.person,
    })
    const files = await deps.collab.replace(draft.id, row.files)
    const id = await saveSnapshot(db, {
      draftId: draft.id,
      kind: "restore",
      name: `Ripristino di «${label}»`,
      files,
      by: viewer.person,
    })
    const [restored] = await db.select().from(snapshots).where(eq(snapshots.id, id))
    return snapshotView(restored)
  }

  // ------------------------------------------------------------------------------------------------------------------
  // Comments
  // ------------------------------------------------------------------------------------------------------------------

  async function listComments(viewer: Viewer, draftId: string): Promise<C.CommentThread[]> {
    await access(viewer, draftId)
    const rows = await db.select().from(comments).where(eq(comments.draftId, draftId)).orderBy(asc(comments.createdAt))
    const view = (c: typeof comments.$inferSelect) => ({
      id: c.id,
      body: c.deletedAt ? "" : c.body,
      author: c.author,
      createdAt: c.createdAt.toISOString(),
      editedAt: iso(c.editedAt),
      deleted: c.deletedAt !== null,
    })
    return rows
      .filter((c) => c.parentId === null)
      .map((root) => ({
        ...view(root),
        draftId,
        anchor: { file: root.file as string, start: root.anchorStart as string, end: root.anchorEnd as string },
        quote: root.quote ?? "",
        resolvedAt: iso(root.resolvedAt),
        resolvedBy: root.resolvedBy,
        replies: rows.filter((c) => c.parentId === root.id).map(view),
      }))
  }

  async function commentable(viewer: Viewer, draftId: string) {
    const { draft } = await access(viewer, draftId, "commenter")
    if (isFinal(draft.state)) fail("PRECONDITION_FAILED", "Una bozza emanata o pubblicata non si commenta.")
    return draft
  }

  async function createComment(viewer: Viewer, input: C.CreateCommentInput) {
    const draft = await commentable(viewer, input.draftId)
    const id = nanoid(16)
    await db.insert(comments).values({
      id,
      draftId: draft.id,
      parentId: null,
      file: input.anchor.file,
      anchorStart: input.anchor.start,
      anchorEnd: input.anchor.end,
      quote: input.quote,
      body: input.body,
      author: viewer.person,
      createdAt: now(),
    })
    return { id }
  }

  async function commentRow(commentId: string) {
    const [row] = await db.select().from(comments).where(eq(comments.id, commentId))
    if (!row) fail("NOT_FOUND", "Commento non trovato.")
    return row
  }

  async function replyComment(viewer: Viewer, input: { commentId: string; body: string }) {
    const parent = await commentRow(input.commentId)
    const draft = await commentable(viewer, parent.draftId)
    const id = nanoid(16)
    await db.insert(comments).values({
      id,
      draftId: draft.id,
      parentId: parent.parentId ?? parent.id,
      body: input.body,
      author: viewer.person,
      createdAt: now(),
    })
    return { id }
  }

  async function setResolved(viewer: Viewer, commentId: string, resolved: boolean) {
    const row = await commentRow(commentId)
    if (row.parentId) fail("BAD_REQUEST", "Si risolve una discussione, non una risposta.")
    await commentable(viewer, row.draftId)
    await db
      .update(comments)
      .set(resolved ? { resolvedAt: now(), resolvedBy: viewer.person } : { resolvedAt: null, resolvedBy: null })
      .where(eq(comments.id, commentId))
  }

  async function deleteComment(viewer: Viewer, commentId: string) {
    const row = await commentRow(commentId)
    await access(viewer, row.draftId, "commenter")
    if (!isViewer(viewer, row.author.id) && !viewer.can(P.write))
      fail("FORBIDDEN", "Puoi eliminare solo i tuoi commenti.")
    await db.update(comments).set({ deletedAt: now() }).where(eq(comments.id, commentId))
  }

  // ------------------------------------------------------------------------------------------------------------------
  // Merge
  // ------------------------------------------------------------------------------------------------------------------

  const formatDate = (d: Date) =>
    new Intl.DateTimeFormat("it-IT", { dateStyle: "short", timeZone: "Europe/Rome" }).format(d)

  /** The common ancestor: the source's text at the last merge, a fork point, or the shared published version. */
  async function mergeBase(target: DraftRow, source: C.MergeSource): Promise<{ files: C.Files; label: string }> {
    const [last] = await db
      .select()
      .from(merges)
      .where(
        and(eq(merges.targetDraftId, target.id), eq(merges.sourceKind, source.kind), eq(merges.sourceId, source.id))
      )
      .orderBy(desc(merges.mergedAt))
      .limit(1)
    if (last) return { files: last.sourceFiles, label: `ultimo merge del ${formatDate(last.mergedAt)}` }
    if (source.kind === "draft") {
      const other = await loadDraft(source.id)
      if (other.baseDraftId === target.id) return { files: other.baseFiles, label: `creazione di «${other.title}»` }
      if (target.baseDraftId === other.id) return { files: target.baseFiles, label: `creazione di «${target.title}»` }
      const theirRoot = await rootVersion(other)
      const ourRoot = await rootVersion(target)
      if (theirRoot.id === ourRoot.id) return { files: ourRoot.files, label: ourRoot.label }
    }
    const root = await rootVersion(target)
    return { files: root.files, label: root.label }
  }

  async function mergeInputs(viewer: Viewer, input: { targetDraftId: string; source: C.MergeSource }) {
    requirePermission(viewer, P.write, "Serve il permesso regulations:write per unire le bozze.")
    const { draft: target } = await access(viewer, input.targetDraftId, "editor")
    const document = await loadDocument(target.documentKey)
    let theirs: C.Files
    if (input.source.kind === "draft") {
      if (input.source.id === target.id) fail("BAD_REQUEST", "Non si unisce una bozza con sé stessa.")
      const { draft: source } = await access(viewer, input.source.id)
      if (source.documentKey !== target.documentKey) fail("BAD_REQUEST", "La bozza è di un altro documento.")
      theirs = await currentFiles(source)
    } else {
      const version = await versionRow(input.source.id)
      if (version.documentKey !== target.documentKey) fail("BAD_REQUEST", "La versione è di un altro documento.")
      theirs = version.files
    }
    const base = await mergeBase(target, input.source)
    const ours = await currentFiles(target)
    const editable = isEditable(target) && !(await emanationOf(target.id))
    return { target, document, base, ours, theirs, editable }
  }

  async function previewMerge(
    viewer: Viewer,
    input: { targetDraftId: string; source: C.MergeSource }
  ): Promise<C.MergePreview> {
    const { document, base, ours, theirs, editable } = await mergeInputs(viewer, input)
    const result = merge3({ base: base.files, ours, theirs, entry: document.entry })
    return {
      blockedBy: editable ? result.blockedBy : "La bozza di destinazione non è modificabile in questo stato.",
      baseLabel: base.label,
      conflicts: result.conflicts,
      applied: result.applied,
      warnings: result.warnings,
    }
  }

  async function applyMerge(viewer: Viewer, input: C.ApplyMergeInput) {
    const { target, document, base, ours, theirs, editable } = await mergeInputs(viewer, input)
    if (!editable) fail("PRECONDITION_FAILED", "La bozza di destinazione non è modificabile in questo stato.")
    if (!deps.collab) fail("PRECONDITION_FAILED", "Il servizio di collaborazione non è configurato.")
    const result = merge3({ base: base.files, ours, theirs, entry: document.entry }, input.resolutions)
    if (result.blockedBy) fail("PRECONDITION_FAILED", result.blockedBy)
    if (result.unresolved.length)
      fail("PRECONDITION_FAILED", `Ci sono ancora ${result.unresolved.length} conflitti da risolvere.`)
    if (!parseDocument(result.files, document.entry).parses)
      fail("PRECONDITION_FAILED", "Il testo risultante non è valido: controlla le risoluzioni scritte a mano.")
    await saveSnapshot(db, {
      draftId: target.id,
      kind: "merge",
      name: "Prima del merge",
      files: ours,
      by: viewer.person,
    })
    const files = await deps.collab.replace(target.id, result.files)
    await db.insert(merges).values({
      id: nanoid(16),
      targetDraftId: target.id,
      sourceKind: input.source.kind,
      sourceId: input.source.id,
      sourceFiles: theirs,
      resolutions: input.resolutions,
      mergedBy: viewer.person,
      mergedAt: now(),
    })
    const snapshotId = await saveSnapshot(db, {
      draftId: target.id,
      kind: "merge",
      name: "Merge",
      files,
      by: viewer.person,
    })
    return { snapshotId }
  }

  // ------------------------------------------------------------------------------------------------------------------
  // Deleghe
  // ------------------------------------------------------------------------------------------------------------------

  const delegaView = (d: typeof deleghe.$inferSelect): C.Delega => ({
    id: d.id,
    grantee: d.grantee,
    documentKey: d.documentKey,
    expiresAt: iso(d.expiresAt),
    note: d.note,
    grantedBy: d.grantedBy,
    createdAt: d.createdAt.toISOString(),
    revokedAt: iso(d.revokedAt),
    revokedBy: d.revokedBy,
    active: !d.revokedAt && (!d.expiresAt || d.expiresAt > now()),
  })

  async function listDeleghe(viewer: Viewer) {
    const rows = viewer.can(P.rectify)
      ? await db.select().from(deleghe).orderBy(desc(deleghe.createdAt))
      : await db.select().from(deleghe).where(eq(deleghe.granteeSub, viewer.sub)).orderBy(desc(deleghe.createdAt))
    return rows.map(delegaView)
  }

  async function createDelega(viewer: Viewer, input: C.CreateDelegaInput) {
    requirePermission(viewer, P.rectify, "Solo il Segretario può delegare la rettifica.")
    if (input.userId === viewer.sub) fail("BAD_REQUEST", "Non puoi delegare te stesso.")
    const grantee = await directory.find(input.userId)
    if (!grantee) fail("NOT_FOUND", "Account non trovato tra quelli di PoliNetwork.")
    // An account merged into the Segretario's is the Segretario too.
    if (grantee.id === viewer.sub) fail("BAD_REQUEST", "Non puoi delegare te stesso.")
    if (input.documentKey && (await loadDocument(input.documentKey)).procedure !== "rri")
      fail(
        "BAD_REQUEST",
        "Le deleghe di rettifica valgono solo per i documenti con la procedura dei regolamenti (RRI)."
      )
    const expiresAt = input.expiresAt ? new Date(input.expiresAt) : null
    if (expiresAt && expiresAt <= now()) fail("BAD_REQUEST", "La scadenza deve essere nel futuro.")
    const id = nanoid(16)
    await db.insert(deleghe).values({
      id,
      granteeSub: grantee.id,
      grantee,
      documentKey: input.documentKey ?? null,
      expiresAt,
      note: input.note ?? null,
      grantedBy: viewer.person,
      createdAt: now(),
    })
    await deps.hooks?.delegaChanged?.(id, "created")
    const [row] = await db.select().from(deleghe).where(eq(deleghe.id, id))
    return delegaView(row)
  }

  async function revokeDelega(viewer: Viewer, delegaId: string) {
    requirePermission(viewer, P.rectify, "Solo il Segretario può revocare una delega.")
    const [row] = await db.select().from(deleghe).where(eq(deleghe.id, delegaId))
    if (!row) fail("NOT_FOUND", "Delega non trovata.")
    if (row.revokedAt) fail("PRECONDITION_FAILED", "La delega è già revocata.")
    await db.update(deleghe).set({ revokedAt: now(), revokedBy: viewer.person }).where(eq(deleghe.id, delegaId))
    await deps.hooks?.delegaChanged?.(delegaId, "revoked")
  }

  // ------------------------------------------------------------------------------------------------------------------
  // New documents: templates, private documents, uploads
  // ------------------------------------------------------------------------------------------------------------------

  async function listTemplates(viewer: Viewer): Promise<C.TemplateInfo[]> {
    requirePermission(viewer, P.read, "Serve il permesso regulations:read.")
    const manifest = await manifestOrFail()
    return Object.entries(manifest.templates).map(([key, t]) => ({
      key,
      title: t.title,
      directory: `${placementOf(key)}/`,
    }))
  }

  /**
   * The key is free across repository and private documents (a failed creation is replaced), and a repository
   * document's tag prefix (`<key>-`) can't be confused with another's: the release workflow tells documents apart by it.
   */
  async function checkNewKey(
    key: string,
    storage: C.DocumentStorage,
    manifest: { documents: { key: string; tagPrefix: string }[] } | null
  ) {
    const [existing] = await db.select().from(documents).where(eq(documents.key, key))
    // A failed creation (its pull request never merged) leaves the key free, for any kind of document.
    if (existing && existing.status !== "failed") fail("CONFLICT", "Esiste già un documento con questa chiave.")
    if (manifest?.documents.some((d) => d.key === key))
      fail("CONFLICT", "La chiave è già usata nel repository dei documenti.")
    if (storage !== "repo") return existing ?? null
    const prefix = `${key}-`
    const taken = [
      ...(await db
        .select({ key: documents.key, tagPrefix: documents.tagPrefix })
        .from(documents)
        .where(eq(documents.storage, "repo"))),
      ...(manifest?.documents ?? []),
    ].filter((d) => d.key !== key)
    const clash = taken.find((d) => d.tagPrefix.startsWith(prefix) || prefix.startsWith(d.tagPrefix))
    if (clash)
      fail("CONFLICT", `La chiave si confonde con i tag di «${clash.key}» (${clash.tagPrefix}…): scegline un'altra.`)
    return existing ?? null
  }

  /**
   * Reads the template from the repository and fills its skeleton for a new document: the sources, the asset bundle
   * (the skeleton's other files and the template's whole shared tree, as a sync would read them) and, for a repository
   * document, the files to commit and its documents.json entry.
   */
  async function prepareDocument(viewer: Viewer, input: C.CreateDocumentInput) {
    requirePermission(viewer, P.manage, "Solo Presidente e Segretario creano documenti.")
    if (!deps.legal) fail("PRECONDITION_FAILED", "Il repository dei documenti non è configurato.")
    const head = await deps.legal.head()
    const manifest = await manifestOrFail()
    const template = manifest.templates[input.template] as ManifestTemplate | undefined
    if (!template) fail("BAD_REQUEST", `Il modello «${input.template}» non esiste in documents.json.`)
    const replaces = await checkNewKey(input.key, input.storage, manifest)
    const dir = `${placementOf(input.template)}/${input.key}`
    if (input.storage === "repo" && (await deps.legal.exists(dir)))
      fail("CONFLICT", `La cartella ${dir}/ esiste già nel repository dei documenti.`)
    const { skeleton, shared } = await deps.legal.readTemplate(template)
    let filled: ReturnType<typeof fillSkeleton>
    try {
      filled = fillSkeleton(skeleton, { title: input.title, key: input.key, date: todayInItaly(now()) })
    } catch (error) {
      if (error instanceof TemplateError) fail("PRECONDITION_FAILED", error.message)
      throw error
    }
    const assets: AssetBundle = {
      version: 1,
      files: {
        ...Object.fromEntries(Object.entries(filled.assets).map(([p, b]) => [p, Buffer.from(b).toString("base64")])),
        ...sharedAssets(shared),
      },
    }
    const assetsHash = await storeAssets(assets)
    const entry = {
      key: input.key,
      title: input.title,
      dir,
      entry: filled.entry,
      sources: filled.sourceGlobs,
      outputs: { pdf: `${input.key}.pdf` },
      tagPrefix: `${input.key}-`,
      template: input.template,
      procedure: "documento" as const,
    }
    return { head, entry, sources: filled.sources, commit: filled.commit, assetsHash, replaces }
  }

  /** Drops a failed creation's row (never imported: no versions, no drafts) so its key can be used again. */
  async function replaceFailed(tx: RegulationsTx, key: string) {
    await tx.delete(documents).where(and(eq(documents.key, key), eq(documents.status, "failed")))
  }

  const uniqueViolation = (error: unknown) => String((error as { code?: string }).code ?? error).includes("23505")

  /** A private document from a template: copied from the repository now, kept only here, procedure `documento`. */
  async function createPrivateDocument(viewer: Viewer, input: C.CreateDocumentInput): Promise<C.DocumentInfo> {
    const prepared = await prepareDocument(viewer, { ...input, storage: "private" })
    const at = now()
    try {
      await db.transaction(async (tx) => {
        if (prepared.replaces) await replaceFailed(tx, input.key)
        await tx.insert(documents).values({
          key: input.key,
          title: input.title,
          dir: "",
          entry: prepared.entry.entry,
          sources: prepared.entry.sources,
          outputs: prepared.entry.outputs,
          tagPrefix: prepared.entry.tagPrefix,
          procedure: "documento",
          storage: "private",
          origin: "latex",
          template: input.template,
          status: "active",
          createdAt: at,
          updatedAt: at,
        })
        await tx.insert(versions).values({
          id: nanoid(16),
          documentKey: input.key,
          tag: null,
          label: "Modello",
          origin: "template",
          entry: prepared.entry.entry,
          files: prepared.sources,
          sourceHash: await sourceHash({
            entry: prepared.entry.entry,
            files: prepared.sources,
            assets: prepared.assetsHash,
          }),
          commitSha: prepared.head.sha,
          publishedAt: at,
          assetsBlob: prepared.assetsHash,
        })
      })
    } catch (error) {
      if (uniqueViolation(error)) fail("CONFLICT", "Esiste già un documento con questa chiave.")
      throw error
    }
    return documentView(await loadDocument(input.key))
  }

  async function readPdf(file: File): Promise<Uint8Array> {
    if (file.size > MAX_UPLOAD_BYTES) fail("PAYLOAD_TOO_LARGE", "Il PDF supera i 20 MB.")
    const bytes = new Uint8Array(await file.arrayBuffer())
    if (bytes.length > MAX_UPLOAD_BYTES) fail("PAYLOAD_TOO_LARGE", "Il PDF supera i 20 MB.")
    if (new TextDecoder().decode(bytes.subarray(0, PDF_MAGIC.length)) !== PDF_MAGIC)
      fail("BAD_REQUEST", "Il file non è un PDF.")
    return bytes
  }

  /** `v2026.11.22`, then `v2026.11.22.2`, … for the same day: the label of a version published without a tag. */
  async function nextLabel(documentKey: string, tx: RegulationsDb | RegulationsTx = db) {
    const stem = `v${todayInItaly(now()).replace(/-/g, ".")}`
    const labels = new Set(
      (await tx.select({ label: versions.label }).from(versions).where(eq(versions.documentKey, documentKey))).map(
        (v) => v.label
      )
    )
    for (let n = 1; ; n++) {
      const label = n === 1 ? stem : `${stem}.${n}`
      if (!labels.has(label)) return label
    }
  }

  async function insertUpload(tx: RegulationsTx, documentKey: string, pdf: Uint8Array) {
    const hash = sha256(pdf)
    await tx
      .insert(blobs)
      .values({ hash, contentType: "application/pdf", content: pdf })
      .onConflictDoUpdate(storedAgain)
    const id = nanoid(16)
    await tx.insert(versions).values({
      id,
      documentKey,
      tag: null,
      label: await nextLabel(documentKey, tx),
      origin: "upload",
      files: {},
      sourceHash: hash,
      publishedAt: now(),
      pdfBlob: hash,
    })
    return id
  }

  /** A private, read-only document from an uploaded PDF. */
  async function uploadDocument(viewer: Viewer, input: { key: string; title: string; file: File }) {
    requirePermission(viewer, P.manage, "Solo Presidente e Segretario caricano documenti.")
    const pdf = await readPdf(input.file)
    // Unique across private and repository documents: the database has every imported one; the manifest adds those
    // not synced yet, when it can be read. An upload never depends on the repository.
    let manifest: Awaited<ReturnType<LegalSource["manifest"]>> | null = null
    try {
      manifest = (await deps.legal?.manifest()) ?? null
    } catch {
      manifest = null
    }
    const replaces = await checkNewKey(input.key, "private", manifest)
    const at = now()
    try {
      await db.transaction(async (tx) => {
        if (replaces) await replaceFailed(tx, input.key)
        await tx.insert(documents).values({
          key: input.key,
          title: input.title,
          dir: "",
          entry: "",
          sources: [],
          outputs: { pdf: `${input.key}.pdf` },
          tagPrefix: `${input.key}-`,
          procedure: null,
          storage: "private",
          origin: "upload",
          template: null,
          status: "active",
          createdAt: at,
          updatedAt: at,
        })
        await insertUpload(tx, input.key, pdf)
      })
    } catch (error) {
      if (uniqueViolation(error)) fail("CONFLICT", "Esiste già un documento con questa chiave.")
      throw error
    }
    return documentView(await loadDocument(input.key))
  }

  /** A new version of an uploaded document: a new upload. */
  async function uploadVersion(viewer: Viewer, input: { documentKey: string; file: File }) {
    requirePermission(viewer, P.manage, "Solo Presidente e Segretario caricano documenti.")
    const document = await loadDocument(input.documentKey)
    if (document.origin !== "upload")
      fail("BAD_REQUEST", "Si carica una nuova versione solo dei documenti caricati come PDF.")
    const pdf = await readPdf(input.file)
    const id = await db.transaction((tx) => insertUpload(tx, document.key, pdf))
    const [version] = await db.select(versionHeadColumns).from(versions).where(eq(versions.id, id))
    return versionSummary(version)
  }

  /**
   * Publishes a private document's draft in the database (procedure `documento`): the version with its sources, the
   * assets of its lineage and the compiled PDF. Nothing leaves the backend. It compiles first, then, as one transaction
   * holding the document's row lock, checks again that the draft isn't superseded, writes the version and the draft's
   * new state, and lets the caller record the publication (`record`), so it either all happens or none of it does.
   */
  async function publishPrivate(
    viewer: Viewer,
    draft: DraftRow,
    files: C.Files,
    record: (tx: RegulationsTx, versionId: string) => Promise<void>
  ): Promise<string> {
    const document = await loadDocument(draft.documentKey)
    if (document.storage !== "private") throw new Error(`${document.key} is not a private document`)
    const assets = (await rootVersion(draft)).assetsBlob
    const id = nanoid(16)
    let pdfBlob: string | null = null
    if (deps.compileVersion && assets) {
      let pdf: Uint8Array | null
      try {
        // The version row doesn't exist yet: this only compiles and stores the PDF blob.
        pdf = await deps.compileVersion({ id, entry: document.entry, files, assets })
      } catch {
        fail("PRECONDITION_FAILED", "Il compilatore non è raggiungibile: riprova tra poco.")
      }
      if (!pdf)
        fail(
          "PRECONDITION_FAILED",
          "Il documento non compila: correggi gli errori dell'anteprima prima di pubblicarlo."
        )
      pdfBlob = sha256(pdf)
      await db
        .insert(blobs)
        .values({ hash: pdfBlob, contentType: "application/pdf", content: pdf })
        .onConflictDoUpdate(storedAgain)
    }
    await db.transaction(async (tx) => {
      // One publication per document at a time: another draft published meanwhile makes this one superseded.
      await tx.select({ key: documents.key }).from(documents).where(eq(documents.key, document.key)).for("update")
      const superseded = await supersededReason(draft, viewer)
      if (superseded) fail("PRECONDITION_FAILED", superseded)
      const at = now()
      await tx.insert(versions).values({
        id,
        documentKey: document.key,
        tag: null,
        label: await nextLabel(document.key, tx),
        origin: "draft",
        entry: document.entry,
        files,
        sourceHash: await sourceHash({ entry: document.entry, files, assets: assets ?? "" }),
        draftId: draft.id,
        publishedAt: at,
        assetsBlob: assets,
        pdfBlob,
      })
      await tx
        .update(drafts)
        .set({ state: "pubblicata", frozenFiles: files, emanatedAt: at, stateChangedAt: at, updatedAt: at })
        .where(eq(drafts.id, draft.id))
      await record(tx, id)
    })
    return id
  }

  return {
    me,
    searchUsers: async (viewer: Viewer, q: string): Promise<C.UserMatch[]> => {
      if (!viewer.can(P.write) && !viewer.can(P.rectify)) fail("FORBIDDEN", "Serve il permesso regulations:write.")
      if (!directory.configured) fail("PRECONDITION_FAILED", "La rubrica degli account non è configurata.")
      return directory.search(q)
    },
    listDocuments: async (viewer: Viewer) => {
      requirePermission(viewer, P.read, "Serve il permesso regulations:read.")
      const rows = await db.select().from(documents).orderBy(asc(documents.key))
      return Promise.all(rows.map(documentView))
    },
    getDocument: async (viewer: Viewer, key: string) => {
      requirePermission(viewer, P.read, "Serve il permesso regulations:read.")
      return documentView(await loadDocument(key))
    },
    syncDocuments,
    refreshAssets,
    listTemplates,
    createPrivateDocument,
    uploadDocument,
    uploadVersion,
    listVersions: async (viewer: Viewer, documentKey: string) => {
      requirePermission(viewer, P.read, "Serve il permesso regulations:read.")
      const rows = await db
        .select(versionHeadColumns)
        .from(versions)
        .where(eq(versions.documentKey, documentKey))
        .orderBy(desc(versions.publishedAt))
      return Promise.all(rows.map(versionSummary))
    },
    versionPdf,
    createDraft,
    listDrafts,
    countDrafts,
    getDraft,
    revealDraft,
    renameDraft,
    deleteDraft,
    draftFiles,
    transition,
    listAssignments,
    setAssignment,
    removeAssignment,
    collabTicket,
    compileStatus,
    compilePdf,
    listSnapshots,
    getSnapshot,
    createSnapshot,
    restoreSnapshot,
    listComments,
    createComment,
    replyComment,
    resolveComment: (viewer: Viewer, id: string) => setResolved(viewer, id, true),
    reopenComment: (viewer: Viewer, id: string) => setResolved(viewer, id, false),
    deleteComment,
    previewMerge,
    applyMerge,
    listDeleghe,
    createDelega,
    revokeDelega,
    // For the procedure modules (diff, emanation).
    internal: {
      access,
      loadDraft,
      loadDocument,
      currentFiles,
      rootVersion,
      rectifyRight,
      draftView,
      emanationOf,
      supersededReason,
      procedureFor,
      prepareDocument,
      publishPrivate,
      storeAssets,
      documentView,
    },
  }
}

export type RegulationsService = ReturnType<typeof createRegulationsService>
