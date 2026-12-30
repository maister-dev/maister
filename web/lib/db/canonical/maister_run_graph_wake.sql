CREATE OR REPLACE FUNCTION public.maister_run_graph_wake()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
DECLARE
  previous_run text;
  current_run text;
BEGIN
  IF TG_TABLE_NAME = 'runs' THEN
    IF OLD.run_kind = 'flow' THEN previous_run := OLD.id; END IF;
    IF NEW.run_kind = 'flow' THEN current_run := NEW.id; END IF;
  ELSIF TG_TABLE_NAME = 'run_waits' THEN
    IF OLD.state = 'open' THEN previous_run := OLD.run_id; END IF;
    IF NEW.state = 'open' THEN current_run := NEW.run_id; END IF;
  ELSE
    previous_run := OLD.run_id;
    current_run := NEW.run_id;
  END IF;

  IF previous_run IS NOT NULL AND previous_run IS DISTINCT FROM current_run
      AND (TG_TABLE_NAME = 'runs' OR public.maister_shared_signal_run(previous_run)) THEN
    PERFORM pg_notify('maister_run_graph', json_build_object('runId', previous_run)::text);
  END IF;
  IF current_run IS NOT NULL AND (TG_TABLE_NAME = 'runs' OR public.maister_shared_signal_run(current_run)) THEN
    PERFORM pg_notify('maister_run_graph', json_build_object('runId', current_run)::text);
  END IF;
  RETURN NULL;
END;
$function$;
