ALTER TABLE "agent_project_links" ADD COLUMN "route_when_override" text;--> statement-breakpoint
ALTER TABLE "agents" ADD COLUMN "route_when" text;--> statement-breakpoint
ALTER TABLE "agent_project_links" ADD CONSTRAINT "agent_project_links_route_when_override_check" CHECK ("agent_project_links"."route_when_override" IS NULL OR (char_length("agent_project_links"."route_when_override") <= 2000 AND char_length(btrim("agent_project_links"."route_when_override")) >= 1));--> statement-breakpoint
ALTER TABLE "agents" ADD CONSTRAINT "agents_route_when_check" CHECK ("agents"."route_when" IS NULL OR (char_length("agents"."route_when") <= 2000 AND char_length(btrim("agents"."route_when")) >= 1));--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.guard_agent_project_link_assignment_writer()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
DECLARE
  affected boolean;
BEGIN
  IF TG_OP = 'DELETE' THEN
    affected := OLD.task_participation <> 'off'
      OR OLD.max_concurrent_runs IS NOT NULL
      OR OLD.route_when_override IS NOT NULL
      OR EXISTS(SELECT 1 FROM tasks WHERE project_id = OLD.project_id AND assigned_agent_link_id = OLD.id);
    IF affected THEN
      PERFORM public.assert_direct_task_assignment_writer();
    END IF;
    RETURN OLD;
  END IF;
  IF TG_OP = 'INSERT' THEN
    affected := NEW.task_participation <> 'off'
      OR NEW.max_concurrent_runs IS NOT NULL
      OR NEW.route_when_override IS NOT NULL;
  ELSE
    affected := OLD.task_participation <> 'off'
      OR NEW.task_participation <> 'off'
      OR OLD.max_concurrent_runs IS DISTINCT FROM NEW.max_concurrent_runs
      OR OLD.route_when_override IS DISTINCT FROM NEW.route_when_override
      OR (
        (
          OLD.enabled IS DISTINCT FROM NEW.enabled
          OR OLD.runner_override_id IS DISTINCT FROM NEW.runner_override_id
          OR OLD.prompt_override IS DISTINCT FROM NEW.prompt_override
          OR OLD.memory_enabled IS DISTINCT FROM NEW.memory_enabled
          OR OLD.memory_write_policy IS DISTINCT FROM NEW.memory_write_policy
        )
        AND EXISTS(SELECT 1 FROM tasks WHERE project_id = NEW.project_id AND assigned_agent_link_id = NEW.id)
      );
  END IF;
  IF affected THEN
    PERFORM public.assert_direct_task_assignment_writer();
  END IF;
  RETURN NEW;
END $function$;--> statement-breakpoint
DROP TRIGGER IF EXISTS attention_agent_project_link_target_wake ON public.agent_project_links;--> statement-breakpoint
CREATE TRIGGER attention_agent_project_link_target_wake
  AFTER UPDATE OF enabled, task_participation, runner_override_id, max_concurrent_runs, route_when_override ON public.agent_project_links
  FOR EACH ROW
  WHEN (
    (old.enabled IS DISTINCT FROM new.enabled)
    OR (old.task_participation IS DISTINCT FROM new.task_participation)
    OR (old.runner_override_id IS DISTINCT FROM new.runner_override_id)
    OR (old.max_concurrent_runs IS DISTINCT FROM new.max_concurrent_runs)
    OR (old.route_when_override IS DISTINCT FROM new.route_when_override)
  )
  EXECUTE FUNCTION public.notify_attention_wake('project_activity');
