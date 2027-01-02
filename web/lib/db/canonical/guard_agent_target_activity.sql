CREATE OR REPLACE FUNCTION public.guard_agent_target_activity()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
DECLARE
  side jsonb;
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF (OLD.agent_target_witness IS NULL AND OLD.event_kind <> 'execution_target_changed')
      OR NOT EXISTS (SELECT 1 FROM tasks WHERE id=OLD.task_id)
      OR NOT EXISTS (SELECT 1 FROM projects WHERE id=OLD.project_id) THEN
      RETURN OLD;
    END IF;
    RAISE check_violation USING MESSAGE='Assignment evidence belongs to its task',
      CONSTRAINT='task_agent_target_witness_immutable';
  END IF;
  IF TG_OP = 'UPDATE' THEN
    IF NEW IS DISTINCT FROM OLD AND (OLD.agent_target_witness IS NOT NULL
       OR NEW.agent_target_witness IS NOT NULL OR NEW.event_kind='execution_target_changed'
       OR OLD.event_kind='execution_target_changed') THEN
      RAISE check_violation USING MESSAGE='Task target evidence is immutable',
        CONSTRAINT='task_agent_target_witness_immutable';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.agent_target_witness IS NOT NULL THEN
    PERFORM public.assert_agent_work_history_writer();
  END IF;
  IF NEW.event_kind <> 'execution_target_changed' OR
    (NEW.payload#>>'{previousTarget,kind}' IS DISTINCT FROM 'agent'
     AND NEW.payload#>>'{nextTarget,kind}' IS DISTINCT FROM 'agent') THEN RETURN NEW; END IF;
  PERFORM public.assert_agent_work_history_writer();
  IF NEW.agent_target_witness IS NULL THEN
    RAISE check_violation USING MESSAGE='Missing agent assignment evidence',
      CONSTRAINT='task_agent_target_witness_required';
  END IF;
  -- Leave malformed JSON to the shape constraint. Match identities under
  -- deterministic locks even for writers outside the application service.
  IF NOT public.valid_task_agent_target_witness(NEW.event_kind,NEW.payload,NEW.agent_target_witness)
    THEN RETURN NEW; END IF;
  PERFORM 1 FROM tasks t WHERE t.id=NEW.task_id AND t.project_id=NEW.project_id FOR SHARE;
  PERFORM id FROM agent_project_links
    WHERE project_id=NEW.project_id AND id IN (NEW.agent_target_witness#>>'{previous,linkId}',
      NEW.agent_target_witness#>>'{next,linkId}') ORDER BY id FOR SHARE;
  FOREACH side IN ARRAY ARRAY[NEW.agent_target_witness->'previous',NEW.agent_target_witness->'next'] LOOP
    IF side <> 'null'::jsonb AND NOT EXISTS (
      SELECT 1 FROM agent_project_links WHERE project_id=NEW.project_id
        AND id=side->>'linkId' AND agent_id=side->>'agentId'
    ) THEN
      RAISE check_violation USING MESSAGE='Assignment identity does not match this project attachment',
        CONSTRAINT='task_agent_target_witness_binding';
    END IF;
  END LOOP;
  IF NOT EXISTS (SELECT 1 FROM tasks t WHERE t.id=NEW.task_id AND t.project_id=NEW.project_id
      AND t.target_revision::text=NEW.agent_target_witness->>'nextTargetRevision'
      AND t.assigned_agent_link_id IS NOT DISTINCT FROM NEW.agent_target_witness#>>'{next,linkId}'
      AND t.flow_id IS NOT DISTINCT FROM NEW.payload#>>'{nextTarget,flowId}') THEN
    RAISE check_violation USING MESSAGE='Assignment evidence does not match the task',
      CONSTRAINT='task_agent_target_witness_binding';
  END IF;
  RETURN NEW;
END $function$;
