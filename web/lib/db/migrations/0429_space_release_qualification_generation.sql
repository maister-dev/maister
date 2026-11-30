ALTER TABLE "space_release_checks" ADD COLUMN "qualification_generation" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "space_release_sets" ADD COLUMN "qualification_generation" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "space_release_sets" ADD COLUMN "qualification_requested_at" timestamp with time zone;