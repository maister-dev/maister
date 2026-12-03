CREATE OR REPLACE FUNCTION public.attention_wake_project_activity(project_id text, scope_kind text)
 RETURNS void
 LANGUAGE plpgsql
AS $function$
BEGIN
  IF project_id IS NOT NULL THEN
    PERFORM pg_notify('maister_attention_wake', jsonb_build_object('kind', 'activity', 'projectId', project_id)::text);
    PERFORM pg_notify('maister_attention_activity_scope', jsonb_build_object('kind', scope_kind, 'projectId', project_id)::text);
  END IF;
END;
$function$;
