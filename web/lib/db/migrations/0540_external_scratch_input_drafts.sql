SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
CREATE TABLE "external_scratch_input_drafts" (
	"id" text PRIMARY KEY DEFAULT gen_random_uuid()::text NOT NULL,
	"token_id" text NOT NULL,
	"owner_user_id" text NOT NULL,
	"project_id" text NOT NULL,
	"run_id" text,
	"idempotency_key" text NOT NULL,
	"request_digest" text NOT NULL,
	"file_name" text NOT NULL,
	"safe_name" text NOT NULL,
	"media_type" text NOT NULL,
	"declared_size" integer NOT NULL,
	"declared_sha256" text NOT NULL,
	"max_bytes_allowed" integer NOT NULL,
	"status" text DEFAULT 'reserved' NOT NULL,
	"input_id" text,
	"bytes" "bytea",
	"expires_at" timestamp with time zone NOT NULL,
	"consumed_at" timestamp with time zone,
	"consumed_operation_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "external_scratch_input_drafts_input_id_unique" UNIQUE("input_id"),
	CONSTRAINT "external_scratch_input_drafts_shape_check" CHECK ("external_scratch_input_drafts"."idempotency_key" ~ '^v1:[0-9a-f]{64}$' AND "external_scratch_input_drafts"."request_digest" ~ '^[0-9a-f]{64}$' AND "external_scratch_input_drafts"."declared_size" BETWEEN 0 AND 26214400 AND "external_scratch_input_drafts"."max_bytes_allowed" BETWEEN 0 AND 26214400 AND "external_scratch_input_drafts"."declared_sha256" ~ '^[0-9a-f]{64}$' AND "external_scratch_input_drafts"."status" IN ('reserved','staged','sealed','expired','failed') AND ("external_scratch_input_drafts"."status"<>'sealed' OR "external_scratch_input_drafts"."input_id" IS NOT NULL) AND ("external_scratch_input_drafts"."bytes" IS NULL OR octet_length("external_scratch_input_drafts"."bytes") <= 26214400))
);
--> statement-breakpoint
ALTER TABLE "external_scratch_input_drafts" ADD CONSTRAINT "external_scratch_input_drafts_token_id_project_tokens_id_fk" FOREIGN KEY ("token_id") REFERENCES "public"."project_tokens"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "external_scratch_input_drafts" ADD CONSTRAINT "external_scratch_input_drafts_owner_user_id_users_id_fk" FOREIGN KEY ("owner_user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "external_scratch_input_drafts" ADD CONSTRAINT "external_scratch_input_drafts_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "external_scratch_input_drafts" ADD CONSTRAINT "external_scratch_input_drafts_run_id_scratch_runs_run_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."scratch_runs"("run_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "external_scratch_input_drafts_idem_uq" ON "external_scratch_input_drafts" USING btree ("token_id","project_id","idempotency_key");--> statement-breakpoint
CREATE INDEX "external_scratch_input_drafts_owner_idx" ON "external_scratch_input_drafts" USING btree ("owner_user_id","project_id","expires_at");--> statement-breakpoint
CREATE INDEX "external_scratch_input_drafts_active_quota_idx" ON "external_scratch_input_drafts" USING btree ("owner_user_id","expires_at") WHERE "external_scratch_input_drafts"."consumed_at" IS NULL AND "external_scratch_input_drafts"."status" IN ('reserved','staged','sealed');--> statement-breakpoint
CREATE INDEX "external_scratch_input_drafts_expiry_idx" ON "external_scratch_input_drafts" USING btree ("expires_at") WHERE "external_scratch_input_drafts"."consumed_at" IS NULL AND ("external_scratch_input_drafts"."bytes" IS NOT NULL OR "external_scratch_input_drafts"."status" IN ('reserved','staged','sealed'));--> statement-breakpoint
CREATE INDEX "external_scratch_input_drafts_prune_idx" ON "external_scratch_input_drafts" USING btree ("updated_at") WHERE "external_scratch_input_drafts"."bytes" IS NULL AND ("external_scratch_input_drafts"."status" IN ('expired','failed') OR "external_scratch_input_drafts"."consumed_at" IS NOT NULL);--> statement-breakpoint
CREATE INDEX "external_scratch_input_drafts_run_idx" ON "external_scratch_input_drafts" USING btree ("run_id") WHERE "external_scratch_input_drafts"."run_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "external_scratch_input_drafts_project_idx" ON "external_scratch_input_drafts" USING btree ("project_id");