CREATE TABLE "live_preview_leases" (
	"id" text PRIMARY KEY NOT NULL,
	"run_id" text NOT NULL,
	"project_id" text NOT NULL,
	"host_id" text NOT NULL,
	"assignment_id" text NOT NULL,
	"assignment_epoch" integer NOT NULL,
	"workspace_id" text NOT NULL,
	"profile_id" text NOT NULL,
	"profile_digest" text NOT NULL,
	"profile" jsonb NOT NULL,
	"created_by" text,
	"intent_key" text NOT NULL,
	"state" text NOT NULL,
	"container_id" text,
	"expires_at" timestamp with time zone NOT NULL,
	"touched_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "live_preview_leases_intent_uq" UNIQUE("run_id","intent_key"),
	CONSTRAINT "live_preview_leases_incarnation_check" CHECK ("live_preview_leases"."assignment_epoch" > 0
    and "live_preview_leases"."state" in ('starting', 'ready', 'stopping', 'stopped', 'failed')
    and "live_preview_leases"."profile_digest" ~ '^[a-f0-9]{64}$'
    and ("live_preview_leases"."state" <> 'ready' or "live_preview_leases"."container_id" ~ '^[a-f0-9]{64}$') is true)
);
--> statement-breakpoint
CREATE TABLE "live_preview_profiles" (
	"id" text NOT NULL,
	"project_id" text NOT NULL,
	"label" text NOT NULL,
	"declaration" jsonb NOT NULL,
	"digest" text NOT NULL,
	"approved_digest" text,
	"approved_by" text,
	"approved_at" timestamp with time zone,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "live_preview_profiles_project_id_id_pk" PRIMARY KEY("project_id","id"),
	CONSTRAINT "live_preview_profiles_approval_check" CHECK ("live_preview_profiles"."digest" ~ '^[a-f0-9]{64}$'
    and ("live_preview_profiles"."approved_digest" is null or "live_preview_profiles"."approved_digest" = "live_preview_profiles"."digest"))
);
--> statement-breakpoint
ALTER TABLE "live_preview_leases" ADD CONSTRAINT "live_preview_leases_run_id_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."runs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "live_preview_leases" ADD CONSTRAINT "live_preview_leases_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "live_preview_leases" ADD CONSTRAINT "live_preview_leases_host_id_execution_hosts_id_fk" FOREIGN KEY ("host_id") REFERENCES "public"."execution_hosts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "live_preview_leases" ADD CONSTRAINT "live_preview_leases_assignment_id_execution_assignments_id_fk" FOREIGN KEY ("assignment_id") REFERENCES "public"."execution_assignments"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "live_preview_leases" ADD CONSTRAINT "live_preview_leases_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "live_preview_profiles" ADD CONSTRAINT "live_preview_profiles_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "live_preview_profiles" ADD CONSTRAINT "live_preview_profiles_approved_by_users_id_fk" FOREIGN KEY ("approved_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "live_preview_leases_active_run_idx" ON "live_preview_leases" USING btree ("run_id") WHERE "live_preview_leases"."state" in ('starting', 'ready', 'stopping');--> statement-breakpoint
CREATE INDEX "live_preview_leases_host_idx" ON "live_preview_leases" USING btree ("host_id","state");--> statement-breakpoint
CREATE INDEX "live_preview_leases_expiry_idx" ON "live_preview_leases" USING btree ("expires_at");