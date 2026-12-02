CREATE OR REPLACE FUNCTION public.guard_stage_d_host_debit()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
BEGIN
  IF current_setting('maister.stage_d_placement_writer', true) IS DISTINCT FROM 'v1' THEN
    RAISE EXCEPTION 'A Stage D writer is required for this host reservation'
      USING ERRCODE = '23514', CONSTRAINT = 'stage_d_placement_writer';
  END IF;
  IF TG_OP = 'UPDATE' AND
     ROW(NEW.intent_id, NEW.run_id, NEW.host_id, NEW.pool)
       IS DISTINCT FROM ROW(OLD.intent_id, OLD.run_id, OLD.host_id, OLD.pool) THEN
    RAISE EXCEPTION 'A task launch host reservation cannot change its concrete owner'
      USING ERRCODE = '23514', CONSTRAINT = 'task_launch_host_reservation_immutable';
  END IF;
  IF NEW.state = 'transferred' AND NOT EXISTS (
    SELECT 1 FROM execution_host_slot_reservations WHERE assignment_id = NEW.assignment_id
  ) THEN
    RAISE EXCEPTION 'A transferred debit requires the assignment slot debit'
      USING ERRCODE = '23514', CONSTRAINT = 'task_launch_host_reservation_transfer';
  END IF;
  RETURN NEW;
END;
$function$;
