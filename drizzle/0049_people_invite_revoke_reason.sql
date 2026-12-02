ALTER TABLE "people_invites" ADD COLUMN "revoke_reason" text;--> statement-breakpoint
-- Why invites closed before this column: People closed them in the same call that sent a newer invite (replaced) or
-- linked the record (linked), a moment apart; any other was withdrawn by hand (revoked).
UPDATE "people_invites" AS "invite"
SET "revoke_reason" = CASE
	WHEN EXISTS (
		SELECT 1 FROM "people_invites" AS "newer"
		WHERE "newer"."person_id" = "invite"."person_id"
			AND "newer"."id" <> "invite"."id"
			AND "newer"."sent_at" > "invite"."sent_at"
			AND "newer"."sent_at" BETWEEN "invite"."revoked_at" - interval '5 seconds' AND "invite"."revoked_at" + interval '5 seconds'
	) THEN 'replaced'
	WHEN EXISTS (
		SELECT 1 FROM "people_persons" AS "person"
		WHERE "person"."id" = "invite"."person_id"
			AND "person"."linked_at" BETWEEN "invite"."revoked_at" - interval '5 seconds' AND "invite"."revoked_at" + interval '5 seconds'
	) THEN 'linked'
	ELSE 'revoked'
END
WHERE "invite"."revoked_at" IS NOT NULL AND "invite"."accepted_at" IS NULL;
