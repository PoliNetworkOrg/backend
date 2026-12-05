ALTER TABLE "people_mail" ADD COLUMN "attempts" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "people_mail" ADD COLUMN "retry_at" timestamp with time zone;--> statement-breakpoint
-- Invite emails that won't be sent (again) keep no usable link: only the token's hash stays, in people_invites.
UPDATE "people_mail" SET "text" = regexp_replace("text", '([?&]token=)[A-Za-z0-9_-]{43}', '\1[redacted]', 'g') WHERE "id" LIKE 'invite:%' AND "status" IN ('sent', 'failed', 'cancelled');
