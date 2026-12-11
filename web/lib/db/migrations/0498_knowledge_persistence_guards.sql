CREATE TABLE "librarian_scratch_lesson_deliveries" (
	"user_id" text NOT NULL,
	"source_run_id" text NOT NULL,
	"delivery_key" text NOT NULL,
	"request_digest" text NOT NULL,
	CONSTRAINT "librarian_scratch_lesson_deliveries_user_id_source_run_id_delivery_key_pk" PRIMARY KEY("user_id","source_run_id","delivery_key"),
	CONSTRAINT "librarian_scratch_lesson_delivery_digest_check" CHECK ("librarian_scratch_lesson_deliveries"."request_digest" ~ '^[0-9a-f]{64}$')
);
--> statement-breakpoint
ALTER TABLE "librarian_cards" DROP CONSTRAINT "librarian_cards_scratch_source_shape_check";--> statement-breakpoint
ALTER TABLE "scratch_runs" ADD COLUMN "personal_lesson_retry_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "librarian_scratch_lesson_deliveries" ADD CONSTRAINT "librarian_scratch_lesson_deliveries_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "librarian_scratch_lesson_deliveries" ADD CONSTRAINT "librarian_scratch_lesson_deliveries_source_run_id_scratch_runs_run_id_fk" FOREIGN KEY ("source_run_id") REFERENCES "public"."scratch_runs"("run_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "librarian_scratch_lesson_deliveries_run_idx" ON "librarian_scratch_lesson_deliveries" USING btree ("source_run_id");--> statement-breakpoint
CREATE INDEX "scratch_runs_personal_lesson_due_idx" ON "scratch_runs" USING btree (coalesce("personal_lesson_retry_at","updated_at"),"run_id") WHERE "scratch_runs"."visibility" = 'private' AND "scratch_runs"."personal_lesson_generation" IS NOT NULL
        AND "scratch_runs"."personal_lesson_processed_at" IS NULL AND "scratch_runs"."dialog_status" IN ('Review','Done','Abandoned');--> statement-breakpoint
ALTER TABLE "librarian_cards" ADD CONSTRAINT "librarian_cards_scratch_source_shape_check" CHECK ((
      ("librarian_cards"."source_scratch_run_id" IS NULL AND "librarian_cards"."segment_id" IS NOT NULL AND "librarian_cards"."source_episode_key" IS NULL AND "librarian_cards"."candidate_version" IS NULL
        AND "librarian_cards"."target_memory_item_id" IS NULL AND "librarian_cards"."target_memory_revision" IS NULL)
      OR ("librarian_cards"."kind" = 'memory_suggestion' AND "librarian_cards"."source_scratch_run_id" IS NOT NULL AND "librarian_cards"."segment_id" IS NULL
        AND "librarian_cards"."source_episode_key" IS NOT NULL AND "librarian_cards"."candidate_version" IS NOT NULL AND "librarian_cards"."candidate_version" > 0
        AND (("librarian_cards"."target_memory_item_id" IS NULL AND "librarian_cards"."target_memory_revision" IS NULL)
          OR ("librarian_cards"."target_memory_item_id" IS NOT NULL AND "librarian_cards"."target_memory_revision" IS NOT NULL AND "librarian_cards"."target_memory_revision" > 0)))
      ) IS TRUE);--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.maister_retain_task_lesson_generation() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  generation text;
BEGIN
  IF NEW.kind NOT IN ('run.done','run.failed','run.crashed','run.abandoned')
      OR NEW.run_id IS NULL OR NEW.project_id IS NULL THEN
    RETURN NEW;
  END IF;

  -- Finishers may already hold the Run row. Read the committed project
  -- setting without taking a project lock, and keep the generation fence
  -- for the consumer to recheck before accepting the event.
  SELECT p.lesson_suggestion_generation INTO generation
  FROM public.projects p
  WHERE p.id = NEW.project_id AND p.archived_at IS NULL AND p.brain_enabled
    AND p.lesson_suggestion_enabled_at <= NEW.occurred_at;

  IF generation IS NULL THEN
    RETURN NEW;
  END IF;

  UPDATE public.runs r
  SET lesson_suggestion_generation = generation
  WHERE r.id = NEW.run_id AND r.project_id = NEW.project_id
    AND r.task_id IS NOT NULL AND r.run_kind <> 'scratch'
    AND r.lesson_suggestion_generation IS NULL
    AND NOT EXISTS (
      SELECT FROM public.domain_events e WHERE e.run_id=NEW.run_id
        AND e.kind IN ('run.done','run.failed','run.crashed','run.abandoned')
    );

  RETURN NEW;
END;
$$;
