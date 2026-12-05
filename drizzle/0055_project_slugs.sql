ALTER TABLE "web_projects" ADD COLUMN "slug" text;--> statement-breakpoint
-- Each existing project's slug comes from its title, with the rules of projectSlugFromTitle and freeSlug in
-- src/utils/slug.ts: the old website's project pages (/en/projects/webeepsync/) used the same rule, so their addresses
-- keep working. A title with no letter is prefixed with "project". Projects are visited by id, so a lower id keeps the
-- plain slug, and a slug already given to an earlier project gets "-2", "-3", … (shortened to stay within 100
-- characters, and "project-2", … if shortening leaves no letter).
DO $$
DECLARE
	"project" record;
	"base" text;
	"candidate" text;
	"suffix" text;
	"shortened" text;
	"n" integer;
BEGIN
	FOR "project" IN SELECT "id", "title" FROM "web_projects" ORDER BY "id" LOOP
		"base" := rtrim(left(btrim(regexp_replace(lower(regexp_replace(normalize("project"."title", NFD), '[̀-ͯ]', '', 'g')), '[^a-z0-9]+', '-', 'g'), '-'), 100), '-');
		IF "base" !~ '[a-z]' THEN
			"base" := CASE WHEN "base" = '' THEN 'project' ELSE rtrim(left('project-' || "base", 100), '-') END;
		END IF;
		"candidate" := "base";
		"n" := 1;
		WHILE EXISTS (SELECT 1 FROM "web_projects" WHERE "slug" = "candidate") LOOP
			"n" := "n" + 1;
			"suffix" := '-' || "n";
			"shortened" := rtrim(left("base", 100 - length("suffix")), '-');
			"candidate" := CASE WHEN "shortened" ~ '[a-z]' THEN "shortened" ELSE 'project' END || "suffix";
		END LOOP;
		UPDATE "web_projects" SET "slug" = "candidate" WHERE "id" = "project"."id";
	END LOOP;
END $$;--> statement-breakpoint
ALTER TABLE "web_projects" ALTER COLUMN "slug" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "web_projects" ADD CONSTRAINT "web_projects_slug_unique" UNIQUE("slug");
