SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
CREATE TABLE "run_schedule_attempts" (
	"id" text PRIMARY KEY NOT NULL,
	"project_id" text NOT NULL,
	"original_schedule_id" text NOT NULL,
	"schedule_id" text,
	"schedule_revision" integer NOT NULL,
	"trigger_kind" text NOT NULL,
	"occurrence_stamp" text NOT NULL,
	"manual_operation_id" text,
	"outcome" text NOT NULL,
	"error_code" text,
	"error_reason" text,
	"run_id" text,
	"created_at" timestamp with time zone NOT NULL,
	CONSTRAINT "run_schedule_attempt_occurrence_uq" UNIQUE("original_schedule_id","occurrence_stamp"),
	CONSTRAINT "run_schedule_attempt_manual_uq" UNIQUE("manual_operation_id"),
	CONSTRAINT "run_schedule_attempt_shape_check" CHECK (
      "run_schedule_attempts"."schedule_revision" > 0 AND "run_schedule_attempts"."trigger_kind" IN ('legacy','cron','manual')
      AND ("run_schedule_attempts"."manual_operation_id" IS NULL OR "run_schedule_attempts"."trigger_kind" = 'manual')
      AND ("run_schedule_attempts"."schedule_id" IS NULL OR "run_schedule_attempts"."schedule_id" = "run_schedule_attempts"."original_schedule_id")
      AND "run_schedule_attempts"."outcome" IN ('launched','queued_pending','catchup_queued','skipped_task_busy','skipped_cap',
        'skipped_target_terminal','skipped_crashed','skipped_flagged','skipped_clarification_pending',
        'skipped_blocked','skipped_unconfigured','launch_failed','incompatible_disabled','dispatching'))
);
--> statement-breakpoint
ALTER TABLE "run_schedules" ADD COLUMN "revision" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "run_schedule_attempts" ADD CONSTRAINT "run_schedule_attempts_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "run_schedule_attempts" ADD CONSTRAINT "run_schedule_attempts_schedule_id_run_schedules_id_fk" FOREIGN KEY ("schedule_id") REFERENCES "public"."run_schedules"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "run_schedule_attempt_history_idx" ON "run_schedule_attempts" USING btree ("project_id","original_schedule_id","created_at","id");--> statement-breakpoint
CREATE INDEX "run_schedule_attempt_schedule_idx" ON "run_schedule_attempts" USING btree ("schedule_id") WHERE "run_schedule_attempts"."schedule_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "run_schedule_attempt_active_idx" ON "run_schedule_attempts" USING btree ("created_at","id") WHERE "run_schedule_attempts"."outcome" IN ('dispatching','catchup_queued');--> statement-breakpoint
ALTER TABLE "run_schedules" ADD CONSTRAINT "run_schedules_revision_check" CHECK ("run_schedules"."revision" >= 1) NOT VALID;--> statement-breakpoint
ALTER TABLE "run_schedules" VALIDATE CONSTRAINT "run_schedules_revision_check";
--> statement-breakpoint
INSERT INTO run_schedule_attempts
  (id, project_id, original_schedule_id, schedule_id, schedule_revision, trigger_kind,
   occurrence_stamp, outcome, run_id, created_at)
SELECT gen_random_uuid()::text, project_id, id, id, revision, 'legacy',
       id || ':' || floor(extract(epoch FROM CASE WHEN last_fire_outcome='catchup_queued' THEN coalesce(queued_fire_at,last_fired_at) ELSE last_fired_at END) * 1000)::bigint::text,
       last_fire_outcome, CASE WHEN last_fire_outcome IN ('launched','queued_pending') THEN last_run_id END, last_fired_at
FROM run_schedules WHERE last_fire_outcome IS NOT NULL AND last_fired_at IS NOT NULL;
--> statement-breakpoint
CREATE FUNCTION advance_run_schedule_revision() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF ROW(NEW.name,NEW.cron_expr,NEW.timezone,NEW.runner_id,NEW.task_id,NEW.enabled,NEW.overlap_policy)
     IS DISTINCT FROM ROW(OLD.name,OLD.cron_expr,OLD.timezone,OLD.runner_id,OLD.task_id,OLD.enabled,OLD.overlap_policy) THEN
    NEW.revision := OLD.revision + 1;
  ELSE
    NEW.revision := OLD.revision;
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER run_schedule_configuration_revision BEFORE UPDATE ON run_schedules
FOR EACH ROW EXECUTE FUNCTION advance_run_schedule_revision();
--> statement-breakpoint
CREATE FUNCTION guard_run_schedule_attempt() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF ROW(NEW.id,NEW.project_id,NEW.original_schedule_id,NEW.schedule_revision,NEW.trigger_kind,
         NEW.occurrence_stamp,NEW.manual_operation_id,NEW.created_at)
     IS DISTINCT FROM ROW(OLD.id,OLD.project_id,OLD.original_schedule_id,OLD.schedule_revision,OLD.trigger_kind,
         OLD.occurrence_stamp,OLD.manual_operation_id,OLD.created_at)
     OR (NEW.schedule_id IS NOT NULL AND NEW.schedule_id IS DISTINCT FROM OLD.schedule_id)
     OR (OLD.outcome NOT IN ('dispatching','catchup_queued') AND ROW(NEW.outcome,NEW.error_code,NEW.error_reason,NEW.run_id)
         IS DISTINCT FROM ROW(OLD.outcome,OLD.error_code,OLD.error_reason,OLD.run_id)) THEN
    RAISE EXCEPTION 'run_schedule_attempt_immutable' USING ERRCODE='23514';
  END IF;
  IF NEW.schedule_id IS NULL AND NEW.outcome IN ('dispatching','catchup_queued') THEN
    NEW.outcome := 'launch_failed';
    NEW.error_reason := 'launch_source_changed';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER run_schedule_attempt_immutable BEFORE UPDATE ON run_schedule_attempts
FOR EACH ROW EXECUTE FUNCTION guard_run_schedule_attempt();
