CREATE OR REPLACE FUNCTION public.enforce_product_immutable_revision()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
BEGIN
  IF (to_jsonb(NEW)-'artifact_id') IS DISTINCT FROM (to_jsonb(OLD)-'artifact_id')
    OR (NEW.artifact_id IS NOT NULL AND NEW.artifact_id <> OLD.id) THEN
    RAISE EXCEPTION 'Product revision identity and bytes are immutable'
      USING ERRCODE='23514',CONSTRAINT='product_artifact_revision_immutable';
  END IF;
  RETURN NEW;
END $function$;
