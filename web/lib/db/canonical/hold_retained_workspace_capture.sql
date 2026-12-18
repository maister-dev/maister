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
END $function$;
