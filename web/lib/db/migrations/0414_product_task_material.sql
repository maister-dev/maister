CREATE TABLE "product_task_material_receipts" (
	"id" text PRIMARY KEY NOT NULL,
	"actor_id" text NOT NULL,
	"project_id" text NOT NULL,
	"intent_key" text NOT NULL,
	"request_digest" text NOT NULL,
	"task_id" text NOT NULL,
	"material_ids" jsonb NOT NULL,
	CONSTRAINT "product_task_material_receipts_shape_check" CHECK ("product_task_material_receipts"."request_digest" ~ '^[a-f0-9]{64}$' AND jsonb_typeof("product_task_material_receipts"."material_ids")='array' AND jsonb_array_length("product_task_material_receipts"."material_ids") BETWEEN 1 AND 2)
);
--> statement-breakpoint
CREATE TABLE "product_task_materials" (
	"id" text PRIMARY KEY NOT NULL,
	"task_id" text NOT NULL,
	"run_id" text,
	"revision_id" text,
	"kind" text NOT NULL,
	"fingerprint" text NOT NULL,
	"discussion" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "product_task_materials_payload_check" CHECK ((("product_task_materials"."kind"='artifact' AND "product_task_materials"."discussion" IS NULL) OR
        ("product_task_materials"."kind"='discussion' AND "product_task_materials"."revision_id" IS NULL AND "product_task_materials"."discussion" IS NOT NULL AND
          jsonb_typeof("product_task_materials"."discussion")='array' AND octet_length("product_task_materials"."discussion"::text) <= 65536)) IS TRUE)
);
--> statement-breakpoint
ALTER TABLE "product_task_material_receipts" ADD CONSTRAINT "product_task_material_receipts_actor_id_users_id_fk" FOREIGN KEY ("actor_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "product_task_material_receipts" ADD CONSTRAINT "product_task_material_receipts_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "product_task_material_receipts" ADD CONSTRAINT "product_task_material_receipts_task_id_tasks_id_fk" FOREIGN KEY ("task_id") REFERENCES "public"."tasks"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "product_task_materials" ADD CONSTRAINT "product_task_materials_task_id_tasks_id_fk" FOREIGN KEY ("task_id") REFERENCES "public"."tasks"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "product_task_materials" ADD CONSTRAINT "product_task_materials_run_id_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."runs"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "product_task_materials" ADD CONSTRAINT "product_task_materials_revision_id_product_artifact_revisions_id_fk" FOREIGN KEY ("revision_id") REFERENCES "public"."product_artifact_revisions"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "product_task_material_receipts_intent_idx" ON "product_task_material_receipts" USING btree ("actor_id","project_id","intent_key");--> statement-breakpoint
CREATE INDEX "product_task_material_receipts_task_idx" ON "product_task_material_receipts" USING btree ("task_id");--> statement-breakpoint
CREATE INDEX "product_task_material_receipts_project_idx" ON "product_task_material_receipts" USING btree ("project_id");--> statement-breakpoint
CREATE UNIQUE INDEX "product_task_materials_source_idx" ON "product_task_materials" USING btree ("task_id","fingerprint");--> statement-breakpoint
CREATE INDEX "product_task_materials_run_idx" ON "product_task_materials" USING btree ("run_id");--> statement-breakpoint
CREATE INDEX "product_task_materials_revision_idx" ON "product_task_materials" USING btree ("revision_id");