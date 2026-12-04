-- db:migrate completes the copied pages in separate transactions before
-- entering this migration. A direct migrator can also initialize a fresh
-- database or apply the remaining pages under its own transaction.
DO $$
DECLARE finished boolean;
BEGIN
  LOOP
    SELECT complete INTO STRICT finished FROM backfill_stage_d_launch_requests(1000);
    EXIT WHEN finished;
  END LOOP;
END;
$$;
--> statement-breakpoint
ALTER TABLE task_launch_intents VALIDATE CONSTRAINT task_launch_intents_id_task_launch_requests_id_fk;
