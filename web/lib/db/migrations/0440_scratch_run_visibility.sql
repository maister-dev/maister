ALTER TABLE "scratch_runs" ADD COLUMN "visibility" text;--> statement-breakpoint
UPDATE "scratch_runs" SET "visibility" = 'project' WHERE "visibility" IS NULL;--> statement-breakpoint
ALTER TABLE "scratch_runs" ALTER COLUMN "visibility" SET DEFAULT 'private', ALTER COLUMN "visibility" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "scratch_runs" ADD COLUMN "visibility_changed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "scratch_runs" ADD COLUMN "visibility_changed_by" text;--> statement-breakpoint
ALTER TABLE "scratch_runs" ADD CONSTRAINT "scratch_runs_visibility_changed_by_users_id_fk" FOREIGN KEY ("visibility_changed_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "scratch_runs_project_visibility_owner_idx" ON "scratch_runs" USING btree ("project_id","visibility","created_by_user_id") WHERE "scratch_runs"."project_id" IS NOT NULL;--> statement-breakpoint
ALTER TABLE "scratch_runs" ADD CONSTRAINT "scratch_runs_visibility_check" CHECK ("scratch_runs"."visibility" IN ('private', 'project'));--> statement-breakpoint
ALTER TABLE "scratch_runs" ADD CONSTRAINT "scratch_runs_linked_task_visibility_check" CHECK ("scratch_runs"."linked_task_id" IS NULL OR "scratch_runs"."visibility" = 'project');
