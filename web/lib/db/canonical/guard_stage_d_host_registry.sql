CREATE OR REPLACE FUNCTION public.guard_stage_d_host_registry()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
DECLARE addressed boolean;
BEGIN
  IF TG_TABLE_NAME = 'execution_hosts' THEN
    addressed := (CASE WHEN TG_OP = 'INSERT' THEN false ELSE OLD.kind = 'outbound' END)
              OR (CASE WHEN TG_OP = 'DELETE' THEN false ELSE NEW.kind = 'outbound' END);
    IF TG_OP <> 'DELETE' AND NEW.kind = 'outbound' AND NEW.transport IS DISTINCT FROM '{"kind":"outbound"}'::jsonb THEN
      RAISE EXCEPTION 'An outbound execution host has no direct endpoint'
        USING ERRCODE = '23514', CONSTRAINT = 'outbound_execution_host_transport';
    END IF;
  ELSE
    SELECT kind = 'outbound' INTO addressed FROM execution_hosts WHERE id = NEW.execution_host_id FOR SHARE;
  END IF;
  IF addressed AND current_setting('maister.stage_d_host_registry_writer', true) IS DISTINCT FROM 'v1' THEN
    RAISE EXCEPTION 'A Stage D writer is required for this execution host'
      USING ERRCODE = '23514', CONSTRAINT = 'stage_d_host_registry_writer';
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END;
$function$;
