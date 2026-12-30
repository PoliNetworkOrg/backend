CREATE TABLE "web_post_preview_links" (
	"token_hash" text PRIMARY KEY NOT NULL,
	"post_id" uuid NOT NULL,
	"expires_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
ALTER TABLE "web_post_versions" ADD COLUMN "reading_minutes_it" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "web_post_versions" ADD COLUMN "reading_minutes_en" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "web_post_preview_links" ADD CONSTRAINT "web_post_preview_links_post_id_web_posts_id_fk" FOREIGN KEY ("post_id") REFERENCES "public"."web_posts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "web_post_preview_links_post_idx" ON "web_post_preview_links" USING btree ("post_id");--> statement-breakpoint
CREATE INDEX "web_post_preview_links_expires_idx" ON "web_post_preview_links" USING btree ("expires_at");--> statement-breakpoint
-- An estimate for what was published before, Markdown included: publishing again counts it as `src/posts/markdown.ts` does.
UPDATE "web_post_versions" SET
	"reading_minutes_it" = greatest(1, round(array_length(regexp_split_to_array(btrim("body_it"), '\s+'), 1) / 200.0)),
	"reading_minutes_en" = greatest(1, round(array_length(regexp_split_to_array(btrim("body_en"), '\s+'), 1) / 200.0));
