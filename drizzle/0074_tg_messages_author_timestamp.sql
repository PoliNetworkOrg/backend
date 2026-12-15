-- Admin's history of one user across every chat. On a populated database build the index beforehand, outside a
-- transaction, with exactly this definition (the pre-deploy step):
--   CREATE INDEX CONCURRENTLY tg_messages_author_timestamp_idx ON tg_messages USING btree (author_id, "timestamp" DESC);
-- This migration then keeps that index. On a fresh database it creates it. It refuses an index of the same name with
-- another definition, or one left invalid by an interrupted concurrent build: drop that one first
-- (DROP INDEX CONCURRENTLY tg_messages_author_timestamp_idx) and build it again.
DO $$
DECLARE
  existing record;
  expected text;
BEGIN
  SELECT format('CREATE INDEX tg_messages_author_timestamp_idx ON %I.tg_messages USING btree (author_id, "timestamp" DESC)', n.nspname)
    INTO expected
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE c.oid = 'tg_messages'::regclass;
  SELECT i.indisvalid, i.indisready, i.indrelid = 'tg_messages'::regclass AS on_table, pg_get_indexdef(i.indexrelid) AS definition
    INTO existing
    FROM pg_index i
    WHERE i.indexrelid = to_regclass('tg_messages_author_timestamp_idx');
  IF NOT FOUND THEN
    CREATE INDEX "tg_messages_author_timestamp_idx" ON "tg_messages" USING btree ("author_id","timestamp" DESC);
  ELSIF NOT existing.on_table OR existing.definition IS DISTINCT FROM expected THEN
    RAISE EXCEPTION 'tg_messages_author_timestamp_idx exists with an unexpected definition: %', existing.definition
      USING HINT = 'Expected: ' || expected;
  ELSIF NOT (existing.indisvalid AND existing.indisready) THEN
    RAISE EXCEPTION 'tg_messages_author_timestamp_idx is invalid (an interrupted concurrent build)'
      USING HINT = 'Run DROP INDEX CONCURRENTLY tg_messages_author_timestamp_idx, then build it again.';
  ELSE
    RAISE NOTICE 'tg_messages_author_timestamp_idx was built before the migration: kept';
  END IF;
END $$;
