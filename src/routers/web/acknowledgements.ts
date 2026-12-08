import { and, asc, eq, isNull, max, type SQL, sql } from "drizzle-orm"
import z from "zod"
import { audit } from "@/audit/option"
import { DB, SCHEMA } from "@/db"
import { persons } from "@/db/schema/people"
import { acknowledgementIcons } from "@/db/schema/web/acknowledgements"
import { authorOf, createdByColumns, modifiedByColumns } from "@/idp/author"
import { dashboard, publicData } from "@/idp/policies"
import { createTRPCRouter, policy } from "@/trpc"

/**
 * The website's acknowledgements page (`/ringraziamenti`): projects, their sections and the people credited in them.
 * `list` is what the website shows; `manage` adds what the dashboard needs to edit it (the linked People records).
 */

const PROJECTS = SCHEMA.WEB.acknowledgementProjects
const SECTIONS = SCHEMA.WEB.acknowledgementSections
const CREDITS = SCHEMA.WEB.acknowledgementCredits

const idSchema = z.int32().positive() // The id columns are PostgreSQL integers.
const orderSchema = z
  .array(idSchema)
  .min(1)
  .refine((ids) => new Set(ids).size === ids.length, "Duplicate ids")
const nameSchema = z.string().trim().min(1).max(80)
/** A name in English; empty until translated. */
const nameEnSchema = z.string().trim().max(80)
const iconSchema = z.enum(acknowledgementIcons)
/** A link on the website: a page of the site (`/progetti/...`) or an http(s) address. Empty means none. */
const urlSchema = z
  .string()
  .trim()
  .max(500)
  .refine(
    (value) =>
      value === "" || /^\/(?!\/)/.test(value) || (URL.canParse(value) && /^https?:$/.test(new URL(value).protocol)),
    "A page of the site (/...) or an http(s) address"
  )
  .nullish()
const personNameSchema = z.string().trim().min(1).max(120)
/** The small label under the name ("Main designer"). Empty means none. */
const tagSchema = z.string().trim().max(60).nullish()
const personIdSchema = z.string().trim().min(1).max(64)

/** A credited person as the website shows them: the People record's name when linked, else the name typed in. */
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

/** The dashboard's view of a person: also the linked People record and the name typed in, shown when it goes away. */
const managedCreditSchema = creditSchema.extend({ personId: z.string().nullable(), typedName: z.string() })
const managedProjectSchema = projectSchema.extend({
  sections: z.array(sectionSchema.extend({ credits: z.array(managedCreditSchema) })),
  credits: z.array(managedCreditSchema),
})

/** The page as it was before projects (`getAll`), for website deploys that predate `list`. */
const legacyEntrySchema = z.object({
  id: z.number(),
  name: z.string(),
  detail: z.string().nullable(),
  detailEn: z.string().nullable(),
})
const legacyGroupSchema = z.object({
  id: z.number(),
  title: z.string(),
  titleEn: z.string(),
  icon: iconSchema,
  entries: z.array(legacyEntrySchema),
})

const projectColumns = {
  id: PROJECTS.id,
  name: PROJECTS.name,
  nameEn: PROJECTS.nameEn,
  url: PROJECTS.url,
  position: PROJECTS.position,
}
const sectionColumns = {
  id: SECTIONS.id,
  projectId: SECTIONS.projectId,
  name: SECTIONS.name,
  nameEn: SECTIONS.nameEn,
  icon: SECTIONS.icon,
  position: SECTIONS.position,
}
const creditColumns = {
  id: CREDITS.id,
  projectId: CREDITS.projectId,
  sectionId: CREDITS.sectionId,
  personId: CREDITS.personId,
  name: CREDITS.name,
  tag: CREDITS.tag,
  tagEn: CREDITS.tagEn,
  position: CREDITS.position,
}

type Tx = Parameters<Parameters<typeof DB.transaction>[0]>[0]
type Reader = Pick<Tx, "select">
type CreditRow = { id: number; projectId: number; sectionId: number | null; name: string; position: number }

const sameIds = (a: number[], b: number[]) => a.length === b.length && new Set([...a, ...b]).size === a.length
const fullName = (person: { firstName: string; lastName: string }) => `${person.firstName} ${person.lastName}`.trim()

/** A list of people: a section's, or the people directly under a project. */
type List = { projectId: number; sectionId: number | null }
const inList = ({ projectId, sectionId }: List): SQL | undefined =>
  and(
    eq(CREDITS.projectId, projectId),
    sectionId === null ? isNull(CREDITS.sectionId) : eq(CREDITS.sectionId, sectionId)
  )

/** Serialises changes to the list of projects (creation, reordering, deletion), which row locks cannot cover. */
const lockProjectList = (tx: Tx) =>
  tx.execute(sql`select pg_advisory_xact_lock(hashtext('web_acknowledgement_projects'))`)

/**
 * Locks a project's row, which guards its sections and people: a project cannot be deleted under a change to them,
 * and changes to one project's lists run one at a time. Returns false when it does not exist.
 */
async function lockProject(tx: Tx, projectId: number) {
  const [row] = await tx.select({ id: PROJECTS.id }).from(PROJECTS).where(eq(PROJECTS.id, projectId)).for("update")
  return !!row
}

/** Whether the section exists in that project. */
async function sectionIn(tx: Reader, projectId: number, sectionId: number) {
  const [row] = await tx
    .select({ id: SECTIONS.id })
    .from(SECTIONS)
    .where(and(eq(SECTIONS.id, sectionId), eq(SECTIONS.projectId, projectId)))
  return !!row
}

/** The position after the last person of a list. */
async function nextCreditPosition(tx: Reader, list: List) {
  const [{ last }] = await tx
    .select({ last: max(CREDITS.position) })
    .from(CREDITS)
    .where(inList(list))
  return last === null ? 0 : last + 1
}

/** The People record's full name, or null when there is no such record. */
async function personName(tx: Reader, personId: string) {
  const [row] = await tx
    .select({ firstName: persons.firstName, lastName: persons.lastName })
    .from(persons)
    .where(eq(persons.id, personId))
  return row ? fullName(row) : null
}

/** Every project, section and person in display order, read from one snapshot, with the People names resolved. */
async function readAll() {
  return DB.transaction(
    async (tx) => {
      const projects = await tx.select(projectColumns).from(PROJECTS).orderBy(asc(PROJECTS.position), asc(PROJECTS.id))
      const sections = await tx.select(sectionColumns).from(SECTIONS).orderBy(asc(SECTIONS.position), asc(SECTIONS.id))
      const credits = await tx
        .select({ ...creditColumns, firstName: persons.firstName, lastName: persons.lastName })
        .from(CREDITS)
        .leftJoin(persons, eq(persons.id, CREDITS.personId))
        .orderBy(asc(CREDITS.position), asc(CREDITS.id))
      const credit = (row: (typeof credits)[number]) => ({
        id: row.id,
        name:
          row.firstName !== null && row.lastName !== null
            ? fullName({ firstName: row.firstName, lastName: row.lastName })
            : row.name,
        tag: row.tag,
        tagEn: row.tagEn,
        personId: row.personId,
        typedName: row.name,
      })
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

type Managed = Awaited<ReturnType<typeof readAll>>
type ManagedCredit = Managed[number]["credits"][number]

/** What the website may see of a person: no People record, no name typed in under the record's. */
const publicCredit = ({ id, name, tag, tagEn }: ManagedCredit) => ({ id, name, tag, tagEn })

/**
 * The page in the shape it had before projects: the first project with sections as the website's role groups, every
 * other person in one list, with their project as the note.
 */
function legacyPage(projects: Managed) {
  const website = projects.find((project) => project.sections.length > 0)
  const entry = (credit: ManagedCredit, detail: string | null, detailEn: string | null) => ({
    id: credit.id,
    name: credit.name,
    detail,
    detailEn,
  })
  return {
    website: (website?.sections ?? []).map((section) => ({
      id: section.id,
      title: section.name,
      titleEn: section.nameEn,
      icon: section.icon,
      entries: section.credits.map((credit) => entry(credit, credit.tag, credit.tagEn)),
    })),
    projects: projects
      .filter((project) => project !== website)
      .flatMap((project) =>
        [...project.credits, ...project.sections.flatMap((section) => section.credits)].map((credit) =>
          entry(credit, project.name, project.nameEn || null)
        )
      ),
  }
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

/** Saves `ids` as the order of `rows`, which must list the same ids. Returns false when they differ. */
async function saveOrder<T extends { id: number }>(
  ids: number[],
  rows: T[],
  update: (id: number, position: number) => Promise<unknown>
) {
  if (
    !sameIds(
      rows.map((row) => row.id),
      ids
    )
  )
    return false
  for (const [position, id] of ids.entries()) await update(id, position)
  return true
}

const projectInput = z.object({ name: nameSchema, nameEn: nameEnSchema.default(""), url: urlSchema })
const sectionInput = z.object({
  projectId: idSchema,
  name: nameSchema,
  nameEn: nameEnSchema.default(""),
  icon: iconSchema,
})
/** A person: a People record (`personId`, whose name is shown) or a name typed in; with a record, `name` may be left out. */
const creditInput = z.object({
  projectId: idSchema,
  sectionId: idSchema.nullable().default(null),
  personId: personIdSchema.nullish(),
  name: personNameSchema.optional(),
  tag: tagSchema,
  tagEn: tagSchema,
})

// Audit states are set once a transaction has committed, and only for calls that changed something.
export default createTRPCRouter({
  /** The page as the website shows it: projects in order, each with its sections and people. */
  list: policy(publicData)
    .output(z.object({ projects: z.array(projectSchema) }))
    .query(async () => ({
      projects: (await readAll()).map((project) => ({
        ...project,
        sections: project.sections.map((section) => ({ ...section, credits: section.credits.map(publicCredit) })),
        credits: project.credits.map(publicCredit),
      })),
    })),

  /** The page for the dashboard: as `list`, with each person's People record and the name typed in. */
  manage: policy(dashboard("admin:access"))
    .output(z.object({ projects: z.array(managedProjectSchema) }))
    .query(async () => ({ projects: await readAll() })),

  /**
   * @deprecated The page before projects, for website deploys that predate `list`: the first project with sections as
   * role groups, everyone else in one list with their project as the note.
   */
  getAll: policy(publicData)
    .output(z.object({ website: z.array(legacyGroupSchema), projects: z.array(legacyEntrySchema) }))
    .query(async () => legacyPage(await readAll())),

  projects: createTRPCRouter({
    /** Adds a project at the end of the page. */
    create: policy(dashboard("web:content:write"))
      .meta(audit.full())
      .input(projectInput)
      .mutation(async ({ input, ctx }) => {
        const row = await DB.transaction(async (tx) => {
          await lockProjectList(tx)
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
      .meta(audit.full())
      .input(z.object({ id: idSchema, name: nameSchema.optional(), nameEn: nameEnSchema.optional(), url: urlSchema }))
      .mutation(async ({ input, ctx }) => {
        const { id, name, nameEn, url } = input
        const result = await DB.transaction(async (tx) => {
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
      .meta(audit.full())
      .input(z.object({ id: idSchema }))
      .mutation(async ({ input, ctx }) => {
        const deleted = await DB.transaction(async (tx) => {
          await lockProjectList(tx)
          if (!(await lockProject(tx, input.id))) return null
          const sections = await tx
            .select(sectionColumns)
            .from(SECTIONS)
            .where(eq(SECTIONS.projectId, input.id))
            .orderBy(asc(SECTIONS.position), asc(SECTIONS.id))
          const credits = await tx
            .select(creditColumns)
            .from(CREDITS)
            .where(eq(CREDITS.projectId, input.id))
            .orderBy(asc(CREDITS.position), asc(CREDITS.id))
          // Its sections and people go with it (on delete cascade).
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
      .meta(audit.full())
      .input(z.object({ ids: orderSchema }))
      .mutation(async ({ input, ctx }) => {
        const result = await DB.transaction(async (tx) => {
          await lockProjectList(tx)
          const order = () =>
            tx
              .select({ id: PROJECTS.id, name: PROJECTS.name, position: PROJECTS.position })
              .from(PROJECTS)
              .orderBy(asc(PROJECTS.position), asc(PROJECTS.id))
          const before = await order()
          const saved = await saveOrder(input.ids, before, (id, position) =>
            tx.update(PROJECTS).set({ position }).where(eq(PROJECTS.id, id))
          )
          if (!saved) return { error: "INVALID_ORDER" as const }
          return { before, after: await order() }
        })
        if (result.error) return { error: result.error }
        ctx.audit.set({
          target: { type: "web.acknowledgementProjects", id: "order", label: "Acknowledgement projects order" },
          before: result.before,
          after: result.after,
        })
        return { error: null }
      }),
  }),

  sections: createTRPCRouter({
    /** Adds a section at the end of a project. */
    create: policy(dashboard("web:content:write"))
      .meta(audit.full())
      .input(sectionInput)
      .mutation(async ({ input, ctx }) => {
        const result = await DB.transaction(async (tx) => {
          if (!(await lockProject(tx, input.projectId))) return { error: "PROJECT_NOT_FOUND" as const }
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
      .meta(audit.full())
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
        const result = await DB.transaction(async (tx) => {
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
      .meta(audit.full())
      .input(z.object({ id: idSchema }))
      .mutation(async ({ input, ctx }) => {
        const deleted = await DB.transaction(async (tx) => {
          const [section] = await tx.select(sectionColumns).from(SECTIONS).where(eq(SECTIONS.id, input.id))
          if (!section || !(await lockProject(tx, section.projectId))) return null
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
      .meta(audit.full())
      .input(z.object({ projectId: idSchema, ids: orderSchema }))
      .mutation(async ({ input, ctx }) => {
        const result = await DB.transaction(async (tx) => {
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
            tx.update(SECTIONS).set({ position }).where(eq(SECTIONS.id, id))
          )
          if (!saved) return { error: "INVALID_ORDER" as const }
          return { project, before, after: await order() }
        })
        if (result.error) return { error: result.error }
        ctx.audit.set({
          target: { type: "web.acknowledgementProject", id: result.project.id, label: result.project.name },
          before: result.before,
          after: result.after,
        })
        return { error: null }
      }),
  }),

  credits: createTRPCRouter({
    /** Adds a person at the end of a section, or of the people directly under the project (`sectionId` null). */
    create: policy(dashboard("web:content:write"))
      .meta(audit.full())
      .input(creditInput)
      .mutation(async ({ input, ctx }) => {
        const { projectId, sectionId, personId, tag, tagEn } = input
        const result = await DB.transaction(async (tx) => {
          if (!(await lockProject(tx, projectId))) return { error: "PROJECT_NOT_FOUND" as const }
          if (sectionId !== null && !(await sectionIn(tx, projectId, sectionId)))
            return { error: "SECTION_NOT_FOUND" as const }
          const linkedName = personId ? await personName(tx, personId) : null
          if (personId && linkedName === null) return { error: "PERSON_NOT_FOUND" as const }
          const name = linkedName ?? input.name
          if (!name) return { error: "NAME_REQUIRED" as const }
          const [row] = await tx
            .insert(CREDITS)
            .values({
              projectId,
              sectionId,
              personId: personId || null,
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
     * Changes the person (a People record, or a name typed in: `personId` null unlinks), the tag (empty removes it;
     * `tagEn` only when sent) or where they are listed: another section, or another project, at the end of its list.
     */
    update: policy(dashboard("web:content:write"))
      .meta(audit.full())
      .input(
        z.object({
          id: idSchema,
          projectId: idSchema.optional(),
          sectionId: idSchema.nullable().optional(),
          personId: personIdSchema.nullish(),
          name: personNameSchema.optional(),
          tag: tagSchema,
          tagEn: tagSchema,
        })
      )
      .mutation(async ({ input, ctx }) => {
        const { id, personId, tag, tagEn } = input
        const result = await DB.transaction(async (tx) => {
          const [current] = await tx.select(creditColumns).from(CREDITS).where(eq(CREDITS.id, id))
          if (!current) return { error: "NOT_FOUND" as const }
          const projectId = input.projectId ?? current.projectId
          const sectionId =
            input.sectionId !== undefined ? input.sectionId : projectId === current.projectId ? current.sectionId : null
          // Both projects' rows, in id order so that two moves in opposite directions cannot deadlock.
          for (const lockId of [...new Set([current.projectId, projectId])].sort((a, b) => a - b))
            if (!(await lockProject(tx, lockId))) return { error: "PROJECT_NOT_FOUND" as const }
          const [before] = await tx.select(creditColumns).from(CREDITS).where(eq(CREDITS.id, id)).for("update")
          if (!before) return { error: "NOT_FOUND" as const }
          if (sectionId !== null && !(await sectionIn(tx, projectId, sectionId)))
            return { error: "SECTION_NOT_FOUND" as const }
          const linkedName = personId ? await personName(tx, personId) : null
          if (personId && linkedName === null) return { error: "PERSON_NOT_FOUND" as const }
          const moved = projectId !== before.projectId || sectionId !== before.sectionId
          const [row] = await tx
            .update(CREDITS)
            .set({
              ...(moved
                ? { projectId, sectionId, position: await nextCreditPosition(tx, { projectId, sectionId }) }
                : {}),
              ...(personId !== undefined ? { personId: personId || null } : {}),
              // The name typed in, or the record's name when linked: shown if the record goes away.
              ...(linkedName !== null ? { name: linkedName } : input.name !== undefined ? { name: input.name } : {}),
              ...(tag !== undefined ? { tag: tag || null } : {}),
              ...(tagEn !== undefined ? { tagEn: tagEn || null } : {}),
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
      .meta(audit.full())
      .input(z.object({ id: idSchema }))
      .mutation(async ({ input, ctx }) => {
        const deleted = await DB.transaction(async (tx) => {
          const [credit] = await tx.select(creditColumns).from(CREDITS).where(eq(CREDITS.id, input.id))
          if (!credit || !(await lockProject(tx, credit.projectId))) return null
          const [row] = await tx.delete(CREDITS).where(eq(CREDITS.id, input.id)).returning(creditColumns)
          return row ?? null
        })
        if (!deleted) return { error: "NOT_FOUND" as const }
        ctx.audit.set({ target: creditTarget(deleted), before: deleted })
        return { error: null }
      }),

    /** Saves the order of a list of people: `ids` must list each of them once. */
    reorder: policy(dashboard("web:content:write"))
      .meta(audit.full())
      .input(z.object({ projectId: idSchema, sectionId: idSchema.nullable(), ids: orderSchema }))
      .mutation(async ({ input, ctx }) => {
        const { projectId, sectionId, ids } = input
        const result = await DB.transaction(async (tx) => {
          if (!(await lockProject(tx, projectId))) return { error: "INVALID_ORDER" as const }
          const order = (): Promise<Pick<CreditRow, "id" | "name" | "position">[]> =>
            tx
              .select({ id: CREDITS.id, name: CREDITS.name, position: CREDITS.position })
              .from(CREDITS)
              .where(inList({ projectId, sectionId }))
              .orderBy(asc(CREDITS.position), asc(CREDITS.id))
          const before = await order()
          const saved = await saveOrder(ids, before, (id, position) =>
            tx.update(CREDITS).set({ position }).where(eq(CREDITS.id, id))
          )
          if (!saved) return { error: "INVALID_ORDER" as const }
          return { before, after: await order() }
        })
        if (result.error) return { error: result.error }
        ctx.audit.set({
          target:
            sectionId === null
              ? { type: "web.acknowledgementProject", id: projectId, label: "Credits order" }
              : { type: "web.acknowledgementSection", id: sectionId, label: "Credits order" },
          before: result.before,
          after: result.after,
        })
        return { error: null }
      }),
  }),
})
