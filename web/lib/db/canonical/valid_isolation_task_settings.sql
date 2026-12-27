CREATE OR REPLACE FUNCTION public.valid_isolation_task_settings(version smallint, settings jsonb)
 RETURNS boolean
 LANGUAGE plpgsql
 IMMUTABLE
AS $function$
DECLARE
  slots jsonb := settings->'sessions';
BEGIN
  IF jsonb_typeof(slots) IS DISTINCT FROM 'array' THEN RETURN (version IS NULL AND NOT (settings ? 'isolationWorkspaceDecision')) IS TRUE; END IF;
  IF version IS NULL THEN
    RETURN (NOT (settings ? 'isolationWorkspaceDecision') AND NOT EXISTS (
      SELECT 1 FROM jsonb_array_elements(slots) item WHERE item ? 'isolationDecision'
    )) IS TRUE;
  END IF;
  RETURN (version = 1 AND settings->'version' = '2'::jsonb AND jsonb_array_length(slots) BETWEEN 1 AND 64
    AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(slots) item WHERE
      NOT public.valid_isolation_decision(item->'isolationDecision',false)
      OR item->>'sessionName' IS DISTINCT FROM item#>>'{isolationDecision,slot}'
      OR item->>'runnerId' IS DISTINCT FROM item#>>'{isolationDecision,runnerId}')
    AND (settings->'isolationWorkspaceDecision' = 'null'::jsonb
      OR (settings#>>'{isolationWorkspaceDecision,slot}' = 'workspace_command'
        AND public.valid_isolation_decision(settings->'isolationWorkspaceDecision',false)))) IS TRUE;
END $function$;
