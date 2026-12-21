CREATE OR REPLACE FUNCTION public.guard_retained_workspace_publication()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF (OLD.kind = 'workspace.publish' OR NEW.kind = 'workspace.publish') AND
      ROW(OLD.kind, OLD.run_id, OLD.execution_host_id, OLD.execution_assignment_id,
          OLD.assignment_epoch, OLD.target_session_id, OLD.payload, OLD.created_at)
      IS DISTINCT FROM
      ROW(NEW.kind, NEW.run_id, NEW.execution_host_id, NEW.execution_assignment_id,
          NEW.assignment_epoch, NEW.target_session_id, NEW.payload, NEW.created_at)
    THEN
      RAISE EXCEPTION USING ERRCODE = '23514', CONSTRAINT = 'retained_workspace_publication_owner',
        MESSAGE = 'Retained publication request is immutable';
    END IF;
    IF NEW.kind <> 'workspace.publish' OR OLD.kind = 'workspace.publish' THEN RETURN NEW; END IF;
  END IF;
  IF NEW.kind <> 'workspace.publish' THEN RETURN NEW; END IF;
  IF EXISTS (
    SELECT 1 FROM runs r WHERE r.id = NEW.run_id AND r.agent_kind = 'operational'
  ) THEN
    RAISE EXCEPTION USING ERRCODE = '23514', CONSTRAINT = 'operational_delivery_forbidden',
      MESSAGE = 'Operational runs cannot publish retained workspaces';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM workspaces w JOIN runs r ON r.id=w.run_id JOIN execution_assignments a
      ON a.id = NEW.execution_assignment_id AND a.run_id = w.run_id
        AND a.execution_host_id = w.execution_host_id
        AND a.execution_workspace_id = w.execution_workspace_id AND a.epoch = NEW.assignment_epoch
        AND a.state = 'released' AND r.execution_assignment_id = a.id
    WHERE w.run_id = NEW.run_id AND w.execution_host_id = NEW.execution_host_id
      AND w.execution_workspace_id = NEW.target_session_id AND w.ownership_kind = 'host_owned'
      AND w.removed_at IS NULL AND w.workspace_generation::text = NEW.payload->>'generation'
      AND w.promotion_state = 'claiming' AND w.promotion_attempt_id = NEW.payload->>'claimId'
      AND w.lifecycle_operation_state <> 'claiming' AND w.git_recovery_claim IS NULL
      AND r.agent_kind IS DISTINCT FROM 'operational'
      AND w.retained_fence < (CASE WHEN NEW.payload->>'fence' ~ '^[1-9][0-9]{0,15}$' THEN (NEW.payload->>'fence')::numeric END)
    FOR UPDATE OF w
  ) OR EXISTS (
    SELECT 1 FROM execution_commands c
    WHERE c.kind IN ('workspace.publish', 'workspace.preserve', 'workspace.sync') AND c.execution_host_id = NEW.execution_host_id
      AND c.target_session_id = NEW.target_session_id AND (
        c.payload->>'claimId' = NEW.payload->>'claimId' OR
        (c.kind='workspace.preserve' AND c.state='succeeded') OR
        (CASE WHEN c.payload->>'fence' ~ '^[1-9][0-9]{0,15}$' THEN (c.payload->>'fence')::numeric END)
          >= (CASE WHEN NEW.payload->>'fence' ~ '^[1-9][0-9]{0,15}$' THEN (NEW.payload->>'fence')::numeric END) OR
        c.state NOT IN ('succeeded', 'failed')
      )
  ) THEN
    RAISE EXCEPTION USING ERRCODE = '23514', CONSTRAINT = 'retained_workspace_publication_owner',
      MESSAGE = 'Publication requires an exclusive retained workspace claim and a fresh fence';
  END IF;
  RETURN NEW;
END $function$;
