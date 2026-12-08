import { TRPCError } from "@trpc/server"
import { and, asc, eq, isNull, max, sql } from "drizzle-orm"
import z from "zod"
import { audit } from "@/audit/option"
import { persons } from "@/db/schema/people"
import type { AcknowledgementIcon } from "@/db/schema/web/acknowledgements"
import { authorOf, createdByColumns, modifiedByColumns } from "@/idp/author"
import { dashboard } from "@/idp/policies"
import { policy } from "@/trpc"
import {
  auditOrder,
  CREDITS,
  creditColumns,
  fullName,
  legacyCreditColumns,
  nextCreditPosition,
  PROJECTS,
  SECTIONS,
  saveOrder,
  type Tx,
  writeAcknowledgements,
} from "./acknowledgements-store"

const idSchema = z.int32().positive()
const idsSchema = z
  .array(idSchema)
  .min(1)
  .refine((ids) => new Set(ids).size === ids.length, "Duplicate ids")
const titleSchema = z.string().trim().min(1).max(80)
const titleEnSchema = z.string().trim().max(80)
export const legacyIconSchema = z.enum(["settings", "palette", "code", "smile", "users", "megaphone"])
export function legacyIcon(icon: AcknowledgementIcon): z.infer<typeof legacyIconSchema> {
  const fallbacks = {
    settings: "settings",
    palette: "palette",
    code: "code",
    smile: "smile",
    users: "users",
    megaphone: "megaphone",
    server: "settings",
    shield: "settings",
    book: "code",
    camera: "palette",
    heart: "smile",
    star: "smile",
  } as const satisfies Record<AcknowledgementIcon, z.infer<typeof legacyIconSchema>>
  return fallbacks[icon]
}
const displayNameSchema = z.string().trim().min(1)
const manualNameSchema = displayNameSchema.max(120)
const detailSchema = z.string().trim().max(80).nullish()
const listSchema = z.discriminatedUnion("section", [
  z.object({ section: z.literal("website"), groupId: idSchema }),
  z.object({ section: z.literal("projects") }),
])
type List = z.infer<typeof listSchema>
type CreditRow = Pick<typeof CREDITS.$inferSelect, keyof typeof legacyCreditColumns>
type Project = Pick<typeof PROJECTS.$inferSelect, "id" | "name" | "nameEn" | "legacyKind">

const groupColumns = {
  id: SECTIONS.id,
  title: SECTIONS.name,
  titleEn: SECTIONS.nameEn,
  icon: SECTIONS.icon,
  position: SECTIONS.position,
}
const projectColumns = {
  id: PROJECTS.id,
  name: PROJECTS.name,
  nameEn: PROJECTS.nameEn,
  legacyKind: PROJECTS.legacyKind,
}
const flatList = sql`(${PROJECTS.legacyKind} is distinct from 'website' or ${CREDITS.sectionId} is null)`
const groupTarget = ({ id, title }: { id: number; title: string }) => ({
  type: "web.acknowledgementGroup",
  id,
  label: title,
})
const creditTarget = ({ id, name }: { id: number; name: string }) => ({ type: "web.acknowledgement", id, label: name })
const flatOrderTarget = { type: "web.acknowledgements", id: "projects", label: "Projects acknowledgements order" }

const websiteFilter = eq(PROJECTS.legacyKind, "website")
async function findGroup(tx: Tx, id: number) {
  const [group] = await tx
    .select({ ...groupColumns, projectId: SECTIONS.projectId })
    .from(SECTIONS)
    .innerJoin(PROJECTS, eq(SECTIONS.projectId, PROJECTS.id))
    .where(and(eq(SECTIONS.id, id), websiteFilter))
  return group
}

const readGroups = (tx: Tx) =>
  tx
    .select(groupColumns)
    .from(SECTIONS)
    .innerJoin(PROJECTS, eq(SECTIONS.projectId, PROJECTS.id))
    .where(websiteFilter)
    .orderBy(asc(SECTIONS.position), asc(SECTIONS.id))

async function insertProject(tx: Tx, values: Omit<typeof PROJECTS.$inferInsert, "position">) {
  const [{ last }] = await tx.select({ last: max(PROJECTS.position) }).from(PROJECTS)
  const [project] = await tx
    .insert(PROJECTS)
    .values({ ...values, position: last === null ? 0 : last + 1 })
    .returning(projectColumns)
  return project
}

async function findOrCreateProject(
  tx: Tx,
  kind: "website" | "unnamed" | null,
  name: string,
  nameEn: string | null | undefined,
  author: ReturnType<typeof authorOf>
) {
  const [existing] = await tx
    .select(projectColumns)
    .from(PROJECTS)
    .where(kind ? eq(PROJECTS.legacyKind, kind) : and(isNull(PROJECTS.legacyKind), eq(PROJECTS.name, name)))
    .orderBy(asc(PROJECTS.position), asc(PROJECTS.id))
    .limit(1)
  return existing ?? insertProject(tx, { name, nameEn: nameEn ?? "", legacyKind: kind, ...createdByColumns(author) })
}

/** Only credits created through the new API use the shared English name. */
export function legacyProjectDetailEn(override: string | null, project: Pick<Project, "legacyKind" | "nameEn">) {
  return (override ?? (project.legacyKind === "unnamed" ? "" : project.nameEn)) || null
}

function legacyCredit(credit: CreditRow, project: Project) {
  const groupId = project.legacyKind === "website" ? credit.sectionId : null
  return {
    id: credit.id,
    section: groupId === null ? ("projects" as const) : ("website" as const),
    groupId,
    name: credit.name,
    detail: groupId !== null ? credit.tag : project.legacyKind === "unnamed" ? null : project.name,
    detailEn: groupId !== null ? credit.tagEn : legacyProjectDetailEn(credit.legacyDetailEn, project),
    position: groupId === null ? (credit.legacyPosition ?? credit.position) : credit.position,
  }
}

async function readCredit(tx: Tx, id: number) {
  const [row] = await tx
    .select({
      credit: legacyCreditColumns,
      project: projectColumns,
      firstName: persons.firstName,
      lastName: persons.lastName,
    })
    .from(CREDITS)
    .innerJoin(PROJECTS, eq(CREDITS.projectId, PROJECTS.id))
    .leftJoin(persons, eq(CREDITS.personId, persons.id))
    .where(eq(CREDITS.id, id))
    .for("update", { of: CREDITS })
  if (!row) return null
  const name =
    row.firstName === null || row.lastName === null
      ? row.credit.name
      : fullName({ firstName: row.firstName, lastName: row.lastName })
  return { ...row, name }
}

const readList = (tx: Tx, list: List) =>
  tx
    .select({
      id: CREDITS.id,
      name: CREDITS.name,
      projectId: CREDITS.projectId,
      sectionId: CREDITS.sectionId,
      position: CREDITS.position,
      legacyPosition: CREDITS.legacyPosition,
    })
    .from(CREDITS)
    .innerJoin(PROJECTS, eq(CREDITS.projectId, PROJECTS.id))
    .leftJoin(SECTIONS, eq(CREDITS.sectionId, SECTIONS.id))
    .where(list.section === "website" ? and(websiteFilter, eq(CREDITS.sectionId, list.groupId)) : flatList)
    .orderBy(
      ...(list.section === "projects"
        ? [
            asc(CREDITS.legacyPosition),
            asc(PROJECTS.position),
            asc(PROJECTS.id),
            sql`${SECTIONS.position} asc nulls first`,
            asc(SECTIONS.id),
          ]
        : []),
      asc(CREDITS.position),
      asc(CREDITS.id)
    )

/** Freeze the visible flat order before a legacy append or move. Called under the acknowledgements write lock. */
async function rankFlatCredits(tx: Tx) {
  const rows = await readList(tx, { section: "projects" })
  let next = 0
  for (const row of rows) {
    if (row.legacyPosition === null) {
      await tx.update(CREDITS).set({ legacyPosition: next }).where(eq(CREDITS.id, row.id))
      next++
    } else {
      next = row.legacyPosition + 1
    }
  }
  return next
}

/** Temporary compatibility for already-deployed dashboard clients. All writes use the canonical project tables. */
export const legacyAcknowledgementMutations = {
  createGroup: policy(dashboard("web:content:write"))
    .meta(audit.full({ fields: ["icon"] }))
    .input(z.object({ title: titleSchema, titleEn: titleEnSchema.default(""), icon: legacyIconSchema }))
    .mutation(async ({ input, ctx }) => {
      const row = await writeAcknowledgements(async (tx) => {
        const author = authorOf(ctx.actor)
        const project = await findOrCreateProject(tx, "website", "Redesign Sito Web", "Website redesign", author)
        const [{ last }] = await tx
          .select({ last: max(SECTIONS.position) })
          .from(SECTIONS)
          .where(eq(SECTIONS.projectId, project.id))
        const [row] = await tx
          .insert(SECTIONS)
          .values({
            projectId: project.id,
            name: input.title,
            nameEn: input.titleEn,
            icon: input.icon,
            position: last === null ? 0 : last + 1,
            ...createdByColumns(author),
          })
          .returning(groupColumns)
        return row
      })
      ctx.audit.set({ target: groupTarget(row), after: row })
      return { ...row, icon: legacyIcon(row.icon) }
    }),
  updateGroup: policy(dashboard("web:content:write"))
    .meta(audit.full({ fields: ["id", "icon"] }))
    .input(
      z.object({
        id: idSchema,
        title: titleSchema.optional(),
        titleEn: titleEnSchema.optional(),
        icon: legacyIconSchema.optional(),
      })
    )
    .mutation(async ({ input, ctx }) => {
      const { id, title, titleEn, icon } = input
      const result = await writeAcknowledgements(async (tx) => {
        const before = await findGroup(tx, id)
        if (!before) return null
        const [row] = await tx
          .update(SECTIONS)
          .set({
            name: title,
            nameEn: titleEn,
            icon: icon === legacyIcon(before.icon) ? undefined : icon,
            ...modifiedByColumns(authorOf(ctx.actor)),
          })
          .where(eq(SECTIONS.id, id))
          .returning(groupColumns)
        return { before, row }
      })
      if (!result) return { error: "NOT_FOUND" as const }
      ctx.audit.set({ target: groupTarget(result.row), before: result.before, after: result.row })
      return { ...result.row, icon: legacyIcon(result.row.icon) }
    }),
  deleteGroup: policy(dashboard("web:content:write"))
    .meta(audit.full({ fields: ["id"] }))
    .input(z.object({ id: idSchema }))
    .mutation(async ({ input, ctx }) => {
      const result = await writeAcknowledgements(async (tx) => {
        const group = await findGroup(tx, input.id)
        if (!group) return null
        const entries = await tx.delete(CREDITS).where(eq(CREDITS.sectionId, group.id)).returning(creditColumns)
        await tx.delete(SECTIONS).where(eq(SECTIONS.id, group.id))
        return { ...group, entries: entries.sort((a, b) => a.position - b.position || a.id - b.id) }
      })
      if (!result) return { error: "NOT_FOUND" as const }
      ctx.audit.set({ target: groupTarget(result), before: result })
      return { error: null }
    }),
  reorderGroups: policy(dashboard("web:content:write"))
    .meta(audit.full({ fields: [] }))
    .input(z.object({ ids: idsSchema }))
    .mutation(async ({ input, ctx, path }) => {
      const result = await writeAcknowledgements(async (tx) => {
        const before = await readGroups(tx)
        if (
          !(await saveOrder(input.ids, before, (id, position) =>
            tx.update(SECTIONS).set({ position }).where(eq(SECTIONS.id, id))
          ))
        )
          return null
        return { before, after: await readGroups(tx) }
      })
      if (!result) return { error: "INVALID_ORDER" as const }
      auditOrder(
        ctx.audit,
        path.replace(/reorderGroups$/, "updateGroup"),
        { type: "web.acknowledgementGroups", id: "order", label: "Acknowledgement groups order" },
        groupTarget,
        result
      )
      return { error: null }
    }),
  createEntry: policy(dashboard("web:content:write"))
    .meta(audit.full({ fields: ["list.section", "list.groupId"] }))
    .input(z.object({ list: listSchema, name: manualNameSchema, detail: detailSchema, detailEn: detailSchema }))
    .mutation(async ({ input, ctx }) => {
      const { list, name, detail, detailEn } = input
      const row = await writeAcknowledgements(async (tx) => {
        const author = authorOf(ctx.actor)
        const group = list.section === "website" ? await findGroup(tx, list.groupId) : undefined
        if (list.section === "website" && !group) return null
        const project = group
          ? { id: group.projectId, name: "", nameEn: "", legacyKind: "website" as const }
          : await findOrCreateProject(
              tx,
              detail ? null : "unnamed",
              detail || "Altri progetti",
              detailEn ?? (detail ? undefined : "Other projects"),
              author
            )
        const scope = { projectId: project.id, sectionId: group?.id ?? null }
        const [credit] = await tx
          .insert(CREDITS)
          .values({
            ...scope,
            name,
            tag: group ? detail || null : null,
            tagEn: group ? detailEn || null : null,
            legacyDetailEn: group ? null : (detailEn ?? ""),
            legacyPosition: group ? null : await rankFlatCredits(tx),
            position: await nextCreditPosition(tx, scope),
            ...createdByColumns(author),
          })
          .returning(legacyCreditColumns)
        return legacyCredit(credit, project)
      })
      if (!row) return { error: "GROUP_NOT_FOUND" as const }
      ctx.audit.set({ target: creditTarget(row), after: row })
      return row
    }),
  updateEntry: policy(dashboard("web:content:write"))
    .meta(audit.full({ fields: ["id"] }))
    .input(z.object({ id: idSchema, name: displayNameSchema.optional(), detail: detailSchema, detailEn: detailSchema }))
    .mutation(async ({ input, ctx }) => {
      const { id, name, detail, detailEn } = input
      const result = await writeAcknowledgements(async (tx) => {
        const current = await readCredit(tx, id)
        if (!current) return null
        const { credit: previous, project: originalProject } = current
        const before = legacyCredit({ ...previous, name: current.name }, originalProject)
        const renamed = name !== undefined && name !== current.name
        if (renamed && !manualNameSchema.safeParse(name).success)
          throw new TRPCError({ code: "BAD_REQUEST", message: "A typed name must have at most 120 characters." })
        const author = authorOf(ctx.actor)
        let project = originalProject
        const label = detail || null
        const moved = before.section === "projects" && detail !== undefined && label !== before.detail
        const legacyDetailEn = detailEn === undefined ? before.detailEn : detailEn
        if (moved) {
          if (previous.legacyPosition === null) await rankFlatCredits(tx)
          project = await findOrCreateProject(
            tx,
            label ? null : "unnamed",
            label || "Altri progetti",
            legacyDetailEn,
            author
          )
        }
        const scope = { projectId: project.id, sectionId: null }
        const [credit] = await tx
          .update(CREDITS)
          .set({
            ...(previous.projectId !== project.id ? { ...scope, position: await nextCreditPosition(tx, scope) } : {}),
            ...(renamed ? { name, personId: null } : {}),
            ...(before.section === "website" && detail !== undefined ? { tag: detail || null } : {}),
            ...(before.section === "website" && detailEn !== undefined ? { tagEn: detailEn || null } : {}),
            ...(before.section === "projects" && (detailEn !== undefined || moved)
              ? { legacyDetailEn: legacyDetailEn ?? "" }
              : {}),
            ...modifiedByColumns(author),
          })
          .where(eq(CREDITS.id, id))
          .returning(legacyCreditColumns)
        return {
          before: previous,
          after: credit,
          row: legacyCredit({ ...credit, name: name ?? current.name }, project),
        }
      })
      if (!result) return { error: "NOT_FOUND" as const }
      ctx.audit.set({ target: creditTarget(result.row), before: result.before, after: result.after })
      return result.row
    }),
  deleteEntry: policy(dashboard("web:content:write"))
    .meta(audit.full({ fields: ["id"] }))
    .input(z.object({ id: idSchema }))
    .mutation(async ({ input, ctx }) => {
      const row = await writeAcknowledgements(async (tx) => {
        const current = await readCredit(tx, input.id)
        if (!current) return null
        const [credit] = await tx.delete(CREDITS).where(eq(CREDITS.id, input.id)).returning(legacyCreditColumns)
        return legacyCredit({ ...credit, name: current.name }, current.project)
      })
      if (!row) return { error: "NOT_FOUND" as const }
      ctx.audit.set({ target: creditTarget(row), before: row })
      return { error: null }
    }),
  reorderEntries: policy(dashboard("web:content:write"))
    .meta(audit.full({ fields: ["list.section", "list.groupId"] }))
    .input(z.object({ list: listSchema, ids: idsSchema }))
    .mutation(async ({ input, ctx, path }) => {
      const { list, ids } = input
      const result = await writeAcknowledgements(async (tx) => {
        const group = list.section === "website" ? await findGroup(tx, list.groupId) : undefined
        if (list.section === "website" && !group) return null
        const before = await readList(tx, list)
        const localPositions = new Map<string, number>()
        const saved = await saveOrder(ids, before, (id, position, row) => {
          const key = `${row.projectId}:${row.sectionId}`
          const local = localPositions.get(key) ?? 0
          localPositions.set(key, local + 1)
          return tx
            .update(CREDITS)
            .set({
              position: local,
              ...(list.section === "projects" ? { legacyPosition: position } : {}),
            })
            .where(eq(CREDITS.id, id))
        })
        return saved ? { before, after: await readList(tx, list), group } : null
      })
      if (!result) return { error: "INVALID_ORDER" as const }
      auditOrder(
        ctx.audit,
        path.replace(/reorderEntries$/, "updateEntry"),
        result.group ? groupTarget(result.group) : flatOrderTarget,
        creditTarget,
        result
      )
      return { error: null }
    }),
}
