import { TRPCError } from "@trpc/server"
import { and, asc, desc, eq, inArray, max, ne, sql } from "drizzle-orm"
import { PDFDocument } from "pdf-lib"
import z from "zod"
import { audit } from "@/audit/option"
import { deleteBlob, uploadBlob } from "@/azure/blob"
import { DB, SCHEMA } from "@/db"
import { authorOf, createdByColumns, modifiedByColumns } from "@/idp/author"
import { dashboard, publicData } from "@/idp/policies"
import { logger } from "@/logger"
import { createTRPCRouter, policy } from "@/trpc"

const CATEGORIES = SCHEMA.WEB.webDocumentCategories
const DOCUMENTS = SCHEMA.WEB.webDocuments
const VERSIONS = SCHEMA.WEB.webDocumentVersions

const slugSchema = z
  .string()
  .max(100)
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, "Use lowercase kebab-case")
const titleSchema = z.string().trim().min(1).max(200)
const descriptionSchema = z.string().trim().max(2000)
const idSchema = z.int32().positive() // The id columns are PostgreSQL integers.
const orderSchema = z
  .array(idSchema)
  .min(1)
  .refine((ids) => new Set(ids).size === ids.length, "Duplicate ids")

const documentFileSchema = z
  .file()
  .mime(["application/pdf"])
  .min(1)
  .max(10 * 1024 * 1024)

const versionFormSchema = z.object({
  documentId: z.coerce.number<string>().pipe(idSchema),
  version: z.string().trim().min(1).max(50),
  date: z.iso.date(),
  file: documentFileSchema,
})

const versionSchema = z.object({ id: z.number(), version: z.string(), date: z.string(), file: z.string() })
const categoryRowSchema = z.object({
  id: z.number(),
  slug: z.string(),
  title: z.string(),
  description: z.string(),
  position: z.number(),
  /** False for "Non pubblicati": its documents open from a direct link but the website does not list them. */
  listed: z.boolean(),
})
const documentRowSchema = z.object({
  id: z.number(),
  categoryId: z.number(),
  slug: z.string(),
  title: z.string(),
  description: z.string().nullable(),
  position: z.number(),
})

const versionColumns = { id: VERSIONS.id, version: VERSIONS.version, date: VERSIONS.date, file: VERSIONS.file }
const categoryColumns = {
  id: CATEGORIES.id,
  slug: CATEGORIES.slug,
  title: CATEGORIES.title,
  description: CATEGORIES.description,
  position: CATEGORIES.position,
  listed: CATEGORIES.listed,
}
const documentColumns = {
  id: DOCUMENTS.id,
  categoryId: DOCUMENTS.categoryId,
  slug: DOCUMENTS.slug,
  title: DOCUMENTS.title,
  description: DOCUMENTS.description,
  position: DOCUMENTS.position,
}
/** Newest first: the greatest date, then the greatest id. */
const newestFirst = [desc(VERSIONS.date), desc(VERSIONS.id)]

type Tx = Parameters<Parameters<typeof DB.transaction>[0]>[0]

/** The unique constraint a write violated (SQLSTATE 23505), looking through the driver's error wrappers. */
function violatedUnique(error: unknown): string | null {
  for (let cause = error; cause && typeof cause === "object"; cause = (cause as { cause?: unknown }).cause)
    if ("errno" in cause && cause.errno === "23505" && "constraint" in cause) return String(cause.constraint)
  return null
}

/** Maps a concurrent write that took the same slug to DUPLICATE_SLUG, rethrowing anything else. */
function duplicateSlug(table: string) {
  return (error: unknown) => {
    if (violatedUnique(error) === `${table}_slug_unique`) return { error: "DUPLICATE_SLUG" as const }
    throw error
  }
}

/** Deletes files whose rows are already gone; a failure is logged, not reported to the caller. */
async function deleteBlobs(files: string[]) {
  const results = await Promise.allSettled(files.map((file) => deleteBlob(file)))
  for (const [index, result] of results.entries())
    if (result.status === "rejected")
      logger.error({ err: result.reason, file: files[index] }, "[documents] could not delete a blob")
}

/**
 * The uploaded bytes, checked to be a readable PDF with pages: the browser's MIME type is only a claim. Encrypted PDFs
 * are accepted, as official documents are often permission-restricted.
 */
async function readPdf(file: File) {
  const bytes = new Uint8Array(await file.arrayBuffer())
  let pages = 0
  if (Buffer.from(bytes.subarray(0, 5)).toString("latin1") === "%PDF-")
    try {
      const pdf = await PDFDocument.load(bytes, {
        ignoreEncryption: true,
        updateMetadata: false,
        throwOnInvalidObject: false,
      })
      pages = pdf.getPageCount()
    } catch {}
  if (!pages) throw new TRPCError({ code: "BAD_REQUEST", message: "The file is not a readable PDF." })
  return Buffer.from(bytes)
}

const sameIds = (a: number[], b: number[]) => a.length === b.length && new Set([...a, ...b]).size === a.length

/** Serialises changes to the list of categories (creation and reordering), which row locks cannot cover. */
const lockCategoryList = (tx: Tx) => tx.execute(sql`select pg_advisory_xact_lock(hashtext('web_document_categories'))`)

// Protects a document's category while its move/delete acquires category locks in id order.
const lockDocument = (tx: Tx, id: number) =>
  tx.execute(sql`select pg_advisory_xact_lock(hashtext('web_documents'), ${id})`)

/**
 * Locks categories in id order. A category's row lock guards its list of documents: creating, moving and
 * reordering documents, and deleting the category, all take it first.
 */
async function lockCategories(tx: Tx, ids: number[]) {
  const rows = await tx
    .select({ id: CATEGORIES.id })
    .from(CATEGORIES)
    .where(inArray(CATEGORIES.id, ids))
    .orderBy(asc(CATEGORIES.id))
    .for("update")
  return new Set(rows.map((row) => row.id))
}

/** Every category, document and version in display order, read from one snapshot. */
async function readCatalog() {
  return DB.transaction(
    async (tx) => {
      // The unlisted category is outside the website's order: it comes after the listed ones
      const categories = await tx
        .select(categoryColumns)
        .from(CATEGORIES)
        .orderBy(desc(CATEGORIES.listed), asc(CATEGORIES.position), asc(CATEGORIES.id))
      const documents = await tx
        .select(documentColumns)
        .from(DOCUMENTS)
        .orderBy(asc(DOCUMENTS.position), asc(DOCUMENTS.id))
      const versions = await tx
        .select({ ...versionColumns, documentId: VERSIONS.documentId })
        .from(VERSIONS)
        .orderBy(...newestFirst)

      const versionsByDocument = new Map<number, z.infer<typeof versionSchema>[]>()
      for (const { documentId, ...version } of versions) {
        const list = versionsByDocument.get(documentId) ?? []
        list.push(version)
        versionsByDocument.set(documentId, list)
      }
      return categories.map((category) => ({
        ...category,
        documents: documents
          .filter((document) => document.categoryId === category.id)
          .map(({ categoryId: _, ...document }) => ({
            ...document,
            versions: versionsByDocument.get(document.id) ?? [],
          })),
      }))
    },
    { isolationLevel: "repeatable read", accessMode: "read only" }
  )
}

async function slugTaken(tx: Tx, table: typeof CATEGORIES | typeof DOCUMENTS, slug: string, exceptId?: number) {
  const [row] = await tx
    .select({ id: table.id })
    .from(table)
    .where(exceptId === undefined ? eq(table.slug, slug) : and(eq(table.slug, slug), ne(table.id, exceptId)))
    .limit(1)
  return !!row
}

/** The position after the last document of a category. */
async function nextDocumentPosition(tx: Tx, categoryId: number) {
  const [{ last }] = await tx
    .select({ last: max(DOCUMENTS.position) })
    .from(DOCUMENTS)
    .where(eq(DOCUMENTS.categoryId, categoryId))
  return last === null ? 0 : last + 1
}

const categoryTarget = (row: { id: number; title: string }) => ({
  type: "web.documentCategory",
  id: row.id,
  label: row.title,
})
const documentTarget = (row: { id: number; title: string }) => ({ type: "web.document", id: row.id, label: row.title })

// Audit states are set once a transaction has committed, and only for calls that changed something.
export default createTRPCRouter({
  getCatalog: policy(publicData)
    .output(
      z.array(
        categoryRowSchema.extend({
          documents: z.array(documentRowSchema.omit({ categoryId: true }).extend({ latest: versionSchema })),
        })
      )
    )
    .query(async () => {
      const catalog = await readCatalog()
      return catalog
        .map(({ documents, ...category }) => ({
          ...category,
          documents: documents.flatMap(({ versions, ...document }) =>
            versions.length ? [{ ...document, latest: versions[0] }] : []
          ),
        }))
        .filter((category) => category.listed && category.documents.length > 0)
    }),

  getDocument: policy(publicData)
    .input(z.object({ slug: slugSchema }))
    .output(
      documentRowSchema
        .omit({ categoryId: true, position: true })
        .extend({
          category: categoryRowSchema.pick({ id: true, slug: true, title: true, listed: true }),
          latest: versionSchema,
          versions: z.array(versionSchema),
        })
        .nullable()
    )
    .query(async ({ input }) => {
      return DB.transaction(
        async (tx) => {
          const [document] = await tx
            .select({
              id: DOCUMENTS.id,
              slug: DOCUMENTS.slug,
              title: DOCUMENTS.title,
              description: DOCUMENTS.description,
              category: {
                id: CATEGORIES.id,
                slug: CATEGORIES.slug,
                title: CATEGORIES.title,
                listed: CATEGORIES.listed,
              },
            })
            .from(DOCUMENTS)
            .innerJoin(CATEGORIES, eq(DOCUMENTS.categoryId, CATEGORIES.id))
            .where(eq(DOCUMENTS.slug, input.slug))
            .limit(1)
          if (!document) return null
          const versions = await tx
            .select(versionColumns)
            .from(VERSIONS)
            .where(eq(VERSIONS.documentId, document.id))
            .orderBy(...newestFirst)
          if (!versions.length) return null
          return { ...document, latest: versions[0], versions }
        },
        { isolationLevel: "repeatable read", accessMode: "read only" }
      )
    }),

  getAdminCatalog: policy(dashboard("admin:access"))
    .output(
      z.array(
        categoryRowSchema.extend({
          documents: z.array(documentRowSchema.omit({ categoryId: true }).extend({ versions: z.array(versionSchema) })),
        })
      )
    )
    .query(async () => readCatalog()),

  createCategory: policy(dashboard("web:content:write"))
    .meta(audit.full())
    .input(z.object({ slug: slugSchema, title: titleSchema, description: descriptionSchema }))
    .mutation(async ({ input, ctx }) => {
      const result = await DB.transaction(async (tx) => {
        await lockCategoryList(tx)
        const [{ last }] = await tx
          .select({ last: max(CATEGORIES.position) })
          .from(CATEGORIES)
          .where(eq(CATEGORIES.listed, true))
        const [row] = await tx
          .insert(CATEGORIES)
          .values({ ...input, position: last === null ? 0 : last + 1, ...createdByColumns(authorOf(ctx.actor)) })
          .onConflictDoNothing({ target: CATEGORIES.slug })
          .returning(categoryColumns)
        if (!row) return { error: "DUPLICATE_SLUG" as const }
        return row
      })
      if (!("error" in result)) ctx.audit.set({ target: categoryTarget(result), after: result })
      return result
    }),

  updateCategory: policy(dashboard("web:content:write"))
    .meta(audit.full())
    .input(
      z.object({
        id: idSchema,
        slug: slugSchema.optional(),
        title: titleSchema.optional(),
        description: descriptionSchema.optional(),
      })
    )
    .mutation(async ({ input, ctx }) => {
      const { id, ...fields } = input
      const result = await DB.transaction(async (tx) => {
        const [before] = await tx.select(categoryColumns).from(CATEGORIES).where(eq(CATEGORIES.id, id)).for("update")
        if (!before) return { error: "NOT_FOUND" as const }
        if (fields.slug !== undefined && (await slugTaken(tx, CATEGORIES, fields.slug, id)))
          return { error: "DUPLICATE_SLUG" as const }
        const [row] = await tx
          .update(CATEGORIES)
          .set({ ...fields, ...modifiedByColumns(authorOf(ctx.actor)) })
          .where(eq(CATEGORIES.id, id))
          .returning(categoryColumns)
        if (!row) return { error: "NOT_FOUND" as const }
        return { before, row }
      }).catch(duplicateSlug("web_document_categories"))
      if (result.error) return { error: result.error }
      ctx.audit.set({ target: categoryTarget(result.row), before: result.before, after: result.row })
      return result.row
    }),

  deleteCategory: policy(dashboard("web:content:write"))
    .meta(audit.full())
    .input(z.object({ id: idSchema }))
    .mutation(async ({ input, ctx }) => {
      const result = await DB.transaction(async (tx) => {
        if (!(await lockCategories(tx, [input.id])).has(input.id)) return { error: "NOT_FOUND" as const }
        // "Non pubblicati" is the only place for unlisted documents: it stays, even when empty
        const [category] = await tx
          .select({ listed: CATEGORIES.listed })
          .from(CATEGORIES)
          .where(eq(CATEGORIES.id, input.id))
        if (!category?.listed) return { error: "CATEGORY_PROTECTED" as const }
        const [document] = await tx
          .select({ id: DOCUMENTS.id })
          .from(DOCUMENTS)
          .where(eq(DOCUMENTS.categoryId, input.id))
          .limit(1)
        if (document) return { error: "CATEGORY_NOT_EMPTY" as const }
        const [deleted] = await tx.delete(CATEGORIES).where(eq(CATEGORIES.id, input.id)).returning(categoryColumns)
        return { deleted }
      })
      if (result.error) return { error: result.error }
      ctx.audit.set({
        target: { type: "web.documentCategory", id: input.id, label: result.deleted?.title },
        before: result.deleted,
      })
      return { error: null }
    }),

  reorderCategories: policy(dashboard("web:content:write"))
    .meta(audit.full())
    .input(z.object({ ids: orderSchema }))
    .mutation(async ({ input, ctx }) => {
      const result = await DB.transaction(async (tx) => {
        await lockCategoryList(tx)
        const current = await tx
          .select({ id: CATEGORIES.id, listed: CATEGORIES.listed })
          .from(CATEGORIES)
          .orderBy(asc(CATEGORIES.id))
          .for("update")
        // The order covers the listed categories. An unlisted one in the list (from a dashboard that predates it) is
        // skipped: it keeps its place after them.
        const unlisted = new Set(current.filter((row) => !row.listed).map((row) => row.id))
        const ids = input.ids.filter((id) => !unlisted.has(id))
        // Nothing left to order (only the unlisted category was sent) is not a reorder either
        if (
          !ids.length ||
          !sameIds(
            current.filter((row) => row.listed).map((row) => row.id),
            ids
          )
        )
          return { error: "INVALID_ORDER" as const }
        const order = () =>
          tx
            .select({ id: CATEGORIES.id, title: CATEGORIES.title, position: CATEGORIES.position })
            .from(CATEGORIES)
            .where(eq(CATEGORIES.listed, true))
            .orderBy(asc(CATEGORIES.position), asc(CATEGORIES.id))
        const before = await order()
        for (const [position, id] of ids.entries())
          await tx.update(CATEGORIES).set({ position }).where(eq(CATEGORIES.id, id))
        return { before, after: await order() }
      })
      if (result.error) return { error: result.error }
      ctx.audit.set({
        target: { type: "web.documentCategories", id: "order", label: "Document categories order" },
        before: result.before,
        after: result.after,
      })
      return { error: null }
    }),

  createDocument: policy(dashboard("web:content:write"))
    .meta(audit.full())
    .input(
      z.object({
        categoryId: idSchema,
        slug: slugSchema,
        title: titleSchema,
        description: descriptionSchema.nullish(),
      })
    )
    .mutation(async ({ input, ctx }) => {
      const result = await DB.transaction(async (tx) => {
        if (!(await lockCategories(tx, [input.categoryId])).has(input.categoryId))
          return { error: "CATEGORY_NOT_FOUND" as const }
        const [row] = await tx
          .insert(DOCUMENTS)
          .values({
            ...input,
            description: input.description || null,
            position: await nextDocumentPosition(tx, input.categoryId),
            ...createdByColumns(authorOf(ctx.actor)),
          })
          .onConflictDoNothing({ target: DOCUMENTS.slug })
          .returning(documentColumns)
        if (!row) return { error: "DUPLICATE_SLUG" as const }
        return row
      })
      if (!("error" in result)) ctx.audit.set({ target: documentTarget(result), after: result })
      return result
    }),

  updateDocument: policy(dashboard("web:content:write"))
    .meta(audit.full())
    .input(
      z.object({
        id: idSchema,
        categoryId: idSchema.optional(),
        slug: slugSchema.optional(),
        title: titleSchema.optional(),
        description: descriptionSchema.nullish(),
      })
    )
    .mutation(async ({ input, ctx }) => {
      const { id, categoryId, description, ...fields } = input
      const result = await DB.transaction(async (tx) => {
        await lockDocument(tx, id)
        const [before] = await tx.select(documentColumns).from(DOCUMENTS).where(eq(DOCUMENTS.id, id))
        if (!before) return { error: "NOT_FOUND" as const }
        const locked = await lockCategories(tx, [before.categoryId, categoryId ?? before.categoryId])
        if (categoryId !== undefined && !locked.has(categoryId)) return { error: "CATEGORY_NOT_FOUND" as const }
        const moving = categoryId !== undefined && categoryId !== before.categoryId
        if (fields.slug !== undefined && (await slugTaken(tx, DOCUMENTS, fields.slug, id)))
          return { error: "DUPLICATE_SLUG" as const }
        const [row] = await tx
          .update(DOCUMENTS)
          .set({
            ...fields,
            ...(description !== undefined ? { description: description || null } : {}),
            // A document moved to another category goes last in it.
            ...(moving ? { categoryId, position: await nextDocumentPosition(tx, categoryId) } : {}),
            ...modifiedByColumns(authorOf(ctx.actor)),
          })
          .where(eq(DOCUMENTS.id, id))
          .returning(documentColumns)
        if (!row) return { error: "NOT_FOUND" as const }
        return { before, row }
      }).catch(duplicateSlug("web_documents"))
      if (result.error) return { error: result.error }
      ctx.audit.set({ target: documentTarget(result.row), before: result.before, after: result.row })
      return result.row
    }),

  deleteDocument: policy(dashboard("web:content:write"))
    .meta(audit.full())
    .input(z.object({ id: idSchema }))
    .mutation(async ({ input, ctx }) => {
      const deleted = await DB.transaction(async (tx) => {
        await lockDocument(tx, input.id)
        const [document] = await tx.select(documentColumns).from(DOCUMENTS).where(eq(DOCUMENTS.id, input.id))
        if (!document) return null
        await lockCategories(tx, [document.categoryId])
        // Wait for in-flight version uploads before removing their document.
        await tx.select({ id: DOCUMENTS.id }).from(DOCUMENTS).where(eq(DOCUMENTS.id, input.id)).for("update")
        const versions = await tx.delete(VERSIONS).where(eq(VERSIONS.documentId, input.id)).returning(versionColumns)
        await tx.delete(DOCUMENTS).where(eq(DOCUMENTS.id, input.id))
        return { document, versions }
      })
      if (!deleted) return { error: "NOT_FOUND" as const }
      ctx.audit.set({
        target: documentTarget(deleted.document),
        before: { ...deleted.document, versions: deleted.versions },
      })
      await deleteBlobs(deleted.versions.map((version) => version.file))
      return { error: null }
    }),

  reorderDocuments: policy(dashboard("web:content:write"))
    .meta(audit.full())
    .input(z.object({ categoryId: idSchema, ids: orderSchema }))
    .mutation(async ({ input, ctx }) => {
      const result = await DB.transaction(async (tx) => {
        if (!(await lockCategories(tx, [input.categoryId])).has(input.categoryId))
          return { error: "INVALID_ORDER" as const }
        const order = () =>
          tx
            .select({ id: DOCUMENTS.id, title: DOCUMENTS.title, position: DOCUMENTS.position })
            .from(DOCUMENTS)
            .where(eq(DOCUMENTS.categoryId, input.categoryId))
            .orderBy(asc(DOCUMENTS.position), asc(DOCUMENTS.id))
        const before = await order()
        if (
          !sameIds(
            before.map((row) => row.id),
            input.ids
          )
        )
          return { error: "INVALID_ORDER" as const }
        for (const [position, id] of input.ids.entries())
          await tx.update(DOCUMENTS).set({ position }).where(eq(DOCUMENTS.id, id))
        return { before, after: await order() }
      })
      if (result.error) return { error: result.error }
      ctx.audit.set({
        target: { type: "web.documentCategory", id: input.categoryId, label: "Documents order" },
        before: result.before,
        after: result.after,
      })
      return { error: null }
    }),

  addVersion: policy(dashboard("web:content:write"))
    .meta(audit.full())
    .input(
      z
        .instanceof(FormData)
        .transform((fd): Record<string, string | File> => Object.fromEntries(fd.entries()))
        .pipe(versionFormSchema)
    )
    .mutation(async ({ input, ctx }) => {
      const { documentId, version, date, file } = input
      const author = createdByColumns(authorOf(ctx.actor))
      const bytes = await readPdf(file)

      const [document] = await DB.select({ id: DOCUMENTS.id, title: DOCUMENTS.title })
        .from(DOCUMENTS)
        .where(eq(DOCUMENTS.id, documentId))
      if (!document) return { error: "NOT_FOUND" as const }
      ctx.audit.set({ target: documentTarget(document) })
      const [existing] = await DB.select({ id: VERSIONS.id })
        .from(VERSIONS)
        .where(and(eq(VERSIONS.documentId, documentId), eq(VERSIONS.version, version)))
      if (existing) return { error: "DUPLICATE_VERSION" as const }

      const uploadedFile = await uploadBlob(bytes, "pdf", "application/pdf")
      // The document may have been deleted, or the version added, while the file was uploading.
      const result = await DB.transaction(async (tx) => {
        const [locked] = await tx
          .select({ id: DOCUMENTS.id })
          .from(DOCUMENTS)
          .where(eq(DOCUMENTS.id, documentId))
          .for("share")
        if (!locked) return { error: "NOT_FOUND" as const }
        const [row] = await tx
          .insert(VERSIONS)
          .values({ documentId, version, date, file: uploadedFile.url, ...author })
          .onConflictDoNothing({ target: [VERSIONS.documentId, VERSIONS.version] })
          .returning(versionColumns)
        return row ?? { error: "DUPLICATE_VERSION" as const }
      }).catch(async (error) => {
        // No row references the file: remove it before reporting the failure.
        await deleteBlobs([uploadedFile.url])
        throw error
      })
      if ("error" in result) await deleteBlobs([uploadedFile.url])
      else ctx.audit.set({ after: result })
      return result
    }),

  deleteVersion: policy(dashboard("web:content:write"))
    .meta(audit.full())
    .input(z.object({ id: idSchema }))
    .mutation(async ({ input, ctx }) => {
      const [deleted] = await DB.delete(VERSIONS)
        .where(eq(VERSIONS.id, input.id))
        .returning({ ...versionColumns, documentId: VERSIONS.documentId })
      if (!deleted) return { error: "NOT_FOUND" as const }
      ctx.audit.set({ target: { type: "web.document", id: deleted.documentId }, before: deleted })
      await deleteBlobs([deleted.file])
      return { error: null }
    }),
})
