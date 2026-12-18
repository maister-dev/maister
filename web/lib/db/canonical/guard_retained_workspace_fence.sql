CREATE OR REPLACE FUNCTION public.guard_retained_workspace_fence()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
DECLARE
  candidate bigint;
BEGIN
  IF NEW.kind NOT IN ('workspace.sync','workspace.preserve','workspace.publish','workspace.release') THEN RETURN NEW; END IF;
  IF NEW.kind='workspace.release' AND NEW.payload='{}'::jsonb THEN
    IF EXISTS (SELECT 1 FROM workspaces w WHERE w.execution_host_id=NEW.execution_host_id
        AND w.execution_workspace_id=NEW.target_session_id AND w.removed_at IS NULL
        AND w.ownership_kind='host_owned' FOR UPDATE OF w) THEN
      RAISE EXCEPTION USING ERRCODE='23514', CONSTRAINT='retained_workspace_preservation_required',
        MESSAGE='Bare release is not authority to dispose of a retained checkout';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.payload->>'fence' ~ '^[1-9][0-9]{0,15}$' AND jsonb_typeof(NEW.payload->'fence')='number' THEN
    candidate := (NEW.payload->>'fence')::bigint;
  END IF;
  IF NEW.kind='workspace.release' THEN
    IF EXISTS (SELECT 1 FROM workspaces w WHERE w.run_id=NEW.run_id AND w.execution_host_id=NEW.execution_host_id
      AND w.execution_workspace_id=NEW.target_session_id AND w.retained_fence=candidate FOR UPDATE OF w) THEN
      RETURN NEW;
    END IF;
  ELSIF candidate<=9007199254740991 THEN
    UPDATE workspaces w SET retained_fence=candidate WHERE w.run_id=NEW.run_id
      AND w.execution_host_id=NEW.execution_host_id AND w.execution_workspace_id=NEW.target_session_id
      AND w.workspace_generation::text=NEW.payload->>'generation'
      AND w.ownership_kind='host_owned' AND w.removed_at IS NULL AND w.retained_fence<candidate;
    IF FOUND THEN RETURN NEW; END IF;
  END IF;
  RAISE EXCEPTION USING ERRCODE='23514', CONSTRAINT='retained_workspace_fence_required',
    MESSAGE='A retained operation requires a fresh fence or the exact paired release';
END $function$;
