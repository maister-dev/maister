CREATE TABLE "librarian_memory_read_receipts" (
	"user_id" text NOT NULL,
	"consumer_kind" text NOT NULL,
	"consumer_id" text NOT NULL,
	"turn_id" text NOT NULL,
	"item_id" text NOT NULL,
	"revision" integer NOT NULL,
	"forget_generation" integer NOT NULL,
	"read_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "librarian_memory_read_receipts_user_id_consumer_kind_consumer_id_turn_id_item_id_revision_forget_generation_pk" PRIMARY KEY("user_id","consumer_kind","consumer_id","turn_id","item_id","revision","forget_generation"),
	CONSTRAINT "librarian_memory_read_consumer_check" CHECK ("librarian_memory_read_receipts"."consumer_kind" IN ('librarian','scratch') AND "librarian_memory_read_receipts"."forget_generation" >= 0)
);
--> statement-breakpoint
ALTER TABLE "project_tokens" DROP CONSTRAINT "project_tokens_origin_binding_check";--> statement-breakpoint
ALTER TABLE "librarian_memory_read_receipts" ADD CONSTRAINT "librarian_memory_read_receipts_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "librarian_memory_read_receipts" ADD CONSTRAINT "librarian_memory_read_revision_fk" FOREIGN KEY ("item_id","revision") REFERENCES "public"."librarian_memory_item_revisions"("item_id","revision") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_tokens" ADD CONSTRAINT "project_tokens_origin_binding_check" CHECK ((("project_tokens"."origin_kind" IS NULL AND "project_tokens"."bound_run_id" IS NULL) OR (
        "project_tokens"."bound_run_id" IS NOT NULL AND length("project_tokens"."bound_run_id") > 0 AND "project_tokens"."project_id" IS NOT NULL
        AND (("project_tokens"."origin_kind" = 'orchestrator_run' AND "project_tokens"."token_kind" = 'project' AND "project_tokens"."agent_id" IS NULL)
          OR ("project_tokens"."origin_kind" = 'agent_run' AND "project_tokens"."token_kind" = 'agent' AND "project_tokens"."agent_id" IS NOT NULL)
          OR ("project_tokens"."origin_kind" = 'product_scratch' AND "project_tokens"."token_kind" = 'project' AND "project_tokens"."agent_id" IS NULL
            AND "project_tokens"."owner_user_id" IS NOT NULL AND "project_tokens"."expires_at" IS NOT NULL
            AND "project_tokens"."scopes" IN ('["product_artifact:publish"]'::jsonb, '["product_artifact:publish","run_attachment:publish"]'::jsonb))
          OR ("project_tokens"."origin_kind" = 'scratch_question' AND "project_tokens"."token_kind" = 'project' AND "project_tokens"."agent_id" IS NULL
            AND "project_tokens"."owner_user_id" IS NOT NULL AND "project_tokens"."expires_at" IS NOT NULL
            AND "project_tokens"."scopes" = '["hitl:scratch:request"]'::jsonb)
          OR ("project_tokens"."origin_kind" = 'scratch_knowledge' AND "project_tokens"."token_kind" = 'project' AND "project_tokens"."agent_id" IS NULL
            AND "project_tokens"."owner_user_id" IS NOT NULL AND "project_tokens"."expires_at" IS NOT NULL
            AND "project_tokens"."scopes" = '["scratch:knowledge:read"]'::jsonb)))) IS TRUE);