-- The BEFORE trigger advances link_revision even when the UPDATE statement
-- doesn't mention it. All readers of automatic qualification depend on that revision.
DROP TRIGGER attention_agent_project_link_target_wake ON public.agent_project_links;
--> statement-breakpoint
CREATE TRIGGER attention_agent_project_link_target_wake
  AFTER UPDATE ON public.agent_project_links
  FOR EACH ROW WHEN (OLD.link_revision IS DISTINCT FROM NEW.link_revision)
  EXECUTE FUNCTION public.notify_attention_wake('project_activity');
