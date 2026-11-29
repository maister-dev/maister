ALTER TABLE "product_artifact_feedback" DROP CONSTRAINT "product_artifact_feedback_shape_check";--> statement-breakpoint
ALTER TABLE "product_artifact_revisions" ADD COLUMN "abandoned_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "product_artifact_revisions" ADD COLUMN "reconcile_after" timestamp with time zone;--> statement-breakpoint
CREATE INDEX "product_artifact_feedback_run_idx" ON "product_artifact_feedback" USING btree ("run_id");--> statement-breakpoint
ALTER TABLE "product_artifact_feedback" ADD CONSTRAINT "product_artifact_feedback_shape_check" CHECK ("product_artifact_feedback"."target_id" ~ '^[1-9][0-9]{0,2}$' AND length("product_artifact_feedback"."target_label") BETWEEN 1 AND 96 AND "product_artifact_feedback"."request_digest" ~ '^[a-f0-9]{64}$');--> statement-breakpoint
ALTER TABLE "product_artifact_revisions" ADD CONSTRAINT "product_artifact_revisions_settlement_check" CHECK ("product_artifact_revisions"."artifact_id" IS NULL OR "product_artifact_revisions"."abandoned_at" IS NULL);
--> statement-breakpoint
CREATE OR REPLACE FUNCTION enforce_product_immutable_revision() RETURNS trigger LANGUAGE plpgsql AS $$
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
END $$;
