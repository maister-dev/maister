CREATE OR REPLACE FUNCTION public.valid_isolation_launch_witness(version smallint, value jsonb)
 RETURNS boolean
 LANGUAGE sql
 IMMUTABLE
AS $function$
  SELECT (CASE WHEN version IS NULL THEN value IS NULL ELSE version = 1 AND value->'version' = '1'::jsonb
    AND public.isolation_object(value, ARRAY['version','slots','workspace'], ARRAY['version','slots','workspace'])
    AND octet_length(value::text) <= 65536 AND public.valid_isolation_slot_list(value->'slots',true)
    AND (value->'workspace' = 'null'::jsonb OR (value#>>'{workspace,slot}' = 'workspace_command'
      AND public.valid_isolation_decision(value->'workspace',true))) END) IS TRUE
$function$;
