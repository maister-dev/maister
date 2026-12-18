CREATE OR REPLACE FUNCTION public.purge_retired_command_request()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
BEGIN
  DELETE FROM execution_command_requests WHERE command_id = NEW.id;
  RETURN NEW;
END $function$;
