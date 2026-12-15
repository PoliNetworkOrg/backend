import { asc, eq, inArray, max, sql } from "drizzle-orm"
import z from "zod"
import { audit } from "@/audit/option"
import { DB, SCHEMA } from "@/db"
import { authorOf, createdByColumns, modifiedByColumns } from "@/idp/author"
import { dashboard, publicData } from "@/idp/policies"
import { createTRPCRouter, policy } from "@/trpc"
import { listOrder } from "@/utils/db"

const FAQS = SCHEMA.WEB.faqs

const FAQ_CATEGORIES = SCHEMA.WEB.faqCategories
const FEATURED = SCHEMA.WEB.freshmanFaqs

type Tx = Parameters<Parameters<typeof DB.transaction>[0]>[0]

const idSchema = z.int32().positive() // The id columns are PostgreSQL integers.
const orderSchema = z
  .array(idSchema)
  .min(1)
  .refine((ids) => new Set(ids).size === ids.length, "Duplicate ids")

const sameIds = (a: number[], b: number[]) => a.length === b.length && new Set([...a, ...b]).size === a.length

/** Serialises changes to the list of categories (creation and reordering), which row locks cannot cover. */
const lockCategoryList = (tx: Tx) => tx.execute(sql`select pg_advisory_xact_lock(hashtext('web_faq_categories'))`)

// Protects an FAQ's category while its move acquires category locks in id order.
const lockFaq = (tx: Tx, id: number) => tx.execute(sql`select pg_advisory_xact_lock(hashtext('web_faqs'), ${id})`)

/**
 * Locks categories in id order. A category's row lock guards its list of FAQs: creating, moving and reordering
 * FAQs all take it first.
 */
async function lockCategories(tx: Tx, ids: number[]) {
  const rows = await tx
    .select({ id: FAQ_CATEGORIES.id })
    .from(FAQ_CATEGORIES)
    .where(inArray(FAQ_CATEGORIES.id, ids))
    .orderBy(asc(FAQ_CATEGORIES.id))
    .for("update")
  return new Set(rows.map((row) => row.id))
}

/** The position after the last FAQ of a category. */
async function nextFaqPosition(tx: Tx, categoryId: number) {
  const [{ last }] = await tx
    .select({ last: max(FAQS.position) })
    .from(FAQS)
    .where(eq(FAQS.categoryId, categoryId))
  return last === null ? 0 : last + 1
}

export default createTRPCRouter({
  getAllFaqs: policy(publicData)
    .output(
      z.array(
        z.object({
          categoryId: z.number(),
          titleIt: z.string(),
          titleEn: z.string(),
          icon: z.string().nullable(),
          faqs: z.array(
            z.object({
              faqId: z.number(),
              titleIt: z.string(),
              titleEn: z.string(),
              descriptionIt: z.string(),
              descriptionEn: z.string(),
            })
          ),
        })
      )
    )
    .query(async () => {
      const { faqs, categories } = await DB.transaction(
        async (tx) => ({
          faqs: await tx.select().from(FAQS).orderBy(asc(FAQS.position), asc(FAQS.id)),
          categories: await tx
            .select()
            .from(FAQ_CATEGORIES)
            .orderBy(asc(FAQ_CATEGORIES.position), asc(FAQ_CATEGORIES.id)),
        }),
        { isolationLevel: "repeatable read", accessMode: "read only" }
      )

      const result = categories.map((c) => ({
        categoryId: c.id,
        titleIt: c.titleIt,
        titleEn: c.titleEn,
        icon: c.icon,
        faqs: faqs
          .filter((f) => f.categoryId === c.id)
          .map((f) => ({
            faqId: f.id,
            titleIt: f.titleIt,
            titleEn: f.titleEn,
            descriptionIt: f.descriptionIt,
            descriptionEn: f.descriptionEn,
          })),
      }))

      return result
    }),

  addFaqs: policy(dashboard("web:content:write"))
    .meta(audit.full())
    .input(
      z.object({
        titleIt: z.string(),
        titleEn: z.string(),
        descriptionIt: z.string(),
        descriptionEn: z.string(),
        categoryId: z.number(),
      })
    )
    .mutation(async ({ input, ctx }) => {
      const { titleIt, titleEn, descriptionIt, descriptionEn, categoryId } = input

      const res = await DB.transaction(async (tx) => {
        // A new FAQ goes last in its category.
        await lockCategories(tx, [categoryId])
        const [row] = await tx
          .insert(FAQS)
          .values({
            titleIt,
            titleEn,
            descriptionIt,
            descriptionEn,
            categoryId,
            position: await nextFaqPosition(tx, categoryId),
            ...createdByColumns(authorOf(ctx.actor)),
          })
          .returning()
        return row
      })

      ctx.audit.set({ target: { type: "web.faq", id: res.id, label: res.titleIt }, after: res })
      return res
    }),

  addFaqsCategory: policy(dashboard("web:content:write"))
    .meta(audit.full())
    .input(
      z.object({
        titleIt: z.string(),
        titleEn: z.string(),
        icon: z.string().nullable(),
      })
    )
    .mutation(async ({ input, ctx }) => {
      const { titleIt, titleEn, icon } = input

      const res = await DB.transaction(async (tx) => {
        // A new category goes last.
        await lockCategoryList(tx)
        const [{ last }] = await tx.select({ last: max(FAQ_CATEGORIES.position) }).from(FAQ_CATEGORIES)
        const [row] = await tx
          .insert(FAQ_CATEGORIES)
          .values({
            titleIt,
            titleEn,
            icon,
            position: last === null ? 0 : last + 1,
            ...createdByColumns(authorOf(ctx.actor)),
          })
          .returning()
        return row
      })

      ctx.audit.set({ target: { type: "web.faqCategory", id: res.id, label: res.titleIt }, after: res })
      return res
    }),

  editFaqs: policy(dashboard("web:content:write"))
    .meta(audit.full())
    .input(
      z.object({
        id: z.number(),
        titleIt: z.string(),
        titleEn: z.string(),
        descriptionIt: z.string(),
        descriptionEn: z.string(),
        categoryId: z.number(),
      })
    )
    .mutation(async ({ input, ctx }) => {
      const { id, titleIt, titleEn, descriptionIt, descriptionEn, categoryId } = input

      const { before, res } = await DB.transaction(async (tx) => {
        await lockFaq(tx, id)
        const [current] = await tx.select({ categoryId: FAQS.categoryId }).from(FAQS).where(eq(FAQS.id, id))
        if (current) await lockCategories(tx, [current.categoryId, categoryId])
        const [before] = await tx.select().from(FAQS).where(eq(FAQS.id, id)).limit(1).for("update")
        if (!before) return { before, res: undefined }
        const moving = categoryId !== before.categoryId
        const [res] = await tx
          .update(FAQS)
          .set({
            titleIt,
            titleEn,
            descriptionIt,
            descriptionEn,
            categoryId,
            // An FAQ moved to another category goes last in it.
            ...(moving ? { position: await nextFaqPosition(tx, categoryId) } : {}),
            ...modifiedByColumns(authorOf(ctx.actor)),
          })
          .where(eq(FAQS.id, id))
          .returning()

        return { before, res }
      })

      ctx.audit.set({ target: { type: "web.faq", id, label: res?.titleIt ?? before?.titleIt }, before, after: res })
      if (!res) return { error: "NOT_FOUND" }
      return res
    }),

  editFaqsCategory: policy(dashboard("web:content:write"))
    .meta(audit.full())
    .input(
      z.object({
        id: z.number(),
        titleIt: z.string(),
        titleEn: z.string(),
        icon: z.string().nullable(),
      })
    )
    .mutation(async ({ input, ctx }) => {
      const { id, titleIt, titleEn, icon } = input

      const { before, res } = await DB.transaction(async (tx) => {
        const [before] = await tx.select().from(FAQ_CATEGORIES).where(eq(FAQ_CATEGORIES.id, id)).limit(1).for("update")
        if (!before) return { before, res: undefined }
        const [res] = await tx
          .update(FAQ_CATEGORIES)
          .set({
            titleIt,
            titleEn,
            icon,
            ...modifiedByColumns(authorOf(ctx.actor)),
          })
          .where(eq(FAQ_CATEGORIES.id, id))
          .returning()

        return { before, res }
      })

      ctx.audit.set({
        target: { type: "web.faqCategory", id, label: res?.titleIt ?? before?.titleIt },
        before,
        after: res,
      })
      if (!res) return { error: "NOT_FOUND" }
      return res
    }),

  reorderFaqsCategories: policy(dashboard("web:content:write"))
    .meta(audit.full())
    .input(z.object({ ids: orderSchema }))
    .mutation(async ({ input, ctx }) => {
      const result = await DB.transaction(async (tx) => {
        await lockCategoryList(tx)
        const current = await tx
          .select({ id: FAQ_CATEGORIES.id })
          .from(FAQ_CATEGORIES)
          .orderBy(asc(FAQ_CATEGORIES.id))
          .for("update")
        if (
          !sameIds(
            current.map((row) => row.id),
            input.ids
          )
        )
          return { error: "INVALID_ORDER" as const }
        const order = () =>
          tx
            .select({ id: FAQ_CATEGORIES.id, titleIt: FAQ_CATEGORIES.titleIt, position: FAQ_CATEGORIES.position })
            .from(FAQ_CATEGORIES)
            .orderBy(asc(FAQ_CATEGORIES.position), asc(FAQ_CATEGORIES.id))
        const before = await order()
        const saved = listOrder(input.ids)
        await tx
          .update(FAQ_CATEGORIES)
          .set({ position: saved.position })
          .from(saved.source)
          .where(eq(FAQ_CATEGORIES.id, saved.id))
        return { before, after: await order() }
      })
      if (result.error) return { error: result.error }
      ctx.audit.set({
        target: { type: "web.faqCategories", id: "order", label: "FAQ categories order" },
        before: result.before,
        after: result.after,
      })
      return { error: null }
    }),

  reorderFaqs: policy(dashboard("web:content:write"))
    .meta(audit.full())
    .input(z.object({ categoryId: idSchema, ids: orderSchema }))
    .mutation(async ({ input, ctx }) => {
      const result = await DB.transaction(async (tx) => {
        if (!(await lockCategories(tx, [input.categoryId])).has(input.categoryId))
          return { error: "INVALID_ORDER" as const }
        const order = () =>
          tx
            .select({ id: FAQS.id, titleIt: FAQS.titleIt, position: FAQS.position })
            .from(FAQS)
            .where(eq(FAQS.categoryId, input.categoryId))
            .orderBy(asc(FAQS.position), asc(FAQS.id))
        const before = await order()
        if (
          !sameIds(
            before.map((row) => row.id),
            input.ids
          )
        )
          return { error: "INVALID_ORDER" as const }
        const saved = listOrder(input.ids)
        await tx.update(FAQS).set({ position: saved.position }).from(saved.source).where(eq(FAQS.id, saved.id))
        return { before, after: await order() }
      })
      if (result.error) return { error: result.error }
      ctx.audit.set({
        target: { type: "web.faqCategory", id: input.categoryId, label: "FAQs order" },
        before: result.before,
        after: result.after,
      })
      return { error: null }
    }),

  deleteFaqs: policy(dashboard("web:content:write"))
    .meta(audit.full())
    .input(
      z.object({
        id: z.number(),
      })
    )
    .mutation(async ({ input, ctx }) => {
      const { id } = input
      return DB.transaction(async (tx) => {
        // Match selectFaq's lock order so a FAQ cannot become selected between this check and deletion.
        await tx.execute(sql`LOCK TABLE ${FEATURED} IN SHARE ROW EXCLUSIVE MODE`)
        const [featured] = await tx
          .select({ position: FEATURED.position })
          .from(FEATURED)
          .where(eq(FEATURED.faqId, id))
          .limit(1)
        if (featured) return { error: "FEATURED_FAQ" }
        const deleted = await tx.delete(FAQS).where(eq(FAQS.id, id)).returning()
        ctx.audit.set({ target: { type: "web.faq", id, label: deleted[0]?.titleIt }, before: deleted[0] })

        if (deleted.length === 0) return { error: "NOT_FOUND" }
        return { error: null }
      })
    }),

  deleteFaqsCategory: policy(dashboard("web:content:write"))
    .meta(audit.full())
    .input(
      z.object({
        id: z.number(),
      })
    )
    .mutation(async ({ input, ctx }) => {
      const { id } = input
      return DB.transaction(async (tx) => {
        await tx.execute(sql`LOCK TABLE ${FEATURED} IN SHARE ROW EXCLUSIVE MODE`)
        const [featured] = await tx
          .select({ position: FEATURED.position })
          .from(FEATURED)
          .innerJoin(FAQS, eq(FEATURED.faqId, FAQS.id))
          .where(eq(FAQS.categoryId, id))
          .limit(1)
        if (featured) return { error: "FEATURED_FAQ" }
        const deleted = await tx.delete(FAQ_CATEGORIES).where(eq(FAQ_CATEGORIES.id, id)).returning()
        ctx.audit.set({ target: { type: "web.faqCategory", id, label: deleted[0]?.titleIt }, before: deleted[0] })

        if (deleted.length === 0) return { error: "NOT_FOUND" }
        return { error: null }
      })
    }),
})
