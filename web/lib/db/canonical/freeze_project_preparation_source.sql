CREATE OR REPLACE FUNCTION public.freeze_project_preparation_source()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
BEGIN
  IF TG_OP='INSERT' THEN
    IF NEW.preparation_source IS NOT NULL THEN
      RAISE EXCEPTION USING ERRCODE='23514', CONSTRAINT='project_preparation_source_owned',
        MESSAGE='Preparation source must be derived at workspace reservation';
    END IF;
    IF NEW.ownership_kind='host_owned' AND NEW.base_commit IS NOT NULL THEN
      NEW.preparation_source:=project_host_preparation_source(NEW);
    END IF;
  ELSIF NEW.preparation_source IS DISTINCT FROM OLD.preparation_source THEN
    RAISE EXCEPTION USING ERRCODE='23514', CONSTRAINT='project_preparation_source_owned',
      MESSAGE='Workspace preparation source is immutable';
  END IF;
  RETURN NEW;
END $function$;
