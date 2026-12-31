-- Private change receipts are immutable once recorded; cascade deletes from
-- parent conversations/turns remain permitted via ON DELETE CASCADE.
CREATE FUNCTION guard_project_agent_conversation_change_receipt() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    PERFORM public.assert_project_agent_conversation_writer();
    RETURN NEW;
  END IF;
  IF TG_OP = 'DELETE' AND NOT EXISTS (
    SELECT 1 FROM public.project_agent_conversation_turns
    WHERE run_id = OLD.turn_run_id AND conversation_id = OLD.conversation_id
  ) THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'Private conversation change receipts are immutable'
    USING ERRCODE = '23514', CONSTRAINT = 'agent_change_receipt_immutable';
END
$$;
--> statement-breakpoint
CREATE TRIGGER project_agent_conversation_change_receipt_immutable
  BEFORE INSERT OR UPDATE OR DELETE ON project_agent_conversation_change_receipts
  FOR EACH ROW EXECUTE FUNCTION guard_project_agent_conversation_change_receipt();
