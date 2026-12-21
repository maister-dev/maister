CREATE OR REPLACE FUNCTION public.isolation_canonical_json(value jsonb)
 RETURNS text
 LANGUAGE plpgsql
 IMMUTABLE STRICT
AS $function$
DECLARE
  parts text;
BEGIN
  CASE jsonb_typeof(value)
  WHEN 'object' THEN
    SELECT string_agg(to_jsonb(key)::text || ':' || public.isolation_canonical_json(item),',' ORDER BY key COLLATE "C")
      INTO parts FROM jsonb_each(value) AS entries(key,item);
    RETURN '{' || coalesce(parts,'') || '}';
  WHEN 'array' THEN
    SELECT string_agg(public.isolation_canonical_json(item),',' ORDER BY ord) INTO parts
      FROM jsonb_array_elements(value) WITH ORDINALITY AS entries(item,ord);
    RETURN '[' || coalesce(parts,'') || ']';
  ELSE RETURN value::text;
  END CASE;
END $function$;
