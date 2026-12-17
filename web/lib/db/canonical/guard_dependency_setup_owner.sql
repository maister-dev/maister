CREATE OR REPLACE FUNCTION public.guard_dependency_setup_owner()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
BEGIN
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
      AND ((NEW.status='running' AND op.state='queued') OR (NEW.status='failed') OR
        (NEW.status='succeeded' AND op.receipt_ref->>'phase'='completed' AND op.completed_at IS NOT NULL))
    FOR SHARE
  ) THEN
    RAISE EXCEPTION USING ERRCODE='23514', MESSAGE='Dependency setup needs the matching physical operation';
  END IF;
  RETURN NEW;
END $function$;
