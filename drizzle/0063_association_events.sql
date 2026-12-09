CREATE TABLE "web_association_event" (
	"id" uuid PRIMARY KEY NOT NULL,
	"association_id" uuid NOT NULL,
	"status" varchar(24) NOT NULL,
	"revision" integer DEFAULT 0 NOT NULL,
	"content" jsonb NOT NULL,
	"starts_at" timestamp with time zone,
	"ends_at" timestamp with time zone,
	"created_by" text NOT NULL,
	"created_by_name" text NOT NULL,
	"created_by_email" text NOT NULL,
	"submitted_by" text,
	"submitted_by_name" text DEFAULT '' NOT NULL,
	"submitted_by_email" text DEFAULT '' NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	"deleted_at" timestamp with time zone,
	CONSTRAINT "web_association_event_status" CHECK ("web_association_event"."status" IN ('draft', 'submitted', 'changes_requested', 'approved', 'rejected', 'cancelled'))
);
--> statement-breakpoint
CREATE TABLE "web_association_event_transition" (
	"id" uuid PRIMARY KEY NOT NULL,
	"event_id" uuid NOT NULL,
	"kind" varchar(16) NOT NULL,
	"from_status" varchar(24),
	"to_status" varchar(24),
	"actor_name" text NOT NULL,
	"note" text DEFAULT '' NOT NULL,
	"internal" boolean DEFAULT false NOT NULL,
	"at" timestamp with time zone NOT NULL,
	CONSTRAINT "web_association_event_transition_kind" CHECK ("web_association_event_transition"."kind" IN ('transition', 'comment', 'deleted')),
	CONSTRAINT "web_association_event_transition_from" CHECK ("web_association_event_transition"."from_status" IN ('draft', 'submitted', 'changes_requested', 'approved', 'rejected', 'cancelled')),
	CONSTRAINT "web_association_event_transition_to" CHECK ("web_association_event_transition"."to_status" IN ('draft', 'submitted', 'changes_requested', 'approved', 'rejected', 'cancelled'))
);
--> statement-breakpoint
ALTER TABLE "web_association_event" ADD CONSTRAINT "web_association_event_association_id_web_association_registry_id_fk" FOREIGN KEY ("association_id") REFERENCES "public"."web_association_registry"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "web_association_event_transition" ADD CONSTRAINT "web_association_event_transition_event_id_web_association_event_id_fk" FOREIGN KEY ("event_id") REFERENCES "public"."web_association_event"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "web_association_event_association_idx" ON "web_association_event" USING btree ("association_id");--> statement-breakpoint
CREATE INDEX "web_association_event_calendar_idx" ON "web_association_event" USING btree ("status","starts_at");--> statement-breakpoint
CREATE INDEX "web_association_event_co_organizers_idx" ON "web_association_event" USING gin (("content" -> 'coOrganizerIds'));--> statement-breakpoint
CREATE INDEX "web_association_event_transition_event_idx" ON "web_association_event_transition" USING btree ("event_id","at");--> statement-breakpoint
-- An event's history is written once: comments and decisions cannot be edited or removed afterwards.
CREATE FUNCTION "web_association_event_transition_append_only"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'web_association_event_transition is append-only';
END
$$;
--> statement-breakpoint
CREATE TRIGGER "web_association_event_transition_append_only"
  BEFORE UPDATE OR DELETE ON "web_association_event_transition"
  FOR EACH ROW EXECUTE FUNCTION "web_association_event_transition_append_only"();
--> statement-breakpoint
-- TRUNCATE skips row triggers, and a TRUNCATE ... CASCADE from the events or the registry would reach this table too.
CREATE TRIGGER "web_association_event_transition_no_truncate"
  BEFORE TRUNCATE ON "web_association_event_transition"
  FOR EACH STATEMENT EXECUTE FUNCTION "web_association_event_transition_append_only"();
