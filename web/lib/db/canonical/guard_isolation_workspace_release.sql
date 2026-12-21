CREATE OR REPLACE FUNCTION public.guard_isolation_workspace_release()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
BEGIN
  IF (TG_OP='DELETE' OR NEW.removed_at IS DISTINCT FROM OLD.removed_at) AND EXISTS (
    SELECT 1 FROM public.execution_isolation_bindings binding
    WHERE binding.execution_host_id=OLD.execution_host_id
      AND binding.workspace_handle=OLD.execution_workspace_id AND binding.state<>'retired'
  ) THEN
    RAISE check_violation USING MESSAGE='Physical isolation retirement holds this workspace', CONSTRAINT='isolation_binding_retirement_required';
  END IF;
  IF TG_OP='DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END $function$;
