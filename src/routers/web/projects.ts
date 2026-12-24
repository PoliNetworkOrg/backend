import { and, asc, eq, max, ne, sql } from "drizzle-orm"
import z from "zod"
import { uploadedImages } from "@/associations/uploads"
import { audit } from "@/audit/option"
import { deleteBlob, uploadBlob } from "@/azure/blob"
import { DB, SCHEMA } from "@/db"
import { projectResourceKinds, projectsCategories } from "@/db/schema/web/projects"
import { lockAccountMerge } from "@/idp/account-merge-lock"
import { authorOf, createdByColumns, modifiedByColumns } from "@/idp/author"
import { dashboard, publicData } from "@/idp/policies"
import { logger } from "@/logger"
import { logoDiscarder } from "@/projects/logos"
import { closeProjectRequests } from "@/projects/service"
import { createTRPCRouter, policy } from "@/trpc"
import { listOrder, violatedUnique } from "@/utils/db"
import { freeSlug, projectSlugFromTitle, projectSlugSchema } from "@/utils/slug"
import { getImageExtension } from "@/utils/web"

const PROJECTS = SCHEMA.WEB.projects
const PROJECT_RESOURCES = SCHEMA.WEB.projectResources

const logoFileSchema = z
  .file()
  .mime(["image/png", "image/jpeg", "image/svg+xml"])
  .min(1)
  .max(1024 * 1024)

const projectFormSchema = z.object({
  title: z.string(),
  /** Empty or left out, it is generated from the title on a new project and stays as it is on an edit. */
  slug: z
    .string()
    .optional()
    .transform((slug) => slug || undefined)
    .pipe(projectSlugSchema.optional()),
  descriptionIt: z.string(),
  descriptionEn: z.string(),
  logo: logoFileSchema.optional(),
  link: z.string().transform((value) => value || null),
  category: z.enum(projectsCategories),
})

const projectSchema = z.object({
  id: z.number(),
  title: z.string(),
  slug: z.string(),
  descriptionIt: z.string(),
  descriptionEn: z.string(),
  logo: z.string().nullable(),
  link: z.string().nullable(),
  category: z.enum(projectsCategories),
})

const sameIds = (a: number[], b: number[]) => a.length === b.length && new Set([...a, ...b]).size === a.length

/**
 * An http(s) address, saved written out in full: the website links it as it is, so "https:host/path" would resolve
 * against the website's own page. The cap applies to the saved address, which percent-encoding can make several times
 * longer than the one typed.
 */
const resourceUrlSchema = z
  .url({ protocol: /^https?$/ })
  .transform((url) => new URL(url).href)
  .pipe(z.string().max(2048))

/**
 * An optional name beside the kind, for two resources of the same kind ("x64", "ARM64"), in Italian and English (which
 * falls back to the Italian one); empty or null means none. Left out, it stays as it is on an edit, so a client that
 * does not know labels does not erase them.
 */
const resourceLabelSchema = z
  .string()
  .trim()
  .max(60)
  .nullish()
  .transform((label) => (label === undefined ? undefined : label || null))

const projectResourceSchema = z.object({
  id: z.number(),
  kind: z.enum(projectResourceKinds),
  url: z.string(),
  labelIt: z.string().nullable(),
  labelEn: z.string().nullable(),
})

const projectWithResourcesSchema = projectSchema.extend({ resources: z.array(projectResourceSchema) })

const resourceColumns = {
  id: PROJECT_RESOURCES.id,
  projectId: PROJECT_RESOURCES.projectId,
  kind: PROJECT_RESOURCES.kind,
  url: PROJECT_RESOURCES.url,
  labelIt: PROJECT_RESOURCES.labelIt,
  labelEn: PROJECT_RESOURCES.labelEn,
}

type Tx = Parameters<Parameters<typeof DB.transaction>[0]>[0]

/** Whether another project than `exceptId` has this slug. */
async function slugTaken(db: typeof DB | Tx, slug: string, exceptId?: number) {
  const bySlug = eq(PROJECTS.slug, slug)
  const [row] = await db
    .select({ id: PROJECTS.id })
    .from(PROJECTS)
    .where(exceptId === undefined ? bySlug : and(bySlug, ne(PROJECTS.id, exceptId)))
    .limit(1)
  return !!row
}

/** A free slug for a new project, from its title: "webeepsync", or "webeepsync-2" when that is taken. */
async function slugForTitle(title: string) {
  // Every slug, not just the ones starting with this title's: freeSlug may shorten it, or fall back to "project-2".
  // There are a few dozen projects.
  const rows = await DB.select({ slug: PROJECTS.slug }).from(PROJECTS)
  return freeSlug(projectSlugFromTitle(title), new Set(rows.map((row) => row.slug)))
}

/** Deletes the logos the Progetti portal's owners uploaded for the requests a deletion closed. */
async function discardPortalLogos(urls: string[]) {
  if (urls.length === 0) return
  const { env } = await import("@/env")
  const isUpload = uploadedImages(env.AZURE_BLOB_STORAGE_ACCOUNT, env.AZURE_BLOB_STORAGE_CONTAINER)
  await logoDiscarder(DB, isUpload, deleteBlob)(urls)
}

/** Deletes a logo uploaded for a save that didn't happen; a failure is logged, not reported to the caller. */
async function discardLogo(url: string) {
  await deleteBlob(url).catch((err) => logger.error({ err, file: url }, "[projects] could not delete a blob"))
}

/** Maps a concurrent write that took the same slug to DUPLICATE_SLUG, rethrowing anything else. */
function duplicateSlug(error: unknown): { error: "DUPLICATE_SLUG" } {
  if (violatedUnique(error) === "web_projects_slug_unique") return { error: "DUPLICATE_SLUG" }
  throw error
}

export default createTRPCRouter({
  /** A project by its id or by its slug, the address of its website page; `null` when there is none. */
  getProject: policy(publicData)
    .input(z.union([z.object({ id: z.number().int() }), z.object({ slug: z.string().max(200) })]))
    .output(projectWithResourcesSchema.nullable())
    .query(async ({ input }) => {
      // Whatever follows /progetti/ on the website arrives here: a slug that breaks the rule names no project
      if ("slug" in input && !projectSlugSchema.safeParse(input.slug).success) return null
      const [project] = await DB.select()
        .from(PROJECTS)
        .where("id" in input ? eq(PROJECTS.id, input.id) : eq(PROJECTS.slug, input.slug))
      if (!project) return null

      const resources = await DB.select(resourceColumns)
        .from(PROJECT_RESOURCES)
        .where(eq(PROJECT_RESOURCES.projectId, project.id))
        .orderBy(asc(PROJECT_RESOURCES.order), asc(PROJECT_RESOURCES.id))

      return { ...project, resources }
    }),

  /** Every project with its resources, so a project's card can offer the first one. */
  getAllProjects: policy(publicData)
    .output(z.array(projectWithResourcesSchema))
    .query(async () => {
      const [projects, resources] = await Promise.all([
        DB.select().from(PROJECTS).orderBy(asc(PROJECTS.order)),
        DB.select(resourceColumns)
          .from(PROJECT_RESOURCES)
          .orderBy(asc(PROJECT_RESOURCES.order), asc(PROJECT_RESOURCES.id)),
      ])
      const byProject = Map.groupBy(resources, (resource) => resource.projectId)
      return projects.map((project) => ({ ...project, resources: byProject.get(project.id) ?? [] }))
    }),

  addProject: policy(dashboard("web:content:write"))
    .meta(audit.full())
    .input(
      z
        .instanceof(FormData)
        .transform((fd): Record<string, string | File> => Object.fromEntries(fd.entries()))
        .pipe(projectFormSchema)
    )
    .mutation(async ({ input, ctx }) => {
      const { title, descriptionIt, descriptionEn, logo, link, category } = input
      const duplicate = () => {
        ctx.audit.set({ target: { type: "web.project", id: null, label: title } })
        return { error: "DUPLICATE_SLUG" as const }
      }
      // Checked before the logo is uploaded, so a taken slug doesn't leave an unused file behind
      if (input.slug && (await slugTaken(DB, input.slug))) return duplicate()

      const uploadedLogo = logo
        ? await uploadBlob(Buffer.from(await logo.arrayBuffer()), getImageExtension(logo), logo.type)
        : null

      const insert = async () =>
        DB.insert(PROJECTS)
          .values({
            title,
            slug: input.slug ?? (await slugForTitle(title)),
            descriptionIt,
            descriptionEn,
            logo: uploadedLogo?.url ?? null,
            link,
            category,
            ...createdByColumns(authorOf(ctx.actor)),
          })
          .returning()
          .then(([row]) => row, duplicateSlug)
      let res = await insert()
      // A generated slug taken by a project saved in the meantime: generate it again, as nobody chose it
      for (let retry = 0; "error" in res && !input.slug && retry < 3; retry++) res = await insert()

      if ("error" in res) {
        if (uploadedLogo) await discardLogo(uploadedLogo.url)
        return duplicate()
      }
      ctx.audit.set({ target: { type: "web.project", id: res.id, label: res.title }, after: res })
      return res
    }),

  editProject: policy(dashboard("web:content:write"))
    .meta(audit.full())
    .input(
      z
        .instanceof(FormData)
        .transform((fd): Record<string, string | File> => Object.fromEntries(fd.entries()))
        .pipe(
          projectFormSchema.extend({
            id: z.coerce.number<string>(),
          })
        )
    )
    .mutation(async ({ input, ctx }) => {
      const { title, descriptionIt, descriptionEn, logo, link, category } = input
      const duplicate = () => {
        ctx.audit.set({ target: { type: "web.project", id: input.id, label: title } })
        return { error: "DUPLICATE_SLUG" as const }
      }
      // A slug already taken skips the upload, but the transaction decides the answer: an unknown id is NOT_FOUND
      const taken = !!input.slug && (await slugTaken(DB, input.slug, input.id))
      const uploadedLogo =
        logo && !taken
          ? await uploadBlob(Buffer.from(await logo.arrayBuffer()), getImageExtension(logo), logo.type)
          : undefined

      const result = await DB.transaction(async (tx) => {
        const [before] = await tx.select().from(PROJECTS).where(eq(PROJECTS.id, input.id)).limit(1).for("update")
        if (!before) return { before, res: undefined }
        if (input.slug && (await slugTaken(tx, input.slug, input.id))) return { before, duplicate: true as const }
        const [res] = await tx
          .update(PROJECTS)
          .set({
            title,
            ...(input.slug ? { slug: input.slug } : {}),
            descriptionIt,
            descriptionEn,
            ...(uploadedLogo ? { logo: uploadedLogo.url } : {}),
            link,
            category,
            ...modifiedByColumns(authorOf(ctx.actor)),
          })
          .where(eq(PROJECTS.id, input.id))
          .returning()

        return { before, res }
      }).catch(duplicateSlug)

      if ("error" in result || "duplicate" in result) {
        // Taken in the meantime: the logo uploaded for this edit is used by no project
        if (uploadedLogo) await discardLogo(uploadedLogo.url)
        return duplicate()
      }
      const { before, res } = result
      ctx.audit.set({
        target: { type: "web.project", id: input.id, label: res?.title ?? before?.title },
        before,
        after: res,
      })
      if (!res) return { error: "NOT_FOUND" as const }
      return res
    }),

  reorderProjects: policy(dashboard("web:content:write"))
    .meta(audit.full())
    .input(
      z.object({
        projectIds: z
          .array(z.number().int())
          .min(1)
          .refine((projectIds) => new Set(projectIds).size === projectIds.length),
      })
    )
    .mutation(async ({ input, ctx }) => {
      // Both orders are read in the reorder's transaction, so they are the ones it changed.
      const { before, after, updatedCount } = await DB.transaction(async (tx) => {
        const order = () =>
          tx
            .select({ id: PROJECTS.id, title: PROJECTS.title, order: PROJECTS.order })
            .from(PROJECTS)
            .orderBy(asc(PROJECTS.order))
        // Serialize reorders before reading, so each one's `before` is the order the previous one committed. EXCLUSIVE
        // also waits for edits holding row locks (which would otherwise deadlock with this update); plain reads go on.
        await tx.execute(sql`LOCK TABLE ${PROJECTS} IN EXCLUSIVE MODE`)
        const before = await order()
        // Ids that match no project are left out, as before: the order of the others is still saved.
        const saved = listOrder(input.projectIds)
        const updated = await tx
          .update(PROJECTS)
          .set({ order: saved.position })
          .from(saved.source)
          .where(eq(PROJECTS.id, saved.id))
          .returning({ id: PROJECTS.id })
        return { before, after: await order(), updatedCount: updated.length }
      })

      if (updatedCount === 0) ctx.audit.skip()
      else ctx.audit.set({ target: { type: "web.projects", id: "order", label: "Projects order" }, before, after })
      return { error: null }
    }),

  deleteProject: policy(dashboard("web:content:write"))
    .meta(audit.full())
    .input(
      z.object({
        id: z.number(),
      })
    )
    .mutation(async ({ input, ctx }) => {
      const { id } = input
      // The Progetti portal's requests still open on it close with it, in the same transaction.
      const { deleted, closed, logos } = await DB.transaction(async (tx) => {
        // Before the project, as every portal write: the other way round, a merge waiting for this project's owners would
        // deadlock with a deletion waiting for the merge.
        await lockAccountMerge(tx, "shared")
        const [project] = await tx.select({ id: PROJECTS.id }).from(PROJECTS).where(eq(PROJECTS.id, id)).for("update")
        if (!project) return { deleted: [], closed: [], logos: [] }
        const { closed, logos } = await closeProjectRequests(tx, id, authorOf(ctx.actor).sub)
        return { deleted: await tx.delete(PROJECTS).where(eq(PROJECTS.id, id)).returning(), closed, logos }
      })
      ctx.audit.set({ target: { type: "web.project", id, label: deleted[0]?.title }, before: deleted[0] })
      for (const request of closed)
        ctx.audit.add({
          action: "web.projectPortal.close",
          target: { type: "web.project.request", id: request.id, label: deleted[0]?.title },
        })
      // Logos uploaded for its open proposal; the project's own logo stays, as it always has.
      await discardPortalLogos(logos.filter((logo) => logo !== deleted[0]?.logo))

      if (deleted.length === 0) return { error: "NOT_FOUND" }
      return { error: null }
    }),

  addProjectResource: policy(dashboard("web:content:write"))
    .meta(audit.full())
    .input(
      z.object({
        projectId: z.number().int(),
        kind: z.enum(projectResourceKinds),
        url: resourceUrlSchema,
        labelIt: resourceLabelSchema,
        labelEn: resourceLabelSchema,
      })
    )
    .mutation(async ({ input, ctx }) => {
      const { projectId, kind, url, labelIt, labelEn } = input

      const res = await DB.transaction(async (tx) => {
        const [project] = await tx
          .select({ id: PROJECTS.id })
          .from(PROJECTS)
          .where(eq(PROJECTS.id, projectId))
          .for("update")
        if (!project) return undefined

        const [existing] = await tx
          .select({ maxOrder: max(PROJECT_RESOURCES.order) })
          .from(PROJECT_RESOURCES)
          .where(eq(PROJECT_RESOURCES.projectId, projectId))

        const [inserted] = await tx
          .insert(PROJECT_RESOURCES)
          .values({
            projectId,
            kind,
            url,
            labelIt: labelIt ?? null,
            labelEn: labelEn ?? null,
            order: (existing?.maxOrder ?? -1) + 1,
            ...createdByColumns(authorOf(ctx.actor)),
          })
          .returning()
        return inserted
      })
      if (!res) return { error: "NOT_FOUND" }

      ctx.audit.set({ target: { type: "web.projectResource", id: res.id, label: res.url }, after: res })
      return res
    }),

  editProjectResource: policy(dashboard("web:content:write"))
    .meta(audit.full())
    .input(
      z.object({
        id: z.number().int(),
        kind: z.enum(projectResourceKinds),
        url: resourceUrlSchema,
        labelIt: resourceLabelSchema,
        labelEn: resourceLabelSchema,
      })
    )
    .mutation(async ({ input, ctx }) => {
      const { id, kind, url, labelIt, labelEn } = input

      const { before, res } = await DB.transaction(async (tx) => {
        const [before] = await tx
          .select()
          .from(PROJECT_RESOURCES)
          .where(eq(PROJECT_RESOURCES.id, id))
          .limit(1)
          .for("update")
        if (!before) return { before, res: undefined }
        const [res] = await tx
          .update(PROJECT_RESOURCES)
          .set({ kind, url, labelIt, labelEn, ...modifiedByColumns(authorOf(ctx.actor)) })
          .where(eq(PROJECT_RESOURCES.id, id))
          .returning()
        return { before, res }
      })

      ctx.audit.set({
        target: { type: "web.projectResource", id, label: res?.url ?? before?.url },
        before,
        after: res,
      })
      if (!res) return { error: "NOT_FOUND" }
      return res
    }),

  /** Saves the order of a project's resources: `resourceIds` must list each of them once. */
  reorderProjectResources: policy(dashboard("web:content:write"))
    .meta(audit.full())
    .input(
      z.object({
        projectId: z.number().int(),
        resourceIds: z
          .array(z.number().int())
          .min(1)
          .refine((resourceIds) => new Set(resourceIds).size === resourceIds.length),
      })
    )
    .mutation(async ({ input, ctx }) => {
      const result = await DB.transaction(async (tx) => {
        // Locking the project waits for, and then holds off, resources being added to it.
        const [project] = await tx
          .select({ id: PROJECTS.id })
          .from(PROJECTS)
          .where(eq(PROJECTS.id, input.projectId))
          .for("update")
        if (!project) return { error: "NOT_FOUND" as const }

        const order = () =>
          tx
            .select({ id: PROJECT_RESOURCES.id, kind: PROJECT_RESOURCES.kind, order: PROJECT_RESOURCES.order })
            .from(PROJECT_RESOURCES)
            .where(eq(PROJECT_RESOURCES.projectId, input.projectId))
            .orderBy(asc(PROJECT_RESOURCES.order), asc(PROJECT_RESOURCES.id))

        const before = await order()
        if (
          !sameIds(
            before.map((row) => row.id),
            input.resourceIds
          )
        )
          return { error: "INVALID_ORDER" as const }
        const saved = listOrder(input.resourceIds)
        await tx
          .update(PROJECT_RESOURCES)
          .set({ order: saved.position })
          .from(saved.source)
          .where(eq(PROJECT_RESOURCES.id, saved.id))
        return { error: null, before, after: await order() }
      })

      const target = { type: "web.projectResources", id: input.projectId, label: "Project resources order" }
      if (result.error) {
        ctx.audit.set({ target })
        return { error: result.error }
      }
      ctx.audit.set({ target, before: result.before, after: result.after })
      return { error: null }
    }),

  deleteProjectResource: policy(dashboard("web:content:write"))
    .meta(audit.full())
    .input(
      z.object({
        id: z.number().int(),
      })
    )
    .mutation(async ({ input, ctx }) => {
      const deleted = await DB.delete(PROJECT_RESOURCES).where(eq(PROJECT_RESOURCES.id, input.id)).returning()
      ctx.audit.set({
        target: { type: "web.projectResource", id: input.id, label: deleted[0]?.url },
        before: deleted[0],
      })

      if (deleted.length === 0) return { error: "NOT_FOUND" }
      return { error: null }
    }),
})
