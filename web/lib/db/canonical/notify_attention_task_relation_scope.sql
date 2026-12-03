CREATE OR REPLACE FUNCTION public.notify_attention_task_relation_scope()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
BEGIN
  IF TG_OP = 'UPDATE' AND (OLD.from_task_id, OLD.to_task_id, OLD.kind)
    IS NOT DISTINCT FROM (NEW.from_task_id, NEW.to_task_id, NEW.kind) THEN RETURN NULL; END IF;
  IF TG_OP <> 'INSERT' THEN PERFORM attention_wake_task_relation(OLD.from_task_id, OLD.to_task_id); END IF;
  IF TG_OP = 'INSERT' OR (TG_OP = 'UPDATE' AND (OLD.from_task_id, OLD.to_task_id) IS DISTINCT FROM (NEW.from_task_id, NEW.to_task_id)) THEN
    PERFORM attention_wake_task_relation(NEW.from_task_id, NEW.to_task_id);
  END IF;
  RETURN NULL;
END;
$function$;
