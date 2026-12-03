CREATE OR REPLACE FUNCTION public.notify_attention_conversation_visibility()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
BEGIN
  PERFORM pg_notify('maister_attention_wake', jsonb_build_object(
    'kind', 'conversation', 'projectId', NEW.project_id
  )::text);
  RETURN NULL;
END;
$function$;
