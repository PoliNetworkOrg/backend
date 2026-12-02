ALTER TABLE "web_faq_categories" ADD COLUMN "position" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "web_faqs" ADD COLUMN "position" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
-- Start from creation order: categories by id, and FAQs by id within their category.
UPDATE "web_faq_categories" AS "category"
SET "position" = "ranked"."position"
FROM (SELECT "id", row_number() OVER (ORDER BY "id") - 1 AS "position" FROM "web_faq_categories") AS "ranked"
WHERE "category"."id" = "ranked"."id";--> statement-breakpoint
UPDATE "web_faqs" AS "faq"
SET "position" = "ranked"."position"
FROM (
	SELECT "id", row_number() OVER (PARTITION BY "category_id" ORDER BY "id") - 1 AS "position" FROM "web_faqs"
) AS "ranked"
WHERE "faq"."id" = "ranked"."id";
