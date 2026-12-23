CREATE TABLE "tg_moderation_items" (
	"id" varchar(64) PRIMARY KEY NOT NULL,
	"kind" varchar(32) NOT NULL,
	"version" integer NOT NULL,
	"target_id" bigint NOT NULL,
	"chat_id" bigint NOT NULL,
	"reporter_id" bigint,
	"content" text,
	"card_url" text,
	"opened_at" timestamp (3) with time zone NOT NULL,
	"expires_at" timestamp (3) with time zone NOT NULL,
	"outcome" varchar(32),
	"closed_at" timestamp (3) with time zone,
	"closed_by_tg_id" bigint,
	"closed_via" varchar(16),
	"updated_at" timestamp (0) with time zone,
	"created_at" timestamp (0) with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "tg_moderation_items_open_idx" ON "tg_moderation_items" USING btree ("opened_at" DESC NULLS FIRST,"id" DESC NULLS FIRST) WHERE "tg_moderation_items"."outcome" is null;--> statement-breakpoint
CREATE INDEX "tg_moderation_items_ended_idx" ON "tg_moderation_items" USING btree ((coalesce("closed_at", "expires_at")) desc,"id" DESC NULLS FIRST);--> statement-breakpoint
CREATE INDEX "tg_moderation_items_target_idx" ON "tg_moderation_items" USING btree ("target_id","chat_id");