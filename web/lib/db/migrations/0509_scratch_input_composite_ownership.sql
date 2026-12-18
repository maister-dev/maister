ALTER TABLE "run_messages" ADD CONSTRAINT "run_messages_id_run_uq" UNIQUE("id","run_id");--> statement-breakpoint
ALTER TABLE "scratch_turn_input_captures" ADD CONSTRAINT "scratch_turn_input_captures_id_run_uq" UNIQUE("id","run_id");--> statement-breakpoint
ALTER TABLE "scratch_turn_input_items" ADD CONSTRAINT "scratch_turn_input_items_id_run_uq" UNIQUE("id","run_id");--> statement-breakpoint
ALTER TABLE "scratch_attachments" ADD CONSTRAINT "scratch_attachments_message_run_fk" FOREIGN KEY ("message_id","run_id") REFERENCES "public"."run_messages"("id","run_id") ON DELETE cascade ON UPDATE no action NOT VALID;--> statement-breakpoint
ALTER TABLE "scratch_attachments" VALIDATE CONSTRAINT "scratch_attachments_message_run_fk";--> statement-breakpoint
ALTER TABLE "scratch_turn_input_captures" ADD CONSTRAINT "scratch_turn_input_captures_message_run_fk" FOREIGN KEY ("message_id","run_id") REFERENCES "public"."run_messages"("id","run_id") ON DELETE cascade ON UPDATE no action NOT VALID;--> statement-breakpoint
ALTER TABLE "scratch_turn_input_captures" VALIDATE CONSTRAINT "scratch_turn_input_captures_message_run_fk";--> statement-breakpoint
ALTER TABLE "scratch_turn_input_items" ADD CONSTRAINT "scratch_turn_input_items_capture_run_fk" FOREIGN KEY ("capture_id","run_id") REFERENCES "public"."scratch_turn_input_captures"("id","run_id") ON DELETE cascade ON UPDATE no action NOT VALID;--> statement-breakpoint
ALTER TABLE "scratch_turn_input_items" VALIDATE CONSTRAINT "scratch_turn_input_items_capture_run_fk";--> statement-breakpoint
ALTER TABLE "scratch_turn_input_bytes" ADD CONSTRAINT "scratch_turn_input_bytes_item_run_fk" FOREIGN KEY ("item_id","run_id") REFERENCES "public"."scratch_turn_input_items"("id","run_id") ON DELETE cascade ON UPDATE no action NOT VALID;--> statement-breakpoint
ALTER TABLE "scratch_turn_input_bytes" VALIDATE CONSTRAINT "scratch_turn_input_bytes_item_run_fk";--> statement-breakpoint
CREATE OR REPLACE FUNCTION guard_scratch_input_run_ownership() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_TABLE_NAME = 'scratch_turn_input_captures' THEN
    IF NEW.execution_assignment_id IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM execution_assignments ea
      WHERE ea.id = NEW.execution_assignment_id AND ea.run_id = NEW.run_id
    ) THEN
      RAISE EXCEPTION 'Scratch turn input capture assignment must belong to the same Run'
        USING ERRCODE = '23514', CONSTRAINT = 'scratch_turn_input_captures_assignment_run_check';
    END IF;
    IF NEW.workspace_id IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM workspaces w
      WHERE w.id = NEW.workspace_id AND w.run_id = NEW.run_id
    ) THEN
      RAISE EXCEPTION 'Scratch turn input capture workspace must belong to the same Run'
        USING ERRCODE = '23514', CONSTRAINT = 'scratch_turn_input_captures_workspace_run_check';
    END IF;
    RETURN NEW;
  END IF;

  IF TG_TABLE_NAME = 'scratch_turn_input_items' THEN
    IF NEW.runtime_object_id IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM execution_runtime_objects ro
      WHERE ro.id = NEW.runtime_object_id
        AND ro.run_id = NEW.run_id
        AND (NEW.runtime_object_generation IS NULL OR ro.generation = NEW.runtime_object_generation)
    ) THEN
      RAISE EXCEPTION 'Scratch turn input item runtime object must belong to the same Run'
        USING ERRCODE = '23514', CONSTRAINT = 'scratch_turn_input_items_runtime_object_run_check';
    END IF;
    RETURN NEW;
  END IF;

  IF TG_TABLE_NAME = 'scratch_attachments' THEN
    IF NEW.runtime_object_id IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM execution_runtime_objects ro
      WHERE ro.id = NEW.runtime_object_id AND ro.run_id = NEW.run_id
    ) THEN
      RAISE EXCEPTION 'Scratch attachment runtime object must belong to the same Run'
        USING ERRCODE = '23514', CONSTRAINT = 'scratch_attachments_runtime_object_run_check';
    END IF;
    RETURN NEW;
  END IF;

  RETURN NEW;
END $$;--> statement-breakpoint
CREATE TRIGGER scratch_turn_input_captures_run_ownership_trg
  BEFORE INSERT OR UPDATE OF run_id, execution_assignment_id, workspace_id
  ON scratch_turn_input_captures
  FOR EACH ROW EXECUTE FUNCTION guard_scratch_input_run_ownership();--> statement-breakpoint
CREATE TRIGGER scratch_turn_input_items_run_ownership_trg
  BEFORE INSERT OR UPDATE OF run_id, runtime_object_id, runtime_object_generation
  ON scratch_turn_input_items
  FOR EACH ROW EXECUTE FUNCTION guard_scratch_input_run_ownership();--> statement-breakpoint
CREATE TRIGGER scratch_attachments_run_ownership_trg
  BEFORE INSERT OR UPDATE OF run_id, runtime_object_id
  ON scratch_attachments
  FOR EACH ROW EXECUTE FUNCTION guard_scratch_input_run_ownership();
