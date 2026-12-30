CREATE OR REPLACE FUNCTION public.check_project_agent_pair()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
DECLARE
  old_run text;
  new_run text;
  target text;
  owner runs%ROWTYPE;
  slot run_sessions%ROWTYPE;
BEGIN
  IF TG_TABLE_NAME='runs' THEN
    IF TG_OP<>'INSERT' AND OLD.agent_conversation_id IS NOT NULL THEN old_run:=OLD.id; END IF;
    IF TG_OP<>'DELETE' AND NEW.agent_conversation_id IS NOT NULL THEN new_run:=NEW.id; END IF;
  ELSE
    IF TG_OP<>'INSERT' THEN old_run:=OLD.run_id; END IF;
    IF TG_OP<>'DELETE' THEN new_run:=NEW.run_id; END IF;
  END IF;
  FOR target IN SELECT DISTINCT x FROM unnest(ARRAY[old_run,new_run]) x WHERE x IS NOT NULL LOOP
    SELECT * INTO owner FROM runs WHERE id=target;
    IF NOT FOUND THEN CONTINUE; END IF;
    IF owner.agent_conversation_id IS NULL THEN
      IF TG_TABLE_NAME='project_agent_conversation_turns'
         AND EXISTS (SELECT 1 FROM project_agent_conversation_turns WHERE run_id=target)
      THEN RAISE check_violation USING MESSAGE='Unmarked Run cannot own a private turn',
        CONSTRAINT='agent_turn_private_run'; END IF;
      CONTINUE;
    END IF;
    PERFORM public.assert_project_agent_conversation_writer();
    IF NOT EXISTS (
      SELECT 1 FROM project_agent_conversation_turns t
      JOIN project_agent_conversations h ON h.id=t.conversation_id
      WHERE t.run_id=target AND h.id=owner.agent_conversation_id
        AND h.owner_user_id=owner.created_by_user_id AND h.project_id=owner.project_id
        AND h.source_agent_id=owner.source_agent_id AND h.agent_link_id=owner.agent_link_id
    ) THEN RAISE check_violation USING MESSAGE='Inconsistent private ownership', CONSTRAINT='agent_turn_owner'; END IF;
    IF TG_TABLE_NAME='run_sessions' AND TG_OP<>'INSERT' THEN
      IF TG_OP='DELETE' OR ROW(OLD.run_id,OLD.id,OLD.session_name,OLD.runner_snapshot,OLD.capability_agent,
            OLD.runner_resolution_tier)
          IS DISTINCT FROM ROW(NEW.run_id,NEW.id,NEW.session_name,NEW.runner_snapshot,NEW.capability_agent,
            NEW.runner_resolution_tier)
         OR (OLD.runner_id IS DISTINCT FROM NEW.runner_id AND (NEW.runner_id IS NOT NULL
              OR EXISTS (SELECT 1 FROM platform_acp_runners WHERE id=OLD.runner_id)))
      THEN RAISE check_violation USING MESSAGE='The original private session must survive',
        CONSTRAINT='agent_session_immutable'; END IF;
    END IF;
    SELECT * INTO slot FROM run_sessions WHERE run_id=target AND session_name='default';
    IF NOT FOUND OR slot.runner_snapshot->>'id' IS NULL
       OR slot.runner_snapshot->>'id' IS DISTINCT FROM owner.isolation_decisions#>>'{slots,0,runnerId}'
       OR (slot.runner_id IS NOT NULL AND slot.runner_id IS DISTINCT FROM slot.runner_snapshot->>'id')
       OR (slot.runner_id IS NULL AND EXISTS (SELECT 1 FROM platform_acp_runners WHERE id=slot.runner_snapshot->>'id'))
       OR slot.capability_agent IS DISTINCT FROM slot.runner_snapshot->>'capabilityAgent'
       OR EXISTS (SELECT 1 FROM run_sessions WHERE run_id=target AND session_name<>'default')
    THEN RAISE check_violation USING MESSAGE='A private turn requires one matching default session',
      CONSTRAINT='agent_turn_session'; END IF;
  END LOOP;
  RETURN NULL;
END $function$;
