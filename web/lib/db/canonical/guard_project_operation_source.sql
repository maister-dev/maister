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
