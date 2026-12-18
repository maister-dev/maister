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
$function$;
