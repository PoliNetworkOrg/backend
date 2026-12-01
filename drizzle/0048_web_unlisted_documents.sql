ALTER TABLE "web_document_categories" ADD COLUMN "listed" boolean DEFAULT true NOT NULL;--> statement-breakpoint
-- The "Non pubblicati" category: documents still in force that the website does not list, such as the privacy notices
-- of the forms, which link them directly. Its position is outside the website's order, which only covers listed ones.
-- Existing rows are never changed: it takes the first free slug among non-pubblicati, non-pubblicati-2, -3…
INSERT INTO "web_document_categories" ("slug", "title", "description", "position", "listed", "created_by_sub")
SELECT
	"candidate"."slug",
	'Non pubblicati',
	'Documenti in vigore che il sito non elenca, come le informative privacy dei moduli: si aprono solo dal loro link.',
	0,
	false,
	'system:unlisted-documents'
FROM (
	SELECT CASE WHEN "n" = 1 THEN 'non-pubblicati' ELSE 'non-pubblicati-' || "n" END AS "slug", "n"
	FROM generate_series(1, 1000) AS "n"
) AS "candidate"
WHERE NOT EXISTS (SELECT 1 FROM "web_document_categories" WHERE NOT "listed")
	AND NOT EXISTS (SELECT 1 FROM "web_document_categories" AS "existing" WHERE "existing"."slug" = "candidate"."slug")
ORDER BY "candidate"."n"
LIMIT 1;
