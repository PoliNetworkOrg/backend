ALTER TABLE "web_document_categories" ADD COLUMN "listed" boolean DEFAULT true NOT NULL;--> statement-breakpoint
-- The "Non pubblicati" category: documents still in force that the website does not list, such as the privacy notices
-- of the forms, which link them directly. Its position is outside the website's order, which only covers listed ones.
-- Existing rows are never changed: if a listed category already uses the slug, this one takes a longer one.
INSERT INTO "web_document_categories" ("slug", "title", "description", "position", "listed", "created_by_sub")
SELECT
	CASE
		WHEN EXISTS (SELECT 1 FROM "web_document_categories" WHERE "slug" = 'non-pubblicati') THEN 'documenti-non-pubblicati'
		ELSE 'non-pubblicati'
	END,
	'Non pubblicati',
	'Documenti in vigore che il sito non elenca, come le informative privacy dei moduli: si aprono solo dal loro link.',
	0,
	false,
	'system:unlisted-documents'
WHERE NOT EXISTS (SELECT 1 FROM "web_document_categories" WHERE NOT "listed");
