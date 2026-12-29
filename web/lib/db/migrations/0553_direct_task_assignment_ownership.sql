-- ADR-255 (T02): Exclusive project task execution targets, opt-in link
-- participation, immutable primary execution witnesses, reopened-Review
-- reservations, and direct_task_assignment_writer=v1 fencing.

-- 1. Pre-flight audit for legacy cross-project Flow mismatches or duplicate
-- fixed preparation attempt allocations before adding unique/FK constraints.
DO $$
DECLARE
  mismatched_flow_tasks bigint;
  duplicate_prep_attempts bigint;
BEGIN
  SELECT count(*) INTO mismatched_flow_tasks
  FROM public.tasks t
  LEFT JOIN public.flows f ON f.id = t.flow_id AND f.project_id = t.project_id
  WHERE t.flow_id IS NOT NULL AND f.id IS NULL;

  IF mismatched_flow_tasks > 0 THEN
    RAISE EXCEPTION 'Direct task assignment migration aborted: % task row(s) reference a flow_id outside their project; remediate before upgrading',
      mismatched_flow_tasks
      USING ERRCODE = '23514', CONSTRAINT = 'tasks_project_flow_fk';
  END IF;

  SELECT count(*) INTO duplicate_prep_attempts
  FROM (
    SELECT task_id, (preparation_identity->>'taskAttemptNumber')::integer AS attempt_no
    FROM public.task_launch_intents
    WHERE preparation_identity IS NOT NULL
      AND run_id IS NOT NULL
      AND jsonb_typeof(preparation_identity->'taskAttemptNumber') = 'number'
    GROUP BY task_id, (preparation_identity->>'taskAttemptNumber')::integer
    HAVING count(*) > 1
  ) dup;

  IF duplicate_prep_attempts > 0 THEN
    RAISE EXCEPTION 'Direct task assignment migration aborted: % duplicate bound taskAttemptNumber group(s) detected; remediate before upgrading',
      duplicate_prep_attempts
      USING ERRCODE = '23514', CONSTRAINT = 'runs_task_primary_attempt_uq';
  END IF;
END $$;
--> statement-breakpoint
CREATE FUNCTION public.assert_direct_task_assignment_writer()
 RETURNS void
 LANGUAGE plpgsql
AS $function$
BEGIN
  IF current_setting('maister.direct_task_assignment_writer', true) IS DISTINCT FROM 'v1' THEN
    RAISE EXCEPTION 'Direct task assignment writer v1 required; keep incompatible writers stopped under upgrade maintenance'
      USING ERRCODE = '23514', CONSTRAINT = 'direct_task_assignment_writer_required';
  END IF;
END $function$;
--> statement-breakpoint
CREATE FUNCTION public.valid_task_execution_witness(value jsonb)
 RETURNS boolean
 LANGUAGE sql
 IMMUTABLE
AS $function$
  SELECT (
    jsonb_typeof(value) = 'object'
    AND octet_length(value::text) <= 4096
    AND value ?& ARRAY['version','role','targetKind','flowId','attachmentId','targetRevision','inputRevision','attachmentDigest','resultContractSha256','predecessorRunId']
    AND value - ARRAY['version','role','targetKind','flowId','attachmentId','targetRevision','inputRevision','attachmentDigest','resultContractSha256','predecessorRunId'] = '{}'::jsonb
    AND value->'version' = '1'::jsonb
    AND value->>'role' IN ('primary', 'auxiliary')
    AND value->>'targetKind' IN ('flow', 'agent')
    AND jsonb_typeof(value->'targetRevision') = 'number'
    AND (value->>'targetRevision') ~ '^(0|[1-9][0-9]{0,9})$'
    AND jsonb_typeof(value->'inputRevision') = 'number'
    AND (value->>'inputRevision') ~ '^[1-9][0-9]{0,9}$'
    AND (
      (
        value->>'targetKind' = 'flow'
        AND jsonb_typeof(value->'flowId') = 'string'
        AND length(value->>'flowId') BETWEEN 1 AND 256
        AND value->'attachmentId' = 'null'::jsonb
        AND value->'attachmentDigest' = 'null'::jsonb
      )
      OR (
        value->>'targetKind' = 'agent'
        AND value->'flowId' = 'null'::jsonb
        AND jsonb_typeof(value->'attachmentId') = 'string'
        AND length(value->>'attachmentId') BETWEEN 1 AND 256
        AND (
          (value->>'role' = 'primary' AND jsonb_typeof(value->'attachmentDigest') = 'string' AND value->>'attachmentDigest' ~ '^[0-9a-f]{64}$')
          OR (value->>'role' = 'auxiliary' AND (value->'attachmentDigest' = 'null'::jsonb OR (jsonb_typeof(value->'attachmentDigest') = 'string' AND value->>'attachmentDigest' ~ '^[0-9a-f]{64}$')))
        )
      )
    )
    AND (value->'resultContractSha256' = 'null'::jsonb OR (jsonb_typeof(value->'resultContractSha256') = 'string' AND value->>'resultContractSha256' ~ '^[0-9a-f]{64}$'))
    AND (value->'predecessorRunId' = 'null'::jsonb OR (jsonb_typeof(value->'predecessorRunId') = 'string' AND length(value->>'predecessorRunId') BETWEEN 1 AND 256))
  ) IS TRUE
$function$;
--> statement-breakpoint
ALTER TABLE "task_activity" DROP CONSTRAINT "task_activity_event_kind_check";--> statement-breakpoint
ALTER TABLE "agent_project_links" ADD COLUMN "task_participation" text DEFAULT 'off' NOT NULL;--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "execution_role" text;--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "primary_attempt_number" integer;--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "execution_witness" jsonb;--> statement-breakpoint
ALTER TABLE "task_launch_intents" ADD COLUMN "execution_witness" jsonb;--> statement-breakpoint
ALTER TABLE "task_launch_requests" ADD COLUMN "execution_witness" jsonb;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "assigned_agent_link_id" text;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "target_revision" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "target_source" text DEFAULT 'legacy' NOT NULL;--> statement-breakpoint
ALTER TABLE "agent_project_links" ADD CONSTRAINT "agent_project_links_project_id_uq" UNIQUE("project_id","id");--> statement-breakpoint
ALTER TABLE "flows" ADD CONSTRAINT "flows_project_id_uq" UNIQUE("project_id","id");--> statement-breakpoint
ALTER TABLE "tasks" ADD CONSTRAINT "tasks_project_flow_fk" FOREIGN KEY ("project_id","flow_id") REFERENCES "public"."flows"("project_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tasks" ADD CONSTRAINT "tasks_project_assigned_agent_link_fk" FOREIGN KEY ("project_id","assigned_agent_link_id") REFERENCES "public"."agent_project_links"("project_id","id") ON DELETE no action ON UPDATE no action DEFERRABLE INITIALLY DEFERRED;--> statement-breakpoint
CREATE UNIQUE INDEX "runs_task_primary_attempt_uq" ON "runs" USING btree ("task_id","primary_attempt_number") WHERE "runs"."execution_role" = 'primary' AND "runs"."task_id" IS NOT NULL AND "runs"."primary_attempt_number" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "runs_task_primary_latest_idx" ON "runs" USING btree ("task_id","primary_attempt_number" DESC NULLS LAST,"id" DESC NULLS LAST) WHERE "runs"."execution_role" = 'primary' AND "runs"."task_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "tasks_project_assigned_agent_link_idx" ON "tasks" USING btree ("project_id","assigned_agent_link_id") WHERE "tasks"."assigned_agent_link_id" IS NOT NULL;--> statement-breakpoint
ALTER TABLE "agent_project_links" ADD CONSTRAINT "agent_project_links_task_participation_check" CHECK ("agent_project_links"."task_participation" IN ('off', 'manual'));--> statement-breakpoint
ALTER TABLE "runs" ADD CONSTRAINT "runs_primary_attempt_shape_check" CHECK ((("runs"."execution_role" IS NULL AND "runs"."primary_attempt_number" IS NULL AND "runs"."execution_witness" IS NULL) OR ("runs"."execution_role" = 'primary' AND "runs"."task_id" IS NOT NULL AND "runs"."task_launch_intent_id" IS NOT NULL AND "runs"."primary_attempt_number" IS NOT NULL AND "runs"."primary_attempt_number" >= 1 AND "runs"."execution_witness" IS NOT NULL AND public.valid_task_execution_witness("runs"."execution_witness") AND "runs"."execution_witness"->>'role' = 'primary' AND "runs"."execution_witness"->>'targetKind' = "runs"."run_kind" AND ("runs"."run_kind" <> 'flow' OR "runs"."execution_witness"->>'flowId' = "runs"."flow_id") AND ("runs"."run_kind" <> 'agent' OR ("runs"."agent_kind" = 'code_delivery' AND "runs"."persistent" = false))) OR ("runs"."execution_role" = 'auxiliary' AND "runs"."primary_attempt_number" IS NULL AND ("runs"."execution_witness" IS NULL OR (public.valid_task_execution_witness("runs"."execution_witness") AND "runs"."execution_witness"->>'role' = 'auxiliary')))) IS TRUE);--> statement-breakpoint
ALTER TABLE "runs" ADD CONSTRAINT "runs_agent_task_contract_check" CHECK (((coalesce("runs"."result_contract"->>'kind', '') <> 'agent_task' OR ("runs"."run_kind" = 'agent' AND "runs"."agent_kind" = 'code_delivery' AND "runs"."execution_role" = 'primary' AND "runs"."task_id" IS NOT NULL AND "runs"."task_launch_intent_id" IS NOT NULL AND "runs"."persistent" = false AND "runs"."result_contract"->'schemaVersion' = '1'::jsonb AND "runs"."result_contract"->'required' = 'true'::jsonb AND "runs"."result_contract"->>'sha256' ~ '^[a-f0-9]{64}$' AND "runs"."result_contract"->>'schemaRef' = 'maister:agent_task@' || ("runs"."result_contract"->>'sha256') AND jsonb_typeof("runs"."result_contract"->'schema') = 'object')) AND NOT ("runs"."execution_role" = 'primary' AND "runs"."run_kind" = 'agent' AND "runs"."execution_witness"->>'resultContractSha256' IS NOT NULL AND (coalesce("runs"."result_contract"->>'kind', '') <> 'agent_task' OR "runs"."result_contract"->>'sha256' IS DISTINCT FROM "runs"."execution_witness"->>'resultContractSha256'))) IS TRUE);--> statement-breakpoint
ALTER TABLE "task_activity" ADD CONSTRAINT "task_activity_event_kind_check" CHECK ("task_activity"."event_kind" in ('task_created', 'comment_added', 'task_mentioned', 'relation_added', 'relation_removed', 'run_launched', 'triage_set', 'triage_requeued', 'agent_quarantined', 'experiment_concluded', 'run_pr_merged', 'evaluation_decided', 'agent_summon_suppressed', 'statement_accepted', 'clarification_requested', 'clarification_answered', 'clarification_cancelled', 'task_completed', 'delivery_completion_not_applied', 'source_detached', 'backlog_admitted', 'execution_target_changed'));--> statement-breakpoint
ALTER TABLE "task_launch_intents" ADD CONSTRAINT "task_launch_intents_execution_witness_ck" CHECK (("task_launch_intents"."execution_witness" IS NULL OR public.valid_task_execution_witness("task_launch_intents"."execution_witness")) IS TRUE);--> statement-breakpoint
ALTER TABLE "task_launch_requests" ADD CONSTRAINT "task_launch_requests_execution_witness_ck" CHECK (("task_launch_requests"."execution_witness" IS NULL OR (public.valid_task_execution_witness("task_launch_requests"."execution_witness") AND NOT ("task_launch_requests"."reservation_lane" = 'concurrent' AND "task_launch_requests"."execution_witness"->>'role' = 'primary' AND "task_launch_requests"."execution_witness"->>'targetKind' = 'agent'))) IS TRUE);--> statement-breakpoint
ALTER TABLE "tasks" ADD CONSTRAINT "tasks_execution_target_exclusive_check" CHECK (NOT ("tasks"."flow_id" IS NOT NULL AND "tasks"."assigned_agent_link_id" IS NOT NULL));--> statement-breakpoint
ALTER TABLE "tasks" ADD CONSTRAINT "tasks_target_revision_check" CHECK ("tasks"."target_revision" >= 0);--> statement-breakpoint
ALTER TABLE "tasks" ADD CONSTRAINT "tasks_target_source_check" CHECK ("tasks"."target_source" IN ('legacy', 'explicit', 'triage'));--> statement-breakpoint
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
        OR OLD.flow_id IS DISTINCT FROM NEW.flow_id
        OR OLD.assigned_agent_link_id IS DISTINCT FROM NEW.assigned_agent_link_id
        OR OLD.target_revision IS DISTINCT FROM NEW.target_revision
        OR OLD.target_source IS DISTINCT FROM NEW.target_source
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
DROP TRIGGER IF EXISTS tasks_task_launch_writer ON public.tasks;
--> statement-breakpoint
CREATE TRIGGER tasks_task_launch_writer
  BEFORE INSERT OR UPDATE ON public.tasks
  FOR EACH ROW EXECUTE FUNCTION public.guard_task_launch_writer();
--> statement-breakpoint
CREATE FUNCTION public.guard_agent_project_link_assignment_writer()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
DECLARE
  affected boolean;
BEGIN
  IF TG_OP = 'DELETE' THEN
    affected := OLD.task_participation <> 'off'
      OR EXISTS(SELECT 1 FROM tasks WHERE project_id = OLD.project_id AND assigned_agent_link_id = OLD.id);
    IF affected THEN
      PERFORM public.assert_direct_task_assignment_writer();
    END IF;
    RETURN OLD;
  END IF;
  IF TG_OP = 'INSERT' THEN
    affected := NEW.task_participation <> 'off';
  ELSE
    affected := OLD.task_participation <> 'off'
      OR NEW.task_participation <> 'off'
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
--> statement-breakpoint
CREATE TRIGGER agent_project_links_assignment_writer
  BEFORE INSERT OR UPDATE OR DELETE ON public.agent_project_links
  FOR EACH ROW EXECUTE FUNCTION public.guard_agent_project_link_assignment_writer();
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.guard_task_admission_snapshot()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
BEGIN
  IF OLD.task_admission_snapshot IS DISTINCT FROM NEW.task_admission_snapshot
    OR OLD.task_qualification_snapshot IS DISTINCT FROM NEW.task_qualification_snapshot THEN
    RAISE EXCEPTION 'task admission snapshot is immutable'
      USING ERRCODE = '23514', CONSTRAINT = 'runs_task_admission_immutable';
  END IF;
  IF OLD.task_qualification_snapshot IS NOT NULL
    AND ROW(NEW.project_id, NEW.task_id, NEW.source_agent_id) IS DISTINCT FROM ROW(OLD.project_id, OLD.task_id, OLD.source_agent_id) THEN
    RAISE EXCEPTION 'qualifier run provenance is immutable'
      USING ERRCODE = '23514', CONSTRAINT = 'runs_qualification_provenance_immutable';
  END IF;
  IF OLD.execution_role IS DISTINCT FROM NEW.execution_role
    OR OLD.primary_attempt_number IS DISTINCT FROM NEW.primary_attempt_number
    OR OLD.execution_witness IS DISTINCT FROM NEW.execution_witness THEN
    RAISE EXCEPTION 'Run primary execution role, attempt number and witness are immutable'
      USING ERRCODE = '23514', CONSTRAINT = 'runs_primary_execution_immutable';
  END IF;
  RETURN NEW;
END $function$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.guard_operational_run_snapshot()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
BEGIN
  IF (OLD.agent_kind = 'operational' OR NEW.agent_kind = 'operational') AND
     (OLD.agent_kind IS DISTINCT FROM NEW.agent_kind OR
      OLD.result_contract IS DISTINCT FROM NEW.result_contract OR
      OLD.agent_workspace IS DISTINCT FROM NEW.agent_workspace OR
      OLD.workspace_mode IS DISTINCT FROM NEW.workspace_mode OR
      OLD.persistent IS DISTINCT FROM NEW.persistent) THEN
    RAISE EXCEPTION 'operational launch snapshot is immutable'
      USING ERRCODE = '23514', CONSTRAINT = 'runs_operational_snapshot_immutable';
  END IF;
  IF (
    coalesce(OLD.result_contract->>'kind', '') = 'agent_task'
    OR coalesce(NEW.result_contract->>'kind', '') = 'agent_task'
    OR OLD.execution_role = 'primary'
  ) AND OLD.result_contract IS DISTINCT FROM NEW.result_contract THEN
    RAISE EXCEPTION 'primary run result contract is immutable'
      USING ERRCODE = '23514', CONSTRAINT = 'runs_result_contract_immutable';
  END IF;
  IF OLD.operational_terminal IS NOT NULL AND OLD.operational_terminal IS DISTINCT FROM NEW.operational_terminal THEN
    RAISE EXCEPTION 'operational terminal receipt is write-once'
      USING ERRCODE = '23514', CONSTRAINT = 'runs_operational_terminal_immutable';
  END IF;
  IF OLD.operational_integrity_baseline IS NOT NULL AND OLD.operational_integrity_baseline IS DISTINCT FROM NEW.operational_integrity_baseline THEN
    IF NEW.operational_integrity_baseline IS NULL THEN
      RAISE EXCEPTION 'operational baseline cannot be cleared once recorded'
        USING ERRCODE = '23514', CONSTRAINT = 'runs_operational_baseline_immutable';
    END IF;
    IF NOT (
      jsonb_typeof(NEW.operational_integrity_baseline->'generation') = 'number' AND
      NEW.operational_integrity_baseline->>'generation' ~ '^[0-9]{1,9}$'
    ) IS TRUE THEN
      RAISE EXCEPTION 'invalid operational baseline generation'
        USING ERRCODE = '23514', CONSTRAINT = 'runs_operational_baseline_check';
    END IF;
    IF (OLD.operational_integrity_baseline->'version' = '3'::jsonb)
       IS DISTINCT FROM (NEW.operational_integrity_baseline->'version' = '3'::jsonb) THEN
      RAISE EXCEPTION 'operational baseline cannot switch between local V1/V2 and host V3'
        USING ERRCODE = '23514', CONSTRAINT = 'runs_operational_baseline_immutable';
    END IF;
    IF OLD.operational_integrity_baseline->'version' = '3'::jsonb THEN
      IF current_setting('maister.remote_operational_writer', true) IS DISTINCT FROM 'v1' THEN
        RAISE EXCEPTION 'Remote operational writer capability v1 is required'
          USING ERRCODE = '23514', CONSTRAINT = 'remote_operational_writer_required';
      END IF;
      IF (OLD.operational_integrity_baseline - ARRAY['generation','observationId','baselineDigest','materializationDigest','contextVectorDigest','indexDigest'])
           IS DISTINCT FROM
         (NEW.operational_integrity_baseline - ARRAY['generation','observationId','baselineDigest','materializationDigest','contextVectorDigest','indexDigest'])
         OR (NEW.operational_integrity_baseline->>'generation')::bigint <> (OLD.operational_integrity_baseline->>'generation')::bigint + 1
         OR NOT EXISTS (
           SELECT 1 FROM operational_integrity_observations obs
           WHERE obs.id = NEW.operational_integrity_baseline->>'observationId'
             AND obs.run_id = NEW.id
             AND obs.resource_id = NEW.operational_integrity_baseline->'owner'->>'resourceId'
             AND obs.stage = 'advance'
             AND obs.verdict = 'clean'
             AND obs.prior_generation = (OLD.operational_integrity_baseline->>'generation')::integer
             AND obs.generation = (NEW.operational_integrity_baseline->>'generation')::integer
             AND obs.baseline_digest = NEW.operational_integrity_baseline->>'baselineDigest'
             AND obs.materialization_digest IS NOT DISTINCT FROM (NEW.operational_integrity_baseline->>'materializationDigest')
             AND obs.context_vector_digest IS NOT DISTINCT FROM (NEW.operational_integrity_baseline->>'contextVectorDigest')
         ) THEN
        RAISE EXCEPTION 'V3 operational baseline advance requires exact frozen fields and a committed clean advance observation'
          USING ERRCODE = '23514', CONSTRAINT = 'runs_operational_baseline_immutable';
      END IF;
      RETURN NEW;
    END IF;
    IF (OLD.operational_integrity_baseline - ARRAY['generation','platform','indexDigest']) IS DISTINCT FROM
       (NEW.operational_integrity_baseline - ARRAY['generation','platform','indexDigest']) OR
       (NEW.operational_integrity_baseline->>'generation')::bigint <> (OLD.operational_integrity_baseline->>'generation')::bigint + 1 OR
       (SELECT coalesce(jsonb_agg(item ORDER BY ordinal), '[]'::jsonb)
          FROM jsonb_array_elements(NEW.operational_integrity_baseline->'platform') WITH ORDINALITY AS entries(item, ordinal)
          WHERE ordinal <= jsonb_array_length(OLD.operational_integrity_baseline->'platform'))
         IS DISTINCT FROM (OLD.operational_integrity_baseline->'platform') THEN
      RAISE EXCEPTION 'operational baseline source is immutable and generations are append-only'
        USING ERRCODE = '23514', CONSTRAINT = 'runs_operational_baseline_immutable';
    END IF;
  END IF;
  RETURN NEW;
END $function$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.guard_task_launch_preparation()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
DECLARE phases text[]:=ARRAY['reserved','checkout_ready','materializing','materialized','run_bound'];
BEGIN
  IF TG_OP='INSERT' THEN
    IF NEW.reservation_lane='concurrent'
      AND NEW.settings_snapshot->>'kind'='agent'
      AND NEW.execution_witness->>'role'='primary' THEN
      RAISE EXCEPTION 'Primary assigned agent execution cannot use the concurrent reservation lane'
        USING ERRCODE='23514',CONSTRAINT='task_launch_concurrent_primary_agent_forbidden';
    END IF;
    IF NEW.reservation_lane='concurrent' AND NOT (
      NEW.principal_kind='session_user' AND NEW.basis->>'kind'='manual'
      OR NEW.principal_kind='system' AND NEW.basis->>'kind'='automatic'
        AND NEW.settings_snapshot->'serverExecution'->>'kind'='evaluation'
        AND NEW.settings_snapshot->'serverExecution'->>'projectId'=NEW.project_id
        AND NEW.settings_snapshot->'serverExecution'->>'taskId'=NEW.task_id
        AND NEW.settings_snapshot->'serverExecution'->'execution'->>'evaluationBatchItemId'=NEW.settings_snapshot->'serverExecution'->>'id'
        AND EXISTS(SELECT 1 FROM evaluation_launch_batch_items item
          JOIN evaluation_launch_batches batch ON batch.id=item.batch_id
          JOIN evaluation_studies study ON study.id=batch.study_id
          WHERE item.id=NEW.settings_snapshot->'serverExecution'->>'id' AND item.status='launching'
            AND study.id=NEW.settings_snapshot->'serverExecution'->'execution'->>'evaluationStudyId'
            AND study.project_id=NEW.project_id AND study.task_id=NEW.task_id)
    ) IS TRUE THEN
      RAISE EXCEPTION 'Concurrent delivery requires its interactive decision or current controlled evaluation source'
        USING ERRCODE='23514',CONSTRAINT='task_launch_concurrent_authority';
    END IF;
    IF NEW.preparation_identity IS NOT NULL OR NEW.preparation_phase IS NOT NULL OR NEW.cleanup_state IS NOT NULL THEN
      RAISE EXCEPTION 'A new launch cannot fabricate preparation progress'
        USING ERRCODE='23514',CONSTRAINT='task_launch_preparation_initial';
    END IF;
    RETURN NEW;
  END IF;
  IF OLD.preparation_identity IS NOT NULL AND OLD.preparation_identity IS DISTINCT FROM NEW.preparation_identity THEN
    RAISE EXCEPTION 'Launch preparation identity is immutable'
      USING ERRCODE='23514',CONSTRAINT='task_launch_preparation_immutable';
  END IF;
  IF OLD.preparation_identity IS NULL AND NEW.preparation_identity IS NOT NULL THEN
    IF NEW.state<>'preparing' OR NEW.run_id IS NOT NULL OR NEW.preparation_phase<>'reserved'
      OR NEW.lease_expires_at<=clock_timestamp() THEN
      RAISE EXCEPTION 'Preparation allocation requires a current unbound worker claim'
        USING ERRCODE='23514',CONSTRAINT='task_launch_preparation_owner';
    END IF;
  ELSIF OLD.preparation_phase IS DISTINCT FROM NEW.preparation_phase THEN
    IF OLD.state<>'preparing' OR OLD.lease_expires_at<=clock_timestamp()
      OR OLD.lease_token IS DISTINCT FROM NEW.lease_token AND NEW.state='preparing'
      OR (array_position(phases,NEW.preparation_phase)<>array_position(phases,OLD.preparation_phase)+1
        AND NOT (NEW.preparation_identity->'version'='2'::jsonb AND NEW.preparation_identity->>'kind'='agent' AND OLD.preparation_phase='reserved' AND NEW.preparation_phase='run_bound')
        AND NOT (
          OLD.preparation_phase='reserved' AND NEW.preparation_phase='run_bound'
          AND EXISTS (
            SELECT 1
            FROM workspaces workspace
            JOIN execution_commands command ON command.target_session_id = workspace.id
              AND command.run_id = workspace.run_id
              AND command.execution_host_id = workspace.execution_host_id
              AND command.execution_assignment_id = workspace.preparation_assignment_id
            WHERE workspace.run_id = NEW.run_id
              AND workspace.project_id = NEW.project_id
              AND workspace.ownership_kind = 'host_owned'
              AND workspace.execution_workspace_id IS NULL
              AND workspace.workspace_input_digest = NEW.input_digest
              AND workspace.base_commit IS NOT DISTINCT FROM (NEW.preparation_identity->>'baseCommit')
              AND command.kind = 'workspace.prepare'
              AND command.state = 'queued'
          )
        ))
      OR NEW.preparation_phase='run_bound' AND (NEW.state<>'run_bound' OR NEW.run_id IS DISTINCT FROM NEW.preparation_identity->>'runId') THEN
      RAISE EXCEPTION 'Preparation publication requires its current owner and next phase'
        USING ERRCODE='23514',CONSTRAINT='task_launch_preparation_owner';
    END IF;
  END IF;
  IF OLD.cleanup_state='removed' AND NEW.cleanup_state IS DISTINCT FROM OLD.cleanup_state
    OR OLD.cleanup_state IN ('pending','retained') AND NEW.cleanup_state IS NULL
    OR NEW.cleanup_state IS NOT NULL AND NEW.state NOT IN ('held','failed','cancelled','settled') THEN
    RAISE EXCEPTION 'Launch cleanup requires closed execution authority and cannot discard ownership or undo removal'
      USING ERRCODE='23514',CONSTRAINT='task_launch_preparation_cleanup';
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
CREATE OR REPLACE FUNCTION public.guard_stage_d_launch_envelope()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
DECLARE
  envelope task_launch_requests%ROWTYPE;
  project_requires_placement boolean;
BEGIN
  IF TG_OP = 'INSERT' AND current_setting('maister.stage_d_placement_writer', true) IS DISTINCT FROM 'v1' THEN
    SELECT p.execution_host_auto_placement OR h.kind = 'outbound'
      INTO project_requires_placement
      FROM projects p
      LEFT JOIN execution_hosts h ON h.id = p.default_execution_host_id
      WHERE p.id = NEW.project_id
      FOR SHARE OF p;
    IF project_requires_placement THEN
      RAISE EXCEPTION 'Current project policy requires a Stage D launch writer'
        USING ERRCODE = '23514', CONSTRAINT = 'stage_d_launch_policy_writer';
    END IF;
  END IF;

  SELECT * INTO envelope FROM task_launch_requests WHERE id = NEW.id FOR UPDATE;
  IF FOUND THEN
    IF ROW(envelope.task_id, envelope.project_id, envelope.principal_kind, envelope.principal_id,
           envelope.operation, envelope.request_key, envelope.payload_digest, envelope.reservation_lane,
           envelope.execution_witness)
       IS DISTINCT FROM
       ROW(NEW.task_id, NEW.project_id, NEW.principal_kind, NEW.principal_id,
           NEW.operation, NEW.request_key, NEW.payload_digest, NEW.reservation_lane,
           NEW.execution_witness) THEN
      RAISE EXCEPTION 'Task launch identity differs from its request envelope'
        USING ERRCODE = '23514', CONSTRAINT = 'task_launch_request_identity';
    END IF;
    IF envelope.policy_version = 2
       AND current_setting('maister.stage_d_placement_writer', true) IS DISTINCT FROM 'v1'
       AND NOT (
         TG_OP = 'UPDATE'
         AND pg_trigger_depth() > 1
         AND NEW.state = 'settled'
         AND OLD.state IN ('run_bound', 'held', 'queued', 'preparing')
         AND current_setting('maister.stage_d_terminal_settlement', true) = NEW.id
       ) THEN
      RAISE EXCEPTION 'A Stage D writer is required for this launch request'
        USING ERRCODE = '23514', CONSTRAINT = 'stage_d_placement_writer';
    END IF;
    IF TG_OP = 'INSERT' AND envelope.state <> 'accepted' THEN
      RAISE EXCEPTION 'Accept the request envelope before inserting its immutable intent'
        USING ERRCODE = '23514', CONSTRAINT = 'task_launch_request_state';
    END IF;
  ELSE
    INSERT INTO task_launch_requests (
      id, project_id, task_id, principal_kind, principal_id, operation, request_key,
      payload_digest, state, reservation_lane, state_version, policy_version, requested_at,
      execution_witness
    ) VALUES (
      NEW.id, NEW.project_id, NEW.task_id, NEW.principal_kind, NEW.principal_id, NEW.operation, NEW.request_key,
      NEW.payload_digest, 'accepted', NEW.reservation_lane, NEW.state_version, 1, NEW.accepted_at,
      NEW.execution_witness
    ) ON CONFLICT (id) DO NOTHING;
  END IF;
  RETURN NEW;
END;
$function$;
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
        OLD.reservation_lane,OLD.replaces_intent_id,OLD.source_run_id,OLD.accepted_at)
      IS DISTINCT FROM ROW(NEW.id,NEW.schema_version,NEW.project_id,NEW.task_id,NEW.principal_kind,NEW.principal_id,NEW.actor_user_id,
        NEW.launch_source,NEW.operation,NEW.request_key,NEW.payload_digest,NEW.task_revision,NEW.input_revision,
        NEW.input_digest,NEW.input_snapshot,NEW.settings_digest,NEW.settings_snapshot,NEW.basis,NEW.execution_witness,
        NEW.reservation_lane,NEW.replaces_intent_id,NEW.source_run_id,NEW.accepted_at)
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
        AND NEW.reason='launch_capacity_wait' AND OLD.dispatch_committed_at IS NULL AND NEW.run_id=OLD.run_id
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
CREATE OR REPLACE FUNCTION public.guard_run_task_launch_binding()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
DECLARE intent task_launch_intents%ROWTYPE;
BEGIN
  IF TG_OP='UPDATE' AND OLD.task_launch_intent_id IS DISTINCT FROM NEW.task_launch_intent_id THEN
    RAISE EXCEPTION 'Run launch authority is write-once'
      USING ERRCODE='23514',CONSTRAINT='runs_task_launch_binding_immutable';
  END IF;
  IF NEW.task_launch_intent_id IS NULL THEN RETURN NEW; END IF;
  PERFORM public.assert_direct_task_assignment_writer();
  SELECT * INTO intent FROM task_launch_intents WHERE id=NEW.task_launch_intent_id FOR SHARE;
  IF current_setting('maister.task_launch_writer',true) IS DISTINCT FROM 'v3' OR NOT FOUND
    OR intent.project_id IS DISTINCT FROM NEW.project_id OR intent.task_id IS DISTINCT FROM NEW.task_id
    OR intent.input_snapshot->'version' IS DISTINCT FROM '2'::jsonb
    OR intent.settings_snapshot->'version' IS DISTINCT FROM '2'::jsonb
    OR NEW.resolved_capability_set IS DISTINCT FROM nullif(intent.settings_snapshot->'resolvedCapabilitySet','null'::jsonb)
    OR intent.state<>'preparing' OR intent.lease_expires_at<=clock_timestamp()
    OR NEW.task_admission_snapshot->>'intentId' IS DISTINCT FROM intent.id
    OR NEW.task_admission_snapshot->>'basis' IS DISTINCT FROM intent.basis->>'kind'
    OR NEW.task_admission_snapshot->'inputRevision' IS DISTINCT FROM to_jsonb(intent.input_revision)
    OR NEW.task_admission_snapshot->>'evidenceSha' IS DISTINCT FROM (CASE WHEN intent.basis->>'kind'='automatic' THEN intent.basis->>'evidenceSha' ELSE intent.settings_snapshot->>'baseCommit' END)
    OR NEW.task_admission_snapshot->>'evidenceTarget' IS DISTINCT FROM (CASE WHEN intent.basis->>'kind'='automatic' THEN intent.basis->>'evidenceTarget' ELSE intent.settings_snapshot->>'baseBranch' END)
    OR intent.original_run_id IS NOT NULL AND intent.original_run_id<>NEW.id
    OR NEW.execution_witness IS DISTINCT FROM intent.execution_witness THEN
    RAISE EXCEPTION 'Run requires its claimed matching launch intent'
      USING ERRCODE='23514',CONSTRAINT='runs_task_launch_binding_required';
  END IF;
  IF NEW.execution_witness IS NOT NULL THEN
    IF NEW.execution_role IS DISTINCT FROM NEW.execution_witness->>'role' THEN
      RAISE EXCEPTION 'Run execution role must match its frozen execution witness'
        USING ERRCODE='23514',CONSTRAINT='runs_task_launch_binding_required';
    END IF;
    IF NEW.execution_role = 'primary' THEN
      IF intent.preparation_identity IS NULL
        OR intent.preparation_identity->>'runId' IS DISTINCT FROM NEW.id
        OR (intent.preparation_identity->>'taskAttemptNumber')::integer IS DISTINCT FROM NEW.primary_attempt_number THEN
        RAISE EXCEPTION 'Primary run attempt number and ID must match its claimed preparation allocation'
          USING ERRCODE='23514',CONSTRAINT='runs_task_launch_binding_required';
      END IF;
      IF NEW.run_kind = 'agent' AND NOT EXISTS (
        SELECT 1 FROM agent_project_links l
        WHERE l.id = NEW.execution_witness->>'attachmentId'
          AND l.project_id = NEW.project_id
          AND l.agent_id = NEW.agent_id
      ) THEN
        RAISE EXCEPTION 'Primary agent run must bind a matching same-project attachment'
          USING ERRCODE='23514',CONSTRAINT='runs_task_launch_binding_required';
      END IF;
    END IF;
  END IF;
  IF intent.basis->>'kind'='automatic' AND (
    NEW.task_admission_snapshot->>'qualificationId' IS DISTINCT FROM intent.basis->>'qualificationId'
    OR NEW.task_admission_snapshot->'qualificationRevision' IS DISTINCT FROM intent.basis->'qualificationRevision'
    OR NOT EXISTS(SELECT 1 FROM tasks WHERE id=NEW.task_id AND current_qualification_id=intent.basis->>'qualificationId'
      AND to_jsonb(current_qualification_revision)=intent.basis->'qualificationRevision' AND qualification_input_revision=intent.input_revision)
  ) OR intent.basis->>'kind'='execution_child' AND NEW.task_admission_snapshot->'parent' IS DISTINCT FROM intent.basis->'parent' THEN
    RAISE EXCEPTION 'Run admission differs from its accepted qualification or parent'
      USING ERRCODE='23514',CONSTRAINT='runs_task_launch_basis_required';
  END IF;
  IF NEW.run_kind IS DISTINCT FROM intent.settings_snapshot->>'kind'
    OR NEW.agent_kind='operational' OR NEW.execution_policy IS DISTINCT FROM intent.settings_snapshot->'executionPolicy'
    OR (NEW.run_kind='flow' AND (NEW.flow_id IS DISTINCT FROM intent.settings_snapshot->>'flowId'
      OR NEW.flow_revision_id IS DISTINCT FROM intent.settings_snapshot->>'flowRevisionId'))
    OR (NEW.run_kind='agent' AND (NEW.agent_workspace IS DISTINCT FROM intent.settings_snapshot->>'workspace' OR NEW.agent_id IS DISTINCT FROM intent.settings_snapshot->>'agentId'
      OR NEW.agent_activity_snapshot->>'definitionSha256' IS DISTINCT FROM intent.settings_snapshot->>'definitionSha256')) THEN
    RAISE EXCEPTION 'Run target and execution policy must match the frozen launch settings'
      USING ERRCODE='23514',CONSTRAINT='runs_task_launch_settings_required';
  END IF;
  RETURN NEW;
END $function$;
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
DROP TRIGGER IF EXISTS attention_tasks_change_wake ON public.tasks;
--> statement-breakpoint
CREATE TRIGGER attention_tasks_change_wake
  AFTER UPDATE OF project_id, status, triage_status, flow_id, assigned_agent_link_id, target_revision ON public.tasks
  FOR EACH ROW
  WHEN (
    (old.project_id IS DISTINCT FROM new.project_id)
    OR (old.status IS DISTINCT FROM new.status)
    OR (old.triage_status IS DISTINCT FROM new.triage_status)
    OR (old.flow_id IS DISTINCT FROM new.flow_id)
    OR (old.assigned_agent_link_id IS DISTINCT FROM new.assigned_agent_link_id)
    OR (old.target_revision IS DISTINCT FROM new.target_revision)
  )
  EXECUTE FUNCTION public.notify_attention_wake('project');
--> statement-breakpoint
DROP TRIGGER IF EXISTS attention_agent_project_link_review_wake ON public.agent_project_links;
--> statement-breakpoint
CREATE TRIGGER attention_agent_project_link_review_wake
  AFTER UPDATE OF enabled, memory_enabled, task_participation, runner_override_id ON public.agent_project_links
  FOR EACH ROW
  WHEN (
    (old.enabled IS DISTINCT FROM new.enabled)
    OR (old.memory_enabled IS DISTINCT FROM new.memory_enabled)
    OR (old.task_participation IS DISTINCT FROM new.task_participation)
    OR (old.runner_override_id IS DISTINCT FROM new.runner_override_id)
  )
  EXECUTE FUNCTION public.notify_attention_wake('project');
