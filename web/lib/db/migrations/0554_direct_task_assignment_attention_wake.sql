-- ADR-255 (T12): Project-scoped attention invalidation for target-only task edits
-- and direct-assignment link changes (participation-only, disable/enable, runner
-- override), plus project-scoped `execution_target_changed` task_activity wakes.

CREATE OR REPLACE FUNCTION public.notify_attention_wake()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
BEGIN
  CASE TG_ARGV[0]
    WHEN 'policy', 'reauth' THEN
      PERFORM pg_notify('maister_attention_wake', jsonb_build_object('kind', TG_ARGV[0])::text);
    WHEN 'activity' THEN
      IF TG_TABLE_NAME = 'task_activity' THEN
        PERFORM attention_wake_project_activity(NEW.project_id, CASE
          WHEN NEW.event_kind IN ('comment_added','statement_accepted','source_detached','agent_summon_suppressed','execution_target_changed') THEN 'project_activity'
          ELSE 'activity' END);
      ELSE
        IF TG_OP = 'UPDATE' AND OLD.project_id IS DISTINCT FROM NEW.project_id THEN
          PERFORM attention_wake_activity(OLD.project_id, OLD.run_id);
        END IF;
        PERFORM attention_wake_activity(NEW.project_id, NEW.run_id);
      END IF;
    WHEN 'project_activity' THEN
      IF TG_OP = 'UPDATE' AND OLD.project_id IS DISTINCT FROM NEW.project_id THEN
        PERFORM attention_wake_project_activity(OLD.project_id, 'project_activity');
      END IF;
      IF TG_OP = 'DELETE' THEN
        PERFORM attention_wake_project_activity(OLD.project_id, 'project_activity');
      ELSE
        PERFORM attention_wake_project_activity(NEW.project_id, 'project_activity');
      END IF;
    WHEN 'project' THEN
      PERFORM attention_wake_scoped(TG_ARGV[0], 'projectId', OLD.project_id, NEW.project_id);
    WHEN 'company' THEN
      PERFORM attention_wake_scoped('company', 'companyId', OLD.company_id, NEW.company_id);
    WHEN 'project_or_company' THEN
      PERFORM attention_wake_scoped('project', 'projectId', OLD.project_id, NEW.project_id);
      PERFORM attention_wake_scoped('company', 'companyId', OLD.company_id, NEW.company_id);
    WHEN 'owner', 'authority' THEN
      PERFORM attention_wake_scoped(TG_ARGV[0], 'userId', OLD.user_id, NEW.user_id);
    WHEN 'user_access' THEN
      PERFORM attention_wake_scoped('authority', 'userId', OLD.id, NEW.id);
    WHEN 'grant' THEN
      PERFORM attention_wake_scoped('authority', 'userId',
        CASE WHEN OLD.principal_type = 'user' THEN OLD.principal_id END,
        CASE WHEN NEW.principal_type = 'user' THEN NEW.principal_id END);
    WHEN 'episode' THEN
      PERFORM attention_wake_scoped('project', 'projectId', NULL, e.project_id)
      FROM agent_incident_episodes e WHERE e.id IN (OLD.episode_id, NEW.episode_id);
    WHEN 'inbox' THEN
      PERFORM attention_wake_scoped('owner', 'userId',
        CASE WHEN OLD.recipient_type = 'user' THEN OLD.recipient_id END,
        CASE WHEN NEW.recipient_type = 'user' THEN NEW.recipient_id END);
    WHEN 'clarification' THEN
      PERFORM attention_wake_scoped('owner', 'userId',
        CASE WHEN OLD.origin_kind = 'user' THEN OLD.recipient_user_id END,
        CASE WHEN NEW.origin_kind = 'user' THEN NEW.recipient_user_id END);
  END CASE;
  RETURN NULL;
END;
$function$;
--> statement-breakpoint
DROP TRIGGER IF EXISTS attention_tasks_change_wake ON public.tasks;
--> statement-breakpoint
CREATE TRIGGER attention_tasks_change_wake
  AFTER UPDATE OF project_id, status, triage_status ON public.tasks
  FOR EACH ROW
  WHEN (
    (old.project_id IS DISTINCT FROM new.project_id)
    OR (old.status IS DISTINCT FROM new.status)
    OR (old.triage_status IS DISTINCT FROM new.triage_status)
  )
  EXECUTE FUNCTION public.notify_attention_wake('project');
--> statement-breakpoint
DROP TRIGGER IF EXISTS attention_tasks_target_wake ON public.tasks;
--> statement-breakpoint
CREATE TRIGGER attention_tasks_target_wake
  AFTER UPDATE OF flow_id, assigned_agent_link_id, target_revision ON public.tasks
  FOR EACH ROW
  WHEN (
    (old.flow_id IS DISTINCT FROM new.flow_id)
    OR (old.assigned_agent_link_id IS DISTINCT FROM new.assigned_agent_link_id)
    OR (old.target_revision IS DISTINCT FROM new.target_revision)
  )
  EXECUTE FUNCTION public.notify_attention_wake('project_activity');
--> statement-breakpoint
DROP TRIGGER IF EXISTS attention_agent_project_link_review_wake ON public.agent_project_links;
--> statement-breakpoint
CREATE TRIGGER attention_agent_project_link_review_wake
  AFTER UPDATE OF memory_enabled ON public.agent_project_links
  FOR EACH ROW
  WHEN (old.memory_enabled IS DISTINCT FROM new.memory_enabled)
  EXECUTE FUNCTION public.notify_attention_wake('project');
--> statement-breakpoint
DROP TRIGGER IF EXISTS attention_agent_project_link_target_wake ON public.agent_project_links;
--> statement-breakpoint
CREATE TRIGGER attention_agent_project_link_target_wake
  AFTER UPDATE OF enabled, task_participation, runner_override_id ON public.agent_project_links
  FOR EACH ROW
  WHEN (
    (old.enabled IS DISTINCT FROM new.enabled)
    OR (old.task_participation IS DISTINCT FROM new.task_participation)
    OR (old.runner_override_id IS DISTINCT FROM new.runner_override_id)
  )
  EXECUTE FUNCTION public.notify_attention_wake('project_activity');
