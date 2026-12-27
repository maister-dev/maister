CREATE OR REPLACE FUNCTION public.isolation_platform_settings()
 RETURNS platform_runtime_settings
 LANGUAGE plpgsql
AS $function$
DECLARE
  settings public.platform_runtime_settings%ROWTYPE;
BEGIN
  SELECT * INTO settings FROM public.platform_runtime_settings WHERE id='singleton' FOR SHARE;
  IF NOT FOUND THEN
    PERFORM pg_advisory_xact_lock_shared(hashtextextended('maister.isolation.settings.singleton',0));
    SELECT * INTO settings FROM public.platform_runtime_settings WHERE id='singleton' FOR SHARE;
    IF NOT FOUND THEN
      settings.isolation_revision := 0;
      settings.isolation_admission_state := 'prepare';
    END IF;
  END IF;
  RETURN settings;
END $function$;
