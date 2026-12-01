CREATE TABLE "common_account_merges" (
	"jti" text PRIMARY KEY NOT NULL,
	"from_sub" text NOT NULL,
	"into_sub" text NOT NULL,
	"applied_at" timestamp with time zone NOT NULL,
	"summary" jsonb NOT NULL
);
--> statement-breakpoint
CREATE TABLE "common_merged_subjects" (
	"sub" text PRIMARY KEY NOT NULL,
	"into_sub" text NOT NULL,
	"merged_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
ALTER TABLE "people_persons" ADD COLUMN "needs_attention" text;--> statement-breakpoint
CREATE INDEX "common_merged_subjects_into_idx" ON "common_merged_subjects" USING btree ("into_sub");