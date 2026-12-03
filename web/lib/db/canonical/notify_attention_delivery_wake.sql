CREATE OR REPLACE FUNCTION public.notify_attention_delivery_wake()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
BEGIN
  PERFORM attention_wake_scoped('activity', 'projectId', NULL, e.project_id)
  FROM webhook_events e WHERE e.id = NEW.event_id;
  RETURN NULL;
END;
$function$;
