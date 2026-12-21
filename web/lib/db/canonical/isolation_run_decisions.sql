CREATE OR REPLACE FUNCTION public.isolation_run_decisions(run_key text)
 RETURNS jsonb
 LANGUAGE sql
 STABLE
AS $function$
  SELECT CASE WHEN r.task_launch_intent_id IS NULL THEN r.isolation_decisions
         ELSE jsonb_build_object('slots',(SELECT jsonb_agg(slot->'isolationDecision')
            FROM jsonb_array_elements(i.settings_snapshot->'sessions') slot),
            'workspace',i.settings_snapshot->'isolationWorkspaceDecision') END
  FROM public.runs r LEFT JOIN public.task_launch_intents i ON i.id=r.task_launch_intent_id
  WHERE r.id=run_key AND r.isolation_capture_version=1
$function$;
