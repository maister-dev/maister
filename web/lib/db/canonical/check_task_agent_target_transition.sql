CREATE OR REPLACE FUNCTION public.check_task_agent_target_transition()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
DECLARE
  prior_link text;
  prior_flow text;
  prior_revision integer := 0;
BEGIN
  IF TG_OP='UPDATE' THEN
    prior_link := OLD.assigned_agent_link_id;
    prior_flow := OLD.flow_id;
    prior_revision := OLD.target_revision;
    IF prior_link IS NOT DISTINCT FROM NEW.assigned_agent_link_id AND prior_revision=NEW.target_revision
      THEN RETURN NULL; END IF;
  END IF;
  IF prior_link IS NULL AND NEW.assigned_agent_link_id IS NULL THEN RETURN NULL; END IF;
  PERFORM public.assert_agent_work_history_writer();
  IF NOT EXISTS (SELECT 1 FROM tasks WHERE id=NEW.id) THEN RETURN NULL; END IF;
  IF NOT EXISTS (
    SELECT 1 FROM task_activity a WHERE a.task_id=NEW.id AND a.project_id=NEW.project_id
      AND a.agent_target_witness IS NOT NULL
      AND a.agent_target_witness->>'nextTargetRevision'=NEW.target_revision::text
      AND a.agent_target_witness->>'previousTargetRevision'=prior_revision::text
      AND a.agent_target_witness#>>'{previous,linkId}' IS NOT DISTINCT FROM prior_link
      AND a.agent_target_witness#>>'{next,linkId}' IS NOT DISTINCT FROM NEW.assigned_agent_link_id
      AND a.payload#>>'{previousTarget,flowId}' IS NOT DISTINCT FROM prior_flow
      AND a.payload#>>'{nextTarget,flowId}' IS NOT DISTINCT FROM NEW.flow_id
  ) THEN
    RAISE check_violation USING MESSAGE='Agent target mutation requires matching activity',
      CONSTRAINT='task_agent_target_witness_required';
  END IF;
  RETURN NULL;
END $function$;
