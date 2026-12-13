CREATE TABLE "task_launch_source_waits" (
	"request_id" text PRIMARY KEY NOT NULL,
	"detail" text NOT NULL,
	"observed_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
ALTER TABLE "task_launch_source_waits" ADD CONSTRAINT "task_launch_source_waits_request_id_task_launch_requests_id_fk" FOREIGN KEY ("request_id") REFERENCES "public"."task_launch_requests"("id") ON DELETE cascade ON UPDATE no action;