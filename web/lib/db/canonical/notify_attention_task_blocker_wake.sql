CREATE OR REPLACE FUNCTION public.notify_attention_task_blocker_wake()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
BEGIN
  PERFORM attention_wake_scoped('project', 'projectId', NULL, dependent.project_id)
  FROM (
    SELECT t.project_id FROM task_relations rel JOIN tasks t ON t.id = rel.to_task_id
    WHERE rel.from_task_id = NEW.id AND rel.kind = 'blocks'
    UNION
    SELECT t.project_id FROM task_relations rel JOIN tasks t ON t.id = rel.from_task_id
    WHERE rel.to_task_id = NEW.id AND rel.kind IN ('depends_on','requires')
  ) dependent WHERE dependent.project_id IS DISTINCT FROM NEW.project_id;
  RETURN NULL;
END;
$function$;
