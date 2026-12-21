CREATE OR REPLACE FUNCTION public.guard_agent_event_claim()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
BEGIN
  IF TG_OP='UPDATE' AND (
    (to_jsonb(OLD)-'task_id'-'run_id') IS DISTINCT FROM (to_jsonb(NEW)-'task_id'-'run_id')
    OR (OLD.task_id IS NOT NULL AND NEW.task_id IS DISTINCT FROM OLD.task_id)
    OR (OLD.run_id IS NOT NULL AND NEW.run_id IS DISTINCT FROM OLD.run_id)
  ) THEN
    RAISE EXCEPTION 'Immutable agent event identity or effect' USING ERRCODE='23514';
  END IF;
  IF EXISTS (SELECT 1 FROM agent_event_quarantine q WHERE q.project_id=NEW.project_id
    AND q.source_agent_id=NEW.source_agent_id AND q.external_event_id=NEW.external_event_id
    AND q.trigger_source IN ('*',NEW.trigger_source)) THEN
    RAISE EXCEPTION 'agent_event_identity_unknown' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $function$;
