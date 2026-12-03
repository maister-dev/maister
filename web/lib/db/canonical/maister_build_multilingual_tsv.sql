CREATE OR REPLACE FUNCTION public.maister_build_multilingual_tsv(title text, body text, extra_a text DEFAULT ''::text, extra_b text DEFAULT ''::text)
 RETURNS tsvector
 LANGUAGE sql
 IMMUTABLE PARALLEL SAFE
AS $function$
  SELECT
    setweight(to_tsvector('russian', coalesce(title, '') || ' ' || coalesce(extra_a, '')), 'A')
    || setweight(to_tsvector('english', coalesce(title, '') || ' ' || coalesce(extra_a, '')), 'A')
    || setweight(to_tsvector('simple', coalesce(title, '') || ' ' || coalesce(extra_a, '')), 'A')
    || setweight(to_tsvector('russian', coalesce(extra_b, '')), 'B')
    || setweight(to_tsvector('english', coalesce(extra_b, '')), 'B')
    || setweight(to_tsvector('simple', coalesce(extra_b, '')), 'B')
    || setweight(to_tsvector('russian', coalesce(body, '')), 'C')
    || setweight(to_tsvector('english', coalesce(body, '')), 'C')
    || setweight(to_tsvector('simple', coalesce(body, '')), 'C');
$function$;
