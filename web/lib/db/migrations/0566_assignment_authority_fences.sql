ALTER TABLE "tasks" DROP CONSTRAINT "tasks_reassignment_consent_check";--> statement-breakpoint
ALTER TABLE "tasks" ADD CONSTRAINT "tasks_reassignment_consent_check" CHECK (("tasks"."reassignment_consent" IS NULL OR (jsonb_typeof("tasks"."reassignment_consent") = 'object' AND "tasks"."reassignment_consent"->'version' = '1'::jsonb AND jsonb_typeof("tasks"."reassignment_consent"->'actorUserId') = 'string' AND length(trim("tasks"."reassignment_consent"->>'actorUserId')) BETWEEN 1 AND 128 AND jsonb_typeof("tasks"."reassignment_consent"->'targetRevision') = 'number' AND "tasks"."reassignment_consent"->'targetRevision' <= '2147483647'::jsonb AND ("tasks"."reassignment_consent"->>'targetRevision') ~ '^[0-9]+$' AND jsonb_typeof("tasks"."reassignment_consent"->'inputRevision') = 'number' AND "tasks"."reassignment_consent"->'inputRevision' <= '2147483647'::jsonb AND ("tasks"."reassignment_consent"->>'inputRevision') ~ '^[1-9][0-9]*$' AND jsonb_typeof("tasks"."reassignment_consent"->'triageRound') = 'string' AND ("tasks"."reassignment_consent"->>'triageRound') ~ '^[0-9a-f-]{36}$' AND jsonb_typeof("tasks"."reassignment_consent"->'grantedAt') = 'string' AND length(trim("tasks"."reassignment_consent"->>'grantedAt')) BETWEEN 10 AND 64)) IS TRUE);
--> statement-breakpoint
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
      AND (NEW.execution_role = 'primary' OR (NEW.execution_role IS NULL AND NEW.run_kind = 'flow'))
      AND NOT EXISTS (
        SELECT 1 FROM task_launch_intents owner
        WHERE owner.id = NEW.task_launch_intent_id AND owner.reservation_lane <> 'ordinary'
      ) THEN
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
      AND r.execution_role IS DISTINCT FROM 'auxiliary'
      AND NOT EXISTS (
        SELECT 1 FROM task_launch_intents owner
        WHERE owner.id = r.task_launch_intent_id AND owner.reservation_lane <> 'ordinary'
      )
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
      AND r.execution_role IS DISTINCT FROM 'auxiliary'
      AND NOT EXISTS (
        SELECT 1 FROM task_launch_intents owner
        WHERE owner.id = r.task_launch_intent_id AND owner.reservation_lane <> 'ordinary'
      )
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
--> statement-breakpoint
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
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.guard_task_qualification_routing()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
DECLARE
  target_kind text;
  flow_ref text;
  attachment_ref text;
BEGIN
  IF jsonb_typeof(NEW.routing) <> 'object' OR NEW.routing ? 'model' THEN
    RAISE EXCEPTION 'task qualification routing shape is invalid'
      USING ERRCODE = '23514', CONSTRAINT = 'task_qualification_routing_shape';
  END IF;

  IF NEW.routing ? 'schemaVersion' THEN
    PERFORM public.assert_direct_task_assignment_writer();
    IF NEW.routing->'schemaVersion' IS DISTINCT FROM '2'::jsonb
      OR (NEW.routing - ARRAY['schemaVersion','targetKind','flowId','runnerId','baseBranch',
          'attachmentId','expectedLinkRevision','enqueue','routeDigest','expected']) <> '{}'::jsonb
      OR jsonb_typeof(NEW.routing->'enqueue') IS DISTINCT FROM 'boolean'
      OR jsonb_typeof(NEW.routing->'targetKind') IS DISTINCT FROM 'string'
      OR jsonb_typeof(NEW.routing->'routeDigest') IS DISTINCT FROM 'string'
      OR NOT ((NEW.routing->>'routeDigest') ~ '^[a-f0-9]{64}$') THEN
      RAISE EXCEPTION 'task qualification v2 routing envelope is invalid'
        USING ERRCODE = '23514', CONSTRAINT = 'task_qualification_routing_shape';
    END IF;

    target_kind := NEW.routing->>'targetKind';

    IF target_kind = 'flow' THEN
      flow_ref := NEW.routing->>'flowId';
      IF jsonb_typeof(NEW.routing->'flowId') <> 'string'
        OR length(trim(coalesce(flow_ref, ''))) = 0
        OR (NEW.routing ? 'attachmentId' AND jsonb_typeof(NEW.routing->'attachmentId') <> 'null')
        OR (NEW.routing ? 'expectedLinkRevision' AND jsonb_typeof(NEW.routing->'expectedLinkRevision') IS DISTINCT FROM 'null')
        OR NEW.value->>'decision' <> 'ready' THEN
        RAISE EXCEPTION 'task qualification flow routing shape is invalid'
          USING ERRCODE = '23514', CONSTRAINT = 'task_qualification_routing_shape';
      END IF;
      IF NOT EXISTS (
        SELECT 1 FROM flows f WHERE f.id = flow_ref AND f.project_id = NEW.project_id
      ) THEN
        RAISE EXCEPTION 'task qualification routing flow must belong to the same project'
          USING ERRCODE = '23514', CONSTRAINT = 'task_qualification_routing_flow_scope';
      END IF;
    ELSIF target_kind = 'agent' THEN
      attachment_ref := NEW.routing->>'attachmentId';
      IF jsonb_typeof(NEW.routing->'attachmentId') <> 'string'
        OR length(trim(coalesce(attachment_ref, ''))) = 0
        OR jsonb_typeof(NEW.routing->'expectedLinkRevision') IS DISTINCT FROM 'number'
        OR NEW.routing->'expectedLinkRevision' > '2147483647'::jsonb
        OR NOT ((NEW.routing->>'expectedLinkRevision') ~ '^[1-9][0-9]*$')
        OR (NEW.routing ? 'flowId' AND jsonb_typeof(NEW.routing->'flowId') <> 'null')
        OR (NEW.routing ? 'runnerId' AND jsonb_typeof(NEW.routing->'runnerId') <> 'null')
        OR NEW.value->>'decision' <> 'ready' THEN
        RAISE EXCEPTION 'task qualification agent routing shape is invalid'
          USING ERRCODE = '23514', CONSTRAINT = 'task_qualification_routing_shape';
      END IF;
      IF NOT EXISTS (
        SELECT 1 FROM agent_project_links l WHERE l.id = attachment_ref AND l.project_id = NEW.project_id
      ) THEN
        RAISE EXCEPTION 'task qualification routing attachment must belong to the same project'
          USING ERRCODE = '23514', CONSTRAINT = 'task_qualification_routing_link_scope';
      END IF;
    ELSIF target_kind = 'none' THEN
      IF (NEW.routing ? 'flowId' AND jsonb_typeof(NEW.routing->'flowId') <> 'null')
        OR (NEW.routing ? 'attachmentId' AND jsonb_typeof(NEW.routing->'attachmentId') <> 'null')
        OR (NEW.routing ? 'expectedLinkRevision' AND jsonb_typeof(NEW.routing->'expectedLinkRevision') IS DISTINCT FROM 'null')
        OR (NEW.routing ? 'runnerId' AND jsonb_typeof(NEW.routing->'runnerId') <> 'null')
        OR coalesce(NEW.routing->'enqueue', 'false'::jsonb) <> 'false'::jsonb THEN
        RAISE EXCEPTION 'task qualification hold routing must not carry a target or enqueue'
          USING ERRCODE = '23514', CONSTRAINT = 'task_qualification_routing_shape';
      END IF;
    ELSE
      RAISE EXCEPTION 'task qualification routing targetKind is invalid'
        USING ERRCODE = '23514', CONSTRAINT = 'task_qualification_routing_shape';
    END IF;
  ELSE
    IF (NEW.routing ? 'attachmentId' AND jsonb_typeof(NEW.routing->'attachmentId') <> 'null')
      OR (NEW.routing ? 'expectedLinkRevision' AND jsonb_typeof(NEW.routing->'expectedLinkRevision') IS DISTINCT FROM 'null')
      OR NEW.routing->>'targetKind' = 'agent' THEN
      RAISE EXCEPTION 'legacy task qualification routing cannot target an agent attachment'
        USING ERRCODE = '23514', CONSTRAINT = 'task_qualification_routing_shape';
    END IF;
    flow_ref := NEW.routing->>'flowId';
    IF jsonb_typeof(NEW.routing->'flowId') = 'string' AND length(trim(flow_ref)) > 0 THEN
      IF NOT EXISTS (
        SELECT 1 FROM flows f WHERE f.id = flow_ref AND f.project_id = NEW.project_id
      ) THEN
        RAISE EXCEPTION 'task qualification routing flow must belong to the same project'
          USING ERRCODE = '23514', CONSTRAINT = 'task_qualification_routing_flow_scope';
      END IF;
    END IF;
  END IF;

  RETURN NEW;
END $function$;
--> statement-breakpoint
-- Preserve historical unstamped rows. New witnessed launches must debit their actual attachment.
CREATE FUNCTION public.guard_assignment_link_identity()
RETURNS trigger LANGUAGE plpgsql AS $function$
DECLARE
  expected_agent text;
BEGIN
  IF TG_TABLE_NAME = 'runs' THEN
    expected_agent := NEW.agent_id;
  ELSE
    expected_agent := NEW.settings_snapshot->>'agentId';
  END IF;
  IF (NEW.execution_witness IS NOT NULL AND (
      NEW.agent_link_id IS DISTINCT FROM NEW.execution_witness->>'attachmentId'
      OR (NEW.execution_witness->>'targetKind' = 'agent') IS DISTINCT FROM (NEW.agent_link_id IS NOT NULL)
    )) OR (NEW.agent_link_id IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM agent_project_links l
      WHERE l.id = NEW.agent_link_id AND l.project_id = NEW.project_id AND l.agent_id = expected_agent
    )) THEN
    RAISE EXCEPTION 'Launch capacity requires the witnessed project attachment'
      USING ERRCODE = '23514', CONSTRAINT = 'assignment_link_identity';
  END IF;
  RETURN NEW;
END $function$;
--> statement-breakpoint
CREATE TRIGGER runs_assignment_link_identity BEFORE INSERT ON public.runs
  FOR EACH ROW WHEN (NEW.agent_link_id IS NOT NULL OR NEW.execution_witness IS NOT NULL)
  EXECUTE FUNCTION public.guard_assignment_link_identity();
--> statement-breakpoint
CREATE TRIGGER task_launch_intents_assignment_link_identity BEFORE INSERT ON public.task_launch_intents
  FOR EACH ROW WHEN (NEW.agent_link_id IS NOT NULL OR NEW.execution_witness IS NOT NULL)
  EXECUTE FUNCTION public.guard_assignment_link_identity();
--> statement-breakpoint
CREATE FUNCTION public.guard_assignment_policy_writer()
RETURNS trigger LANGUAGE plpgsql AS $function$
BEGIN
  PERFORM public.assert_direct_task_assignment_writer();
  RETURN NEW;
END $function$;
--> statement-breakpoint
CREATE TRIGGER projects_assignment_writer_insert BEFORE INSERT ON public.projects
  FOR EACH ROW WHEN (NEW.delivery_policy_restrictions IS NOT NULL OR NEW.task_queue_settings->'allowAgentAutoLaunch' IS NOT NULL)
  EXECUTE FUNCTION public.guard_assignment_policy_writer();
--> statement-breakpoint
CREATE TRIGGER projects_assignment_writer_update BEFORE UPDATE ON public.projects
  FOR EACH ROW WHEN (OLD.delivery_policy_restrictions IS DISTINCT FROM NEW.delivery_policy_restrictions OR OLD.task_queue_settings->'allowAgentAutoLaunch' IS DISTINCT FROM NEW.task_queue_settings->'allowAgentAutoLaunch')
  EXECUTE FUNCTION public.guard_assignment_policy_writer();
--> statement-breakpoint
CREATE TRIGGER hitl_requests_assignment_writer_insert BEFORE INSERT ON public.hitl_requests
  FOR EACH ROW WHEN (NEW.assigned_question_version IS NOT NULL)
  EXECUTE FUNCTION public.guard_assignment_policy_writer();
--> statement-breakpoint
CREATE TRIGGER hitl_requests_assignment_writer_update BEFORE UPDATE ON public.hitl_requests
  FOR EACH ROW WHEN (NEW.assigned_question_version IS NOT NULL OR OLD.assigned_question_version IS NOT NULL)
  EXECUTE FUNCTION public.guard_assignment_policy_writer();
--> statement-breakpoint
DROP TRIGGER attention_agent_project_link_target_wake ON public.agent_project_links;
--> statement-breakpoint
CREATE TRIGGER attention_agent_project_link_target_wake
  AFTER UPDATE OF enabled, task_participation, runner_override_id, max_concurrent_runs, route_when_override,
    selected_skill_pins, tool_authority_override, native_subagent_policy, delivery_policy_override ON public.agent_project_links
  FOR EACH ROW
  WHEN (
    (old.enabled IS DISTINCT FROM new.enabled)
    OR (old.task_participation IS DISTINCT FROM new.task_participation)
    OR (old.runner_override_id IS DISTINCT FROM new.runner_override_id)
    OR (old.max_concurrent_runs IS DISTINCT FROM new.max_concurrent_runs)
    OR (old.route_when_override IS DISTINCT FROM new.route_when_override)
    OR (old.selected_skill_pins IS DISTINCT FROM new.selected_skill_pins)
    OR (old.tool_authority_override IS DISTINCT FROM new.tool_authority_override)
    OR (old.native_subagent_policy IS DISTINCT FROM new.native_subagent_policy)
    OR (old.delivery_policy_override IS DISTINCT FROM new.delivery_policy_override)
  )
  EXECUTE FUNCTION public.notify_attention_wake('project_activity');
