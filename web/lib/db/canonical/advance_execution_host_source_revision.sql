CREATE OR REPLACE FUNCTION public.advance_execution_host_source_revision()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
BEGIN
  IF (NEW.repo_url, NEW.main_branch) IS DISTINCT FROM (OLD.repo_url, OLD.main_branch) THEN
    NEW.execution_host_source_revision := OLD.execution_host_source_revision + 1;
  ELSIF NEW.execution_host_source_revision IS DISTINCT FROM OLD.execution_host_source_revision THEN
    RAISE EXCEPTION USING ERRCODE = '23514', CONSTRAINT = 'execution_host_source_revision_owned',
      MESSAGE = 'Project source revisions are advanced by repository changes';
  END IF;
  RETURN NEW;
END $function$;
