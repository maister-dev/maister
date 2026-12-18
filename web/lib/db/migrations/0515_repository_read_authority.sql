ALTER TABLE "project_transfer_objects" ADD COLUMN "read_scope" jsonb;--> statement-breakpoint
ALTER TABLE "project_transfer_objects" ADD CONSTRAINT "project_transfer_read_scope" CHECK ("project_transfer_objects"."read_scope" IS NULL OR (
      "project_transfer_objects"."operation_id" IS NULL AND "project_transfer_objects"."project_id" IS NOT NULL AND "project_transfer_objects"."direction"='fromHost'
      AND jsonb_typeof("project_transfer_objects"."read_scope")='object' AND octet_length("project_transfer_objects"."read_scope"::text)<=8192
      AND "project_transfer_objects"."read_scope"#>>'{arguments,1,projectId}'="project_transfer_objects"."project_id"
      AND "project_transfer_objects"."read_scope"#>>'{arguments,1,hostId}'="project_transfer_objects"."execution_host_id"
      AND "project_transfer_objects"."read_scope"#>>'{arguments,1,storeId}'="project_transfer_objects"."host_store_id") IS TRUE);