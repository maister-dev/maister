CREATE OR REPLACE FUNCTION public.attention_wake_activity(project_id text, run_id text)
 RETURNS void
 LANGUAGE plpgsql
AS $function$
BEGIN
  IF run_id IS NULL THEN
    PERFORM attention_wake_project_activity(project_id, 'activity');
  ELSIF project_id IS NOT NULL THEN
    PERFORM pg_notify('maister_attention_wake',
      jsonb_build_object('kind', 'activity', 'projectId', project_id, 'runId', run_id)::text);
  END IF;
END;
$function$;
