CREATE OR REPLACE FUNCTION public.agent_event_digest(body jsonb)
 RETURNS text
 LANGUAGE sql
 IMMUTABLE STRICT
AS $function$
  SELECT encode(sha256(convert_to(body::text,'UTF8')),'hex')
$function$;
