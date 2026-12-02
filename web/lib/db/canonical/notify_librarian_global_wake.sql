CREATE OR REPLACE FUNCTION public.notify_librarian_global_wake()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
DECLARE
  hint jsonb := jsonb_build_object('kind', TG_ARGV[0]);
BEGIN
  -- A membership or runner selection can commit concurrently with this edit.
  -- The listener resolves affected subscribers against the committed rows.
  IF TG_NARGS = 2 THEN
    hint := hint || jsonb_build_object(TG_ARGV[1], COALESCE(NEW.id, OLD.id));
  END IF;
  PERFORM pg_notify('maister_librarian_wake', hint::text);
  RETURN NULL;
END;
$function$;
