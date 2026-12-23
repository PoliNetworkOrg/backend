CREATE TABLE "tg_removed_groups" (
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "tg_removed_groups_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"telegram_id" bigint NOT NULL,
	"added_at" timestamp (0) with time zone NOT NULL,
	"removed_at" timestamp (0) with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "tg_message_days" (
	"day" date PRIMARY KEY NOT NULL,
	"messages" integer NOT NULL
);
--> statement-breakpoint
-- Everything below is hand-written.
--
-- A deleted group stays in the count over time: the trigger keeps when it was added and removed, whoever deletes it (the
-- bot, the dashboard, a pod of the previous release still running).
CREATE FUNCTION public.tg_groups_removed() RETURNS trigger
  LANGUAGE plpgsql
  AS $$
BEGIN
  INSERT INTO public.tg_removed_groups (telegram_id, added_at, removed_at)
    SELECT telegram_id, created_at, now() FROM old_rows;
  RETURN NULL;
END $$;--> statement-breakpoint
CREATE TRIGGER tg_groups_removed AFTER DELETE ON public.tg_groups
  REFERENCING OLD TABLE AS old_rows
  FOR EACH STATEMENT EXECUTE FUNCTION public.tg_groups_removed();--> statement-breakpoint
-- The groups deleted before the trigger, from the audit log, which keeps the deleted row in "before". Drizzle's bun-sql
-- driver stored it as a JSON string; `#>> '{}'` reads that and a plain object alike. A chat that migrated to a
-- supergroup is one of the rows `tg.groups.create` replaced: in "before" and not in "after". The log cuts a long copy: past
-- 100 rows a list ends with the string "(N more)", past 64 KB the whole copy is a string that says so. With "after" cut, a
-- group missing from it may still be there, so that event is left out, as is one without a readable date.
WITH events AS (
  SELECT id, action, created_at, (before #>> '{}')::jsonb AS before,
    CASE WHEN after #>> '{}' IS NULL THEN '[]'::jsonb WHEN left(after #>> '{}', 1) = '[' THEN (after #>> '{}')::jsonb END AS after
  FROM public.common_audit_events
  WHERE action IN ('tg.groups.delete', 'tg.groups.leaveChat', 'tg.groups.create') AND outcome = 'success'
    AND left(before #>> '{}', 1) IN ('{', '[')
),
removed AS (
  SELECT id, created_at, before AS item FROM events
  WHERE action <> 'tg.groups.create' AND jsonb_typeof(before) = 'object'
  UNION ALL
  SELECT e.id, e.created_at, r.item
  FROM events e, jsonb_array_elements(CASE WHEN jsonb_typeof(e.before) = 'array' THEN e.before ELSE '[]'::jsonb END) AS r(item)
  WHERE e.action = 'tg.groups.create' AND jsonb_typeof(r.item) = 'object'
    AND NOT jsonb_path_exists(e.after, '$[*] ? (@.type() == "string")')
    AND NOT e.after @> jsonb_build_array(jsonb_build_object('telegramId', r.item -> 'telegramId'))
)
INSERT INTO public.tg_removed_groups (telegram_id, added_at, removed_at)
  SELECT (item ->> 'telegramId')::bigint, (item ->> 'createdAt')::timestamptz, created_at FROM removed
  WHERE item ->> 'telegramId' ~ '^-?\d{1,18}$' AND item ->> 'createdAt' ~ '^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}'
  ORDER BY id;--> statement-breakpoint
-- The messages still stored, up to yesterday: the retention job counts from here on, and corrects these. It keeps seven
-- days to the minute, so an older day than the last six may already have lost some of its messages: it is left out.
INSERT INTO public.tg_message_days (day, messages)
  SELECT ("timestamp" AT TIME ZONE 'Europe/Rome')::date, count(*) FROM public.tg_messages
  WHERE "timestamp" < (date_trunc('day', now() AT TIME ZONE 'Europe/Rome') AT TIME ZONE 'Europe/Rome')
    AND "timestamp" >= ((date_trunc('day', now() AT TIME ZONE 'Europe/Rome') - interval '6 days') AT TIME ZONE 'Europe/Rome')
  GROUP BY 1;
