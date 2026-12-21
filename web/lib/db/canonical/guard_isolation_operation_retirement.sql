CREATE OR REPLACE FUNCTION public.guard_isolation_operation_retirement()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
DECLARE
  binding public.execution_isolation_bindings%ROWTYPE;
BEGIN
  SELECT * INTO binding FROM public.execution_isolation_bindings WHERE operation_id=OLD.id;
  IF FOUND THEN
    PERFORM public.assert_isolation_writer();
    IF binding.state <> 'retired' OR (TG_OP = 'DELETE' AND binding.compacted_at IS NULL) THEN
      RAISE check_violation USING MESSAGE='Physical isolation retirement is unresolved', CONSTRAINT='isolation_binding_retirement_required';
    END IF;
  END IF;
  IF TG_OP='DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END $function$;
