CREATE OR REPLACE FUNCTION public.notify_attention_delivery_wake()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
BEGIN
  PERFORM attention_wake_activity(e.project_id, e.run_id)
  FROM webhook_events e WHERE e.id = NEW.event_id;
  RETURN NULL;
END;
$function$;
