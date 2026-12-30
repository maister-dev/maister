-- Previously unstamped Flow runs can reopen without a task launch intent.
CREATE OR REPLACE FUNCTION public.guard_task_launch_shared_reservation()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
BEGIN
  IF TG_TABLE_NAME = 'runs' THEN
    IF TG_OP = 'UPDATE'
      AND OLD.status = 'Done'
      AND NEW.status = 'Review'
      AND NEW.task_id IS NOT NULL
      AND (NEW.execution_role = 'primary' OR NEW.run_kind = 'flow') THEN
      PERFORM id FROM tasks WHERE id = NEW.task_id FOR UPDATE;
      IF EXISTS (
        SELECT 1 FROM task_launch_intents
        WHERE task_id = NEW.task_id
          AND id IS DISTINCT FROM NEW.task_launch_intent_id
          AND state IN ('queued', 'preparing', 'run_bound', 'held')
      ) OR EXISTS (
        SELECT 1 FROM task_launch_requests
        WHERE task_id = NEW.task_id
          AND id IS DISTINCT FROM NEW.task_launch_intent_id
          AND policy_version = 2 AND reservation_lane = 'ordinary'
          AND state IN ('pending_source', 'held')
      ) THEN
        RAISE EXCEPTION 'Task delivery is already reserved by an accepted launch request'
          USING ERRCODE = '23514', CONSTRAINT = 'task_launch_shared_reservation';
      END IF;
    END IF;

    IF NEW.task_id IS NULL OR NEW.run_kind NOT IN ('flow', 'agent')
      OR NEW.agent_kind = 'operational' OR NEW.task_launch_intent_id IS NOT NULL
      OR NEW.status NOT IN ('Pending', 'Running', 'NeedsInput', 'NeedsInputIdle', 'HumanWorking', 'WaitingOnChildren') THEN
      RETURN NEW;
    END IF;
    IF TG_OP = 'UPDATE' THEN
      IF OLD.task_id IS NOT DISTINCT FROM NEW.task_id
        AND OLD.run_kind IN ('flow', 'agent')
        AND OLD.agent_kind IS DISTINCT FROM 'operational'
        AND OLD.task_launch_intent_id IS NULL
        AND OLD.status IN ('Pending', 'Running', 'NeedsInput', 'NeedsInputIdle', 'HumanWorking', 'WaitingOnChildren') THEN
        RETURN NEW;
      END IF;
    END IF;

    IF NEW.task_admission_snapshot->'version'='3'::jsonb THEN
      PERFORM assert_task_consensus_child_scope(NEW);
      RETURN NEW;
    END IF;

    PERFORM id FROM tasks WHERE id = NEW.task_id FOR UPDATE;
    IF EXISTS (
      SELECT 1 FROM task_launch_intents
      WHERE task_id = NEW.task_id
        AND state IN ('queued', 'preparing', 'run_bound', 'held')
    ) OR EXISTS (
      SELECT 1 FROM task_launch_requests WHERE task_id = NEW.task_id
        AND policy_version = 2 AND reservation_lane = 'ordinary'
        AND state IN ('pending_source','held')
    ) THEN
      RAISE EXCEPTION 'Task delivery is already reserved by an accepted launch request'
        USING ERRCODE = '23514', CONSTRAINT = 'task_launch_shared_reservation';
    END IF;
  ELSE
    IF NEW.reservation_lane <> 'ordinary'
      OR NEW.state NOT IN ('queued', 'preparing', 'run_bound', 'held') THEN
      RETURN NEW;
    END IF;
    IF TG_OP = 'UPDATE' THEN
      IF OLD.task_id IS NOT DISTINCT FROM NEW.task_id
        AND OLD.reservation_lane = 'ordinary'
        AND OLD.state IN ('queued', 'preparing', 'run_bound', 'held') THEN
        RETURN NEW;
      END IF;
    END IF;

    PERFORM id FROM tasks WHERE id = NEW.task_id FOR UPDATE;
    IF EXISTS (SELECT 1 FROM task_launch_intents WHERE task_id=NEW.task_id AND id<>NEW.id
      AND state IN ('queued','preparing','run_bound','held')) OR EXISTS (
      SELECT 1 FROM task_launch_requests WHERE task_id = NEW.task_id AND id <> NEW.id
        AND policy_version = 2 AND reservation_lane = 'ordinary'
        AND state IN ('pending_source','held')
    ) THEN
      RAISE EXCEPTION 'Ordinary delivery waits for the existing explicit delivery request'
        USING ERRCODE='23514',CONSTRAINT='task_launch_shared_reservation';
    END IF;
    IF EXISTS (
      SELECT 1 FROM runs
      WHERE task_id = NEW.task_id AND task_launch_intent_id IS NULL
        AND run_kind IN ('flow', 'agent') AND agent_kind IS DISTINCT FROM 'operational'
        AND (task_admission_snapshot->'version'='3'::jsonb AND task_admission_snapshot->>'mode'='execution_child'
          AND task_admission_snapshot->>'scope'='consensus_draft') IS DISTINCT FROM TRUE
        AND status IN ('Pending', 'Running', 'NeedsInput', 'NeedsInputIdle', 'HumanWorking', 'WaitingOnChildren')
    ) OR EXISTS (
      SELECT 1 FROM runs r
      WHERE r.task_id = NEW.task_id
        AND r.status = 'Review'
        AND r.task_launch_intent_id IS DISTINCT FROM NEW.id
        AND (
          r.execution_role = 'primary'
          OR (
            r.execution_role IS NULL AND r.run_kind = 'flow'
            AND EXISTS (
              SELECT 1 FROM workspaces reopened
              WHERE reopened.run_id = r.id AND reopened.promotion_state = 'reopened'
            )
          )
          OR (
            r.task_launch_intent_id IS NOT NULL
            AND EXISTS (
              SELECT 1 FROM task_launch_intents settled_intent
              WHERE settled_intent.id = r.task_launch_intent_id
                AND settled_intent.state = 'settled'
            )
          )
        )
    ) THEN
      RAISE EXCEPTION 'Task delivery is already reserved by a historical admission run'
        USING ERRCODE = '23514', CONSTRAINT = 'task_launch_shared_reservation';
    END IF;
  END IF;
  RETURN NEW;
END $function$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.guard_stage_d_launch_source_reservation()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
BEGIN
  IF NOT (
    TG_OP = 'INSERT'
    AND pg_trigger_depth() > 1
    AND NEW.policy_version = 1
  ) THEN
    PERFORM public.assert_direct_task_assignment_writer();
  END IF;

  IF TG_OP = 'UPDATE' AND
     ROW(NEW.id, NEW.project_id, NEW.task_id, NEW.principal_kind, NEW.principal_id,
         NEW.operation, NEW.request_key, NEW.payload_digest, NEW.policy_version,
         NEW.policy_kind, NEW.policy_host_id, NEW.requested_at, NEW.reservation_lane,
         NEW.request_witness, NEW.execution_witness, NEW.source_deadline)
     IS DISTINCT FROM
     ROW(OLD.id, OLD.project_id, OLD.task_id, OLD.principal_kind, OLD.principal_id,
         OLD.operation, OLD.request_key, OLD.payload_digest, OLD.policy_version,
         OLD.policy_kind, OLD.policy_host_id, OLD.requested_at, OLD.reservation_lane,
         OLD.request_witness, OLD.execution_witness, OLD.source_deadline) THEN
    RAISE EXCEPTION 'A task launch request cannot change its original authority or input'
      USING ERRCODE = '23514', CONSTRAINT = 'task_launch_request_identity';
  END IF;

  IF NEW.policy_version = 1 THEN RETURN NEW; END IF;

  IF current_setting('maister.stage_d_placement_writer', true) IS DISTINCT FROM 'v1' THEN
    RAISE EXCEPTION 'A Stage D writer is required for this launch request'
      USING ERRCODE = '23514', CONSTRAINT = 'stage_d_placement_writer';
  END IF;
  IF TG_OP = 'UPDATE' AND NEW.state_version <= OLD.state_version THEN
    RAISE EXCEPTION 'A Stage D request transition must advance its public revision'
      USING ERRCODE = '23514', CONSTRAINT = 'task_launch_request_revision';
  END IF;
  PERFORM id FROM tasks WHERE id = NEW.task_id AND project_id = NEW.project_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'A task launch request must name the task project'
      USING ERRCODE = '23514', CONSTRAINT = 'task_launch_request_project';
  END IF;

  IF NEW.reservation_lane <> 'ordinary' OR NEW.state NOT IN ('pending_source','held') THEN
    RETURN NEW;
  END IF;

  IF EXISTS (
    SELECT 1 FROM task_launch_intents
    WHERE task_id = NEW.task_id AND id <> NEW.id
      AND state IN ('queued','preparing','run_bound','held')
  ) OR EXISTS (
    SELECT 1 FROM runs
    WHERE task_id = NEW.task_id AND task_launch_intent_id IS NULL
      AND run_kind IN ('flow','agent') AND agent_kind IS DISTINCT FROM 'operational'
      AND status IN ('Pending','Running','NeedsInput','NeedsInputIdle','HumanWorking','WaitingOnChildren')
      AND (task_admission_snapshot->'version'='3'::jsonb AND task_admission_snapshot->>'mode'='execution_child'
        AND task_admission_snapshot->>'scope'='consensus_draft') IS DISTINCT FROM TRUE
  ) OR EXISTS (
    SELECT 1 FROM runs r
    WHERE r.task_id = NEW.task_id
      AND r.status = 'Review'
      AND r.task_launch_intent_id IS DISTINCT FROM NEW.id
      AND (
        r.execution_role = 'primary'
        OR (
          r.execution_role IS NULL AND r.run_kind = 'flow'
          AND EXISTS (
            SELECT 1 FROM workspaces reopened
            WHERE reopened.run_id = r.id AND reopened.promotion_state = 'reopened'
          )
        )
        OR (
          r.task_launch_intent_id IS NOT NULL
          AND EXISTS (
            SELECT 1 FROM task_launch_intents settled_intent
            WHERE settled_intent.id = r.task_launch_intent_id
              AND settled_intent.state = 'settled'
          )
        )
      )
  ) THEN
    RAISE EXCEPTION 'Task delivery is already reserved'
      USING ERRCODE = '23514', CONSTRAINT = 'task_launch_shared_reservation';
  END IF;
  RETURN NEW;
END;
$function$;
