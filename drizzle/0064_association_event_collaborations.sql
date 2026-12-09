ALTER TABLE "web_association_event_transition" DROP CONSTRAINT "web_association_event_transition_kind";--> statement-breakpoint
ALTER TABLE "web_association_event" ADD COLUMN "collaboration_decisions" jsonb DEFAULT '{}'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "web_association_event" ADD COLUMN "published" jsonb;--> statement-breakpoint
ALTER TABLE "web_association_event" ADD COLUMN "submission_id" uuid;--> statement-breakpoint
ALTER TABLE "web_association_event" ADD COLUMN "submitted_revision" integer;--> statement-breakpoint
CREATE INDEX "web_association_event_published_co_organizers_idx" ON "web_association_event" USING gin (("published" -> 'content' -> 'coOrganizerIds'));--> statement-breakpoint
ALTER TABLE "web_association_event_transition" ADD CONSTRAINT "web_association_event_transition_kind" CHECK ("web_association_event_transition"."kind" IN ('transition', 'comment', 'deleted', 'collaboration', 'restored'));--> statement-breakpoint
-- Co-organizers added before they were asked count as confirmed until the event is sent to PoliNetwork again: those of
-- events already published, and of events already waiting for review, whose co-organizers were never invited.
UPDATE "web_association_event" AS "event"
SET "collaboration_decisions" = (
  SELECT jsonb_object_agg("co"."association_id", 'legacy'::text)
  FROM jsonb_array_elements_text("event"."content"->'coOrganizerIds') AS "co"("association_id")
)
WHERE "event"."status" IN ('submitted', 'approved', 'cancelled')
  AND jsonb_array_length("event"."content"->'coOrganizerIds') > 0;
--> statement-breakpoint
-- The version on the website is the current content of an approved or cancelled event, approved at its last approval.
UPDATE "web_association_event" AS "event"
SET "published" = jsonb_build_object(
  'content', "event"."content",
  'collaborationDecisions', "event"."collaboration_decisions",
  'approvedAt', to_jsonb(coalesce(
    (
      SELECT max("t"."at") FROM "web_association_event_transition" AS "t"
      WHERE "t"."event_id" = "event"."id" AND "t"."to_status" = 'approved'
    ),
    "event"."updated_at"
  ))
)
WHERE "event"."status" IN ('approved', 'cancelled');
--> statement-breakpoint
-- An event waiting for review answers to its latest submission, at the revision it has now: an answer prepared on an
-- older revision is asked to reload once.
UPDATE "web_association_event" AS "event"
SET
  "submission_id" = (
    SELECT "t"."id" FROM "web_association_event_transition" AS "t"
    WHERE "t"."event_id" = "event"."id" AND "t"."to_status" = 'submitted'
    ORDER BY "t"."at" DESC
    LIMIT 1
  ),
  "submitted_revision" = "event"."revision"
WHERE "event"."status" = 'submitted';
