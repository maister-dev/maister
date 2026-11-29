CREATE OR REPLACE FUNCTION public.enforce_product_immutable_revision()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
BEGIN
  IF (to_jsonb(NEW)-'artifact_id'-'abandoned_at'-'reconcile_after')
       IS DISTINCT FROM (to_jsonb(OLD)-'artifact_id'-'abandoned_at'-'reconcile_after')
    OR (NEW.artifact_id IS NOT NULL AND NEW.artifact_id <> OLD.id)
    OR (OLD.abandoned_at IS NOT NULL AND NEW.abandoned_at IS DISTINCT FROM OLD.abandoned_at)
    OR (OLD.artifact_id IS NOT NULL AND NEW.abandoned_at IS NOT NULL) THEN
    RAISE EXCEPTION 'Product revision identity and bytes are immutable'
      USING ERRCODE='23514',CONSTRAINT='product_artifact_revision_immutable';
  END IF;
  RETURN NEW;
END $function$;
