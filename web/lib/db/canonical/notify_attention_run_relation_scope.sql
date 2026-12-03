CREATE OR REPLACE FUNCTION public.notify_attention_run_relation_scope()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
BEGIN
  IF TG_OP <> 'INSERT' AND OLD.parent_run_id IS NOT NULL THEN
    PERFORM attention_wake_run_relation(OLD.parent_run_id, OLD.id, OLD.project_id);
  END IF;
  IF TG_OP <> 'DELETE' AND NEW.parent_run_id IS NOT NULL THEN
    PERFORM attention_wake_run_relation(NEW.parent_run_id, NEW.id, NEW.project_id);
  END IF;
  RETURN NULL;
END;
$function$;
