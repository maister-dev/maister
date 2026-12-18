DROP INDEX "project_flow_link_publication_due_idx";--> statement-breakpoint
ALTER TABLE "project_flow_link_publications" ALTER COLUMN "workspace_root" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "project_flow_link_publications" ADD COLUMN "target_kind" text DEFAULT 'local_path' NOT NULL;--> statement-breakpoint
ALTER TABLE "project_flow_link_publications" ADD COLUMN "parent_operation_id" text;--> statement-breakpoint
ALTER TABLE "project_flow_link_publications" ADD COLUMN "execution_host_id" text;--> statement-breakpoint
ALTER TABLE "project_flow_link_publications" ADD COLUMN "host_store_id" text;--> statement-breakpoint
ALTER TABLE "project_flow_link_publications" ADD COLUMN "host_operation_id" uuid;--> statement-breakpoint
ALTER TABLE "project_flow_link_publications" ADD COLUMN "checkout_generation" integer;--> statement-breakpoint
ALTER TABLE "project_flow_link_publications" ADD COLUMN "projection_revision" bigint DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "project_flow_link_publications" ADD COLUMN "action" text;--> statement-breakpoint
ALTER TABLE "project_flow_link_publications" ADD COLUMN "pin_digest" text;--> statement-breakpoint
ALTER TABLE "project_flow_link_publications" ADD COLUMN "settled_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "project_flow_link_publications" ADD CONSTRAINT "project_flow_link_publications_execution_host_id_execution_hosts_id_fk" FOREIGN KEY ("execution_host_id") REFERENCES "public"."execution_hosts"("id") ON DELETE restrict ON UPDATE no action NOT VALID;--> statement-breakpoint
ALTER TABLE "project_flow_link_publications" VALIDATE CONSTRAINT "project_flow_link_publications_execution_host_id_execution_hosts_id_fk";--> statement-breakpoint
ALTER TABLE "project_flow_link_publications" ADD CONSTRAINT "project_flow_link_publications_host_operation_id_project_host_operations_id_fk" FOREIGN KEY ("host_operation_id") REFERENCES "public"."project_host_operations"("id") ON DELETE restrict ON UPDATE no action NOT VALID;--> statement-breakpoint
ALTER TABLE "project_flow_link_publications" VALIDATE CONSTRAINT "project_flow_link_publications_host_operation_id_project_host_operations_id_fk";--> statement-breakpoint
CREATE UNIQUE INDEX "flow_link_host_operation" ON "project_flow_link_publications" USING btree ("host_operation_id") WHERE "project_flow_link_publications"."host_operation_id" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "flow_link_projection_revision" ON "project_flow_link_publications" USING btree ("project_id","flow_ref_id","execution_host_id","host_store_id","projection_revision");--> statement-breakpoint
CREATE UNIQUE INDEX "flow_link_parent_target" ON "project_flow_link_publications" USING btree ("parent_operation_id","flow_ref_id","execution_host_id","host_store_id");--> statement-breakpoint
CREATE INDEX "project_flow_link_publication_due_idx" ON "project_flow_link_publications" USING btree ("due_at") WHERE "project_flow_link_publications"."settled_at" IS NULL;--> statement-breakpoint
ALTER TABLE "project_flow_link_publications" ADD CONSTRAINT "flow_link_projection_scope" CHECK (("project_flow_link_publications"."projection_revision" > 0 AND (
      ("project_flow_link_publications"."target_kind" = 'local_path' AND "project_flow_link_publications"."workspace_root" <> '' AND
        num_nonnulls("project_flow_link_publications"."execution_host_id", "project_flow_link_publications"."host_store_id", "project_flow_link_publications"."host_operation_id", "project_flow_link_publications"."checkout_generation",
          "project_flow_link_publications"."action", "project_flow_link_publications"."pin_digest", "project_flow_link_publications"."parent_operation_id", "project_flow_link_publications"."settled_at") = 0)
      OR ("project_flow_link_publications"."target_kind" = 'host_managed' AND "project_flow_link_publications"."workspace_root" IS NULL AND
        "project_flow_link_publications"."execution_host_id" IS NOT NULL AND "project_flow_link_publications"."host_store_id" <> '' AND "project_flow_link_publications"."parent_operation_id" <> '' AND
        "project_flow_link_publications"."action" IN ('publish','detach') AND "project_flow_link_publications"."pin_digest" ~ '^[a-f0-9]{64}$' AND
        (("project_flow_link_publications"."host_operation_id" IS NULL AND "project_flow_link_publications"."checkout_generation" IS NULL)
          OR ("project_flow_link_publications"."host_operation_id" IS NOT NULL AND "project_flow_link_publications"."checkout_generation" > 0)))
    )) IS TRUE) NOT VALID;--> statement-breakpoint
ALTER TABLE "project_flow_link_publications" VALIDATE CONSTRAINT "flow_link_projection_scope";--> statement-breakpoint
CREATE FUNCTION public.guard_flow_link_projection() RETURNS trigger LANGUAGE plpgsql AS $function$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.target_kind = 'host_managed' AND OLD.settled_at IS NULL THEN
      RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'Unsettled Flow projection';
    END IF;
    RETURN OLD;
  END IF;
  IF TG_OP = 'UPDATE' AND (
      (to_jsonb(OLD) - ARRAY['host_operation_id','checkout_generation','due_at','reason','settled_at'])
        IS DISTINCT FROM (to_jsonb(NEW) - ARRAY['host_operation_id','checkout_generation','due_at','reason','settled_at'])
      OR OLD.settled_at IS NOT NULL
      OR (OLD.host_operation_id IS NOT NULL AND (NEW.host_operation_id, NEW.checkout_generation)
        IS DISTINCT FROM (OLD.host_operation_id, OLD.checkout_generation))) THEN
    RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'Flow projection identity is immutable';
  END IF;
  IF NEW.host_operation_id IS NOT NULL AND NOT EXISTS (
    SELECT FROM project_host_operations o WHERE o.id = NEW.host_operation_id
      AND o.project_id = NEW.project_id AND o.purpose = 'flow_link_sync'
      AND o.execution_host_id = NEW.execution_host_id AND o.host_store_id = NEW.host_store_id
      AND o.checkout_generation = NEW.checkout_generation
      AND o.request_payload->>'flowRefId' = NEW.flow_ref_id AND o.request_payload->>'action' = NEW.action
      AND o.request_payload->>'revision' = NEW.projection_revision::text
      AND o.request_payload->>'pinDigest' = NEW.pin_digest FOR SHARE
  ) THEN
    RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'Missing scoped Flow projection operation';
  END IF;
  RETURN NEW;
END
$function$;
--> statement-breakpoint
CREATE TRIGGER flow_link_projection_guard BEFORE INSERT OR UPDATE OR DELETE ON project_flow_link_publications
FOR EACH ROW EXECUTE FUNCTION public.guard_flow_link_projection();
