CREATE OR REPLACE FUNCTION public.guard_task_launch_writer()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
DECLARE
  guarded boolean;
  direct_guarded boolean;
BEGIN
  IF TG_TABLE_NAME = 'runs' THEN
    guarded := NEW.task_launch_intent_id IS NOT NULL;
    direct_guarded := NEW.task_launch_intent_id IS NOT NULL
      OR NEW.task_id IS NOT NULL
      OR (NEW.run_kind = 'agent' AND NEW.company_id IS NULL AND NEW.project_id IS NOT NULL)
      OR NEW.execution_role IS NOT NULL
      OR NEW.primary_attempt_number IS NOT NULL
      OR NEW.execution_witness IS NOT NULL
      OR NEW.agent_link_id IS NOT NULL
      OR coalesce(NEW.result_contract->>'kind', '') = 'agent_task';
  ELSE
    SELECT EXISTS(
      SELECT 1 FROM task_launch_intents
      WHERE task_id = NEW.id AND state IN ('queued','preparing','run_bound','held')
    ) INTO guarded;
    IF TG_OP = 'INSERT' THEN
      direct_guarded := true;
    ELSE
      direct_guarded := guarded
        OR OLD.assigned_agent_link_id IS NOT NULL
        OR OLD.queue_claimed_at IS DISTINCT FROM NEW.queue_claimed_at
        OR OLD.queue_claim_generation IS DISTINCT FROM NEW.queue_claim_generation
        OR OLD.flow_id IS DISTINCT FROM NEW.flow_id
        OR OLD.assigned_agent_link_id IS DISTINCT FROM NEW.assigned_agent_link_id
        OR OLD.target_revision IS DISTINCT FROM NEW.target_revision
        OR OLD.target_source IS DISTINCT FROM NEW.target_source
        OR OLD.reassignment_consent IS DISTINCT FROM NEW.reassignment_consent
        OR EXISTS(
          SELECT 1 FROM task_launch_requests
          WHERE task_id = NEW.id AND state IN ('pending_source','held')
        );
    END IF;
  END IF;
  IF guarded AND current_setting('maister.task_launch_writer', true) IS DISTINCT FROM 'v3' THEN
    RAISE EXCEPTION 'Task launch writer v3 required; keep incompatible writers stopped under upgrade maintenance'
      USING ERRCODE = '23514', CONSTRAINT = 'task_launch_writer_capability';
  END IF;
  IF direct_guarded THEN
    PERFORM public.assert_direct_task_assignment_writer();
  END IF;
  RETURN NEW;
END $function$;
