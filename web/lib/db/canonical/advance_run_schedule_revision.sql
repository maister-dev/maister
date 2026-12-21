CREATE OR REPLACE FUNCTION public.advance_run_schedule_revision()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
BEGIN
  IF ROW(NEW.name,NEW.cron_expr,NEW.timezone,NEW.runner_id,NEW.task_id,NEW.enabled,NEW.overlap_policy)
     IS DISTINCT FROM ROW(OLD.name,OLD.cron_expr,OLD.timezone,OLD.runner_id,OLD.task_id,OLD.enabled,OLD.overlap_policy) THEN
    NEW.revision := OLD.revision + 1;
  ELSE
    NEW.revision := OLD.revision;
  END IF;
  RETURN NEW;
END;
$function$;
