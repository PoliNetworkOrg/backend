CREATE TABLE "web_project_owners" (
	"project_id" integer NOT NULL,
	"owner_sub" text NOT NULL,
	"source" varchar(16) NOT NULL,
	"added_by" text NOT NULL,
	"updated_at" timestamp (0) with time zone,
	"created_at" timestamp (0) with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "web_project_owners_pk" PRIMARY KEY("project_id","owner_sub"),
	CONSTRAINT "web_project_owners_source_check" CHECK ("web_project_owners"."source" IN ('claim', 'creation', 'operator', 'invite'))
);
--> statement-breakpoint
CREATE TABLE "web_project_requests" (
	"id" uuid PRIMARY KEY NOT NULL,
	"kind" varchar(16) NOT NULL,
	"status" varchar(16) NOT NULL,
	"project_id" integer,
	"requester_sub" text NOT NULL,
	"message" text DEFAULT '' NOT NULL,
	"content" jsonb,
	"base" jsonb,
	"verification" jsonb,
	"decision_reason" text,
	"decided_by" text,
	"decided_at" timestamp with time zone,
	"submitted_at" timestamp with time zone,
	"duplicate_of" integer,
	"revision" integer DEFAULT 0 NOT NULL,
	"updated_at" timestamp (0) with time zone,
	"created_at" timestamp (0) with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "web_project_requests_kind_check" CHECK ("web_project_requests"."kind" IN ('claim', 'creation', 'change')),
	CONSTRAINT "web_project_requests_status_check" CHECK ("web_project_requests"."status" IN ('draft', 'submitted', 'approved', 'rejected', 'withdrawn', 'closed'))
);
--> statement-breakpoint
CREATE TABLE "web_project_settings" (
	"key" varchar(64) PRIMARY KEY NOT NULL,
	"value" jsonb NOT NULL,
	"updated_by" text NOT NULL,
	"updated_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
ALTER TABLE "web_project_owners" ADD CONSTRAINT "web_project_owners_project_id_web_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."web_projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "web_project_requests" ADD CONSTRAINT "web_project_requests_project_id_web_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."web_projects"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "web_project_requests" ADD CONSTRAINT "web_project_requests_duplicate_of_web_projects_id_fk" FOREIGN KEY ("duplicate_of") REFERENCES "public"."web_projects"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "web_project_owners_owner_idx" ON "web_project_owners" USING btree ("owner_sub");--> statement-breakpoint
CREATE UNIQUE INDEX "web_project_requests_open_change_idx" ON "web_project_requests" USING btree ("project_id") WHERE "web_project_requests"."kind" = 'change' AND "web_project_requests"."status" IN ('draft', 'submitted');--> statement-breakpoint
CREATE UNIQUE INDEX "web_project_requests_open_claim_idx" ON "web_project_requests" USING btree ("project_id","requester_sub") WHERE "web_project_requests"."kind" = 'claim' AND "web_project_requests"."status" = 'submitted';--> statement-breakpoint
CREATE INDEX "web_project_requests_queue_idx" ON "web_project_requests" USING btree ("status","kind","submitted_at");--> statement-breakpoint
CREATE INDEX "web_project_requests_requester_idx" ON "web_project_requests" USING btree ("requester_sub");--> statement-breakpoint
CREATE INDEX "web_project_requests_project_idx" ON "web_project_requests" USING btree ("project_id");