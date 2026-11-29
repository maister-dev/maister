CREATE TABLE "space_idempotency_records" (
	"id" text PRIMARY KEY NOT NULL,
	"principal_user_id" text NOT NULL,
	"space_id" text,
	"scope_kind" text NOT NULL,
	"resource_id" text NOT NULL,
	"idempotency_key" text NOT NULL,
	"request_digest" text NOT NULL,
	"response_status" integer NOT NULL,
	"response_json" jsonb NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "space_idempotency_records_key_uq" UNIQUE("principal_user_id","scope_kind","resource_id","idempotency_key"),
	CONSTRAINT "space_idempotency_records_shape_check" CHECK (("space_idempotency_records"."scope_kind" IN ('space','discussion','proposal','initiative','review','release_set','release_step','relation') AND length(trim("space_idempotency_records"."resource_id")) BETWEEN 1 AND 128 AND "space_idempotency_records"."idempotency_key" ~ '^[A-Za-z0-9._:-]{8,128}$' AND "space_idempotency_records"."request_digest" ~ '^[a-f0-9]{64}$') IS TRUE)
);
--> statement-breakpoint
CREATE TABLE "space_members" (
	"space_id" text NOT NULL,
	"user_id" text NOT NULL,
	"role" text NOT NULL,
	"added_by_user_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "space_members_space_id_user_id_pk" PRIMARY KEY("space_id","user_id"),
	CONSTRAINT "space_members_role_check" CHECK ("space_members"."role" IN ('owner','contributor','reader'))
);
--> statement-breakpoint
CREATE TABLE "space_orphan_recoveries" (
	"id" text PRIMARY KEY NOT NULL,
	"space_id" text NOT NULL,
	"recovered_by_admin_id" text NOT NULL,
	"granted_owner_user_id" text NOT NULL,
	"reason" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "space_orphan_recoveries_reason_check" CHECK (length(trim("space_orphan_recoveries"."reason")) BETWEEN 1 AND 2000)
);
--> statement-breakpoint
CREATE TABLE "space_projects" (
	"id" text PRIMARY KEY NOT NULL,
	"space_id" text NOT NULL,
	"project_id" text NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"role_label" text,
	"added_by_user_id" text,
	"added_in_generation" integer NOT NULL,
	"withdrawn_at" timestamp with time zone,
	"withdrawn_by_user_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "space_projects_space_project_uq" UNIQUE("space_id","project_id"),
	CONSTRAINT "space_projects_status_check" CHECK ("space_projects"."status" IN ('active','withdrawn')),
	CONSTRAINT "space_projects_shape_check" CHECK (("space_projects"."added_in_generation" >= 1 AND ("space_projects"."role_label" IS NULL OR length(trim("space_projects"."role_label")) BETWEEN 1 AND 64) AND (("space_projects"."status" = 'withdrawn') = ("space_projects"."withdrawn_at" IS NOT NULL))) IS TRUE)
);
--> statement-breakpoint
CREATE TABLE "space_references" (
	"id" text PRIMARY KEY NOT NULL,
	"space_id" text NOT NULL,
	"ref_kind" text NOT NULL,
	"project_id" text,
	"target_id" text NOT NULL,
	"target_revision" integer,
	"target_digest" text,
	"added_by_user_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "space_references_kind_check" CHECK ("space_references"."ref_kind" IN ('knowledge','artifact','discussion','task','external')),
	CONSTRAINT "space_references_shape_check" CHECK ((length(trim("space_references"."target_id")) BETWEEN 1 AND 256 AND ("space_references"."target_revision" IS NULL OR "space_references"."target_revision" >= 1) AND ("space_references"."target_digest" IS NULL OR "space_references"."target_digest" ~ '^[a-f0-9]{64}$')) IS TRUE)
);
--> statement-breakpoint
CREATE TABLE "spaces" (
	"id" text PRIMARY KEY NOT NULL,
	"slug" text NOT NULL,
	"name" text NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"scope_generation" integer DEFAULT 1 NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	"retired_at" timestamp with time zone,
	"retired_by_user_id" text,
	"owner_frozen_at" timestamp with time zone,
	"created_by_user_id" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "spaces_slug_unique" UNIQUE("slug"),
	CONSTRAINT "spaces_status_check" CHECK ("spaces"."status" IN ('active','retired')),
	CONSTRAINT "spaces_shape_check" CHECK (("spaces"."slug" ~ '^[a-z0-9][a-z0-9-]{0,62}[a-z0-9]$' AND length(trim("spaces"."name")) BETWEEN 1 AND 120 AND length("spaces"."description") <= 4000 AND "spaces"."scope_generation" >= 1 AND "spaces"."revision" >= 1 AND (("spaces"."status" = 'retired') = ("spaces"."retired_at" IS NOT NULL))) IS TRUE)
);
--> statement-breakpoint
ALTER TABLE "space_idempotency_records" ADD CONSTRAINT "space_idempotency_records_principal_user_id_users_id_fk" FOREIGN KEY ("principal_user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "space_idempotency_records" ADD CONSTRAINT "space_idempotency_records_space_id_spaces_id_fk" FOREIGN KEY ("space_id") REFERENCES "public"."spaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "space_members" ADD CONSTRAINT "space_members_space_id_spaces_id_fk" FOREIGN KEY ("space_id") REFERENCES "public"."spaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "space_members" ADD CONSTRAINT "space_members_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "space_members" ADD CONSTRAINT "space_members_added_by_user_id_users_id_fk" FOREIGN KEY ("added_by_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "space_orphan_recoveries" ADD CONSTRAINT "space_orphan_recoveries_space_id_spaces_id_fk" FOREIGN KEY ("space_id") REFERENCES "public"."spaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "space_orphan_recoveries" ADD CONSTRAINT "space_orphan_recoveries_recovered_by_admin_id_users_id_fk" FOREIGN KEY ("recovered_by_admin_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "space_orphan_recoveries" ADD CONSTRAINT "space_orphan_recoveries_granted_owner_user_id_users_id_fk" FOREIGN KEY ("granted_owner_user_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "space_projects" ADD CONSTRAINT "space_projects_space_id_spaces_id_fk" FOREIGN KEY ("space_id") REFERENCES "public"."spaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "space_projects" ADD CONSTRAINT "space_projects_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "space_projects" ADD CONSTRAINT "space_projects_added_by_user_id_users_id_fk" FOREIGN KEY ("added_by_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "space_projects" ADD CONSTRAINT "space_projects_withdrawn_by_user_id_users_id_fk" FOREIGN KEY ("withdrawn_by_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "space_references" ADD CONSTRAINT "space_references_space_id_spaces_id_fk" FOREIGN KEY ("space_id") REFERENCES "public"."spaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "space_references" ADD CONSTRAINT "space_references_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "space_references" ADD CONSTRAINT "space_references_added_by_user_id_users_id_fk" FOREIGN KEY ("added_by_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "spaces" ADD CONSTRAINT "spaces_retired_by_user_id_users_id_fk" FOREIGN KEY ("retired_by_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "spaces" ADD CONSTRAINT "spaces_created_by_user_id_users_id_fk" FOREIGN KEY ("created_by_user_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "space_idempotency_records_expires_idx" ON "space_idempotency_records" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX "space_members_user_idx" ON "space_members" USING btree ("user_id","space_id");--> statement-breakpoint
CREATE INDEX "space_orphan_recoveries_space_idx" ON "space_orphan_recoveries" USING btree ("space_id","created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "space_projects_project_idx" ON "space_projects" USING btree ("project_id","space_id","status");--> statement-breakpoint
CREATE INDEX "space_references_space_idx" ON "space_references" USING btree ("space_id","created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "spaces_status_updated_idx" ON "spaces" USING btree ("status","updated_at" DESC NULLS LAST,"id" DESC NULLS LAST);