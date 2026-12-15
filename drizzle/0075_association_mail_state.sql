ALTER TABLE "web_association_mail" ADD COLUMN "state" varchar(16) DEFAULT 'pending' NOT NULL;--> statement-breakpoint
ALTER TABLE "web_association_mail" ADD COLUMN "attempt_id" uuid;--> statement-breakpoint
ALTER TABLE "web_association_mail" ADD COLUMN "dispatched_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "web_association_mail" ADD COLUMN "resolution" varchar(16);--> statement-breakpoint
ALTER TABLE "web_association_mail" ADD COLUMN "resolved_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "web_association_mail" ADD COLUMN "resolved_by_sub" text;--> statement-breakpoint
-- Open rows only: a few hundred at most, against a month of closed mail. Built before the backfill updates rows.
CREATE INDEX "web_association_mail_open_idx" ON "web_association_mail" USING btree ("next_attempt","id") WHERE "web_association_mail"."sent_at" IS NULL;--> statement-breakpoint
-- Existing rows. Closed ones take the state their scrubbed text names. An open row whose next_attempt is still ahead is
-- either claimed by a worker (its lease) or waiting for a retry: the two cannot be told apart, so it is held as
-- `leased` until next_attempt, with no attempt_id, exactly as long as workers already leave it alone.
UPDATE "web_association_mail" SET "state" = CASE
    WHEN "sent_at" IS NOT NULL THEN CASE "mail"->>'text' WHEN 'Delivered' THEN 'delivered' WHEN 'Canceled' THEN 'canceled' ELSE 'undeliverable' END
    ELSE 'leased'
  END
  WHERE "sent_at" IS NOT NULL OR "next_attempt" > now();--> statement-breakpoint
-- Workers from before this migration know only attempts, next_attempt and sent_at. While they still run:
-- - their claim (attempts up, attempt_id unchanged) marks the row leased, with no attempt_id;
-- - their close (sent_at set) derives the closed state from the scrubbed text;
-- - they may never claim or close a row being dispatched or of unknown outcome: they would send it again.
CREATE FUNCTION "web_association_mail_legacy_state"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."state" IS DISTINCT FROM OLD."state" THEN
    RETURN NEW;
  END IF;
  IF OLD."state" IN ('dispatching', 'unknown')
     AND (NEW."attempts" IS DISTINCT FROM OLD."attempts" OR NEW."sent_at" IS DISTINCT FROM OLD."sent_at") THEN
    RAISE EXCEPTION 'association mail % is %: only a delivery-state worker may claim or close it', OLD."id", OLD."state"
      USING ERRCODE = 'object_not_in_prerequisite_state';
  END IF;
  IF NEW."sent_at" IS NOT NULL AND OLD."sent_at" IS NULL THEN
    NEW."state" := CASE NEW."mail"->>'text' WHEN 'Delivered' THEN 'delivered' WHEN 'Canceled' THEN 'canceled' ELSE 'undeliverable' END;
  ELSIF NEW."attempts" > OLD."attempts" AND NEW."attempt_id" IS NOT DISTINCT FROM OLD."attempt_id" THEN
    -- A claim that kept the attempt id is a legacy one: a newer worker holding that id must no longer match it.
    NEW."state" := 'leased';
    NEW."attempt_id" := NULL;
  END IF;
  RETURN NEW;
END $$;--> statement-breakpoint
CREATE TRIGGER "web_association_mail_legacy_state" BEFORE UPDATE ON "web_association_mail"
  FOR EACH ROW EXECUTE FUNCTION "web_association_mail_legacy_state"();--> statement-breakpoint
ALTER TABLE "web_association_mail" ADD CONSTRAINT "web_association_mail_state_check" CHECK ("web_association_mail"."state" IN ('pending', 'leased', 'dispatching', 'unknown', 'delivered', 'canceled', 'undeliverable'));--> statement-breakpoint
ALTER TABLE "web_association_mail" ADD CONSTRAINT "web_association_mail_closed_check" CHECK (("web_association_mail"."sent_at" IS NOT NULL) = ("web_association_mail"."state" IN ('delivered', 'canceled', 'undeliverable')));--> statement-breakpoint
ALTER TABLE "web_association_mail" ADD CONSTRAINT "web_association_mail_dispatched_check" CHECK ("web_association_mail"."state" NOT IN ('dispatching', 'unknown') OR "web_association_mail"."dispatched_at" IS NOT NULL);--> statement-breakpoint
ALTER TABLE "web_association_mail" ADD CONSTRAINT "web_association_mail_resolution_check" CHECK (("web_association_mail"."resolution" IS NULL) = ("web_association_mail"."resolved_at" IS NULL) AND ("web_association_mail"."resolution" IS NULL OR "web_association_mail"."resolution" IN ('delivered', 'not_delivered')));