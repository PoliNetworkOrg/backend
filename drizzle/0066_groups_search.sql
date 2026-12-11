-- Group search (src/groups/search.ts): trigram similarity and accent-insensitive matching.
-- Both extensions are trusted, and ship with the official PostgreSQL images.
CREATE EXTENSION IF NOT EXISTS pg_trgm WITH SCHEMA public;--> statement-breakpoint
CREATE EXTENSION IF NOT EXISTS unaccent WITH SCHEMA public;--> statement-breakpoint
-- `unaccent()` is only STABLE, because its dictionary can change. Naming the dictionary and the function by schema makes
-- the result depend on the input alone, so the wrapper can be IMMUTABLE and used in expression indexes. At about 800
-- groups a sequential scan is fast enough, so no index is created yet.
CREATE OR REPLACE FUNCTION public.f_unaccent(text) RETURNS text
  LANGUAGE sql IMMUTABLE PARALLEL SAFE STRICT
  AS $$ SELECT public.unaccent('public.unaccent'::regdictionary, $1) $$;
