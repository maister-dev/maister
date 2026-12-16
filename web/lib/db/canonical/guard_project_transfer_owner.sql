CREATE OR REPLACE FUNCTION public.guard_project_transfer_owner()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
BEGIN
  IF TG_OP='UPDATE' AND ((to_jsonb(OLD)-'sealed_at') IS DISTINCT FROM (to_jsonb(NEW)-'sealed_at')
      OR (OLD.sealed_at IS NOT NULL AND OLD.sealed_at IS DISTINCT FROM NEW.sealed_at)) THEN
    RAISE EXCEPTION USING ERRCODE='23514', MESSAGE='Project transfer scope is immutable';
  END IF;
  IF TG_OP='DELETE' THEN
    IF EXISTS (SELECT FROM project_host_operations op WHERE op.id=OLD.operation_id
        AND op.applied_at IS NULL AND op.state<>'cancelled' FOR SHARE)
       OR EXISTS (SELECT FROM project_registration_intents i WHERE i.id=OLD.registration_intent_id
        AND i.state='reviewed' AND i.manifest_digest=OLD.sha256 FOR SHARE) THEN
      RAISE EXCEPTION USING ERRCODE='23514', MESSAGE='Project transfer still held by its owner';
    END IF;
    RETURN OLD;
  END IF;
  IF NEW.operation_id IS NOT NULL AND NOT EXISTS (
      SELECT FROM project_host_operations op WHERE op.id=NEW.operation_id
        AND op.project_id IS NOT DISTINCT FROM NEW.project_id
        AND op.registration_intent_id IS NOT DISTINCT FROM NEW.registration_intent_id
        AND op.execution_host_id=NEW.execution_host_id AND op.host_store_id=NEW.host_store_id
        AND op.request_digest=NEW.request_digest AND op.request_payload->>'authorityDigest'=NEW.authority_digest
        AND op.applied_at IS NULL AND op.state<>'cancelled' FOR SHARE) THEN
    RAISE EXCEPTION USING ERRCODE='23514', MESSAGE='Project transfer requires matching operation authority';
  END IF;
  RETURN NEW;
END $function$;
