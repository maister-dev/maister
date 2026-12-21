CREATE OR REPLACE FUNCTION public.isolation_json_digest(value jsonb)
 RETURNS text
 LANGUAGE plpgsql
 IMMUTABLE STRICT
AS $function$
DECLARE
  encoded text;
BEGIN
  encoded := public.isolation_canonical_json(value);
  RETURN encode(sha256(convert_to(encoded,'UTF8')),'hex');
END $function$;
