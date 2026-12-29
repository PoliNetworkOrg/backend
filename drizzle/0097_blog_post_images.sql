CREATE TABLE "web_post_images" (
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "web_post_images_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"post_id" uuid NOT NULL,
	"width" integer NOT NULL,
	"height" integer NOT NULL,
	"copies" jsonb NOT NULL,
	"link_preview_url" text NOT NULL,
	"uploaded_by_sub" text NOT NULL,
	"unused_since" timestamp with time zone DEFAULT now() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "web_post_versions" ADD COLUMN "image_ids" integer[] DEFAULT '{}' NOT NULL;--> statement-breakpoint
ALTER TABLE "web_posts" ADD COLUMN "image_ids" integer[] DEFAULT '{}' NOT NULL;--> statement-breakpoint
ALTER TABLE "web_post_images" ADD CONSTRAINT "web_post_images_post_id_web_posts_id_fk" FOREIGN KEY ("post_id") REFERENCES "public"."web_posts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "web_post_images_post_idx" ON "web_post_images" USING btree ("post_id");