-- Used both by canonical replay and by post-commit workbench notifications.
-- Only the low-cardinality projection name crosses the browser boundary.
CREATE FUNCTION public.maister_run_inspector_event_kind(event_type text, payload jsonb)
RETURNS text LANGUAGE SQL IMMUTABLE PARALLEL SAFE AS $$
  SELECT CASE
    WHEN event_type = 'usage.recorded' THEN 'usage'
    WHEN event_type IN ('session.exited', 'session.crashed', 'workspace.command.terminal')
      OR (event_type = 'session.command' AND payload->>'kind' = 'session.prompt'
          AND (payload->>'phase' = 'completed' OR payload ? 'contentRef'))
      OR (event_type = 'session.update' AND payload #>> '{update,sessionUpdate}' IN ('tool_call', 'tool_call_update')
          AND payload #>> '{update,status}' IN ('completed', 'failed')
          AND coalesce(payload #>> '{update,kind}', '') NOT IN ('read', 'search', 'think', 'fetch', 'switch_mode'))
    THEN 'workspace'
  END
$$;
--> statement-breakpoint
CREATE FUNCTION public.maister_run_inspector_wake() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  projection text;
  shared_root text;
BEGIN
  IF TG_OP = 'UPDATE' AND OLD.ingest_disposition = 'accepted'
     AND OLD.run_sequence IS NOT DISTINCT FROM NEW.run_sequence AND OLD.run_id = NEW.run_id THEN
    RETURN NULL;
  END IF;

  projection := public.maister_run_inspector_event_kind(NEW.event_type, NEW.payload);
  IF projection IS NULL THEN RETURN NULL; END IF;
  IF projection = 'workspace' THEN
    SELECT CASE WHEN parent_run_id IS NULL THEN id WHEN workspace_mode = 'shared' THEN root_run_id END
    INTO shared_root FROM public.runs WHERE id = NEW.run_id;
  END IF;
  PERFORM pg_notify('maister_run_inspector', jsonb_build_object(
    'runId', NEW.run_id, 'kind', projection, 'sharedRoot', shared_root
  )::text);
  RETURN NULL;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER execution_events_inspector_wake AFTER INSERT OR UPDATE ON public.execution_events
FOR EACH ROW WHEN (NEW.ingest_disposition = 'accepted' AND NEW.run_sequence IS NOT NULL
  AND NEW.event_type IN ('usage.recorded','session.exited','session.crashed','workspace.command.terminal','session.command','session.update'))
EXECUTE FUNCTION public.maister_run_inspector_wake();
