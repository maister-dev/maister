CREATE OR REPLACE FUNCTION public.guard_run_schedule_attempt()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
BEGIN
  IF ROW(NEW.id,NEW.project_id,NEW.original_schedule_id,NEW.schedule_revision,NEW.trigger_kind,
         NEW.occurrence_stamp,NEW.manual_operation_id,NEW.created_at)
     IS DISTINCT FROM ROW(OLD.id,OLD.project_id,OLD.original_schedule_id,OLD.schedule_revision,OLD.trigger_kind,
         OLD.occurrence_stamp,OLD.manual_operation_id,OLD.created_at)
     OR (NEW.schedule_id IS NOT NULL AND NEW.schedule_id IS DISTINCT FROM OLD.schedule_id)
     OR (OLD.outcome NOT IN ('dispatching','catchup_queued') AND ROW(NEW.outcome,NEW.error_code,NEW.error_reason,NEW.run_id)
         IS DISTINCT FROM ROW(OLD.outcome,OLD.error_code,OLD.error_reason,OLD.run_id)) THEN
    RAISE EXCEPTION 'run_schedule_attempt_immutable' USING ERRCODE='23514';
  END IF;
  IF NEW.schedule_id IS NULL AND NEW.outcome IN ('dispatching','catchup_queued') THEN
    NEW.outcome := 'launch_failed';
    NEW.error_reason := 'launch_source_changed';
  END IF;
  RETURN NEW;
END;
$function$;
