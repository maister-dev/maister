CREATE OR REPLACE FUNCTION public.notify_attention_relation_wake()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
BEGIN
  PERFORM attention_wake_scoped('project', 'projectId', NULL, t.project_id)
  FROM tasks t WHERE t.id IN (
    CASE WHEN OLD.kind = 'blocks' THEN OLD.to_task_id WHEN OLD.kind IN ('depends_on','requires') THEN OLD.from_task_id END,
    CASE WHEN NEW.kind = 'blocks' THEN NEW.to_task_id WHEN NEW.kind IN ('depends_on','requires') THEN NEW.from_task_id END
  );
  RETURN NULL;
END;
$function$;
