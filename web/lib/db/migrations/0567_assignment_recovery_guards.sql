DROP INDEX "runs_agent_link_slot_idx";--> statement-breakpoint
DROP INDEX "runs_project_source_agent_legacy_slot_idx";--> statement-breakpoint
CREATE INDEX "runs_agent_link_slot_idx" ON "runs" USING btree ("agent_link_id") WHERE "runs"."run_kind" = 'agent' AND "runs"."company_id" IS NULL AND "runs"."agent_link_id" IS NOT NULL AND "runs"."status" IN ('Running', 'NeedsInput', 'HumanWorking');--> statement-breakpoint
CREATE INDEX "runs_project_source_agent_legacy_slot_idx" ON "runs" USING btree ("project_id",(coalesce("source_agent_id", "agent_id"))) WHERE "runs"."run_kind" = 'agent' AND "runs"."company_id" IS NULL AND "runs"."agent_link_id" IS NULL AND "runs"."project_id" IS NOT NULL AND coalesce("runs"."source_agent_id", "runs"."agent_id") IS NOT NULL AND "runs"."status" IN ('Running', 'NeedsInput', 'HumanWorking');
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.guard_task_launch_intent()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
DECLARE target tasks%ROWTYPE; assessment task_qualifications%ROWTYPE; slot jsonb; seen_slots text[]:=ARRAY[]::text[];
BEGIN
  IF current_setting('maister.task_launch_writer',true) IS DISTINCT FROM 'v3' THEN
    RAISE EXCEPTION 'Task launch writer v3 required; keep incompatible writers stopped under upgrade maintenance'
      USING ERRCODE='23514',CONSTRAINT='task_launch_writer_capability';
  END IF;
  IF NOT (
    TG_OP = 'UPDATE'
    AND pg_trigger_depth() > 1
    AND NEW.state = 'settled'
    AND OLD.state IN ('run_bound', 'held', 'queued', 'preparing')
    AND current_setting('maister.stage_d_terminal_settlement', true) = NEW.id
  ) THEN
    PERFORM public.assert_direct_task_assignment_writer();
  END IF;
  IF TG_OP='UPDATE' THEN
    IF OLD.cancellation_receipt IS NOT NULL AND OLD.cancellation_receipt IS DISTINCT FROM NEW.cancellation_receipt
      OR OLD.cancellation_receipt IS NULL AND NEW.cancellation_receipt IS NOT NULL AND NOT (
        OLD.state<>'cancelled' AND NEW.state='cancelled' AND NEW.cancellation_receipt->'expectedStateVersion'=to_jsonb(OLD.state_version)
      ) IS TRUE THEN
      RAISE EXCEPTION 'Cancellation receipt is immutable and must bind the accepted state version'
        USING ERRCODE='23514',CONSTRAINT='task_launch_intents_cancellation_immutable';
    END IF;
    IF NEW.attempts<OLD.attempts OR NEW.attempts>OLD.attempts+1
      OR NEW.attempts>OLD.attempts AND NOT (OLD.state='preparing' AND NEW.state IN ('queued','held','failed')) THEN
      RAISE EXCEPTION 'Preparation failure budget is monotonic and scoped to this launch'
        USING ERRCODE='23514',CONSTRAINT='task_launch_intents_attempts_fenced';
    END IF;
    IF OLD.state='preparing' AND OLD.lease_expires_at<=clock_timestamp()
      AND NEW.state NOT IN ('held','cancelled') AND NOT (NEW.state='preparing' AND NEW.lease_token IS DISTINCT FROM OLD.lease_token) THEN
      RAISE EXCEPTION 'Expired launch worker must reacquire ownership before publication'
        USING ERRCODE='23514',CONSTRAINT='task_launch_intents_lease_fenced';
    END IF;
    IF OLD.run_id IS NOT NULL AND NEW.run_id IS NULL AND OLD.state IN ('settled','cancelled','failed')
      AND ROW(NEW.state,NEW.reason,NEW.original_run_id,NEW.attempts,NEW.terminal_outcome,NEW.dispatch_committed_at)
        IS NOT DISTINCT FROM ROW(OLD.state,OLD.reason,OLD.original_run_id,OLD.attempts,OLD.terminal_outcome,OLD.dispatch_committed_at) THEN
      NEW.state_version:=OLD.state_version+1;
      NEW.updated_at:=clock_timestamp();
    END IF;
    IF ROW(OLD.id,OLD.schema_version,OLD.project_id,OLD.task_id,OLD.principal_kind,OLD.principal_id,OLD.actor_user_id,
        OLD.launch_source,OLD.operation,OLD.request_key,OLD.payload_digest,OLD.task_revision,OLD.input_revision,
        OLD.input_digest,OLD.input_snapshot,OLD.settings_digest,OLD.settings_snapshot,OLD.basis,OLD.execution_witness,
        OLD.agent_link_id,OLD.reservation_lane,OLD.replaces_intent_id,OLD.source_run_id,OLD.accepted_at)
      IS DISTINCT FROM ROW(NEW.id,NEW.schema_version,NEW.project_id,NEW.task_id,NEW.principal_kind,NEW.principal_id,NEW.actor_user_id,
        NEW.launch_source,NEW.operation,NEW.request_key,NEW.payload_digest,NEW.task_revision,NEW.input_revision,
        NEW.input_digest,NEW.input_snapshot,NEW.settings_digest,NEW.settings_snapshot,NEW.basis,NEW.execution_witness,
        NEW.agent_link_id,NEW.reservation_lane,NEW.replaces_intent_id,NEW.source_run_id,NEW.accepted_at)
      OR OLD.original_run_id IS NOT NULL AND OLD.original_run_id IS DISTINCT FROM NEW.original_run_id
      OR OLD.dispatch_committed_at IS NOT NULL AND OLD.dispatch_committed_at IS DISTINCT FROM NEW.dispatch_committed_at THEN
      RAISE EXCEPTION 'Accepted task launch request is immutable'
        USING ERRCODE='23514',CONSTRAINT='task_launch_intents_request_immutable';
    END IF;
    IF NEW.state IS DISTINCT FROM OLD.state AND NOT (
      OLD.state='queued' AND NEW.state IN ('preparing','held','cancelled') OR
      OLD.state IN ('queued','preparing') AND NEW.state='settled' AND NEW.run_id IS NOT NULL AND EXISTS(SELECT 1 FROM runs WHERE id=NEW.run_id AND status=NEW.terminal_outcome) OR
      OLD.state='preparing' AND NEW.state IN ('queued','run_bound','held','cancelled','failed') OR
      OLD.state='held' AND (NEW.state IN ('queued','cancelled') OR NEW.state='settled' AND NEW.run_id IS NOT NULL AND EXISTS(SELECT 1 FROM runs WHERE id=NEW.run_id AND status=NEW.terminal_outcome)) OR
      OLD.state='run_bound' AND (NEW.state IN ('held','cancelled','settled') OR NEW.state='queued'
        AND NEW.reason IN (
          'launch_capacity_wait',
          'launch_attachment_capacity_wait',
          'launch_execution_host_capacity',
          'launch_execution_host_draining',
          'launch_execution_host_unavailable',
          'host_event_outbox_pressured'
        )
        AND OLD.dispatch_committed_at IS NULL AND NEW.run_id=OLD.run_id
        AND NEW.preparation_identity IS NOT NULL AND EXISTS(SELECT 1 FROM runs WHERE id=NEW.run_id AND status='Pending')
        AND NOT EXISTS(SELECT 1 FROM execution_commands WHERE run_id=NEW.run_id AND kind IN ('session.create','session.prompt'))) OR
      OLD.state='settled' AND NEW.state='run_bound' AND NEW.run_id=OLD.run_id AND (
        OLD.terminal_outcome='Crashed'
        OR OLD.terminal_outcome='Failed' AND (
          EXISTS(
            SELECT 1 FROM runs execution
            JOIN execution_assignments placement ON placement.id=execution.execution_assignment_id
            WHERE execution.id=NEW.run_id AND execution.status='Failed' AND execution.run_kind='flow'
              AND execution.company_id IS NULL AND execution.parent_run_id IS NULL
              AND placement.run_id=execution.id AND placement.state='active' AND placement.placement_reason='node_restart'
          )
          OR EXISTS(
            SELECT 1 FROM runs execution
            JOIN node_attempts claim_row ON claim_row.run_id=execution.id
            WHERE execution.id=NEW.run_id AND execution.status='Failed' AND execution.run_kind='flow'
              AND execution.company_id IS NULL AND execution.parent_run_id IS NULL
              AND claim_row.owner_user_id IS NOT NULL AND claim_row.ended_at IS NULL
              AND claim_row.decision='failed_rework_claim'
          )
        )
      )
    ) THEN
      RAISE EXCEPTION 'Task launch state transition is not allowed'
        USING ERRCODE='23514',CONSTRAINT='task_launch_intents_transition_check';
    END IF;
    IF OLD.dispatch_committed_at IS NOT NULL AND NEW.state IN ('held','cancelled') THEN
      RAISE EXCEPTION 'Execution already committed; use Stop for this run'
        USING ERRCODE='23514',CONSTRAINT='task_launch_intents_dispatch_committed';
    END IF;
    IF ROW(NEW.state,NEW.reason,NEW.run_id,NEW.original_run_id,NEW.attempts,NEW.terminal_outcome,NEW.dispatch_committed_at)
      IS DISTINCT FROM ROW(OLD.state,OLD.reason,OLD.run_id,OLD.original_run_id,OLD.attempts,OLD.terminal_outcome,OLD.dispatch_committed_at) THEN
      IF NEW.state_version<>OLD.state_version+1 THEN
        RAISE EXCEPTION 'Task launch transition requires the next state version'
          USING ERRCODE='23514',CONSTRAINT='task_launch_intents_state_version';
      END IF;
    ELSIF NEW.state_version<>OLD.state_version THEN
      RAISE EXCEPTION 'Lease renewal cannot invent a task launch transition'
        USING ERRCODE='23514',CONSTRAINT='task_launch_intents_state_version';
    END IF;
  ELSE
    IF NEW.input_snapshot->'version' IS DISTINCT FROM '2'::jsonb
      OR NEW.settings_snapshot->'version' IS DISTINCT FROM '2'::jsonb
      OR NOT (jsonb_typeof(NEW.settings_snapshot->'capabilityResolutionDigest')='string' AND NEW.settings_snapshot->>'capabilityResolutionDigest' ~ '^[0-9a-f]{64}$') IS TRUE
      OR NOT NEW.settings_snapshot ? 'resolvedCapabilitySet'
      OR NOT (NEW.settings_snapshot->>'kind'='flow' AND NEW.settings_snapshot->'resolvedCapabilitySet'->>'flowRevisionId'=NEW.settings_snapshot->>'flowRevisionId'
        AND jsonb_typeof(NEW.settings_snapshot->'resolvedCapabilitySet'->'capabilities')='array'
        AND jsonb_typeof(NEW.settings_snapshot->'resolvedCapabilitySet'->'mcps')='array'
        OR NEW.settings_snapshot->>'kind'='agent' AND NEW.settings_snapshot->'resolvedCapabilitySet'='null'::jsonb) IS TRUE THEN
      RAISE EXCEPTION 'New launches require complete version 2 execution snapshots'
        USING ERRCODE='23514',CONSTRAINT='task_launch_intents_execution_input_required';
    END IF;
    IF NOT (jsonb_typeof(NEW.input_snapshot->'clarifications')='array'
      AND jsonb_array_length(NEW.input_snapshot->'clarifications')<=20) IS TRUE THEN
      RAISE EXCEPTION 'Execution clarification projection exceeds its bound'
        USING ERRCODE='23514',CONSTRAINT='task_launch_intents_execution_input_required';
    END IF;
    IF EXISTS(SELECT 1 FROM jsonb_array_elements(NEW.input_snapshot->'clarifications') entry(value)
      LEFT JOIN task_clarifications clarification ON clarification.id=entry.value->>'id' AND clarification.task_id=NEW.task_id
      WHERE clarification.id IS NULL OR entry.value->'seq' IS DISTINCT FROM to_jsonb(clarification.seq)
        OR clarification.answered_at IS NULL OR clarification.superseded_at IS NOT NULL
        OR clarification.answer IS DISTINCT FROM entry.value->'answer'
        OR NOT (jsonb_typeof(entry.value->'question')='string' AND starts_with(clarification.question,entry.value->>'question')) IS TRUE)
      OR coalesce((SELECT jsonb_agg(entry.value->>'id') FROM jsonb_array_elements(NEW.input_snapshot->'clarifications') entry(value)),'[]'::jsonb)
        IS DISTINCT FROM coalesce((SELECT jsonb_agg(clarification.id ORDER BY clarification.seq,clarification.id)
          FROM (SELECT id,seq FROM task_clarifications WHERE task_id=NEW.task_id AND answered_at IS NOT NULL
            AND superseded_at IS NULL AND answer IS NOT NULL AND answer<>'null'::jsonb ORDER BY seq,id LIMIT 20) clarification),'[]'::jsonb) THEN
      RAISE EXCEPTION 'Execution clarification projection must freeze the current task context'
        USING ERRCODE='23514',CONSTRAINT='task_launch_intents_execution_input_required';
    END IF;
    IF NOT (
      NEW.input_snapshot ?& ARRAY['version','projectId','taskId','number','title','prompt','statementRevision','sourceVersion','target','deliveryTarget','clarifications']
      AND NEW.settings_snapshot ?& ARRAY['version','kind','workspace','agentId','definitionSha256','flowId','flowRefId','flowRevisionId','packageInstallId','sessions','baseBranch','baseCommit','targetBranch','promotionMode','autoPromote','deliveryPolicy','executionPolicy','taskSettingsDigest','resolutionToken']
      AND jsonb_typeof(NEW.input_snapshot->'number')='number' AND (NEW.input_snapshot->>'number')::numeric>0
      AND jsonb_typeof(NEW.input_snapshot->'target')='string' AND length(NEW.input_snapshot->>'target') BETWEEN 1 AND 256
      AND jsonb_typeof(NEW.input_snapshot->'deliveryTarget')='string' AND length(NEW.input_snapshot->>'deliveryTarget') BETWEEN 1 AND 256
      AND (NEW.settings_snapshot->>'kind'='flow' AND NEW.settings_snapshot->>'workspace'='worktree' AND length(NEW.settings_snapshot->>'flowId') BETWEEN 1 AND 256
        AND length(NEW.settings_snapshot->>'flowRefId') BETWEEN 1 AND 256
        AND length(NEW.settings_snapshot->>'flowRevisionId') BETWEEN 1 AND 256
        OR NEW.settings_snapshot->>'kind'='agent' AND NEW.settings_snapshot->>'workspace' IN ('none','repo_read','worktree') AND length(NEW.settings_snapshot->>'agentId') BETWEEN 1 AND 256
        AND NEW.settings_snapshot->>'definitionSha256' ~ '^[0-9a-f]{64}$')
      AND length(NEW.settings_snapshot->>'baseBranch') BETWEEN 1 AND 256
      AND length(NEW.settings_snapshot->>'targetBranch') BETWEEN 1 AND 256
      AND NEW.settings_snapshot->>'promotionMode' IN ('local_merge','rebase_merge','pull_request')
      AND NEW.settings_snapshot->>'taskSettingsDigest' ~ '^[0-9a-f]{64}$'
      AND NEW.settings_snapshot->>'resolutionToken' ~ '^[0-9a-f]{64}$'
      AND jsonb_typeof(NEW.settings_snapshot->'sessions')='array'
    ) IS TRUE THEN
      RAISE EXCEPTION 'Task launch snapshots are incomplete or malformed'
        USING ERRCODE='23514',CONSTRAINT='task_launch_intents_snapshot_check';
    END IF;
    FOR slot IN SELECT value FROM jsonb_array_elements(NEW.settings_snapshot->'sessions') LOOP
      IF NOT (jsonb_typeof(slot)='object' AND slot ?& ARRAY['sessionName','runnerId','runnerSnapshot','runnerConfigDigest']
        AND jsonb_typeof(slot->'sessionName')='string' AND length(slot->>'sessionName') BETWEEN 1 AND 256
        AND jsonb_typeof(slot->'runnerId')='string' AND length(slot->>'runnerId') BETWEEN 1 AND 256
        AND jsonb_typeof(slot->'runnerSnapshot')='object' AND slot->'runnerSnapshot'->>'id'=slot->>'runnerId'
        AND NOT slot->'runnerSnapshot' ?| ARRAY['env','provider']
        AND slot->>'runnerConfigDigest' ~ '^[0-9a-f]{64}$'
        AND NOT slot->>'sessionName'=ANY(seen_slots)) IS TRUE THEN
        RAISE EXCEPTION 'Task launch runner metadata must be unique, bounded and credential-free'
          USING ERRCODE='23514',CONSTRAINT='task_launch_intents_snapshot_check';
      END IF;
      seen_slots:=array_append(seen_slots,slot->>'sessionName');
    END LOOP;
    SELECT * INTO target FROM tasks WHERE id=NEW.task_id AND project_id=NEW.project_id FOR SHARE;
    IF NOT FOUND OR target.revision<>NEW.task_revision OR target.qualification_input_revision<>NEW.input_revision
      OR target.title IS DISTINCT FROM NEW.input_snapshot->>'title' OR target.prompt IS DISTINCT FROM NEW.input_snapshot->>'prompt' THEN
      RAISE EXCEPTION 'Task launch must freeze the current task input'
        USING ERRCODE='23514',CONSTRAINT='task_launch_intents_input_current';
    END IF;
    IF NEW.execution_witness IS NOT NULL THEN
      IF NEW.execution_witness->'inputRevision' IS DISTINCT FROM to_jsonb(NEW.input_revision)
        OR NEW.execution_witness->>'targetKind' IS DISTINCT FROM NEW.settings_snapshot->>'kind' THEN
        RAISE EXCEPTION 'Execution witness must match frozen task launch target and input revision'
          USING ERRCODE='23514',CONSTRAINT='task_launch_intents_execution_witness_ck';
      END IF;
      IF NEW.execution_witness->>'role' = 'primary' THEN
        IF NEW.execution_witness->'targetRevision' IS DISTINCT FROM to_jsonb(target.target_revision) THEN
          RAISE EXCEPTION 'Primary launch witness must bind the current task target revision'
            USING ERRCODE='23514',CONSTRAINT='task_launch_intents_execution_witness_ck';
        END IF;
        IF NEW.execution_witness->>'targetKind' = 'agent' THEN
          IF target.assigned_agent_link_id IS DISTINCT FROM NEW.execution_witness->>'attachmentId'
            OR NOT EXISTS (
              SELECT 1 FROM agent_project_links l
              WHERE l.id = NEW.execution_witness->>'attachmentId'
                AND l.project_id = NEW.project_id
                AND l.agent_id = NEW.settings_snapshot->>'agentId'
                AND l.enabled = true
                AND l.task_participation <> 'off'
                AND (NEW.basis->>'kind' IS DISTINCT FROM 'automatic' OR (
                  l.task_participation = 'automatic' AND EXISTS (
                    SELECT 1 FROM projects p WHERE p.id = l.project_id
                      AND p.archived_at IS NULL
                      AND p.task_queue_settings->'allowAgentAutoLaunch' = 'true'::jsonb
                  )
                ))
            ) THEN
            RAISE EXCEPTION 'Primary agent launch witness must match the task eligible attachment'
              USING ERRCODE='23514',CONSTRAINT='task_launch_intents_execution_witness_ck';
          END IF;
        ELSIF NEW.execution_witness->>'targetKind' = 'flow' THEN
          IF target.assigned_agent_link_id IS NOT NULL
            OR (target.flow_id IS NOT NULL AND target.flow_id IS DISTINCT FROM NEW.execution_witness->>'flowId')
            OR NEW.execution_witness->>'flowId' IS DISTINCT FROM NEW.settings_snapshot->>'flowId' THEN
            RAISE EXCEPTION 'Primary Flow launch witness must match the task target'
              USING ERRCODE='23514',CONSTRAINT='task_launch_intents_execution_witness_ck';
          END IF;
        END IF;
      END IF;
    END IF;
    IF NEW.state<>'queued' OR NEW.run_id IS NOT NULL OR NEW.original_run_id IS NOT NULL OR NEW.state_version<>1
      OR NEW.dispatch_committed_at IS NOT NULL OR NEW.attempts<>0 THEN
      RAISE EXCEPTION 'A new launch starts queued without execution authority'
        USING ERRCODE='23514',CONSTRAINT='task_launch_intents_initial_state';
    END IF;
    IF NEW.basis->>'kind'='automatic' THEN
      SELECT * INTO assessment FROM task_qualifications WHERE id=NEW.basis->>'qualificationId'
        AND project_id=NEW.project_id AND task_id=NEW.task_id;
      IF NOT FOUND OR assessment.publication_state<>'accepted' OR assessment.value->>'decision'<>'ready'
        OR assessment.input_revision<>target.qualification_input_revision OR assessment.input_digest IS DISTINCT FROM NEW.basis->>'qualificationInputDigest'
        OR assessment.id IS DISTINCT FROM target.current_qualification_id OR assessment.revision IS DISTINCT FROM target.current_qualification_revision
        OR to_jsonb(assessment.revision) IS DISTINCT FROM NEW.basis->'qualificationRevision'
        OR assessment.evidence_target IS DISTINCT FROM NEW.basis->>'evidenceTarget'
        OR assessment.evidence_sha IS DISTINCT FROM NEW.basis->>'evidenceSha'
        OR NEW.settings_snapshot->>'workspace'<>'none' AND assessment.evidence_sha IS DISTINCT FROM NEW.settings_snapshot->>'baseCommit' THEN
        RAISE EXCEPTION 'Automatic task launch requires current accepted qualification'
          USING ERRCODE='23514',CONSTRAINT='task_launch_intents_automatic_admission';
      END IF;
    END IF;
    IF NEW.basis->>'kind'='execution_child' AND NOT (
      target.qualification_mode='execution_child' AND target.qualification_child_proof=NEW.basis->'parent'
      AND EXISTS(SELECT 1 FROM runs parent WHERE parent.id=NEW.basis->'parent'->>'parentRunId'
        AND parent.project_id=NEW.project_id AND parent.agent_kind IS DISTINCT FROM 'operational'
        AND parent.status IN ('Running','NeedsInput','NeedsInputIdle','HumanWorking','WaitingOnChildren','Review')
        AND parent.task_id IS NOT DISTINCT FROM NEW.basis->'parent'->>'parentTaskId')
    ) IS TRUE THEN
      RAISE EXCEPTION 'Execution child launch requires its live admitted parent proof'
        USING ERRCODE='23514',CONSTRAINT='task_launch_intents_parent_admission';
    END IF;
  END IF;
  IF NEW.state='preparing' AND NOT (length(NEW.lease_token) BETWEEN 1 AND 256
      AND NEW.lease_expires_at>clock_timestamp() AND NEW.lease_expires_at<=clock_timestamp()+interval '61 seconds') IS TRUE THEN
    RAISE EXCEPTION 'Preparing launch requires a bounded current owner lease'
      USING ERRCODE='23514',CONSTRAINT='task_launch_intents_lease_required';
  END IF;
  IF NEW.run_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM runs WHERE id=NEW.run_id AND task_id=NEW.task_id
      AND project_id=NEW.project_id AND task_launch_intent_id=NEW.id) THEN
    RAISE EXCEPTION 'Task launch run binding does not match its request'
      USING ERRCODE='23514',CONSTRAINT='task_launch_intents_run_binding';
  END IF;
  IF NEW.state='settled' AND NEW.run_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM runs WHERE id=NEW.run_id AND status=NEW.terminal_outcome)
      OR NEW.state='cancelled' AND NEW.run_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM runs WHERE id=NEW.run_id AND status='Abandoned') THEN
    RAISE EXCEPTION 'Bound launch settlement requires its terminal run transition'
      USING ERRCODE='23514',CONSTRAINT='task_launch_intents_terminal_binding';
  END IF;
  RETURN NEW;
END $function$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.task_qualification_input_guard()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
DECLARE policy text; project_base text; semantic_change boolean;
BEGIN
  SELECT coalesce(task_qualification_override,task_qualification_baseline),main_branch INTO policy,project_base FROM projects WHERE id=NEW.project_id;
  IF TG_OP='INSERT' THEN
    IF NEW.qualification_mode <> 'execution_child' AND policy='required' THEN NEW.qualification_mode:='required'; END IF;
    IF NEW.reassignment_consent IS NOT NULL THEN
      IF NEW.reassignment_consent->'inputRevision' IS DISTINCT FROM to_jsonb(NEW.qualification_input_revision)
        OR NEW.reassignment_consent->'targetRevision' IS DISTINCT FROM to_jsonb(NEW.target_revision) THEN
        RAISE EXCEPTION 'reassignment consent must match current task input and target revisions'
          USING ERRCODE='23514',CONSTRAINT='tasks_reassignment_consent_binding';
      END IF;
    END IF;
    RETURN NEW;
  END IF;
  IF OLD.qualification_mode='required' AND NEW.qualification_mode='legacy' THEN
    RAISE EXCEPTION 'required task qualification cannot be waived' USING ERRCODE='23514',CONSTRAINT='tasks_qualification_required_monotonic';
  END IF;
  IF NEW.qualification_revision_counter < OLD.qualification_revision_counter THEN
    RAISE EXCEPTION 'qualification revision counter cannot decrease' USING ERRCODE='23514',CONSTRAINT='tasks_qualification_counter_monotonic';
  END IF;
  semantic_change := ROW(NEW.title,NEW.prompt,NEW.statement_revision,NEW.qualification_source_version,coalesce(NEW.base_branch,project_base),coalesce(NEW.target_branch,project_base)) IS DISTINCT FROM ROW(OLD.title,OLD.prompt,OLD.statement_revision,OLD.qualification_source_version,coalesce(OLD.base_branch,project_base),coalesce(OLD.target_branch,project_base));
  IF semantic_change OR NEW.qualification_input_revision > OLD.qualification_input_revision THEN
    NEW.qualification_input_revision:=OLD.qualification_input_revision+1;
    NEW.current_qualification_id:=NULL; NEW.current_qualification_revision:=NULL;
    IF OLD.qualification_mode='execution_child' THEN NEW.qualification_mode:='required'; NEW.qualification_child_proof:=NULL; END IF;
    IF NEW.qualification_mode<>'legacy' THEN NEW.launch_mode:=NULL; NEW.launch_armed_at:=NULL; NEW.queue_claimed_at:=NULL; END IF;
  ELSIF NEW.qualification_input_revision<>OLD.qualification_input_revision THEN
    RAISE EXCEPTION 'qualification input revision cannot decrease' USING ERRCODE='23514',CONSTRAINT='tasks_qualification_input_monotonic';
  END IF;
  IF OLD.qualification_mode<>NEW.qualification_mode AND NEW.qualification_mode='required' THEN
    NEW.current_qualification_id:=NULL; NEW.current_qualification_revision:=NULL;
    NEW.launch_mode:=NULL; NEW.launch_armed_at:=NULL; NEW.queue_claimed_at:=NULL;
  END IF;
  IF NEW.reassignment_consent IS NOT NULL THEN
    IF NEW.reassignment_consent->'inputRevision' IS DISTINCT FROM to_jsonb(NEW.qualification_input_revision)
      OR NEW.reassignment_consent->'targetRevision' IS DISTINCT FROM to_jsonb(NEW.target_revision) THEN
      IF NEW.reassignment_consent IS NOT DISTINCT FROM OLD.reassignment_consent THEN
        NEW.reassignment_consent:=NULL;
      ELSE
        RAISE EXCEPTION 'reassignment consent must match current task input and target revisions'
          USING ERRCODE='23514',CONSTRAINT='tasks_reassignment_consent_binding';
      END IF;
    END IF;
  END IF;
  RETURN NEW;
END $function$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.guard_hitl_answer_receipt()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
BEGIN
  IF TG_TABLE_NAME = 'hitl_api_answer_receipts' THEN
    RAISE EXCEPTION 'API answer provenance is immutable' USING ERRCODE='23514';
  END IF;
  IF (OLD.assigned_question_version IS NOT NULL OR NEW.assigned_question_version IS NOT NULL) AND (
    NEW.assigned_question_version IS DISTINCT FROM OLD.assigned_question_version
    OR NEW.assigned_question_turn_ordinal IS DISTINCT FROM OLD.assigned_question_turn_ordinal
    OR NEW.assigned_question_request_key IS DISTINCT FROM OLD.assigned_question_request_key
    OR NEW.assigned_question_payload_digest IS DISTINCT FROM OLD.assigned_question_payload_digest
    OR NEW.requested_disposition IS DISTINCT FROM OLD.requested_disposition
    OR NEW.continuation_instruction IS DISTINCT FROM OLD.continuation_instruction
  ) THEN
    RAISE EXCEPTION 'Assigned question identity and disposition request are immutable'
      USING ERRCODE='23514', CONSTRAINT='hitl_assigned_question_immutable';
  END IF;
  IF OLD.accepted_id IS NOT NULL AND (
    NEW.accepted_id IS DISTINCT FROM OLD.accepted_id OR NEW.answer_accepted_at IS DISTINCT FROM OLD.answer_accepted_at
    OR NEW.answer_attribution IS DISTINCT FROM OLD.answer_attribution
    OR NEW.kind IS DISTINCT FROM OLD.kind OR NEW.step_id IS DISTINCT FROM OLD.step_id
    OR (OLD.kind IN ('form','human') AND (OLD.schema ? 'structuredAsk' OR OLD.schema->>'kind' = 'structured_ask')
        AND (NEW.response IS DISTINCT FROM OLD.response OR NEW.additional_note IS DISTINCT FROM OLD.additional_note
          OR NEW.schema IS DISTINCT FROM OLD.schema))
    OR (OLD.kind = 'agent_question' AND OLD.assigned_question_version IS NOT NULL
        AND (
          (CASE WHEN jsonb_typeof(NEW.response) = 'object' THEN NEW.response - '_agentResume' ELSE NEW.response END)
          IS DISTINCT FROM
          (CASE WHEN jsonb_typeof(OLD.response) = 'object' THEN OLD.response - '_agentResume' ELSE OLD.response END)
          OR NEW.additional_note IS DISTINCT FROM OLD.additional_note
          OR NEW.schema IS DISTINCT FROM OLD.schema
          OR NEW.chosen_disposition IS DISTINCT FROM OLD.chosen_disposition
        ))
    OR NEW.run_id IS DISTINCT FROM OLD.run_id OR NEW.id IS DISTINCT FROM OLD.id
    OR (OLD.delivery_command_id IS NOT NULL AND NEW.delivery_command_id IS DISTINCT FROM OLD.delivery_command_id)
    OR (OLD.retrigger_event_id IS NOT NULL AND NEW.retrigger_event_id IS DISTINCT FROM OLD.retrigger_event_id)
    OR (OLD.successor_run_id IS NOT NULL AND NEW.successor_run_id IS DISTINCT FROM OLD.successor_run_id)
  ) THEN
    RAISE EXCEPTION 'Accepted HITL identity is immutable' USING ERRCODE='23514';
  END IF;
  IF NEW.kind='permission' AND NEW.responded_at IS NOT NULL AND OLD.responded_at IS NULL
     AND NEW.response->'_closed'->>'reason' IN ('permission_not_pending','session_ended','request_changed','not_requested','delivery_rejected') THEN
    NEW.closed_undelivered_at := NEW.responded_at;
    NEW.last_delivery_error_code := 'HITL_TIMEOUT';
    NEW.last_delivery_error_reason := NEW.response->'_closed'->>'reason';
    NEW.continuation_outcome := 'terminal';
  END IF;
  RETURN NEW;
END;
$function$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.settle_task_launch_for_terminal_run()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
DECLARE current_run runs%ROWTYPE; intent task_launch_intents%ROWTYPE;
  handoff jsonb; admitted_prompt text;
BEGIN
  SELECT * INTO current_run FROM runs WHERE id=NEW.id;
  IF NOT FOUND OR current_run.task_launch_intent_id IS NULL OR current_run.status NOT IN ('Done','Failed','Crashed','Abandoned') THEN RETURN NULL; END IF;
  SELECT * INTO intent FROM task_launch_intents WHERE id=current_run.task_launch_intent_id FOR UPDATE;
  -- A bound question transfer may terminate before its first prompt is admitted.
  -- A durable admission wins even if the driver died before recording the answer outcome.
  handoff := current_run.execution_witness->'predecessorHandoff';
  IF intent.run_id = current_run.id AND handoff->>'kind' = 'question_new_attempt' THEN
    SELECT c.id INTO admitted_prompt FROM agent_turns t
      JOIN execution_commands c ON c.id=t.command_id AND c.run_id=t.run_id
        AND c.execution_assignment_id=t.execution_assignment_id AND c.assignment_epoch=t.assignment_epoch
      WHERE t.run_id=current_run.id AND t.variant='initial' AND t.ordinal=0
        AND c.kind='session.prompt' AND c.owner_kind='agent_turn'
        AND c.owner_ref->>'turnId'=t.id AND c.owner_ref->>'variant'='initial'
        AND c.owner_ref->>'assignmentId'=c.execution_assignment_id
        AND (c.state IN ('accepted','succeeded') OR c.accepted_at IS NOT NULL);
    UPDATE hitl_requests SET
      continuation_outcome=CASE WHEN admitted_prompt IS NULL THEN 'refused' ELSE 'continued' END,
      continuation_reason=CASE WHEN admitted_prompt IS NOT NULL THEN NULL
        WHEN current_run.status='Abandoned' THEN 'launch_cancelled' ELSE 'launch_failed' END,
      delivery_command_id=COALESCE(delivery_command_id,admitted_prompt)
      WHERE id=handoff->>'hitlRequestId' AND run_id=handoff->>'predecessorRunId'
        AND accepted_id=handoff->>'acceptedAnswerId' AND successor_run_id=current_run.id
        AND kind='agent_question' AND assigned_question_version IS NOT NULL
        AND chosen_disposition='new_attempt' AND continuation_outcome='queued';
  END IF;
  IF intent.id IS NULL OR intent.state IN ('settled','cancelled','failed') THEN RETURN NULL; END IF;
  IF intent.run_id IS DISTINCT FROM current_run.id OR intent.state NOT IN ('run_bound','held','queued','preparing') THEN
    RAISE EXCEPTION 'Terminal execution must settle its own bound launch'
      USING ERRCODE='23514',CONSTRAINT='task_launch_terminal_owner';
  END IF;
  PERFORM set_config('maister.stage_d_terminal_settlement', intent.id, true);
  BEGIN
    UPDATE task_launch_intents SET state='settled',terminal_outcome=current_run.status,
      state_version=state_version+1,lease_token=NULL,lease_expires_at=NULL,updated_at=clock_timestamp()
      WHERE id=intent.id RETURNING * INTO intent;
  EXCEPTION WHEN OTHERS THEN
    PERFORM set_config('maister.stage_d_terminal_settlement', '', true);
    RAISE;
  END;
  PERFORM set_config('maister.stage_d_terminal_settlement', '', true);
  INSERT INTO domain_events(project_id,task_id,run_id,kind,actor_type,actor_id,payload,occurred_at)
    VALUES(intent.project_id,intent.task_id,current_run.id,'task.launch_changed','system',NULL,
      jsonb_build_object('intentId',intent.id,'state',intent.state,'stateVersion',intent.state_version,'basis',intent.basis->>'kind'),clock_timestamp());
  RETURN NULL;
END $function$;
--> statement-breakpoint
DROP TRIGGER projects_assignment_writer_update ON public.projects;
--> statement-breakpoint
CREATE TRIGGER projects_assignment_writer_update BEFORE UPDATE ON public.projects
  FOR EACH ROW WHEN (
    OLD.delivery_policy_restrictions IS DISTINCT FROM NEW.delivery_policy_restrictions
    OR (OLD.delivery_policy_restrictions IS NOT NULL AND OLD.delivery_policy_default IS DISTINCT FROM NEW.delivery_policy_default)
    OR OLD.task_queue_settings->'allowAgentAutoLaunch' IS DISTINCT FROM NEW.task_queue_settings->'allowAgentAutoLaunch'
  ) EXECUTE FUNCTION public.guard_assignment_policy_writer();
