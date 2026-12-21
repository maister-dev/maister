CREATE TABLE "operational_integrity_observations" (
	"id" text PRIMARY KEY NOT NULL,
	"run_id" text NOT NULL,
	"resource_id" text NOT NULL,
	"command_id" text NOT NULL,
	"execution_host_id" text NOT NULL,
	"host_store_id" text NOT NULL,
	"boot_id" text NOT NULL,
	"assignment_id" text NOT NULL,
	"assignment_epoch" integer NOT NULL,
	"retained_claim_id" text,
	"stage" text NOT NULL,
	"verify_phase" text,
	"attempt" integer NOT NULL,
	"prior_generation" integer,
	"generation" integer NOT NULL,
	"baseline_digest" text NOT NULL,
	"materialization_digest" text,
	"context_vector_digest" text,
	"limits_snapshot" jsonb NOT NULL,
	"limits_digest" text NOT NULL,
	"verdict" text NOT NULL,
	"reason_codes" text[] DEFAULT '{}'::text[] NOT NULL,
	"integrity_limit" jsonb,
	"counters" jsonb NOT NULL,
	"receipt_digest" text NOT NULL,
	"outbox_sequence" bigint NOT NULL,
	"observed_at" timestamp with time zone NOT NULL,
	CONSTRAINT "operational_integrity_observations_resource_stage_attempt_uq" UNIQUE NULLS NOT DISTINCT("resource_id","stage","verify_phase","attempt"),
	CONSTRAINT "operational_integrity_observations_shape_check" CHECK ((length("operational_integrity_observations"."host_store_id") BETWEEN 1 AND 128 AND length("operational_integrity_observations"."boot_id") BETWEEN 1 AND 128 AND "operational_integrity_observations"."assignment_epoch" >= 1 AND ("operational_integrity_observations"."retained_claim_id" IS NULL OR length("operational_integrity_observations"."retained_claim_id") BETWEEN 1 AND 128) AND "operational_integrity_observations"."stage" IN ('capture', 'advance', 'verify') AND (("operational_integrity_observations"."stage" = 'verify' AND "operational_integrity_observations"."verify_phase" IN ('pre_create', 'pre_prompt', 'post_checkpoint', 'pre_resume', 'terminal', 'cleanup')) OR ("operational_integrity_observations"."stage" <> 'verify' AND "operational_integrity_observations"."verify_phase" IS NULL)) AND "operational_integrity_observations"."attempt" >= 1 AND (("operational_integrity_observations"."stage" = 'capture' AND "operational_integrity_observations"."prior_generation" IS NULL AND "operational_integrity_observations"."generation" = 0) OR ("operational_integrity_observations"."stage" = 'advance' AND "operational_integrity_observations"."prior_generation" IS NOT NULL AND "operational_integrity_observations"."prior_generation" >= 0 AND (("operational_integrity_observations"."verdict" = 'clean' AND "operational_integrity_observations"."generation" = "operational_integrity_observations"."prior_generation" + 1) OR ("operational_integrity_observations"."verdict" IN ('changed', 'indeterminate') AND "operational_integrity_observations"."generation" = "operational_integrity_observations"."prior_generation"))) OR ("operational_integrity_observations"."stage" = 'verify' AND "operational_integrity_observations"."prior_generation" IS NULL AND "operational_integrity_observations"."generation" >= 0)) AND "operational_integrity_observations"."baseline_digest" ~ '^[0-9a-f]{64}$' AND ("operational_integrity_observations"."materialization_digest" IS NULL OR "operational_integrity_observations"."materialization_digest" ~ '^[0-9a-f]{64}$') AND ("operational_integrity_observations"."context_vector_digest" IS NULL OR "operational_integrity_observations"."context_vector_digest" ~ '^[0-9a-f]{64}$') AND jsonb_typeof("operational_integrity_observations"."limits_snapshot") = 'object' AND "operational_integrity_observations"."limits_digest" ~ '^[0-9a-f]{64}$' AND "operational_integrity_observations"."verdict" IN ('clean', 'changed', 'indeterminate') AND ("operational_integrity_observations"."integrity_limit" IS NULL OR jsonb_typeof("operational_integrity_observations"."integrity_limit") = 'object') AND jsonb_typeof("operational_integrity_observations"."counters") = 'object' AND "operational_integrity_observations"."receipt_digest" ~ '^[0-9a-f]{64}$' AND "operational_integrity_observations"."outbox_sequence" >= 0) IS TRUE)
);
--> statement-breakpoint
CREATE TABLE "operational_workspace_resources" (
	"id" text PRIMARY KEY NOT NULL,
	"run_id" text NOT NULL,
	"owner_kind" text NOT NULL,
	"project_id" text,
	"company_id" text,
	"role" text NOT NULL,
	"ordinal" integer NOT NULL,
	"workspace_id" text NOT NULL,
	"execution_host_id" text NOT NULL,
	"host_store_id" text NOT NULL,
	"execution_workspace_id" text,
	"workspace_generation" integer NOT NULL,
	"resource_kind" text NOT NULL,
	"context_project_id" text,
	"context_slug" text,
	"owned_branch_ref" text,
	"pinned_commit" text,
	"context_vector_digest" text,
	"removed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "operational_workspace_resources_owner_check" CHECK ((("operational_workspace_resources"."owner_kind" = 'project' AND "operational_workspace_resources"."project_id" IS NOT NULL AND "operational_workspace_resources"."company_id" IS NULL) OR ("operational_workspace_resources"."owner_kind" = 'company' AND "operational_workspace_resources"."company_id" IS NOT NULL AND "operational_workspace_resources"."project_id" IS NULL)) IS TRUE),
	CONSTRAINT "operational_workspace_resources_role_check" CHECK ((("operational_workspace_resources"."role" = 'primary' AND "operational_workspace_resources"."ordinal" = 0 AND "operational_workspace_resources"."context_project_id" IS NULL AND "operational_workspace_resources"."context_slug" IS NULL) OR ("operational_workspace_resources"."role" = 'context' AND "operational_workspace_resources"."ordinal" >= 0 AND "operational_workspace_resources"."context_project_id" IS NOT NULL AND length("operational_workspace_resources"."context_slug") BETWEEN 1 AND 128)) IS TRUE),
	CONSTRAINT "operational_workspace_resources_shape_check" CHECK ((length("operational_workspace_resources"."host_store_id") BETWEEN 1 AND 128 AND ("operational_workspace_resources"."execution_workspace_id" IS NULL OR "operational_workspace_resources"."execution_workspace_id" ~ '^ws_[0-9a-f]{32}$') AND "operational_workspace_resources"."workspace_generation" >= 1 AND "operational_workspace_resources"."resource_kind" IN ('worktree', 'ephemeral_checkout', 'plain_directory') AND ("operational_workspace_resources"."owned_branch_ref" IS NULL OR "operational_workspace_resources"."owned_branch_ref" ~ '^refs/heads/maister-op/[A-Za-z0-9._-]{1,128}$') AND ("operational_workspace_resources"."pinned_commit" IS NULL OR "operational_workspace_resources"."pinned_commit" ~ '^([0-9a-f]{40}|[0-9a-f]{64})$') AND ("operational_workspace_resources"."context_vector_digest" IS NULL OR "operational_workspace_resources"."context_vector_digest" ~ '^[0-9a-f]{64}$')) IS TRUE)
);
--> statement-breakpoint
SET CONSTRAINTS ALL IMMEDIATE;--> statement-breakpoint
ALTER TABLE "execution_commands" DROP CONSTRAINT "execution_commands_kind_check";--> statement-breakpoint
ALTER TABLE "runs" DROP CONSTRAINT "runs_operational_baseline_check";--> statement-breakpoint
ALTER TABLE "operational_integrity_observations" ADD CONSTRAINT "operational_integrity_observations_run_id_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."runs"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "operational_integrity_observations" ADD CONSTRAINT "operational_integrity_observations_resource_id_operational_workspace_resources_id_fk" FOREIGN KEY ("resource_id") REFERENCES "public"."operational_workspace_resources"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "operational_integrity_observations" ADD CONSTRAINT "operational_integrity_observations_command_id_execution_commands_id_fk" FOREIGN KEY ("command_id") REFERENCES "public"."execution_commands"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "operational_integrity_observations" ADD CONSTRAINT "operational_integrity_observations_execution_host_id_execution_hosts_id_fk" FOREIGN KEY ("execution_host_id") REFERENCES "public"."execution_hosts"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "operational_integrity_observations" ADD CONSTRAINT "operational_integrity_observations_assignment_id_execution_assignments_id_fk" FOREIGN KEY ("assignment_id") REFERENCES "public"."execution_assignments"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "operational_workspace_resources" ADD CONSTRAINT "operational_workspace_resources_run_id_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."runs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "operational_workspace_resources" ADD CONSTRAINT "operational_workspace_resources_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "operational_workspace_resources" ADD CONSTRAINT "operational_workspace_resources_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "operational_workspace_resources" ADD CONSTRAINT "operational_workspace_resources_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "operational_workspace_resources" ADD CONSTRAINT "operational_workspace_resources_execution_host_id_execution_hosts_id_fk" FOREIGN KEY ("execution_host_id") REFERENCES "public"."execution_hosts"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "operational_workspace_resources" ADD CONSTRAINT "operational_workspace_resources_context_project_id_projects_id_fk" FOREIGN KEY ("context_project_id") REFERENCES "public"."projects"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "operational_integrity_observations_command_uq" ON "operational_integrity_observations" USING btree ("command_id");--> statement-breakpoint
CREATE UNIQUE INDEX "operational_integrity_observations_clean_gen_uq" ON "operational_integrity_observations" USING btree ("resource_id","generation") WHERE "operational_integrity_observations"."stage" IN ('capture', 'advance') AND "operational_integrity_observations"."verdict" = 'clean';--> statement-breakpoint
CREATE INDEX "operational_integrity_observations_run_observed_idx" ON "operational_integrity_observations" USING btree ("run_id","observed_at");--> statement-breakpoint
CREATE INDEX "operational_integrity_observations_host_idx" ON "operational_integrity_observations" USING btree ("execution_host_id");--> statement-breakpoint
CREATE INDEX "operational_integrity_observations_assignment_idx" ON "operational_integrity_observations" USING btree ("assignment_id");--> statement-breakpoint
CREATE UNIQUE INDEX "operational_workspace_resources_run_role_ordinal_uq" ON "operational_workspace_resources" USING btree ("run_id","role","ordinal");--> statement-breakpoint
CREATE INDEX "operational_workspace_resources_workspace_role_idx" ON "operational_workspace_resources" USING btree ("workspace_id","role");--> statement-breakpoint
CREATE INDEX "operational_workspace_resources_host_idx" ON "operational_workspace_resources" USING btree ("execution_host_id");--> statement-breakpoint
ALTER TABLE "execution_commands" ADD CONSTRAINT "execution_commands_kind_check" CHECK ("execution_commands"."kind" in ('workspace.adopt', 'workspace.prepare', 'workspace.materialize', 'workspace.integrity.capture', 'workspace.integrity.advance', 'workspace.integrity.verify', 'workspace.run', 'workspace.cancel', 'workspace.checkpoint', 'workspace.restore', 'workspace.sync', 'workspace.publish', 'workspace.preserve', 'workspace.release', 'workspace.observe_head', 'workspace.publication', 'session.create', 'session.prompt', 'session.input', 'session.steer', 'session.cancel', 'session.checkpoint', 'session.delete', 'runtime_object.reserve', 'runtime_object.upload', 'runtime_object.delete', 'mcp.prepare', 'stand.dispatch')) NOT VALID;--> statement-breakpoint
ALTER TABLE "execution_commands" VALIDATE CONSTRAINT "execution_commands_kind_check";--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.operational_host_baseline_v3_valid(witness jsonb)
 RETURNS boolean
 LANGUAGE sql
 IMMUTABLE
AS $function$
  SELECT (
    jsonb_typeof(witness) = 'object'
    AND witness->'version' = '3'::jsonb
    AND witness ?& ARRAY[
      'version','generation','resourceKind','capturedAt','head','branch',
      'observationId','baselineDigest','sourceDigest','sourceEntryCount',
      'materializationDigest','contextVectorDigest','owner',
      'gitIdentity','indexDigest','indexContentDigest','historyDigest',
      'gitConfigDigest','worktreeConfigDigest','refs'
    ]
    AND (witness - ARRAY[
      'version','generation','resourceKind','capturedAt','head','branch',
      'observationId','baselineDigest','sourceDigest','sourceEntryCount',
      'materializationDigest','contextVectorDigest','owner',
      'gitIdentity','indexDigest','indexContentDigest','historyDigest',
      'gitConfigDigest','worktreeConfigDigest','refs'
    ]) = '{}'::jsonb
    AND jsonb_typeof(witness->'generation') = 'number'
    AND witness->>'generation' ~ '^[0-9]{1,9}$'
    AND witness->>'resourceKind' IN ('worktree','ephemeral_checkout','plain_directory')
    AND pg_input_is_valid(witness->>'capturedAt', 'timestamp with time zone')
    AND jsonb_typeof(witness->'observationId') = 'string'
    AND length(witness->>'observationId') BETWEEN 1 AND 128
    AND witness->>'baselineDigest' ~ '^[a-f0-9]{64}$'
    AND witness->>'sourceDigest' ~ '^[a-f0-9]{64}$'
    AND jsonb_typeof(witness->'sourceEntryCount') = 'number'
    AND witness->>'sourceEntryCount' ~ '^[0-9]{1,9}$'
    AND (witness->'materializationDigest' = 'null'::jsonb
      OR witness->>'materializationDigest' ~ '^[a-f0-9]{64}$')
    AND (witness->'contextVectorDigest' = 'null'::jsonb
      OR witness->>'contextVectorDigest' ~ '^[a-f0-9]{64}$')
    AND jsonb_typeof(witness->'owner') = 'object'
    AND (witness->'owner') ?& ARRAY[
      'kind','executionHostId','hostStoreId','scopeKind','scopeId',
      'resourceId','workspaceId','workspaceHandle','workspaceGeneration'
    ]
    AND ((witness->'owner') - ARRAY[
      'kind','executionHostId','hostStoreId','scopeKind','scopeId',
      'resourceId','workspaceId','workspaceHandle','workspaceGeneration'
    ]) = '{}'::jsonb
    AND witness->'owner'->>'kind' = 'execution_host'
    AND length(witness->'owner'->>'executionHostId') BETWEEN 1 AND 128
    AND length(witness->'owner'->>'hostStoreId') BETWEEN 1 AND 128
    AND witness->'owner'->>'scopeKind' IN ('project','company')
    AND length(witness->'owner'->>'scopeId') BETWEEN 1 AND 128
    AND length(witness->'owner'->>'resourceId') BETWEEN 1 AND 128
    AND length(witness->'owner'->>'workspaceId') BETWEEN 1 AND 128
    AND witness->'owner'->>'workspaceHandle' ~ '^ws_[0-9a-f]{32}$'
    AND jsonb_typeof(witness->'owner'->'workspaceGeneration') = 'number'
    AND witness->'owner'->>'workspaceGeneration' ~ '^[1-9][0-9]{0,8}$'
    AND jsonb_typeof(witness->'refs') = 'object'
    AND CASE WHEN witness->>'resourceKind' = 'plain_directory' THEN (
      witness->'head' = 'null'::jsonb
      AND witness->'branch' = 'null'::jsonb
      AND witness->'gitIdentity' = 'null'::jsonb
      AND witness->'indexDigest' = 'null'::jsonb
      AND witness->'indexContentDigest' = 'null'::jsonb
      AND witness->'historyDigest' = 'null'::jsonb
      AND witness->'gitConfigDigest' = 'null'::jsonb
      AND witness->'worktreeConfigDigest' = 'null'::jsonb
      AND witness->'refs' = '{}'::jsonb
    ) ELSE (
      witness->>'head' ~ '^([a-f0-9]{40}|[a-f0-9]{64})$'
      AND (witness->'branch' = 'null'::jsonb
        OR (jsonb_typeof(witness->'branch') = 'string' AND length(witness->>'branch') BETWEEN 1 AND 256))
      AND witness->>'gitIdentity' ~ '^[a-f0-9]{64}$'
      AND witness->>'indexDigest' ~ '^[a-f0-9]{64}$'
      AND witness->>'indexContentDigest' ~ '^[a-f0-9]{64}$'
      AND witness->>'historyDigest' ~ '^[a-f0-9]{64}$'
      AND witness->>'gitConfigDigest' ~ '^[a-f0-9]{64}$'
      AND (witness->'worktreeConfigDigest' = 'null'::jsonb
        OR witness->>'worktreeConfigDigest' ~ '^[a-f0-9]{64}$')
      AND (
        SELECT coalesce(bool_and((
          length(entry.key) BETWEEN 1 AND 256
          AND entry.value ~ '^([a-f0-9]{40}|[a-f0-9]{64})$'
        ) IS TRUE), true)
        FROM jsonb_each_text(witness->'refs') AS entry(key, value)
      )
    ) END
  ) IS TRUE
$function$;--> statement-breakpoint
ALTER TABLE "runs" ADD CONSTRAINT "runs_operational_baseline_check" CHECK ("runs"."operational_integrity_baseline" IS NULL OR (("runs"."agent_kind" = 'operational' OR ("runs"."run_kind"='agent' AND "runs"."agent_kind"='code_delivery' AND "runs"."task_launch_intent_id" IS NOT NULL) OR ("runs"."run_kind"='flow' AND "runs"."company_id" IS NOT NULL AND "runs"."project_id" IS NULL AND "runs"."agent_kind" IS NULL AND "runs"."agent_workspace"='none')) AND jsonb_typeof("runs"."operational_integrity_baseline") = 'object' AND (
        (
          (
            ("runs"."operational_integrity_baseline"->'version' = '1'::jsonb AND
              ("runs"."agent_kind" = 'operational' OR NOT jsonb_path_exists("runs"."operational_integrity_baseline", '$.contextMounts[*].baseline ? (@.version == 2)')))
            OR ("runs"."agent_kind" = 'operational' AND operational_ephemeral_baseline_v2_valid("runs"."operational_integrity_baseline"))
          )
          AND NOT jsonb_path_exists("runs"."operational_integrity_baseline", '$.contextMounts[*].baseline ? (@.version != 1 && @.version != 2)')
          AND operational_nested_baselines_valid("runs"."operational_integrity_baseline"->'contextMounts')
          AND jsonb_typeof("runs"."operational_integrity_baseline"->'generation') = 'number'
          AND jsonb_typeof("runs"."operational_integrity_baseline"->'source') = 'array'
          AND jsonb_typeof("runs"."operational_integrity_baseline"->'platform') = 'array'
        )
        OR (
          ("runs"."agent_kind" = 'operational' OR ("runs"."run_kind"='flow' AND "runs"."company_id" IS NOT NULL AND "runs"."project_id" IS NULL AND "runs"."agent_kind" IS NULL AND "runs"."agent_workspace"='none'))
          AND operational_host_baseline_v3_valid("runs"."operational_integrity_baseline")
        )
      ) AND pg_column_size("runs"."operational_integrity_baseline") <= 16777216) IS TRUE) NOT VALID;--> statement-breakpoint
ALTER TABLE "runs" VALIDATE CONSTRAINT "runs_operational_baseline_check";--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.guard_operational_integrity_observation_immutable()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF current_setting('maister.remote_operational_writer', true) IS DISTINCT FROM 'v1' THEN
      RAISE EXCEPTION 'Remote operational writer capability v1 is required'
        USING ERRCODE = '23514', CONSTRAINT = 'remote_operational_writer_required';
    END IF;
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'Operational integrity observations are append-only'
    USING ERRCODE = '23514', CONSTRAINT = 'operational_integrity_observations_immutable';
END $function$;--> statement-breakpoint
CREATE TRIGGER operational_integrity_observations_immutable_guard
  BEFORE INSERT OR UPDATE OR DELETE ON public.operational_integrity_observations
  FOR EACH ROW EXECUTE FUNCTION guard_operational_integrity_observation_immutable();--> statement-breakpoint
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
  ) AND
    ROW(OLD.id, OLD.kind, OLD.created_at, OLD.run_id, OLD.execution_host_id, OLD.execution_assignment_id,
      OLD.assignment_epoch, OLD.target_session_id, OLD.payload) IS DISTINCT FROM
    ROW(NEW.id, NEW.kind, NEW.created_at, NEW.run_id, NEW.execution_host_id, NEW.execution_assignment_id,
      NEW.assignment_epoch, NEW.target_session_id, NEW.payload) THEN
    RAISE EXCEPTION 'Workspace preparation command inputs are immutable'
      USING ERRCODE = '23514', CONSTRAINT = 'workspace_prepare_command_immutable';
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
END $function$;--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.guard_addressed_stop_owner()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.addressed_stop_requested_at IS NOT NULL THEN
      RAISE EXCEPTION 'An assignment must exist before Stop can claim it'
        USING ERRCODE = '23514', CONSTRAINT = 'addressed_stop_workspace_owner_required';
    END IF;
    RETURN NEW;
  END IF;
  IF OLD.addressed_stop_requested_at IS NOT NULL THEN
    IF NEW.addressed_stop_requested_at IS DISTINCT FROM OLD.addressed_stop_requested_at
       OR NEW.addressed_stop_requested_by IS DISTINCT FROM OLD.addressed_stop_requested_by THEN
      RAISE EXCEPTION 'Addressed Stop identity is immutable'
        USING ERRCODE = '23514', CONSTRAINT = 'addressed_stop_immutable';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.addressed_stop_requested_at IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM runs run JOIN workspaces workspace ON workspace.run_id = run.id
    JOIN execution_assignments preparation ON preparation.id=workspace.preparation_assignment_id
    WHERE run.id = NEW.run_id AND run.project_id IS NOT NULL AND run.company_id IS NULL
      AND (run.run_kind IN ('flow','scratch') OR (run.run_kind='agent' AND run.agent_kind IN ('code_delivery','operational')))
      AND run.status IN ('Pending', 'Running', 'NeedsInput', 'NeedsInputIdle', 'WaitingOnChildren',
        'Waiting', 'HumanWorking', 'Review', 'Crashed') AND run.execution_assignment_id = NEW.id
      AND NEW.state = 'active' AND workspace.ownership_kind = 'host_owned' AND workspace.removed_at IS NULL
      AND workspace.execution_host_id = NEW.execution_host_id
      AND preparation.run_id = NEW.run_id AND preparation.execution_host_id = NEW.execution_host_id
      AND ((NEW.execution_workspace_id IS NULL AND preparation.id = NEW.id
          AND workspace.execution_workspace_id IS NULL AND run.status='Pending')
        OR (NEW.execution_workspace_id IS NOT NULL
          AND preparation.execution_workspace_id = NEW.execution_workspace_id
          AND (workspace.execution_workspace_id = NEW.execution_workspace_id
            OR (workspace.root_workspace_id IS NOT NULL AND EXISTS (
              SELECT 1 FROM execution_commands command
              WHERE command.execution_assignment_id=preparation.id AND command.run_id=run.id
                AND command.execution_host_id=NEW.execution_host_id AND command.target_session_id=workspace.id
                AND command.kind='workspace.prepare' AND command.state='succeeded'
                AND command.result->'workspace'->>'handle'=NEW.execution_workspace_id
                AND command.result->'workspace'->'generation'=to_jsonb(workspace.workspace_generation)
            )))))
      AND (workspace.root_workspace_id IS NULL OR EXISTS (
        SELECT 1 FROM workspaces root JOIN execution_commands command
          ON command.execution_assignment_id=preparation.id AND command.run_id=run.id
          AND command.execution_host_id=NEW.execution_host_id AND command.target_session_id=workspace.id
          AND command.kind='workspace.prepare' AND command.payload->>'mode'='sharedWorktree'
        WHERE root.id=workspace.root_workspace_id AND root.project_id=workspace.project_id
          AND root.execution_host_id=workspace.execution_host_id AND root.removed_at IS NULL
          AND root.execution_workspace_id=command.payload->>'parentHandle'
          AND to_jsonb(root.workspace_generation)=command.payload->'parentGeneration'
      ))
  ) THEN
    RAISE EXCEPTION 'Addressed Stop requires the current project Flow, Scratch or agent workspace owner'
      USING ERRCODE = '23514', CONSTRAINT = 'addressed_stop_workspace_owner_required';
  END IF;
  RETURN NEW;
END $function$;--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.guard_addressed_stop_before_execution()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
DECLARE stop_requested boolean;
DECLARE ancestor_stopped boolean;
BEGIN
  IF NEW.kind NOT IN ('workspace.prepare', 'workspace.materialize', 'workspace.run',
    'workspace.integrity.capture', 'workspace.integrity.advance',
    'session.create', 'session.prompt', 'session.input', 'session.steer',
    'workspace.checkpoint', 'workspace.restore', 'workspace.publication', 'workspace.observe_head',
    'mcp.prepare', 'runtime_object.reserve', 'runtime_object.upload') THEN
    RETURN NEW;
  END IF;
  SELECT addressed_stop_requested_at IS NOT NULL INTO stop_requested
  FROM execution_assignments WHERE id = NEW.execution_assignment_id FOR SHARE;
  WITH RECURSIVE ancestors AS (
      SELECT parent.id,parent.parent_run_id,parent.execution_assignment_id FROM runs child
      JOIN runs parent ON parent.id=child.parent_run_id WHERE child.id=NEW.run_id
      UNION
      SELECT parent.id,parent.parent_run_id,parent.execution_assignment_id
      FROM runs parent JOIN ancestors child ON parent.id=child.parent_run_id
    )
  SELECT bool_or(requested) INTO ancestor_stopped FROM (
    SELECT owner.addressed_stop_requested_at IS NOT NULL AS requested
    FROM ancestors JOIN execution_assignments owner ON owner.id=ancestors.execution_assignment_id
    ORDER BY owner.id FOR SHARE OF owner
  ) locked;
  IF stop_requested OR ancestor_stopped THEN
    RAISE EXCEPTION 'Addressed Stop holds the execution assignment or an ancestor'
      USING ERRCODE = '23514', CONSTRAINT = 'addressed_stop_pending';
  END IF;
  RETURN NEW;
END $function$;--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.check_operational_run_state()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
DECLARE
  receipt jsonb := NEW.operational_terminal;
  cleanup jsonb := NEW.operational_cleanup;
  baseline jsonb := NEW.operational_integrity_baseline;
  is_company_flow boolean := (NEW.run_kind = 'flow' AND NEW.company_id IS NOT NULL);
  baseline_changed boolean := (TG_OP = 'INSERT' OR NEW.operational_integrity_baseline IS DISTINCT FROM OLD.operational_integrity_baseline);
BEGIN
  IF NEW.agent_kind IS DISTINCT FROM 'operational' AND NOT (is_company_flow AND (baseline IS NOT NULL OR cleanup IS NOT NULL)) THEN
    RETURN NEW;
  END IF;
  IF baseline IS NOT NULL THEN
    IF baseline->'version' = '3'::jsonb THEN
      IF NOT operational_host_baseline_v3_valid(baseline) THEN
        RAISE EXCEPTION 'invalid operational V3 integrity baseline' USING ERRCODE='23514', CONSTRAINT='runs_operational_baseline_check';
      END IF;
      IF baseline_changed THEN
        IF current_setting('maister.remote_operational_writer', true) IS DISTINCT FROM 'v1' THEN
          RAISE EXCEPTION 'Remote operational writer capability v1 is required'
            USING ERRCODE = '23514', CONSTRAINT = 'remote_operational_writer_required';
        END IF;
        IF NOT EXISTS (
          SELECT 1 FROM operational_integrity_observations obs
          WHERE obs.id = baseline->>'observationId'
            AND obs.run_id = NEW.id
            AND obs.resource_id = baseline->'owner'->>'resourceId'
            AND obs.verdict = 'clean'
            AND obs.generation = (baseline->>'generation')::integer
            AND obs.baseline_digest = baseline->>'baselineDigest'
            AND obs.materialization_digest IS NOT DISTINCT FROM (baseline->>'materializationDigest')
            AND obs.context_vector_digest IS NOT DISTINCT FROM (baseline->>'contextVectorDigest')
            AND ((obs.generation = 0 AND obs.stage = 'capture') OR (obs.generation > 0 AND obs.stage = 'advance'))
        ) THEN
          RAISE EXCEPTION 'V3 operational baseline requires a matching committed clean observation'
            USING ERRCODE = '23514', CONSTRAINT = 'runs_operational_baseline_immutable';
        END IF;
      END IF;
    ELSIF NOT (
      jsonb_typeof(baseline) = 'object' AND baseline ?& ARRAY['version','generation','resourceKind','capturedAt','head','branch','indexDigest','source','platform'] AND
      baseline->>'generation' ~ '^[0-9]{1,9}$' AND jsonb_typeof(baseline->'generation') = 'number' AND
      baseline->>'resourceKind' IN ('worktree','ephemeral_checkout','plain_directory','shared_repository') AND
      pg_input_is_valid(baseline->>'capturedAt', 'timestamp with time zone')
    ) IS TRUE THEN
      RAISE EXCEPTION 'invalid operational integrity baseline' USING ERRCODE='23514', CONSTRAINT='runs_operational_baseline_check';
    END IF;
  END IF;
  IF NEW.agent_kind = 'operational' AND receipt IS NOT NULL THEN
    IF NOT (receipt ?& ARRAY['version','status','cause','effectiveOutcome','successful','validation','integrity','baselineGeneration','resultRevision','reasonCodes','evidenceIds'] AND
      length(receipt->>'cause') BETWEEN 1 AND 256 AND
      (receipt->'resultRevision' = 'null'::jsonb OR jsonb_typeof(receipt->'resultRevision') = 'number' AND receipt->>'resultRevision' ~ '^[1-9][0-9]{0,8}$') AND
      CASE NEW.status
        WHEN 'Done' THEN receipt->>'effectiveOutcome' = 'success'
        WHEN 'Failed' THEN receipt->>'effectiveOutcome' IN ('partial','blocked','failed')
        WHEN 'Crashed' THEN receipt->>'effectiveOutcome' = 'crashed'
        WHEN 'Abandoned' THEN receipt->>'effectiveOutcome' = 'cancelled'
        ELSE false
      END) IS TRUE THEN
      RAISE EXCEPTION 'invalid operational terminal decision' USING ERRCODE='23514', CONSTRAINT='runs_operational_terminal_check';
    END IF;
  END IF;
  IF cleanup IS NOT NULL THEN
    IF NOT (cleanup ?& ARRAY['version','resourceKind','workspace','state','revision','armedAt','attempts','dueAt','errorCode','evidenceIds','removedAt','releasedAt','lease','rearmReceipt'] AND
      NEW.status IN ('Done','Failed','Crashed','Abandoned') AND
      pg_input_is_valid(cleanup->>'armedAt', 'timestamp with time zone') AND
      (cleanup->'dueAt' = 'null'::jsonb OR pg_input_is_valid(cleanup->>'dueAt', 'timestamp with time zone')) AND
      (cleanup->>'resourceKind' <> 'worktree' OR cleanup->'lease' = 'null'::jsonb) AND
      (cleanup->'lease' = 'null'::jsonb OR
        length(cleanup->'lease'->>'id') > 0 AND length(cleanup->'lease'->>'owner') > 0 AND pg_input_is_valid(cleanup->'lease'->>'expiresAt', 'timestamp with time zone'))
    ) IS TRUE THEN
      RAISE EXCEPTION 'invalid operational cleanup intent' USING ERRCODE='23514', CONSTRAINT='runs_operational_cleanup_check';
    END IF;
  END IF;
  RETURN NEW;
END $function$;--> statement-breakpoint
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
END $function$;--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.guard_workspace_requirements_before_effect()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
DECLARE
  required_index integer;
  setup_revision text;
  setup_pending boolean;
  dependency_pending boolean;
BEGIN
  IF NEW.kind NOT IN ('workspace.run', 'session.create', 'session.prompt',
      'workspace.checkpoint', 'workspace.restore', 'mcp.prepare') THEN
    RETURN NEW;
  END IF;
  IF NEW.kind = 'workspace.restore' AND NEW.payload ? 'recovery' THEN
    RETURN NEW;
  END IF;
  IF NEW.kind = 'workspace.run' AND NEW.payload->>'workload' IN ('setup', 'requirementProbe') THEN
    PERFORM 1 FROM runs WHERE id = NEW.run_id FOR UPDATE;
  END IF;
  SELECT next_workspace_requirement_probe(workspace.preparation_assignment_id, capture.requirement_probe_count),
    capture.flow_setup_revision_id,
    workspace_flow_setup_pending(workspace.preparation_assignment_id, capture.flow_setup_revision_id),
    workspace_dependency_setup_pending(workspace.id)
  INTO required_index, setup_revision, setup_pending, dependency_pending
  FROM workspaces workspace JOIN workspace_input_captures capture ON capture.workspace_id = workspace.id
  JOIN execution_assignments owner ON owner.id=workspace.preparation_assignment_id
  JOIN execution_assignments active_owner ON active_owner.id=NEW.execution_assignment_id
  WHERE (workspace.run_id=NEW.run_id OR (owner.execution_workspace_id=active_owner.execution_workspace_id
      AND owner.execution_host_id=active_owner.execution_host_id))
    AND workspace.ownership_kind = 'host_owned' AND workspace.removed_at IS NULL
  ORDER BY (workspace.run_id=NEW.run_id) DESC LIMIT 1;
  IF dependency_pending THEN
    RAISE EXCEPTION 'Execution requires successful selected host dependency setup'
      USING ERRCODE='23514', CONSTRAINT='host_setup_unverified';
  END IF;
  IF NEW.kind IN ('workspace.run', 'session.create', 'session.prompt', 'mcp.prepare') AND EXISTS (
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
    RAISE EXCEPTION 'Operational workspace effects require capture -> materialize -> advance(>=1)'
      USING ERRCODE = '23514', CONSTRAINT = 'operational_advance_before_session_required';
  END IF;
  IF NEW.kind = 'workspace.run' AND NEW.payload->>'workload' = 'setup' THEN
    IF NOT COALESCE(setup_pending, false) OR NEW.payload->>'declarationId' IS DISTINCT FROM 'flow:setup' OR
      NOT EXISTS (
        SELECT 1 FROM runs run
        JOIN flow_revisions revision ON revision.id = run.flow_revision_id
        WHERE run.id = NEW.run_id AND run.status = 'Pending'
          AND revision.id = setup_revision AND revision.exec_trust = 'trusted'
          AND revision.package_status = 'Installed'
      ) OR EXISTS (
        SELECT 1 FROM execution_commands command
        WHERE command.execution_assignment_id = NEW.execution_assignment_id
          AND command.kind = 'workspace.run' AND command.payload->>'workload' = 'setup'
      ) THEN
      RAISE EXCEPTION 'Setup admission requires the frozen trusted revision'
        USING ERRCODE = '23514', CONSTRAINT = 'workspace_flow_setup_invalid';
    END IF;
  ELSIF setup_pending THEN
    RAISE EXCEPTION 'Execution requires successful selected-supervisor setup'
      USING ERRCODE = '23514', CONSTRAINT = 'workspace_flow_setup_pending';
  ELSIF NEW.kind = 'workspace.run' AND NEW.payload->>'workload' = 'requirementProbe' THEN
    IF required_index IS NULL OR NEW.payload->>'declarationId' <> 'probe:' || required_index OR
      NOT EXISTS (SELECT 1 FROM runs WHERE id = NEW.run_id AND status = 'Pending') OR
      EXISTS (SELECT 1 FROM execution_commands command
        WHERE command.execution_assignment_id = NEW.execution_assignment_id AND command.kind = 'workspace.run'
          AND command.payload->>'workload' = 'requirementProbe'
          AND command.payload->>'declarationId' = NEW.payload->>'declarationId') THEN
      RAISE EXCEPTION 'Probe admission requires the next frozen workspace requirement'
        USING ERRCODE = '23514', CONSTRAINT = 'workspace_requirement_probe_invalid';
    END IF;
  ELSIF required_index IS NOT NULL THEN
    RAISE EXCEPTION 'Execution requires successful workspace requirement probes'
      USING ERRCODE = '23514', CONSTRAINT = 'workspace_requirements_pending';
  END IF;
  RETURN NEW;
END $function$;--> statement-breakpoint
DROP TRIGGER IF EXISTS specialist_cancellation_command_guard ON public.execution_commands;--> statement-breakpoint
CREATE TRIGGER specialist_cancellation_command_guard BEFORE INSERT ON public.execution_commands FOR EACH ROW WHEN ((new.kind = ANY (ARRAY['session.create'::text, 'session.prompt'::text, 'session.input'::text, 'session.steer'::text, 'stand.dispatch'::text, 'workspace.prepare'::text, 'workspace.materialize'::text, 'workspace.run'::text, 'workspace.integrity.capture'::text, 'workspace.integrity.advance'::text]))) EXECUTE FUNCTION check_specialist_cancellation_run_write();--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.project_host_preparation_source(w workspaces)
 RETURNS jsonb
 LANGUAGE sql
AS $function$
  SELECT jsonb_build_object(
    'version',1,'projectId',p.id,'sourceRevision',p.execution_host_source_revision::text,
    'sourceDigest',coalesce(p.source_locator_digest,task_launch_admission_digest(to_jsonb(p.repo_path))),
    'commit',w.base_commit,'hostId',h.id,'generation',w.workspace_generation,
    'storeId',CASE WHEN h.kind='outbound' THEN e.store_id ELSE h.capabilities->'capabilityEvidence'->>'storeId' END,
    'grantRevision',g.revision::text,'bindingDigest',g.binding_digest)
  FROM projects p
  JOIN execution_hosts h ON h.id=w.execution_host_id AND h.retired_at IS NULL
  LEFT JOIN execution_host_enrollments e ON e.host_id=h.id AND e.credential_revoked_at IS NULL
  LEFT JOIN execution_host_project_grants g ON g.host_id=h.id AND g.project_id=p.id
    AND g.source_revision=p.execution_host_source_revision::text AND g.revoked_at IS NULL
    AND g.binding_ack_action='install' AND g.repository_id=p.id
  WHERE p.id=w.project_id AND w.ownership_kind='host_owned' AND w.root_workspace_id IS NULL
    AND w.base_commit ~ '^[a-f0-9]{40}([a-f0-9]{24})?$' AND w.workspace_generation>0
    AND ((h.kind='outbound' AND g.revision IS NOT NULL AND length(e.store_id)>0)
      OR (h.kind<>'outbound' AND (p.source_kind='local' OR g.revision IS NOT NULL)
        AND length(h.capabilities->'capabilityEvidence'->>'storeId')>0))
  FOR SHARE OF p,h
$function$;--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.project_host_retry_source(source_id text, expected_mode text)
 RETURNS jsonb
 LANGUAGE sql
AS $function$
  SELECT w.preparation_source
  FROM workspaces w
  JOIN runs r ON r.id=w.run_id AND r.project_id=w.project_id
  JOIN execution_commands prep ON prep.target_session_id=w.id AND prep.kind='workspace.prepare'
    AND prep.run_id=w.run_id AND prep.execution_host_id=w.execution_host_id
    AND prep.execution_assignment_id=w.preparation_assignment_id
    AND prep.payload->>'mode'=expected_mode AND prep.payload->>'commit'=w.base_commit
    AND prep.payload->>'repositoryId'=w.project_id AND prep.payload->>'inputDigest'=w.workspace_input_digest
    AND (
      (prep.state='succeeded' AND w.execution_workspace_id IS NOT NULL
        AND prep.result->'workspace' @> jsonb_build_object('handle',w.execution_workspace_id,
          'generation',w.workspace_generation,'mode',expected_mode,'observedCommit',w.base_commit))
      OR (prep.state='failed' AND w.execution_workspace_id IS NULL)
    )
  WHERE w.run_id=source_id AND w.ownership_kind='host_owned'
    AND w.preparation_source IS NOT NULL AND w.preparation_source=project_host_preparation_source(w)
    AND NOT EXISTS (SELECT FROM workspaces other WHERE other.run_id=source_id AND other.id<>w.id)
    AND NOT EXISTS (SELECT FROM execution_commands other WHERE other.run_id=source_id
      AND other.kind='workspace.prepare' AND other.target_session_id=w.id AND other.id<>prep.id)
  FOR SHARE OF w,prep
$function$;--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.guard_project_specialist_replacement_retry()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
DECLARE
  witness jsonb := NEW.recipe->'replacement';
BEGIN
  IF TG_OP='INSERT' THEN
    IF NEW.recipe->'version' IS DISTINCT FROM '2'::jsonb
       OR NEW.recipe->>'strategy' IS DISTINCT FROM 'pre_work_retry'
       OR coalesce(NEW.recipe->'trigger'->>'source','') NOT IN ('manual','cron','domain_event','webhook')
       OR NEW.actor_user_id IS NULL OR NEW.actor_identity <> 'user:' || NEW.actor_user_id
       OR NEW.state <> 'accepted' OR NEW.created_run_id IS NOT NULL
       OR NOT EXISTS (
      SELECT 1 FROM runs source
      JOIN specialist_run_links link ON link.run_id=source.id AND link.work_id IS NULL
      JOIN specialist_assignments subject ON subject.id=link.assignment_id AND subject.project_id=source.project_id
      JOIN specialist_input_revisions input ON input.assignment_id=subject.id AND input.revision=subject.input_revision
      JOIN specialist_owner_claims owner ON owner.assignment_id=subject.id AND owner.run_id=source.id AND owner.placement_id=source.execution_assignment_id
      JOIN run_sessions session ON session.run_id=source.id AND session.session_name='default'
      WHERE source.id=NEW.source_run_id AND source.project_id=NEW.project_id
        AND source.source_agent_id=NEW.source_agent_id AND source.run_kind='agent' AND source.agent_kind='operational'
        AND source.parent_run_id IS NULL AND NOT source.persistent AND source.workspace_mode IS DISTINCT FROM 'shared'
        AND ((source.agent_workspace='none' AND NOT (witness ?| ARRAY['worktree','readOnly']))
          OR (source.agent_workspace='worktree' AND NOT (witness ? 'readOnly')
            AND witness->'worktree'=project_worktree_retry_source(source.id))
          OR (source.agent_workspace='repo_read' AND NOT (witness ? 'worktree')
            AND witness->'readOnly'=project_readonly_retry_source(source.id)))
        AND NEW.recipe->'taskId'=coalesce(to_jsonb(source.task_id),'null'::jsonb)
        AND source.trigger_source=NEW.recipe->'trigger'->>'source'
        AND (
          (source.task_id IS NULL AND source.trigger_source='manual' AND subject.origin->>'kind'='manual'
            AND source.agent_schedule_id IS NULL AND source.scheduled_request_snapshot IS NULL AND source.trigger_event_id IS NULL AND NOT (witness ?| ARRAY['cron','event','comment','webhook']))
          OR (source.task_id IS NULL AND source.trigger_source='webhook' AND subject.origin->>'kind'='webhook'
            AND NOT (witness ?| ARRAY['cron','event','comment'])
            AND NEW.recipe->'trigger'->'eventId'='null'::jsonb
            AND NEW.recipe->'trigger'->'payload'=source.trigger_payload
            AND witness->>'webhook'=project_webhook_retry_receipt(source.id,NEW.actor_user_id))
          OR (source.task_id IS NULL AND source.trigger_source='cron' AND subject.origin->>'kind'='schedule'
            AND subject.origin->>'scheduleId'=witness->'cron'->>'scheduleId'
            AND subject.origin->>'triggerAttemptId'=witness->'cron'->>'attemptId'
            AND source.scheduled_request_snapshot=NEW.recipe->'scheduledRequestSnapshot'
            AND NOT (witness ?| ARRAY['event','comment','webhook'])
            AND project_cron_retry_source_matches(source.id,NEW.actor_user_id,witness->'cron'))
          OR (source.task_id IS NULL AND source.trigger_source='domain_event' AND subject.origin->>'kind'='event'
            AND NOT (witness ?| ARRAY['cron','comment','webhook'])
            AND subject.origin->>'subscriptionId'=witness->'event'->>'scheduleId'
            AND subject.origin->>'eventId'=witness->'event'->>'eventId'
            AND NEW.recipe->'trigger'->'eventId'=to_jsonb(source.trigger_event_id)
            AND NEW.recipe->'trigger'->'payload'=source.trigger_payload
            AND project_event_retry_source_matches(source.id,NEW.actor_user_id,witness->'event'))
          OR (source.task_id IS NOT NULL AND source.trigger_source='domain_event' AND subject.origin->>'kind'='task_comment'
            AND NOT (witness ?| ARRAY['cron','event','webhook'])
            AND subject.origin->>'taskId'=source.task_id
            AND subject.origin->>'commentId'=source.trigger_payload->'payload'->>'commentId'
            AND NEW.recipe->'trigger'->'eventId'=to_jsonb(source.trigger_event_id)
            AND NEW.recipe->'trigger'->'payload'=source.trigger_payload
            AND project_comment_retry_source_matches(source.id,NEW.actor_user_id,witness->'comment')
            AND EXISTS (SELECT 1 FROM task_comments comment WHERE comment.id=subject.origin->>'commentId'
              AND comment.body=input.objective_input->>'input' FOR SHARE))
        )
        AND source.status IN ('Failed','Crashed') AND source.ended_at IS NOT NULL
        AND source.result_contract IS NOT NULL AND source.operational_terminal IS NOT NULL
        AND subject.status='active'
        AND subject.requester->>'kind'='user' AND subject.requester->>'id'=NEW.actor_user_id
        AND link.role IN ('specialist','continuation') AND link.input_revision=input.revision
        AND specialist_current_root_id(subject.id,subject.input_revision)=source.id
        AND NOT specialist_other_unsettled_root(subject.id,source.id)
        AND source.knowledge_access->>'state'='complete'
        AND source.knowledge_access->'restrictions' @> jsonb_build_array(jsonb_build_object(
          'kind','assignment_input','assignmentId',subject.id,'inputRevision',input.revision,'inputSha256',input.digest))
        AND witness-ARRAY['cron','event','comment','webhook','worktree','readOnly']=jsonb_build_object('sourceRunId',source.id,'assignmentId',subject.id,
          'inputRevision',input.revision,'inputSha256',input.digest,'assignmentRevision',subject.revision,
          'contextRevision',subject.context_revision,'ownerEpoch',owner.epoch,
          'resultSha256',task_launch_admission_digest(source.result_contract),'sourceSha256',company_retry_source_digest(source))
        AND NEW.recipe->'runner'=session.runner_snapshot AND NEW.selected_runner_id=session.runner_id
        AND company_retry_has_dispatch_witness(source.id)
        AND NOT EXISTS(SELECT 1 FROM execution_assignments placement WHERE placement.run_id=source.id AND placement.state='active')
        AND NOT EXISTS(SELECT 1 FROM run_sessions bound WHERE bound.run_id=source.id AND bound.acp_session_id IS NOT NULL)
        AND NOT EXISTS(SELECT 1 FROM run_session_incarnations incarnation WHERE incarnation.run_id=source.id AND incarnation.state IN ('created','active'))
        AND NOT EXISTS(SELECT 1 FROM execution_commands command WHERE command.run_id=source.id
          AND (command.kind IN ('session.prompt','session.steer')
            OR (command.kind='session.create'
              AND (command.state='failed' AND command.receipt_evidence->>'phase'='rejected'
                AND command.receipt_evidence->>'inflight'='false') IS NOT TRUE)
            OR (command.kind IN ('workspace.prepare','workspace.materialize','workspace.integrity.capture','workspace.integrity.advance','workspace.integrity.verify')
              AND command.state NOT IN ('succeeded','failed','fenced','cancelled'))))
    ) THEN
      RAISE EXCEPTION 'Project replacement retry requires the exact settled source and native assignment'
        USING ERRCODE='23514', CONSTRAINT='project_specialist_replacement_reference';
    END IF;
  ELSIF NEW.state='launched' AND OLD.state IS DISTINCT FROM NEW.state AND NOT EXISTS (
    SELECT 1 FROM runs successor JOIN runs source ON source.id=successor.retry_of_run_id
    JOIN specialist_run_links link ON link.run_id=successor.id
    JOIN run_sessions session ON session.run_id=successor.id AND session.session_name='default'
    WHERE successor.id=NEW.created_run_id AND successor.id=NEW.successor_run_id
      AND successor.project_id=NEW.project_id AND source.id=NEW.source_run_id
      AND successor.status='Pending' AND successor.parent_run_id IS NULL AND successor.task_id IS NOT DISTINCT FROM source.task_id
      AND successor.source_agent_id=NEW.source_agent_id AND successor.created_by_user_id=NEW.actor_user_id
      AND successor.trigger_source=source.trigger_source
      AND successor.trigger_event_id IS NOT DISTINCT FROM source.trigger_event_id
      AND successor.trigger_payload IS NOT DISTINCT FROM source.trigger_payload
      AND successor.agent_chain_depth=source.agent_chain_depth
      AND successor.agent_schedule_id IS NOT DISTINCT FROM source.agent_schedule_id
      AND successor.scheduled_request_snapshot IS NOT DISTINCT FROM source.scheduled_request_snapshot
      AND successor.agent_workspace=source.agent_workspace
      AND (NOT (witness ? 'worktree') OR EXISTS (
        SELECT 1 FROM workspaces workspace WHERE workspace.run_id=successor.id
          AND workspace.project_id=successor.project_id
          AND workspace.base_commit=witness->'worktree'->>'baseCommit'
          AND workspace.base_branch=witness->'worktree'->>'baseBranch'
          AND ((workspace.ownership_kind='legacy_path' AND NOT (witness->'worktree' ? 'preparation')
            AND task_launch_admission_digest(to_jsonb(workspace.parent_repo_path))=witness->'worktree'->>'repositorySha256')
          OR (workspace.ownership_kind='host_owned' AND workspace.preparation_source=witness->'worktree'->'preparation'
            AND workspace.preparation_source=project_host_preparation_source(workspace)))
        FOR SHARE))
      AND (NOT coalesce(witness->'readOnly' ? 'preparation',false) OR EXISTS (
        SELECT 1 FROM workspaces workspace WHERE workspace.run_id=successor.id
          AND workspace.project_id=successor.project_id AND workspace.ownership_kind='host_owned'
          AND workspace.preparation_source=witness->'readOnly'->'preparation'
          AND workspace.preparation_source=project_host_preparation_source(workspace) FOR SHARE))
      AND successor.result_contract=source.result_contract AND successor.knowledge_access=source.knowledge_access
      AND link.role='continuation' AND link.work_id IS NULL AND link.assignment_id=witness->>'assignmentId'
      AND to_jsonb(link.input_revision)=witness->'inputRevision' AND session.runner_snapshot=NEW.recipe->'runner'
  ) THEN
    RAISE EXCEPTION 'Project replacement retry must reserve the exact successor before settling its receipt'
      USING ERRCODE='23514', CONSTRAINT='project_specialist_replacement_successor';
  END IF;
  RETURN NEW;
END $function$;