CREATE TABLE "space_release_claims" (
	"id" text PRIMARY KEY NOT NULL,
	"target_id" text NOT NULL,
	"native_attachment_id" text,
	"deployment_scope_key" text NOT NULL,
	"release_set_id" text NOT NULL,
	"release_step_id" text NOT NULL,
	"lease_epoch" bigint DEFAULT 1 NOT NULL,
	"claim_state" text DEFAULT 'active' NOT NULL,
	"claimed_by_user_id" text,
	"lease_expires_at" timestamp with time zone NOT NULL,
	"released_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "space_release_claims_step_epoch_uq" UNIQUE("release_step_id","lease_epoch"),
	CONSTRAINT "space_release_claims_shape_check" CHECK ("space_release_claims"."lease_epoch" >= 1 AND length(trim("space_release_claims"."deployment_scope_key")) BETWEEN 1 AND 256
    AND "space_release_claims"."claim_state" IN ('active','released','expired'))
);
--> statement-breakpoint
CREATE TABLE "space_release_observations" (
	"id" text PRIMARY KEY NOT NULL,
	"space_id" text NOT NULL,
	"release_set_id" text NOT NULL,
	"release_step_id" text NOT NULL,
	"target_id" text NOT NULL,
	"source_kind" text NOT NULL,
	"verdict" text NOT NULL,
	"observed_ref" text NOT NULL,
	"observed_digest" text,
	"observed_package_install_id" text,
	"effective_generation" integer,
	"summary" text NOT NULL,
	"evidence_json" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"evidence_digest" text NOT NULL,
	"lease_epoch" bigint NOT NULL,
	"idempotency_key" text,
	"observed_by_user_id" text,
	"token_id" text,
	"observed_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "space_release_observations_shape_check" CHECK ("space_release_observations"."lease_epoch" >= 1 AND "space_release_observations"."evidence_digest" ~ '^[a-f0-9]{64}$'
    AND "space_release_observations"."source_kind" IN ('native_package_attachment','external_observer','human_attestation')
    AND "space_release_observations"."verdict" IN ('verified','mismatch','failed') AND length("space_release_observations"."observed_ref") BETWEEN 1 AND 256)
);
--> statement-breakpoint
CREATE TABLE "space_release_step_attempts" (
	"id" text PRIMARY KEY NOT NULL,
	"release_step_id" text NOT NULL,
	"attempt_seq" integer NOT NULL,
	"lease_epoch" bigint NOT NULL,
	"operation_key" text NOT NULL,
	"actor_user_id" text,
	"prior_state_json" jsonb NOT NULL,
	"status" text NOT NULL,
	"error_reason" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "space_release_attempts_sequence_uq" UNIQUE("release_step_id","attempt_seq"),
	CONSTRAINT "space_release_attempts_operation_uq" UNIQUE("operation_key"),
	CONSTRAINT "space_release_attempts_shape_check" CHECK ("space_release_step_attempts"."attempt_seq" >= 1 AND "space_release_step_attempts"."lease_epoch" >= 1
    AND "space_release_step_attempts"."status" IN ('intent_committed','dispatched','unknown','reconciled_verified','reconciled_retryable','failed','held'))
);
--> statement-breakpoint
CREATE TABLE "space_release_step_dependencies" (
	"release_set_id" text NOT NULL,
	"step_id" text NOT NULL,
	"depends_on_step_id" text NOT NULL,
	CONSTRAINT "space_release_step_dependencies_step_id_depends_on_step_id_pk" PRIMARY KEY("step_id","depends_on_step_id"),
	CONSTRAINT "space_release_step_dep_nonreflexive" CHECK ("space_release_step_dependencies"."step_id" <> "space_release_step_dependencies"."depends_on_step_id")
);
--> statement-breakpoint
CREATE TABLE "space_release_steps" (
	"id" text PRIMARY KEY NOT NULL,
	"release_set_id" text NOT NULL,
	"space_id" text NOT NULL,
	"target_id" text NOT NULL,
	"project_id" text NOT NULL,
	"step_order" integer NOT NULL,
	"step_kind" text NOT NULL,
	"expected_ref" text NOT NULL,
	"expected_digest" text,
	"expected_package_install_id" text,
	"status" text DEFAULT 'pending' NOT NULL,
	"failure_reason" text,
	"revision" integer DEFAULT 1 NOT NULL,
	"verified_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "space_release_steps_order_uq" UNIQUE("release_set_id","step_order"),
	CONSTRAINT "space_release_steps_shape_check" CHECK ("space_release_steps"."step_order" BETWEEN 1 AND 50 AND "space_release_steps"."revision" >= 1
    AND length("space_release_steps"."expected_ref") BETWEEN 1 AND 256 AND ("space_release_steps"."expected_digest" IS NULL OR "space_release_steps"."expected_digest" ~ '^[a-f0-9]{64}$')
    AND "space_release_steps"."step_kind" IN ('native_package_adopt','external_deploy','joint_verify','rollback')
    AND "space_release_steps"."status" IN ('pending','ready','claimed','dispatched','unknown','verified','failed','held','skipped'))
);
--> statement-breakpoint
ALTER TABLE "space_release_claims" ADD CONSTRAINT "space_release_claims_target_id_space_release_targets_id_fk" FOREIGN KEY ("target_id") REFERENCES "public"."space_release_targets"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "space_release_claims" ADD CONSTRAINT "space_release_claims_native_attachment_id_project_package_attachments_id_fk" FOREIGN KEY ("native_attachment_id") REFERENCES "public"."project_package_attachments"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "space_release_claims" ADD CONSTRAINT "space_release_claims_release_set_id_space_release_sets_id_fk" FOREIGN KEY ("release_set_id") REFERENCES "public"."space_release_sets"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "space_release_claims" ADD CONSTRAINT "space_release_claims_release_step_id_space_release_steps_id_fk" FOREIGN KEY ("release_step_id") REFERENCES "public"."space_release_steps"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "space_release_claims" ADD CONSTRAINT "space_release_claims_claimed_by_user_id_users_id_fk" FOREIGN KEY ("claimed_by_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "space_release_observations" ADD CONSTRAINT "space_release_observations_space_id_spaces_id_fk" FOREIGN KEY ("space_id") REFERENCES "public"."spaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "space_release_observations" ADD CONSTRAINT "space_release_observations_release_set_id_space_release_sets_id_fk" FOREIGN KEY ("release_set_id") REFERENCES "public"."space_release_sets"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "space_release_observations" ADD CONSTRAINT "space_release_observations_release_step_id_space_release_steps_id_fk" FOREIGN KEY ("release_step_id") REFERENCES "public"."space_release_steps"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "space_release_observations" ADD CONSTRAINT "space_release_observations_target_id_space_release_targets_id_fk" FOREIGN KEY ("target_id") REFERENCES "public"."space_release_targets"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "space_release_observations" ADD CONSTRAINT "space_release_observations_observed_package_install_id_package_installs_id_fk" FOREIGN KEY ("observed_package_install_id") REFERENCES "public"."package_installs"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "space_release_observations" ADD CONSTRAINT "space_release_observations_observed_by_user_id_users_id_fk" FOREIGN KEY ("observed_by_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "space_release_observations" ADD CONSTRAINT "space_release_observations_token_id_project_tokens_id_fk" FOREIGN KEY ("token_id") REFERENCES "public"."project_tokens"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "space_release_step_attempts" ADD CONSTRAINT "space_release_step_attempts_release_step_id_space_release_steps_id_fk" FOREIGN KEY ("release_step_id") REFERENCES "public"."space_release_steps"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "space_release_step_attempts" ADD CONSTRAINT "space_release_step_attempts_actor_user_id_users_id_fk" FOREIGN KEY ("actor_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "space_release_step_dependencies" ADD CONSTRAINT "space_release_step_dependencies_release_set_id_space_release_sets_id_fk" FOREIGN KEY ("release_set_id") REFERENCES "public"."space_release_sets"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "space_release_step_dependencies" ADD CONSTRAINT "space_release_step_dependencies_step_id_space_release_steps_id_fk" FOREIGN KEY ("step_id") REFERENCES "public"."space_release_steps"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "space_release_step_dependencies" ADD CONSTRAINT "space_release_step_dependencies_depends_on_step_id_space_release_steps_id_fk" FOREIGN KEY ("depends_on_step_id") REFERENCES "public"."space_release_steps"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "space_release_steps" ADD CONSTRAINT "space_release_steps_release_set_id_space_release_sets_id_fk" FOREIGN KEY ("release_set_id") REFERENCES "public"."space_release_sets"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "space_release_steps" ADD CONSTRAINT "space_release_steps_space_id_spaces_id_fk" FOREIGN KEY ("space_id") REFERENCES "public"."spaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "space_release_steps" ADD CONSTRAINT "space_release_steps_target_id_space_release_targets_id_fk" FOREIGN KEY ("target_id") REFERENCES "public"."space_release_targets"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "space_release_steps" ADD CONSTRAINT "space_release_steps_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "space_release_steps" ADD CONSTRAINT "space_release_steps_expected_package_install_id_package_installs_id_fk" FOREIGN KEY ("expected_package_install_id") REFERENCES "public"."package_installs"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "space_release_claims_active_target_uq" ON "space_release_claims" USING btree ("target_id") WHERE "space_release_claims"."claim_state" = 'active';--> statement-breakpoint
CREATE UNIQUE INDEX "space_release_claims_active_attachment_uq" ON "space_release_claims" USING btree ("native_attachment_id") WHERE "space_release_claims"."claim_state" = 'active' AND "space_release_claims"."native_attachment_id" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "space_release_claims_active_scope_uq" ON "space_release_claims" USING btree ("deployment_scope_key") WHERE "space_release_claims"."claim_state" = 'active';--> statement-breakpoint
CREATE INDEX "space_release_claims_expiry_idx" ON "space_release_claims" USING btree ("lease_expires_at") WHERE "space_release_claims"."claim_state" = 'active';--> statement-breakpoint
CREATE UNIQUE INDEX "space_release_observations_replay_uq" ON "space_release_observations" USING btree ("release_step_id","idempotency_key") WHERE "space_release_observations"."idempotency_key" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "space_release_observations_step_idx" ON "space_release_observations" USING btree ("release_step_id","observed_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "space_release_steps_target_idx" ON "space_release_steps" USING btree ("target_id","status");--> statement-breakpoint
CREATE FUNCTION guard_space_release_observations_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF pg_trigger_depth() > 1 THEN
    IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'Space release observations are immutable' USING ERRCODE = '23514';
END;
$$;
--> statement-breakpoint
CREATE TRIGGER space_release_observations_immutable
BEFORE UPDATE OR DELETE ON space_release_observations
FOR EACH ROW EXECUTE FUNCTION guard_space_release_observations_immutable();
