CREATE OR REPLACE FUNCTION public.guard_agent_event_writer()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
DECLARE
  c agent_event_claims%ROWTYPE;
  source_id text;
  source_kind text;
  replacement text;
BEGIN
  IF TG_OP='UPDATE' THEN
    IF OLD.agent_event_claim_id IS DISTINCT FROM NEW.agent_event_claim_id
       OR OLD.trigger_event_id IS DISTINCT FROM NEW.trigger_event_id THEN
      RAISE EXCEPTION 'Immutable project event identity' USING ERRCODE='23514';
    END IF;
    -- Allow FK ON DELETE SET NULL on agent_id when the referenced agent row was deleted.
    IF TG_TABLE_NAME='tasks' AND OLD.agent_id IS NOT NULL AND NEW.agent_id IS NULL
       AND OLD.project_id IS NOT DISTINCT FROM NEW.project_id
       AND NOT EXISTS (SELECT 1 FROM agents WHERE id=OLD.agent_id) THEN
      RETURN NEW;
    END IF;
    IF TG_TABLE_NAME='runs' THEN
      IF OLD.agent_id IS NOT NULL AND NEW.agent_id IS NULL
         AND OLD.project_id IS NOT DISTINCT FROM NEW.project_id
         AND OLD.company_id IS NOT DISTINCT FROM NEW.company_id
         AND OLD.source_agent_id IS NOT DISTINCT FROM NEW.source_agent_id
         AND OLD.trigger_source IS NOT DISTINCT FROM NEW.trigger_source
         AND OLD.retry_of_run_id IS NOT DISTINCT FROM NEW.retry_of_run_id
         AND OLD.task_id IS NOT DISTINCT FROM NEW.task_id
         AND NOT EXISTS (SELECT 1 FROM agents WHERE id=OLD.agent_id) THEN
        RETURN NEW;
      END IF;
    END IF;
  END IF;
  IF TG_TABLE_NAME <> 'tasks' THEN
    IF NEW.company_id IS NOT NULL THEN
      IF NEW.agent_event_claim_id IS NOT NULL THEN
        RAISE EXCEPTION 'Company event cannot use a project claim' USING ERRCODE='23514';
      END IF;
      RETURN NEW;
    END IF;
    source_kind := NEW.trigger_source;
    source_id := NEW.source_agent_id;
  END IF;
  IF NEW.trigger_event_id IS NULL AND NEW.agent_event_claim_id IS NULL THEN RETURN NEW; END IF;
  IF TG_TABLE_NAME='tasks' THEN
    source_id := NEW.agent_id;
  ELSIF TG_TABLE_NAME='runs' THEN
    source_id := coalesce(source_id,NEW.agent_id);
    replacement := NEW.retry_of_run_id;
  END IF;
  IF current_setting('maister.agent_event_claim_writer',true) IS DISTINCT FROM 'v1' THEN
    RAISE EXCEPTION 'Project event requires maister.agent_event_claim_writer v1' USING ERRCODE='23514';
  END IF;
  SELECT * INTO c FROM agent_event_claims WHERE id=NEW.agent_event_claim_id FOR UPDATE;
  IF NOT FOUND OR c.project_id IS DISTINCT FROM NEW.project_id OR c.source_agent_id IS DISTINCT FROM source_id
    OR c.external_event_id IS DISTINCT FROM NEW.trigger_event_id
    OR (TG_TABLE_NAME <> 'tasks' AND c.trigger_source IS DISTINCT FROM source_kind)
    OR (TG_TABLE_NAME='tasks' AND c.task_id IS NOT NULL AND c.task_id<>NEW.id)
    OR (TG_TABLE_NAME='runs' AND replacement IS NULL AND c.run_id IS NOT NULL AND c.run_id<>NEW.id)
    OR (replacement IS NOT NULL AND NOT EXISTS (SELECT 1 FROM runs r WHERE r.id=replacement AND r.agent_event_claim_id=c.id))
  THEN RAISE EXCEPTION 'Project event claim mismatch' USING ERRCODE='23514'; END IF;
  IF TG_TABLE_NAME='runs' AND replacement IS NULL THEN
    IF c.task_id IS NOT NULL AND c.task_id IS DISTINCT FROM NEW.task_id THEN
      RAISE EXCEPTION 'Project event carrier mismatch' USING ERRCODE='23514';
    END IF;
  END IF;
  RETURN NEW;
END $function$;
