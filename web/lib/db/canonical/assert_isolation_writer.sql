CREATE OR REPLACE FUNCTION public.assert_isolation_writer()
 RETURNS void
 LANGUAGE plpgsql
AS $function$
BEGIN
  IF current_setting('maister.isolation_writer', true) IS DISTINCT FROM 'v1' THEN
    RAISE EXCEPTION 'Execution isolation writer v1 is required'
      USING ERRCODE='23514', CONSTRAINT='isolation_writer_required';
  END IF;
END $function$;
