import { bigint, integer, text } from "drizzle-orm/pg-core"
import { authorSubColumns, hasCreator, timeColumns } from "@/db/columns"
import { createTable } from "../create-table"

export const projectsCategories = ["news", "deprecated", "general"] as const

export type ProjectCategory = (typeof projectsCategories)[number]

export const projects = createTable.web(
  "projects",
  {
    id: integer().primaryKey().generatedAlwaysAsIdentity(),
    title: text("title").notNull(),
    /** The project's page on the website, `/progetti/<slug>`; see `projectSlugSchema` for its rule. */
    slug: text("slug").notNull().unique(),
    descriptionIt: text("description_it").notNull(),
    descriptionEn: text("description_en").notNull(),
    logo: text("logo"),
    link: text("link"),
    category: text("category", { enum: projectsCategories }).notNull().default("general"),
    order: integer("order").notNull().default(0),
    legacyCreatedByTgId: bigint("legacy_created_by_tg_id", { mode: "number" }),
    legacyModifiedByTgId: bigint("legacy_modified_by_tg_id", { mode: "number" }),
    ...authorSubColumns,
    ...timeColumns,
  },
  (t) => [hasCreator("web_projects", t)]
)

/** Ways to use or get a project, shown on its detail page: the web app, a Telegram bot or channel, a platform download or the source code. */
export const projectResourceKinds = [
  "web",
  "telegram",
  "windows",
  "macos",
  "linux",
  "android",
  "ios",
  "source",
] as const

export type ProjectResourceKind = (typeof projectResourceKinds)[number]

export const projectResources = createTable.web(
  "project_resources",
  {
    id: integer().primaryKey().generatedAlwaysAsIdentity(),
    projectId: integer("project_id")
      .references(() => projects.id, { onDelete: "cascade" })
      .notNull(),
    kind: text("kind", { enum: projectResourceKinds }).notNull(),
    url: text("url").notNull(),
    /** Tells apart two resources of the same kind ("x64", "ARM64"); shown beside the kind. */
    labelIt: text("label_it"),
    /** The label in English; the website falls back to the Italian one when it is empty. */
    labelEn: text("label_en"),
    order: integer("order").notNull().default(0),
    legacyCreatedByTgId: bigint("legacy_created_by_tg_id", { mode: "number" }),
    legacyModifiedByTgId: bigint("legacy_modified_by_tg_id", { mode: "number" }),
    ...authorSubColumns,
    ...timeColumns,
  },
  (t) => [hasCreator("web_project_resources", t)]
)
