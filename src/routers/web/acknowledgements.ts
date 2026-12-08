import { TRPCError } from "@trpc/server"
import { asc, eq, max } from "drizzle-orm"
import z from "zod"
import { audit } from "@/audit/option"
import { DB } from "@/db"
import { acknowledgementIcons } from "@/db/schema/web/acknowledgements"
import { authorOf, createdByColumns, modifiedByColumns } from "@/idp/author"
import { dashboard, publicData } from "@/idp/policies"
import { createTRPCRouter, policy } from "@/trpc"
import {
  auditOrder,
  CREDITS,
  creditColumns,
  inList,
  nextCreditPosition,
  PROJECTS,
  projectColumns,
  projectExists,
  SECTIONS,
  saveOrder,
  sectionColumns,
  sectionIn,
  writeAcknowledgements,
} from "./acknowledgements-store"

/**
 * The website's acknowledgements page (`/ringraziamenti`): projects, their sections and the people credited in them.
 * The website and the dashboard read it with `list`.
 */

const idSchema = z.int32().positive() // The id columns are PostgreSQL integers.
const orderSchema = z
  .array(idSchema)
  .min(1)
  .refine((ids) => new Set(ids).size === ids.length, "Duplicate ids")
const nameSchema = z.string().trim().min(1).max(80)
/** A name in English; empty until translated. */
const nameEnSchema = z.string().trim().max(80)
const iconSchema = z.enum(acknowledgementIcons)
const siteUrl = new URL("https://acknowledgements.invalid")
/** A link on the website: a page of the site (`/progetti/...`) or an http(s) address. Empty means none. */
const urlSchema = z
  .string()
  .trim()
  .max(500)
  .refine((value) => {
    if (value === "") return true
    if (value.startsWith("/")) {
      // URL parsing removes tabs and line breaks and treats backslashes like slashes in HTTPS URLs.
      const path = value.replace(/[\t\r\n]/g, "")
      return /^\/(?![/\\])/.test(path) && URL.parse(value, siteUrl)?.origin === siteUrl.origin
    }
    return /^https?:\/\//i.test(value) && URL.canParse(value)
  }, "A page of the site (/...) or an http(s) address")
  .nullish()
const personNameSchema = z.string().trim().min(1).max(120)
/** The small label under the name ("Main designer"). Empty means none. */
const tagLimit = 80
const tagSchema = z.string().trim().max(tagLimit).nullish()

function updatedTag(value: string | null | undefined, previous: string | null) {
  // Migrated notes can exceed the current limit. Keep their original text when resubmitted unchanged.
  if (value === previous) return previous
  const tag = value?.trim()
  if (tag && tag.length > tagLimit)
    throw new TRPCError({ code: "BAD_REQUEST", message: `Tags must be at most ${tagLimit} characters` })
  return tag || null
}

/** A credited person: the name and the optional tag under it. */
const creditSchema = z.object({
  id: z.number(),
  name: z.string(),
  tag: z.string().nullable(),
  tagEn: z.string().nullable(),
})
const sectionSchema = z.object({
  id: z.number(),
  name: z.string(),
  nameEn: z.string(),
  icon: iconSchema,
  credits: z.array(creditSchema),
})
/** `credits` are the people listed directly under the project, outside its sections. */
const projectSchema = z.object({
  id: z.number(),
  name: z.string(),
  nameEn: z.string(),
  url: z.string().nullable(),
  sections: z.array(sectionSchema),
  credits: z.array(creditSchema),
})

/** Every project, section and person in display order, read from one snapshot. */
async function readAll() {
  return DB.transaction(
    async (tx) => {
      const projects = await tx.select(projectColumns).from(PROJECTS).orderBy(asc(PROJECTS.position), asc(PROJECTS.id))
      const sections = await tx.select(sectionColumns).from(SECTIONS).orderBy(asc(SECTIONS.position), asc(SECTIONS.id))
      const credits = await tx.select(creditColumns).from(CREDITS).orderBy(asc(CREDITS.position), asc(CREDITS.id))
      const credit = ({ id, name, tag, tagEn }: (typeof credits)[number]) => ({ id, name, tag, tagEn })
      return projects.map(({ id, name, nameEn, url }) => ({
        id,
        name,
        nameEn,
        url,
        sections: sections
          .filter((section) => section.projectId === id)
          .map((section) => ({
            id: section.id,
            name: section.name,
            nameEn: section.nameEn,
            icon: section.icon,
            credits: credits.filter((row) => row.sectionId === section.id).map(credit),
          })),
        credits: credits.filter((row) => row.projectId === id && row.sectionId === null).map(credit),
      }))
    },
    { isolationLevel: "repeatable read", accessMode: "read only" }
  )
}

const projectTarget = (row: { id: number; name?: string }) => ({
  type: "web.acknowledgementProject",
  id: row.id,
  label: row.name,
})
const sectionTarget = (row: { id: number; name?: string }) => ({
  type: "web.acknowledgementSection",
  id: row.id,
  label: row.name,
})
const creditTarget = (row: { id: number; name?: string }) => ({
  type: "web.acknowledgementCredit",
  id: row.id,
  label: row.name,
})

const projectInput = z.object({ name: nameSchema, nameEn: nameEnSchema.default(""), url: urlSchema })
const sectionInput = z.object({
  projectId: idSchema,
  name: nameSchema,
  nameEn: nameEnSchema.default(""),
  icon: iconSchema,
})
const creditInput = z.object({
  projectId: idSchema,
  sectionId: idSchema.nullable().default(null),
  name: personNameSchema,
  tag: tagSchema,
  tagEn: tagSchema,
})

// Audit states are set once a transaction has committed, and only for calls that changed something.
export default createTRPCRouter({
  /** The page in display order: projects, each with its sections and people. */
  list: policy(publicData)
    .output(z.object({ projects: z.array(projectSchema) }))
    .query(async () => ({ projects: await readAll() })),

  projects: createTRPCRouter({
    /** Adds a project at the end of the page. */
    create: policy(dashboard("web:content:write"))
      .meta(audit.full({ fields: [] }))
      .input(projectInput)
      .mutation(async ({ input, ctx }) => {
        const row = await writeAcknowledgements(async (tx) => {
          const [{ last }] = await tx.select({ last: max(PROJECTS.position) }).from(PROJECTS)
          const [row] = await tx
            .insert(PROJECTS)
            .values({
              name: input.name,
              nameEn: input.nameEn,
              url: input.url || null,
              position: last === null ? 0 : last + 1,
              ...createdByColumns(authorOf(ctx.actor)),
            })
            .returning(projectColumns)
          return row
        })
        ctx.audit.set({ target: projectTarget(row), after: row })
        return row
      }),

    /** Changes the name, the English name (only when sent) or the link (empty removes it). */
    update: policy(dashboard("web:content:write"))
      .meta(audit.full({ fields: ["id"] }))
      .input(z.object({ id: idSchema, name: nameSchema.optional(), nameEn: nameEnSchema.optional(), url: urlSchema }))
      .mutation(async ({ input, ctx }) => {
        const { id, name, nameEn, url } = input
        const result = await writeAcknowledgements(async (tx) => {
          const [before] = await tx.select(projectColumns).from(PROJECTS).where(eq(PROJECTS.id, id)).for("update")
          if (!before) return { error: "NOT_FOUND" as const }
          const [row] = await tx
            .update(PROJECTS)
            .set({
              ...(name !== undefined ? { name } : {}),
              ...(nameEn !== undefined ? { nameEn } : {}),
              ...(url !== undefined ? { url: url || null } : {}),
              ...modifiedByColumns(authorOf(ctx.actor)),
            })
            .where(eq(PROJECTS.id, id))
            .returning(projectColumns)
          return { before, row }
        })
        if (result.error) return { error: result.error }
        ctx.audit.set({ target: projectTarget(result.row), before: result.before, after: result.row })
        return result.row
      }),

    /** Deletes the project with its sections and people. */
    delete: policy(dashboard("web:content:write"))
      .meta(audit.full({ fields: ["id"] }))
      .input(z.object({ id: idSchema }))
      .mutation(async ({ input, ctx }) => {
        const deleted = await writeAcknowledgements(async (tx) => {
          if (!(await projectExists(tx, input.id))) return null
          const sections = await tx
            .select(sectionColumns)
            .from(SECTIONS)
            .where(eq(SECTIONS.projectId, input.id))
            .orderBy(asc(SECTIONS.position), asc(SECTIONS.id))
          const credits = await tx.delete(CREDITS).where(eq(CREDITS.projectId, input.id)).returning(creditColumns)
          credits.sort((a, b) => a.position - b.position || a.id - b.id)
          // Its sections go with it (on delete cascade).
          const [project] = await tx.delete(PROJECTS).where(eq(PROJECTS.id, input.id)).returning(projectColumns)
          return { project, sections, credits }
        })
        if (!deleted?.project) return { error: "NOT_FOUND" as const }
        ctx.audit.set({
          target: projectTarget(deleted.project),
          before: { ...deleted.project, sections: deleted.sections, credits: deleted.credits },
        })
        return { error: null }
      }),

    /** Saves the order of every project: `ids` must list each of them once. */
    reorder: policy(dashboard("web:content:write"))
      .meta(audit.full({ fields: [] }))
      .input(z.object({ ids: orderSchema }))
      .mutation(async ({ input, ctx, path }) => {
        const author = modifiedByColumns(authorOf(ctx.actor))
        const result = await writeAcknowledgements(async (tx) => {
          const order = () =>
            tx
              .select({ id: PROJECTS.id, name: PROJECTS.name, position: PROJECTS.position })
              .from(PROJECTS)
              .orderBy(asc(PROJECTS.position), asc(PROJECTS.id))
          const before = await order()
          const saved = await saveOrder(input.ids, before, (id, position) =>
            tx
              .update(PROJECTS)
              .set({ position, ...author })
              .where(eq(PROJECTS.id, id))
          )
          if (!saved) return { error: "INVALID_ORDER" as const }
          return { before, after: await order() }
        })
        if (result.error) return { error: result.error }
        auditOrder(
          ctx.audit,
          path.replace(/reorder$/, "update"),
          { type: "web.acknowledgementProjects", id: "order", label: "Acknowledgement projects order" },
          projectTarget,
          result
        )
        return { error: null }
      }),
  }),

  sections: createTRPCRouter({
    /** Adds a section at the end of a project. */
    create: policy(dashboard("web:content:write"))
      .meta(audit.full({ fields: ["projectId", "icon"] }))
      .input(sectionInput)
      .mutation(async ({ input, ctx }) => {
        const result = await writeAcknowledgements(async (tx) => {
          if (!(await projectExists(tx, input.projectId))) return { error: "PROJECT_NOT_FOUND" as const }
          const [{ last }] = await tx
            .select({ last: max(SECTIONS.position) })
            .from(SECTIONS)
            .where(eq(SECTIONS.projectId, input.projectId))
          const [row] = await tx
            .insert(SECTIONS)
            .values({
              ...input,
              position: last === null ? 0 : last + 1,
              ...createdByColumns(authorOf(ctx.actor)),
            })
            .returning(sectionColumns)
          return { row }
        })
        if (result.error) return { error: result.error }
        ctx.audit.set({ target: sectionTarget(result.row), after: result.row })
        return result.row
      }),

    update: policy(dashboard("web:content:write"))
      .meta(audit.full({ fields: ["id", "icon"] }))
      .input(
        z.object({
          id: idSchema,
          name: nameSchema.optional(),
          nameEn: nameEnSchema.optional(),
          icon: iconSchema.optional(),
        })
      )
      .mutation(async ({ input, ctx }) => {
        const { id, ...fields } = input
        const result = await writeAcknowledgements(async (tx) => {
          const [before] = await tx.select(sectionColumns).from(SECTIONS).where(eq(SECTIONS.id, id)).for("update")
          if (!before) return { error: "NOT_FOUND" as const }
          const [row] = await tx
            .update(SECTIONS)
            .set({ ...fields, ...modifiedByColumns(authorOf(ctx.actor)) })
            .where(eq(SECTIONS.id, id))
            .returning(sectionColumns)
          return { before, row }
        })
        if (result.error) return { error: result.error }
        ctx.audit.set({ target: sectionTarget(result.row), before: result.before, after: result.row })
        return result.row
      }),

    /** Deletes the section with its people. */
    delete: policy(dashboard("web:content:write"))
      .meta(audit.full({ fields: ["id"] }))
      .input(z.object({ id: idSchema }))
      .mutation(async ({ input, ctx }) => {
        const deleted = await writeAcknowledgements(async (tx) => {
          const [section] = await tx.select(sectionColumns).from(SECTIONS).where(eq(SECTIONS.id, input.id))
          if (!section || !(await projectExists(tx, section.projectId))) return null
          const credits = await tx.delete(CREDITS).where(eq(CREDITS.sectionId, input.id)).returning(creditColumns)
          const [row] = await tx.delete(SECTIONS).where(eq(SECTIONS.id, input.id)).returning(sectionColumns)
          return row ? { section: row, credits: credits.sort((a, b) => a.position - b.position || a.id - b.id) } : null
        })
        if (!deleted) return { error: "NOT_FOUND" as const }
        ctx.audit.set({
          target: sectionTarget(deleted.section),
          before: { ...deleted.section, credits: deleted.credits },
        })
        return { error: null }
      }),

    /** Saves the order of a project's sections: `ids` must list each of them once. */
    reorder: policy(dashboard("web:content:write"))
      .meta(audit.full({ fields: ["projectId"] }))
      .input(z.object({ projectId: idSchema, ids: orderSchema }))
      .mutation(async ({ input, ctx, path }) => {
        const author = modifiedByColumns(authorOf(ctx.actor))
        const result = await writeAcknowledgements(async (tx) => {
          const [project] = await tx
            .select({ id: PROJECTS.id, name: PROJECTS.name })
            .from(PROJECTS)
            .where(eq(PROJECTS.id, input.projectId))
            .for("update")
          if (!project) return { error: "INVALID_ORDER" as const }
          const order = () =>
            tx
              .select({ id: SECTIONS.id, name: SECTIONS.name, position: SECTIONS.position })
              .from(SECTIONS)
              .where(eq(SECTIONS.projectId, input.projectId))
              .orderBy(asc(SECTIONS.position), asc(SECTIONS.id))
          const before = await order()
          const saved = await saveOrder(input.ids, before, (id, position) =>
            tx
              .update(SECTIONS)
              .set({ position, ...author })
              .where(eq(SECTIONS.id, id))
          )
          if (!saved) return { error: "INVALID_ORDER" as const }
          return { project, before, after: await order() }
        })
        if (result.error) return { error: result.error }
        auditOrder(ctx.audit, path.replace(/reorder$/, "update"), projectTarget(result.project), sectionTarget, result)
        return { error: null }
      }),
  }),

  credits: createTRPCRouter({
    /** Adds a person at the end of a section, or of the people directly under the project (`sectionId` null). */
    create: policy(dashboard("web:content:write"))
      .meta(audit.full({ fields: ["projectId", "sectionId"] }))
      .input(creditInput)
      .mutation(async ({ input, ctx }) => {
        const { projectId, sectionId, name, tag, tagEn } = input
        const result = await writeAcknowledgements(async (tx) => {
          if (!(await projectExists(tx, projectId))) return { error: "PROJECT_NOT_FOUND" as const }
          if (sectionId !== null && !(await sectionIn(tx, projectId, sectionId)))
            return { error: "SECTION_NOT_FOUND" as const }
          const [row] = await tx
            .insert(CREDITS)
            .values({
              projectId,
              sectionId,
              name,
              tag: tag || null,
              tagEn: tagEn || null,
              position: await nextCreditPosition(tx, { projectId, sectionId }),
              ...createdByColumns(authorOf(ctx.actor)),
            })
            .returning(creditColumns)
          return { row }
        })
        if (result.error) return { error: result.error }
        ctx.audit.set({ target: creditTarget(result.row), after: result.row })
        return result.row
      }),

    /**
     * Changes the name, the tag (empty removes it; `tagEn` only when sent) or where the person is listed: another
     * section, or another project, at the end of its list.
     */
    update: policy(dashboard("web:content:write"))
      .meta(audit.full({ fields: ["id", "projectId", "sectionId"] }))
      .input(
        z.object({
          id: idSchema,
          projectId: idSchema.optional(),
          sectionId: idSchema.nullable().optional(),
          name: personNameSchema.optional(),
          tag: z.string().nullish(),
          tagEn: z.string().nullish(),
        })
      )
      .mutation(async ({ input, ctx }) => {
        const { id, name, tag, tagEn } = input
        const result = await writeAcknowledgements(async (tx) => {
          const [before] = await tx.select(creditColumns).from(CREDITS).where(eq(CREDITS.id, id)).for("update")
          if (!before) return { error: "NOT_FOUND" as const }
          const projectId = input.projectId ?? before.projectId
          const sectionId =
            input.sectionId !== undefined ? input.sectionId : projectId === before.projectId ? before.sectionId : null
          if (projectId !== before.projectId && !(await projectExists(tx, projectId)))
            return { error: "PROJECT_NOT_FOUND" as const }
          if (sectionId !== null && !(await sectionIn(tx, projectId, sectionId)))
            return { error: "SECTION_NOT_FOUND" as const }
          const moved = projectId !== before.projectId || sectionId !== before.sectionId
          const [row] = await tx
            .update(CREDITS)
            .set({
              ...(moved
                ? { projectId, sectionId, position: await nextCreditPosition(tx, { projectId, sectionId }) }
                : {}),
              ...(name !== undefined ? { name } : {}),
              ...(tag !== undefined ? { tag: updatedTag(tag, before.tag) } : {}),
              ...(tagEn !== undefined ? { tagEn: updatedTag(tagEn, before.tagEn) } : {}),
              ...modifiedByColumns(authorOf(ctx.actor)),
            })
            .where(eq(CREDITS.id, id))
            .returning(creditColumns)
          return { before, row }
        })
        if (result.error) return { error: result.error }
        ctx.audit.set({ target: creditTarget(result.row), before: result.before, after: result.row })
        return result.row
      }),

    delete: policy(dashboard("web:content:write"))
      .meta(audit.full({ fields: ["id"] }))
      .input(z.object({ id: idSchema }))
      .mutation(async ({ input, ctx }) => {
        const deleted = await writeAcknowledgements(async (tx) => {
          const [row] = await tx.delete(CREDITS).where(eq(CREDITS.id, input.id)).returning(creditColumns)
          return row ?? null
        })
        if (!deleted) return { error: "NOT_FOUND" as const }
        ctx.audit.set({ target: creditTarget(deleted), before: deleted })
        return { error: null }
      }),

    /** Saves the order of a list of people: `ids` must list each of them once. */
    reorder: policy(dashboard("web:content:write"))
      .meta(audit.full({ fields: ["projectId", "sectionId"] }))
      .input(z.object({ projectId: idSchema, sectionId: idSchema.nullable(), ids: orderSchema }))
      .mutation(async ({ input, ctx, path }) => {
        const { projectId, sectionId, ids } = input
        const author = modifiedByColumns(authorOf(ctx.actor))
        const result = await writeAcknowledgements(async (tx) => {
          if (!(await projectExists(tx, projectId))) return { error: "INVALID_ORDER" as const }
          const order = () =>
            tx
              .select({ id: CREDITS.id, name: CREDITS.name, position: CREDITS.position })
              .from(CREDITS)
              .where(inList({ projectId, sectionId }))
              .orderBy(asc(CREDITS.position), asc(CREDITS.id))
          const before = await order()
          const saved = await saveOrder(ids, before, (id, position) =>
            tx
              .update(CREDITS)
              .set({ position, ...author })
              .where(eq(CREDITS.id, id))
          )
          if (!saved) return { error: "INVALID_ORDER" as const }
          return { before, after: await order() }
        })
        if (result.error) return { error: result.error }
        auditOrder(
          ctx.audit,
          path.replace(/reorder$/, "update"),
          sectionId === null
            ? { type: "web.acknowledgementProject", id: projectId, label: "Credits order" }
            : { type: "web.acknowledgementSection", id: sectionId, label: "Credits order" },
          creditTarget,
          result
        )
        return { error: null }
      }),
  }),
})
