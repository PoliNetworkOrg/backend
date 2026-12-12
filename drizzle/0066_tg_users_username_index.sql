-- Blind index of the normalized username, so tg.users.getByUsername stops relying on deterministic encryption
-- (backend#136). Filled by the app on every upsert; rows written before it have NULL until they are rewritten.
-- IF NOT EXISTS: the migration may be regenerated with a newer timestamp when rebasing.
ALTER TABLE "tg_users" ADD COLUMN IF NOT EXISTS "username_index" varchar(64);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "tg_users_username_index_idx" ON "tg_users" USING btree ("username_index");
