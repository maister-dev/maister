CREATE OR REPLACE FUNCTION public.notify_attention_removed_task_relations()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
BEGIN
  PERFORM attention_wake_task_relation(r.from_task_id, r.to_task_id)
  FROM task_relations r WHERE r.from_task_id = OLD.id OR r.to_task_id = OLD.id;
  RETURN OLD;
END;
$function$;
