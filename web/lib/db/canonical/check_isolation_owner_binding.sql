CREATE OR REPLACE FUNCTION public.check_isolation_owner_binding()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
DECLARE
  capture jsonb;
  required boolean;
  session_slot text;
  effective_create_intent jsonb;
  binding public.execution_isolation_bindings%ROWTYPE;
  owner_retired_at timestamptz;
BEGIN
  IF TG_TABLE_NAME='execution_commands' THEN
    IF NEW.kind NOT IN ('session.create','workspace.run') THEN RETURN NULL; END IF;
    SELECT retired_at INTO owner_retired_at FROM public.execution_commands WHERE id=NEW.id;
    IF NOT FOUND THEN RETURN NULL; END IF;
    SELECT * INTO binding FROM public.execution_isolation_bindings WHERE command_id=NEW.id;
    capture := public.isolation_run_decisions(NEW.run_id);
    IF NEW.kind='session.create' THEN
      effective_create_intent := CASE
        WHEN TG_OP = 'UPDATE' AND NEW.retired_at IS NOT NULL THEN COALESCE(NEW.create_intent, OLD.create_intent)
        ELSE NEW.create_intent
      END;
      session_slot := (effective_create_intent->>'requestCanonicalJson')::jsonb#>>'{payload,sessionName}';
      required := (effective_create_intent ? 'isolationIntent') OR (public.isolation_protected_slots(capture)
           AND public.isolation_run_slot(capture,session_slot)->'required' IS DISTINCT FROM 'false'::jsonb);
    ELSE
      required := capture#>'{workspace,required}'='true'::jsonb;
    END IF;
  ELSE
    SELECT retired_at INTO owner_retired_at FROM public.project_host_operations WHERE id=NEW.id;
    IF NOT FOUND THEN RETURN NULL; END IF;
    SELECT * INTO binding FROM public.execution_isolation_bindings WHERE operation_id=NEW.id;
    required := NEW.isolation_decision->'required'='true'::jsonb;
  END IF;
  IF required AND binding.id IS NULL THEN
    RAISE check_violation USING MESSAGE='Protected execution owner requires its original binding', CONSTRAINT='isolation_binding_required';
  END IF;
  IF binding.id IS NOT NULL AND binding.compacted_at IS DISTINCT FROM owner_retired_at THEN
    RAISE check_violation USING MESSAGE='Isolation and owner receipt must compact together', CONSTRAINT='isolation_binding_retirement_required';
  END IF;
  RETURN NULL;
END $function$;
