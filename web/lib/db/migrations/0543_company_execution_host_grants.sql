SET CONSTRAINTS ALL IMMEDIATE;--> statement-breakpoint
CREATE TABLE "execution_host_company_grants" (
	"host_id" text NOT NULL,
	"company_id" text NOT NULL,
	"revision" bigint NOT NULL,
	"offer_revision" bigint,
	"approved_by_user_id" text NOT NULL,
	"approved_at" timestamp with time zone DEFAULT now() NOT NULL,
	"binding_digest" text NOT NULL,
	"applied_at" timestamp with time zone,
	"binding_ack_generation" bigint,
	"binding_ack_action" text,
	"revoked_at" timestamp with time zone,
	"revoked_by_user_id" text,
	CONSTRAINT "execution_host_company_grants_host_id_company_id_revision_pk" PRIMARY KEY("host_id","company_id","revision"),
	CONSTRAINT "execution_host_company_grants_shape_ck" CHECK ("execution_host_company_grants"."revision" > 0 AND "execution_host_company_grants"."binding_digest" ~ '^[a-f0-9]{64}$'),
	CONSTRAINT "execution_host_company_grants_binding_ack_ck" CHECK (
      ("execution_host_company_grants"."binding_ack_generation" IS NULL AND "execution_host_company_grants"."binding_ack_action" IS NULL)
      OR ("execution_host_company_grants"."binding_ack_generation" IS NOT NULL AND "execution_host_company_grants"."binding_ack_generation" > 0
        AND "execution_host_company_grants"."binding_ack_action" IS NOT NULL AND "execution_host_company_grants"."binding_ack_action" IN ('install', 'remove'))
    ),
	CONSTRAINT "execution_host_company_grants_revoked_ck" CHECK (("execution_host_company_grants"."revoked_at" IS NULL AND "execution_host_company_grants"."revoked_by_user_id" IS NULL) OR "execution_host_company_grants"."revoked_at" IS NOT NULL)
);
--> statement-breakpoint
CREATE TABLE "execution_host_company_offers" (
	"host_id" text NOT NULL,
	"company_id" text NOT NULL,
	"revision" bigint NOT NULL,
	"offered_by_user_id" text NOT NULL,
	"offered_at" timestamp with time zone DEFAULT now() NOT NULL,
	"withdrawn_at" timestamp with time zone,
	CONSTRAINT "execution_host_company_offers_host_id_company_id_revision_pk" PRIMARY KEY("host_id","company_id","revision"),
	CONSTRAINT "execution_host_company_offers_revision_ck" CHECK ("execution_host_company_offers"."revision" > 0)
);
--> statement-breakpoint
CREATE TABLE "execution_host_company_readiness" (
	"host_id" text NOT NULL,
	"company_id" text NOT NULL,
	"grant_revision" bigint NOT NULL,
	"runner_id" text NOT NULL,
	"runner_smoke_profile_digest" text,
	"effective_profile_digest" text NOT NULL,
	"ready" boolean NOT NULL,
	"reason" text,
	"observed_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "execution_host_company_readiness_host_id_company_id_grant_revision_runner_id_pk" PRIMARY KEY("host_id","company_id","grant_revision","runner_id"),
	CONSTRAINT "execution_host_company_readiness_smoke_digest_ck" CHECK ("execution_host_company_readiness"."runner_smoke_profile_digest" IS NULL OR "execution_host_company_readiness"."runner_smoke_profile_digest" ~ '^[a-f0-9]{64}$'),
	CONSTRAINT "execution_host_company_readiness_evidence_ck" CHECK ("execution_host_company_readiness"."effective_profile_digest" ~ '^[a-f0-9]{64}$')
);
--> statement-breakpoint
CREATE TABLE "execution_host_company_run_token_grants" (
	"token_id" text PRIMARY KEY NOT NULL,
	"run_id" text NOT NULL,
	"host_id" text NOT NULL,
	"company_id" text NOT NULL,
	"grant_revision" bigint NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "company_grants" DROP CONSTRAINT "company_grants_action_check";--> statement-breakpoint
ALTER TABLE "workspaces" ALTER COLUMN "project_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "workspaces" ALTER COLUMN "branch" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "companies" ADD COLUMN "default_execution_host_id" text;--> statement-breakpoint
ALTER TABLE "companies" ADD COLUMN "execution_host_preference_revision" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "companies" ADD COLUMN "execution_host_auto_placement" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "workspaces" ADD COLUMN "company_id" text;--> statement-breakpoint
ALTER TABLE "execution_host_company_grants" ADD CONSTRAINT "execution_host_company_grants_host_id_execution_host_enrollments_host_id_fk" FOREIGN KEY ("host_id") REFERENCES "public"."execution_host_enrollments"("host_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "execution_host_company_grants" ADD CONSTRAINT "execution_host_company_grants_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "execution_host_company_grants" ADD CONSTRAINT "execution_host_company_grants_approved_by_user_id_users_id_fk" FOREIGN KEY ("approved_by_user_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "execution_host_company_grants" ADD CONSTRAINT "execution_host_company_grants_revoked_by_user_id_users_id_fk" FOREIGN KEY ("revoked_by_user_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "execution_host_company_grants" ADD CONSTRAINT "execution_host_company_grants_offer_fk" FOREIGN KEY ("host_id","company_id","offer_revision") REFERENCES "public"."execution_host_company_offers"("host_id","company_id","revision") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "execution_host_company_offers" ADD CONSTRAINT "execution_host_company_offers_host_id_execution_host_enrollments_host_id_fk" FOREIGN KEY ("host_id") REFERENCES "public"."execution_host_enrollments"("host_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "execution_host_company_offers" ADD CONSTRAINT "execution_host_company_offers_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "execution_host_company_offers" ADD CONSTRAINT "execution_host_company_offers_offered_by_user_id_users_id_fk" FOREIGN KEY ("offered_by_user_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "execution_host_company_readiness" ADD CONSTRAINT "execution_host_company_readiness_grant_fk" FOREIGN KEY ("host_id","company_id","grant_revision") REFERENCES "public"."execution_host_company_grants"("host_id","company_id","revision") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "execution_host_company_run_token_grants" ADD CONSTRAINT "execution_host_company_run_token_grants_token_id_project_tokens_id_fk" FOREIGN KEY ("token_id") REFERENCES "public"."project_tokens"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "execution_host_company_run_token_grants" ADD CONSTRAINT "execution_host_company_run_token_grants_run_id_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."runs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "execution_host_company_run_token_grants" ADD CONSTRAINT "execution_host_company_run_token_grants_grant_fk" FOREIGN KEY ("host_id","company_id","grant_revision") REFERENCES "public"."execution_host_company_grants"("host_id","company_id","revision") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "execution_host_company_grants_current_uq" ON "execution_host_company_grants" USING btree ("company_id","host_id") WHERE "execution_host_company_grants"."revoked_at" IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "execution_host_company_offers_current_uq" ON "execution_host_company_offers" USING btree ("host_id","company_id") WHERE "execution_host_company_offers"."withdrawn_at" IS NULL;--> statement-breakpoint
CREATE INDEX "execution_host_company_readiness_selection_idx" ON "execution_host_company_readiness" USING btree ("company_id","runner_id","observed_at","host_id");--> statement-breakpoint
CREATE INDEX "execution_host_company_run_token_grants_run_idx" ON "execution_host_company_run_token_grants" USING btree ("run_id");--> statement-breakpoint
CREATE INDEX "execution_host_company_run_token_grants_grant_idx" ON "execution_host_company_run_token_grants" USING btree ("host_id","company_id","grant_revision");--> statement-breakpoint
ALTER TABLE "companies" ADD CONSTRAINT "companies_default_execution_host_id_execution_hosts_id_fk" FOREIGN KEY ("default_execution_host_id") REFERENCES "public"."execution_hosts"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workspaces" ADD CONSTRAINT "workspaces_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "workspaces_company_id_idx" ON "workspaces" USING btree ("company_id") WHERE "workspaces"."company_id" IS NOT NULL;--> statement-breakpoint
ALTER TABLE "companies" ADD CONSTRAINT "companies_execution_host_preference_revision_check" CHECK ("companies"."execution_host_preference_revision" >= 1);--> statement-breakpoint
ALTER TABLE "companies" ADD CONSTRAINT "companies_execution_host_auto_placement_check" CHECK (NOT "companies"."execution_host_auto_placement" OR "companies"."default_execution_host_id" IS NULL);--> statement-breakpoint
ALTER TABLE "company_grants" ADD CONSTRAINT "company_grants_action_check" CHECK ("company_grants"."action" IN ('knowledge:read', 'knowledge:propose', 'knowledge:review', 'knowledge:confirm', 'knowledge:manage', 'specialists:read', 'specialists:manage', 'assignments:read', 'assignments:submit', 'assignments:update', 'assignments:answer', 'assignments:accept', 'assignments:cancel', 'assignments:recover', 'assignments:delegate', 'targets:read', 'targets:logs', 'targets:restart', 'targets:recover', 'targets:manage', 'hosts:manage'));--> statement-breakpoint
ALTER TABLE "workspaces" ADD CONSTRAINT "workspaces_scope_owner_check" CHECK ((
        ("workspaces"."ownership_kind" = 'legacy_path' AND "workspaces"."project_id" IS NOT NULL AND "workspaces"."company_id" IS NULL AND "workspaces"."branch" IS NOT NULL)
        OR ("workspaces"."ownership_kind" = 'host_owned' AND "workspaces"."project_id" IS NOT NULL AND "workspaces"."company_id" IS NULL AND "workspaces"."branch" IS NOT NULL)
        OR ("workspaces"."ownership_kind" = 'host_owned' AND "workspaces"."company_id" IS NOT NULL AND "workspaces"."project_id" IS NULL AND "workspaces"."branch" IS NULL AND "workspaces"."base_commit" IS NULL)
      ));

--> statement-breakpoint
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
    WHERE run.id = NEW.run_id
      AND workspace.project_id IS NOT DISTINCT FROM run.project_id
      AND workspace.company_id IS NOT DISTINCT FROM run.company_id
      AND (
        (run.project_id IS NOT NULL AND run.company_id IS NULL
          AND (run.run_kind IN ('flow','scratch') OR (run.run_kind='agent' AND run.agent_kind IN ('code_delivery','operational'))))
        OR (run.company_id IS NOT NULL AND run.project_id IS NULL
          AND (run.run_kind = 'flow' OR (run.run_kind='agent' AND run.agent_kind = 'operational')))
      )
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
    RAISE EXCEPTION 'Addressed Stop requires the current project or company workspace owner'
      USING ERRCODE = '23514', CONSTRAINT = 'addressed_stop_workspace_owner_required';
  END IF;
  RETURN NEW;
END $function$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.check_company_cancellation_command()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
DECLARE cancellation jsonb;
BEGIN
  IF NEW.kind IN (
    'session.create','session.prompt','session.input','session.steer',
    'workspace.prepare','workspace.materialize','workspace.run',
    'workspace.integrity.capture','workspace.integrity.advance'
  ) THEN
    -- Cancellation changes a non-key field. Keep the exclusion and allow result FK witnesses.
    SELECT company_cancellation_intent INTO cancellation FROM runs WHERE id=NEW.run_id FOR NO KEY UPDATE;
    IF cancellation IS NOT NULL THEN
      RAISE EXCEPTION 'Company cancellation refuses new execution commands' USING ERRCODE='23514', CONSTRAINT='execution_commands_company_cancellation';
    END IF;
  END IF;
  RETURN NEW;
END $function$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.company_flow_retry_has_dispatch_witness(source_id text)
 RETURNS boolean
 LANGUAGE sql
 STABLE
AS $function$
  SELECT EXISTS(SELECT 1 FROM domain_events event WHERE event.run_id=source_id
    AND event.kind='run.failed' AND event.payload->'cause'->>'source'='graph'
    AND event.payload->>'failurePhase'='before_dispatch')
    AND NOT EXISTS (SELECT 1 FROM node_attempts WHERE run_id=source_id)
    AND NOT EXISTS (SELECT 1 FROM runs WHERE parent_run_id=source_id)
    AND NOT EXISTS (SELECT 1 FROM specialist_work WHERE parent_run_id=source_id)
    AND NOT EXISTS (SELECT 1 FROM execution_commands WHERE run_id=source_id
      AND kind NOT IN (
        'workspace.prepare','workspace.materialize',
        'workspace.integrity.capture','workspace.integrity.advance','workspace.integrity.verify',
        'workspace.preserve','workspace.release',
        'runtime_object.reserve','runtime_object.upload','runtime_object.delete'
      ))
    AND NOT EXISTS (SELECT 1 FROM run_session_incarnations WHERE run_id=source_id)
    AND NOT EXISTS (SELECT 1 FROM run_results WHERE run_id=source_id)
    AND NOT EXISTS (SELECT 1 FROM hitl_requests WHERE run_id=source_id)
$function$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.guard_company_replacement_retry()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
DECLARE
  witness jsonb := NEW.recipe->'replacement';
BEGIN
  IF TG_OP='INSERT' THEN
    IF NEW.state<>'accepted' OR NEW.created_run_id IS NOT NULL OR NOT EXISTS (
      SELECT 1 FROM runs source
      JOIN specialist_run_links link ON link.run_id=source.id
      JOIN specialist_assignments subject ON subject.id=link.assignment_id
      JOIN specialist_owner_claims owner ON owner.assignment_id=subject.id AND owner.run_id=source.id
        AND owner.placement_id=source.execution_assignment_id
      LEFT JOIN run_sessions session ON session.run_id=source.id AND session.session_name='default'
      LEFT JOIN workspaces ws ON ws.run_id=source.id AND ws.ownership_kind='host_owned'
      WHERE source.id=NEW.source_run_id AND source.company_id=NEW.company_id
        AND source.source_agent_id=NEW.source_agent_id
        AND source.parent_run_id IS NULL AND source.status IN ('Failed','Crashed') AND source.ended_at IS NOT NULL
        AND source.agent_workspace='none'
        AND source.trigger_source=NEW.recipe->'trigger'->>'source'
        AND (
          (source.trigger_source='manual' AND source.agent_schedule_id IS NULL)
          OR (source.trigger_source='cron' AND source.retry_of_run_id IS NULL
            AND source.scheduled_request_snapshot=NEW.recipe->'scheduledRequestSnapshot'
            AND company_cron_retry_source_schedule(source.id,NEW.actor_user_id)=source.agent_schedule_id)
          OR (source.trigger_source='domain_event' AND source.retry_of_run_id IS NULL
            AND NEW.recipe->'trigger'->'eventId'=to_jsonb(source.trigger_event_id)
            AND EXISTS(SELECT 1 FROM company_event_retry_source(source.id,NEW.actor_user_id)))
          OR (source.trigger_source='webhook' AND source.retry_of_run_id IS NULL
            AND company_webhook_retry_source_owner(source.id,NEW.actor_user_id)=source.company_id)
        )
        AND source.result_contract IS NOT NULL
        AND (
          (source.run_kind='agent' AND source.operational_terminal IS NOT NULL
            AND NOT (witness ? 'sessionsSha256') AND NEW.recipe->'coordinatorFlowBinding'='null'::jsonb
            AND NEW.recipe->'runner'=session.runner_snapshot AND company_retry_has_dispatch_witness(source.id))
          OR (source.run_kind='flow' AND source.operational_terminal IS NULL
            AND NEW.recipe->'coordinatorFlowBinding'=source.company_execution_snapshot->'coordinatorFlowBinding'
            AND witness->>'sessionsSha256'=company_flow_retry_sessions_digest(source.id)
            AND company_flow_retry_has_dispatch_witness(source.id)
            AND EXISTS (SELECT 1 FROM run_sessions slot WHERE slot.run_id=source.id
              AND slot.runner_snapshot=NEW.recipe->'runner' AND slot.runner_id=NEW.selected_runner_id))
        )
        AND (
          NOT (witness ? 'hostExecution')
          OR (
            ws.id IS NOT NULL
            AND ws.company_id = source.company_id
            AND witness->'hostExecution'->>'executionHostId' = ws.execution_host_id
            AND witness->'hostExecution'->>'workspaceId' = ws.id
          )
        )
        AND link.assignment_id=NEW.recipe->'assignment'->>'id'
        AND subject.status='active' AND specialist_current_root_id(subject.id,subject.input_revision)=source.id
        AND NOT specialist_other_unsettled_root(subject.id,source.id)
        AND witness->'sourceRunId'=to_jsonb(source.id)
        AND witness->'ownerEpoch'=to_jsonb(owner.epoch)
        AND witness->'contextRevision'=to_jsonb(subject.context_revision)
        AND witness->'assignmentRevision'=to_jsonb(subject.revision)
        AND witness->>'resultSha256'=task_launch_admission_digest(source.result_contract)
        AND witness->>'sourceSha256'=company_retry_source_digest(source)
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
      RAISE EXCEPTION 'Replacement retry requires the exact settled specialist Run and current owner'
        USING ERRCODE='23514',CONSTRAINT='company_retry_replacement_reference';
    END IF;
  ELSIF NEW.state='launched' AND OLD.state IS DISTINCT FROM NEW.state AND NOT EXISTS (
    SELECT 1 FROM runs source JOIN runs successor ON successor.id=NEW.created_run_id
    JOIN specialist_run_links link ON link.run_id=successor.id
    LEFT JOIN run_sessions session ON session.run_id=successor.id AND session.session_name='default'
    WHERE source.id=NEW.source_run_id AND successor.id=NEW.successor_run_id
      AND successor.company_id=NEW.company_id AND successor.parent_run_id IS NULL
      AND successor.status='Pending' AND successor.retry_of_run_id=source.id AND link.work_id IS NULL
      AND ((source.run_kind='agent' AND successor.run_kind='agent' AND link.role='continuation'
        AND session.runner_snapshot=NEW.recipe->'runner')
        OR (source.run_kind='flow' AND successor.run_kind='flow' AND link.role='coordinator'
          AND successor.company_execution_snapshot->'coordinatorFlowBinding'=NEW.recipe->'coordinatorFlowBinding'
          AND witness->>'sessionsSha256'=company_flow_retry_sessions_digest(successor.id)))
      AND link.assignment_id=NEW.recipe->'assignment'->>'id'
      AND successor.company_execution_snapshot->'assignment'=NEW.recipe->'assignment'
      AND successor.company_execution_snapshot->'specialistBinding'=NEW.recipe->'specialistBinding'
      AND successor.trigger_source=source.trigger_source
      AND successor.trigger_event_id IS NOT DISTINCT FROM source.trigger_event_id
      AND successor.agent_chain_depth=source.agent_chain_depth
      AND successor.agent_schedule_id IS NOT DISTINCT FROM source.agent_schedule_id
      AND successor.scheduled_request_snapshot IS NOT DISTINCT FROM source.scheduled_request_snapshot
      AND successor.result_contract=source.result_contract
      AND successor.knowledge_access=source.knowledge_access
  ) THEN
    RAISE EXCEPTION 'Replacement retry must reserve the exact successor before settling its receipt'
      USING ERRCODE='23514',CONSTRAINT='company_retry_replacement_successor';
  END IF;
  RETURN NEW;
END $function$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.guard_execution_host_company_run_token_grant()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
BEGIN
  IF TG_OP <> 'INSERT' OR NOT EXISTS (
    SELECT 1 FROM project_tokens token
    JOIN runs execution ON execution.id = token.company_run_id AND execution.company_id = token.company_id
    JOIN execution_assignments assignment ON assignment.id = execution.execution_assignment_id
      AND assignment.run_id = execution.id AND assignment.state = 'active'
    JOIN execution_host_company_grants grant_row ON grant_row.host_id = assignment.execution_host_id
      AND grant_row.company_id = token.company_id AND grant_row.revision = NEW.grant_revision
    WHERE token.id = NEW.token_id
      AND token.company_run_id = NEW.run_id
      AND token.company_id = NEW.company_id
      AND token.project_id IS NULL
      AND token.installation_run_id IS NULL
      AND assignment.execution_host_id = NEW.host_id
      AND grant_row.revoked_at IS NULL
      AND grant_row.applied_at IS NOT NULL
      AND grant_row.binding_ack_action = 'install'
  ) THEN
    RAISE EXCEPTION USING ERRCODE = '23514', CONSTRAINT = 'execution_host_company_run_token_grant_owner',
      MESSAGE = 'A company Run token requires its assigned host and applied immutable company grant';
  END IF;
  RETURN NEW;
END $function$;
--> statement-breakpoint
CREATE TRIGGER execution_host_company_run_token_grant_owner
  BEFORE INSERT OR UPDATE ON public.execution_host_company_run_token_grants
  FOR EACH ROW
  EXECUTE FUNCTION guard_execution_host_company_run_token_grant();
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER stage_d_inventory_company_readiness
  AFTER INSERT OR DELETE OR UPDATE ON public.execution_host_company_readiness
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW
  EXECUTE FUNCTION advance_execution_host_inventory_revision();
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER stage_d_inventory_company_grants
  AFTER INSERT OR DELETE OR UPDATE ON public.execution_host_company_grants
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW
  EXECUTE FUNCTION advance_execution_host_inventory_revision();
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER stage_d_inventory_company_offers
  AFTER INSERT OR DELETE OR UPDATE ON public.execution_host_company_offers
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW
  EXECUTE FUNCTION advance_execution_host_inventory_revision();
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER stage_d_inventory_company_preferences
  AFTER UPDATE OF default_execution_host_id, execution_host_auto_placement, execution_host_preference_revision ON public.companies
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW
  EXECUTE FUNCTION advance_execution_host_inventory_revision();
--> statement-breakpoint
DROP TRIGGER IF EXISTS attention_workspaces_change_wake ON public.workspaces;
--> statement-breakpoint
CREATE TRIGGER attention_workspaces_change_wake
  AFTER UPDATE OF project_id, company_id, promotion_state, pr_state, removed_at, promoted_at ON public.workspaces
  FOR EACH ROW
  WHEN (
    OLD.project_id IS DISTINCT FROM NEW.project_id
    OR OLD.company_id IS DISTINCT FROM NEW.company_id
    OR OLD.promotion_state IS DISTINCT FROM NEW.promotion_state
    OR OLD.pr_state IS DISTINCT FROM NEW.pr_state
    OR OLD.removed_at IS DISTINCT FROM NEW.removed_at
    OR OLD.promoted_at IS DISTINCT FROM NEW.promoted_at
  )
  EXECUTE FUNCTION notify_attention_wake('project_or_company');
--> statement-breakpoint
DROP TRIGGER IF EXISTS attention_workspaces_lifecycle_wake ON public.workspaces;
--> statement-breakpoint
CREATE TRIGGER attention_workspaces_lifecycle_wake
  AFTER INSERT OR DELETE ON public.workspaces
  FOR EACH ROW
  EXECUTE FUNCTION notify_attention_wake('project_or_company');
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.guard_specialist_question_subject()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
DECLARE
  subject jsonb;
  source_execution runs%ROWTYPE;
  assignment specialist_assignments%ROWTYPE;
  original specialist_input_revisions%ROWTYPE;
  answered specialist_input_revisions%ROWTYPE;
  answer jsonb;
BEGIN
  IF TG_OP='DELETE' THEN
    IF OLD.specialist_assignment_id IS NOT NULL THEN
      RAISE EXCEPTION 'Assignment question evidence is retained; close or answer the existing decision'
        USING ERRCODE='23514',CONSTRAINT='hitl_specialist_question_immutable';
    END IF;
    RETURN OLD;
  END IF;
  IF TG_OP='UPDATE' AND (OLD.specialist_assignment_id IS NOT NULL OR NEW.specialist_assignment_id IS NOT NULL) THEN
    IF OLD.specialist_assignment_id IS NULL OR
      ROW(NEW.id,NEW.run_id,NEW.step_id,NEW.kind,NEW.task_id,NEW.specialist_assignment_id,NEW.specialist_input_revision,NEW.schema,NEW.prompt,NEW.retrigger_mode,NEW.created_at)
      IS DISTINCT FROM ROW(OLD.id,OLD.run_id,OLD.step_id,OLD.kind,OLD.task_id,OLD.specialist_assignment_id,OLD.specialist_input_revision,OLD.schema,OLD.prompt,OLD.retrigger_mode,OLD.created_at)
      OR (OLD.responded_at IS NOT NULL AND (NEW.responded_at IS DISTINCT FROM OLD.responded_at OR (NEW.response-'_agentResume') IS DISTINCT FROM (OLD.response-'_agentResume')))
      OR (OLD.specialist_answer IS NOT NULL AND NEW.specialist_answer IS DISTINCT FROM OLD.specialist_answer)
      OR (OLD.specialist_answer_input_revision IS NOT NULL AND NEW.specialist_answer_input_revision IS DISTINCT FROM OLD.specialist_answer_input_revision)
      OR (NEW.activation_state IS DISTINCT FROM OLD.activation_state AND NOT (OLD.activation_state='pending_termination' AND NEW.activation_state IN ('active','failed'))) THEN
      RAISE EXCEPTION 'Assignment question subject, prompt, provenance and committed answer are immutable'
        USING ERRCODE='23514',CONSTRAINT='hitl_specialist_question_immutable';
    END IF;
    IF NEW.responded_at IS NOT NULL AND NEW.specialist_answer_input_revision IS NULL AND NOT (
      NEW.response IS NULL AND EXISTS(SELECT 1 FROM runs WHERE id=NEW.run_id AND status IN ('Done','Failed','Crashed','Abandoned'))
    ) THEN
      RAISE EXCEPTION 'A clarification answer requires its exact retained input revision'
        USING ERRCODE='23514',CONSTRAINT='hitl_specialist_question_answer';
    END IF;
    IF NEW.specialist_answer_input_revision IS NOT NULL AND OLD.specialist_answer_input_revision IS NULL THEN
      answer:=NEW.specialist_answer;
      SELECT * INTO assignment FROM specialist_assignments WHERE id=NEW.specialist_assignment_id FOR UPDATE;
      SELECT * INTO source_execution FROM runs WHERE id=NEW.run_id FOR SHARE;
      SELECT * INTO original FROM specialist_input_revisions WHERE assignment_id=assignment.id AND revision=OLD.specialist_input_revision FOR SHARE;
      SELECT * INTO answered FROM specialist_input_revisions WHERE assignment_id=assignment.id AND revision=NEW.specialist_answer_input_revision FOR SHARE;
      IF (answer IS NULL OR jsonb_typeof(answer)<>'object'
        OR NOT (answer ?& ARRAY['schemaVersion','assignmentId','questionId','sourceRunId','sourceInputRevision','answeredInputRevision','expectedRevision','inputSha256','responseSha256','principalKey','requestKey','requestDigest','actor','acceptedAt'])
        OR answer-ARRAY['schemaVersion','assignmentId','questionId','sourceRunId','sourceInputRevision','answeredInputRevision','expectedRevision','inputSha256','responseSha256','principalKey','requestKey','requestDigest','actor','acceptedAt']<>'{}'::jsonb
        OR answer->'schemaVersion'<>'1'::jsonb OR answer->>'assignmentId' IS DISTINCT FROM assignment.id
        OR answer->>'questionId' IS DISTINCT FROM NEW.id OR answer->>'sourceRunId' IS DISTINCT FROM NEW.run_id
        OR answer->'sourceInputRevision' IS DISTINCT FROM to_jsonb(OLD.specialist_input_revision)
        OR answer->'answeredInputRevision' IS DISTINCT FROM to_jsonb(NEW.specialist_answer_input_revision)
        OR answer->'expectedRevision' IS DISTINCT FROM to_jsonb(assignment.revision)
        OR answer->>'inputSha256' IS DISTINCT FROM answered.digest
        OR answer->'actor' IS DISTINCT FROM answered.actor OR answered.actor IS DISTINCT FROM answered.authority_snapshot->'actor'
        OR answered.actor->>'kind' IS DISTINCT FROM 'user' OR answered.actor->'runId' IS DISTINCT FROM 'null'::jsonb OR answered.actor->'attemptId' IS DISTINCT FROM 'null'::jsonb
        OR NOT EXISTS(SELECT 1 FROM users WHERE id=answered.actor->>'id' AND account_status='active' AND NOT must_change_password)
        OR NOT EXISTS(SELECT 1 FROM jsonb_array_elements(answered.authority_snapshot->'witnesses') authority WHERE authority->>'kind' IN ('project_membership','project_administrator') OR (authority->>'kind'='company_grant' AND authority->>'action'='assignments:answer'))
        OR NOT coalesce(answer->>'responseSha256' ~ '^[a-f0-9]{64}$',false)
        OR NOT coalesce(answer->>'principalKey' ~ '^[a-f0-9]{64}$',false)
        OR NOT coalesce(answer->>'requestDigest' ~ '^[a-f0-9]{64}$',false)
        OR NOT coalesce(answer->>'requestKey' ~ '^[A-Za-z0-9._:-]{8,128}$',false)
        OR answer->>'acceptedAt' IS DISTINCT FROM to_char(NEW.responded_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
        OR octet_length(answer::text)>8192 OR octet_length(NEW.response::text)>32768 OR jsonb_typeof(NEW.response)<>'object' OR NEW.response ? '_agentResume'
        OR OLD.activation_state<>'active' OR OLD.superseded_at IS NOT NULL OR OLD.responded_at IS NOT NULL OR OLD.response IS NOT NULL
        OR assignment.status<>'waiting_input' OR assignment.input_revision<>OLD.specialist_input_revision
        OR NEW.specialist_answer_input_revision<>assignment.input_revision+1
        OR source_execution.status<>'NeedsInputIdle' OR NOT ((source_execution.run_kind='agent' AND source_execution.agent_kind='operational' AND NEW.schema ? 'agentPrompt') OR (source_execution.run_kind='flow' AND NEW.schema ? 'flowQuestion' AND EXISTS(SELECT 1 FROM node_attempts node WHERE node.id=NEW.schema->'flowQuestion'->>'nodeAttemptId' AND node.run_id=NEW.run_id AND node.node_id=NEW.step_id AND node.status='NeedsInput' AND node.action_resume->>'kind'='clarification' AND node.action_resume->>'questionId'=NEW.id)))
        OR answered.assignment_id IS NULL OR original.assignment_id IS NULL
        OR answered.standing_definition IS DISTINCT FROM original.standing_definition OR answered.scheduled_request IS DISTINCT FROM original.scheduled_request
        OR NOT coalesce(answered.source_restrictions @> (OLD.schema->'assignmentQuestion'->'sourceRestrictions'),false)
        OR NOT specialist_run_has_input(NEW.run_id,assignment.id,original.revision,original.digest)
      ) IS NOT FALSE THEN
        RAISE EXCEPTION 'Clarification answer requires its exact current subject, human attribution and retained next input'
          USING ERRCODE='23514',CONSTRAINT='hitl_specialist_question_answer';
      END IF;
    ELSIF NEW.specialist_answer IS DISTINCT FROM OLD.specialist_answer THEN
      RAISE EXCEPTION 'Clarification receipt requires its exact first retained answer'
        USING ERRCODE='23514',CONSTRAINT='hitl_specialist_question_answer';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.specialist_assignment_id IS NULL THEN
    IF NEW.specialist_answer IS NOT NULL THEN RAISE EXCEPTION 'Legacy decisions cannot invent a native answer' USING ERRCODE='23514',CONSTRAINT='hitl_specialist_question_answer'; END IF;
    RETURN NEW;
  END IF;
  subject:=NEW.schema->'assignmentQuestion';
  IF subject IS NULL OR jsonb_typeof(subject)<>'object' THEN
    RAISE EXCEPTION 'Assignment question requires its closed server subject'
      USING ERRCODE='23514',CONSTRAINT='hitl_specialist_question_reference';
  END IF;
  IF (NOT (subject ?& ARRAY['schemaVersion','assignmentId','inputRevision','inputSha256','contextRevision','expectedRevision','principalKey','requestKey','requestDigest','actor','sourceRestrictions'])
    OR subject-ARRAY['schemaVersion','assignmentId','inputRevision','inputSha256','contextRevision','expectedRevision','principalKey','requestKey','requestDigest','actor','sourceRestrictions']<>'{}'::jsonb
    OR subject->'schemaVersion'<>'1'::jsonb
    OR subject->>'assignmentId' IS DISTINCT FROM NEW.specialist_assignment_id
    OR subject->'inputRevision' IS DISTINCT FROM to_jsonb(NEW.specialist_input_revision)
    OR jsonb_typeof(subject->'actor')<>'object' OR jsonb_typeof(subject->'sourceRestrictions')<>'array'
    OR NOT coalesce((subject->>'inputSha256') ~ '^[a-f0-9]{64}$',false)
    OR NOT coalesce((subject->>'principalKey') ~ '^[a-f0-9]{64}$',false)
    OR NOT coalesce((subject->>'requestDigest') ~ '^[a-f0-9]{64}$',false)
    OR NOT coalesce((subject->>'requestKey') ~ '^[A-Za-z0-9._:-]{8,128}$',false)
    OR jsonb_typeof(subject->'contextRevision')<>'number' OR jsonb_typeof(subject->'expectedRevision')<>'number'
    OR NOT coalesce((subject->>'contextRevision') ~ '^(0|[1-9][0-9]{0,9})$',false)
    OR NOT coalesce((subject->>'expectedRevision') ~ '^[1-9][0-9]{0,9}$',false)
    OR octet_length(NEW.schema::text)>131072 OR char_length(NEW.prompt) NOT BETWEEN 1 AND 10000
    OR NEW.prompt !~ '[^[:space:]]' OR NEW.activation_state<>'pending_termination' OR NEW.retrigger_mode<>'agent'
    OR NOT (
      (NOT (NEW.schema ? 'structuredAsk') AND NEW.schema->'schemaVersion'='1'::jsonb AND jsonb_typeof(NEW.schema->'fields')='array')
      OR (NOT (NEW.schema ?| ARRAY['schemaVersion','fields'])
        AND NEW.schema->'structuredAsk'->>'kind'='structured_ask'
        AND NEW.schema->'structuredAsk'->'version' IN ('1'::jsonb,'2'::jsonb)
        AND jsonb_typeof(NEW.schema->'structuredAsk'->'sections')='array')
    )
    OR NEW.schema->>'kind' IS DISTINCT FROM 'agent_question' OR NOT (((NEW.schema ? 'agentPrompt') AND NOT (NEW.schema ? 'flowQuestion') AND NEW.schema->'agentPrompt'->'version'='1'::jsonb) OR ((NEW.schema ? 'flowQuestion') AND NOT (NEW.schema ? 'agentPrompt') AND NEW.schema->'flowQuestion'->'version'='1'::jsonb))
    OR NEW.response IS NOT NULL OR NEW.responded_at IS NOT NULL OR NEW.specialist_answer_input_revision IS NOT NULL OR NEW.specialist_answer IS NOT NULL) IS NOT FALSE THEN
    RAISE EXCEPTION 'Assignment question subject does not match its bounded native contract'
      USING ERRCODE='23514',CONSTRAINT='hitl_specialist_question_reference';
  END IF;
  SELECT * INTO source_execution FROM runs WHERE id=NEW.run_id FOR SHARE;
  SELECT * INTO assignment FROM specialist_assignments WHERE id=NEW.specialist_assignment_id FOR UPDATE;
  SELECT * INTO original FROM specialist_input_revisions WHERE assignment_id=NEW.specialist_assignment_id AND revision=NEW.specialist_input_revision FOR SHARE;
  IF (source_execution.id IS NULL OR assignment.id IS NULL OR original.assignment_id IS NULL
    OR NOT ((source_execution.run_kind='agent' AND source_execution.agent_kind='operational' AND NEW.schema ? 'agentPrompt') OR (source_execution.run_kind='flow' AND NEW.schema ? 'flowQuestion')) OR source_execution.status<>'Running'
    OR ROW(source_execution.project_id,source_execution.company_id) IS DISTINCT FROM ROW(assignment.project_id,assignment.company_id)
    OR (NEW.schema->'structuredAsk'->'version' IS NOT DISTINCT FROM '2'::jsonb AND assignment.project_id IS NULL AND assignment.company_id IS NULL)
    OR assignment.status<>'active' OR assignment.input_revision<>NEW.specialist_input_revision
    OR subject->>'inputSha256' IS DISTINCT FROM original.digest
    OR subject->'contextRevision' IS DISTINCT FROM to_jsonb(assignment.context_revision)
    OR subject->'expectedRevision' IS DISTINCT FROM to_jsonb(assignment.revision)
    OR NOT EXISTS (SELECT 1 FROM specialist_run_links link WHERE link.assignment_id=assignment.id AND link.run_id=source_execution.id AND specialist_run_has_input(link.run_id,assignment.id,original.revision,original.digest) AND link.role IN ('specialist','coordinator','continuation') AND link.work_id IS NULL)
    OR (SELECT count(*) FROM specialist_run_links current_link JOIN runs current_run ON current_run.id=current_link.run_id
      WHERE current_link.assignment_id=assignment.id AND specialist_run_has_input(current_link.run_id,assignment.id,original.revision,original.digest)
        AND current_link.role IN ('specialist','coordinator','continuation') AND current_link.work_id IS NULL
        AND current_run.status IN ('Pending','Running','NeedsInput','NeedsInputIdle','WaitingOnChildren','Review'))<>1
    OR source_execution.knowledge_access->>'state' IS DISTINCT FROM 'complete'
    OR NOT coalesce((source_execution.knowledge_access->'restrictions') @> (subject->'sourceRestrictions'),false)
    OR NOT coalesce(subject->'sourceRestrictions' @> jsonb_build_array(jsonb_build_object('kind','assignment_input','assignmentId',assignment.id,'inputRevision',original.revision,'inputSha256',original.digest)),false)
    OR NOT ((source_execution.run_kind='agent' AND EXISTS (
      SELECT 1 FROM execution_commands command
      JOIN agent_turns turn ON turn.id=NEW.schema->'agentPrompt'->>'turnId' AND turn.command_id=command.id
      JOIN execution_assignments fence ON fence.id=source_execution.execution_assignment_id AND fence.run_id=source_execution.id AND fence.state='active' AND fence.epoch=command.assignment_epoch
      JOIN run_session_incarnations incarnation ON incarnation.id=turn.incarnation_id AND incarnation.host_session_id=command.target_session_id
      WHERE command.id=NEW.schema->'agentPrompt'->>'commandId' AND command.run_id=source_execution.id
        AND command.kind='session.prompt' AND command.owner_kind='agent_turn'
        AND command.execution_assignment_id=fence.id AND turn.execution_assignment_id=fence.id AND turn.state='dispatched'
        AND NEW.schema->'agentPrompt'->>'assignmentId'=fence.id AND NEW.schema->'agentPrompt'->>'incarnationId'=incarnation.id
        AND NEW.schema->'agentPrompt'->'promptOrdinal'=to_jsonb(turn.ordinal)
        AND NEW.schema->>'supervisorSessionId'=command.target_session_id
    )) OR (source_execution.run_kind='flow' AND EXISTS (
      SELECT 1 FROM execution_commands command
      JOIN node_attempts node ON node.id=NEW.schema->'flowQuestion'->>'nodeAttemptId'
        AND node.run_id=source_execution.id AND node.node_id=source_execution.current_step_id AND node.node_id=NEW.step_id
        AND node.status='Running' AND node.node_type IN ('ai_coding','orchestrator')
        AND node.action_prompt_ordinal=(NEW.schema->'flowQuestion'->>'promptOrdinal')::integer
      JOIN execution_assignments fence ON fence.id=source_execution.execution_assignment_id AND fence.run_id=source_execution.id AND fence.state='active' AND fence.epoch=command.assignment_epoch
      JOIN run_session_incarnations incarnation ON incarnation.id=NEW.schema->'flowQuestion'->>'incarnationId'
        AND incarnation.run_id=source_execution.id AND incarnation.execution_assignment_id=fence.id
        AND incarnation.execution_host_id=command.execution_host_id AND incarnation.assignment_epoch=fence.epoch
        AND incarnation.host_session_id=command.target_session_id AND incarnation.acp_session_id IS NOT NULL
      WHERE command.id=NEW.schema->'flowQuestion'->>'commandId' AND command.run_id=source_execution.id
        AND command.kind='session.prompt' AND command.owner_kind='flow_node_attempt' AND command.state='accepted'
        AND command.execution_assignment_id=fence.id AND node.execution_assignment_id=fence.id
        AND command.owner_ref->>'nodeAttemptId'=node.id AND command.owner_ref->'promptOrdinal'=to_jsonb(node.action_prompt_ordinal)
        AND command.owner_ref->>'assignmentId'=fence.id AND command.owner_ref->'assignmentEpoch'=to_jsonb(fence.epoch)
        AND command.owner_ref->>'incarnationId'=incarnation.id
        AND command.owner_ref->>'variant' IN ('node','permission_resume')
        AND NEW.schema->'flowQuestion'->>'assignmentId'=fence.id AND NEW.schema->>'supervisorSessionId'=command.target_session_id
    )))
    ) IS NOT FALSE THEN
    RAISE EXCEPTION 'Assignment question requires its exact active appointment, input, source capture and owned prompt'
      USING ERRCODE='23514',CONSTRAINT='hitl_specialist_question_reference';
  END IF;
  IF (NOT (subject->'actor' ?& ARRAY['kind','id','runId','attemptId'])
    OR (subject->'actor')-ARRAY['kind','id','runId','attemptId']<>'{}'::jsonb
    OR jsonb_typeof(subject->'actor'->'id')<>'string'
    OR char_length(subject->'actor'->>'id') NOT BETWEEN 1 AND 192
    OR NOT (
      (subject->'actor'->>'kind'='user' AND subject->'actor'->'runId'='null'::jsonb AND subject->'actor'->'attemptId'='null'::jsonb AND EXISTS(SELECT 1 FROM users WHERE id=subject->'actor'->>'id' AND account_status='active' AND NOT must_change_password))
      OR (source_execution.run_kind='agent' AND subject->'actor'->>'kind'='agent' AND subject->'actor'->>'id'=source_execution.source_agent_id AND subject->'actor'->>'runId'=source_execution.id AND subject->'actor'->'attemptId'='null'::jsonb)
      OR (source_execution.run_kind='flow' AND subject->'actor'->>'kind'='agent' AND subject->'actor'->>'runId'=source_execution.id AND EXISTS(
        SELECT 1 FROM node_attempts node WHERE node.id=NEW.schema->'flowQuestion'->>'nodeAttemptId' AND node.run_id=source_execution.id
          AND subject->'actor'->>'attemptId'=node.id AND subject->'actor'->>'id'=node.knowledge_actor->>'agentId'
      ))
    )) IS NOT FALSE THEN
    RAISE EXCEPTION 'Assignment question attribution requires its actual user or executing professional'
      USING ERRCODE='23514',CONSTRAINT='hitl_specialist_question_reference';
  END IF;
  RETURN NEW;
END $function$;
