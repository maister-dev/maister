CREATE OR REPLACE FUNCTION public.attention_wake_run_relation(parent_id text, child_id text, child_project text)
 RETURNS void
 LANGUAGE sql
AS $function$
  SELECT pg_notify('maister_attention_activity_scope', jsonb_build_object(
    'kind', 'run_relation', 'projectId', parent.project_id, 'relatedProjectId', child_project,
    'parentRunId', parent.id, 'runId', child_id
  )::text)
  FROM runs parent WHERE parent.id = parent_id AND parent.agent_conversation_id IS NULL
    AND parent.project_id IS NOT NULL AND child_project IS NOT NULL
$function$;
