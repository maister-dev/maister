CREATE OR REPLACE FUNCTION public.guard_agent_memory_consultation()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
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
$function$;
