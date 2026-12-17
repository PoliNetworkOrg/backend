CREATE TABLE "web_project_mail" (
	"id" uuid PRIMARY KEY NOT NULL,
	"mail" jsonb NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"next_attempt" timestamp with time zone DEFAULT now() NOT NULL,
	"sent_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "web_project_mail_open_idx" ON "web_project_mail" USING btree ("next_attempt","id") WHERE "web_project_mail"."sent_at" IS NULL;