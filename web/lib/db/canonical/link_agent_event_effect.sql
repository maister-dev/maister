CREATE OR REPLACE FUNCTION public.link_agent_event_effect()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
BEGIN
  IF TG_TABLE_NAME='tasks' THEN
    UPDATE agent_event_claims SET task_id=NEW.id WHERE id=NEW.agent_event_claim_id;
  ELSIF NEW.retry_of_run_id IS NULL THEN
    UPDATE agent_event_claims SET run_id=NEW.id WHERE id=NEW.agent_event_claim_id;
  END IF;
  RETURN NEW;
END $function$;
