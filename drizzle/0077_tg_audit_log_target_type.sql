-- A user's moderation history (tg.auditLog by target) and the retention sweep's lookups of a target's earlier records
-- (src/utils/audit-log.ts). On a populated database the pre-deploy step (src/db/deploy.ts, registered in
-- src/db/online-indexes.ts) builds it beforehand, outside a transaction, with exactly this definition:
--   CREATE INDEX CONCURRENTLY tg_audit_log_target_type_idx ON tg_audit_log USING btree (target_id, type);
-- This migration then keeps that index. On a fresh database it creates it. It refuses an index of the same name with
-- another definition, or one left invalid by an interrupted concurrent build: drop that one first
-- (DROP INDEX CONCURRENTLY tg_audit_log_target_type_idx) and build it again.
DO $$
DECLARE
  existing record;
  expected text;
BEGIN
  SELECT format('CREATE INDEX tg_audit_log_target_type_idx ON %I.tg_audit_log USING btree (target_id, type)', n.nspname)
    INTO expected
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE c.oid = 'tg_audit_log'::regclass;
  SELECT i.indisvalid, i.indisready, i.indrelid = 'tg_audit_log'::regclass AS on_table, pg_get_indexdef(i.indexrelid) AS definition
    INTO existing
    FROM pg_index i
    WHERE i.indexrelid = to_regclass('tg_audit_log_target_type_idx');
  IF NOT FOUND THEN
    CREATE INDEX "tg_audit_log_target_type_idx" ON "tg_audit_log" USING btree ("target_id","type");
  ELSIF NOT existing.on_table OR existing.definition IS DISTINCT FROM expected THEN
    RAISE EXCEPTION 'tg_audit_log_target_type_idx exists with an unexpected definition: %', existing.definition
      USING HINT = 'Expected: ' || expected;
  ELSIF NOT (existing.indisvalid AND existing.indisready) THEN
    RAISE EXCEPTION 'tg_audit_log_target_type_idx is invalid (an interrupted concurrent build)'
      USING HINT = 'Run DROP INDEX CONCURRENTLY tg_audit_log_target_type_idx, then build it again.';
  ELSE
    RAISE NOTICE 'tg_audit_log_target_type_idx was built before the migration: kept';
  END IF;
END $$;
