CREATE TABLE "runner_isolation_revision_floors" (
	"runner_id" text PRIMARY KEY NOT NULL,
	"min_revision" bigint NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "runner_isolation_revision_floors_shape_ck" CHECK (length("runner_isolation_revision_floors"."runner_id") BETWEEN 1 AND 256 AND "runner_isolation_revision_floors"."min_revision" BETWEEN 1 AND 9007199254740991)
);
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.guard_isolation_settings()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
DECLARE
  mode text;
  floor_rev bigint;
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF TG_TABLE_NAME = 'platform_runtime_settings' THEN
      IF OLD.id = 'singleton'
         AND (OLD.isolation_revision > 0 OR OLD.isolation_admission_state <> 'prepare') THEN
        RAISE EXCEPTION 'The isolation settings singleton has a retained writer floor'
          USING ERRCODE='23514', CONSTRAINT='isolation_settings_immutable';
      END IF;
    ELSIF TG_TABLE_NAME = 'platform_acp_runners' THEN
      PERFORM pg_advisory_xact_lock(hashtextextended('maister.isolation.runner:' || OLD.id, 0));
      INSERT INTO public.runner_isolation_revision_floors (runner_id, min_revision, updated_at)
      VALUES (OLD.id, OLD.isolation_revision + 1, now())
      ON CONFLICT (runner_id) DO UPDATE
        SET min_revision = GREATEST(public.runner_isolation_revision_floors.min_revision, EXCLUDED.min_revision),
            updated_at = now();
    END IF;
    RETURN OLD;
  END IF;

  IF TG_TABLE_NAME = 'platform_runtime_settings' THEN
    IF TG_OP='INSERT' AND NEW.id='singleton'
       AND NOT EXISTS (SELECT 1 FROM public.platform_runtime_settings WHERE id='singleton') THEN
      PERFORM pg_advisory_xact_lock(hashtextextended('maister.isolation.settings.singleton',0));
    END IF;
    mode := NEW.isolation_admission_state;
    IF TG_OP = 'UPDATE' AND OLD.isolation_admission_state IS DISTINCT FROM mode THEN
      PERFORM public.assert_isolation_writer();
      IF OLD.id <> 'singleton' OR NEW.id <> OLD.id OR mode = 'prepare'
         OR (OLD.isolation_admission_state = 'prepare' AND mode <> 'active') THEN
        RAISE EXCEPTION 'Invalid transition of the retained isolation writer floor'
          USING ERRCODE='23514', CONSTRAINT='isolation_settings_immutable';
      END IF;
    ELSIF TG_OP = 'INSERT' AND mode <> 'prepare' THEN
      RAISE EXCEPTION 'Initialize the isolation singleton in prepare'
        USING ERRCODE='23514', CONSTRAINT='isolation_settings_immutable';
    END IF;
    IF TG_OP = 'UPDATE' AND OLD.id = 'singleton' AND NEW.id <> OLD.id THEN
      RAISE EXCEPTION 'The isolation settings singleton id is immutable'
        USING ERRCODE='23514', CONSTRAINT='isolation_settings_immutable';
    END IF;
  END IF;

  IF TG_TABLE_NAME = 'platform_acp_runners' AND TG_OP = 'INSERT' THEN
    PERFORM pg_advisory_xact_lock(hashtextextended('maister.isolation.runner:' || NEW.id, 0));
    SELECT min_revision INTO floor_rev
      FROM public.runner_isolation_revision_floors
     WHERE runner_id = NEW.id;
    floor_rev := coalesce(floor_rev, 0);
    IF floor_rev > 0 THEN
      IF NEW.isolation_policy IS NULL AND NEW.isolation_revision = 0 THEN
        NEW.isolation_revision := floor_rev;
        RETURN NEW;
      END IF;
      IF NEW.isolation_policy IS NULL AND NEW.isolation_revision = floor_rev THEN
        RETURN NEW;
      END IF;
      PERFORM public.assert_isolation_writer();
      IF NEW.isolation_revision <> floor_rev + 1 THEN
        RAISE EXCEPTION 'An isolation settings edit must advance exactly one revision'
          USING ERRCODE='23514', CONSTRAINT='isolation_settings_revision';
      END IF;
      mode := coalesce((SELECT isolation_admission_state FROM public.platform_runtime_settings WHERE id='singleton'),'prepare');
      IF mode = 'prepare' AND NEW.isolation_policy IS NOT NULL AND NEW.isolation_policy->'required' = 'true'::jsonb THEN
        RAISE EXCEPTION 'Requirements can be set after the isolation writer floor activates'
          USING ERRCODE='23514', CONSTRAINT='isolation_admission_disabled';
      END IF;
      RETURN NEW;
    END IF;
  END IF;

  IF (TG_OP = 'INSERT' AND (NEW.isolation_revision <> 0 OR NEW.isolation_policy IS NOT NULL))
     OR (TG_OP = 'UPDATE' AND ROW(OLD.isolation_revision,OLD.isolation_policy)
                             IS DISTINCT FROM ROW(NEW.isolation_revision,NEW.isolation_policy)) THEN
    PERFORM public.assert_isolation_writer();
    IF (TG_OP = 'INSERT' AND NEW.isolation_revision <> 1)
       OR (TG_OP = 'UPDATE' AND NEW.isolation_revision <> OLD.isolation_revision + 1) THEN
      RAISE EXCEPTION 'An isolation settings edit must advance exactly one revision'
        USING ERRCODE='23514', CONSTRAINT='isolation_settings_revision';
    END IF;
    IF mode IS NULL THEN
      mode := coalesce((SELECT isolation_admission_state FROM public.platform_runtime_settings WHERE id='singleton'),'prepare');
    END IF;
    IF mode = 'prepare' AND NEW.isolation_policy->'required' = 'true'::jsonb THEN
      RAISE EXCEPTION 'Requirements can be set after the isolation writer floor activates'
        USING ERRCODE='23514', CONSTRAINT='isolation_admission_disabled';
    END IF;
  END IF;
  RETURN NEW;
END $function$;
--> statement-breakpoint
DROP TRIGGER IF EXISTS runner_isolation_settings_guard ON public.platform_acp_runners;
--> statement-breakpoint
CREATE TRIGGER runner_isolation_settings_guard BEFORE INSERT OR UPDATE OR DELETE ON public.platform_acp_runners
  FOR EACH ROW EXECUTE FUNCTION public.guard_isolation_settings();
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.guard_project_operation_source()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
DECLARE
  compacting_protected boolean := false;
BEGIN
  IF TG_OP='INSERT' THEN
    IF NEW.state<>'queued' OR NEW.attempts<>0 OR NEW.claim_token IS NOT NULL OR
      NEW.deadline_at<=NEW.created_at OR NEW.accepted_at IS NOT NULL OR NEW.completed_at IS NOT NULL OR
      (NEW.registration_intent_id IS NOT NULL AND NOT EXISTS (
        SELECT FROM project_registration_intents i WHERE i.id=NEW.registration_intent_id
          AND i.actor_user_id=NEW.actor_user_id AND i.execution_host_id=NEW.execution_host_id
          AND i.expected_store_id=NEW.host_store_id AND i.consent_epoch=NEW.consent_epoch
          AND i.expires_at>clock_timestamp() AND i.state IN ('inspecting','reviewed') FOR SHARE))
      OR (NEW.project_id IS NOT NULL AND NOT EXISTS (
        SELECT FROM execution_host_project_grants g
        JOIN execution_host_enrollments e ON e.host_id=g.host_id
        JOIN projects p ON p.id=g.project_id
        WHERE g.host_id=NEW.execution_host_id AND g.project_id=NEW.project_id
          AND g.revision=NEW.grant_revision AND e.store_id=NEW.host_store_id
          AND g.source_revision=NEW.source_revision::text
          AND (NEW.purpose='checkout_disposal' OR
            (g.revoked_at IS NULL AND g.binding_ack_action='install' AND g.applied_at IS NOT NULL
              AND e.credential_revoked_at IS NULL AND p.execution_host_source_revision=NEW.source_revision))
          FOR SHARE OF g,e,p)) THEN
      RAISE EXCEPTION USING ERRCODE='23514', CONSTRAINT='project_operation_owner',
        MESSAGE='A project operation needs a current scoped reservation';
    END IF;
  ELSE
    compacting_protected := OLD.retired_at IS NULL AND NEW.retired_at IS NOT NULL
      AND OLD.isolation_capture_version = 1
      AND OLD.purpose IN ('dependency_setup','mcp_probe')
      AND OLD.isolation_decision->>'required' = 'true'
      AND OLD.state IN ('succeeded','cancelled','failed');
    IF ROW(NEW.id,NEW.project_id,NEW.registration_intent_id,NEW.scoped_key,NEW.purpose,NEW.actor_user_id,
        NEW.service_owner_ref,NEW.execution_host_id,NEW.host_store_id,NEW.consent_epoch,NEW.grant_revision,
        NEW.source_revision,NEW.checkout_generation,NEW.request_digest,
        (CASE WHEN compacting_protected AND NEW.request_payload = OLD.request_payload - 'isolationIntent'
              THEN OLD.request_payload ELSE NEW.request_payload END),
        NEW.max_attempts,NEW.deadline_at,NEW.created_at) IS DISTINCT FROM
      ROW(OLD.id,OLD.project_id,OLD.registration_intent_id,OLD.scoped_key,OLD.purpose,OLD.actor_user_id,
        OLD.service_owner_ref,OLD.execution_host_id,OLD.host_store_id,OLD.consent_epoch,OLD.grant_revision,
        OLD.source_revision,OLD.checkout_generation,OLD.request_digest,OLD.request_payload,OLD.max_attempts,
        OLD.deadline_at,OLD.created_at)
      OR NEW.attempts<OLD.attempts OR NEW.attempts>OLD.attempts+1
      OR (OLD.accepted_at IS NOT NULL AND OLD.accepted_at IS DISTINCT FROM NEW.accepted_at)
      OR (OLD.completed_at IS NOT NULL AND OLD.completed_at IS DISTINCT FROM NEW.completed_at)
      OR (OLD.applied_at IS NOT NULL AND OLD.applied_at IS DISTINCT FROM NEW.applied_at)
      OR (OLD.retired_at IS NOT NULL AND OLD.retired_at IS DISTINCT FROM NEW.retired_at)
      OR (OLD.receipt_digest IS NOT NULL AND OLD.receipt_digest IS DISTINCT FROM NEW.receipt_digest)
      OR (OLD.state IN ('succeeded','cancelled','failed') AND (
          (CASE WHEN compacting_protected THEN
            (to_jsonb(OLD)-ARRAY['retired_at','updated_at','next_attempt_at','request_payload','receipt_ref'])
              IS DISTINCT FROM (to_jsonb(NEW)-ARRAY['retired_at','updated_at','next_attempt_at','request_payload','receipt_ref'])
            OR NEW.request_payload IS DISTINCT FROM (OLD.request_payload - 'isolationIntent')
            OR NEW.receipt_ref IS NOT NULL
          ELSE
            (to_jsonb(OLD)-ARRAY['retired_at','updated_at','next_attempt_at'])
              IS DISTINCT FROM (to_jsonb(NEW)-ARRAY['retired_at','updated_at','next_attempt_at'])
          END)
          OR (NEW.next_attempt_at IS DISTINCT FROM OLD.next_attempt_at
            AND NOT (OLD.retired_at IS NULL AND NEW.retired_at IS NOT NULL AND NEW.next_attempt_at IS NULL))))
      OR (NEW.state='cancelled' AND OLD.state NOT IN ('queued','cancelled'))
      OR (NEW.state='queued' AND OLD.state NOT IN ('queued','delivering')) THEN
      RAISE EXCEPTION USING ERRCODE='23514', CONSTRAINT='project_operation_identity',
        MESSAGE='Project operation scope, request and original receipts are immutable';
    END IF;
  END IF;
  RETURN NEW;
END $function$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.guard_project_operation_settlement()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
DECLARE
  compacting_protected boolean := false;
BEGIN
  IF TG_OP='DELETE' THEN
    IF (OLD.retired_at IS NULL AND OLD.state<>'cancelled')
       OR OLD.deadline_at>=clock_timestamp() THEN
      RAISE EXCEPTION USING ERRCODE='23514', MESSAGE='Project operation still required for settlement or replay';
    END IF;
    RETURN OLD;
  END IF;
  compacting_protected := OLD.retired_at IS NULL AND NEW.retired_at IS NOT NULL
    AND OLD.isolation_capture_version = 1
    AND OLD.purpose IN ('dependency_setup','mcp_probe')
    AND OLD.isolation_decision->>'required' = 'true'
    AND OLD.state IN ('succeeded','cancelled','failed');
  IF (NEW.state='delivering' AND OLD.state NOT IN ('queued','delivering'))
     OR (OLD.state='queued' AND NEW.state NOT IN ('queued','delivering','cancelled'))
     OR (NEW.attempts<>OLD.attempts AND (OLD.state<>'queued' OR NEW.state<>'delivering'))
     OR (NEW.state='delivering' AND OLD.state='queued' AND
       (NEW.attempts<>OLD.attempts+1 OR NEW.deadline_at<=clock_timestamp()))
     OR (OLD.completed_at IS NOT NULL AND OLD.receipt_ref IS DISTINCT FROM NEW.receipt_ref
       AND NOT (compacting_protected AND NEW.receipt_ref IS NULL))
     OR (NEW.applied_at IS NOT NULL AND (NEW.state NOT IN ('succeeded','failed') OR NEW.receipt_digest IS NULL))
     OR (NEW.state='failed' AND NEW.applied_at IS NULL) THEN
    RAISE EXCEPTION USING ERRCODE='23514', MESSAGE='Invalid project operation settlement transition';
  END IF;
  RETURN NEW;
END $function$;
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
           OR command.receipt_evidence IS NOT NULL))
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
