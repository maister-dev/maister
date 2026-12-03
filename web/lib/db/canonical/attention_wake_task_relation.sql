CREATE OR REPLACE FUNCTION public.attention_wake_task_relation(from_task text, to_task text)
 RETURNS void
 LANGUAGE sql
AS $function$
  SELECT pg_notify('maister_attention_activity_scope', jsonb_build_object(
    'kind', 'relation', 'projectId', least(a.project_id, b.project_id),
    'relatedProjectId', greatest(a.project_id, b.project_id)
  )::text)
  FROM tasks a, tasks b WHERE a.id = from_task AND b.id = to_task
$function$;
