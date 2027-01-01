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
      OR OLD.selected_skill_pins IS NOT NULL
      OR OLD.tool_authority_override IS NOT NULL
      OR OLD.native_subagent_policy <> 'inherited'
      OR OLD.delivery_policy_override IS NOT NULL
      OR EXISTS(SELECT 1 FROM tasks WHERE project_id = OLD.project_id AND assigned_agent_link_id = OLD.id);
    IF affected THEN
      PERFORM public.assert_direct_task_assignment_writer();
    END IF;
    RETURN OLD;
  END IF;
  IF TG_OP = 'INSERT' THEN
    affected := NEW.task_participation <> 'off'
      OR NEW.max_concurrent_runs IS NOT NULL
      OR NEW.route_when_override IS NOT NULL
      OR NEW.selected_skill_pins IS NOT NULL
      OR NEW.tool_authority_override IS NOT NULL
      OR NEW.native_subagent_policy <> 'inherited'
      OR NEW.delivery_policy_override IS NOT NULL;
  ELSE
    affected := OLD.task_participation <> 'off'
      OR NEW.task_participation <> 'off'
      OR OLD.max_concurrent_runs IS NOT NULL
      OR NEW.max_concurrent_runs IS NOT NULL
      OR OLD.route_when_override IS NOT NULL
      OR NEW.route_when_override IS NOT NULL
      OR OLD.selected_skill_pins IS NOT NULL
      OR NEW.selected_skill_pins IS NOT NULL
      OR OLD.tool_authority_override IS NOT NULL
      OR NEW.tool_authority_override IS NOT NULL
      OR OLD.native_subagent_policy <> 'inherited'
      OR NEW.native_subagent_policy <> 'inherited'
      OR OLD.delivery_policy_override IS NOT NULL
      OR NEW.delivery_policy_override IS NOT NULL
      OR (
        (
          OLD.enabled IS DISTINCT FROM NEW.enabled
          OR OLD.runner_override_id IS DISTINCT FROM NEW.runner_override_id
          OR OLD.prompt_override IS DISTINCT FROM NEW.prompt_override
          OR OLD.memory_enabled IS DISTINCT FROM NEW.memory_enabled
          OR OLD.memory_write_policy IS DISTINCT FROM NEW.memory_write_policy
          OR OLD.branch_base IS DISTINCT FROM NEW.branch_base
          OR OLD.execution_policy_override IS DISTINCT FROM NEW.execution_policy_override
          OR OLD.config IS DISTINCT FROM NEW.config
          OR OLD.can_read_brain IS DISTINCT FROM NEW.can_read_brain
          OR OLD.can_write_brain IS DISTINCT FROM NEW.can_write_brain
          OR OLD.cross_project_reach IS DISTINCT FROM NEW.cross_project_reach
          OR OLD.context_repos IS DISTINCT FROM NEW.context_repos
        )
        AND EXISTS(SELECT 1 FROM tasks WHERE project_id = NEW.project_id AND assigned_agent_link_id = NEW.id)
      );
  END IF;
  IF affected THEN
    PERFORM public.assert_direct_task_assignment_writer();
  END IF;
  RETURN NEW;
END $function$;
