CREATE TABLE "execution_command_requests" (
	"command_id" text PRIMARY KEY NOT NULL,
	"kind" text NOT NULL,
	"request_version" integer DEFAULT 1 NOT NULL,
	"request_sha256" text NOT NULL,
	"payload" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "execution_command_requests_kind" CHECK ("execution_command_requests"."kind" IN ('session.steer','mcp.prepare','workspace.publication')),
	CONSTRAINT "execution_command_requests_version" CHECK ("execution_command_requests"."request_version" >= 1),
	CONSTRAINT "execution_command_requests_digest" CHECK ("execution_command_requests"."request_sha256" ~ '^[a-f0-9]{64}$'),
	CONSTRAINT "execution_command_requests_payload" CHECK (jsonb_typeof("execution_command_requests"."payload") = 'object' AND octet_length("execution_command_requests"."payload"::text) <= 1048576)
);
--> statement-breakpoint
ALTER TABLE "execution_command_requests" ADD CONSTRAINT "execution_command_requests_command_id_execution_commands_id_fk" FOREIGN KEY ("command_id") REFERENCES "public"."execution_commands"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
-- Private bodies must be created in the transaction that first admits the command.
-- All object keys in the versioned payload schemas are ASCII, and numbers integral.
CREATE FUNCTION guard_execution_command_request() RETURNS trigger LANGUAGE plpgsql AS $$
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
END $$;
--> statement-breakpoint
CREATE TRIGGER execution_command_requests_guard BEFORE INSERT OR UPDATE OR DELETE ON execution_command_requests
  FOR EACH ROW EXECUTE FUNCTION guard_execution_command_request();
--> statement-breakpoint
CREATE FUNCTION guard_private_command_owner() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.payload ? 'privateRequestVersion' AND
      (OLD.payload->'privateRequestVersion' IS DISTINCT FROM NEW.payload->'privateRequestVersion'
       OR OLD.retired_at IS NOT NULL) THEN
    RAISE EXCEPTION USING ERRCODE = '23514', CONSTRAINT = 'private_command_identity',
      MESSAGE = 'A private command must declare its version at issuance';
  END IF;
  IF OLD.payload ? 'privateRequestVersion' THEN
    IF TG_OP = 'DELETE' THEN
      RAISE EXCEPTION USING ERRCODE = '23514', CONSTRAINT = 'private_command_unsettled',
        MESSAGE = 'Private command evidence must be retired before deletion';
    END IF;
    IF ROW(OLD.id,OLD.run_id,OLD.execution_assignment_id,OLD.assignment_epoch,OLD.execution_host_id,
           OLD.kind,OLD.target_session_id,OLD.created_at) IS DISTINCT FROM
       ROW(NEW.id,NEW.run_id,NEW.execution_assignment_id,NEW.assignment_epoch,NEW.execution_host_id,
           NEW.kind,NEW.target_session_id,NEW.created_at)
       OR (NEW.retired_at IS NULL AND NEW.payload IS DISTINCT FROM OLD.payload)
       OR (NEW.retired_at IS NOT NULL AND (OLD.state NOT IN ('succeeded','failed','fenced')
           OR OLD.completed_at IS NULL OR NEW.state <> OLD.state)) THEN
      RAISE EXCEPTION USING ERRCODE = '23514', CONSTRAINT = 'private_command_identity',
        MESSAGE = 'The private request owner cannot be changed';
    END IF;
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER private_command_owner_guard BEFORE DELETE OR UPDATE OF id, run_id, execution_assignment_id,
  assignment_epoch, execution_host_id, kind, target_session_id, created_at, payload, retired_at ON execution_commands
  FOR EACH ROW EXECUTE FUNCTION guard_private_command_owner();
--> statement-breakpoint
-- A marker cannot be committed on its own. Existing diagnostic rows never gain one.
CREATE FUNCTION require_private_command_request() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.kind NOT IN ('session.steer','mcp.prepare','workspace.publication')
     OR NEW.payload->'privateRequestVersion' IS DISTINCT FROM '1'::jsonb
     OR NOT EXISTS (SELECT 1 FROM execution_command_requests WHERE command_id = NEW.id) THEN
    RAISE EXCEPTION USING ERRCODE = '23514', CONSTRAINT = 'private_request_required',
      MESSAGE = 'Private command issuance requires the original body in the same transaction';
  END IF;
  RETURN NULL;
END $$;
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER private_request_required AFTER INSERT ON execution_commands
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (NEW.payload ? 'privateRequestVersion')
  EXECUTE FUNCTION require_private_command_request();
--> statement-breakpoint
CREATE FUNCTION purge_retired_command_request() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  DELETE FROM execution_command_requests WHERE command_id = NEW.id;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER private_command_retired AFTER UPDATE OF retired_at ON execution_commands
  FOR EACH ROW WHEN (OLD.retired_at IS NULL AND NEW.retired_at IS NOT NULL
    AND OLD.kind IN ('session.steer','mcp.prepare','workspace.publication'))
  EXECUTE FUNCTION purge_retired_command_request();
