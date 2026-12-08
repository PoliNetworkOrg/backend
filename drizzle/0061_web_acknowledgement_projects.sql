CREATE TABLE "web_acknowledgement_credits" (
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "web_acknowledgement_credits_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"project_id" integer NOT NULL,
	"section_id" integer,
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
ALTER TABLE "web_acknowledgement_credits" ADD CONSTRAINT "web_acknowledgement_credits_section_fk" FOREIGN KEY ("section_id","project_id") REFERENCES "public"."web_acknowledgement_sections"("id","project_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "web_acknowledgement_sections" ADD CONSTRAINT "web_acknowledgement_sections_project_id_web_acknowledgement_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."web_acknowledgement_projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "web_acknowledgement_credits_project_id_idx" ON "web_acknowledgement_credits" USING btree ("project_id");--> statement-breakpoint
CREATE INDEX "web_acknowledgement_credits_section_id_idx" ON "web_acknowledgement_credits" USING btree ("section_id");--> statement-breakpoint
CREATE INDEX "web_acknowledgement_sections_project_id_idx" ON "web_acknowledgement_sections" USING btree ("project_id");--> statement-breakpoint
-- Copies the page's two old lists; the old tables stay as they are, read by nothing, until the copy is checked.
-- The website's role groups become the sections of "Redesign Sito Web", each person's note their tag.
INSERT INTO "web_acknowledgement_projects" ("name", "name_en", "position", "legacy_created_by_tg_id", "created_by_sub", "created_at")
SELECT 'Redesign Sito Web', 'Website redesign', 0, "legacy_created_by_tg_id", "created_by_sub", "created_at"
FROM "web_acknowledgement_groups" ORDER BY "position", "id" LIMIT 1;--> statement-breakpoint
INSERT INTO "web_acknowledgement_sections" ("id", "project_id", "name", "name_en", "icon", "position", "legacy_created_by_tg_id", "legacy_modified_by_tg_id", "created_by_sub", "modified_by_sub", "updated_at", "created_at")
OVERRIDING SYSTEM VALUE
SELECT g."id", p."id", g."title", g."title_en", g."icon", g."position", g."legacy_created_by_tg_id", g."legacy_modified_by_tg_id", g."created_by_sub", g."modified_by_sub", g."updated_at", g."created_at"
FROM "web_acknowledgement_groups" g CROSS JOIN "web_acknowledgement_projects" p;--> statement-breakpoint
INSERT INTO "web_acknowledgement_credits" ("id", "project_id", "section_id", "name", "tag", "tag_en", "position", "legacy_created_by_tg_id", "legacy_modified_by_tg_id", "created_by_sub", "modified_by_sub", "updated_at", "created_at")
OVERRIDING SYSTEM VALUE
SELECT a."id", s."project_id", s."id", a."name", a."detail", a."detail_en", a."position", a."legacy_created_by_tg_id", a."legacy_modified_by_tg_id", a."created_by_sub", a."modified_by_sub", a."updated_at", a."created_at"
FROM "web_acknowledgements" a JOIN "web_acknowledgement_sections" s ON s."id" = a."group_id";--> statement-breakpoint
-- The projects list: one project per note, in the order of its first person, and "Altri progetti" for people without
-- one. Each person stays in the old list's order.
INSERT INTO "web_acknowledgement_projects" ("name", "name_en", "position", "legacy_created_by_tg_id", "created_by_sub", "created_at")
SELECT "project", "name_en",
  (SELECT count(*) FROM "web_acknowledgement_projects")::int + (row_number() OVER (ORDER BY "position", "id"))::int - 1,
  "legacy_created_by_tg_id", "created_by_sub", "created_at"
FROM (
  SELECT DISTINCT ON ("project") *,
    coalesce(max(nullif("detail_en", '')) OVER (PARTITION BY "project"),
      CASE WHEN "project" = 'Altri progetti' THEN 'Other projects' ELSE '' END) AS "name_en"
  FROM (SELECT *, coalesce("detail", 'Altri progetti') AS "project" FROM "web_acknowledgements" WHERE "section" = 'projects') a
  ORDER BY "project", "position", "id"
) first_credit;--> statement-breakpoint
INSERT INTO "web_acknowledgement_credits" ("id", "project_id", "section_id", "name", "position", "legacy_created_by_tg_id", "legacy_modified_by_tg_id", "created_by_sub", "modified_by_sub", "updated_at", "created_at")
OVERRIDING SYSTEM VALUE
SELECT a."id", p."id", NULL, a."name", a."position", a."legacy_created_by_tg_id", a."legacy_modified_by_tg_id", a."created_by_sub", a."modified_by_sub", a."updated_at", a."created_at"
FROM "web_acknowledgements" a
JOIN "web_acknowledgement_projects" p ON p."name" = coalesce(a."detail", 'Altri progetti')
  AND NOT EXISTS (SELECT FROM "web_acknowledgement_sections" s WHERE s."project_id" = p."id")
WHERE a."section" = 'projects';--> statement-breakpoint
-- The copied rows kept their ids: new ones continue after them.
SELECT setval(pg_get_serial_sequence('web_acknowledgement_sections', 'id'), max("id"))
FROM "web_acknowledgement_sections" HAVING count(*) > 0;--> statement-breakpoint
SELECT setval(pg_get_serial_sequence('web_acknowledgement_credits', 'id'), max("id"))
FROM "web_acknowledgement_credits" HAVING count(*) > 0;
