CREATE TABLE "web_post_slugs" (
	"slug" text PRIMARY KEY NOT NULL,
	"post_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "web_post_tag_links" (
	"post_id" uuid NOT NULL,
	"tag_id" integer NOT NULL,
	CONSTRAINT "web_post_tag_links_pk" PRIMARY KEY("post_id","tag_id")
);
--> statement-breakpoint
CREATE TABLE "web_post_tags" (
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "web_post_tags_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"slug" text NOT NULL,
	"name_it" text NOT NULL,
	"name_en" text NOT NULL,
	"created_by_sub" text,
	"modified_by_sub" text,
	"updated_at" timestamp (0) with time zone,
	"created_at" timestamp (0) with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "web_post_tags_slug_unique" UNIQUE("slug")
);
--> statement-breakpoint
CREATE TABLE "web_post_versions" (
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "web_post_versions_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"post_id" uuid NOT NULL,
	"title_it" text DEFAULT '' NOT NULL,
	"title_en" text DEFAULT '' NOT NULL,
	"summary_it" text DEFAULT '' NOT NULL,
	"summary_en" text DEFAULT '' NOT NULL,
	"body_it" text DEFAULT '' NOT NULL,
	"body_en" text DEFAULT '' NOT NULL,
	"cover_image_id" integer,
	"cover_alt_it" text DEFAULT '' NOT NULL,
	"cover_alt_en" text DEFAULT '' NOT NULL,
	"tag_ids" integer[] NOT NULL,
	"revision" integer NOT NULL,
	"author_name" text NOT NULL,
	"published_by_sub" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "web_posts" (
	"id" uuid PRIMARY KEY NOT NULL,
	"slug" text,
	"author_sub" text NOT NULL,
	"title_it" text DEFAULT '' NOT NULL,
	"title_en" text DEFAULT '' NOT NULL,
	"summary_it" text DEFAULT '' NOT NULL,
	"summary_en" text DEFAULT '' NOT NULL,
	"body_it" text DEFAULT '' NOT NULL,
	"body_en" text DEFAULT '' NOT NULL,
	"cover_image_id" integer,
	"cover_alt_it" text DEFAULT '' NOT NULL,
	"cover_alt_en" text DEFAULT '' NOT NULL,
	"revision" integer DEFAULT 0 NOT NULL,
	"review_requested_at" timestamp with time zone,
	"review_note" text,
	"review_note_by_sub" text,
	"review_note_at" timestamp with time zone,
	"published_version_id" integer,
	"published_at" timestamp with time zone,
	"first_published_at" timestamp with time zone,
	"updated_at" timestamp (0) with time zone,
	"created_at" timestamp (0) with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "web_posts_slug_unique" UNIQUE("slug"),
	CONSTRAINT "web_posts_publication_check" CHECK (CASE WHEN "web_posts"."published_version_id" IS NULL THEN "web_posts"."published_at" IS NULL
        ELSE num_nulls("web_posts"."published_at", "web_posts"."first_published_at", "web_posts"."slug") = 0 END)
);
--> statement-breakpoint
ALTER TABLE "web_post_slugs" ADD CONSTRAINT "web_post_slugs_post_id_web_posts_id_fk" FOREIGN KEY ("post_id") REFERENCES "public"."web_posts"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "web_post_tag_links" ADD CONSTRAINT "web_post_tag_links_post_id_web_posts_id_fk" FOREIGN KEY ("post_id") REFERENCES "public"."web_posts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "web_post_tag_links" ADD CONSTRAINT "web_post_tag_links_tag_id_web_post_tags_id_fk" FOREIGN KEY ("tag_id") REFERENCES "public"."web_post_tags"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "web_post_versions" ADD CONSTRAINT "web_post_versions_post_id_web_posts_id_fk" FOREIGN KEY ("post_id") REFERENCES "public"."web_posts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "web_posts" ADD CONSTRAINT "web_posts_published_version_id_web_post_versions_id_fk" FOREIGN KEY ("published_version_id") REFERENCES "public"."web_post_versions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "web_post_slugs_post_idx" ON "web_post_slugs" USING btree ("post_id");--> statement-breakpoint
CREATE INDEX "web_post_tag_links_tag_idx" ON "web_post_tag_links" USING btree ("tag_id");--> statement-breakpoint
CREATE INDEX "web_post_versions_post_idx" ON "web_post_versions" USING btree ("post_id");--> statement-breakpoint
CREATE INDEX "web_posts_author_idx" ON "web_posts" USING btree ("author_sub");--> statement-breakpoint
CREATE UNIQUE INDEX "web_posts_published_version_idx" ON "web_posts" USING btree ("published_version_id");