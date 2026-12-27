ALTER TABLE "project_host_operations" DROP CONSTRAINT "project_host_operations_shape";--> statement-breakpoint
ALTER TABLE "project_host_operations" ADD CONSTRAINT "project_host_operations_shape" CHECK (("project_host_operations"."purpose" IN
    ('registration_inspect','remote_mutation','config_commit','config_push','flow_link_sync',
     'dependency_setup','mcp_probe','provider_observation','checkout_disposal'))
      AND ("project_host_operations"."consent_epoch" IS NULL OR "project_host_operations"."consent_epoch">=0)
      AND ("project_host_operations"."grant_revision" IS NULL OR "project_host_operations"."grant_revision">=1)
      AND ("project_host_operations"."source_revision" IS NULL OR "project_host_operations"."source_revision">=0)
      AND ("project_host_operations"."checkout_generation" IS NULL OR "project_host_operations"."checkout_generation" > 0)
      AND ("project_host_operations"."request_digest" ~ '^[a-f0-9]{64}$')
      AND (jsonb_typeof("project_host_operations"."request_payload")='object' AND octet_length("project_host_operations"."request_payload"::text)<=1048576)
      AND ("project_host_operations"."state" IN ('queued','delivering','accepted','succeeded','failed','reconciliation_required','cancelled'))
      AND ("project_host_operations"."max_attempts" > 0)
      AND ("project_host_operations"."receipt_digest" IS NULL OR "project_host_operations"."receipt_digest" ~ '^[a-f0-9]{64}$')
      AND (num_nonnulls("project_host_operations"."project_id", "project_host_operations"."registration_intent_id")=1 AND num_nonnulls("project_host_operations"."actor_user_id","project_host_operations"."service_owner_ref")=1)
      AND (("project_host_operations"."purpose"='registration_inspect')=("project_host_operations"."registration_intent_id" IS NOT NULL))
      AND ((("project_host_operations"."registration_intent_id" IS NOT NULL AND "project_host_operations"."actor_user_id" IS NOT NULL AND "project_host_operations"."consent_epoch" IS NOT NULL
          AND "project_host_operations"."grant_revision" IS NULL AND "project_host_operations"."source_revision" IS NULL)
      OR ("project_host_operations"."project_id" IS NOT NULL AND "project_host_operations"."grant_revision" IS NOT NULL AND "project_host_operations"."source_revision" IS NOT NULL AND "project_host_operations"."consent_epoch" IS NULL)) IS TRUE)
      AND ("project_host_operations"."purpose" NOT IN ('remote_mutation','config_commit','config_push','flow_link_sync','checkout_disposal')
      OR "project_host_operations"."checkout_generation" IS NOT NULL)
      AND ("project_host_operations"."attempts" BETWEEN 0 AND "project_host_operations"."max_attempts")
      AND (("project_host_operations"."claim_token" IS NULL)=("project_host_operations"."lease_expires_at" IS NULL))
      AND ("project_host_operations"."state"<>'delivering' OR "project_host_operations"."claim_token" IS NOT NULL)
      AND ("project_host_operations"."state"<>'accepted' OR "project_host_operations"."accepted_at" IS NOT NULL)
      AND ("project_host_operations"."state" NOT IN ('succeeded','failed','cancelled') OR "project_host_operations"."claim_token" IS NULL)
      AND ("project_host_operations"."state" IN ('succeeded','failed','cancelled') OR "project_host_operations"."next_attempt_at" IS NOT NULL)
      AND ("project_host_operations"."state"<>'cancelled' OR "project_host_operations"."accepted_at" IS NULL)
      AND ("project_host_operations"."state"<>'succeeded' OR ("project_host_operations"."accepted_at" IS NOT NULL AND "project_host_operations"."applied_at" IS NOT NULL AND "project_host_operations"."receipt_digest" IS NOT NULL))
      AND ("project_host_operations"."applied_at" IS NULL OR "project_host_operations"."completed_at" IS NOT NULL)
      AND ("project_host_operations"."retired_at" IS NULL OR "project_host_operations"."applied_at" IS NOT NULL OR "project_host_operations"."state"='cancelled'));
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.guard_isolation_binding()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
DECLARE
  command public.execution_commands%ROWTYPE;
  operation public.project_host_operations%ROWTYPE;
  decision jsonb;
  target jsonb;
  intent_owner jsonb;
  expected_owner jsonb;
  command_payload jsonb;
  receipt_retired_at timestamptz;
BEGIN
  PERFORM public.assert_isolation_writer();
  IF TG_OP = 'DELETE' THEN
    IF OLD.state <> 'retired' OR OLD.compacted_at IS NULL
       OR EXISTS (SELECT 1 FROM public.execution_commands WHERE id=OLD.command_id)
       OR EXISTS (SELECT 1 FROM public.project_host_operations WHERE id=OLD.operation_id) THEN
      RAISE check_violation USING MESSAGE='Isolation evidence still has a retained owner', CONSTRAINT='isolation_binding_immutable';
    END IF;
    RETURN OLD;
  END IF;
  IF TG_OP = 'UPDATE' THEN
    IF (to_jsonb(NEW) - ARRAY['isolation_intent','execution_id','incarnation_id','driver','applied_digest','applied_at',
         'state','hold_reason','stop_requested_at','retirement_kind','retirement_digest','physical_retired_at',
         'next_retry_at','claim_token','claim_expires_at','compacted_at'])
        IS DISTINCT FROM (to_jsonb(OLD) - ARRAY['isolation_intent','execution_id','incarnation_id','driver','applied_digest','applied_at',
         'state','hold_reason','stop_requested_at','retirement_kind','retirement_digest','physical_retired_at',
         'next_retry_at','claim_token','claim_expires_at','compacted_at'])
       OR (OLD.execution_id IS NOT NULL AND NEW.execution_id IS DISTINCT FROM OLD.execution_id)
       OR (OLD.applied_at IS NOT NULL AND ROW(NEW.incarnation_id,NEW.driver,NEW.applied_digest,NEW.applied_at)
             IS DISTINCT FROM ROW(OLD.incarnation_id,OLD.driver,OLD.applied_digest,OLD.applied_at))
       OR (OLD.stop_requested_at IS NOT NULL AND NEW.stop_requested_at IS DISTINCT FROM OLD.stop_requested_at)
       OR (OLD.state='retired' AND ROW(NEW.state,NEW.retirement_kind,NEW.retirement_digest,NEW.physical_retired_at,
              NEW.execution_id,NEW.incarnation_id,NEW.driver,NEW.applied_digest,NEW.applied_at,NEW.stop_requested_at)
             IS DISTINCT FROM ROW(OLD.state,OLD.retirement_kind,OLD.retirement_digest,OLD.physical_retired_at,
              OLD.execution_id,OLD.incarnation_id,OLD.driver,OLD.applied_digest,OLD.applied_at,OLD.stop_requested_at))
       OR (OLD.state <> 'pending' AND NEW.state = 'pending') THEN
      RAISE check_violation USING MESSAGE='Isolation identity and evidence are immutable', CONSTRAINT='isolation_binding_immutable';
    END IF;
  ELSIF NEW.state <> 'pending' OR NEW.execution_id IS NOT NULL OR NEW.stop_requested_at IS NOT NULL THEN
    RAISE check_violation USING MESSAGE='New isolation binding starts pending', CONSTRAINT='isolation_binding_immutable';
  END IF;

  IF NEW.command_id IS NOT NULL THEN
    SELECT * INTO command FROM public.execution_commands WHERE id=NEW.command_id;
    IF NOT FOUND THEN RAISE foreign_key_violation USING MESSAGE='Missing isolation command owner', CONSTRAINT='isolation_binding_command_fk'; END IF;
    receipt_retired_at := command.retired_at;
  ELSE
    SELECT * INTO operation FROM public.project_host_operations WHERE id=NEW.operation_id;
    IF NOT FOUND THEN RAISE foreign_key_violation USING MESSAGE='Missing isolation operation owner', CONSTRAINT='isolation_binding_operation_fk'; END IF;
    receipt_retired_at := operation.retired_at;
  END IF;
  IF TG_OP = 'UPDATE' AND (NEW.isolation_intent IS DISTINCT FROM OLD.isolation_intent
                         OR NEW.compacted_at IS DISTINCT FROM OLD.compacted_at) THEN
    IF OLD.compacted_at IS NOT NULL OR OLD.state <> 'retired' OR NEW.isolation_intent IS NOT NULL
       OR NEW.compacted_at IS NULL OR NEW.compacted_at IS DISTINCT FROM receipt_retired_at
       OR (NEW.command_id IS NOT NULL AND (command.create_intent IS NOT NULL OR command.request_canonical_json IS NOT NULL
           OR command.receipt_evidence IS NOT NULL
           OR (command.kind = 'workspace.run' AND command.payload ? 'isolationIntent')))
       OR (NEW.operation_id IS NOT NULL AND (operation.request_payload ? 'isolationIntent'
           OR operation.receipt_ref IS NOT NULL)) THEN
      RAISE check_violation USING MESSAGE='Compaction requires the matching retired receipt', CONSTRAINT='isolation_binding_immutable';
    END IF;
  END IF;

  IF TG_OP = 'UPDATE' THEN
    IF OLD.applied_at IS NULL AND NEW.applied_at IS NOT NULL THEN
      IF NEW.state <> 'applied' OR NOT public.isolation_target_is_current(NEW)
         OR (NEW.operation_id IS NOT NULL AND operation.retired_at IS NOT NULL) THEN
        RAISE check_violation USING MESSAGE='Application requires a current isolation owner', CONSTRAINT='isolation_binding_address';
      END IF;
    END IF;
    RETURN NEW;
  END IF;

  target := NEW.isolation_intent->'target';
  intent_owner := NEW.isolation_intent->'owner';
  IF NOT public.isolation_target_is_current(NEW)
     OR target->>'hostKey' IS DISTINCT FROM NEW.host_key OR target->>'storeId' IS DISTINCT FROM NEW.host_store_id
     OR target->>'bootId' IS DISTINCT FROM NEW.host_boot_id OR target->>'capabilityDigest' IS DISTINCT FROM NEW.capability_digest
     OR target->'workspace' IS DISTINCT FROM (CASE WHEN NEW.workspace_handle IS NULL THEN 'null'::jsonb
         ELSE jsonb_build_object('id',NEW.workspace_handle,'generation',NEW.workspace_generation) END)
     OR NEW.isolation_intent->>'policyDigest' IS DISTINCT FROM NEW.policy_digest
     OR NEW.isolation_intent->>'authorityDigest' IS DISTINCT FROM NEW.authority_digest THEN
    RAISE check_violation USING MESSAGE='Isolation target differs from its authenticated host and command', CONSTRAINT='isolation_binding_address';
  END IF;
  IF NEW.command_id IS NOT NULL THEN
    expected_owner := jsonb_build_object('kind',NEW.owner_kind,'runId',NEW.run_id,'commandId',NEW.command_id,
      'assignmentId',NEW.assignment_id,'assignmentEpoch',NEW.assignment_epoch);
    IF NEW.owner_kind='acp_session' THEN
      expected_owner := expected_owner || jsonb_build_object('slot',NEW.slot_key);
      decision := public.isolation_run_slot(public.isolation_run_decisions(NEW.run_id),NEW.slot_key);
      command_payload := command.create_intent->'requestCanonicalJson';
      IF command.kind <> 'session.create' OR command.create_intent->'isolationIntent' IS DISTINCT FROM NEW.isolation_intent
         OR command.create_intent->'generation' IS DISTINCT FROM to_jsonb(NEW.create_generation)
         OR command.create_intent->>'requestSha256' IS DISTINCT FROM NEW.request_digest
         OR (command_payload #>> '{}')::jsonb#>>'{payload,sessionName}' IS DISTINCT FROM NEW.session_name
         OR (command_payload #>> '{}')::jsonb#>>'{payload,executionWorkspaceId}' IS DISTINCT FROM NEW.workspace_handle
         OR (command_payload #>> '{}')::jsonb#>>'{fence,hostKey}' IS DISTINCT FROM NEW.host_key
         OR (command_payload #>> '{}')::jsonb#>'{payload,isolationIntent}' IS DISTINCT FROM NEW.isolation_intent THEN
        RAISE check_violation USING MESSAGE='Protected ACP create command differs from its isolation binding', CONSTRAINT='isolation_binding_address';
      END IF;
    ELSE
      decision := public.isolation_run_decisions(NEW.run_id)->'workspace';
      IF command.kind <> 'workspace.run' OR command.target_session_id IS DISTINCT FROM NEW.workspace_handle
         OR command.payload->'generation' IS DISTINCT FROM to_jsonb(NEW.workspace_generation)
         OR command.payload->'isolationIntent' IS DISTINCT FROM NEW.isolation_intent
         OR public.isolation_workspace_request_digest(command,NEW.host_key) IS DISTINCT FROM NEW.request_digest THEN
        RAISE check_violation USING MESSAGE='Workspace command differs from its isolation binding', CONSTRAINT='isolation_binding_address';
      END IF;
    END IF;
  ELSE
    expected_owner := jsonb_build_object('kind',NEW.owner_kind,'operationId',NEW.operation_id,
      'scope',jsonb_build_object('kind','project','projectId',operation.project_id));
    decision := operation.isolation_decision;
    IF operation.project_id IS NULL OR operation.purpose IS DISTINCT FROM
         (CASE WHEN NEW.owner_kind='project_setup' THEN 'dependency_setup' ELSE 'mcp_probe' END)
       OR operation.request_digest IS DISTINCT FROM NEW.request_digest
       OR operation.request_payload->'isolationIntent' IS DISTINCT FROM NEW.isolation_intent
       OR NEW.workspace_handle IS NOT NULL THEN
      RAISE check_violation USING MESSAGE='Project operation differs from its isolation binding', CONSTRAINT='isolation_binding_address';
    END IF;
  END IF;
  IF intent_owner IS DISTINCT FROM expected_owner OR decision->'required' IS DISTINCT FROM 'true'::jsonb
     OR decision->'policy' IS DISTINCT FROM NEW.isolation_intent->'policy'
     OR decision->>'policyDigest' IS DISTINCT FROM NEW.policy_digest
     OR decision#>>'{sourceRevisions,authorityDigest}' IS DISTINCT FROM NEW.authority_digest THEN
    RAISE check_violation USING MESSAGE='Isolation intent differs from the admitted decision', CONSTRAINT='isolation_binding_address';
  END IF;
  RETURN NEW;
END $function$;
