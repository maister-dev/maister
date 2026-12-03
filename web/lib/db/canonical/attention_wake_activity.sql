CREATE OR REPLACE FUNCTION public.attention_wake_activity(project_id text, run_id text)
 RETURNS void
 LANGUAGE plpgsql
AS $function$
BEGIN
  IF project_id IS NOT NULL THEN
    PERFORM pg_notify('maister_attention_wake', jsonb_strip_nulls(
      jsonb_build_object('kind', 'activity', 'projectId', project_id, 'runId', run_id)
    )::text);
  END IF;
END;
$function$;
