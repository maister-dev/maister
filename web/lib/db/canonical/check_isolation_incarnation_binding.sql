CREATE OR REPLACE FUNCTION public.check_isolation_incarnation_binding()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
DECLARE
  incarnation public.run_session_incarnations%ROWTYPE;
  capture jsonb;
  logical_name text;
  required boolean;
BEGIN
  IF TG_TABLE_NAME='execution_isolation_bindings' THEN
    IF NEW.incarnation_id IS NULL THEN RETURN NULL; END IF;
    SELECT * INTO incarnation FROM public.run_session_incarnations WHERE id=NEW.incarnation_id;
    IF NOT FOUND THEN RETURN NULL; END IF;
    SELECT session_name INTO logical_name FROM public.run_sessions WHERE id=incarnation.run_session_id;
    IF logical_name IS DISTINCT FROM NEW.session_name OR incarnation.host_boot_id IS DISTINCT FROM NEW.host_boot_id
       OR incarnation.origin <> 'native' THEN
      RAISE check_violation USING MESSAGE='Isolation incarnation differs from the applied target', CONSTRAINT='isolation_binding_application_required';
    END IF;
  ELSE
    SELECT * INTO incarnation FROM public.run_session_incarnations WHERE id=NEW.id;
    IF NOT FOUND OR incarnation.state NOT IN ('created','active','checkpointed') THEN RETURN NULL; END IF;
    capture := public.isolation_run_decisions(incarnation.run_id);
    SELECT session_name INTO logical_name FROM public.run_sessions WHERE id=incarnation.run_session_id;
    required := public.isolation_protected_slots(capture) AND public.isolation_run_slot(capture,logical_name)->'required'
       IS DISTINCT FROM 'false'::jsonb;
    IF required AND NOT EXISTS (SELECT 1 FROM public.execution_isolation_bindings
      WHERE incarnation_id=incarnation.id AND applied_at IS NOT NULL) THEN
      RAISE check_violation USING MESSAGE='Protected incarnation requires applied evidence', CONSTRAINT='isolation_binding_application_required';
    END IF;
  END IF;
  RETURN NULL;
END $function$;
