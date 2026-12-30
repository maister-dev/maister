CREATE OR REPLACE FUNCTION public.guard_private_agent_command()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
DECLARE
  thread text;
  owner jsonb := NEW.create_intent->'owner';
BEGIN
  SELECT agent_conversation_id INTO thread FROM runs WHERE id=NEW.run_id;
  IF thread IS NULL AND owner->>'variant' IS DISTINCT FROM 'project_agent_conversation' THEN RETURN NEW; END IF;
  PERFORM public.assert_project_agent_conversation_writer();
  IF thread IS NULL OR NEW.kind='session.create' AND (
    owner->>'variant' IS DISTINCT FROM 'project_agent_conversation'
    OR owner->>'conversationId' IS DISTINCT FROM thread
    OR owner->>'turnRunId' IS DISTINCT FROM NEW.run_id
    OR owner->'promptOrdinal' IS DISTINCT FROM '0'::jsonb
    OR NEW.create_intent->'sessionFallback' IS DISTINCT FROM 'false'::jsonb
    OR NEW.create_intent->>'operationKey' IS DISTINCT FROM ('project-agent-conversation-create:' || NEW.run_id || ':0')
  ) THEN RAISE check_violation USING MESSAGE='Invalid private create receipt', CONSTRAINT='agent_command_owner'; END IF;
  RETURN NEW;
END $function$;
