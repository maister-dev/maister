CREATE OR REPLACE FUNCTION public.isolation_uint(value jsonb, minimum bigint, maximum bigint)
 RETURNS boolean
 LANGUAGE sql
 IMMUTABLE
AS $function$
  SELECT CASE WHEN jsonb_typeof(value) = 'number' AND value::text ~ '^(0|[1-9][0-9]{0,15})$'
    THEN value::text::bigint BETWEEN minimum AND maximum ELSE false END
$function$;
