import { sql } from "drizzle-orm"
import { bigint, check, foreignKey, index, integer, text, unique } from "drizzle-orm/pg-core"
import { authorSubColumns, hasCreator, timeColumns } from "@/db/columns"
import { createTable } from "../create-table"
import { persons } from "../people"

/**
 * The icons a section can show; the website and the dashboard map each one to an icon of their own. The first six are
 * the ones the legacy role groups could have.
 */
export const acknowledgementIcons = [
  "settings",
  "palette",
  "code",
  "smile",
  "users",
  "megaphone",
  "server",
  "shield",
  "book",
  "camera",
  "heart",
  "star",
] as const
export type AcknowledgementIcon = (typeof acknowledgementIcons)[number]

/**
 * A project of the website's acknowledgements page (`/ringraziamenti`): "Redesign Sito Web", "PoliNetwork Auth"…,
 * shown in `position` order. Its people are listed in its sections, or directly under it when it has none.
 */
export const acknowledgementProjects = createTable.web(
  "acknowledgement_projects",
  {
    id: integer().primaryKey().generatedAlwaysAsIdentity(),
    /** Italian; `nameEn` is the English one, empty until translated. */
    name: text("name").notNull(),
    nameEn: text("name_en").notNull().default(""),
    /** Where the project's name links to; none leaves it plain text. */
    url: text("url"),
    position: integer("position").notNull().default(0),
    legacyKind: text("legacy_kind", { enum: ["website", "unnamed"] }),
    legacyCreatedByTgId: bigint("legacy_created_by_tg_id", { mode: "number" }),
    legacyModifiedByTgId: bigint("legacy_modified_by_tg_id", { mode: "number" }),
    ...authorSubColumns,
    ...timeColumns,
  },
  (t) => [
    hasCreator("web_acknowledgement_projects", t),
    unique("web_acknowledgement_projects_legacy_kind_unique").on(t.legacyKind),
  ]
)

/** A sub-category of a project (Design, IT, Project Manager…), with an icon, in `position` order. */
export const acknowledgementSections = createTable.web(
  "acknowledgement_sections",
  {
    id: integer().primaryKey().generatedAlwaysAsIdentity(),
    projectId: integer("project_id")
      .notNull()
      .references(() => acknowledgementProjects.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    nameEn: text("name_en").notNull().default(""),
    icon: text("icon", { enum: acknowledgementIcons }).notNull(),
    position: integer("position").notNull().default(0),
    legacyCreatedByTgId: bigint("legacy_created_by_tg_id", { mode: "number" }),
    legacyModifiedByTgId: bigint("legacy_modified_by_tg_id", { mode: "number" }),
    ...authorSubColumns,
    ...timeColumns,
  },
  (t) => [
    hasCreator("web_acknowledgement_sections", t),
    index("web_acknowledgement_sections_project_id_idx").on(t.projectId),
    // The target of the credits' composite key: a credit's section belongs to the credit's project.
    unique("web_acknowledgement_sections_project_unique").on(t.id, t.projectId),
  ]
)

/**
 * A person credited in a project: in one of its sections, or directly under it (`sectionId` null). `personId` links
 * the People record whose name is shown; `name` is the name typed by hand, or the record's name when it was linked,
 * shown if the record goes away. `tag` is the small label under the name ("Main designer").
 */
export const acknowledgementCredits = createTable.web(
  "acknowledgement_credits",
  {
    id: integer().primaryKey().generatedAlwaysAsIdentity(),
    projectId: integer("project_id")
      .notNull()
      .references(() => acknowledgementProjects.id, { onDelete: "cascade" }),
    sectionId: integer("section_id"),
    personId: text("person_id").references(() => persons.id, { onDelete: "set null" }),
    name: text("name").notNull(),
    tag: text("tag"),
    /** `tag` in English; none until translated. */
    tagEn: text("tag_en"),
    // The old dashboard had one reorderable list across all projects.
    legacyPosition: integer("legacy_position"),
    // An empty string preserves an untranslated legacy credit; null uses the project's current English name.
    legacyDetailEn: text("legacy_detail_en"),
    position: integer("position").notNull().default(0),
    legacyCreatedByTgId: bigint("legacy_created_by_tg_id", { mode: "number" }),
    legacyModifiedByTgId: bigint("legacy_modified_by_tg_id", { mode: "number" }),
    ...authorSubColumns,
    ...timeColumns,
  },
  (t) => [
    hasCreator("web_acknowledgement_credits", t),
    foreignKey({
      name: "web_acknowledgement_credits_section_fk",
      columns: [t.sectionId, t.projectId],
      foreignColumns: [acknowledgementSections.id, acknowledgementSections.projectId],
    }).onDelete("cascade"),
    index("web_acknowledgement_credits_project_id_idx").on(t.projectId),
    index("web_acknowledgement_credits_section_id_idx").on(t.sectionId),
    index("web_acknowledgement_credits_person_id_idx").on(t.personId),
  ]
)

/** The two lists of the page before projects (migration 0061 copied them into the tables above). */
export const acknowledgementSectionsLegacy = ["website", "projects"] as const

/**
 * Legacy: the role groups of the website section, read by nothing since migration 0061 copied them into a project's
 * sections. Kept until that copy is verified in production; drop it in a later migration.
 */
export const acknowledgementGroups = createTable.web(
  "acknowledgement_groups",
  {
    id: integer().primaryKey().generatedAlwaysAsIdentity(),
    title: text("title").notNull(),
    titleEn: text("title_en").notNull().default(""),
    icon: text("icon").notNull(),
    position: integer("position").notNull().default(0),
    legacyCreatedByTgId: bigint("legacy_created_by_tg_id", { mode: "number" }),
    legacyModifiedByTgId: bigint("legacy_modified_by_tg_id", { mode: "number" }),
    ...authorSubColumns,
    ...timeColumns,
  },
  (t) => [hasCreator("web_acknowledgement_groups", t)]
)

/** Legacy: the people of the page before projects, read by nothing since migration 0061. See `acknowledgementGroups`. */
export const acknowledgements = createTable.web(
  "acknowledgements",
  {
    id: integer().primaryKey().generatedAlwaysAsIdentity(),
    section: text("section", { enum: acknowledgementSectionsLegacy }).notNull(),
    groupId: integer("group_id").references(() => acknowledgementGroups.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    detail: text("detail"),
    detailEn: text("detail_en"),
    position: integer("position").notNull().default(0),
    legacyCreatedByTgId: bigint("legacy_created_by_tg_id", { mode: "number" }),
    legacyModifiedByTgId: bigint("legacy_modified_by_tg_id", { mode: "number" }),
    ...authorSubColumns,
    ...timeColumns,
  },
  (t) => [
    hasCreator("web_acknowledgements", t),
    check("web_acknowledgements_group_check", sql`(${t.section} = 'website') = (${t.groupId} IS NOT NULL)`),
    index("web_acknowledgements_group_id_idx").on(t.groupId),
  ]
)
