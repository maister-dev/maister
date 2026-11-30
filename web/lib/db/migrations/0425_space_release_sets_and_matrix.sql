CREATE TABLE "space_release_checks" (
	"id" text PRIMARY KEY NOT NULL,
	"cell_id" text NOT NULL,
	"check_name" text NOT NULL,
	"combination_digest" text NOT NULL,
	"platform_sha" text NOT NULL,
	"package_peeled_sha" text,
	"material_digest" text,
	"engine_version" text,
	"outcome" text NOT NULL,
	"refusal_reason" text,
	"evidence_json" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"executed_at" timestamp with time zone NOT NULL,
	CONSTRAINT "space_release_checks_shape_check" CHECK (
    "space_release_checks"."combination_digest" ~ '^[a-f0-9]{64}$' AND "space_release_checks"."platform_sha" ~ '^[a-f0-9]{40}$'
    AND ("space_release_checks"."package_peeled_sha" IS NULL OR "space_release_checks"."package_peeled_sha" ~ '^[a-f0-9]{40}$')
    AND ("space_release_checks"."material_digest" IS NULL OR "space_release_checks"."material_digest" ~ '^[a-f0-9]{64}$')
    AND "space_release_checks"."outcome" IN ('passed','failed','guarded_refusal','expired','error'))
);
--> statement-breakpoint
CREATE TABLE "space_release_matrix_cells" (
	"id" text PRIMARY KEY NOT NULL,
	"release_set_id" text NOT NULL,
	"cell_key" text NOT NULL,
	"cell_role" text NOT NULL,
	"combination_json" jsonb NOT NULL,
	"combination_digest" text NOT NULL,
	"outcome" text DEFAULT 'pending' NOT NULL,
	"summary" text,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "space_release_matrix_cells_key_uq" UNIQUE("release_set_id","cell_key"),
	CONSTRAINT "space_release_matrix_cells_shape_check" CHECK (
    length("space_release_matrix_cells"."cell_key") BETWEEN 1 AND 128 AND "space_release_matrix_cells"."combination_digest" ~ '^[a-f0-9]{64}$'
    AND "space_release_matrix_cells"."cell_role" IN ('baseline','intermediate','target','graph_transition')
    AND "space_release_matrix_cells"."outcome" IN ('pending','passed','failed','guarded_refusal','stale'))
);
--> statement-breakpoint
CREATE TABLE "space_release_sets" (
	"id" text PRIMARY KEY NOT NULL,
	"space_id" text NOT NULL,
	"initiative_id" text NOT NULL,
	"agreement_revision" integer NOT NULL,
	"environment_tier" text NOT NULL,
	"contract_version" text NOT NULL,
	"baseline_tuple_json" jsonb NOT NULL,
	"candidate_tuple_json" jsonb NOT NULL,
	"declared_orders_json" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"requested_steps_json" jsonb NOT NULL,
	"required_checks_json" jsonb NOT NULL,
	"tuple_digest" text NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"selected_order_json" jsonb,
	"created_by_user_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "space_release_sets_shape_check" CHECK (
    "space_release_sets"."tuple_digest" ~ '^[a-f0-9]{64}$' AND "space_release_sets"."status" IN ('pending','qualified','target_failed','no_safe_order','held','stale')
    AND "space_release_sets"."environment_tier" IN ('dev','staging','canary','production')
    AND length("space_release_sets"."contract_version") BETWEEN 1 AND 64)
);
--> statement-breakpoint
CREATE TABLE "space_release_targets" (
	"id" text PRIMARY KEY NOT NULL,
	"space_id" text NOT NULL,
	"project_id" text NOT NULL,
	"target_key" text NOT NULL,
	"display_name" text NOT NULL,
	"target_kind" text NOT NULL,
	"environment_tier" text DEFAULT 'staging' NOT NULL,
	"package_name" text,
	"canonical_target_ref" text,
	"deployment_scope_key" text NOT NULL,
	"observer_principal_id" text,
	"status" text DEFAULT 'active' NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "space_release_targets_space_key_uq" UNIQUE("space_id","target_key"),
	CONSTRAINT "space_release_targets_shape_check" CHECK (
    "space_release_targets"."target_key" ~ '^[a-z0-9][a-z0-9._-]{0,63}$' AND length(trim("space_release_targets"."display_name")) BETWEEN 1 AND 120
    AND length(trim("space_release_targets"."deployment_scope_key")) BETWEEN 1 AND 256
    AND "space_release_targets"."environment_tier" IN ('dev','staging','canary','production')
    AND "space_release_targets"."status" IN ('active','disabled') AND "space_release_targets"."revision" >= 1
    AND (("space_release_targets"."target_kind" = 'native_project_package' AND "space_release_targets"."package_name" IS NOT NULL AND "space_release_targets"."canonical_target_ref" IS NULL)
      OR ("space_release_targets"."target_kind" = 'external_environment' AND "space_release_targets"."package_name" IS NULL
        AND "space_release_targets"."canonical_target_ref" IS NOT NULL AND length(trim("space_release_targets"."canonical_target_ref")) BETWEEN 1 AND 256)))
);
--> statement-breakpoint
ALTER TABLE "space_release_checks" ADD CONSTRAINT "space_release_checks_cell_id_space_release_matrix_cells_id_fk" FOREIGN KEY ("cell_id") REFERENCES "public"."space_release_matrix_cells"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "space_release_matrix_cells" ADD CONSTRAINT "space_release_matrix_cells_release_set_id_space_release_sets_id_fk" FOREIGN KEY ("release_set_id") REFERENCES "public"."space_release_sets"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "space_release_sets" ADD CONSTRAINT "space_release_sets_space_id_spaces_id_fk" FOREIGN KEY ("space_id") REFERENCES "public"."spaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "space_release_sets" ADD CONSTRAINT "space_release_sets_created_by_user_id_users_id_fk" FOREIGN KEY ("created_by_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "space_release_sets" ADD CONSTRAINT "space_release_sets_agreement_fk" FOREIGN KEY ("initiative_id","agreement_revision") REFERENCES "public"."space_agreement_revisions"("initiative_id","agreement_revision") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "space_release_targets" ADD CONSTRAINT "space_release_targets_space_id_spaces_id_fk" FOREIGN KEY ("space_id") REFERENCES "public"."spaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "space_release_targets" ADD CONSTRAINT "space_release_targets_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "space_release_checks_cell_idx" ON "space_release_checks" USING btree ("cell_id","executed_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "space_release_sets_init_idx" ON "space_release_sets" USING btree ("initiative_id","agreement_revision","created_at" DESC NULLS LAST,"id" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "space_release_targets_scope_idx" ON "space_release_targets" USING btree ("deployment_scope_key");