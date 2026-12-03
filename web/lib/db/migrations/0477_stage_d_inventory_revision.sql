CREATE TABLE "execution_host_inventory_revision" (
	"id" text PRIMARY KEY NOT NULL,
	"revision" bigint DEFAULT 0 NOT NULL,
	CONSTRAINT "execution_host_inventory_revision_singleton_ck" CHECK ("execution_host_inventory_revision"."id" = 'singleton' AND "execution_host_inventory_revision"."revision" >= 0)
);
--> statement-breakpoint
INSERT INTO execution_host_inventory_revision(id) VALUES ('singleton');
--> statement-breakpoint
CREATE FUNCTION advance_execution_host_inventory_revision() RETURNS trigger LANGUAGE plpgsql AS $$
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
$$;
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER stage_d_inventory_hosts AFTER INSERT OR UPDATE OR DELETE ON execution_hosts
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION advance_execution_host_inventory_revision();
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER stage_d_inventory_enrollments AFTER INSERT OR UPDATE OR DELETE ON execution_host_enrollments
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION advance_execution_host_inventory_revision();
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER stage_d_inventory_observations AFTER INSERT OR UPDATE OR DELETE ON execution_host_observations
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION advance_execution_host_inventory_revision();
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER stage_d_inventory_delivery AFTER INSERT OR UPDATE OR DELETE ON execution_host_delivery
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION advance_execution_host_inventory_revision();
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER stage_d_inventory_readiness AFTER INSERT OR UPDATE OR DELETE ON execution_host_project_readiness
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION advance_execution_host_inventory_revision();
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER stage_d_inventory_reservations AFTER INSERT OR UPDATE OR DELETE ON task_launch_host_reservations
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION advance_execution_host_inventory_revision();
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER stage_d_inventory_assignments AFTER INSERT OR UPDATE OR DELETE ON execution_assignments
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION advance_execution_host_inventory_revision();
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER stage_d_inventory_pressure AFTER INSERT OR UPDATE OR DELETE ON execution_host_pressure
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION advance_execution_host_inventory_revision();
