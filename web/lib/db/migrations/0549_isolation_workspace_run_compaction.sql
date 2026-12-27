CREATE OR REPLACE FUNCTION public.guard_stage_c_workspace_command()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
DECLARE
  run_row RECORD;
BEGIN
  IF TG_OP = 'UPDATE' AND OLD.kind IN (
    'workspace.prepare', 'workspace.materialize', 'workspace.run', 'workspace.cancel',
    'workspace.integrity.capture', 'workspace.integrity.advance', 'workspace.integrity.verify'
  ) THEN
    IF ROW(OLD.id, OLD.kind, OLD.created_at, OLD.run_id, OLD.execution_host_id, OLD.execution_assignment_id,
      OLD.assignment_epoch, OLD.target_session_id) IS DISTINCT FROM
      ROW(NEW.id, NEW.kind, NEW.created_at, NEW.run_id, NEW.execution_host_id, NEW.execution_assignment_id,
        NEW.assignment_epoch, NEW.target_session_id)
      OR (OLD.retired_at IS NOT NULL AND NEW.retired_at IS DISTINCT FROM OLD.retired_at) THEN
      RAISE EXCEPTION 'Workspace preparation command inputs are immutable'
        USING ERRCODE = '23514', CONSTRAINT = 'workspace_prepare_command_immutable';
    END IF;
    IF OLD.payload IS DISTINCT FROM NEW.payload THEN
      IF NOT (
        OLD.kind = 'workspace.run'
        AND OLD.retired_at IS NULL
        AND NEW.retired_at IS NOT NULL
        AND OLD.state IN ('succeeded','failed','fenced')
        AND OLD.completed_at IS NOT NULL
        AND NEW.retired_at >= OLD.completed_at + interval '7 days'
        AND NEW.create_intent IS NULL
        AND NEW.request_canonical_json IS NULL
        AND NEW.receipt_evidence IS NULL
        AND NEW.result IS NULL
        AND NEW.last_error IS NULL
        AND NEW.updated_at = NEW.retired_at
        AND ROW(NEW.state, NEW.completed_at) IS NOT DISTINCT FROM ROW(OLD.state, OLD.completed_at)
        AND NOT (NEW.payload ? 'isolationIntent')
        AND (NEW.payload = '{}'::jsonb
          OR (jsonb_typeof(NEW.payload) = 'object'
            AND (NEW.payload - 'deliveredResourceDigests') = '{}'::jsonb
            AND jsonb_typeof(NEW.payload->'deliveredResourceDigests') = 'array'))
        AND NOT EXISTS (SELECT 1 FROM runs r WHERE r.id = OLD.run_id
          AND r.status NOT IN ('Done','Failed','Crashed','Abandoned')
          AND NOT (r.run_kind = 'librarian' AND r.status = 'NeedsInputIdle'))
      ) THEN
        RAISE EXCEPTION 'Workspace preparation command inputs are immutable'
          USING ERRCODE = '23514', CONSTRAINT = 'workspace_prepare_command_immutable';
      END IF;
    END IF;
  END IF;
  IF TG_OP <> 'INSERT' THEN RETURN NEW; END IF;
  IF NEW.kind = 'workspace.prepare' AND NOT EXISTS (
    SELECT 1 FROM workspaces workspace
    JOIN runs run ON run.id = workspace.run_id
    JOIN execution_assignments assignment ON assignment.id = workspace.preparation_assignment_id
    WHERE workspace.id = NEW.target_session_id
      AND workspace.run_id = NEW.run_id
      AND run.status = 'Pending'
      AND run.execution_assignment_id = assignment.id
      AND assignment.id = NEW.execution_assignment_id
      AND assignment.epoch = NEW.assignment_epoch
      AND assignment.state = 'active'
      AND workspace.execution_host_id = NEW.execution_host_id
      AND workspace.ownership_kind = 'host_owned'
      AND workspace.execution_workspace_id IS NULL
      AND workspace.workspace_input_digest = NEW.payload->>'inputDigest'
      AND workspace.removed_at IS NULL
  ) THEN
    RAISE EXCEPTION 'Workspace preparation requires its pending Run and exact assignment'
      USING ERRCODE = '23514', CONSTRAINT = 'workspace_prepare_owner_required';
  END IF;
  IF NEW.kind IN ('workspace.integrity.capture', 'workspace.integrity.advance', 'workspace.integrity.verify') THEN
    IF NOT (
      jsonb_typeof(NEW.payload) = 'object'
      AND jsonb_typeof(NEW.payload->'workspaceGeneration') = 'number'
      AND NEW.payload->>'workspaceGeneration' ~ '^[1-9][0-9]{0,8}$'
      AND jsonb_typeof(NEW.payload->'attempt') = 'number'
      AND NEW.payload->>'attempt' ~ '^[1-9][0-9]{0,8}$'
      AND jsonb_typeof(NEW.payload->'limits') = 'object'
      AND NEW.payload->'limits'->>'digest' ~ '^[a-f0-9]{64}$'
      AND (
        (NEW.kind = 'workspace.integrity.capture' AND NEW.payload->>'stage' = 'capture')
        OR (NEW.kind = 'workspace.integrity.advance' AND NEW.payload->>'stage' = 'advance'
          AND NEW.payload->>'expectedBaselineGeneration' ~ '^[0-9]{1,9}$'
          AND NEW.payload->>'expectedBaselineDigest' ~ '^[a-f0-9]{64}$'
          AND NEW.payload->>'materializationDigest' ~ '^[a-f0-9]{64}$')
        OR (NEW.kind = 'workspace.integrity.verify' AND NEW.payload->>'stage' = 'verify'
          AND NEW.payload->>'verifyPhase' IN ('pre_create','pre_prompt','post_checkpoint','pre_resume','terminal','cleanup')
          AND NEW.payload->>'expectedBaselineGeneration' ~ '^[1-9][0-9]{0,8}$'
          AND NEW.payload->>'expectedBaselineDigest' ~ '^[a-f0-9]{64}$')
      )
    ) IS TRUE THEN
      RAISE EXCEPTION 'Workspace integrity command requires a valid closed payload'
        USING ERRCODE = '23514', CONSTRAINT = 'workspace_integrity_owner_required';
    END IF;
    IF NEW.kind = 'workspace.integrity.verify'
       AND NEW.payload->>'verifyPhase' = 'cleanup'
       AND NEW.payload->'owner'->>'kind' = 'retained' THEN
      IF NOT EXISTS (
        SELECT 1 FROM workspaces workspace
        JOIN runs run ON run.id = workspace.run_id
        JOIN execution_assignments assignment ON assignment.id = NEW.execution_assignment_id
          AND run.execution_assignment_id = assignment.id
        WHERE workspace.run_id = NEW.run_id
          AND assignment.run_id = NEW.run_id
          AND assignment.execution_host_id = NEW.execution_host_id
          AND assignment.epoch = NEW.assignment_epoch
          AND assignment.state = 'released'
          AND assignment.execution_workspace_id = NEW.target_session_id
          AND workspace.execution_host_id = NEW.execution_host_id
          AND workspace.execution_workspace_id = NEW.target_session_id
          AND workspace.ownership_kind = 'host_owned'
          AND workspace.removed_at IS NULL
          AND workspace.promotion_state <> 'claiming'
          AND workspace.git_recovery_claim IS NULL
          AND to_jsonb(workspace.workspace_generation) = NEW.payload->'workspaceGeneration'
          AND workspace.lifecycle_operation_state = 'claiming'
          AND workspace.lifecycle_operation_attempt_id = NEW.payload->'owner'->>'claimId'
          AND to_jsonb(workspace.retained_fence) = NEW.payload->'owner'->'fence'
          AND NEW.payload->'owner'->>'runId' = NEW.run_id
          AND NEW.payload->'owner'->>'workspaceHandle' = NEW.target_session_id
          AND NEW.payload->'owner'->>'releasedAssignmentId' = NEW.execution_assignment_id
          AND to_jsonb(NEW.assignment_epoch) = NEW.payload->'owner'->'releasedEpoch'
        FOR UPDATE OF workspace
      ) THEN
        RAISE EXCEPTION 'Retained cleanup integrity verify requires a claimed released workspace'
          USING ERRCODE = '23514', CONSTRAINT = 'workspace_integrity_owner_required';
      END IF;
    ELSIF NOT EXISTS (
      SELECT 1 FROM workspaces workspace
      JOIN runs run ON run.id = workspace.run_id
      JOIN execution_assignments assignment ON assignment.id = run.execution_assignment_id
      WHERE workspace.run_id = NEW.run_id
        AND assignment.id = NEW.execution_assignment_id
        AND assignment.state = 'active'
        AND assignment.epoch = NEW.assignment_epoch
        AND assignment.execution_host_id = NEW.execution_host_id
        AND assignment.execution_workspace_id = NEW.target_session_id
        AND workspace.execution_host_id = NEW.execution_host_id
        AND workspace.execution_workspace_id = NEW.target_session_id
        AND workspace.ownership_kind = 'host_owned'
        AND workspace.removed_at IS NULL
        AND to_jsonb(workspace.workspace_generation) = NEW.payload->'workspaceGeneration'
        AND (
          (NEW.kind = 'workspace.integrity.capture' AND run.status = 'Pending' AND workspace.workspace_materialization_generation IS NULL)
          OR (NEW.kind = 'workspace.integrity.advance' AND run.status = 'Pending' AND workspace.workspace_materialization_generation IS NOT NULL)
          OR (NEW.kind = 'workspace.integrity.verify')
        )
      FOR UPDATE OF workspace
    ) THEN
      RAISE EXCEPTION 'Workspace integrity command requires its current assignment and workspace generation'
        USING ERRCODE = '23514', CONSTRAINT = 'workspace_integrity_owner_required';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.kind = 'workspace.materialize' THEN
    IF NOT EXISTS (
      SELECT 1 FROM workspaces workspace
      JOIN execution_assignments assignment ON assignment.id = workspace.preparation_assignment_id
      JOIN runs run ON run.id = workspace.run_id
      WHERE workspace.run_id = NEW.run_id AND run.status = 'Pending'
        AND run.execution_assignment_id = assignment.id
        AND assignment.id = NEW.execution_assignment_id AND assignment.state = 'active'
        AND assignment.epoch = NEW.assignment_epoch
        AND assignment.execution_workspace_id = NEW.target_session_id
        AND workspace.execution_host_id = NEW.execution_host_id
        AND workspace.ownership_kind = 'host_owned' AND workspace.removed_at IS NULL
        AND workspace.workspace_materialization_generation IS NULL
        AND to_jsonb(workspace.workspace_generation) = NEW.payload->'generation'
        AND NEW.payload->>'manifestDigest' ~ '^[a-f0-9]{64}$'
        AND jsonb_typeof(NEW.payload->'objects') = 'array'
    ) THEN
      RAISE EXCEPTION 'Input materialization requires its prepared workspace and exact assignment'
        USING ERRCODE = '23514', CONSTRAINT = 'workspace_materialization_owner_required';
    END IF;
    SELECT run.agent_kind, run.run_kind, run.company_id, run.operational_integrity_baseline
      INTO run_row
      FROM runs run WHERE run.id = NEW.run_id;
    IF (run_row.agent_kind = 'operational' OR (run_row.run_kind = 'flow' AND run_row.company_id IS NOT NULL)) THEN
      IF NOT (
        run_row.operational_integrity_baseline->'version' = '3'::jsonb
        AND EXISTS (
          SELECT 1 FROM operational_integrity_observations obs
          WHERE obs.run_id = NEW.run_id
            AND obs.stage = 'capture'
            AND obs.generation = 0
            AND obs.verdict = 'clean'
        )
      ) IS TRUE THEN
        RAISE EXCEPTION 'Operational host materialization requires a committed clean capture(0) baseline'
          USING ERRCODE = '23514', CONSTRAINT = 'operational_capture_before_materialize_required';
      END IF;
    END IF;
  END IF;
  IF NEW.kind IN ('workspace.run', 'workspace.cancel') AND NOT EXISTS (
    SELECT 1 FROM workspaces workspace
    JOIN runs run ON run.id = workspace.run_id
    JOIN execution_assignments assignment ON assignment.id = run.execution_assignment_id
    JOIN execution_assignments preparation ON preparation.id = workspace.preparation_assignment_id
      AND preparation.run_id = workspace.run_id AND preparation.execution_host_id = assignment.execution_host_id
      AND preparation.execution_workspace_id = assignment.execution_workspace_id
    WHERE workspace.run_id = NEW.run_id
      AND run.execution_assignment_id = assignment.id
      AND assignment.id = NEW.execution_assignment_id AND assignment.state = 'active'
      AND assignment.epoch = NEW.assignment_epoch
      AND assignment.execution_workspace_id = NEW.target_session_id
      AND assignment.execution_host_id = NEW.execution_host_id
      AND workspace.execution_host_id = NEW.execution_host_id
      AND workspace.ownership_kind = 'host_owned' AND workspace.removed_at IS NULL
      AND to_jsonb(workspace.workspace_generation) = NEW.payload->'generation'
      AND workspace.workspace_materialization_generation IS NOT NULL
      AND (
        (NEW.kind = 'workspace.run' AND (run.status = 'Running' OR
          (run.status = 'Pending' AND NEW.payload->>'workload' IN ('setup', 'requirementProbe')))
          AND to_jsonb(workspace.workspace_materialization_generation) = NEW.payload->'inputGeneration'
          AND NEW.payload->>'workload' IN ('setup', 'cli', 'check', 'requirementProbe')
          AND NEW.payload->>'declarationId' ~ '^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$'
          AND EXISTS (SELECT 1 FROM execution_commands applied
            WHERE applied.run_id = NEW.run_id AND applied.execution_assignment_id = preparation.id
              AND applied.kind = 'workspace.materialize' AND applied.state = 'succeeded'
              AND applied.result->'generation' = NEW.payload->'generation'
              AND applied.result->'inputGeneration' = NEW.payload->'inputGeneration'
              AND applied.result->>'manifestDigest' = NEW.payload->>'inputDigest'))
        OR
        (NEW.kind = 'workspace.cancel' AND EXISTS (SELECT 1 FROM execution_commands target
          WHERE target.id = NEW.payload->>'targetCommandId' AND target.kind = 'workspace.run'
            AND target.run_id = NEW.run_id AND target.execution_assignment_id = assignment.id
            AND target.target_session_id = NEW.target_session_id
            AND target.payload->'generation' = NEW.payload->'generation'))
      )
  ) THEN
    RAISE EXCEPTION 'Workspace workload requires its current assignment, generation and input receipt'
      USING ERRCODE = '23514', CONSTRAINT = 'workspace_workload_owner_required';
  END IF;
  IF NEW.kind IN ('session.create', 'session.prompt') THEN
    IF EXISTS (
      SELECT 1 FROM workspaces workspace
      WHERE workspace.run_id = NEW.run_id AND workspace.ownership_kind = 'host_owned'
        AND workspace.workspace_materialization_generation IS NULL AND workspace.removed_at IS NULL
    ) THEN
      RAISE EXCEPTION 'Session dispatch requires the prepared workspace'
        USING ERRCODE = '23514', CONSTRAINT = 'workspace_preparation_pending';
    END IF;
    IF EXISTS (
      SELECT 1 FROM workspaces workspace
      JOIN runs run ON run.id = workspace.run_id
      WHERE workspace.run_id = NEW.run_id
        AND workspace.ownership_kind = 'host_owned'
        AND workspace.removed_at IS NULL
        AND (run.agent_kind = 'operational' OR (run.run_kind = 'flow' AND run.company_id IS NOT NULL))
        AND NOT (
          run.operational_integrity_baseline->'version' = '3'::jsonb
          AND jsonb_typeof(run.operational_integrity_baseline->'generation') = 'number'
          AND (run.operational_integrity_baseline->>'generation')::bigint >= 1
          AND EXISTS (
            SELECT 1 FROM operational_integrity_observations obs
            WHERE obs.run_id = NEW.run_id
              AND obs.stage = 'advance'
              AND obs.verdict = 'clean'
              AND obs.generation = (run.operational_integrity_baseline->>'generation')::integer
          )
        ) IS TRUE
    ) THEN
      RAISE EXCEPTION 'Operational session dispatch requires a committed clean V3 baseline generation >= 1'
        USING ERRCODE = '23514', CONSTRAINT = 'operational_advance_before_session_required';
    END IF;
  END IF;
  RETURN NEW;
END $function$;
