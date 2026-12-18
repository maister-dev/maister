CREATE OR REPLACE FUNCTION public.advance_execution_host_source_revision()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
BEGIN
  IF TG_OP='UPDATE' THEN
    IF NEW.source_kind IS DISTINCT FROM OLD.source_kind THEN
      RAISE EXCEPTION USING ERRCODE='23514', CONSTRAINT='project_source_kind_immutable',
        MESSAGE='Project source conversion must be explicit';
    END IF;
    IF NEW.execution_host_source_revision IS DISTINCT FROM OLD.execution_host_source_revision THEN
      RAISE EXCEPTION USING ERRCODE='23514', CONSTRAINT='execution_host_source_revision_owned',
        MESSAGE='Project source revisions are advanced by repository changes';
    END IF;
    IF NEW.managed_checkout_generation NOT BETWEEN OLD.managed_checkout_generation AND OLD.managed_checkout_generation::bigint+1 THEN
      RAISE EXCEPTION USING ERRCODE='23514', CONSTRAINT='project_checkout_generation_monotone',
        MESSAGE='Managed checkout generation must advance exactly once';
    END IF;
    IF (NEW.source_kind, NEW.repo_url, NEW.source_locator_digest, NEW.main_branch)
        IS DISTINCT FROM (OLD.source_kind, OLD.repo_url, OLD.source_locator_digest, OLD.main_branch) THEN
      NEW.execution_host_source_revision := OLD.execution_host_source_revision + 1;
      UPDATE execution_host_project_grants SET revoked_at=clock_timestamp()
        WHERE project_id=OLD.id AND revoked_at IS NULL;
      DELETE FROM execution_host_project_readiness WHERE project_id=OLD.id;
    END IF;
  END IF;
  IF NEW.source_kind='remote' AND NOT check_project_locator(NEW.repo_url,NEW.source_locator_digest) THEN
    RAISE EXCEPTION USING ERRCODE='23514', CONSTRAINT='remote_project_source_locator',
      MESSAGE='Remote source requires its approved credential-free locator and digest';
  END IF;
  RETURN NEW;
END $function$;
