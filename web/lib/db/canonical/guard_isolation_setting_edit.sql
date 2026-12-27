CREATE OR REPLACE FUNCTION public.guard_isolation_setting_edit()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
BEGIN
  IF TG_OP <> 'INSERT' THEN
    RAISE check_violation USING MESSAGE='Execution isolation settings audit is append-only',
      CONSTRAINT='isolation_setting_edit_immutable';
  END IF;
  PERFORM public.assert_isolation_writer();
  RETURN NEW;
END $function$;
