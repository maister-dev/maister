ALTER TABLE "scratch_runs" ADD COLUMN "product_source" jsonb;--> statement-breakpoint
CREATE FUNCTION enforce_product_immutable_revision() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (to_jsonb(NEW)-'artifact_id') IS DISTINCT FROM (to_jsonb(OLD)-'artifact_id')
    OR (NEW.artifact_id IS NOT NULL AND NEW.artifact_id <> OLD.id) THEN
    RAISE EXCEPTION 'Product revision identity and bytes are immutable'
      USING ERRCODE='23514',CONSTRAINT='product_artifact_revision_immutable';
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER product_artifact_revision_immutable BEFORE UPDATE ON product_artifact_revisions
  FOR EACH ROW EXECUTE FUNCTION enforce_product_immutable_revision();
