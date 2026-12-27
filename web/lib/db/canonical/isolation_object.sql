CREATE OR REPLACE FUNCTION public.isolation_object(value jsonb, allowed text[], required text[])
 RETURNS boolean
 LANGUAGE sql
 IMMUTABLE
AS $function$
  SELECT (jsonb_typeof(value) = 'object' AND value ?& required AND value - allowed = '{}'::jsonb) IS TRUE
$function$;
