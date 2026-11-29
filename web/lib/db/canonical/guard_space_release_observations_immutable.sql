CREATE OR REPLACE FUNCTION public.guard_space_release_observations_immutable()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
BEGIN
  IF pg_trigger_depth() > 1 THEN
    IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'Space release observations are immutable' USING ERRCODE = '23514';
END;
$function$;
