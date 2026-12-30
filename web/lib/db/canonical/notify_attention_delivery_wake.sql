CREATE OR REPLACE FUNCTION public.notify_attention_delivery_wake()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
BEGIN
  PERFORM attention_wake_activity(e.project_id, e.run_id)
  FROM webhook_events e WHERE e.id = NEW.event_id
    AND (e.run_id IS NULL OR public.maister_shared_signal_run(e.run_id));
  RETURN NULL;
END;
$function$;
