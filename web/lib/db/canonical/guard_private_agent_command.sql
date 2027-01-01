CREATE OR REPLACE FUNCTION public.guard_private_agent_command()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
DECLARE
  old_thread text;
  new_thread text;
  old_owner jsonb;
  new_owner jsonb;
BEGIN
  IF TG_OP = 'DELETE' THEN
    old_owner := OLD.create_intent->'owner';
    SELECT agent_conversation_id INTO old_thread FROM runs WHERE id=OLD.run_id;
    IF old_thread IS NOT NULL OR old_owner->>'variant' = 'project_agent_conversation' THEN
      PERFORM public.assert_project_agent_conversation_writer();
    END IF;
    RETURN OLD;
  END IF;
  new_owner := NEW.create_intent->'owner';
  SELECT agent_conversation_id INTO new_thread FROM runs WHERE id=NEW.run_id;
  IF TG_OP = 'UPDATE' THEN
    old_owner := OLD.create_intent->'owner';
    IF OLD.run_id IS NOT DISTINCT FROM NEW.run_id THEN
      old_thread := new_thread;
    ELSE
      SELECT agent_conversation_id INTO old_thread FROM runs WHERE id=OLD.run_id;
    END IF;
    IF old_thread IS NULL
      AND old_owner->>'variant' IS DISTINCT FROM 'project_agent_conversation'
      AND new_thread IS NULL
      AND new_owner->>'variant' IS DISTINCT FROM 'project_agent_conversation'
    THEN RETURN NEW; END IF;
    PERFORM public.assert_project_agent_conversation_writer();
    IF new_thread IS NULL OR (
      NEW.kind='session.create'
      AND NOT (NEW.retired_at IS NOT NULL AND NEW.create_intent IS NULL)
      AND (
        new_owner->>'variant' IS DISTINCT FROM 'project_agent_conversation'
        OR new_owner->>'conversationId' IS DISTINCT FROM new_thread
        OR new_owner->>'turnRunId' IS DISTINCT FROM NEW.run_id
        OR new_owner->'promptOrdinal' IS DISTINCT FROM '0'::jsonb
        OR NEW.create_intent->'sessionFallback' IS DISTINCT FROM 'false'::jsonb
        OR NEW.create_intent->>'operationKey' IS DISTINCT FROM ('project-agent-conversation-create:' || NEW.run_id || ':0')
      )
    ) THEN RAISE check_violation USING MESSAGE='Invalid private create receipt', CONSTRAINT='agent_command_owner'; END IF;
    RETURN NEW;
  END IF;
  IF new_thread IS NULL AND new_owner->>'variant' IS DISTINCT FROM 'project_agent_conversation' THEN RETURN NEW; END IF;
  PERFORM public.assert_project_agent_conversation_writer();
  IF new_thread IS NULL OR NEW.kind='session.create' AND (
    new_owner->>'variant' IS DISTINCT FROM 'project_agent_conversation'
    OR new_owner->>'conversationId' IS DISTINCT FROM new_thread
    OR new_owner->>'turnRunId' IS DISTINCT FROM NEW.run_id
    OR new_owner->'promptOrdinal' IS DISTINCT FROM '0'::jsonb
    OR NEW.create_intent->'sessionFallback' IS DISTINCT FROM 'false'::jsonb
    OR NEW.create_intent->>'operationKey' IS DISTINCT FROM ('project-agent-conversation-create:' || NEW.run_id || ':0')
  ) THEN RAISE check_violation USING MESSAGE='Invalid private create receipt', CONSTRAINT='agent_command_owner'; END IF;
  RETURN NEW;
END $function$;
