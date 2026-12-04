CREATE OR REPLACE FUNCTION public.guard_stage_d_preparation_owner()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
BEGIN
  IF NEW.preparation_identity->'version' IN ('3'::jsonb, '4'::jsonb)
    AND NEW.effective_execution_host_id IS NULL AND NOT EXISTS (
      SELECT 1 FROM task_launch_host_reservations placement
      JOIN task_launch_requests request ON request.id = placement.intent_id
      WHERE placement.intent_id = NEW.id AND request.policy_version = 2 AND request.state = 'accepted'
        AND placement.run_id = NEW.preparation_identity->>'runId'
        AND placement.host_id = NEW.preparation_identity->>'executionHostId'
        AND placement.pool = NEW.settings_snapshot->>'kind'
        AND (request.policy_kind = 'anyEligible' OR request.policy_host_id = placement.host_id)
    ) THEN
    RAISE EXCEPTION 'Addressed preparation requires its reserved Stage D host'
      USING ERRCODE = '23514', CONSTRAINT = 'stage_d_preparation_owner';
  END IF;
  RETURN NEW;
END;
$function$;
