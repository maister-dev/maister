CREATE TABLE "agent_memory_consultations" (
	"run_id" text NOT NULL,
	"operation_key" text NOT NULL,
	"item_ordinal" integer NOT NULL,
	"item_count" integer NOT NULL,
	"assignment_id" text NOT NULL,
	"assignment_epoch" integer NOT NULL,
	"incarnation_id" text NOT NULL,
	"turn_id" text NOT NULL,
	"prompt_command_id" text NOT NULL,
	"operation_kind" text NOT NULL,
	"vault_id" text NOT NULL,
	"note_id" text NOT NULL,
	"revision_id" text NOT NULL,
	"content_sha256" text NOT NULL,
	"returned_scope" text NOT NULL,
	"returned_sha256" text NOT NULL,
	"returned_bytes" integer NOT NULL,
	"result_sha256" text NOT NULL,
	"proof_sha256" text NOT NULL,
	"receipt_id" text NOT NULL,
	"delivered_at" timestamp with time zone NOT NULL,
	CONSTRAINT "agent_memory_consultations_run_id_operation_key_item_ordinal_pk" PRIMARY KEY("run_id","operation_key","item_ordinal"),
	CONSTRAINT "agent_memory_consultation_proof_uq" UNIQUE("run_id","proof_sha256","item_ordinal"),
	CONSTRAINT "agent_memory_consultation_shape" CHECK (
      "agent_memory_consultations"."operation_key" ~ '^[a-f0-9]{64}$' AND "agent_memory_consultations"."result_sha256" ~ '^[a-f0-9]{64}$'
      AND "agent_memory_consultations"."proof_sha256" ~ '^[a-f0-9]{64}$' AND "agent_memory_consultations"."content_sha256" ~ '^[a-f0-9]{64}$'
      AND "agent_memory_consultations"."returned_sha256" ~ '^[a-f0-9]{64}$' AND "agent_memory_consultations"."returned_bytes" >= 0
      AND "agent_memory_consultations"."assignment_epoch" > 0 AND "agent_memory_consultations"."item_ordinal" >= 0 AND "agent_memory_consultations"."item_ordinal" < "agent_memory_consultations"."item_count"
      AND "agent_memory_consultations"."item_count" BETWEEN 1 AND 100
      AND (("agent_memory_consultations"."operation_kind"='search' AND "agent_memory_consultations"."returned_scope"='snippet')
        OR ("agent_memory_consultations"."operation_kind"='view' AND "agent_memory_consultations"."item_count"=1 AND "agent_memory_consultations"."returned_scope" IN ('note','excerpt')))
    )
);
--> statement-breakpoint
ALTER TABLE "agent_memory_consultations" ADD CONSTRAINT "agent_memory_consultations_run_id_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."runs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_memory_consultations" ADD CONSTRAINT "agent_memory_consultation_revision_fk" FOREIGN KEY ("vault_id","note_id","revision_id") REFERENCES "public"."agent_memory_revisions"("vault_id","note_id","id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
-- The delivery witness survives event compaction. New rows require a live
-- accepted event and the exact agent prompt, session and retained revision.
CREATE FUNCTION guard_agent_memory_consultation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' AND NOT EXISTS (SELECT 1 FROM runs WHERE id = OLD.run_id) THEN
    RETURN OLD;
  END IF;
  IF TG_OP <> 'INSERT' THEN
    RAISE EXCEPTION 'Memory consultation witnesses are immutable'
      USING ERRCODE='23514', CONSTRAINT='agent_memory_consultation_immutable';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM execution_events e
    JOIN agent_turns t ON t.run_id = e.run_id AND t.id = NEW.turn_id
      AND t.execution_assignment_id = e.execution_assignment_id
      AND t.assignment_epoch = e.assignment_epoch
    JOIN run_session_incarnations i ON i.id = t.incarnation_id AND i.run_session_id = t.run_session_id
      AND i.run_id = e.run_id AND i.execution_assignment_id = e.execution_assignment_id
      AND i.assignment_epoch = e.assignment_epoch AND i.execution_host_id = e.execution_host_id
      AND i.host_session_id = e.host_session_id
      AND (e.run_session_incarnation_id IS NULL OR e.run_session_incarnation_id = i.id)
    JOIN execution_commands c ON c.id = t.command_id AND c.kind = 'session.prompt'
      AND c.run_id = e.run_id AND c.execution_host_id = e.execution_host_id
      AND c.target_session_id = e.host_session_id AND c.execution_assignment_id = e.execution_assignment_id
      AND c.assignment_epoch = e.assignment_epoch AND c.owner_kind = 'agent_turn'
    JOIN runs r ON r.id = e.run_id AND r.agent_conversation_id IS NULL AND r.run_kind = 'agent'
    JOIN agent_memory_vaults v ON v.project_id = r.project_id AND v.agent_id = r.source_agent_id
    JOIN agent_memory_revisions rev ON rev.vault_id = v.id
    WHERE e.id = NEW.receipt_id AND e.run_id = NEW.run_id AND e.source = 'host'
      AND e.event_type = 'session.update' AND e.ingest_disposition = 'accepted' AND e.run_sequence IS NOT NULL
      AND e.occurred_at = NEW.delivered_at AND e.execution_assignment_id = NEW.assignment_id
      AND e.assignment_epoch = NEW.assignment_epoch AND i.id = NEW.incarnation_id
      AND c.id = NEW.prompt_command_id AND e.payload->>'sourceCommandId' = c.id
      AND rev.vault_id = NEW.vault_id AND rev.note_id = NEW.note_id
      AND rev.id = NEW.revision_id AND rev.content_sha256 = NEW.content_sha256
  ) THEN
    RAISE EXCEPTION 'Memory consultation does not match the accepted execution event'
      USING ERRCODE='23514', CONSTRAINT='agent_memory_consultation_binding';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER agent_memory_consultation_guard BEFORE INSERT OR UPDATE OR DELETE
  ON agent_memory_consultations FOR EACH ROW EXECUTE FUNCTION guard_agent_memory_consultation();
--> statement-breakpoint
CREATE FUNCTION check_agent_memory_consultation_set() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM runs WHERE id = NEW.run_id) AND NOT EXISTS (
    SELECT 1 FROM agent_memory_consultations first_item
    WHERE first_item.run_id = NEW.run_id AND first_item.operation_key = NEW.operation_key
      AND first_item.item_ordinal = 0 AND first_item.item_count = NEW.item_count
      AND first_item.receipt_id = NEW.receipt_id AND first_item.result_sha256 = NEW.result_sha256
      AND first_item.proof_sha256 = NEW.proof_sha256 AND first_item.operation_kind = NEW.operation_kind
      AND first_item.prompt_command_id = NEW.prompt_command_id
      AND (NEW.item_ordinal <> 0 OR NEW.item_count = (
        SELECT count(*) FROM agent_memory_consultations item
        WHERE item.run_id = NEW.run_id AND item.operation_key = NEW.operation_key
      ))
  ) THEN
    RAISE EXCEPTION 'Memory consultation requires one complete ordered result'
      USING ERRCODE='23514', CONSTRAINT='agent_memory_consultation_whole_set';
  END IF;
  RETURN NULL;
END
$$;
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER agent_memory_consultation_whole_set AFTER INSERT
  ON agent_memory_consultations DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
  EXECUTE FUNCTION check_agent_memory_consultation_set();
