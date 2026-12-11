CREATE TABLE "execution_host_runner_check_locks" (
	"host_id" text NOT NULL,
	"project_id" text NOT NULL,
	"grant_revision" bigint NOT NULL,
	"runner_id" text NOT NULL,
	"profile_digest" text NOT NULL,
	"in_flight_token" text,
	"in_flight_until" timestamp with time zone,
	"cooldown_until" timestamp with time zone,
	"last_reason" text,
	"last_checked_at" timestamp with time zone,
	CONSTRAINT "execution_host_runner_check_locks_host_id_project_id_grant_revision_runner_id_pk" PRIMARY KEY("host_id","project_id","grant_revision","runner_id"),
	CONSTRAINT "execution_host_runner_check_locks_shape_ck" CHECK (
      "execution_host_runner_check_locks"."profile_digest" ~ '^[a-f0-9]{64}$'
      AND ("execution_host_runner_check_locks"."in_flight_token" IS NULL) = ("execution_host_runner_check_locks"."in_flight_until" IS NULL))
);
--> statement-breakpoint
ALTER TABLE "execution_host_project_readiness" ADD COLUMN "runner_smoke_profile_digest" text;--> statement-breakpoint
ALTER TABLE "execution_host_runner_check_locks" ADD CONSTRAINT "execution_host_runner_check_locks_grant_fk" FOREIGN KEY ("host_id","project_id","grant_revision") REFERENCES "public"."execution_host_project_grants"("host_id","project_id","revision") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "execution_host_project_readiness" ADD CONSTRAINT "execution_host_project_readiness_smoke_digest_ck" CHECK ("execution_host_project_readiness"."runner_smoke_profile_digest" IS NULL OR "execution_host_project_readiness"."runner_smoke_profile_digest" ~ '^[a-f0-9]{64}$');