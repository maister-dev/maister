ALTER TABLE "project_tokens" DROP CONSTRAINT "project_tokens_origin_binding_check";--> statement-breakpoint
ALTER TABLE "project_tokens" ADD CONSTRAINT "project_tokens_origin_binding_check" CHECK ((("project_tokens"."origin_kind" IS NULL AND "project_tokens"."bound_run_id" IS NULL) OR (
        "project_tokens"."bound_run_id" IS NOT NULL AND length("project_tokens"."bound_run_id") > 0 AND "project_tokens"."project_id" IS NOT NULL
        AND (("project_tokens"."origin_kind" = 'orchestrator_run' AND "project_tokens"."token_kind" = 'project' AND "project_tokens"."agent_id" IS NULL)
          OR ("project_tokens"."origin_kind" = 'agent_run' AND "project_tokens"."token_kind" = 'agent' AND "project_tokens"."agent_id" IS NOT NULL)
          OR ("project_tokens"."origin_kind" = 'product_scratch' AND "project_tokens"."token_kind" = 'project' AND "project_tokens"."agent_id" IS NULL
            AND "project_tokens"."owner_user_id" IS NOT NULL AND "project_tokens"."expires_at" IS NOT NULL
            AND "project_tokens"."scopes" IN ('["product_artifact:publish"]'::jsonb, '["product_artifact:publish","run_attachment:publish"]'::jsonb))))) IS TRUE);