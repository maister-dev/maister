CREATE OR REPLACE FUNCTION public.guard_assignment_link_identity()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
DECLARE
  expected_agent text;
BEGIN
  IF TG_TABLE_NAME = 'runs' THEN
    expected_agent := NEW.agent_id;
  ELSE
    expected_agent := NEW.settings_snapshot->>'agentId';
  END IF;
  IF (NEW.execution_witness IS NOT NULL AND (
      NEW.agent_link_id IS DISTINCT FROM NEW.execution_witness->>'attachmentId'
      OR (NEW.execution_witness->>'targetKind' = 'agent') IS DISTINCT FROM (NEW.agent_link_id IS NOT NULL)
    )) OR (NEW.agent_link_id IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM agent_project_links l
      WHERE l.id = NEW.agent_link_id AND l.project_id = NEW.project_id AND l.agent_id = expected_agent
    )) THEN
    RAISE EXCEPTION 'Launch capacity requires the witnessed project attachment'
      USING ERRCODE = '23514', CONSTRAINT = 'assignment_link_identity';
  END IF;
  RETURN NEW;
END $function$;
