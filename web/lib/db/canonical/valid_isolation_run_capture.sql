CREATE OR REPLACE FUNCTION public.valid_isolation_run_capture(version smallint, intent_id text, value jsonb)
 RETURNS boolean
 LANGUAGE sql
 IMMUTABLE
AS $function$
  SELECT (CASE WHEN version IS NULL OR intent_id IS NOT NULL THEN (version IS NULL OR version = 1) AND value IS NULL
    ELSE version = 1 AND public.isolation_object(value,ARRAY['slots','workspace'],ARRAY['slots','workspace'])
      AND octet_length(value::text) <= 131072 AND public.valid_isolation_slot_list(value->'slots',false)
      AND (value->'workspace' = 'null'::jsonb OR (value#>>'{workspace,slot}' = 'workspace_command'
        AND public.valid_isolation_decision(value->'workspace',false)))
    END) IS TRUE
$function$;
