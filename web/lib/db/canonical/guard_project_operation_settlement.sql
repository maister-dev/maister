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
