CREATE OR REPLACE FUNCTION public.brain_jsonb_tags_text(tags jsonb)
 RETURNS text
 LANGUAGE sql
 IMMUTABLE PARALLEL SAFE
AS $function$
  SELECT CASE
    WHEN tags IS NULL OR jsonb_typeof(tags) <> 'array' THEN ''
    ELSE coalesce((SELECT string_agg(elem, ' ') FROM jsonb_array_elements_text(tags) AS elem), '')
  END;
$function$;
