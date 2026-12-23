CREATE TABLE "web_association_promotion" (
	"id" uuid PRIMARY KEY NOT NULL,
	"association_id" uuid NOT NULL,
	"event_id" uuid,
	"author_sub" text NOT NULL,
	"author_name" text NOT NULL,
	"submitted_by_sub" text,
	"submitted_by_name" text,
	"status" varchar(24) NOT NULL,
	"revision" integer DEFAULT 0 NOT NULL,
	"content" jsonb NOT NULL,
	"desired_at" timestamp with time zone NOT NULL,
	"deadline_at" timestamp with time zone,
	"resolution" jsonb,
	"scheduled_at" timestamp with time zone,
	"published" jsonb,
	"cost" jsonb,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "web_association_promotion_status" CHECK ("web_association_promotion"."status" IN ('draft', 'submitted', 'changes_requested', 'approved', 'scheduled', 'published', 'rejected', 'withdrawn'))
);
--> statement-breakpoint
CREATE TABLE "web_association_promotion_group" (
	"promotion_id" uuid NOT NULL,
	"telegram_id" bigint NOT NULL,
	"at" timestamp with time zone NOT NULL,
	CONSTRAINT "web_association_promotion_group_promotion_id_telegram_id_pk" PRIMARY KEY("promotion_id","telegram_id")
);
--> statement-breakpoint
CREATE TABLE "web_association_promotion_transition" (
	"id" uuid PRIMARY KEY NOT NULL,
	"promotion_id" uuid NOT NULL,
	"kind" varchar(16) NOT NULL,
	"from_status" varchar(24),
	"to_status" varchar(24),
	"actor_sub" text NOT NULL,
	"actor_name" text NOT NULL,
	"body" text DEFAULT '' NOT NULL,
	"internal" boolean DEFAULT false NOT NULL,
	"data" jsonb,
	"at" timestamp with time zone NOT NULL,
	CONSTRAINT "web_association_promotion_transition_kind" CHECK ("web_association_promotion_transition"."kind" IN ('transition', 'comment')),
	CONSTRAINT "web_association_promotion_transition_from" CHECK ("web_association_promotion_transition"."from_status" IN ('draft', 'submitted', 'changes_requested', 'approved', 'scheduled', 'published', 'rejected', 'withdrawn')),
	CONSTRAINT "web_association_promotion_transition_to" CHECK ("web_association_promotion_transition"."to_status" IN ('draft', 'submitted', 'changes_requested', 'approved', 'scheduled', 'published', 'rejected', 'withdrawn'))
);
--> statement-breakpoint
ALTER TABLE "web_association_promotion" ADD CONSTRAINT "web_association_promotion_association_id_web_association_registry_id_fk" FOREIGN KEY ("association_id") REFERENCES "public"."web_association_registry"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "web_association_promotion" ADD CONSTRAINT "web_association_promotion_event_id_web_association_event_id_fk" FOREIGN KEY ("event_id") REFERENCES "public"."web_association_event"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "web_association_promotion_group" ADD CONSTRAINT "web_association_promotion_group_promotion_id_web_association_promotion_id_fk" FOREIGN KEY ("promotion_id") REFERENCES "public"."web_association_promotion"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "web_association_promotion_transition" ADD CONSTRAINT "web_association_promotion_transition_promotion_id_web_association_promotion_id_fk" FOREIGN KEY ("promotion_id") REFERENCES "public"."web_association_promotion"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "web_association_promotion_association_idx" ON "web_association_promotion" USING btree ("association_id","updated_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "web_association_promotion_queue_idx" ON "web_association_promotion" USING btree ("status","desired_at");--> statement-breakpoint
CREATE INDEX "web_association_promotion_group_telegram_idx" ON "web_association_promotion_group" USING btree ("telegram_id","at");--> statement-breakpoint
CREATE INDEX "web_association_promotion_transition_promotion_idx" ON "web_association_promotion_transition" USING btree ("promotion_id","at");
--> statement-breakpoint
-- A promotion's history is written once: comments and decisions cannot be edited or removed afterwards. The only change
-- let through is the actor of an entry after an account merge: to the account the old one is recorded as merged into.
CREATE FUNCTION "web_association_promotion_transition_append_only"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF to_jsonb(NEW) - 'actor_sub' = to_jsonb(OLD) - 'actor_sub' AND EXISTS (
      SELECT FROM "common_merged_subjects" WHERE "sub" = OLD."actor_sub" AND "into_sub" = NEW."actor_sub"
    ) THEN
      RETURN NEW;
    END IF;
  END IF;
  RAISE EXCEPTION 'web_association_promotion_transition is append-only';
END
$$;
--> statement-breakpoint
CREATE TRIGGER "web_association_promotion_transition_append_only"
  BEFORE UPDATE OR DELETE ON "web_association_promotion_transition"
  FOR EACH ROW EXECUTE FUNCTION "web_association_promotion_transition_append_only"();
--> statement-breakpoint
-- TRUNCATE skips row triggers, and a TRUNCATE ... CASCADE from the promotions or the registry would reach this table too.
CREATE TRIGGER "web_association_promotion_transition_no_truncate"
  BEFORE TRUNCATE ON "web_association_promotion_transition"
  FOR EACH STATEMENT EXECUTE FUNCTION "web_association_promotion_transition_append_only"();
