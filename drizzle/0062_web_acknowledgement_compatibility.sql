ALTER TABLE "web_acknowledgement_credits" ADD COLUMN "legacy_detail_en" text;
--> statement-breakpoint
-- The old dashboard stored the English project label per credit, including an explicit blank.
UPDATE "web_acknowledgement_credits" credit
SET "legacy_detail_en" = coalesce(btrim(old."detail_en"), '')
FROM "web_acknowledgements" old
WHERE old."id" = credit."id" AND old."section" = 'projects';--> statement-breakpoint
-- Copy the old website's catalog links once. An editor can then clear or replace the stored URL.
WITH catalog_keys AS (
  SELECT project."id", project."order", project."slug",
    regexp_replace(lower(normalize(label.name, NFD)), '[^a-z0-9]', '', 'g') AS key
  FROM "web_projects" project
  CROSS JOIN LATERAL (VALUES (project."title"), (project."slug")) AS label(name)
), acknowledgement_keys AS (
  SELECT "id", CASE WHEN "legacy_kind" = 'website'
    THEN ARRAY['redesignsitoweb', 'websiteredesign', 'web']
    ELSE ARRAY[
      regexp_replace(lower(normalize("name", NFD)), '[^a-z0-9]', '', 'g'),
      regexp_replace(lower(normalize("name_en", NFD)), '[^a-z0-9]', '', 'g')
    ]
    END AS keys
  FROM "web_acknowledgement_projects"
  WHERE "legacy_kind" IS DISTINCT FROM 'unnamed' AND "url" IS NULL
), matched AS (
  SELECT DISTINCT ON (acknowledgement."id") acknowledgement."id", catalog."slug"
  FROM acknowledgement_keys acknowledgement
  JOIN catalog_keys catalog ON catalog.key = ANY(acknowledgement.keys) AND catalog.key <> ''
  ORDER BY acknowledgement."id", array_position(acknowledgement.keys, catalog.key), catalog."order" DESC, catalog."id" DESC
)
UPDATE "web_acknowledgement_projects" project
SET "url" = '/progetti/' || matched."slug"
FROM matched
WHERE project."id" = matched."id";
