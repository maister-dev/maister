CREATE TABLE "scratch_turn_input_bytes" (
	"item_id" text PRIMARY KEY NOT NULL,
	"run_id" text NOT NULL,
	"bytes" "bytea" NOT NULL,
	"sha256" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "scratch_turn_input_bytes_limit_check" CHECK (octet_length("scratch_turn_input_bytes"."bytes") <= 26214400 AND "scratch_turn_input_bytes"."sha256" ~ '^[a-f0-9]{64}$')
);
--> statement-breakpoint
CREATE TABLE "scratch_turn_input_captures" (
	"id" text PRIMARY KEY NOT NULL,
	"run_id" text NOT NULL,
	"message_id" text,
	"turn_scope_key" text NOT NULL,
	"request_id" uuid,
	"request_digest" text,
	"actor_user_id" text NOT NULL,
	"capture_version" integer DEFAULT 1 NOT NULL,
	"execution_assignment_id" text,
	"assignment_epoch" integer,
	"workspace_id" text,
	"workspace_handle" text,
	"workspace_generation" integer,
	"manifest_digest" text NOT NULL,
	"state" text DEFAULT 'staged' NOT NULL,
	"lease_token" uuid,
	"lease_expires_at" timestamp with time zone,
	"attempt_count" integer DEFAULT 0 NOT NULL,
	"next_attempt_at" timestamp with time zone,
	"deadline_at" timestamp with time zone NOT NULL,
	"last_error_code" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "scratch_turn_input_captures_run_scope_uq" UNIQUE("run_id","turn_scope_key"),
	CONSTRAINT "scratch_turn_input_captures_state_check" CHECK ("scratch_turn_input_captures"."state" IN ('staged', 'publishing', 'published', 'abandoned', 'blocked')),
	CONSTRAINT "scratch_turn_input_captures_digest_check" CHECK ("scratch_turn_input_captures"."manifest_digest" ~ '^[a-f0-9]{64}$'
        AND ("scratch_turn_input_captures"."request_id" IS NULL) = ("scratch_turn_input_captures"."request_digest" IS NULL)
        AND ("scratch_turn_input_captures"."request_digest" IS NULL OR "scratch_turn_input_captures"."request_digest" ~ '^[a-f0-9]{64}$'))
);
--> statement-breakpoint
CREATE TABLE "scratch_turn_input_items" (
	"id" text PRIMARY KEY NOT NULL,
	"capture_id" text NOT NULL,
	"run_id" text NOT NULL,
	"ordinal" integer NOT NULL,
	"kind" text NOT NULL,
	"label" text,
	"value" text NOT NULL,
	"file_name" text,
	"mime_type" text,
	"byte_size" integer,
	"sha256" text,
	"source_provenance" jsonb,
	"runtime_object_id" text,
	"runtime_object_generation" integer,
	"publication_state" text DEFAULT 'pending' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "scratch_turn_input_items_capture_ordinal_uq" UNIQUE("capture_id","ordinal"),
	CONSTRAINT "scratch_turn_input_items_ordinal_check" CHECK ("scratch_turn_input_items"."ordinal" >= 0 AND "scratch_turn_input_items"."ordinal" <= 29),
	CONSTRAINT "scratch_turn_input_items_byte_size_check" CHECK ("scratch_turn_input_items"."byte_size" IS NULL OR ("scratch_turn_input_items"."byte_size" >= 0 AND "scratch_turn_input_items"."byte_size" <= 26214400)),
	CONSTRAINT "scratch_turn_input_items_pub_state_check" CHECK ("scratch_turn_input_items"."publication_state" IN ('pending', 'reserved', 'uploaded', 'verified', 'failed'))
);
--> statement-breakpoint
ALTER TABLE "scratch_attachments" ADD COLUMN "ordinal" integer;--> statement-breakpoint
ALTER TABLE "scratch_attachments" ADD COLUMN "runtime_object_id" text;--> statement-breakpoint
ALTER TABLE "scratch_runs" ADD COLUMN "launch_request_id" uuid;--> statement-breakpoint
ALTER TABLE "scratch_runs" ADD COLUMN "launch_request_digest" text;--> statement-breakpoint
ALTER TABLE "scratch_runs" ADD COLUMN "pre_create_stage" text;--> statement-breakpoint
ALTER TABLE "scratch_runs" ADD COLUMN "pre_create_lease_token" uuid;--> statement-breakpoint
ALTER TABLE "scratch_runs" ADD COLUMN "pre_create_lease_expires_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "scratch_runs" ADD COLUMN "pre_create_attempts" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "scratch_runs" ADD COLUMN "pre_create_next_attempt_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "scratch_runs" ADD COLUMN "pre_create_deadline_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "scratch_runs" ADD COLUMN "pre_create_intent" jsonb;--> statement-breakpoint
ALTER TABLE "scratch_turn_input_bytes" ADD CONSTRAINT "scratch_turn_input_bytes_item_id_scratch_turn_input_items_id_fk" FOREIGN KEY ("item_id") REFERENCES "public"."scratch_turn_input_items"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "scratch_turn_input_bytes" ADD CONSTRAINT "scratch_turn_input_bytes_run_id_scratch_runs_run_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."scratch_runs"("run_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "scratch_turn_input_captures" ADD CONSTRAINT "scratch_turn_input_captures_run_id_scratch_runs_run_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."scratch_runs"("run_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "scratch_turn_input_captures" ADD CONSTRAINT "scratch_turn_input_captures_message_id_run_messages_id_fk" FOREIGN KEY ("message_id") REFERENCES "public"."run_messages"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "scratch_turn_input_captures" ADD CONSTRAINT "scratch_turn_input_captures_actor_user_id_users_id_fk" FOREIGN KEY ("actor_user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "scratch_turn_input_captures" ADD CONSTRAINT "scratch_turn_input_captures_execution_assignment_id_execution_assignments_id_fk" FOREIGN KEY ("execution_assignment_id") REFERENCES "public"."execution_assignments"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "scratch_turn_input_captures" ADD CONSTRAINT "scratch_turn_input_captures_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "scratch_turn_input_items" ADD CONSTRAINT "scratch_turn_input_items_capture_id_scratch_turn_input_captures_id_fk" FOREIGN KEY ("capture_id") REFERENCES "public"."scratch_turn_input_captures"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "scratch_turn_input_items" ADD CONSTRAINT "scratch_turn_input_items_run_id_scratch_runs_run_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."scratch_runs"("run_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "scratch_turn_input_items" ADD CONSTRAINT "scratch_turn_input_items_runtime_object_id_execution_runtime_objects_id_fk" FOREIGN KEY ("runtime_object_id") REFERENCES "public"."execution_runtime_objects"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "scratch_turn_input_captures_request_uq" ON "scratch_turn_input_captures" USING btree ("run_id","actor_user_id","request_id") WHERE "scratch_turn_input_captures"."request_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "scratch_turn_input_captures_due_idx" ON "scratch_turn_input_captures" USING btree ("next_attempt_at","id") WHERE "scratch_turn_input_captures"."state" IN ('staged', 'publishing');--> statement-breakpoint
CREATE INDEX "scratch_turn_input_items_runtime_object_idx" ON "scratch_turn_input_items" USING btree ("runtime_object_id") WHERE "scratch_turn_input_items"."runtime_object_id" IS NOT NULL;--> statement-breakpoint
ALTER TABLE "scratch_attachments" ADD CONSTRAINT "scratch_attachments_runtime_object_id_execution_runtime_objects_id_fk" FOREIGN KEY ("runtime_object_id") REFERENCES "public"."execution_runtime_objects"("id") ON DELETE set null ON UPDATE no action NOT VALID;--> statement-breakpoint
ALTER TABLE "scratch_attachments" VALIDATE CONSTRAINT "scratch_attachments_runtime_object_id_execution_runtime_objects_id_fk";--> statement-breakpoint
CREATE INDEX "scratch_attachments_runtime_object_idx" ON "scratch_attachments" USING btree ("runtime_object_id") WHERE "scratch_attachments"."runtime_object_id" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "scratch_attachments_message_ordinal_uq" ON "scratch_attachments" USING btree ("run_id","message_id","ordinal") WHERE "scratch_attachments"."message_id" IS NOT NULL AND "scratch_attachments"."ordinal" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "scratch_attachments_launch_ordinal_uq" ON "scratch_attachments" USING btree ("run_id","ordinal") WHERE "scratch_attachments"."message_id" IS NULL AND "scratch_attachments"."ordinal" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "scratch_runs_launch_request_id_uq" ON "scratch_runs" USING btree ("project_id","created_by_user_id","launch_request_id") WHERE "scratch_runs"."launch_request_id" IS NOT NULL AND "scratch_runs"."project_id" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "scratch_runs_launch_request_local_pkg_uq" ON "scratch_runs" USING btree ("local_package_id","created_by_user_id","launch_request_id") WHERE "scratch_runs"."launch_request_id" IS NOT NULL AND "scratch_runs"."local_package_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "scratch_runs_pre_create_due_idx" ON "scratch_runs" USING btree ("pre_create_next_attempt_at","run_id") WHERE "scratch_runs"."pre_create_stage" IN ('pending_workspace', 'pending_inputs', 'ready_for_create', 'claimed_for_create');--> statement-breakpoint
ALTER TABLE "scratch_attachments" ADD CONSTRAINT "scratch_attachments_ordinal_check" CHECK ("scratch_attachments"."ordinal" IS NULL OR "scratch_attachments"."ordinal" >= 0) NOT VALID;--> statement-breakpoint
ALTER TABLE "scratch_attachments" VALIDATE CONSTRAINT "scratch_attachments_ordinal_check";--> statement-breakpoint
ALTER TABLE "scratch_runs" ADD CONSTRAINT "scratch_runs_launch_request_id_check" CHECK (("scratch_runs"."launch_request_id" IS NULL) = ("scratch_runs"."launch_request_digest" IS NULL)
        AND ("scratch_runs"."launch_request_digest" IS NULL OR "scratch_runs"."launch_request_digest" ~ '^[a-f0-9]{64}$')
        AND NOT ("scratch_runs"."launch_key" IS NOT NULL AND "scratch_runs"."launch_request_id" IS NOT NULL)) NOT VALID;--> statement-breakpoint
ALTER TABLE "scratch_runs" VALIDATE CONSTRAINT "scratch_runs_launch_request_id_check";--> statement-breakpoint
ALTER TABLE "scratch_runs" ADD CONSTRAINT "scratch_runs_pre_create_stage_check" CHECK ("scratch_runs"."pre_create_stage" IS NULL OR "scratch_runs"."pre_create_stage" IN ('pending_workspace', 'pending_inputs', 'ready_for_create', 'claimed_for_create', 'create_issued', 'blocked')) NOT VALID;--> statement-breakpoint
ALTER TABLE "scratch_runs" VALIDATE CONSTRAINT "scratch_runs_pre_create_stage_check";--> statement-breakpoint
ALTER TABLE "scratch_runs" ADD CONSTRAINT "scratch_runs_pre_create_intent_check" CHECK ("scratch_runs"."pre_create_intent" IS NULL OR coalesce((
        jsonb_typeof("scratch_runs"."pre_create_intent") = 'object'
        AND "scratch_runs"."pre_create_intent"->'version' = '1'::jsonb
        AND octet_length("scratch_runs"."pre_create_intent"::text) <= 4194304
      ), false)) NOT VALID;--> statement-breakpoint
ALTER TABLE "scratch_runs" VALIDATE CONSTRAINT "scratch_runs_pre_create_intent_check";--> statement-breakpoint
CREATE OR REPLACE FUNCTION guard_addressed_stop_owner() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.addressed_stop_requested_at IS NOT NULL THEN
      RAISE EXCEPTION 'An assignment must exist before Stop can claim it'
        USING ERRCODE = '23514', CONSTRAINT = 'addressed_stop_workspace_owner_required';
    END IF;
    RETURN NEW;
  END IF;
  IF OLD.addressed_stop_requested_at IS NOT NULL THEN
    IF NEW.addressed_stop_requested_at IS DISTINCT FROM OLD.addressed_stop_requested_at
       OR NEW.addressed_stop_requested_by IS DISTINCT FROM OLD.addressed_stop_requested_by THEN
      RAISE EXCEPTION 'Addressed Stop identity is immutable'
        USING ERRCODE = '23514', CONSTRAINT = 'addressed_stop_immutable';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.addressed_stop_requested_at IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM runs run JOIN workspaces workspace ON workspace.run_id = run.id
    JOIN execution_assignments preparation ON preparation.id=workspace.preparation_assignment_id
    WHERE run.id = NEW.run_id AND run.project_id IS NOT NULL AND run.run_kind IN ('flow', 'scratch')
      AND run.status IN ('Pending', 'Running', 'NeedsInput', 'NeedsInputIdle', 'WaitingOnChildren',
        'Waiting', 'HumanWorking', 'Review', 'Crashed') AND run.execution_assignment_id = NEW.id
      AND NEW.state = 'active' AND workspace.ownership_kind = 'host_owned' AND workspace.removed_at IS NULL
      AND workspace.execution_host_id = NEW.execution_host_id
      AND preparation.run_id = NEW.run_id AND preparation.execution_host_id = NEW.execution_host_id
      AND ((NEW.execution_workspace_id IS NULL AND preparation.id = NEW.id
        AND workspace.execution_workspace_id IS NULL AND run.status='Pending')
        OR (NEW.execution_workspace_id IS NOT NULL
          AND workspace.execution_workspace_id = NEW.execution_workspace_id
          AND preparation.execution_workspace_id = NEW.execution_workspace_id))
  ) THEN
    RAISE EXCEPTION 'Addressed Stop requires the current Flow or Scratch workspace owner'
      USING ERRCODE = '23514', CONSTRAINT = 'addressed_stop_workspace_owner_required';
  END IF;
  RETURN NEW;
END $$;--> statement-breakpoint
CREATE OR REPLACE FUNCTION guard_addressed_stop_before_execution() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE stop_requested boolean;
DECLARE ancestor_stopped boolean;
BEGIN
  IF NEW.kind NOT IN ('workspace.prepare', 'workspace.materialize', 'workspace.run',
    'session.create', 'session.prompt', 'session.input', 'session.steer',
    'runtime_object.reserve', 'runtime_object.upload') THEN
    RETURN NEW;
  END IF;
  SELECT addressed_stop_requested_at IS NOT NULL INTO stop_requested
  FROM execution_assignments WHERE id = NEW.execution_assignment_id FOR SHARE;
  WITH RECURSIVE ancestors AS (
      SELECT parent.id,parent.parent_run_id,parent.execution_assignment_id FROM runs child
      JOIN runs parent ON parent.id=child.parent_run_id WHERE child.id=NEW.run_id
      UNION
      SELECT parent.id,parent.parent_run_id,parent.execution_assignment_id
      FROM runs parent JOIN ancestors child ON parent.id=child.parent_run_id
    )
  SELECT bool_or(requested) INTO ancestor_stopped FROM (
    SELECT owner.addressed_stop_requested_at IS NOT NULL AS requested
    FROM ancestors JOIN execution_assignments owner ON owner.id=ancestors.execution_assignment_id
    ORDER BY owner.id FOR SHARE OF owner
  ) locked;
  IF stop_requested OR ancestor_stopped THEN
    RAISE EXCEPTION 'Addressed Stop holds the execution assignment or an ancestor'
      USING ERRCODE = '23514', CONSTRAINT = 'addressed_stop_pending';
  END IF;
  RETURN NEW;
END $$;
