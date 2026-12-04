ALTER TABLE "web_projects" ADD COLUMN "slug" text;--> statement-breakpoint
-- Each existing project's slug comes from its title, with the rule of projectSlugFromTitle in src/utils/slug.ts: the old
-- website's project pages (/en/projects/webeepsync/) used it too, so their addresses keep working. A title with no
-- letter is prefixed with "project", and a slug already taken by a project with a lower id gets "-2", "-3", …
WITH "base" AS (
	SELECT
		"id",
		rtrim(left(btrim(regexp_replace(lower(regexp_replace(normalize("title", NFD), '[̀-ͯ]', '', 'g')), '[^a-z0-9]+', '-', 'g'), '-'), 100), '-') AS "slug"
	FROM "web_projects"
), "lettered" AS (
	SELECT
		"id",
		CASE
			WHEN "slug" ~ '[a-z]' THEN "slug"
			WHEN "slug" = '' THEN 'project'
			ELSE rtrim(left('project-' || "slug", 100), '-')
		END AS "slug"
	FROM "base"
), "numbered" AS (
	SELECT "id", "slug", row_number() OVER (PARTITION BY "slug" ORDER BY "id") AS "n" FROM "lettered"
)
UPDATE "web_projects"
SET "slug" = CASE WHEN "numbered"."n" = 1 THEN "numbered"."slug" ELSE "numbered"."slug" || '-' || "numbered"."n" END
FROM "numbered"
WHERE "web_projects"."id" = "numbered"."id";--> statement-breakpoint
ALTER TABLE "web_projects" ALTER COLUMN "slug" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "web_projects" ADD CONSTRAINT "web_projects_slug_unique" UNIQUE("slug");
