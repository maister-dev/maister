CREATE OR REPLACE FUNCTION public.notify_project_agent_conversation()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
BEGIN
  CASE TG_TABLE_NAME
    WHEN 'project_agent_conversations' THEN
      IF TG_OP <> 'UPDATE' OR OLD.version IS DISTINCT FROM NEW.version THEN
        PERFORM pg_notify('maister_conversation_wake', json_build_object(
          'kind', 'thread', 'conversationId', COALESCE(NEW.id, OLD.id))::text);
      END IF;
    WHEN 'users' THEN
      PERFORM pg_notify('maister_conversation_wake', json_build_object(
        'kind', 'viewer', 'userId', COALESCE(NEW.id, OLD.id))::text);
    WHEN 'projects' THEN
      PERFORM pg_notify('maister_conversation_wake', json_build_object(
        'kind', 'project', 'projectId', COALESCE(NEW.id, OLD.id))::text);
    WHEN 'project_members' THEN
      IF TG_OP <> 'INSERT' THEN
        PERFORM pg_notify('maister_conversation_wake', json_build_object(
          'kind', 'member', 'projectId', OLD.project_id, 'userId', OLD.user_id)::text);
      END IF;
      IF TG_OP <> 'DELETE' THEN
        PERFORM pg_notify('maister_conversation_wake', json_build_object(
          'kind', 'member', 'projectId', NEW.project_id, 'userId', NEW.user_id)::text);
      END IF;
    WHEN 'agents' THEN
      PERFORM pg_notify('maister_conversation_wake', json_build_object(
        'kind', 'agent', 'agentId', COALESCE(NEW.id, OLD.id))::text);
    WHEN 'agent_project_links' THEN
      IF TG_OP <> 'INSERT' THEN
        PERFORM pg_notify('maister_conversation_wake', json_build_object(
          'kind', 'attachment', 'projectId', OLD.project_id, 'agentId', OLD.agent_id)::text);
      END IF;
      IF TG_OP <> 'DELETE' THEN
        PERFORM pg_notify('maister_conversation_wake', json_build_object(
          'kind', 'attachment', 'projectId', NEW.project_id, 'agentId', NEW.agent_id)::text);
      END IF;
  END CASE;
  RETURN NULL;
END $function$;
