SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
-- Deploy claim-aware writers against 0528 and drain old clients before this migration.
LOCK TABLE tasks, runs, agent_trigger_attempts, agent_event_claims, agent_event_quarantine IN ACCESS EXCLUSIVE MODE;
--> statement-breakpoint
SELECT backfill_agent_event_claims();
--> statement-breakpoint
DROP FUNCTION backfill_agent_event_claims();
--> statement-breakpoint
DO $$
BEGIN
  IF (SELECT count(*) FROM pg_index i WHERE i.indisvalid AND i.indisready AND i.indisunique
    AND i.indexrelid IN ('tasks_agent_event_claim_uq'::regclass,'runs_agent_event_claim_uq'::regclass,
      'agent_event_claim_identity'::regclass)) <> 3 THEN
    RAISE EXCEPTION 'Scoped event indexes are not ready for cutover';
  END IF;
END $$;
--> statement-breakpoint
CREATE TRIGGER agent_event_task_writer BEFORE INSERT OR UPDATE OF project_id,agent_id,trigger_event_id,agent_event_claim_id
  ON tasks FOR EACH ROW EXECUTE FUNCTION guard_agent_event_writer();
--> statement-breakpoint
CREATE TRIGGER agent_event_run_writer BEFORE INSERT OR UPDATE OF project_id,company_id,agent_id,source_agent_id,
  trigger_source,trigger_event_id,agent_event_claim_id,retry_of_run_id,task_id ON runs
  FOR EACH ROW EXECUTE FUNCTION guard_agent_event_writer();
--> statement-breakpoint
CREATE TRIGGER project_event_attempt_writer BEFORE INSERT OR UPDATE OF project_id,company_id,source_agent_id,
  trigger_source,trigger_event_id,agent_event_claim_id ON agent_trigger_attempts
  FOR EACH ROW EXECUTE FUNCTION guard_agent_event_writer();
--> statement-breakpoint
CREATE TRIGGER agent_event_task_link AFTER INSERT ON tasks FOR EACH ROW
  WHEN (NEW.agent_event_claim_id IS NOT NULL) EXECUTE FUNCTION link_agent_event_effect();
--> statement-breakpoint
CREATE TRIGGER agent_event_run_link AFTER INSERT ON runs FOR EACH ROW
  WHEN (NEW.agent_event_claim_id IS NOT NULL) EXECUTE FUNCTION link_agent_event_effect();
--> statement-breakpoint
DROP INDEX "runs_agent_trigger_event_uq";--> statement-breakpoint
DROP INDEX "tasks_agent_trigger_event_uq";
