CREATE TABLE "web_post_short_links" (
	"code" varchar(5) PRIMARY KEY NOT NULL,
	"post_id" uuid,
	"language" varchar(2) NOT NULL,
	"target" text,
	"synced_target" text,
	"synced_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "web_post_short_links_post_unique" UNIQUE("post_id","language"),
	CONSTRAINT "web_post_short_links_code_check" CHECK ("web_post_short_links"."code" ~ '^[2-9A-HJKMNP-Z]{5}$'),
	CONSTRAINT "web_post_short_links_language_check" CHECK ("web_post_short_links"."language" IN ('it', 'en'))
);
--> statement-breakpoint
ALTER TABLE "web_post_short_links" ADD CONSTRAINT "web_post_short_links_post_id_web_posts_id_fk" FOREIGN KEY ("post_id") REFERENCES "public"."web_posts"("id") ON DELETE set null ON UPDATE no action;