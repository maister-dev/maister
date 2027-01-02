CREATE OR REPLACE FUNCTION public.maister_run_inspector_wake()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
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
  SELECT CASE WHEN projection = 'workspace' THEN
    CASE WHEN parent_run_id IS NULL THEN id
      WHEN workspace_mode = 'shared' AND public.maister_shared_signal_run(root_run_id) THEN root_run_id END
    END
  INTO shared_root FROM public.runs WHERE id = NEW.run_id AND agent_conversation_id IS NULL;
  IF NOT FOUND THEN RETURN NULL; END IF;
  PERFORM pg_notify('maister_run_inspector', jsonb_build_object(
    'runId', NEW.run_id, 'kind', projection, 'sharedRoot', shared_root
  )::text);
  RETURN NULL;
END;
$function$;
