CREATE OR REPLACE FUNCTION public.advance_execution_host_inventory_revision()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF TG_TABLE_NAME = 'execution_host_delivery' THEN
      IF ROW(OLD.session_id, OLD.closed_at, OLD.effective_operations) IS NOT DISTINCT FROM
         ROW(NEW.session_id, NEW.closed_at, NEW.effective_operations) THEN RETURN NEW; END IF;
    ELSIF TG_TABLE_NAME = 'execution_hosts' THEN
      IF ROW(OLD.display_name, OLD.readiness, OLD.readiness_reason, OLD.last_boot_id, OLD.capabilities, OLD.retired_at)
         IS NOT DISTINCT FROM ROW(NEW.display_name, NEW.readiness, NEW.readiness_reason, NEW.last_boot_id, NEW.capabilities, NEW.retired_at)
         THEN RETURN NEW; END IF;
    ELSIF TG_TABLE_NAME = 'execution_host_project_readiness' THEN
      IF ROW(OLD.observation_id, OLD.runner_revision, OLD.effective_profile_digest, OLD.reason)
         IS NOT DISTINCT FROM ROW(NEW.observation_id, NEW.runner_revision, NEW.effective_profile_digest, NEW.reason)
         THEN RETURN NEW; END IF;
    ELSIF TG_TABLE_NAME = 'execution_assignments' THEN
      IF ROW(OLD.state, OLD.execution_host_id) IS NOT DISTINCT FROM ROW(NEW.state, NEW.execution_host_id)
         THEN RETURN NEW; END IF;
    END IF;
  END IF;
  UPDATE execution_host_inventory_revision SET revision = revision + 1 WHERE id = 'singleton';
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END;
$function$;
