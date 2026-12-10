CREATE TABLE "scratch_checkpoint_message_versions" (
	"run_id" text NOT NULL,
	"ordinal" integer NOT NULL,
	"message_id" text NOT NULL,
	"role" text NOT NULL,
	"content" text NOT NULL,
	"sequence" integer NOT NULL,
	"first_ordinal" integer NOT NULL,
	"first_in_turn" boolean NOT NULL,
	"message_created_at" timestamp with time zone NOT NULL,
	CONSTRAINT "scratch_checkpoint_message_versions_pk" PRIMARY KEY("run_id","message_id","ordinal")
);
--> statement-breakpoint
CREATE TABLE "scratch_turn_checkpoints" (
	"run_id" text NOT NULL,
	"source_message_id" text NOT NULL,
	"ordinal" integer NOT NULL,
	"checkpoint_commit" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "scratch_turn_checkpoints_pk" PRIMARY KEY("run_id","source_message_id"),
	CONSTRAINT "scratch_turn_checkpoints_run_ordinal_uq" UNIQUE("run_id","ordinal"),
	CONSTRAINT "scratch_turn_checkpoints_shape" CHECK ("scratch_turn_checkpoints"."ordinal" >= 1 AND "scratch_turn_checkpoints"."checkpoint_commit" ~ '^([a-f0-9]{40}|[a-f0-9]{64})$')
);
--> statement-breakpoint
ALTER TABLE "scratch_runs" ADD COLUMN "branch_source_run_id" text;--> statement-breakpoint
ALTER TABLE "scratch_runs" ADD COLUMN "branch_source_message_id" text;--> statement-breakpoint
ALTER TABLE "scratch_checkpoint_message_versions" ADD CONSTRAINT "scratch_checkpoint_message_versions_checkpoint_fk" FOREIGN KEY ("run_id","ordinal") REFERENCES "public"."scratch_turn_checkpoints"("run_id","ordinal") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "scratch_turn_checkpoints" ADD CONSTRAINT "scratch_turn_checkpoints_run_id_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."runs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "scratch_turn_checkpoints" ADD CONSTRAINT "scratch_turn_checkpoints_source_message_id_run_messages_id_fk" FOREIGN KEY ("source_message_id") REFERENCES "public"."run_messages"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "scratch_runs" ADD CONSTRAINT "scratch_runs_branch_source_fk" FOREIGN KEY ("branch_source_run_id","branch_source_message_id") REFERENCES "public"."scratch_turn_checkpoints"("run_id","source_message_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "scratch_runs_branch_source_idx" ON "scratch_runs" USING btree ("branch_source_run_id","branch_source_message_id") WHERE "scratch_runs"."branch_source_run_id" IS NOT NULL;--> statement-breakpoint
ALTER TABLE "scratch_runs" ADD CONSTRAINT "scratch_runs_branch_source_pair" CHECK (("scratch_runs"."branch_source_run_id" IS NULL) = ("scratch_runs"."branch_source_message_id" IS NULL) AND "scratch_runs"."run_id" IS DISTINCT FROM "scratch_runs"."branch_source_run_id");
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.lock_project_automation_scratch_audience(source_run_id text, source_project_id text)
 RETURNS boolean
 LANGUAGE sql
AS $function$
  WITH RECURSIVE lineage(id) AS (
    SELECT source_run_id
    UNION
    SELECT s.branch_source_run_id FROM lineage
    JOIN scratch_runs s ON s.run_id = lineage.id
    WHERE s.branch_source_run_id IS NOT NULL
  ), locked AS (
    SELECT s.run_id, s.project_id, s.visibility FROM scratch_runs s
    JOIN lineage ON lineage.id = s.run_id
    ORDER BY s.run_id FOR SHARE OF s
  )
  SELECT bool_and((locked.project_id = source_project_id AND locked.visibility = 'project') IS TRUE)
  FROM lineage LEFT JOIN locked ON locked.run_id = lineage.id
$function$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.capture_project_automation_audience()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
BEGIN
  IF NEW.project_id IS NOT NULL AND NEW.run_id IS NOT NULL AND EXISTS (
    SELECT 1 FROM runs WHERE id = NEW.run_id AND run_kind = 'scratch'
    FOR KEY SHARE
  ) THEN
    NEW.payload := NEW.payload || jsonb_build_object(
      '_maisterProjectAutomationRestricted', NOT lock_project_automation_scratch_audience(NEW.run_id, NEW.project_id)
    );
  END IF;
  RETURN NEW;
END;
$function$;
