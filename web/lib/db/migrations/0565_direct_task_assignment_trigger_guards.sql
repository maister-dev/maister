-- S06 + S15:
-- 1. Done -> Review reopen only competes with ordinary-lane task_launch_intents,
--    not concurrent helper/auxiliary intents.
-- 2. Protect P6/P7 capability and delivery columns on agent_project_links even
--    when task_participation = 'off'.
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
          AND reservation_lane = 'ordinary'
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
CREATE OR REPLACE FUNCTION public.guard_agent_project_link_assignment_writer()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
DECLARE
  affected boolean;
BEGIN
  IF TG_OP = 'DELETE' THEN
    affected := OLD.task_participation <> 'off'
      OR OLD.max_concurrent_runs IS NOT NULL
      OR OLD.route_when_override IS NOT NULL
      OR OLD.selected_skill_pins IS NOT NULL
      OR OLD.tool_authority_override IS NOT NULL
      OR OLD.native_subagent_policy <> 'inherited'
      OR OLD.delivery_policy_override IS NOT NULL
      OR EXISTS(SELECT 1 FROM tasks WHERE project_id = OLD.project_id AND assigned_agent_link_id = OLD.id);
    IF affected THEN
      PERFORM public.assert_direct_task_assignment_writer();
    END IF;
    RETURN OLD;
  END IF;
  IF TG_OP = 'INSERT' THEN
    affected := NEW.task_participation <> 'off'
      OR NEW.max_concurrent_runs IS NOT NULL
      OR NEW.route_when_override IS NOT NULL
      OR NEW.selected_skill_pins IS NOT NULL
      OR NEW.tool_authority_override IS NOT NULL
      OR NEW.native_subagent_policy <> 'inherited'
      OR NEW.delivery_policy_override IS NOT NULL;
  ELSE
    affected := OLD.task_participation <> 'off'
      OR NEW.task_participation <> 'off'
      OR OLD.max_concurrent_runs IS DISTINCT FROM NEW.max_concurrent_runs
      OR OLD.route_when_override IS DISTINCT FROM NEW.route_when_override
      OR OLD.selected_skill_pins IS DISTINCT FROM NEW.selected_skill_pins
      OR OLD.tool_authority_override IS DISTINCT FROM NEW.tool_authority_override
      OR OLD.native_subagent_policy IS DISTINCT FROM NEW.native_subagent_policy
      OR OLD.delivery_policy_override IS DISTINCT FROM NEW.delivery_policy_override
      OR (
        (
          OLD.enabled IS DISTINCT FROM NEW.enabled
          OR OLD.runner_override_id IS DISTINCT FROM NEW.runner_override_id
          OR OLD.prompt_override IS DISTINCT FROM NEW.prompt_override
          OR OLD.memory_enabled IS DISTINCT FROM NEW.memory_enabled
          OR OLD.memory_write_policy IS DISTINCT FROM NEW.memory_write_policy
        )
        AND EXISTS(SELECT 1 FROM tasks WHERE project_id = NEW.project_id AND assigned_agent_link_id = NEW.id)
      );
  END IF;
  IF affected THEN
    PERFORM public.assert_direct_task_assignment_writer();
  END IF;
  RETURN NEW;
END $function$;
