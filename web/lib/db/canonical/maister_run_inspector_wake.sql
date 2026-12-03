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
  IF projection = 'workspace' THEN
    SELECT CASE WHEN parent_run_id IS NULL THEN id WHEN workspace_mode = 'shared' THEN root_run_id END
    INTO shared_root FROM public.runs WHERE id = NEW.run_id;
  END IF;
  PERFORM pg_notify('maister_run_inspector', jsonb_build_object(
    'runId', NEW.run_id, 'kind', projection, 'sharedRoot', shared_root
  )::text);
  RETURN NULL;
END;
$function$;
