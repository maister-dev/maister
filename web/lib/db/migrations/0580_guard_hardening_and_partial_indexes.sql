CREATE INDEX "runs_project_pending_idx" ON "runs" USING btree ("run_kind","project_id","launched_at","id") WHERE "runs"."status" = 'Pending' AND "runs"."project_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "task_activity_unwitnessed_target_change_idx" ON "task_activity" USING btree ("project_id","task_id","created_at" DESC NULLS LAST,"id" DESC NULLS LAST) WHERE "task_activity"."event_kind" = 'execution_target_changed' AND "task_activity"."agent_target_witness" IS NULL;
--> statement-breakpoint
-- Harden agent target activity delete/insert guards:
-- 1. Allow project-delete cascades when task_activity FK fires before tasks FK (pg_restore order).
-- 2. Reject deleting unwitnessed execution_target_changed rows on live tasks.
-- 3. Require the work-history writer on any witnessed insert and lock tasks FOR SHARE before agent_project_links.
CREATE OR REPLACE FUNCTION public.guard_agent_target_activity()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
DECLARE
  side jsonb;
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF (OLD.agent_target_witness IS NULL AND OLD.event_kind <> 'execution_target_changed')
      OR NOT EXISTS (SELECT 1 FROM tasks WHERE id=OLD.task_id)
      OR NOT EXISTS (SELECT 1 FROM projects WHERE id=OLD.project_id) THEN
      RETURN OLD;
    END IF;
    RAISE check_violation USING MESSAGE='Assignment evidence belongs to its task',
      CONSTRAINT='task_agent_target_witness_immutable';
  END IF;
  IF TG_OP = 'UPDATE' THEN
    IF NEW IS DISTINCT FROM OLD AND (OLD.agent_target_witness IS NOT NULL
       OR NEW.agent_target_witness IS NOT NULL OR NEW.event_kind='execution_target_changed'
       OR OLD.event_kind='execution_target_changed') THEN
      RAISE check_violation USING MESSAGE='Task target evidence is immutable',
        CONSTRAINT='task_agent_target_witness_immutable';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.agent_target_witness IS NOT NULL THEN
    PERFORM public.assert_agent_work_history_writer();
  END IF;
  IF NEW.event_kind <> 'execution_target_changed' OR
    (NEW.payload#>>'{previousTarget,kind}' IS DISTINCT FROM 'agent'
     AND NEW.payload#>>'{nextTarget,kind}' IS DISTINCT FROM 'agent') THEN RETURN NEW; END IF;
  PERFORM public.assert_agent_work_history_writer();
  IF NEW.agent_target_witness IS NULL THEN
    RAISE check_violation USING MESSAGE='Missing agent assignment evidence',
      CONSTRAINT='task_agent_target_witness_required';
  END IF;
  -- Leave malformed JSON to the shape constraint. Match identities under
  -- deterministic locks even for writers outside the application service.
  IF NOT public.valid_task_agent_target_witness(NEW.event_kind,NEW.payload,NEW.agent_target_witness)
    THEN RETURN NEW; END IF;
  PERFORM 1 FROM tasks t WHERE t.id=NEW.task_id AND t.project_id=NEW.project_id FOR SHARE;
  PERFORM id FROM agent_project_links
    WHERE project_id=NEW.project_id AND id IN (NEW.agent_target_witness#>>'{previous,linkId}',
      NEW.agent_target_witness#>>'{next,linkId}') ORDER BY id FOR SHARE;
  FOREACH side IN ARRAY ARRAY[NEW.agent_target_witness->'previous',NEW.agent_target_witness->'next'] LOOP
    IF side <> 'null'::jsonb AND NOT EXISTS (
      SELECT 1 FROM agent_project_links WHERE project_id=NEW.project_id
        AND id=side->>'linkId' AND agent_id=side->>'agentId'
    ) THEN
      RAISE check_violation USING MESSAGE='Assignment identity does not match this project attachment',
        CONSTRAINT='task_agent_target_witness_binding';
    END IF;
  END LOOP;
  IF NOT EXISTS (SELECT 1 FROM tasks t WHERE t.id=NEW.task_id AND t.project_id=NEW.project_id
      AND t.target_revision::text=NEW.agent_target_witness->>'nextTargetRevision'
      AND t.assigned_agent_link_id IS NOT DISTINCT FROM NEW.agent_target_witness#>>'{next,linkId}'
      AND t.flow_id IS NOT DISTINCT FROM NEW.payload#>>'{nextTarget,flowId}') THEN
    RAISE check_violation USING MESSAGE='Assignment evidence does not match the task',
      CONSTRAINT='task_agent_target_witness_binding';
  END IF;
  RETURN NEW;
END $function$;
--> statement-breakpoint
-- Fence UPDATE and DELETE (as well as INSERT) on private conversation commands.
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
--> statement-breakpoint
DROP TRIGGER private_agent_command_owner ON public.execution_commands;
--> statement-breakpoint
CREATE TRIGGER private_agent_command_owner BEFORE INSERT OR UPDATE OR DELETE ON public.execution_commands
FOR EACH ROW EXECUTE FUNCTION public.guard_private_agent_command();
--> statement-breakpoint
-- Gate UPDATE on agent_project_links whenever any of the 7 direct-assignment
-- columns is non-default on OLD or NEW, or any of the 12 execution-affecting
-- columns changes while tasks are assigned to the link.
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
--> statement-breakpoint
-- Enforce monotonicity on tasks.target_revision without altering trigger precedence
-- on non-decreasing target edits.
CREATE OR REPLACE FUNCTION public.task_qualification_input_guard()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
DECLARE policy text; project_base text; semantic_change boolean;
BEGIN
  SELECT coalesce(task_qualification_override,task_qualification_baseline),main_branch INTO policy,project_base FROM projects WHERE id=NEW.project_id;
  IF TG_OP='INSERT' THEN
    IF NEW.qualification_mode <> 'execution_child' AND policy='required' THEN NEW.qualification_mode:='required'; END IF;
    IF NEW.reassignment_consent IS NOT NULL THEN
      IF NEW.reassignment_consent->'inputRevision' IS DISTINCT FROM to_jsonb(NEW.qualification_input_revision)
        OR NEW.reassignment_consent->'targetRevision' IS DISTINCT FROM to_jsonb(NEW.target_revision) THEN
        RAISE EXCEPTION 'reassignment consent must match current task input and target revisions'
          USING ERRCODE='23514',CONSTRAINT='tasks_reassignment_consent_binding';
      END IF;
    END IF;
    RETURN NEW;
  END IF;
  IF OLD.qualification_mode='required' AND NEW.qualification_mode='legacy' THEN
    RAISE EXCEPTION 'required task qualification cannot be waived' USING ERRCODE='23514',CONSTRAINT='tasks_qualification_required_monotonic';
  END IF;
  IF NEW.qualification_revision_counter < OLD.qualification_revision_counter THEN
    RAISE EXCEPTION 'qualification revision counter cannot decrease' USING ERRCODE='23514',CONSTRAINT='tasks_qualification_counter_monotonic';
  END IF;
  IF NEW.target_revision < OLD.target_revision THEN
    RAISE EXCEPTION 'task target revision cannot decrease' USING ERRCODE='23514',CONSTRAINT='tasks_target_revision_monotonic';
  END IF;
  semantic_change := ROW(NEW.title,NEW.prompt,NEW.statement_revision,NEW.qualification_source_version,coalesce(NEW.base_branch,project_base),coalesce(NEW.target_branch,project_base)) IS DISTINCT FROM ROW(OLD.title,OLD.prompt,OLD.statement_revision,OLD.qualification_source_version,coalesce(OLD.base_branch,project_base),coalesce(OLD.target_branch,project_base));
  IF semantic_change OR NEW.qualification_input_revision > OLD.qualification_input_revision THEN
    NEW.qualification_input_revision:=OLD.qualification_input_revision+1;
    NEW.current_qualification_id:=NULL; NEW.current_qualification_revision:=NULL;
    IF OLD.qualification_mode='execution_child' THEN NEW.qualification_mode:='required'; NEW.qualification_child_proof:=NULL; END IF;
    IF NEW.qualification_mode<>'legacy' THEN NEW.launch_mode:=NULL; NEW.launch_armed_at:=NULL; NEW.queue_claimed_at:=NULL; END IF;
  ELSIF NEW.qualification_input_revision<>OLD.qualification_input_revision THEN
    RAISE EXCEPTION 'qualification input revision cannot decrease' USING ERRCODE='23514',CONSTRAINT='tasks_qualification_input_monotonic';
  END IF;
  IF OLD.qualification_mode<>NEW.qualification_mode AND NEW.qualification_mode='required' THEN
    NEW.current_qualification_id:=NULL; NEW.current_qualification_revision:=NULL;
    NEW.launch_mode:=NULL; NEW.launch_armed_at:=NULL; NEW.queue_claimed_at:=NULL;
  END IF;
  IF NEW.reassignment_consent IS NOT NULL THEN
    IF NEW.reassignment_consent->'inputRevision' IS DISTINCT FROM to_jsonb(NEW.qualification_input_revision)
      OR NEW.reassignment_consent->'targetRevision' IS DISTINCT FROM to_jsonb(NEW.target_revision) THEN
      IF NEW.reassignment_consent IS NOT DISTINCT FROM OLD.reassignment_consent THEN
        NEW.reassignment_consent:=NULL;
      ELSE
        RAISE EXCEPTION 'reassignment consent must match current task input and target revisions'
          USING ERRCODE='23514',CONSTRAINT='tasks_reassignment_consent_binding';
      END IF;
    END IF;
  END IF;
  RETURN NEW;
END $function$;
