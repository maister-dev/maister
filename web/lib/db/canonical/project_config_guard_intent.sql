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
