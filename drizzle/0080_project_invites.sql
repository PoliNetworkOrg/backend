CREATE TABLE "web_project_invites" (
	"id" uuid PRIMARY KEY NOT NULL,
	"project_id" integer NOT NULL,
	"email" varchar(320) NOT NULL,
	"token_hash" varchar(64) NOT NULL,
	"invited_by" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"accepted_by" text,
	"accepted_at" timestamp with time zone,
	"request_id" uuid,
	"revoked_at" timestamp with time zone,
	"updated_at" timestamp (0) with time zone,
	"created_at" timestamp (0) with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "web_project_invites_accepted_check" CHECK (("web_project_invites"."accepted_at" IS NULL) = ("web_project_invites"."accepted_by" IS NULL) AND NOT ("web_project_invites"."accepted_at" IS NOT NULL AND "web_project_invites"."revoked_at" IS NOT NULL))
);
--> statement-breakpoint
ALTER TABLE "web_project_invites" ADD CONSTRAINT "web_project_invites_project_id_web_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."web_projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "web_project_invites" ADD CONSTRAINT "web_project_invites_request_id_web_project_requests_id_fk" FOREIGN KEY ("request_id") REFERENCES "public"."web_project_requests"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "web_project_invites_token_idx" ON "web_project_invites" USING btree ("token_hash");--> statement-breakpoint
CREATE UNIQUE INDEX "web_project_invites_open_idx" ON "web_project_invites" USING btree ("project_id",lower("email")) WHERE "web_project_invites"."accepted_at" IS NULL AND "web_project_invites"."revoked_at" IS NULL;--> statement-breakpoint
CREATE INDEX "web_project_invites_inviter_idx" ON "web_project_invites" USING btree ("invited_by","created_at");--> statement-breakpoint
CREATE INDEX "web_project_invites_email_idx" ON "web_project_invites" USING btree (lower("email"));--> statement-breakpoint
CREATE INDEX "web_project_invites_request_idx" ON "web_project_invites" USING btree ("request_id");