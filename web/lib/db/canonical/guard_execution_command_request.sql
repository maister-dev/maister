CREATE OR REPLACE FUNCTION public.guard_execution_command_request()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
DECLARE
  c execution_commands%ROWTYPE;
  digest_input jsonb;
  ref text;
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF EXISTS (SELECT 1 FROM execution_commands WHERE id = OLD.command_id AND retired_at IS NULL) THEN
      RAISE EXCEPTION USING ERRCODE = '23514', CONSTRAINT = 'private_command_unsettled',
        MESSAGE = 'An unretired command needs its original private request';
    END IF;
    RETURN OLD;
  END IF;
  IF TG_OP = 'UPDATE' THEN
    RAISE EXCEPTION USING ERRCODE = '23514', CONSTRAINT = 'private_command_immutable',
      MESSAGE = 'A private command request is immutable';
  END IF;
  SELECT * INTO c FROM execution_commands
    WHERE id = NEW.command_id AND payload->'privateRequestVersion' = '1'::jsonb
    FOR UPDATE;
  IF NOT FOUND OR c.kind <> NEW.kind OR NEW.request_version <> 1
    OR c.retired_at IS NOT NULL OR c.state <> 'queued' OR c.attempts <> 0
    OR (c.target_session_id IS NULL) <> (NEW.kind = 'mcp.prepare')
    OR NOT EXISTS (
      SELECT 1 FROM execution_assignments a WHERE a.id = c.execution_assignment_id
        AND a.execution_host_id = c.execution_host_id AND a.run_id = c.run_id
        AND a.epoch = c.assignment_epoch
    ) THEN
    RAISE EXCEPTION USING ERRCODE = '23514', CONSTRAINT = 'private_command_owner',
      MESSAGE = 'A new private command requires its matching owner and target';
  END IF;
  digest_input := jsonb_build_object('version', NEW.request_version, 'commandId', c.id,
    'kind', c.kind, 'hostId', c.execution_host_id, 'runId', c.run_id,
    'assignmentId', c.execution_assignment_id, 'assignmentEpoch', c.assignment_epoch,
    'target', c.target_session_id, 'issuedAt', to_char(c.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'payload', NEW.payload);
  IF task_launch_admission_digest(digest_input) IS DISTINCT FROM NEW.request_sha256
    OR NEW.payload ?| ARRAY['credential','credentials','token','env','headers','authorization']
    OR (NEW.kind = 'session.steer' AND
        (NEW.payload->>'parentCommandId' IS DISTINCT FROM c.payload->>'parentCommandId'
          OR NEW.payload - ARRAY['parentCommandId','contentBlocks'] <> '{}'::jsonb
          OR jsonb_typeof(NEW.payload->'contentBlocks') IS DISTINCT FROM 'array'))
    OR (NEW.kind = 'mcp.prepare' AND
        (NEW.payload->>'artifactDigest' IS DISTINCT FROM c.payload->>'artifactDigest'
          OR NEW.payload - ARRAY['refId','artifactDigest','packageName','registryName','version','runtime','integrity','executable'] <> '{}'::jsonb))
    OR (NEW.kind = 'workspace.publication' AND
        (NEW.payload->>'action' IS DISTINCT FROM c.payload->>'action'
          OR NEW.payload->>'remote' IS DISTINCT FROM 'origin'
          OR NEW.payload - ARRAY['action','remote','headRef','expectedHead','expectedRemoteHead','repoIdentity','baseRef','title','body','draft'] <> '{}'::jsonb))
  THEN
    RAISE EXCEPTION USING ERRCODE = '23514', CONSTRAINT = 'private_command_digest',
      MESSAGE = 'Private command identity or request digest mismatch';
  END IF;
  IF NEW.kind = 'workspace.publication' AND EXISTS (
    SELECT 1 FROM runs r WHERE r.id = c.run_id AND r.agent_kind = 'operational'
  ) THEN
    RAISE EXCEPTION USING ERRCODE = '23514', CONSTRAINT = 'operational_delivery_forbidden',
      MESSAGE = 'Operational runs cannot publish retained workspaces';
  END IF;
  IF NEW.kind = 'session.steer' THEN
    FOR ref IN SELECT DISTINCT block->>'objectId' FROM jsonb_array_elements(NEW.payload->'contentBlocks') block
      WHERE block->>'type' = 'runtime_object' ORDER BY 1
    LOOP
      PERFORM 1 FROM execution_runtime_objects o WHERE o.id = ref
        AND o.run_id = c.run_id AND o.execution_host_id = c.execution_host_id
        AND o.execution_assignment_id = c.execution_assignment_id AND o.assignment_epoch = c.assignment_epoch
        AND o.state = 'available' FOR UPDATE;
      IF NOT FOUND THEN
        RAISE EXCEPTION USING ERRCODE = '23514', CONSTRAINT = 'private_command_object_owner',
          MESSAGE = 'Steering requires a sealed object under the original owner';
      END IF;
    END LOOP;
  END IF;
  RETURN NEW;
END $function$;
