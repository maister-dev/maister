CREATE OR REPLACE FUNCTION public.advance_agent_link_revision()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
BEGIN
  NEW.link_revision := OLD.link_revision + 1;
  RETURN NEW;
END;
$function$;
