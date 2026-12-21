CREATE OR REPLACE FUNCTION public.guard_operational_integrity_observation_immutable()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF current_setting('maister.remote_operational_writer', true) IS DISTINCT FROM 'v1' THEN
      RAISE EXCEPTION 'Remote operational writer capability v1 is required'
        USING ERRCODE = '23514', CONSTRAINT = 'remote_operational_writer_required';
    END IF;
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'Operational integrity observations are append-only'
    USING ERRCODE = '23514', CONSTRAINT = 'operational_integrity_observations_immutable';
END $function$;
