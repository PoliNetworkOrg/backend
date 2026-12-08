CREATE TABLE "web_acknowledgement_credits" (
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "web_acknowledgement_credits_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"project_id" integer NOT NULL,
	"section_id" integer,
	"person_id" text,
	"name" text NOT NULL,
	"tag" text,
	"tag_en" text,
	"position" integer DEFAULT 0 NOT NULL,
	"legacy_created_by_tg_id" bigint,
	"legacy_modified_by_tg_id" bigint,
	"created_by_sub" text,
	"modified_by_sub" text,
	"updated_at" timestamp (0) with time zone,
	"created_at" timestamp (0) with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "web_acknowledgement_credits_creator_check" CHECK ("web_acknowledgement_credits"."legacy_created_by_tg_id" IS NOT NULL OR "web_acknowledgement_credits"."created_by_sub" IS NOT NULL)
);
--> statement-breakpoint
CREATE TABLE "web_acknowledgement_projects" (
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "web_acknowledgement_projects_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"name" text NOT NULL,
	"name_en" text DEFAULT '' NOT NULL,
	"url" text,
	"position" integer DEFAULT 0 NOT NULL,
	"legacy_created_by_tg_id" bigint,
	"legacy_modified_by_tg_id" bigint,
	"created_by_sub" text,
	"modified_by_sub" text,
	"updated_at" timestamp (0) with time zone,
	"created_at" timestamp (0) with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "web_acknowledgement_projects_creator_check" CHECK ("web_acknowledgement_projects"."legacy_created_by_tg_id" IS NOT NULL OR "web_acknowledgement_projects"."created_by_sub" IS NOT NULL)
);
--> statement-breakpoint
CREATE TABLE "web_acknowledgement_sections" (
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "web_acknowledgement_sections_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"project_id" integer NOT NULL,
	"name" text NOT NULL,
	"name_en" text DEFAULT '' NOT NULL,
	"icon" text NOT NULL,
	"position" integer DEFAULT 0 NOT NULL,
	"legacy_created_by_tg_id" bigint,
	"legacy_modified_by_tg_id" bigint,
	"created_by_sub" text,
	"modified_by_sub" text,
	"updated_at" timestamp (0) with time zone,
	"created_at" timestamp (0) with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "web_acknowledgement_sections_project_unique" UNIQUE("id","project_id"),
	CONSTRAINT "web_acknowledgement_sections_creator_check" CHECK ("web_acknowledgement_sections"."legacy_created_by_tg_id" IS NOT NULL OR "web_acknowledgement_sections"."created_by_sub" IS NOT NULL)
);
--> statement-breakpoint
ALTER TABLE "web_acknowledgement_credits" ADD CONSTRAINT "web_acknowledgement_credits_project_id_web_acknowledgement_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."web_acknowledgement_projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "web_acknowledgement_credits" ADD CONSTRAINT "web_acknowledgement_credits_person_id_people_persons_id_fk" FOREIGN KEY ("person_id") REFERENCES "public"."people_persons"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "web_acknowledgement_credits" ADD CONSTRAINT "web_acknowledgement_credits_section_fk" FOREIGN KEY ("section_id","project_id") REFERENCES "public"."web_acknowledgement_sections"("id","project_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "web_acknowledgement_sections" ADD CONSTRAINT "web_acknowledgement_sections_project_id_web_acknowledgement_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."web_acknowledgement_projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "web_acknowledgement_credits_project_id_idx" ON "web_acknowledgement_credits" USING btree ("project_id");--> statement-breakpoint
CREATE INDEX "web_acknowledgement_credits_section_id_idx" ON "web_acknowledgement_credits" USING btree ("section_id");--> statement-breakpoint
CREATE INDEX "web_acknowledgement_credits_person_id_idx" ON "web_acknowledgement_credits" USING btree ("person_id");--> statement-breakpoint
CREATE INDEX "web_acknowledgement_sections_project_id_idx" ON "web_acknowledgement_sections" USING btree ("project_id");--> statement-breakpoint
ALTER TABLE "web_acknowledgement_credits" ADD COLUMN "legacy_position" integer;--> statement-breakpoint
ALTER TABLE "web_acknowledgement_projects" ADD COLUMN "legacy_kind" text;--> statement-breakpoint
ALTER TABLE "web_acknowledgement_projects" ADD CONSTRAINT "web_acknowledgement_projects_legacy_kind_unique" UNIQUE("legacy_kind");--> statement-breakpoint
-- Copies the page's two lists into projects; the legacy tables stay as they are, read by nothing.
-- The website's role groups become the sections of "Redesign Sito Web", their people keep their note as their tag.
INSERT INTO "web_acknowledgement_projects" ("name", "name_en", "position", "legacy_kind", "legacy_created_by_tg_id", "created_by_sub", "created_at")
SELECT 'Redesign Sito Web', 'Website redesign', 0, 'website', g."legacy_created_by_tg_id", g."created_by_sub", g."created_at"
FROM (SELECT * FROM "web_acknowledgement_groups" ORDER BY "position", "id" LIMIT 1) g;--> statement-breakpoint
INSERT INTO "web_acknowledgement_sections" ("id", "project_id", "name", "name_en", "icon", "position", "legacy_created_by_tg_id", "legacy_modified_by_tg_id", "created_by_sub", "modified_by_sub", "updated_at", "created_at")
OVERRIDING SYSTEM VALUE
SELECT g."id", (SELECT min("id") FROM "web_acknowledgement_projects"), g."title", g."title_en",
  CASE WHEN g."icon" IN ('settings', 'palette', 'code', 'smile', 'users', 'megaphone') THEN g."icon" ELSE 'smile' END,
  (row_number() OVER (ORDER BY g."position", g."id"))::int - 1,
  g."legacy_created_by_tg_id", g."legacy_modified_by_tg_id", g."created_by_sub", g."modified_by_sub", g."updated_at", g."created_at"
FROM "web_acknowledgement_groups" g;--> statement-breakpoint
INSERT INTO "web_acknowledgement_credits" ("id", "project_id", "section_id", "name", "tag", "tag_en", "position", "legacy_created_by_tg_id", "legacy_modified_by_tg_id", "created_by_sub", "modified_by_sub", "updated_at", "created_at")
OVERRIDING SYSTEM VALUE
SELECT a."id", s."project_id", s."id", a."name", nullif(btrim(a."detail"), ''), nullif(btrim(a."detail_en"), ''),
  (row_number() OVER (PARTITION BY a."group_id" ORDER BY a."position", a."id"))::int - 1,
  a."legacy_created_by_tg_id", a."legacy_modified_by_tg_id", a."created_by_sub", a."modified_by_sub", a."updated_at", a."created_at"
FROM "web_acknowledgements" a
JOIN "web_acknowledgement_sections" s ON s."id" = a."group_id"
WHERE a."section" = 'website';--> statement-breakpoint
-- Keep a blank note separate from a real project with the same display name.
-- Use the first available English translation and keep the original flat order for old dashboards.
WITH old_credits AS (
  SELECT a.*, nullif(btrim(a."detail"), '') AS project,
    (row_number() OVER (ORDER BY a."position", a."id"))::int - 1 AS legacy_position
  FROM "web_acknowledgements" a
  WHERE a."section" = 'projects'
), first_credit AS (
  SELECT DISTINCT ON (project) project, "position", "id", "legacy_created_by_tg_id", "created_by_sub", "created_at",
    (array_agg(nullif(btrim("detail_en"), '')) FILTER (WHERE nullif(btrim("detail_en"), '') IS NOT NULL)
      OVER (PARTITION BY project ORDER BY "position", "id" ROWS BETWEEN UNBOUNDED PRECEDING AND UNBOUNDED FOLLOWING))[1]
      AS translation
  FROM old_credits
  ORDER BY project, "position", "id"
), project_rows AS (
  SELECT *,
    (SELECT count(*) FROM "web_acknowledgement_projects")::int
      + (row_number() OVER (ORDER BY project IS NULL, "position", "id"))::int - 1 AS project_position
  FROM first_credit
), inserted_projects AS (
  INSERT INTO "web_acknowledgement_projects" ("name", "name_en", "position", "legacy_kind", "legacy_created_by_tg_id", "created_by_sub", "created_at")
  SELECT coalesce(project, 'Altri progetti'),
    CASE WHEN project IS NULL THEN coalesce(translation, 'Other projects') ELSE coalesce(translation, '') END,
    project_position, CASE WHEN project IS NULL THEN 'unnamed' END,
    "legacy_created_by_tg_id", "created_by_sub", "created_at"
  FROM project_rows
  ORDER BY project_position
  RETURNING "id", "position"
)
INSERT INTO "web_acknowledgement_credits" ("id", "project_id", "section_id", "name", "position", "legacy_position", "legacy_created_by_tg_id", "legacy_modified_by_tg_id", "created_by_sub", "modified_by_sub", "updated_at", "created_at")
OVERRIDING SYSTEM VALUE
SELECT a."id", p."id", NULL, a."name",
  (row_number() OVER (PARTITION BY p."id" ORDER BY a."legacy_position"))::int - 1, a."legacy_position",
  a."legacy_created_by_tg_id", a."legacy_modified_by_tg_id", a."created_by_sub", a."modified_by_sub", a."updated_at", a."created_at"
FROM old_credits a
JOIN project_rows pr ON pr.project IS NOT DISTINCT FROM a.project
JOIN inserted_projects p ON p."position" = pr.project_position;--> statement-breakpoint
-- Keep IDs already issued by the old API reserved, including IDs of deleted rows.
SELECT setval(
  pg_get_serial_sequence('web_acknowledgement_sections', 'id'),
  greatest(mark.id, 1),
  mark.id > 0
)
FROM (
  SELECT greatest((SELECT max("id") FROM "web_acknowledgement_sections"),
    CASE WHEN is_called THEN last_value END, 0) AS id
  FROM "web_acknowledgement_groups_id_seq"
) mark;--> statement-breakpoint
SELECT setval(
  pg_get_serial_sequence('web_acknowledgement_credits', 'id'),
  greatest(mark.id, 1),
  mark.id > 0
)
FROM (
  SELECT greatest((SELECT max("id") FROM "web_acknowledgement_credits"),
    CASE WHEN is_called THEN last_value END, 0) AS id
  FROM "web_acknowledgements_id_seq"
) mark;
