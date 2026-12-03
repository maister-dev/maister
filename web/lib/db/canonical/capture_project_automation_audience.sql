CREATE OR REPLACE FUNCTION public.capture_project_automation_audience()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
DECLARE
  source_visibility text;
BEGIN
  IF NEW.project_id IS NOT NULL AND NEW.run_id IS NOT NULL AND EXISTS (
    SELECT 1 FROM runs WHERE id = NEW.run_id AND run_kind = 'scratch'
    FOR KEY SHARE
  ) THEN
    SELECT visibility INTO source_visibility
    FROM scratch_runs WHERE run_id = NEW.run_id FOR SHARE;

    NEW.payload := NEW.payload || jsonb_build_object(
      '_maisterProjectAutomationRestricted', source_visibility IS DISTINCT FROM 'project'
    );
  END IF;
  RETURN NEW;
END;
$function$;
