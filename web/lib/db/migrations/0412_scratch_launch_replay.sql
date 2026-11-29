ALTER TABLE "scratch_runs" ADD COLUMN "launch_key" text;--> statement-breakpoint
ALTER TABLE "scratch_runs" ADD COLUMN "launch_digest" text;--> statement-breakpoint
CREATE UNIQUE INDEX "scratch_runs_launch_key_unique" ON "scratch_runs" USING btree ("project_id","created_by_user_id","launch_key") WHERE "scratch_runs"."launch_key" IS NOT NULL;--> statement-breakpoint
ALTER TABLE "scratch_runs" ADD CONSTRAINT "scratch_runs_launch_key_check" CHECK (("scratch_runs"."launch_key" IS NULL AND "scratch_runs"."launch_digest" IS NULL) OR
        ("scratch_runs"."project_id" IS NOT NULL AND "scratch_runs"."launch_key" IS NOT NULL AND
         "scratch_runs"."launch_digest" IS NOT NULL AND "scratch_runs"."launch_digest" ~ '^[a-f0-9]{64}$'));