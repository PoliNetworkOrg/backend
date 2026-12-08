import { and, eq, isNull, max, type SQL } from "drizzle-orm"
import type { AuditRecorder, AuditTarget } from "@/audit"
import { DB, SCHEMA } from "@/db"
import { lockAcknowledgements } from "@/db/acknowledgements-lock"

export const PROJECTS = SCHEMA.WEB.acknowledgementProjects
export const SECTIONS = SCHEMA.WEB.acknowledgementSections
export const CREDITS = SCHEMA.WEB.acknowledgementCredits

export const projectColumns = {
  id: PROJECTS.id,
  name: PROJECTS.name,
  nameEn: PROJECTS.nameEn,
  url: PROJECTS.url,
  position: PROJECTS.position,
}
export const sectionColumns = {
  id: SECTIONS.id,
  projectId: SECTIONS.projectId,
  name: SECTIONS.name,
  nameEn: SECTIONS.nameEn,
  icon: SECTIONS.icon,
  position: SECTIONS.position,
}
export const creditColumns = {
  id: CREDITS.id,
  projectId: CREDITS.projectId,
  sectionId: CREDITS.sectionId,
  personId: CREDITS.personId,
  name: CREDITS.name,
  tag: CREDITS.tag,
  tagEn: CREDITS.tagEn,
  position: CREDITS.position,
}

/** Kept separately from the canonical shape so only the legacy API sees it. */
export const legacyCreditColumns = {
  ...creditColumns,
  legacyDetailEn: CREDITS.legacyDetailEn,
  legacyPosition: CREDITS.legacyPosition,
}

export type Tx = Parameters<Parameters<typeof DB.transaction>[0]>[0]
export type Reader = Pick<Tx, "select">

export const fullName = (person: { firstName: string; lastName: string }) =>
  `${person.firstName} ${person.lastName}`.trim()

/** A list of people: a section's, or the people directly under a project. */
export type List = { projectId: number; sectionId: number | null }
export const inList = ({ projectId, sectionId }: List): SQL | undefined =>
  and(
    eq(CREDITS.projectId, projectId),
    sectionId === null ? isNull(CREDITS.sectionId) : eq(CREDITS.sectionId, sectionId)
  )

/**
 * Acknowledgements are a small editorial dataset. One transaction lock serialises the old and new dashboards,
 * including changes spanning multiple projects and the legacy flat list.
 */
export function writeAcknowledgements<T>(write: (tx: Tx) => Promise<T>) {
  return DB.transaction(async (tx) => {
    await lockAcknowledgements(tx)
    return write(tx)
  })
}

export async function projectExists(tx: Reader, projectId: number) {
  const [row] = await tx.select({ id: PROJECTS.id }).from(PROJECTS).where(eq(PROJECTS.id, projectId))
  return !!row
}

/** Whether the section exists in that project. */
export async function sectionIn(tx: Reader, projectId: number, sectionId: number) {
  const [row] = await tx
    .select({ id: SECTIONS.id })
    .from(SECTIONS)
    .where(and(eq(SECTIONS.id, sectionId), eq(SECTIONS.projectId, projectId)))
  return !!row
}

/** The position after the last person of a list. */
export async function nextCreditPosition(tx: Reader, list: List) {
  const [{ last }] = await tx
    .select({ last: max(CREDITS.position) })
    .from(CREDITS)
    .where(inList(list))
  return last === null ? 0 : last + 1
}

/** Saves `ids` as the order of `rows`, which must list the same ids. Returns false when they differ. */
export async function saveOrder<T extends { id: number }>(
  ids: number[],
  rows: T[],
  update: (id: number, position: number, row: T) => Promise<unknown>
) {
  if (ids.length !== rows.length || new Set(ids).size !== rows.length) return false
  const byId = new Map(rows.map((row) => [row.id, row]))
  const ordered = ids.map((id) => byId.get(id)).filter((row): row is T => row !== undefined)
  if (ordered.length !== rows.length) return false
  for (const [position, row] of ordered.entries()) await update(row.id, position, row)
  return true
}

type OrderedRow = { id: number; position: number; legacyPosition?: number | null }

/** Record changed rows after commit, using the same action and target as their single-row update. */
export function auditOrder<T extends OrderedRow>(
  audit: AuditRecorder,
  action: string,
  listTarget: AuditTarget,
  rowTarget: (row: T) => AuditTarget,
  { before, after }: { before: T[]; after: T[] }
) {
  const priorById = new Map(before.map((row) => [row.id, row]))
  const changed = after.filter((row) => {
    const prior = priorById.get(row.id)
    return prior?.position !== row.position || prior?.legacyPosition !== row.legacyPosition
  })
  if (!changed.length) {
    audit.skip()
    return
  }
  for (const row of changed) audit.add({ action, target: rowTarget(row) })
  audit.set({
    target: listTarget,
    before: { rows: before, total: before.length },
    after: { rows: after, total: after.length, changed: changed.length },
  })
}
