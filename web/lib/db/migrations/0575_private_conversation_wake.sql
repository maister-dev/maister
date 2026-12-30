-- Wake the private reader only. A hint is never authority or message content.
CREATE FUNCTION public.notify_project_agent_conversation()
RETURNS trigger LANGUAGE plpgsql AS $$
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
END $$;
--> statement-breakpoint
CREATE TRIGGER project_agent_conversation_wake
AFTER INSERT OR UPDATE OF version OR DELETE ON public.project_agent_conversations
FOR EACH ROW EXECUTE FUNCTION public.notify_project_agent_conversation();
--> statement-breakpoint
CREATE TRIGGER project_agent_conversation_viewer_wake
AFTER UPDATE OF role, account_status, must_change_password OR DELETE ON public.users
FOR EACH ROW EXECUTE FUNCTION public.notify_project_agent_conversation();
--> statement-breakpoint
CREATE TRIGGER project_agent_conversation_member_wake
AFTER INSERT OR UPDATE OF role, project_id, user_id OR DELETE ON public.project_members
FOR EACH ROW EXECUTE FUNCTION public.notify_project_agent_conversation();
--> statement-breakpoint
CREATE TRIGGER project_agent_conversation_project_wake
AFTER UPDATE OF archived_at, brain_enabled OR DELETE ON public.projects
FOR EACH ROW EXECUTE FUNCTION public.notify_project_agent_conversation();
--> statement-breakpoint
CREATE TRIGGER project_agent_conversation_attachment_wake
AFTER INSERT OR UPDATE OF enabled, id, agent_id, project_id OR DELETE ON public.agent_project_links
FOR EACH ROW EXECUTE FUNCTION public.notify_project_agent_conversation();
