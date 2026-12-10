CREATE OR REPLACE FUNCTION public.capture_project_automation_audience()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
BEGIN
  IF NEW.project_id IS NOT NULL AND NEW.run_id IS NOT NULL AND EXISTS (
    SELECT 1 FROM runs WHERE id = NEW.run_id AND run_kind = 'scratch'
    FOR KEY SHARE
  ) THEN
    NEW.payload := NEW.payload || jsonb_build_object(
      '_maisterProjectAutomationRestricted', NOT lock_project_automation_scratch_audience(NEW.run_id, NEW.project_id)
    );
  END IF;
  RETURN NEW;
END;
$function$;
