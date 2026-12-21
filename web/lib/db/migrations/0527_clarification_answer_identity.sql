SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
ALTER TABLE "task_clarifications" ADD COLUMN "answered_via_operation_id" text;--> statement-breakpoint
ALTER TABLE "task_clarifications" ADD CONSTRAINT "task_clarifications_answered_via_operation_id_unique" UNIQUE("answered_via_operation_id");