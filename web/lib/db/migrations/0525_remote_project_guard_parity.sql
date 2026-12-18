ALTER TABLE "project_host_operations" DROP CONSTRAINT "project_host_operations_shape";--> statement-breakpoint
ALTER TABLE "project_registration_intents" DROP CONSTRAINT "project_registration_intents_shape";--> statement-breakpoint
ALTER TABLE "project_registration_tombstones" DROP CONSTRAINT "project_registration_tombstones_shape";--> statement-breakpoint
ALTER TABLE "retained_workspace_captures" DROP CONSTRAINT "retained_workspace_captures_assignment_id_execution_assignments_id_fk";--> statement-breakpoint
ALTER TABLE "retained_workspace_captures" DROP CONSTRAINT "retained_workspace_captures_object_id_execution_runtime_objects_id_fk";--> statement-breakpoint
ALTER TABLE "retained_workspace_captures" DROP CONSTRAINT "retained_workspace_captures_workspace_id_workspaces_id_fk";--> statement-breakpoint
ALTER TABLE "retained_workspace_captures" DROP CONSTRAINT "retained_workspace_captures_execution_host_id_execution_hosts_id_fk";--> statement-breakpoint
ALTER TABLE "scratch_attachments" DROP CONSTRAINT "scratch_attachments_message_id_run_messages_id_fk";--> statement-breakpoint
ALTER TABLE "scratch_turn_input_bytes" DROP CONSTRAINT "scratch_turn_input_bytes_item_id_scratch_turn_input_items_id_fk";--> statement-breakpoint
ALTER TABLE "scratch_turn_input_captures" DROP CONSTRAINT "scratch_turn_input_captures_message_id_run_messages_id_fk";--> statement-breakpoint
ALTER TABLE "scratch_turn_input_items" DROP CONSTRAINT "scratch_turn_input_items_capture_id_scratch_turn_input_captures_id_fk";--> statement-breakpoint
DROP INDEX "setup_host_resource";--> statement-breakpoint
DROP INDEX "flow_link_projection_revision";--> statement-breakpoint
DROP INDEX "flow_link_parent_target";--> statement-breakpoint
DROP INDEX "project_operation_due";--> statement-breakpoint
ALTER TABLE "retained_workspace_captures" ADD CONSTRAINT "retained_workspace_captures_assignment_id_execution_assignments_id_fk" FOREIGN KEY ("assignment_id") REFERENCES "public"."execution_assignments"("id") ON DELETE cascade ON UPDATE no action NOT VALID;--> statement-breakpoint
ALTER TABLE "retained_workspace_captures" VALIDATE CONSTRAINT "retained_workspace_captures_assignment_id_execution_assignments_id_fk";--> statement-breakpoint
ALTER TABLE "retained_workspace_captures" ADD CONSTRAINT "retained_workspace_captures_object_id_execution_runtime_objects_id_fk" FOREIGN KEY ("object_id") REFERENCES "public"."execution_runtime_objects"("id") ON DELETE cascade ON UPDATE no action NOT VALID;--> statement-breakpoint
ALTER TABLE "retained_workspace_captures" VALIDATE CONSTRAINT "retained_workspace_captures_object_id_execution_runtime_objects_id_fk";--> statement-breakpoint
ALTER TABLE "retained_workspace_captures" ADD CONSTRAINT "retained_workspace_captures_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action NOT VALID;--> statement-breakpoint
ALTER TABLE "retained_workspace_captures" VALIDATE CONSTRAINT "retained_workspace_captures_workspace_id_workspaces_id_fk";--> statement-breakpoint
ALTER TABLE "retained_workspace_captures" ADD CONSTRAINT "retained_workspace_captures_execution_host_id_execution_hosts_id_fk" FOREIGN KEY ("execution_host_id") REFERENCES "public"."execution_hosts"("id") ON DELETE restrict ON UPDATE no action NOT VALID;--> statement-breakpoint
ALTER TABLE "retained_workspace_captures" VALIDATE CONSTRAINT "retained_workspace_captures_execution_host_id_execution_hosts_id_fk";--> statement-breakpoint
CREATE INDEX "project_operation_actor" ON "project_host_operations" USING btree ("actor_user_id") WHERE "project_host_operations"."actor_user_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "project_operation_host" ON "project_host_operations" USING btree ("execution_host_id");--> statement-breakpoint
CREATE INDEX "project_registration_intent_host" ON "project_registration_intents" USING btree ("execution_host_id");--> statement-breakpoint
CREATE INDEX "project_registration_intent_consent_owner" ON "project_registration_intents" USING btree ("consent_owner_user_id") WHERE "project_registration_intents"."consent_owner_user_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "project_registration_intent_committed_project" ON "project_registration_intents" USING btree ("committed_project_id") WHERE "project_registration_intents"."committed_project_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "project_transfer_project" ON "project_transfer_objects" USING btree ("project_id") WHERE "project_transfer_objects"."project_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "project_transfer_registration_intent" ON "project_transfer_objects" USING btree ("registration_intent_id") WHERE "project_transfer_objects"."registration_intent_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "project_transfer_host" ON "project_transfer_objects" USING btree ("execution_host_id");--> statement-breakpoint
CREATE INDEX "retained_capture_physical_pending" ON "retained_workspace_captures" USING btree ("execution_host_id","workspace_handle") WHERE "retained_workspace_captures"."settled_at" IS NULL;--> statement-breakpoint
CREATE INDEX "retained_capture_run" ON "retained_workspace_captures" USING btree ("run_id");--> statement-breakpoint
CREATE INDEX "retained_capture_object" ON "retained_workspace_captures" USING btree ("object_id");--> statement-breakpoint
CREATE INDEX "retained_capture_assignment" ON "retained_workspace_captures" USING btree ("assignment_id");--> statement-breakpoint
CREATE INDEX "retained_capture_actor" ON "retained_workspace_captures" USING btree ("actor_user_id");--> statement-breakpoint
CREATE INDEX "retained_capture_host" ON "retained_workspace_captures" USING btree ("execution_host_id");--> statement-breakpoint
CREATE UNIQUE INDEX "setup_host_resource" ON "project_dependency_setup_receipts" USING btree ("execution_host_id","host_store_id","physical_key") WHERE "project_dependency_setup_receipts"."execution_host_id" IS NOT NULL AND "project_dependency_setup_receipts"."status" = 'running';--> statement-breakpoint
CREATE UNIQUE INDEX "flow_link_projection_revision" ON "project_flow_link_publications" USING btree ("project_id","flow_ref_id","execution_host_id","host_store_id","projection_revision") WHERE "project_flow_link_publications"."target_kind" = 'host_managed';--> statement-breakpoint
CREATE UNIQUE INDEX "flow_link_parent_target" ON "project_flow_link_publications" USING btree ("parent_operation_id","flow_ref_id","execution_host_id","host_store_id") WHERE "project_flow_link_publications"."target_kind" = 'host_managed';--> statement-breakpoint
CREATE INDEX "project_operation_due" ON "project_host_operations" USING btree (greatest("next_attempt_at", "updated_at"),"id") WHERE "project_host_operations"."retired_at" IS NULL AND "project_host_operations"."next_attempt_at" IS NOT NULL;--> statement-breakpoint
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
      AND ("project_host_operations"."retired_at" IS NULL OR "project_host_operations"."applied_at" IS NOT NULL)) NOT VALID;--> statement-breakpoint
ALTER TABLE "project_host_operations" VALIDATE CONSTRAINT "project_host_operations_shape";--> statement-breakpoint
ALTER TABLE "project_registration_intents" ADD CONSTRAINT "project_registration_intents_shape" CHECK (("project_registration_intents"."locator_digest" ~ '^[a-f0-9]{64}$')
      AND ("project_registration_intents"."canonical_digest" ~ '^[a-f0-9]{64}$')
      AND ("project_registration_intents"."confirmation_digest" IS NULL OR "project_registration_intents"."confirmation_digest" ~ '^[a-f0-9]{64}$')
      AND ("project_registration_intents"."state" IN ('pending_consent','inspecting','reviewed','committed','cancelled','expired','failed'))
      AND ("project_registration_intents"."consent_epoch" >= 0)
      AND ("project_registration_intents"."preview_revision" > 0)
      AND ("project_registration_intents"."manifest_state" IS NULL OR "project_registration_intents"."manifest_state" IN ('present','absent'))
      AND ("project_registration_intents"."manifest_digest" IS NULL OR "project_registration_intents"."manifest_digest" ~ '^[a-f0-9]{64}$')
      AND ("project_registration_intents"."manifest_snapshot" IS NULL OR
    (jsonb_typeof("project_registration_intents"."manifest_snapshot")='object' AND octet_length("project_registration_intents"."manifest_snapshot"::text)<=1048576) IS TRUE)
      AND (("project_registration_intents"."state"='committed') = ("project_registration_intents"."committed_project_id" IS NOT NULL))
      AND (("project_registration_intents"."state"='committed') = ("project_registration_intents"."confirmation_digest" IS NOT NULL))
      AND ("project_registration_intents"."committed_project_id" IS NULL OR ("project_registration_intents"."committed_project_id" = "project_registration_intents"."reserved_project_id") IS TRUE)
      AND ("project_registration_intents"."state"<>'pending_consent' OR "project_registration_intents"."consent_required")
      AND (("project_registration_intents"."state"='failed')=("project_registration_intents"."error_code" IS NOT NULL) AND ("project_registration_intents"."state"='failed')=("project_registration_intents"."error_reason" IS NOT NULL))
      AND (NOT "project_registration_intents"."consent_required" OR "project_registration_intents"."consent_owner_user_id" IS NOT NULL)
      AND (("project_registration_intents"."state" NOT IN ('inspecting','reviewed','committed') OR NOT "project_registration_intents"."consent_required" OR
    ("project_registration_intents"."consent_epoch" > 0 AND "project_registration_intents"."consent_granted_at" IS NOT NULL AND "project_registration_intents"."consent_revoked_at" IS NULL)) IS TRUE)
      AND (("project_registration_intents"."state" NOT IN ('reviewed','committed') OR (
    length("project_registration_intents"."observed_default_ref")>0 AND "project_registration_intents"."observed_commit" ~ '^[a-f0-9]{40}([a-f0-9]{24})?$' AND
    (("project_registration_intents"."manifest_state"='absent' AND "project_registration_intents"."manifest_snapshot" IS NULL AND "project_registration_intents"."manifest_digest" IS NULL) OR
     ("project_registration_intents"."manifest_state"='present' AND "project_registration_intents"."manifest_digest" IS NOT NULL AND
       ("project_registration_intents"."state"='committed' OR "project_registration_intents"."manifest_snapshot" IS NOT NULL))))) IS TRUE)) NOT VALID;--> statement-breakpoint
ALTER TABLE "project_registration_intents" VALIDATE CONSTRAINT "project_registration_intents_shape";--> statement-breakpoint
ALTER TABLE "project_registration_tombstones" ADD CONSTRAINT "project_registration_tombstones_shape" CHECK (("project_registration_tombstones"."actor_key_digest" ~ '^[a-f0-9]{64}$')
      AND ("project_registration_tombstones"."actor_intent_digest" ~ '^[a-f0-9]{64}$')
      AND ("project_registration_tombstones"."canonical_digest" ~ '^[a-f0-9]{64}$')
      AND ("project_registration_tombstones"."confirmation_digest" IS NULL OR "project_registration_tombstones"."confirmation_digest" ~ '^[a-f0-9]{64}$')) NOT VALID;--> statement-breakpoint
ALTER TABLE "project_registration_tombstones" VALIDATE CONSTRAINT "project_registration_tombstones_shape";--> statement-breakpoint
ALTER TABLE "workspaces" ADD CONSTRAINT "workspaces_git_recovery_claim_exclusive" CHECK ("workspaces"."git_recovery_claim" IS NULL OR ("workspaces"."promotion_state" <> 'claiming' AND "workspaces"."lifecycle_operation_state" <> 'claiming')) NOT VALID;--> statement-breakpoint
ALTER TABLE "workspaces" VALIDATE CONSTRAINT "workspaces_git_recovery_claim_exclusive";--> statement-breakpoint
CREATE TRIGGER check_project_flow_link_publications_writer
  BEFORE INSERT OR UPDATE OR DELETE ON project_flow_link_publications
  FOR EACH ROW EXECUTE FUNCTION require_remote_project_writer('config');--> statement-breakpoint
CREATE TRIGGER check_project_dependency_setup_receipts_writer
  BEFORE INSERT OR UPDATE OR DELETE ON project_dependency_setup_receipts
  FOR EACH ROW EXECUTE FUNCTION require_remote_project_writer('config');--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.check_project_locator(locator text, fingerprint text)
 RETURNS boolean
 LANGUAGE sql
 IMMUTABLE
AS $function$
  SELECT (length(locator) BETWEEN 1 AND 4096
    AND locator !~ '[[:space:][:cntrl:]\\?#]'
    AND (
      (
        locator ~ '^(https://|ssh://([a-zA-Z_][a-zA-Z0-9_-]{0,63}@)?)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*|\[[0-9a-f:]+\])(:[1-9][0-9]{0,4})?/.+$'
        AND NOT (locator ~ '^https://[^/]+:443/')
        AND COALESCE(
          substring(locator FROM '^(?:https://|ssh://(?:[a-zA-Z_][a-zA-Z0-9_-]{0,63}@)?)(?:[a-z0-9.-]+|\[[0-9a-f:]+\]):([1-9][0-9]{0,4})/')::integer,
          1
        ) BETWEEN 1 AND 65535
        AND (
          locator ~ '^(?:https://|ssh://(?:[a-zA-Z_][a-zA-Z0-9_-]{0,63}@)?)\[[0-9a-f:]+\]'
          OR length(substring(locator FROM '^(?:https://|ssh://(?:[a-zA-Z_][a-zA-Z0-9_-]{0,63}@)?)([^/:]+)')) <= 253
        )
      )
      OR (
        locator ~* '^[a-z_][a-z0-9_-]{0,63}@[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*:[a-z0-9_~./][a-z0-9_~./-]+$'
        AND length(substring(locator FROM '@([^:]+):')) <= 253
      )
    )
    AND encode(sha256(convert_to(locator,'UTF8')),'hex')=fingerprint) IS TRUE
$function$;--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.guard_project_operation_source()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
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
  ELSIF ROW(NEW.id,NEW.project_id,NEW.registration_intent_id,NEW.scoped_key,NEW.purpose,NEW.actor_user_id,
      NEW.service_owner_ref,NEW.execution_host_id,NEW.host_store_id,NEW.consent_epoch,NEW.grant_revision,
      NEW.source_revision,NEW.checkout_generation,NEW.request_digest,NEW.request_payload,NEW.max_attempts,
      NEW.deadline_at,NEW.created_at) IS DISTINCT FROM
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
        (to_jsonb(OLD)-ARRAY['retired_at','updated_at','next_attempt_at'])
          IS DISTINCT FROM (to_jsonb(NEW)-ARRAY['retired_at','updated_at','next_attempt_at'])
        OR (NEW.next_attempt_at IS DISTINCT FROM OLD.next_attempt_at
          AND NOT (OLD.retired_at IS NULL AND NEW.retired_at IS NOT NULL AND NEW.next_attempt_at IS NULL))))
    OR (NEW.state='cancelled' AND OLD.state NOT IN ('queued','cancelled'))
    OR (NEW.state='queued' AND OLD.state NOT IN ('queued','delivering')) THEN
    RAISE EXCEPTION USING ERRCODE='23514', CONSTRAINT='project_operation_identity',
      MESSAGE='Project operation scope, request and original receipts are immutable';
  END IF;
  RETURN NEW;
END $function$;--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.guard_project_operation_settlement()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
BEGIN
  IF TG_OP='DELETE' THEN
    IF (OLD.retired_at IS NULL AND OLD.state<>'cancelled')
       OR OLD.deadline_at>=clock_timestamp() THEN
      RAISE EXCEPTION USING ERRCODE='23514', MESSAGE='Project operation still required for settlement or replay';
    END IF;
    RETURN OLD;
  END IF;
  IF (NEW.state='delivering' AND OLD.state NOT IN ('queued','delivering'))
     OR (OLD.state='queued' AND NEW.state NOT IN ('queued','delivering','cancelled'))
     OR (NEW.attempts<>OLD.attempts AND (OLD.state<>'queued' OR NEW.state<>'delivering'))
     OR (NEW.state='delivering' AND OLD.state='queued' AND
       (NEW.attempts<>OLD.attempts+1 OR NEW.deadline_at<=clock_timestamp()))
     OR (OLD.completed_at IS NOT NULL AND OLD.receipt_ref IS DISTINCT FROM NEW.receipt_ref)
     OR (NEW.applied_at IS NOT NULL AND (NEW.state NOT IN ('succeeded','failed') OR NEW.receipt_digest IS NULL))
     OR (NEW.state='failed' AND NEW.applied_at IS NULL) THEN
    RAISE EXCEPTION USING ERRCODE='23514', MESSAGE='Invalid project operation settlement transition';
  END IF;
  RETURN NEW;
END $function$;--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.guard_project_window()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
DECLARE owner project_transfer_objects;
BEGIN
  IF TG_OP='DELETE' THEN
    IF OLD.consumed_at IS NOT NULL AND EXISTS (
      SELECT FROM project_transfer_objects WHERE id=OLD.object_id FOR SHARE) THEN
      RAISE EXCEPTION USING ERRCODE='23514', MESSAGE='Consumed project window belongs to its sealed object';
    END IF;
    RETURN OLD;
  END IF;
  SELECT * INTO STRICT owner FROM project_transfer_objects WHERE id=NEW.object_id FOR UPDATE;
  IF (TG_OP='INSERT' AND NEW.expires_at<=clock_timestamp())
     OR (TG_OP='UPDATE' AND NEW.consumed_at IS NOT NULL AND (NEW.consumed_at>OLD.expires_at OR OLD.expires_at<=clock_timestamp())) THEN
    RAISE EXCEPTION USING ERRCODE='23514', CONSTRAINT='project_transfer_window_expired',
      MESSAGE='Project transfer window is expired';
  END IF;
  IF owner.sealed_at IS NOT NULL OR NEW.expires_at>owner.expires_at
    OR NEW.start_byte>owner.byte_length-NEW.byte_length
    OR (NEW.body IS NOT NULL AND encode(sha256(NEW.body),'hex')<>NEW.sha256)
    OR (NEW.body IS NULL AND (owner.direction='toHost' OR NEW.consumed_at IS NOT NULL))
    OR (TG_OP='INSERT' AND (NEW.consumed_at IS NOT NULL OR (owner.direction='fromHost' AND NEW.body IS NOT NULL)))
    OR (TG_OP='UPDATE' AND (OLD.consumed_at IS NOT NULL OR
        (NEW.ticket_id,NEW.object_id,NEW.session_id,NEW.generation,NEW.correlation_id,
         NEW.start_byte,NEW.byte_length,NEW.sha256,NEW.expires_at) IS DISTINCT FROM
        (OLD.ticket_id,OLD.object_id,OLD.session_id,OLD.generation,OLD.correlation_id,
         OLD.start_byte,OLD.byte_length,OLD.sha256,OLD.expires_at)
        OR NEW.consumed_at IS NULL)) THEN
    RAISE EXCEPTION USING ERRCODE='23514', MESSAGE='Invalid project transfer window';
  END IF;
  IF EXISTS (
    SELECT 1 FROM project_transfer_windows w
    WHERE w.object_id = NEW.object_id AND w.ticket_id <> NEW.ticket_id
      AND int8range(w.start_byte, w.start_byte + w.byte_length)
        && int8range(NEW.start_byte, NEW.start_byte + NEW.byte_length)
  ) THEN
    RAISE EXCEPTION USING ERRCODE='23514', CONSTRAINT='project_transfer_window_overlap',
      MESSAGE='Project transfer windows must not overlap';
  END IF;
  RETURN NEW;
END $function$;--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.guard_flow_link_projection()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.target_kind = 'host_managed' AND OLD.settled_at IS NULL THEN
      RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'Unsettled Flow projection';
    END IF;
    RETURN OLD;
  END IF;
  IF TG_OP = 'UPDATE' AND (
      (to_jsonb(OLD) - ARRAY['host_operation_id','checkout_generation','due_at','reason','settled_at'])
        IS DISTINCT FROM (to_jsonb(NEW) - ARRAY['host_operation_id','checkout_generation','due_at','reason','settled_at'])
      OR OLD.settled_at IS NOT NULL
      OR (OLD.host_operation_id IS NOT NULL AND (NEW.host_operation_id, NEW.checkout_generation)
        IS DISTINCT FROM (OLD.host_operation_id, OLD.checkout_generation))) THEN
    RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'Flow projection identity is immutable';
  END IF;
  IF NEW.host_operation_id IS NOT NULL AND NOT EXISTS (
    SELECT FROM project_host_operations o WHERE o.id = NEW.host_operation_id
      AND o.project_id = NEW.project_id AND o.purpose = 'flow_link_sync'
      AND o.execution_host_id = NEW.execution_host_id AND o.host_store_id = NEW.host_store_id
      AND o.checkout_generation = NEW.checkout_generation
      AND o.request_payload->>'flowRefId' = NEW.flow_ref_id AND o.request_payload->>'action' = NEW.action
      AND o.request_payload->>'revision' = NEW.projection_revision::text
      AND o.request_payload->>'pinDigest' = NEW.pin_digest
      AND (NEW.settled_at IS NULL OR o.state = 'cancelled' OR (o.state = 'succeeded' AND o.applied_at IS NOT NULL))
    FOR SHARE
  ) THEN
    RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'Missing scoped Flow projection operation';
  END IF;
  RETURN NEW;
END
$function$;--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.guard_dependency_setup_owner()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
BEGIN
  IF TG_OP='DELETE' THEN
    IF OLD.execution_host_id IS NOT NULL AND OLD.status <> 'failed' AND EXISTS (
      SELECT 1 FROM workspace_input_captures capture
      JOIN workspaces w ON w.id = capture.workspace_id
      WHERE w.removed_at IS NULL
        AND OLD.material_key = ANY(capture.dependency_setup_keys)
    ) THEN
      RAISE EXCEPTION USING ERRCODE='23514', CONSTRAINT='dependency_setup_receipt_in_use',
        MESSAGE='Cannot delete a dependency setup receipt referenced by an active workspace';
    END IF;
    RETURN OLD;
  END IF;
  IF TG_OP='UPDATE' AND (OLD.execution_host_id IS NOT NULL OR NEW.execution_host_id IS NOT NULL) AND
    ((to_jsonb(NEW)-'status'-'updated_at') IS DISTINCT FROM (to_jsonb(OLD)-'status'-'updated_at') OR OLD.status<>'running') THEN
    RAISE EXCEPTION USING ERRCODE='23514', MESSAGE='Dependency setup owner is immutable';
  END IF;
  IF NEW.execution_host_id IS NOT NULL AND NOT EXISTS (
    SELECT FROM project_host_operations op WHERE op.id=NEW.host_operation_id AND op.purpose='dependency_setup'
      AND op.execution_host_id=NEW.execution_host_id AND op.host_store_id=NEW.host_store_id
      AND op.request_payload->>'materialKey'=NEW.material_key AND op.request_payload->>'physicalKey'=NEW.physical_key
      AND op.request_payload->>'scriptDigest'=NEW.script_digest AND op.request_payload#>>'{projection,sha256}'=NEW.content_witness
      AND op.request_payload->>'installGeneration'=NEW.install_generation::text
      AND ((NEW.status='running' AND op.state='queued')
        OR (NEW.status='failed' AND (op.state IN ('failed','cancelled') OR op.receipt_ref->>'phase'='rejected'))
        OR (NEW.status='succeeded' AND op.receipt_ref->>'phase'='completed' AND op.completed_at IS NOT NULL))
    FOR SHARE
  ) THEN
    RAISE EXCEPTION USING ERRCODE='23514', MESSAGE='Dependency setup needs the matching physical operation';
  END IF;
  RETURN NEW;
END $function$;--> statement-breakpoint
DROP TRIGGER dependency_setup_owner_guard ON project_dependency_setup_receipts;--> statement-breakpoint
CREATE TRIGGER dependency_setup_owner_guard
  BEFORE INSERT OR UPDATE OR DELETE ON project_dependency_setup_receipts
  FOR EACH ROW EXECUTE FUNCTION guard_dependency_setup_owner();--> statement-breakpoint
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
CREATE OR REPLACE FUNCTION public.guard_private_command_owner()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.payload ? 'privateRequestVersion' AND
      (OLD.payload->'privateRequestVersion' IS DISTINCT FROM NEW.payload->'privateRequestVersion'
       OR OLD.retired_at IS NOT NULL) THEN
    RAISE EXCEPTION USING ERRCODE = '23514', CONSTRAINT = 'private_command_identity',
      MESSAGE = 'A private command must declare its version at issuance';
  END IF;
  IF OLD.payload ? 'privateRequestVersion' THEN
    IF TG_OP = 'DELETE' THEN
      RAISE EXCEPTION USING ERRCODE = '23514', CONSTRAINT = 'private_command_unsettled',
        MESSAGE = 'Private command evidence must be retired before deletion';
    END IF;
    IF ROW(OLD.id,OLD.run_id,OLD.execution_assignment_id,OLD.assignment_epoch,OLD.execution_host_id,
           OLD.kind,OLD.target_session_id,OLD.created_at) IS DISTINCT FROM
       ROW(NEW.id,NEW.run_id,NEW.execution_assignment_id,NEW.assignment_epoch,NEW.execution_host_id,
           NEW.kind,NEW.target_session_id,NEW.created_at)
       OR (NEW.retired_at IS NULL AND NEW.payload IS DISTINCT FROM OLD.payload)
       OR (NEW.retired_at IS NOT NULL AND (OLD.state NOT IN ('succeeded','failed','fenced')
           OR OLD.completed_at IS NULL OR NEW.state <> OLD.state
           OR NEW.payload ? 'privateRequestVersion')) THEN
      RAISE EXCEPTION USING ERRCODE = '23514', CONSTRAINT = 'private_command_identity',
        MESSAGE = 'The private request owner cannot be changed';
    END IF;
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END $function$;--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.hold_retained_workspace_capture()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
BEGIN
  IF TG_OP='UPDATE' AND NEW.retained_fence < OLD.retained_fence THEN
    RAISE EXCEPTION USING ERRCODE='23514', CONSTRAINT='retained_workspace_fence_regression',
      MESSAGE='A retained workspace fence cannot move backwards';
  END IF;
  IF (TG_OP='DELETE' OR ROW(OLD.run_id, OLD.execution_host_id, OLD.execution_workspace_id,
       OLD.workspace_generation, OLD.removed_at, OLD.retained_fence, OLD.promotion_state,
       OLD.lifecycle_operation_state, OLD.git_recovery_claim)
      IS DISTINCT FROM ROW(NEW.run_id, NEW.execution_host_id, NEW.execution_workspace_id,
       NEW.workspace_generation, NEW.removed_at, NEW.retained_fence, NEW.promotion_state,
       NEW.lifecycle_operation_state, NEW.git_recovery_claim))
    AND EXISTS (SELECT 1 FROM retained_workspace_captures c
      WHERE c.execution_host_id=OLD.execution_host_id AND c.workspace_handle=OLD.execution_workspace_id
        AND c.settled_at IS NULL)
  THEN
    RAISE EXCEPTION USING ERRCODE='23514', CONSTRAINT='retained_workspace_capture_pending',
      MESSAGE='A pending capture blocks competing operations and removal';
  END IF;
  IF TG_OP='DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END $function$;--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.guard_retained_workspace_capture()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
BEGIN
  IF TG_OP='DELETE' THEN
    IF OLD.settled_at IS NULL THEN
      RAISE EXCEPTION USING ERRCODE='23514', CONSTRAINT='retained_workspace_capture_pending',
        MESSAGE='An unresolved workspace capture still owns its object and physical workspace';
    END IF;
    RETURN OLD;
  END IF;
  IF TG_OP='UPDATE' THEN
    IF OLD.settled_at IS NOT NULL OR
      (to_jsonb(OLD)-'state'-'settled_at') IS DISTINCT FROM (to_jsonb(NEW)-'state'-'settled_at') OR
      (OLD.state='uncertain' AND NEW.state='claimed') OR
      (NEW.state='sealed' AND NOT EXISTS (
        SELECT 1 FROM media_publications p WHERE p.id=NEW.publication_id AND p.run_id=NEW.run_id AND p.state='available'
      )) THEN
      RAISE EXCEPTION USING ERRCODE='23514', CONSTRAINT='retained_workspace_capture_immutable',
        MESSAGE='Retained capture settlement requires its original claim and verified publication';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.state<>'claimed' OR NEW.expires_at<=clock_timestamp() OR NEW.claimed_at>clock_timestamp()
    OR NOT EXISTS (
      SELECT 1 FROM workspaces w
      JOIN runs r ON r.id=w.run_id
      JOIN execution_assignments a ON a.id=r.execution_assignment_id AND a.run_id=r.id
        AND a.execution_host_id=w.execution_host_id AND a.execution_workspace_id=w.execution_workspace_id
        AND a.state='released'
      JOIN execution_hosts h ON h.id=w.execution_host_id
      LEFT JOIN execution_host_enrollments e ON e.host_id=h.id
      JOIN execution_runtime_objects o ON o.id=NEW.object_id AND o.run_id=r.id
        AND o.execution_host_id=a.execution_host_id AND o.execution_assignment_id=a.id AND o.assignment_epoch=a.epoch
        AND o.state='pending' AND o.generation=1 AND o.kind='diagnostic'
        AND o.logical_name='workspace-attachment' AND o.retention_class='run'
      JOIN media_publications p ON p.id=NEW.publication_id AND p.run_id=r.id
        AND p.state='pending' AND p.source_kind='workspace_capture'
        AND p.producer_scope='user:'||NEW.actor_user_id AND p.request_digest=NEW.request_digest
        AND p.reserved_object_id=NEW.object_id AND p.source_witness->>'base'=w.base_commit
        AND p.source_witness->>'workspaceId'=w.id
        AND p.source_witness->>'assignmentId'=a.id AND p.source_witness->>'executionHostId'=a.execution_host_id
        AND p.source_witness->>'assignmentEpoch'=a.epoch::text
        AND p.source_witness->>'workspaceGeneration'=w.workspace_generation::text
      WHERE w.id=NEW.workspace_id AND w.run_id=NEW.run_id
        AND a.id=NEW.assignment_id AND a.epoch=NEW.assignment_epoch
        AND NEW.host_store_id=CASE WHEN h.kind='outbound' THEN e.store_id
          ELSE h.capabilities->'capabilityEvidence'->>'storeId' END
        AND w.ownership_kind='host_owned' AND w.removed_at IS NULL
        AND w.execution_host_id=NEW.execution_host_id AND w.execution_workspace_id=NEW.workspace_handle
        AND w.workspace_generation=NEW.generation AND w.retained_fence<NEW.fence
        AND NOT EXISTS (
          SELECT 1 FROM retained_workspace_captures current_claim
          WHERE current_claim.workspace_id=w.id AND current_claim.settled_at IS NULL
        )
        AND w.promotion_state<>'claiming' AND w.lifecycle_operation_state<>'claiming'
        AND w.git_recovery_claim IS NULL
        AND r.company_cancellation_intent IS NULL
      FOR UPDATE OF w, o, p
    ) OR EXISTS (
      SELECT 1 FROM execution_commands c
      WHERE c.execution_host_id=NEW.execution_host_id AND c.target_session_id=NEW.workspace_handle
        AND c.kind IN ('workspace.sync','workspace.publish','workspace.preserve','workspace.release')
        AND (c.state NOT IN ('succeeded','failed') OR
          (c.kind IN ('workspace.preserve','workspace.release') AND c.state='succeeded'))
    ) THEN
      RAISE EXCEPTION USING ERRCODE='23514', CONSTRAINT='retained_workspace_capture_owner',
        MESSAGE='Capture requires the unclaimed physical workspace and its original released assignment';
  END IF;
  UPDATE workspaces SET retained_fence=NEW.fence WHERE id=NEW.workspace_id;
  RETURN NEW;
END $function$;--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.guard_retained_workspace_archive()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
DECLARE addressed boolean := NEW.kind = 'workspace.preserve'
  OR (NEW.kind = 'workspace.release' AND NEW.payload ? 'claimId');
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF (addressed OR OLD.kind = 'workspace.preserve' OR (OLD.kind = 'workspace.release' AND OLD.payload ? 'claimId'))
      AND ROW(OLD.kind, OLD.run_id, OLD.execution_host_id, OLD.execution_assignment_id, OLD.assignment_epoch,
               OLD.target_session_id, OLD.payload, OLD.created_at)
      IS DISTINCT FROM
          ROW(NEW.kind, NEW.run_id, NEW.execution_host_id, NEW.execution_assignment_id, NEW.assignment_epoch,
               NEW.target_session_id, NEW.payload, NEW.created_at)
    THEN
      RAISE EXCEPTION USING ERRCODE = '23514', CONSTRAINT = 'retained_workspace_archive_owner',
        MESSAGE = 'Retained archive request is immutable';
    END IF;
    RETURN NEW;
  END IF;
  IF NOT addressed THEN RETURN NEW; END IF;
  IF NOT EXISTS (
    SELECT 1 FROM workspaces w
    JOIN runs r ON r.id=w.run_id
    JOIN execution_assignments a ON a.id=NEW.execution_assignment_id AND a.run_id=w.run_id
      AND a.execution_host_id=w.execution_host_id AND a.execution_workspace_id=w.execution_workspace_id
      AND a.epoch=NEW.assignment_epoch AND a.state='released'
    WHERE w.run_id=NEW.run_id AND w.execution_host_id=NEW.execution_host_id AND w.execution_workspace_id=NEW.target_session_id
      AND w.ownership_kind='host_owned' AND w.removed_at IS NULL AND to_jsonb(w.workspace_generation)=NEW.payload->'generation'
      AND r.execution_assignment_id=a.id AND r.status=w.lifecycle_operation_expected_run_status
      AND w.promotion_state<>'claiming' AND w.git_recovery_claim IS NULL
      AND w.lifecycle_operation_state='claiming' AND w.lifecycle_operation_name IN ('archive','drop','discard','retention_gc')
      AND w.lifecycle_operation_attempt_id=NEW.payload->>'claimId'
      AND NEW.payload->>'fence' ~ '^[1-9][0-9]{0,15}$'
      AND NEW.payload->>'quiescenceId' ~ '^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$'
    FOR UPDATE OF w
  ) THEN
    RAISE EXCEPTION USING ERRCODE = '23514', CONSTRAINT = 'retained_workspace_archive_owner',
      MESSAGE = 'Archive requires the held operation and its released owner';
  END IF;
  IF NEW.kind='workspace.preserve' AND (
    (NEW.payload->>'disposition' IN ('archive','clean_verified','empty_verified')) IS NOT TRUE OR
    NOT EXISTS (
      SELECT 1 FROM workspaces w JOIN execution_commands prep
        ON prep.run_id=w.run_id AND prep.execution_assignment_id=w.preparation_assignment_id
        AND prep.execution_host_id=w.execution_host_id AND prep.kind='workspace.prepare' AND prep.state='succeeded'
        AND prep.target_session_id=w.id AND prep.result->'workspace' @> jsonb_build_object(
          'handle', w.execution_workspace_id, 'generation', w.workspace_generation, 'mode', prep.payload->>'mode')
      WHERE w.run_id=NEW.run_id AND w.execution_workspace_id=NEW.target_session_id
        AND prep.payload->>'mode'=CASE NEW.payload->>'disposition' WHEN 'archive' THEN 'ownWorktree'
          WHEN 'clean_verified' THEN 'readOnlyCheckout' WHEN 'empty_verified' THEN 'emptyDirectory' END
    ) OR EXISTS (
      SELECT 1 FROM execution_commands c
      WHERE c.execution_host_id=NEW.execution_host_id AND c.target_session_id=NEW.target_session_id
        AND c.kind IN ('workspace.publish', 'workspace.preserve', 'workspace.sync')
        AND (c.state NOT IN ('succeeded','failed')
          OR (c.kind='workspace.preserve' AND c.state='succeeded')
          OR c.payload->>'claimId'=NEW.payload->>'claimId'
          OR (CASE WHEN c.payload->>'fence' ~ '^[1-9][0-9]{0,15}$' THEN (c.payload->>'fence')::numeric END)
             >= (CASE WHEN NEW.payload->>'fence' ~ '^[1-9][0-9]{0,15}$' THEN (NEW.payload->>'fence')::numeric END))
    )
  ) THEN
    RAISE EXCEPTION USING ERRCODE = '23514', CONSTRAINT = 'retained_workspace_archive_owner',
      MESSAGE = 'Preservation requires an unused archive claim and a fresh fence';
  END IF;
  IF NEW.kind='workspace.release' AND (
    NOT EXISTS (
      SELECT 1 FROM execution_commands c
      WHERE c.id=NEW.payload->>'dispositionId' AND c.kind='workspace.preserve' AND c.state='succeeded'
        AND c.run_id=NEW.run_id AND c.execution_host_id=NEW.execution_host_id
        AND c.execution_assignment_id=NEW.execution_assignment_id AND c.assignment_epoch=NEW.assignment_epoch
        AND c.target_session_id=NEW.target_session_id
        AND c.payload->'generation'=NEW.payload->'generation' AND c.payload->'fence'=NEW.payload->'fence'
        AND c.payload->'claimId'=NEW.payload->'claimId' AND c.payload->'quiescenceId'=NEW.payload->'quiescenceId'
        AND c.payload->'disposition'=NEW.payload->'disposition'
        AND jsonb_typeof(NEW.payload->'proof')='string'
        AND NEW.payload->>'proof' ~ '^[0-9a-f]{64}$'
        AND NEW.payload->>'dispositionId' ~ '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'
        AND c.result @> (NEW.payload || jsonb_build_object('handle',NEW.target_session_id))
        AND CASE NEW.payload->>'disposition'
          WHEN 'archive' THEN c.result->>'retainedCommit' ~ '^([0-9a-f]{40}|[0-9a-f]{64})$'
            AND c.result->>'retainedRef'='refs/maister/retained-archives/'||NEW.target_session_id||'/'||(NEW.payload->>'generation')||'/'||c.id
            AND NOT (c.result ?| ARRAY['baseline','empty'])
          WHEN 'clean_verified' THEN NOT (c.result ?| ARRAY['retainedCommit','retainedRef','empty'])
            AND EXISTS (SELECT 1 FROM workspaces w WHERE w.run_id=c.run_id AND w.execution_workspace_id=c.target_session_id
              AND w.base_commit=c.result->>'baseline' AND w.base_commit ~ '^([0-9a-f]{40}|[0-9a-f]{64})$')
          WHEN 'empty_verified' THEN c.result->'empty'='true'::jsonb
            AND NOT (c.result ?| ARRAY['retainedCommit','retainedRef','baseline'])
          ELSE false END
    ) OR EXISTS (
      SELECT 1 FROM execution_commands c
      WHERE c.run_id=NEW.run_id AND c.kind='workspace.release' AND c.state<>'failed'
        AND c.payload->'dispositionId'=NEW.payload->'dispositionId'
    )
  ) THEN
    RAISE EXCEPTION USING ERRCODE = '23514', CONSTRAINT = 'retained_workspace_preservation_required',
      MESSAGE = 'Release requires the matching verified archive and no competing release';
  END IF;
  RETURN NEW;
END $function$;--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.guard_retained_workspace_publication()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF (OLD.kind = 'workspace.publish' OR NEW.kind = 'workspace.publish') AND
      ROW(OLD.kind, OLD.run_id, OLD.execution_host_id, OLD.execution_assignment_id,
          OLD.assignment_epoch, OLD.target_session_id, OLD.payload, OLD.created_at)
      IS DISTINCT FROM
      ROW(NEW.kind, NEW.run_id, NEW.execution_host_id, NEW.execution_assignment_id,
          NEW.assignment_epoch, NEW.target_session_id, NEW.payload, NEW.created_at)
    THEN
      RAISE EXCEPTION USING ERRCODE = '23514', CONSTRAINT = 'retained_workspace_publication_owner',
        MESSAGE = 'Retained publication request is immutable';
    END IF;
    IF NEW.kind <> 'workspace.publish' OR OLD.kind = 'workspace.publish' THEN RETURN NEW; END IF;
  END IF;
  IF NEW.kind <> 'workspace.publish' THEN RETURN NEW; END IF;
  IF NOT EXISTS (
    SELECT 1 FROM workspaces w JOIN runs r ON r.id=w.run_id JOIN execution_assignments a
      ON a.id = NEW.execution_assignment_id AND a.run_id = w.run_id
        AND a.execution_host_id = w.execution_host_id
        AND a.execution_workspace_id = w.execution_workspace_id AND a.epoch = NEW.assignment_epoch
        AND a.state = 'released' AND r.execution_assignment_id = a.id
    WHERE w.run_id = NEW.run_id AND w.execution_host_id = NEW.execution_host_id
      AND w.execution_workspace_id = NEW.target_session_id AND w.ownership_kind = 'host_owned'
      AND w.removed_at IS NULL AND w.workspace_generation::text = NEW.payload->>'generation'
      AND w.promotion_state = 'claiming' AND w.promotion_attempt_id = NEW.payload->>'claimId'
      AND w.lifecycle_operation_state <> 'claiming' AND w.git_recovery_claim IS NULL
      AND w.retained_fence < (CASE WHEN NEW.payload->>'fence' ~ '^[1-9][0-9]{0,15}$' THEN (NEW.payload->>'fence')::numeric END)
    FOR UPDATE OF w
  ) OR EXISTS (
    SELECT 1 FROM execution_commands c
    WHERE c.kind IN ('workspace.publish', 'workspace.preserve', 'workspace.sync') AND c.execution_host_id = NEW.execution_host_id
      AND c.target_session_id = NEW.target_session_id AND (
        c.payload->>'claimId' = NEW.payload->>'claimId' OR
        (c.kind='workspace.preserve' AND c.state='succeeded') OR
        (CASE WHEN c.payload->>'fence' ~ '^[1-9][0-9]{0,15}$' THEN (c.payload->>'fence')::numeric END)
          >= (CASE WHEN NEW.payload->>'fence' ~ '^[1-9][0-9]{0,15}$' THEN (NEW.payload->>'fence')::numeric END) OR
        c.state NOT IN ('succeeded', 'failed')
      )
  ) THEN
    RAISE EXCEPTION USING ERRCODE = '23514', CONSTRAINT = 'retained_workspace_publication_owner',
      MESSAGE = 'Publication requires an exclusive retained workspace claim and a fresh fence';
  END IF;
  RETURN NEW;
END $function$;--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.guard_retained_workspace_sync()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
DECLARE
  probe_id text := NEW.payload->>'resolverProbeId';
  prepare_id text := NEW.payload->'resolver'->>'commandId';
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF (NEW.kind = 'workspace.sync' OR OLD.kind = 'workspace.sync')
      AND ROW(OLD.kind, OLD.run_id, OLD.execution_host_id, OLD.execution_assignment_id,
              OLD.assignment_epoch, OLD.target_session_id, OLD.payload, OLD.created_at)
      IS DISTINCT FROM
          ROW(NEW.kind, NEW.run_id, NEW.execution_host_id, NEW.execution_assignment_id,
              NEW.assignment_epoch, NEW.target_session_id, NEW.payload, NEW.created_at)
    THEN
      RAISE EXCEPTION USING ERRCODE = '23514', CONSTRAINT = 'retained_workspace_sync_owner',
        MESSAGE = 'Retained sync request is immutable';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.kind NOT IN ('workspace.sync', 'workspace.publish', 'workspace.preserve') THEN RETURN NEW; END IF;
  IF NEW.kind = 'workspace.sync' AND NOT EXISTS (
    SELECT 1 FROM workspaces w
    JOIN runs r ON r.id=w.run_id
    JOIN run_sync_attempts s ON s.workspace_id=w.id AND s.run_id=w.run_id AND s.id=w.lifecycle_operation_attempt_id
    JOIN execution_assignments a ON a.id=NEW.execution_assignment_id AND a.run_id=w.run_id
      AND a.execution_host_id=w.execution_host_id AND a.execution_workspace_id=w.execution_workspace_id
      AND a.epoch=NEW.assignment_epoch AND a.state='released'
    WHERE w.run_id=NEW.run_id AND w.execution_host_id=NEW.execution_host_id AND w.execution_workspace_id=NEW.target_session_id
      AND w.ownership_kind='host_owned' AND w.removed_at IS NULL AND to_jsonb(w.workspace_generation)=NEW.payload->'generation'
      AND r.execution_assignment_id=a.id AND r.status=w.lifecycle_operation_expected_run_status
      AND w.promotion_state<>'claiming' AND w.git_recovery_claim IS NULL
      AND w.lifecycle_operation_state='claiming' AND w.lifecycle_operation_name='sync'
      AND w.lifecycle_operation_attempt_id=NEW.payload->>'claimId'
      AND NEW.payload->>'fence' ~ '^[1-9][0-9]{0,15}$'
      AND s.strategy=NEW.payload->>'strategy'
      AND ((prepare_id IS NULL AND s.phase='starting' AND s.mode='mechanical')
        OR (prepare_id IS NOT NULL AND ((s.phase='verifying' AND s.mode='agent'
          AND (NEW.payload->'resolver'->>'action'='abort' OR s.error_code IS NULL))
          OR (NEW.payload->'resolver'->>'action'='abort' AND s.phase='starting' AND s.mode='mechanical'))))
      AND s.head_sha_before=NEW.payload->'expected'->>'head'
      AND s.target_sha=NEW.payload->'expected'->>'priorTarget'
      AND NEW.payload->'expected'->>'remoteId'=r.project_id
    FOR UPDATE OF w
  ) THEN
    RAISE EXCEPTION USING ERRCODE = '23514', CONSTRAINT = 'retained_workspace_sync_owner',
      MESSAGE = 'Sync requires the held operation, matching attempt and released owner';
  END IF;
  IF NEW.kind='workspace.sync' AND (
    (probe_id IS NOT NULL) IS DISTINCT FROM COALESCE(NEW.payload->>'onConflict'='prepareResolver', false)
    OR (probe_id IS NOT NULL AND prepare_id IS NOT NULL)
    OR (NEW.payload ? 'resolver' AND (prepare_id IS NULL
      OR COALESCE(NEW.payload->'resolver'->>'action', '') NOT IN ('verify','abort')))
    OR ((probe_id IS NOT NULL OR prepare_id IS NOT NULL) AND NOT EXISTS (
      SELECT 1 FROM execution_commands c
      WHERE c.id=COALESCE(probe_id,prepare_id) AND c.kind='workspace.sync'
        AND c.run_id=NEW.run_id AND c.execution_host_id=NEW.execution_host_id
        AND c.target_session_id=NEW.target_session_id AND c.state='succeeded'
        AND c.result ? 'eventId' AND c.result ? 'conflictedFiles'
        AND c.payload->'claimId'=NEW.payload->'claimId'
        AND c.payload->'generation'=NEW.payload->'generation'
        AND c.payload->'strategy'=NEW.payload->'strategy'
        AND c.payload->'expected'=NEW.payload->'expected'
        AND c.payload->'publish' IS NOT DISTINCT FROM NEW.payload->'publish'
        AND (CASE WHEN c.payload->>'fence' ~ '^[1-9][0-9]{0,15}$' THEN (c.payload->>'fence')::numeric END)
            < (CASE WHEN NEW.payload->>'fence' ~ '^[1-9][0-9]{0,15}$' THEN (NEW.payload->>'fence')::numeric END)
        AND ((probe_id IS NOT NULL AND c.payload ? 'resolverIntent')
          OR (prepare_id IS NOT NULL AND c.result ? 'resolverPrepared'
            AND c.payload->>'onConflict'='prepareResolver'))
    ))
  ) THEN
    RAISE EXCEPTION USING ERRCODE='23514', CONSTRAINT='retained_workspace_sync_owner',
      MESSAGE='Resolver requires its exact prior workspace command and verified conflict';
  END IF;
  IF EXISTS (
    SELECT 1 FROM execution_commands c
    WHERE c.kind IN ('workspace.sync', 'workspace.publish', 'workspace.preserve')
      AND (NEW.kind='workspace.sync' OR c.kind='workspace.sync')
      AND c.execution_host_id=NEW.execution_host_id AND c.target_session_id=NEW.target_session_id
      AND (c.state NOT IN ('succeeded','failed') OR (c.payload->>'claimId'=NEW.payload->>'claimId'
        AND NOT COALESCE((c.id=COALESCE(probe_id,'') OR c.id=COALESCE(prepare_id,'')
          OR (prepare_id IS NOT NULL AND c.payload ? 'resolverIntent')
          OR (prepare_id IS NOT NULL AND NEW.payload->'resolver'->>'action'='abort'
            AND c.payload->'resolver'->>'commandId'=prepare_id
            AND c.payload->'resolver'->>'action'='verify' AND c.state='failed'
            AND c.last_error ? 'eventId')), false))
        OR (CASE WHEN c.payload->>'fence' ~ '^[1-9][0-9]{0,15}$' THEN (c.payload->>'fence')::numeric END)
           >= (CASE WHEN NEW.payload->>'fence' ~ '^[1-9][0-9]{0,15}$' THEN (NEW.payload->>'fence')::numeric END))
  ) THEN
    RAISE EXCEPTION USING ERRCODE = '23514', CONSTRAINT = 'retained_workspace_sync_owner',
      MESSAGE = 'Sync and other operations require one fresh workspace fence';
  END IF;
  RETURN NEW;
END $function$;--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.guard_workspace_git_command()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF OLD.kind IN ('workspace.checkpoint', 'workspace.restore') AND
      (NEW.kind, NEW.run_id, NEW.execution_assignment_id, NEW.execution_host_id, NEW.assignment_epoch,
       NEW.target_session_id, NEW.payload) IS DISTINCT FROM
      (OLD.kind, OLD.run_id, OLD.execution_assignment_id, OLD.execution_host_id, OLD.assignment_epoch,
       OLD.target_session_id, OLD.payload)
    THEN
      RAISE EXCEPTION 'Workspace Git command identity is immutable'
        USING ERRCODE = '23514', CONSTRAINT = 'workspace_git_command_immutable';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.kind NOT IN ('workspace.checkpoint', 'workspace.restore') THEN RETURN NEW; END IF;
  PERFORM 1 FROM runs WHERE id = NEW.run_id FOR NO KEY UPDATE;
  IF NEW.payload ? 'recovery' THEN
    IF NOT EXISTS (
      SELECT 1 FROM runs r
      JOIN execution_assignments a ON a.run_id=r.id AND a.id=r.execution_assignment_id
      JOIN workspaces w ON w.run_id=r.id AND w.project_id=r.project_id
      JOIN execution_hosts h ON h.id=w.execution_host_id
      LEFT JOIN execution_host_enrollments e ON e.host_id=h.id AND e.credential_revoked_at IS NULL
      WHERE r.id=NEW.run_id AND r.run_kind='flow' AND r.company_cancellation_intent IS NULL
        AND a.id=NEW.execution_assignment_id AND a.epoch=NEW.assignment_epoch
        AND a.execution_host_id=NEW.execution_host_id AND a.addressed_stop_requested_at IS NULL
        AND w.ownership_kind='host_owned' AND w.removed_at IS NULL AND w.archived_at IS NULL
        AND w.execution_host_id=a.execution_host_id AND w.execution_workspace_id=a.execution_workspace_id
        AND w.execution_workspace_id=NEW.target_session_id AND w.promotion_state<>'claiming'
        AND w.lifecycle_operation_state<>'claiming' AND h.retired_at IS NULL
        AND w.git_recovery_claim->>'commandId'=NEW.id
        AND w.git_recovery_claim->'recovery'=NEW.payload->'recovery'
        AND to_jsonb(w.workspace_generation)=NEW.payload->'generation'
        AND NEW.payload->'recovery'->>'variant'='workspace.git.recovery.v1'
        AND NEW.payload->'recovery'->>'runId'=r.id
        AND NEW.payload->'recovery'->>'hostId'=h.id
        AND NEW.payload->'recovery'->>'storeId'=CASE WHEN h.kind='outbound' THEN e.store_id ELSE h.capabilities->'capabilityEvidence'->>'storeId' END
        AND NEW.payload->'recovery'->>'assignmentId'=a.id
        AND NEW.payload->'recovery'->'assignmentEpoch'=to_jsonb(a.epoch)
        AND NEW.payload->'recovery'->'fence'=to_jsonb(w.retained_fence)
        AND NEW.payload->'recovery'->>'actorId'<>''
        AND NEW.payload->'recovery'->>'claimId'<>''
        AND NEW.payload->'recovery'->>'expectedTree' ~ '^([0-9a-f]{40}|[0-9a-f]{64})$'
        AND NOT (NEW.payload ? 'policy')
        AND (
          (
            r.status IN ('NeedsInput','NeedsInputIdle') AND a.state IN ('active','released')
            AND EXISTS (
              SELECT 1 FROM hitl_requests pause
              JOIN gate_chat_turns chat ON chat.hitl_request_id=pause.id AND chat.run_id=pause.run_id
              JOIN gate_chat_messages msg ON msg.id=chat.user_message_id AND msg.run_id=pause.run_id
              JOIN node_attempts n ON n.run_id=pause.run_id AND n.node_id=pause.step_id
              WHERE pause.id=NEW.payload->'recovery'->>'claimId' AND pause.run_id=r.id
                AND pause.kind IN ('human','form') AND pause.responded_at IS NULL AND pause.response IS NULL
                AND pause.superseded_at IS NULL AND pause.step_id=r.current_step_id
                AND n.id=w.git_recovery_claim->>'attemptId' AND n.status='NeedsInput'
                AND chat.id=w.git_recovery_claim->>'turnId' AND chat.state='pending'
                AND msg.hitl_request_id=pause.id AND msg.author_user_id=NEW.payload->'recovery'->>'actorId'
            )
            AND (
              (NEW.kind='workspace.checkpoint' AND NEW.payload->'recovery'->>'action'='gate_chat_baseline'
               AND NEW.payload->'recovery'->>'checkpointId'=NEW.id
               AND NEW.payload->'recovery'->>'expectedHead' ~ '^([0-9a-f]{40}|[0-9a-f]{64})$'
               AND NEW.payload->'recovery'->>'indexDigest' ~ '^[0-9a-f]{64}$'
               AND NOT EXISTS (
                 SELECT 1 FROM execution_commands prior
                 WHERE prior.run_id=r.id AND prior.kind='workspace.checkpoint'
                   AND prior.state <> 'failed'
                   AND prior.payload->'recovery'->>'action'='gate_chat_baseline'
                   AND prior.payload->'recovery'->>'claimId'=NEW.payload->'recovery'->>'claimId'
                   AND NOT EXISTS (
                     SELECT 1 FROM execution_commands dirty
                     WHERE dirty.run_id=r.id AND dirty.kind='workspace.checkpoint' AND dirty.state='succeeded'
                       AND dirty.payload->'recovery'->>'action'='dirty_resolution'
                       AND dirty.payload->'recovery'->>'claimId'=NEW.payload->'recovery'->>'claimId'
                       AND (dirty.payload->'recovery'->>'fence')::bigint > (prior.payload->'recovery'->>'fence')::bigint
                   )
               ))
              OR (NEW.kind='workspace.restore' AND NEW.payload->'recovery'->>'action'='gate_chat_rollback'
                AND NEW.payload->'recovery'->>'checkpointId'=NEW.payload->>'checkpointId'
                AND EXISTS (
                  SELECT 1 FROM execution_commands base
                  WHERE base.id=NEW.payload->>'checkpointId'
                    AND base.run_id=r.id AND base.kind='workspace.checkpoint' AND base.state='succeeded'
                    AND base.payload->'recovery'->>'action'='gate_chat_baseline'
                    AND base.payload->'recovery'->>'claimId'=NEW.payload->'recovery'->>'claimId'
                    AND base.payload->'recovery'->>'storeId'=NEW.payload->'recovery'->>'storeId'
                    AND base.result->>'tree'=NEW.payload->'recovery'->>'expectedTree'
                    AND NOT EXISTS (
                      SELECT 1 FROM execution_commands dirty
                      WHERE dirty.run_id=r.id AND dirty.kind='workspace.checkpoint' AND dirty.state='succeeded'
                        AND dirty.payload->'recovery'->>'action'='dirty_resolution'
                        AND dirty.payload->'recovery'->>'claimId'=NEW.payload->'recovery'->>'claimId'
                        AND (dirty.payload->'recovery'->>'fence')::bigint > (base.payload->'recovery'->>'fence')::bigint
                    )
                ))
            )
          ) OR (
            NEW.kind='workspace.restore'
            AND NEW.payload->'recovery'->>'checkpointId'=NEW.payload->>'checkpointId'
            AND NEW.payload->'recovery'->>'action'='restart'
            AND r.status IN ('Failed','Crashed') AND a.state='released'
            AND EXISTS (
              SELECT 1 FROM node_attempts n
              WHERE n.id=w.git_recovery_claim->>'attemptId' AND n.run_id=r.id
                AND n.node_id=r.current_step_id AND n.checkpoint_ref='host-checkpoint:'||(NEW.payload->>'checkpointId')
                AND (n.status='Failed' OR (n.status='Running' AND n.ended_at IS NULL))
            )
          ) OR (
            NEW.kind='workspace.checkpoint'
            AND NEW.payload->'recovery'->>'checkpointId'=NEW.id
            AND NEW.payload->'recovery'->>'action'='dirty_resolution'
            AND NEW.payload->'recovery'->>'choice' IN ('commit','discard','proceed')
            AND NEW.payload->'recovery'->>'expectedHead' ~ '^([0-9a-f]{40}|[0-9a-f]{64})$'
            AND NEW.payload->'recovery'->>'indexDigest' ~ '^[0-9a-f]{64}$'
            AND r.status IN ('NeedsInput','NeedsInputIdle') AND a.state IN ('active','released')
            AND EXISTS (
              SELECT 1 FROM hitl_requests pause
              JOIN node_attempts n ON n.run_id=pause.run_id AND n.node_id=pause.step_id
              WHERE pause.id=NEW.payload->'recovery'->>'claimId' AND pause.run_id=r.id
                AND pause.kind='human' AND pause.responded_at IS NULL AND pause.response IS NULL
                AND pause.superseded_at IS NULL AND pause.dirty_resolution IS NULL
                AND pause.step_id=r.current_step_id
                AND n.id=w.git_recovery_claim->>'attemptId' AND n.status='NeedsInput'
                AND NOT EXISTS (
                  SELECT 1 FROM gate_chat_turns chat WHERE chat.hitl_request_id=pause.id AND chat.state='pending'
                )
            )
          )
        )
      FOR SHARE OF w
    ) THEN
      RAISE EXCEPTION 'Workspace recovery requires the current retained Git claim'
        USING ERRCODE = '23514', CONSTRAINT = 'workspace_git_recovery_owner_required';
    END IF;
  ELSIF NOT EXISTS (
    SELECT 1 FROM execution_assignments assignment JOIN runs run ON run.id = assignment.run_id
    JOIN workspaces workspace ON workspace.run_id = run.id
    WHERE run.id = NEW.run_id AND run.status IN ('Running', 'NeedsInput') AND run.execution_assignment_id = assignment.id
      AND assignment.id = NEW.execution_assignment_id AND assignment.state = 'active' AND assignment.epoch = NEW.assignment_epoch
      AND assignment.execution_host_id = NEW.execution_host_id AND assignment.addressed_stop_requested_at IS NULL
      AND workspace.ownership_kind = 'host_owned' AND workspace.removed_at IS NULL
      AND workspace.git_recovery_claim IS NULL
      AND NOT EXISTS (SELECT 1 FROM gate_chat_turns chat WHERE chat.run_id=run.id AND chat.state='pending')
      AND workspace.execution_host_id = assignment.execution_host_id
      AND workspace.execution_workspace_id = assignment.execution_workspace_id AND workspace.execution_workspace_id = NEW.target_session_id
      AND to_jsonb(workspace.workspace_generation) = NEW.payload->'generation'
    FOR SHARE OF workspace
  ) THEN
    RAISE EXCEPTION 'Workspace Git command requires the current assignment and generation'
      USING ERRCODE = '23514', CONSTRAINT = 'workspace_git_command_owner_required';
  END IF;
  IF NEW.kind = 'workspace.restore' AND NOT EXISTS (
    SELECT 1 FROM execution_commands checkpoint WHERE checkpoint.id = NEW.payload->>'checkpointId'
      AND checkpoint.kind = 'workspace.checkpoint' AND checkpoint.state = 'succeeded'
      AND checkpoint.run_id = NEW.run_id AND checkpoint.execution_host_id = NEW.execution_host_id
      AND (coalesce(checkpoint.payload->'recovery'->>'action','')='gate_chat_baseline')
          = (coalesce(NEW.payload->'recovery'->>'action','')='gate_chat_rollback')
      AND checkpoint.assignment_epoch <= NEW.assignment_epoch
      AND checkpoint.target_session_id = NEW.target_session_id AND checkpoint.result->'generation' = NEW.payload->'generation'
  ) THEN
    RAISE EXCEPTION 'Workspace restore requires a retained checkpoint for the same owner'
      USING ERRCODE = '23514', CONSTRAINT = 'workspace_restore_checkpoint_required';
  END IF;
  RETURN NEW;
END $function$;--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.guard_scratch_input_delivery_writer()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
DECLARE
  guarded boolean := false;
  new_unsealed_tombstone boolean;
  old_unsealed_tombstone boolean;
BEGIN
  IF current_setting('maister.scratch_input_delivery_writer', true) IS NOT DISTINCT FROM 'v1' THEN
    IF TG_OP = 'DELETE' THEN
      RETURN OLD;
    END IF;
    RETURN NEW;
  END IF;

  IF TG_TABLE_NAME = 'scratch_turn_input_captures' THEN
    IF TG_OP = 'DELETE' THEN
      IF pg_trigger_depth() > 1 THEN
        RETURN OLD;
      END IF;
      guarded := true;
    ELSIF TG_OP = 'UPDATE' AND pg_trigger_depth() > 1
       AND ((OLD.execution_assignment_id IS NOT NULL AND NEW.execution_assignment_id IS NULL)
            OR (OLD.workspace_id IS NOT NULL AND NEW.workspace_id IS NULL))
       AND (NEW.execution_assignment_id IS NOT DISTINCT FROM OLD.execution_assignment_id
            OR (OLD.execution_assignment_id IS NOT NULL AND NEW.execution_assignment_id IS NULL AND NEW.assignment_epoch IS NULL))
       AND (NEW.execution_assignment_id IS NULL OR NEW.assignment_epoch IS NOT DISTINCT FROM OLD.assignment_epoch)
       AND (NEW.workspace_id IS NOT DISTINCT FROM OLD.workspace_id
            OR (OLD.workspace_id IS NOT NULL AND NEW.workspace_id IS NULL AND NEW.workspace_generation IS NULL))
       AND (NEW.workspace_id IS NULL OR NEW.workspace_generation IS NOT DISTINCT FROM OLD.workspace_generation)
       AND (to_jsonb(NEW) - ARRAY['execution_assignment_id','assignment_epoch','workspace_id','workspace_generation'])
           IS NOT DISTINCT FROM
           (to_jsonb(OLD) - ARRAY['execution_assignment_id','assignment_epoch','workspace_id','workspace_generation']) THEN
      RETURN NEW;
    ELSE
      guarded := true;
    END IF;
  ELSIF TG_TABLE_NAME = 'scratch_turn_input_items' THEN
    IF TG_OP = 'DELETE' THEN
      IF pg_trigger_depth() > 1 THEN
        RETURN OLD;
      END IF;
      guarded := true;
    ELSIF TG_OP = 'UPDATE' AND pg_trigger_depth() > 1
       AND OLD.runtime_object_id IS NOT NULL
       AND NEW.runtime_object_id IS NULL
       AND NEW.runtime_object_generation IS NULL
       AND (to_jsonb(NEW) - ARRAY['runtime_object_id','runtime_object_generation'])
           IS NOT DISTINCT FROM
           (to_jsonb(OLD) - ARRAY['runtime_object_id','runtime_object_generation']) THEN
      RETURN NEW;
    ELSE
      guarded := true;
    END IF;
  ELSIF TG_TABLE_NAME = 'scratch_turn_input_bytes' THEN
    IF TG_OP = 'DELETE' AND pg_trigger_depth() > 1 THEN
      RETURN OLD;
    END IF;
    guarded := true;
  ELSIF TG_TABLE_NAME = 'scratch_runs' THEN
    IF TG_OP = 'DELETE' THEN
      IF pg_trigger_depth() > 1 THEN
        RETURN OLD;
      END IF;
      guarded := OLD.launch_request_id IS NOT NULL
        OR OLD.launch_request_digest IS NOT NULL
        OR OLD.pre_create_stage IS NOT NULL
        OR OLD.pre_create_lease_token IS NOT NULL
        OR OLD.pre_create_lease_expires_at IS NOT NULL
        OR OLD.pre_create_attempts <> 0
        OR OLD.pre_create_next_attempt_at IS NOT NULL
        OR OLD.pre_create_deadline_at IS NOT NULL
        OR OLD.pre_create_intent IS NOT NULL;
    ELSIF TG_OP = 'INSERT' THEN
      guarded := NEW.launch_request_id IS NOT NULL
        OR NEW.launch_request_digest IS NOT NULL
        OR NEW.pre_create_stage IS NOT NULL
        OR NEW.pre_create_lease_token IS NOT NULL
        OR NEW.pre_create_lease_expires_at IS NOT NULL
        OR NEW.pre_create_attempts <> 0
        OR NEW.pre_create_next_attempt_at IS NOT NULL
        OR NEW.pre_create_deadline_at IS NOT NULL
        OR NEW.pre_create_intent IS NOT NULL;
    ELSIF ROW(NEW.launch_request_id, NEW.launch_request_digest, NEW.pre_create_stage,
              NEW.pre_create_lease_token, NEW.pre_create_lease_expires_at, NEW.pre_create_attempts,
              NEW.pre_create_next_attempt_at, NEW.pre_create_deadline_at, NEW.pre_create_intent)
          IS DISTINCT FROM
          ROW(OLD.launch_request_id, OLD.launch_request_digest, OLD.pre_create_stage,
              OLD.pre_create_lease_token, OLD.pre_create_lease_expires_at, OLD.pre_create_attempts,
              OLD.pre_create_next_attempt_at, OLD.pre_create_deadline_at, OLD.pre_create_intent) THEN
      guarded := true;
    ELSIF pg_trigger_depth() = 1 AND (
      NEW.launch_request_id IS NOT NULL
      OR NEW.launch_request_digest IS NOT NULL
      OR NEW.pre_create_stage IS NOT NULL
      OR NEW.pre_create_lease_token IS NOT NULL
      OR NEW.pre_create_lease_expires_at IS NOT NULL
      OR NEW.pre_create_attempts <> 0
      OR NEW.pre_create_next_attempt_at IS NOT NULL
      OR NEW.pre_create_deadline_at IS NOT NULL
      OR NEW.pre_create_intent IS NOT NULL
    ) THEN
      guarded := true;
    END IF;
  ELSIF TG_TABLE_NAME = 'scratch_attachments' THEN
    IF TG_OP = 'DELETE' THEN
      IF pg_trigger_depth() > 1 THEN
        RETURN OLD;
      END IF;
      guarded := OLD.ordinal IS NOT NULL OR OLD.runtime_object_id IS NOT NULL;
    ELSIF TG_OP = 'INSERT' THEN
      guarded := NEW.ordinal IS NOT NULL OR NEW.runtime_object_id IS NOT NULL;
    ELSIF pg_trigger_depth() > 1
          AND OLD.runtime_object_id IS NOT NULL
          AND NEW.runtime_object_id IS NULL
          AND NEW.ordinal IS NOT DISTINCT FROM OLD.ordinal THEN
      RETURN NEW;
    ELSIF NEW.ordinal IS DISTINCT FROM OLD.ordinal
          OR NEW.runtime_object_id IS DISTINCT FROM OLD.runtime_object_id THEN
      guarded := true;
    ELSIF pg_trigger_depth() = 1 AND (
      NEW.ordinal IS NOT NULL OR NEW.runtime_object_id IS NOT NULL
    ) THEN
      guarded := true;
    END IF;
  ELSIF TG_TABLE_NAME = 'execution_runtime_objects' THEN
    IF TG_OP = 'DELETE' THEN
      IF pg_trigger_depth() > 1 THEN
        RETURN OLD;
      END IF;
      old_unsealed_tombstone := OLD.state IN ('deleting', 'deleted')
        AND OLD.size_bytes IS NULL AND OLD.sha256 IS NULL AND OLD.sealed_at IS NULL;
      guarded := old_unsealed_tombstone;
    ELSE
      new_unsealed_tombstone := NEW.state IN ('deleting', 'deleted')
        AND NEW.size_bytes IS NULL AND NEW.sha256 IS NULL AND NEW.sealed_at IS NULL;
      IF TG_OP = 'INSERT' THEN
        guarded := new_unsealed_tombstone;
      ELSE
        old_unsealed_tombstone := OLD.state IN ('deleting', 'deleted')
          AND OLD.size_bytes IS NULL AND OLD.sha256 IS NULL AND OLD.sealed_at IS NULL;
        IF new_unsealed_tombstone <> old_unsealed_tombstone THEN
          guarded := true;
        ELSIF pg_trigger_depth() = 1 AND (new_unsealed_tombstone OR old_unsealed_tombstone) THEN
          guarded := true;
        END IF;
      END IF;
    END IF;
  ELSIF TG_TABLE_NAME = 'execution_host_read_relays' THEN
    IF TG_OP = 'DELETE' THEN
      IF pg_trigger_depth() > 1 THEN
        RETURN OLD;
      END IF;
      guarded := OLD.window_state <> 'single'
        OR OLD.attempt_id IS NOT NULL
        OR OLD.window_index <> 0
        OR OLD.window_offset <> 0
        OR OLD.window_length IS NOT NULL
        OR OLD.window_sha256 IS NOT NULL
        OR OLD.window_expires_at IS NOT NULL;
    ELSIF TG_OP = 'INSERT' THEN
      guarded := NEW.window_state <> 'single'
        OR NEW.attempt_id IS NOT NULL
        OR NEW.window_index <> 0
        OR NEW.window_offset <> 0
        OR NEW.window_length IS NOT NULL
        OR NEW.window_sha256 IS NOT NULL
        OR NEW.window_expires_at IS NOT NULL;
    ELSIF NEW.window_state <> 'single'
          OR NEW.attempt_id IS NOT NULL
          OR OLD.window_state <> 'single'
          OR OLD.attempt_id IS NOT NULL
          OR ROW(NEW.window_state, NEW.attempt_id, NEW.window_index, NEW.window_offset,
                 NEW.window_length, NEW.window_sha256, NEW.window_expires_at)
             IS DISTINCT FROM
             ROW(OLD.window_state, OLD.attempt_id, OLD.window_index, OLD.window_offset,
                 OLD.window_length, OLD.window_sha256, OLD.window_expires_at) THEN
      guarded := true;
    END IF;
  END IF;

  IF guarded THEN
    RAISE EXCEPTION 'Scratch input delivery writer v1 required; stop incompatible writers under upgrade maintenance'
      USING ERRCODE = '23514', CONSTRAINT = 'scratch_input_delivery_writer_capability';
  END IF;
  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  RETURN NEW;
END $function$;--> statement-breakpoint
DROP TRIGGER scratch_turn_input_captures_01_writer_trg ON scratch_turn_input_captures;--> statement-breakpoint
CREATE TRIGGER scratch_turn_input_captures_01_writer_trg
  BEFORE INSERT OR UPDATE OR DELETE ON scratch_turn_input_captures
  FOR EACH ROW EXECUTE FUNCTION guard_scratch_input_delivery_writer();--> statement-breakpoint
DROP TRIGGER scratch_turn_input_items_01_writer_trg ON scratch_turn_input_items;--> statement-breakpoint
CREATE TRIGGER scratch_turn_input_items_01_writer_trg
  BEFORE INSERT OR UPDATE OR DELETE ON scratch_turn_input_items
  FOR EACH ROW EXECUTE FUNCTION guard_scratch_input_delivery_writer();--> statement-breakpoint
DROP TRIGGER scratch_turn_input_bytes_writer_trg ON scratch_turn_input_bytes;--> statement-breakpoint
CREATE TRIGGER scratch_turn_input_bytes_writer_trg
  BEFORE INSERT OR UPDATE OR DELETE ON scratch_turn_input_bytes
  FOR EACH ROW EXECUTE FUNCTION guard_scratch_input_delivery_writer();--> statement-breakpoint
DROP TRIGGER scratch_runs_input_delivery_writer_trg ON scratch_runs;--> statement-breakpoint
CREATE TRIGGER scratch_runs_input_delivery_writer_trg
  BEFORE INSERT OR UPDATE OR DELETE ON scratch_runs
  FOR EACH ROW EXECUTE FUNCTION guard_scratch_input_delivery_writer();--> statement-breakpoint
DROP TRIGGER scratch_attachments_input_delivery_writer_trg ON scratch_attachments;--> statement-breakpoint
CREATE TRIGGER scratch_attachments_input_delivery_writer_trg
  BEFORE INSERT OR UPDATE OR DELETE ON scratch_attachments
  FOR EACH ROW EXECUTE FUNCTION guard_scratch_input_delivery_writer();--> statement-breakpoint
DROP TRIGGER execution_runtime_objects_scratch_input_writer_trg ON execution_runtime_objects;--> statement-breakpoint
CREATE TRIGGER execution_runtime_objects_scratch_input_writer_trg
  BEFORE INSERT OR UPDATE OR DELETE ON execution_runtime_objects
  FOR EACH ROW EXECUTE FUNCTION guard_scratch_input_delivery_writer();--> statement-breakpoint
DROP TRIGGER execution_host_read_relays_multi_window_writer_trg ON execution_host_read_relays;--> statement-breakpoint
CREATE TRIGGER execution_host_read_relays_multi_window_writer_trg
  BEFORE INSERT OR UPDATE OR DELETE ON execution_host_read_relays
  FOR EACH ROW EXECUTE FUNCTION guard_scratch_input_delivery_writer();--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.project_config_guard_intent()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
DECLARE
  allowed boolean;
BEGIN
  IF (NEW.execution_host_id, NEW.host_store_id) IS DISTINCT FROM (OLD.execution_host_id, OLD.host_store_id)
    OR (OLD.checkout_generation IS NOT NULL AND NEW.checkout_generation IS DISTINCT FROM OLD.checkout_generation)
    OR (OLD.settled_operation_digest IS NOT NULL AND NEW.settled_operation_digest IS DISTINCT FROM OLD.settled_operation_digest)
    OR (OLD.host_operation_id IS NOT NULL AND NEW.host_operation_id IS DISTINCT FROM OLD.host_operation_id AND
        (NEW.host_operation_id IS NOT NULL OR NOT EXISTS (
          SELECT FROM project_host_operations op WHERE op.id=OLD.host_operation_id
            AND NEW.cleanup_state='complete'
            AND NEW.expires_at<=clock_timestamp()
            AND (
              (op.applied_at IS NOT NULL AND op.retired_at IS NOT NULL AND op.receipt_digest IS NOT NULL
                AND NEW.settled_operation_digest=task_launch_admission_digest(jsonb_build_object(
                  'operationId',op.id,'projectId',op.project_id,'hostId',op.execution_host_id,'storeId',op.host_store_id,
                  'purpose',op.purpose,'generation',op.checkout_generation,'request',op.request_digest,'outcome',op.receipt_digest)))
              OR (op.state='cancelled' AND op.deadline_at<=clock_timestamp()
                AND NEW.settled_operation_digest=task_launch_admission_digest(jsonb_build_object(
                  'operationId',op.id,'projectId',op.project_id,'hostId',op.execution_host_id,'storeId',op.host_store_id,
                  'purpose',op.purpose,'generation',op.checkout_generation,'request',op.request_digest,'outcome','cancelled')))
            )
            FOR SHARE))) THEN
    RAISE EXCEPTION 'project configuration target and receipts are immutable' USING ERRCODE='23514';
  END IF;
  IF ROW(NEW.id, NEW.project_id, NEW.actor_user_id, NEW.snapshot, NEW.snapshot_digest, NEW.expires_at, NEW.created_at)
     IS DISTINCT FROM
     ROW(OLD.id, OLD.project_id, OLD.actor_user_id, OLD.snapshot, OLD.snapshot_digest, OLD.expires_at, OLD.created_at) THEN
    RAISE EXCEPTION 'project configuration review is immutable' USING ERRCODE = '23514';
  END IF;
  IF OLD.accepted_at IS NOT NULL AND NEW.accepted_at IS DISTINCT FROM OLD.accepted_at THEN
    RAISE EXCEPTION 'accepted configuration intent is immutable' USING ERRCODE = '23514';
  END IF;
  IF TG_TABLE_NAME = 'project_config_persist_operations' THEN
    IF (NEW.repository_key IS DISTINCT FROM OLD.repository_key AND NOT (
         OLD.execution_host_id IS NOT NULL AND OLD.accepted_at IS NULL AND NEW.accepted_at IS NOT NULL
         AND NEW.checkout_generation IS NOT NULL AND NEW.host_operation_id IS NOT NULL))
       OR (OLD.prepared_sha IS NOT NULL AND NEW.prepared_sha IS DISTINCT FROM OLD.prepared_sha)
       OR (OLD.committed_sha IS NOT NULL AND NEW.committed_sha IS DISTINCT FROM OLD.committed_sha) THEN
      RAISE EXCEPTION 'project configuration provenance is immutable' USING ERRCODE = '23514';
    END IF;
    allowed := NEW.state = OLD.state OR CASE OLD.state
      WHEN 'previewed' THEN NEW.state IN ('preparing','noop','stale','failed')
      WHEN 'preparing' THEN NEW.state IN ('prepared','failed','stale','recovery_required')
      WHEN 'prepared' THEN NEW.state IN ('publishing','stale','recovery_required')
      WHEN 'publishing' THEN NEW.state IN ('committed','recovery_required')
      WHEN 'recovery_required' THEN NEW.state IN ('prepared','publishing','committed','failed','stale')
      ELSE false END;
  ELSE
    IF NEW.operation_id IS DISTINCT FROM OLD.operation_id THEN
      RAISE EXCEPTION 'project configuration push parent is immutable' USING ERRCODE = '23514';
    END IF;
    allowed := NEW.state = OLD.state OR CASE OLD.state
      WHEN 'previewed' THEN NEW.state IN ('pending','stale')
      WHEN 'pending' THEN NEW.state IN ('succeeded','failed','unknown')
      WHEN 'unknown' THEN NEW.state IN ('succeeded','failed','stale')
      ELSE false END;
  END IF;
  IF NOT allowed THEN
    RAISE EXCEPTION 'project configuration transition % -> % is not allowed', OLD.state, NEW.state
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$function$;
