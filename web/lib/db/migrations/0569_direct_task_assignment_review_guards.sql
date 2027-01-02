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
        AND reservation_lane = 'ordinary'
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
      AND reservation_lane = 'ordinary'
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
      AND reservation_lane = 'ordinary'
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
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.validate_task_qualification_publication()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
DECLARE assessment task_qualifications%ROWTYPE; owner_task tasks%ROWTYPE; source runs%ROWTYPE; result_value jsonb;
BEGIN
  IF TG_OP = 'UPDATE'
    AND ROW(NEW.publication_state,NEW.publication_reason,NEW.published_at)
      IS NOT DISTINCT FROM ROW(OLD.publication_state,OLD.publication_reason,OLD.published_at)
    AND ((OLD.author_user_id IS NOT NULL AND NEW.author_user_id IS NULL)
      OR (OLD.author_run_id IS NOT NULL AND NEW.author_run_id IS NULL)) THEN
    RETURN NULL;
  END IF;
  SELECT * INTO assessment FROM task_qualifications WHERE id=NEW.id;
  IF NOT FOUND THEN RETURN NULL; END IF;
  SELECT * INTO owner_task FROM tasks WHERE id=assessment.task_id;
  IF NOT FOUND OR owner_task.project_id<>assessment.project_id OR assessment.revision>owner_task.qualification_revision_counter THEN
    RAISE EXCEPTION 'qualification assessment must belong to its task and allocated revision' USING ERRCODE='23514',CONSTRAINT='task_qualification_assessment_scope';
  END IF;
  IF assessment.routing->>'targetKind' = 'agent' AND assessment.publication_state <> 'rejected' THEN
    IF NOT EXISTS (
      SELECT 1 FROM agent_project_links l
      WHERE l.id = assessment.routing->>'attachmentId'
        AND l.project_id = assessment.project_id
    ) THEN
      RAISE EXCEPTION 'qualification agent routing attachment must belong to the same project'
        USING ERRCODE='23514',CONSTRAINT='task_qualification_routing_link_scope';
    END IF;
  END IF;
  IF assessment.author_kind='agent_run' AND assessment.publication_state<>'rejected' THEN
    SELECT * INTO source FROM runs WHERE id=assessment.author_run_id;
    IF NOT FOUND OR source.project_id<>assessment.project_id OR source.task_id<>assessment.task_id OR source.agent_kind IS DISTINCT FROM 'operational' OR source.task_qualification_snapshot->>'role' IS DISTINCT FROM 'qualifier' OR source.task_qualification_snapshot->>'target' IS DISTINCT FROM assessment.evidence_target OR source.task_qualification_snapshot->>'sha' IS DISTINCT FROM assessment.evidence_sha OR coalesce(source.source_agent_id,source.agent_id) IS DISTINCT FROM assessment.author_identity OR NOT (source.result_contract->'definition'->'taskQualification'->>'role'='qualifier') IS TRUE THEN
      RAISE EXCEPTION 'qualification requires its bound declared qualifier run' USING ERRCODE='23514',CONSTRAINT='task_qualification_author_scope';
    END IF;
    IF assessment.publication_state='accepted' THEN
      IF NOT (source.operational_terminal->'successful'='true'::jsonb AND source.operational_terminal->>'validation'='valid' AND source.operational_terminal->>'integrity'='clean') IS TRUE THEN
        RAISE EXCEPTION 'agent qualification requires clean validated terminal evidence' USING ERRCODE='23514',CONSTRAINT='task_qualification_source_evidence';
      END IF;
      SELECT value INTO result_value FROM run_results WHERE run_id=source.id AND revision::text=source.operational_terminal->>'resultRevision';
      IF NOT (result_value->'references' @> jsonb_build_array(jsonb_build_object('kind','other','id',assessment.id,'state','confirmed'))) IS TRUE THEN
        RAISE EXCEPTION 'operational result must reference its qualification receipt' USING ERRCODE='23514',CONSTRAINT='task_qualification_source_reference';
      END IF;
    END IF;
  END IF;
  RETURN NULL;
END $function$;
