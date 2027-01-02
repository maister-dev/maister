DROP INDEX "agent_turn_deadline_idx";--> statement-breakpoint
DROP INDEX "agent_conversation_list_idx";--> statement-breakpoint
CREATE INDEX "agent_memory_promotion_proposal_idx" ON "agent_memory_promotions" USING btree ("proposal_id");--> statement-breakpoint
CREATE INDEX "agent_memory_proposal_applied_operation_idx" ON "agent_memory_proposals" USING btree ("vault_id","applied_operation_id") WHERE "agent_memory_proposals"."applied_operation_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "agent_turn_deadline_idx" ON "project_agent_conversation_turns" USING btree ("run_id") WHERE "project_agent_conversation_turns"."released_at" IS NULL;--> statement-breakpoint
CREATE INDEX "agent_conversation_list_idx" ON "project_agent_conversations" USING btree ("owner_user_id","project_id","source_agent_id","updated_at" DESC NULLS LAST,"id" DESC NULLS LAST);
--> statement-breakpoint
-- Every private command requires the conversation writer, including stop and teardown.
DROP TRIGGER private_agent_command_owner ON public.execution_commands;
--> statement-breakpoint
CREATE TRIGGER private_agent_command_owner BEFORE INSERT ON public.execution_commands
FOR EACH ROW EXECUTE FUNCTION public.guard_private_agent_command();
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.notify_project_agent_conversation()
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
END $$;
--> statement-breakpoint
DROP TRIGGER project_agent_conversation_wake ON public.project_agent_conversations;
--> statement-breakpoint
CREATE TRIGGER project_agent_conversation_wake
AFTER INSERT OR DELETE ON public.project_agent_conversations
FOR EACH ROW EXECUTE FUNCTION public.notify_project_agent_conversation();
--> statement-breakpoint
CREATE TRIGGER project_agent_conversation_wake_update
AFTER UPDATE OF version ON public.project_agent_conversations
FOR EACH ROW WHEN (
  OLD.version IS DISTINCT FROM NEW.version
) EXECUTE FUNCTION public.notify_project_agent_conversation();
--> statement-breakpoint
DROP TRIGGER project_agent_conversation_viewer_wake ON public.users;
--> statement-breakpoint
CREATE TRIGGER project_agent_conversation_viewer_wake
AFTER DELETE ON public.users
FOR EACH ROW EXECUTE FUNCTION public.notify_project_agent_conversation();
--> statement-breakpoint
CREATE TRIGGER project_agent_conversation_viewer_wake_update
AFTER UPDATE OF role, account_status, must_change_password ON public.users
FOR EACH ROW WHEN (
  OLD.role IS DISTINCT FROM NEW.role
  OR OLD.account_status IS DISTINCT FROM NEW.account_status
  OR OLD.must_change_password IS DISTINCT FROM NEW.must_change_password
) EXECUTE FUNCTION public.notify_project_agent_conversation();
--> statement-breakpoint
DROP TRIGGER project_agent_conversation_member_wake ON public.project_members;
--> statement-breakpoint
CREATE TRIGGER project_agent_conversation_member_wake
AFTER INSERT OR DELETE ON public.project_members
FOR EACH ROW EXECUTE FUNCTION public.notify_project_agent_conversation();
--> statement-breakpoint
CREATE TRIGGER project_agent_conversation_member_wake_update
AFTER UPDATE OF role, project_id, user_id ON public.project_members
FOR EACH ROW WHEN (
  OLD.role IS DISTINCT FROM NEW.role
  OR OLD.project_id IS DISTINCT FROM NEW.project_id
  OR OLD.user_id IS DISTINCT FROM NEW.user_id
) EXECUTE FUNCTION public.notify_project_agent_conversation();
--> statement-breakpoint
DROP TRIGGER project_agent_conversation_project_wake ON public.projects;
--> statement-breakpoint
CREATE TRIGGER project_agent_conversation_project_wake
AFTER DELETE ON public.projects
FOR EACH ROW EXECUTE FUNCTION public.notify_project_agent_conversation();
--> statement-breakpoint
CREATE TRIGGER project_agent_conversation_project_wake_update
AFTER UPDATE OF archived_at, brain_enabled ON public.projects
FOR EACH ROW WHEN (
  OLD.archived_at IS DISTINCT FROM NEW.archived_at
  OR OLD.brain_enabled IS DISTINCT FROM NEW.brain_enabled
) EXECUTE FUNCTION public.notify_project_agent_conversation();
--> statement-breakpoint
DROP TRIGGER project_agent_conversation_attachment_wake ON public.agent_project_links;
--> statement-breakpoint
CREATE TRIGGER project_agent_conversation_attachment_wake
AFTER INSERT OR DELETE ON public.agent_project_links
FOR EACH ROW EXECUTE FUNCTION public.notify_project_agent_conversation();
--> statement-breakpoint
CREATE TRIGGER project_agent_conversation_attachment_wake_update
AFTER UPDATE OF enabled, id, agent_id, project_id ON public.agent_project_links
FOR EACH ROW WHEN (
  OLD.enabled IS DISTINCT FROM NEW.enabled
  OR OLD.id IS DISTINCT FROM NEW.id
  OR OLD.agent_id IS DISTINCT FROM NEW.agent_id
  OR OLD.project_id IS DISTINCT FROM NEW.project_id
) EXECUTE FUNCTION public.notify_project_agent_conversation();
--> statement-breakpoint
CREATE TRIGGER project_agent_conversation_agent_wake
AFTER INSERT OR DELETE ON public.agents
FOR EACH ROW EXECUTE FUNCTION public.notify_project_agent_conversation();
--> statement-breakpoint
CREATE TRIGGER project_agent_conversation_agent_wake_update
AFTER UPDATE OF enabled, quarantined_at, kind ON public.agents
FOR EACH ROW WHEN (
  OLD.enabled IS DISTINCT FROM NEW.enabled
  OR OLD.quarantined_at IS DISTINCT FROM NEW.quarantined_at
  OR OLD.kind IS DISTINCT FROM NEW.kind
) EXECUTE FUNCTION public.notify_project_agent_conversation();
