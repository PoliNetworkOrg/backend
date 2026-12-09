ALTER TABLE "web_association_event" ADD COLUMN "collaboration_decisions" jsonb DEFAULT '{}'::jsonb NOT NULL;
--> statement-breakpoint
-- Preserve credits on already published events. Any later edit requires a new confirmation.
UPDATE "web_association_event" AS "event"
SET "collaboration_decisions" = (
  SELECT jsonb_object_agg("association_id", 'legacy'::text)
  FROM jsonb_array_elements_text("event"."content"->'coOrganizerIds') AS "co"("association_id")
)
WHERE "event"."status" IN ('approved', 'cancelled')
  AND jsonb_array_length("event"."content"->'coOrganizerIds') > 0;
