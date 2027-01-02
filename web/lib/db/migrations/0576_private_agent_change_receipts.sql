CREATE TABLE "project_agent_conversation_change_receipts" (
	"id" text PRIMARY KEY NOT NULL,
	"turn_run_id" text NOT NULL,
	"conversation_id" text NOT NULL,
	"request_key" text NOT NULL,
	"action_kind" text NOT NULL,
	"canonical_digest" text NOT NULL,
	"source_closure" jsonb NOT NULL,
	"base_revision_id" text,
	"base_hash" text,
	"destination_kind" text NOT NULL,
	"destination_id" text NOT NULL,
	"destination_revision" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "agent_change_request_uq" UNIQUE("turn_run_id","request_key"),
	CONSTRAINT "agent_change_shape" CHECK ((
      length("project_agent_conversation_change_receipts"."id") BETWEEN 1 AND 128 AND "project_agent_conversation_change_receipts"."request_key" ~ '^[A-Za-z0-9_.:-]{8,128}$'
      AND "project_agent_conversation_change_receipts"."canonical_digest" ~ '^[a-f0-9]{64}$'
      AND jsonb_typeof("project_agent_conversation_change_receipts"."source_closure")='object' AND "project_agent_conversation_change_receipts"."source_closure"->>'version'='1'
      AND ("project_agent_conversation_change_receipts"."base_hash" IS NULL OR "project_agent_conversation_change_receipts"."base_hash" ~ '^[a-f0-9]{64}$')
      AND ("project_agent_conversation_change_receipts"."base_revision_id" IS NULL OR length("project_agent_conversation_change_receipts"."base_revision_id") BETWEEN 1 AND 256)
      AND length("project_agent_conversation_change_receipts"."destination_id") BETWEEN 1 AND 256
      AND ("project_agent_conversation_change_receipts"."destination_revision" IS NULL OR length("project_agent_conversation_change_receipts"."destination_revision") BETWEEN 1 AND 256)
      AND (CASE
        WHEN "project_agent_conversation_change_receipts"."action_kind"='vault_create' THEN "project_agent_conversation_change_receipts"."destination_kind"='vault' AND "project_agent_conversation_change_receipts"."base_revision_id" IS NULL AND "project_agent_conversation_change_receipts"."base_hash" IS NULL
        WHEN "project_agent_conversation_change_receipts"."action_kind" IN ('vault_edit','vault_retire') THEN "project_agent_conversation_change_receipts"."destination_kind"='vault' AND "project_agent_conversation_change_receipts"."base_revision_id" IS NOT NULL AND "project_agent_conversation_change_receipts"."base_hash" IS NOT NULL
        WHEN "project_agent_conversation_change_receipts"."action_kind" IN ('prompt_replace','prompt_restore') THEN "project_agent_conversation_change_receipts"."destination_kind"='project_instructions' AND "project_agent_conversation_change_receipts"."base_revision_id" IS NOT NULL
        WHEN "project_agent_conversation_change_receipts"."action_kind"='promote' THEN "project_agent_conversation_change_receipts"."destination_kind" IN ('brain','knowledge_add') AND "project_agent_conversation_change_receipts"."base_revision_id" IS NOT NULL AND "project_agent_conversation_change_receipts"."base_hash" IS NOT NULL
        ELSE false END)
    ) IS TRUE)
);
--> statement-breakpoint
ALTER TABLE "project_agent_conversation_change_receipts" ADD CONSTRAINT "agent_change_turn_fk" FOREIGN KEY ("turn_run_id","conversation_id") REFERENCES "public"."project_agent_conversation_turns"("run_id","conversation_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "agent_change_destination_idx" ON "project_agent_conversation_change_receipts" USING btree ("destination_kind","destination_id");