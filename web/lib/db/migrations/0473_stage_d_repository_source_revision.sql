ALTER TABLE "projects" ADD COLUMN "execution_host_source_revision" bigint DEFAULT 0 NOT NULL;
--> statement-breakpoint
UPDATE "projects"
SET "execution_host_source_revision" = "config_export_revision"
WHERE "config_export_revision" > 0;
--> statement-breakpoint
CREATE FUNCTION advance_execution_host_source_revision() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (NEW.repo_url, NEW.main_branch) IS DISTINCT FROM (OLD.repo_url, OLD.main_branch) THEN
    NEW.execution_host_source_revision := OLD.execution_host_source_revision + 1;
  ELSIF NEW.execution_host_source_revision IS DISTINCT FROM OLD.execution_host_source_revision THEN
    RAISE EXCEPTION USING ERRCODE = '23514', CONSTRAINT = 'execution_host_source_revision_owned',
      MESSAGE = 'Project source revisions are advanced by repository changes';
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER project_execution_host_source_revision
  BEFORE UPDATE OF repo_url, main_branch, execution_host_source_revision ON projects
  FOR EACH ROW EXECUTE FUNCTION advance_execution_host_source_revision();
