CREATE TABLE "common_group_search_invalidations" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "common_group_search_invalidations_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"platform" varchar(2),
	"source_id" bigint,
	"reason" varchar(64) NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "common_group_search_invalidations_scope_check" CHECK (("common_group_search_invalidations"."platform" IS NULL OR "common_group_search_invalidations"."platform" IN ('tg', 'wa')) AND ("common_group_search_invalidations"."source_id" IS NULL OR "common_group_search_invalidations"."platform" IS NOT NULL))
);
--> statement-breakpoint
CREATE TABLE "common_group_search_prepared" (
	"platform" varchar(2) NOT NULL,
	"source_id" bigint NOT NULL,
	"format_version" integer NOT NULL,
	"labels" text[] NOT NULL,
	"search_title" text NOT NULL,
	"words" text NOT NULL,
	"other_words" text[] NOT NULL,
	CONSTRAINT "common_group_search_prepared_platform_source_id_pk" PRIMARY KEY("platform","source_id"),
	CONSTRAINT "common_group_search_prepared_platform_check" CHECK ("common_group_search_prepared"."platform" IN ('tg', 'wa'))
);
--> statement-breakpoint
CREATE TABLE "common_group_search_state" (
	"id" smallint PRIMARY KEY DEFAULT 1 NOT NULL,
	"format_version" integer,
	"refreshed_at" timestamp with time zone,
	"rows" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "common_group_search_state_single_check" CHECK ("common_group_search_state"."id" = 1)
);
--> statement-breakpoint
-- Prepared group search (lane A4 reads it; src/db/schema/common/group-search.ts). Everything below is hand-written.
--
-- The derivation, as src/groups/search.ts writes it for a non-empty query: one place for the refresh and for parity tests.
CREATE FUNCTION public.common_group_search_fold(text) RETURNS text
  LANGUAGE sql IMMUTABLE PARALLEL SAFE STRICT
  AS $$ SELECT lower(public.f_unaccent(normalize($1, NFKD))) $$;--> statement-breakpoint
CREATE FUNCTION public.common_group_search_words(text) RETURNS text
  LANGUAGE sql IMMUTABLE PARALLEL SAFE STRICT
  AS $$ SELECT trim(regexp_replace($1, '[^[:alnum:]]+', ' ', 'g')) $$;--> statement-breakpoint
-- Every group of both platforms, hidden ones included, with its search text computed live.
CREATE VIEW public.common_group_search_source AS
  WITH found AS (
    SELECT 'tg'::varchar(2) AS platform, g.telegram_id AS source_id, g.title, g.tag,
      coalesce((
        SELECT array_agg(l.label::text ORDER BY l.label)
        FROM public.tg_group_label_relations r JOIN public.common_group_labels l ON l.id = r.label_id
        WHERE r.group_id = g.telegram_id
      ), '{}'::text[]) AS labels
    FROM public.tg_groups g
    UNION ALL
    SELECT 'wa'::varchar(2), g.group_id, g.title, NULL::varchar,
      coalesce((
        SELECT array_agg(l.label::text ORDER BY l.label)
        FROM public.wa_group_label_relations r JOIN public.common_group_labels l ON l.id = r.label_id
        WHERE r.group_id = g.group_id
      ), '{}'::text[])
    FROM public.wa_groups g
  ),
  folded AS (
    SELECT platform, source_id, labels, public.common_group_search_fold(title) AS search_title,
      public.common_group_search_fold(
        regexp_replace(coalesce(tag, ''), '([[:lower:]])([[:upper:]])', '\1 \2', 'g') || ' ' || array_to_string(labels, ' ')
      ) AS search_others
    FROM found
  )
  SELECT platform, source_id, labels, search_title,
    public.common_group_search_words(search_title || ' ' || search_others) AS words,
    string_to_array(public.common_group_search_words(search_others), ' ') AS other_words
  FROM folded;--> statement-breakpoint
-- Whether prepared rows of `version` may be served: built in that format, and no change since. Call it in the same
-- statement (or REPEATABLE READ transaction) as the read it guards.
CREATE FUNCTION public.common_group_search_ready(version integer) RETURNS boolean
  LANGUAGE sql STABLE
  AS $$
    SELECT coalesce((SELECT s.format_version = version FROM public.common_group_search_state s WHERE s.id = 1), false)
      AND NOT EXISTS (SELECT 1 FROM public.common_group_search_invalidations)
  $$;--> statement-breakpoint
-- The full refresh. Run it alone in a REPEATABLE READ transaction:
--   BEGIN ISOLATION LEVEL REPEATABLE READ; SELECT public.common_group_search_refresh(); COMMIT;
-- and retry a serialization failure (SQLSTATE 40001) a bounded number of times. One worker at a time: a second one
-- gets {"status": "busy"} at once. It replaces the prepared rows from its snapshot and deletes only the invalidations
-- that snapshot saw: one written by a transaction that commits later stays, and leaves the search not ready.
-- A refresh whose snapshot predates another refresh's commit fails with 40001 instead of writing older rows.
CREATE FUNCTION public.common_group_search_refresh() RETURNS jsonb
  LANGUAGE plpgsql
  AS $$
DECLARE
  built integer;
  cleared integer;
BEGIN
  IF current_setting('transaction_isolation') NOT IN ('repeatable read', 'serializable') THEN
    RAISE EXCEPTION 'common_group_search_refresh() must run in a REPEATABLE READ transaction'
      USING ERRCODE = 'invalid_transaction_state';
  END IF;
  IF NOT pg_try_advisory_xact_lock(hashtext('common_group_search_refresh')) THEN
    RETURN jsonb_build_object('status', 'busy');
  END IF;
  DELETE FROM public.common_group_search_prepared;
  INSERT INTO public.common_group_search_prepared (platform, source_id, format_version, labels, search_title, words, other_words)
    SELECT platform, source_id, 1, labels, search_title, words, other_words FROM public.common_group_search_source;
  GET DIAGNOSTICS built = ROW_COUNT;
  -- Under REPEATABLE READ this deletes exactly the rows visible in the snapshot.
  DELETE FROM public.common_group_search_invalidations;
  GET DIAGNOSTICS cleared = ROW_COUNT;
  INSERT INTO public.common_group_search_state AS s (id, format_version, refreshed_at, rows)
    VALUES (1, 1, now(), built)
    ON CONFLICT (id) DO UPDATE SET format_version = excluded.format_version, refreshed_at = excluded.refreshed_at, rows = excluded.rows;
  RETURN jsonb_build_object('status', 'refreshed', 'formatVersion', 1, 'rows', built, 'invalidations', cleared);
END $$;--> statement-breakpoint
-- Invalidation triggers: statement-level, so a bulk import or a cascade appends one INSERT ... SELECT per statement.
-- An update appends only for rows whose key or search text changed (link, visibility and timestamps stay live).
CREATE FUNCTION public.common_group_search_invalidate_tg_groups() RETURNS trigger
  LANGUAGE plpgsql
  AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    INSERT INTO public.common_group_search_invalidations (platform, source_id, reason)
      SELECT DISTINCT 'tg', telegram_id, 'tg_groups:insert' FROM new_rows;
  ELSIF TG_OP = 'DELETE' THEN
    INSERT INTO public.common_group_search_invalidations (platform, source_id, reason)
      SELECT DISTINCT 'tg', telegram_id, 'tg_groups:delete' FROM old_rows;
  ELSIF TG_OP = 'UPDATE' THEN
    INSERT INTO public.common_group_search_invalidations (platform, source_id, reason)
      SELECT DISTINCT 'tg', id, 'tg_groups:update' FROM (
        (SELECT telegram_id AS id, title, tag FROM new_rows EXCEPT SELECT telegram_id, title, tag FROM old_rows)
        UNION ALL
        (SELECT telegram_id, title, tag FROM old_rows EXCEPT SELECT telegram_id, title, tag FROM new_rows)
      ) changed;
  ELSE
    INSERT INTO public.common_group_search_invalidations (platform, source_id, reason) VALUES ('tg', NULL, 'tg_groups:truncate');
  END IF;
  RETURN NULL;
END $$;--> statement-breakpoint
CREATE FUNCTION public.common_group_search_invalidate_wa_groups() RETURNS trigger
  LANGUAGE plpgsql
  AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    INSERT INTO public.common_group_search_invalidations (platform, source_id, reason)
      SELECT DISTINCT 'wa', group_id, 'wa_groups:insert' FROM new_rows;
  ELSIF TG_OP = 'DELETE' THEN
    INSERT INTO public.common_group_search_invalidations (platform, source_id, reason)
      SELECT DISTINCT 'wa', group_id, 'wa_groups:delete' FROM old_rows;
  ELSIF TG_OP = 'UPDATE' THEN
    INSERT INTO public.common_group_search_invalidations (platform, source_id, reason)
      SELECT DISTINCT 'wa', id, 'wa_groups:update' FROM (
        (SELECT group_id AS id, title FROM new_rows EXCEPT SELECT group_id, title FROM old_rows)
        UNION ALL
        (SELECT group_id, title FROM old_rows EXCEPT SELECT group_id, title FROM new_rows)
      ) changed;
  ELSE
    INSERT INTO public.common_group_search_invalidations (platform, source_id, reason) VALUES ('wa', NULL, 'wa_groups:truncate');
  END IF;
  RETURN NULL;
END $$;--> statement-breakpoint
-- tg_group_label_relations and wa_group_label_relations: TG_ARGV[0] is the platform.
CREATE FUNCTION public.common_group_search_invalidate_relations() RETURNS trigger
  LANGUAGE plpgsql
  AS $$
DECLARE
  reason text := TG_TABLE_NAME || ':' || lower(TG_OP);
BEGIN
  IF TG_OP = 'INSERT' THEN
    INSERT INTO public.common_group_search_invalidations (platform, source_id, reason)
      SELECT DISTINCT TG_ARGV[0], group_id, reason FROM new_rows;
  ELSIF TG_OP = 'DELETE' THEN
    INSERT INTO public.common_group_search_invalidations (platform, source_id, reason)
      SELECT DISTINCT TG_ARGV[0], group_id, reason FROM old_rows;
  ELSIF TG_OP = 'UPDATE' THEN
    INSERT INTO public.common_group_search_invalidations (platform, source_id, reason)
      SELECT DISTINCT TG_ARGV[0], group_id, reason FROM (
        (SELECT group_id, label_id FROM new_rows EXCEPT SELECT group_id, label_id FROM old_rows)
        UNION ALL
        (SELECT group_id, label_id FROM old_rows EXCEPT SELECT group_id, label_id FROM new_rows)
      ) moved;
  ELSE
    INSERT INTO public.common_group_search_invalidations (platform, source_id, reason) VALUES (TG_ARGV[0], NULL, reason);
  END IF;
  RETURN NULL;
END $$;--> statement-breakpoint
-- A renamed (or deleted) label changes the search text of every group that carries it, on both platforms.
CREATE FUNCTION public.common_group_search_invalidate_labels() RETURNS trigger
  LANGUAGE plpgsql
  AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    INSERT INTO public.common_group_search_invalidations (platform, source_id, reason)
      WITH changed AS (
        SELECT id FROM (
          (SELECT id, label FROM new_rows EXCEPT SELECT id, label FROM old_rows)
          UNION ALL
          (SELECT id, label FROM old_rows EXCEPT SELECT id, label FROM new_rows)
        ) c
      )
      SELECT 'tg', r.group_id, 'common_group_labels:update' FROM public.tg_group_label_relations r WHERE r.label_id IN (SELECT id FROM changed)
      UNION
      SELECT 'wa', r.group_id, 'common_group_labels:update' FROM public.wa_group_label_relations r WHERE r.label_id IN (SELECT id FROM changed);
  ELSIF TG_OP = 'DELETE' THEN
    INSERT INTO public.common_group_search_invalidations (platform, source_id, reason)
      SELECT 'tg', r.group_id, 'common_group_labels:delete' FROM public.tg_group_label_relations r WHERE r.label_id IN (SELECT id FROM old_rows)
      UNION
      SELECT 'wa', r.group_id, 'common_group_labels:delete' FROM public.wa_group_label_relations r WHERE r.label_id IN (SELECT id FROM old_rows);
  ELSE
    INSERT INTO public.common_group_search_invalidations (platform, source_id, reason) VALUES (NULL, NULL, 'common_group_labels:truncate');
  END IF;
  RETURN NULL;
END $$;--> statement-breakpoint
CREATE TRIGGER "common_group_search_insert" AFTER INSERT ON public.tg_groups REFERENCING NEW TABLE AS new_rows
  FOR EACH STATEMENT EXECUTE FUNCTION public.common_group_search_invalidate_tg_groups();--> statement-breakpoint
CREATE TRIGGER "common_group_search_update" AFTER UPDATE ON public.tg_groups REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows
  FOR EACH STATEMENT EXECUTE FUNCTION public.common_group_search_invalidate_tg_groups();--> statement-breakpoint
CREATE TRIGGER "common_group_search_delete" AFTER DELETE ON public.tg_groups REFERENCING OLD TABLE AS old_rows
  FOR EACH STATEMENT EXECUTE FUNCTION public.common_group_search_invalidate_tg_groups();--> statement-breakpoint
CREATE TRIGGER "common_group_search_truncate" AFTER TRUNCATE ON public.tg_groups
  FOR EACH STATEMENT EXECUTE FUNCTION public.common_group_search_invalidate_tg_groups();--> statement-breakpoint
CREATE TRIGGER "common_group_search_insert" AFTER INSERT ON public.wa_groups REFERENCING NEW TABLE AS new_rows
  FOR EACH STATEMENT EXECUTE FUNCTION public.common_group_search_invalidate_wa_groups();--> statement-breakpoint
CREATE TRIGGER "common_group_search_update" AFTER UPDATE ON public.wa_groups REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows
  FOR EACH STATEMENT EXECUTE FUNCTION public.common_group_search_invalidate_wa_groups();--> statement-breakpoint
CREATE TRIGGER "common_group_search_delete" AFTER DELETE ON public.wa_groups REFERENCING OLD TABLE AS old_rows
  FOR EACH STATEMENT EXECUTE FUNCTION public.common_group_search_invalidate_wa_groups();--> statement-breakpoint
CREATE TRIGGER "common_group_search_truncate" AFTER TRUNCATE ON public.wa_groups
  FOR EACH STATEMENT EXECUTE FUNCTION public.common_group_search_invalidate_wa_groups();--> statement-breakpoint
CREATE TRIGGER "common_group_search_insert" AFTER INSERT ON public.tg_group_label_relations REFERENCING NEW TABLE AS new_rows
  FOR EACH STATEMENT EXECUTE FUNCTION public.common_group_search_invalidate_relations('tg');--> statement-breakpoint
CREATE TRIGGER "common_group_search_update" AFTER UPDATE ON public.tg_group_label_relations REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows
  FOR EACH STATEMENT EXECUTE FUNCTION public.common_group_search_invalidate_relations('tg');--> statement-breakpoint
CREATE TRIGGER "common_group_search_delete" AFTER DELETE ON public.tg_group_label_relations REFERENCING OLD TABLE AS old_rows
  FOR EACH STATEMENT EXECUTE FUNCTION public.common_group_search_invalidate_relations('tg');--> statement-breakpoint
CREATE TRIGGER "common_group_search_truncate" AFTER TRUNCATE ON public.tg_group_label_relations
  FOR EACH STATEMENT EXECUTE FUNCTION public.common_group_search_invalidate_relations('tg');--> statement-breakpoint
CREATE TRIGGER "common_group_search_insert" AFTER INSERT ON public.wa_group_label_relations REFERENCING NEW TABLE AS new_rows
  FOR EACH STATEMENT EXECUTE FUNCTION public.common_group_search_invalidate_relations('wa');--> statement-breakpoint
CREATE TRIGGER "common_group_search_update" AFTER UPDATE ON public.wa_group_label_relations REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows
  FOR EACH STATEMENT EXECUTE FUNCTION public.common_group_search_invalidate_relations('wa');--> statement-breakpoint
CREATE TRIGGER "common_group_search_delete" AFTER DELETE ON public.wa_group_label_relations REFERENCING OLD TABLE AS old_rows
  FOR EACH STATEMENT EXECUTE FUNCTION public.common_group_search_invalidate_relations('wa');--> statement-breakpoint
CREATE TRIGGER "common_group_search_truncate" AFTER TRUNCATE ON public.wa_group_label_relations
  FOR EACH STATEMENT EXECUTE FUNCTION public.common_group_search_invalidate_relations('wa');--> statement-breakpoint
CREATE TRIGGER "common_group_search_update" AFTER UPDATE ON public.common_group_labels REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows
  FOR EACH STATEMENT EXECUTE FUNCTION public.common_group_search_invalidate_labels();--> statement-breakpoint
CREATE TRIGGER "common_group_search_delete" AFTER DELETE ON public.common_group_labels REFERENCING OLD TABLE AS old_rows
  FOR EACH STATEMENT EXECUTE FUNCTION public.common_group_search_invalidate_labels();--> statement-breakpoint
CREATE TRIGGER "common_group_search_truncate" AFTER TRUNCATE ON public.common_group_labels
  FOR EACH STATEMENT EXECUTE FUNCTION public.common_group_search_invalidate_labels();--> statement-breakpoint
-- Nothing is prepared yet: the search is not ready until the first refresh.
INSERT INTO public.common_group_search_state (id) VALUES (1);--> statement-breakpoint
INSERT INTO public.common_group_search_invalidations (platform, source_id, reason) VALUES (NULL, NULL, 'migration');
