CREATE OR REPLACE FUNCTION public.valid_isolation_operation_capture(version smallint, purpose text, value jsonb)
 RETURNS boolean
 LANGUAGE sql
 IMMUTABLE
AS $function$
  SELECT (CASE WHEN version IS NULL THEN value IS NULL ELSE version = 1 AND purpose IN ('dependency_setup','mcp_probe')
    AND value->>'slot' = purpose AND public.valid_isolation_decision(value,false) END) IS TRUE
$function$;
