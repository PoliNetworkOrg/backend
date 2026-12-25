CREATE TABLE "common_group_join_links" (
	"code" varchar(6) PRIMARY KEY NOT NULL,
	"platform" varchar(2) NOT NULL,
	"group_id" bigint NOT NULL,
	"synced_target" varchar(128),
	"synced_at" timestamp with time zone,
	"removed_at" timestamp with time zone,
	"removed_link" varchar(128),
	"updated_at" timestamp (0) with time zone,
	"created_at" timestamp (0) with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "common_group_join_links_group_unique" UNIQUE("platform","group_id"),
	CONSTRAINT "common_group_join_links_code_check" CHECK ("common_group_join_links"."code" ~ '^[2-9A-HJKMNP-Z]{6}$'),
	CONSTRAINT "common_group_join_links_platform_check" CHECK ("common_group_join_links"."platform" IN ('tg', 'wa'))
);
--> statement-breakpoint
DROP VIEW "public"."groups_view";--> statement-breakpoint
CREATE INDEX "common_group_join_links_removed_link_idx" ON "common_group_join_links" USING btree ("platform","removed_link") WHERE "common_group_join_links"."removed_link" IS NOT NULL;--> statement-breakpoint
CREATE VIEW "public"."groups_view" AS ((select "tg_groups"."telegram_id", "tg_groups"."title", "tg_groups"."link", "tg_groups"."hide", 'tg' as "type", "common_group_join_links"."code" from "tg_groups" left join "common_group_join_links" on ("common_group_join_links"."platform" = 'tg' and "common_group_join_links"."group_id" = "tg_groups"."telegram_id")) union all (select "wa_groups"."group_id", "wa_groups"."title", "wa_groups"."link", "wa_groups"."hide", 'wa' as "type", "common_group_join_links"."code" from "wa_groups" left join "common_group_join_links" on ("common_group_join_links"."platform" = 'wa' and "common_group_join_links"."group_id" = "wa_groups"."group_id")));--> statement-breakpoint
-- Everything below is hand-written (README.md, "Join codes").
--
-- A random code. gen_random_uuid() draws from the server's strong random source, so a code tells nothing about the
-- others: 48 of its bits, written in base 31.
CREATE FUNCTION public.common_group_join_links_random_code() RETURNS varchar
  LANGUAGE plpgsql VOLATILE
  AS $$
DECLARE
  alphabet constant text := '23456789ABCDEFGHJKMNPQRSTUVWXYZ';
  bits bigint := ('x' || left(replace(gen_random_uuid()::text, '-', ''), 12))::bit(48)::bigint;
  code text := '';
BEGIN
  FOR i IN 1..6 LOOP
    code := code || substr(alphabet, (bits % 31)::integer + 1, 1);
    bits := bits / 31;
  END LOOP;
  RETURN code;
END $$;--> statement-breakpoint
-- What identifies an invite: the link without its scheme, query, fragment and trailing slash, with the host in lower case.
-- Two links to the same group may differ in those (`isSameInvite` in src/routers/wa/groups.ts).
CREATE FUNCTION public.common_group_join_links_invite(link varchar) RETURNS varchar
  LANGUAGE sql IMMUTABLE STRICT
  AS $$
    SELECT lower(split_part(bare, '/', 1)) || substr(bare, length(split_part(bare, '/', 1)) + 1)
    FROM (SELECT regexp_replace(regexp_replace(link, '^https?://', '', 'i'), '/?([?#].*)?$', '') AS bare) b
  $$;--> statement-breakpoint
-- Makes sure that a group has a code. In order: the code it has already (also from before it was deleted), the code of
-- a deleted group that had the same invite (a chat that migrated to a supergroup, a WhatsApp group added again), a new
-- one.
CREATE FUNCTION public.common_group_join_links_assign(group_platform varchar, id bigint, link varchar) RETURNS void
  LANGUAGE plpgsql
  AS $$
BEGIN
  UPDATE public.common_group_join_links l SET removed_at = NULL, removed_link = NULL, updated_at = now()
    WHERE l.platform = group_platform AND l.group_id = id AND l.removed_at IS NOT NULL;
  IF EXISTS (SELECT 1 FROM public.common_group_join_links l WHERE l.platform = group_platform AND l.group_id = id) THEN
    RETURN;
  END IF;
  UPDATE public.common_group_join_links l
    SET group_id = id, removed_at = NULL, removed_link = NULL, updated_at = now()
    WHERE l.code = (
      SELECT r.code FROM public.common_group_join_links r
      WHERE r.platform = group_platform AND r.removed_link = public.common_group_join_links_invite(link)
      ORDER BY r.removed_at DESC LIMIT 1
    )
    -- Checked again after waiting for another transaction that took the same code: this group then gets a new one.
    AND l.removed_at IS NOT NULL;
  IF FOUND THEN
    RETURN;
  END IF;
  LOOP
    INSERT INTO public.common_group_join_links (code, platform, group_id)
      VALUES (public.common_group_join_links_random_code(), group_platform, id)
      ON CONFLICT (code) DO NOTHING;
    EXIT WHEN FOUND;
  END LOOP;
END $$;--> statement-breakpoint
-- On tg_groups and wa_groups, whoever writes: the API, a script, a pod of the previous release still running.
CREATE FUNCTION public.common_group_join_links_track() RETURNS trigger
  LANGUAGE plpgsql
  AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF TG_TABLE_NAME = 'tg_groups' THEN
      PERFORM public.common_group_join_links_assign('tg', NEW.telegram_id, NEW.link);
    ELSE
      PERFORM public.common_group_join_links_assign('wa', NEW.group_id, NEW.link);
    END IF;
  ELSIF TG_TABLE_NAME = 'tg_groups' THEN
    UPDATE public.common_group_join_links
      SET removed_at = clock_timestamp(), removed_link = public.common_group_join_links_invite(OLD.link), updated_at = now()
      WHERE platform = 'tg' AND group_id = OLD.telegram_id;
  ELSE
    UPDATE public.common_group_join_links
      SET removed_at = clock_timestamp(), removed_link = public.common_group_join_links_invite(OLD.link), updated_at = now()
      WHERE platform = 'wa' AND group_id = OLD.group_id;
  END IF;
  RETURN NULL;
END $$;--> statement-breakpoint
CREATE TRIGGER common_group_join_links_track AFTER INSERT OR DELETE ON public.tg_groups
  FOR EACH ROW EXECUTE FUNCTION public.common_group_join_links_track();--> statement-breakpoint
CREATE TRIGGER common_group_join_links_track AFTER INSERT OR DELETE ON public.wa_groups
  FOR EACH ROW EXECUTE FUNCTION public.common_group_join_links_track();--> statement-breakpoint
-- Assigns a code to every group without one and returns how many it assigned: 0 when run again. The triggers already hold
-- both tables, so no group is added between them and this first run.
CREATE FUNCTION public.common_group_join_links_backfill() RETURNS integer
  LANGUAGE sql
  AS $$
    SELECT count(public.common_group_join_links_assign(g.platform, g.id, g.link))::integer FROM (
      SELECT 'tg'::varchar AS platform, telegram_id AS id, link FROM public.tg_groups
      UNION ALL
      SELECT 'wa'::varchar, group_id, link FROM public.wa_groups
    ) g
    WHERE NOT EXISTS (
      SELECT 1 FROM public.common_group_join_links l
      WHERE l.platform = g.platform AND l.group_id = g.id AND l.removed_at IS NULL
    )
  $$;--> statement-breakpoint
SELECT public.common_group_join_links_backfill();
