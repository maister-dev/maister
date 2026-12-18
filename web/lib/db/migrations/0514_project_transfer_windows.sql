CREATE TABLE "project_transfer_objects" (
	"id" uuid PRIMARY KEY NOT NULL,
	"project_id" text,
	"registration_intent_id" text,
	"operation_id" uuid,
	"execution_host_id" text NOT NULL,
	"host_store_id" text NOT NULL,
	"direction" text NOT NULL,
	"authority_digest" text NOT NULL,
	"request_digest" text NOT NULL,
	"sha256" text NOT NULL,
	"byte_length" bigint NOT NULL,
	"sealed_at" timestamp with time zone,
	"expires_at" timestamp with time zone NOT NULL,
	CONSTRAINT "project_transfer_objects_shape" CHECK (("project_transfer_objects"."direction" IN ('toHost','fromHost'))
      AND ("project_transfer_objects"."authority_digest" ~ '^[a-f0-9]{64}$')
      AND ("project_transfer_objects"."request_digest" ~ '^[a-f0-9]{64}$')
      AND ("project_transfer_objects"."sha256" ~ '^[a-f0-9]{64}$')
      AND ("project_transfer_objects"."byte_length" BETWEEN 0 AND 9007199254740991)
      AND (num_nonnulls("project_transfer_objects"."project_id","project_transfer_objects"."registration_intent_id")=1)
      AND ("project_transfer_objects"."registration_intent_id" IS NULL OR "project_transfer_objects"."operation_id" IS NOT NULL))
);
--> statement-breakpoint
CREATE TABLE "project_transfer_windows" (
	"ticket_id" uuid PRIMARY KEY NOT NULL,
	"object_id" uuid NOT NULL,
	"session_id" text NOT NULL,
	"generation" bigint NOT NULL,
	"correlation_id" uuid NOT NULL,
	"start_byte" bigint NOT NULL,
	"byte_length" integer NOT NULL,
	"sha256" text NOT NULL,
	"body" "bytea",
	"expires_at" timestamp with time zone NOT NULL,
	"consumed_at" timestamp with time zone,
	CONSTRAINT "project_transfer_windows_object_id_start_byte_unique" UNIQUE("object_id","start_byte"),
	CONSTRAINT "project_transfer_windows_shape" CHECK (("project_transfer_windows"."generation">0)
      AND ("project_transfer_windows"."start_byte">=0)
      AND ("project_transfer_windows"."byte_length" BETWEEN 1 AND 8388608)
      AND ("project_transfer_windows"."sha256" ~ '^[a-f0-9]{64}$')
      AND ("project_transfer_windows"."body" IS NULL OR octet_length("project_transfer_windows"."body")="project_transfer_windows"."byte_length"))
);
--> statement-breakpoint
ALTER TABLE "project_transfer_objects" ADD CONSTRAINT "project_transfer_objects_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_transfer_objects" ADD CONSTRAINT "project_transfer_objects_registration_intent_id_project_registration_intents_id_fk" FOREIGN KEY ("registration_intent_id") REFERENCES "public"."project_registration_intents"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_transfer_objects" ADD CONSTRAINT "project_transfer_objects_operation_id_project_host_operations_id_fk" FOREIGN KEY ("operation_id") REFERENCES "public"."project_host_operations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_transfer_objects" ADD CONSTRAINT "project_transfer_objects_execution_host_id_execution_hosts_id_fk" FOREIGN KEY ("execution_host_id") REFERENCES "public"."execution_hosts"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_transfer_windows" ADD CONSTRAINT "project_transfer_windows_object_id_project_transfer_objects_id_fk" FOREIGN KEY ("object_id") REFERENCES "public"."project_transfer_objects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "project_transfer_operation" ON "project_transfer_objects" USING btree ("operation_id") WHERE "project_transfer_objects"."operation_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "project_transfer_expiry" ON "project_transfer_objects" USING btree ("expires_at");
--> statement-breakpoint
CREATE TRIGGER check_project_transfer_objects_writer BEFORE INSERT OR UPDATE OR DELETE ON project_transfer_objects
  FOR EACH ROW EXECUTE FUNCTION require_remote_project_writer('operation');
--> statement-breakpoint
CREATE TRIGGER check_project_transfer_windows_writer BEFORE INSERT OR UPDATE OR DELETE ON project_transfer_windows
  FOR EACH ROW EXECUTE FUNCTION require_remote_project_writer('operation');
--> statement-breakpoint
CREATE FUNCTION public.guard_project_transfer_owner() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='UPDATE' AND ((to_jsonb(OLD)-'sealed_at') IS DISTINCT FROM (to_jsonb(NEW)-'sealed_at')
      OR (OLD.sealed_at IS NOT NULL AND OLD.sealed_at IS DISTINCT FROM NEW.sealed_at)) THEN
    RAISE EXCEPTION USING ERRCODE='23514', MESSAGE='Project transfer scope is immutable';
  END IF;
  IF TG_OP='DELETE' THEN
    IF EXISTS (SELECT FROM project_host_operations op WHERE op.id=OLD.operation_id
        AND op.applied_at IS NULL AND op.state<>'cancelled' FOR SHARE)
       OR EXISTS (SELECT FROM project_registration_intents i WHERE i.id=OLD.registration_intent_id
        AND i.state='reviewed' AND i.manifest_digest=OLD.sha256 FOR SHARE) THEN
      RAISE EXCEPTION USING ERRCODE='23514', MESSAGE='Project transfer still held by its owner';
    END IF;
    RETURN OLD;
  END IF;
  IF NEW.operation_id IS NOT NULL AND NOT EXISTS (
      SELECT FROM project_host_operations op WHERE op.id=NEW.operation_id
        AND op.project_id IS NOT DISTINCT FROM NEW.project_id
        AND op.registration_intent_id IS NOT DISTINCT FROM NEW.registration_intent_id
        AND op.execution_host_id=NEW.execution_host_id AND op.host_store_id=NEW.host_store_id
        AND op.request_digest=NEW.request_digest AND op.request_payload->>'authorityDigest'=NEW.authority_digest
        AND op.applied_at IS NULL AND op.state<>'cancelled' FOR SHARE) THEN
    RAISE EXCEPTION USING ERRCODE='23514', MESSAGE='Project transfer requires matching operation authority';
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER project_transfer_owner BEFORE INSERT OR UPDATE OR DELETE ON project_transfer_objects
  FOR EACH ROW EXECUTE FUNCTION guard_project_transfer_owner();
--> statement-breakpoint
CREATE FUNCTION public.guard_project_window() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE owner project_transfer_objects;
BEGIN
  IF TG_OP='DELETE' THEN
    IF OLD.consumed_at IS NOT NULL AND EXISTS (
      SELECT FROM project_transfer_objects WHERE id=OLD.object_id FOR SHARE) THEN
      RAISE EXCEPTION USING ERRCODE='23514', MESSAGE='Consumed project window belongs to its sealed object';
    END IF;
    RETURN OLD;
  END IF;
  SELECT * INTO STRICT owner FROM project_transfer_objects WHERE id=NEW.object_id FOR UPDATE;
  IF owner.sealed_at IS NOT NULL OR NEW.expires_at>owner.expires_at
    OR NEW.start_byte>owner.byte_length-NEW.byte_length
    OR (NEW.body IS NOT NULL AND encode(sha256(NEW.body),'hex')<>NEW.sha256)
    OR (NEW.body IS NULL AND (owner.direction='toHost' OR NEW.consumed_at IS NOT NULL))
    OR (TG_OP='INSERT' AND (NEW.consumed_at IS NOT NULL OR (owner.direction='fromHost' AND NEW.body IS NOT NULL)))
    OR (TG_OP='UPDATE' AND (OLD.consumed_at IS NOT NULL OR
        (NEW.ticket_id,NEW.object_id,NEW.session_id,NEW.generation,NEW.correlation_id,
         NEW.start_byte,NEW.byte_length,NEW.sha256,NEW.expires_at) IS DISTINCT FROM
        (OLD.ticket_id,OLD.object_id,OLD.session_id,OLD.generation,OLD.correlation_id,
         OLD.start_byte,OLD.byte_length,OLD.sha256,OLD.expires_at)
        OR NEW.consumed_at IS NULL)) THEN
    RAISE EXCEPTION USING ERRCODE='23514', MESSAGE='Invalid project transfer window';
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER project_transfer_window BEFORE INSERT OR UPDATE OR DELETE ON project_transfer_windows
  FOR EACH ROW EXECUTE FUNCTION guard_project_window();
--> statement-breakpoint
CREATE FUNCTION public.guard_project_operation_settlement() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='DELETE' THEN
    IF (OLD.retired_at IS NULL AND OLD.state<>'cancelled')
       OR OLD.deadline_at>=clock_timestamp()
       OR (OLD.project_id IS NOT NULL AND EXISTS (
         SELECT FROM projects WHERE id=OLD.project_id AND archived_at IS NULL FOR SHARE)) THEN
      RAISE EXCEPTION USING ERRCODE='23514', MESSAGE='Project operation still required for settlement or replay';
    END IF;
    RETURN OLD;
  END IF;
  IF (NEW.state='delivering' AND OLD.state NOT IN ('queued','delivering'))
     OR (OLD.state='queued' AND NEW.state NOT IN ('queued','delivering','cancelled'))
     OR (NEW.attempts<>OLD.attempts AND (OLD.state<>'queued' OR NEW.state<>'delivering'))
     OR (NEW.state='delivering' AND OLD.state='queued' AND
       (NEW.attempts<>OLD.attempts+1 OR NEW.deadline_at<=clock_timestamp()))
     OR (OLD.completed_at IS NOT NULL AND OLD.receipt_ref IS DISTINCT FROM NEW.receipt_ref)
     OR (NEW.applied_at IS NOT NULL AND (NEW.state NOT IN ('succeeded','failed') OR NEW.receipt_digest IS NULL))
     OR (NEW.state='failed' AND NEW.applied_at IS NULL) THEN
    RAISE EXCEPTION USING ERRCODE='23514', MESSAGE='Invalid project operation settlement transition';
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER project_operation_settlement BEFORE UPDATE OR DELETE ON project_host_operations
  FOR EACH ROW EXECUTE FUNCTION guard_project_operation_settlement();
