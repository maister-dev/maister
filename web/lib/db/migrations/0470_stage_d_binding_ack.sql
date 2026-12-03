ALTER TABLE "execution_host_project_grants" ADD COLUMN "binding_ack_generation" bigint;--> statement-breakpoint
ALTER TABLE "execution_host_project_grants" ADD COLUMN "binding_ack_action" text;--> statement-breakpoint
ALTER TABLE "execution_host_project_grants" ADD CONSTRAINT "execution_host_project_grants_binding_ack_ck" CHECK (
      ("execution_host_project_grants"."binding_ack_generation" IS NULL AND "execution_host_project_grants"."binding_ack_action" IS NULL)
      OR ("execution_host_project_grants"."binding_ack_generation" IS NOT NULL AND "execution_host_project_grants"."binding_ack_generation" > 0
        AND "execution_host_project_grants"."binding_ack_action" IS NOT NULL AND "execution_host_project_grants"."binding_ack_action" IN ('install', 'remove'))
    );