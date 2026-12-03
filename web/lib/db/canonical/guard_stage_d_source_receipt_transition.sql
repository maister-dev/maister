CREATE OR REPLACE FUNCTION public.guard_stage_d_source_receipt_transition()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
BEGIN
  IF NOT ((OLD.state = 'pending_source' AND NEW.state IN ('accepted', 'held', 'expired', 'cancelled', 'replaced'))
    OR (OLD.state = 'held' AND NEW.state IN ('cancelled', 'replaced'))) THEN
    RAISE EXCEPTION 'The Stage D source request disposition is immutable'
      USING ERRCODE = '23514', CONSTRAINT = 'task_launch_source_transition';
  END IF;
  RETURN NEW;
END;
$function$;
