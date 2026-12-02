-- A hint contains only a routing identifier. PostgreSQL folds identical hints in
-- a transaction, releases them at commit, and discards them on rollback.
CREATE FUNCTION attention_wake_scoped(kind text, scope_key text, previous_id text, current_id text)
RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  IF previous_id IS NOT NULL AND previous_id IS DISTINCT FROM current_id THEN
    PERFORM pg_notify('maister_attention_wake', jsonb_build_object('kind', kind, scope_key, previous_id)::text);
  END IF;
  IF current_id IS NOT NULL THEN
    PERFORM pg_notify('maister_attention_wake', jsonb_build_object('kind', kind, scope_key, current_id)::text);
  END IF;
END;
$$;
--> statement-breakpoint
CREATE FUNCTION notify_attention_wake() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  CASE TG_ARGV[0]
    WHEN 'policy', 'reauth' THEN
      PERFORM pg_notify('maister_attention_wake', jsonb_build_object('kind', TG_ARGV[0])::text);
    WHEN 'project', 'activity' THEN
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
$$;
--> statement-breakpoint
CREATE FUNCTION notify_attention_run_wake() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  owner record;
BEGIN
  FOR owner IN SELECT DISTINCT r.project_id, r.company_id FROM runs r
    WHERE r.id IN (OLD.run_id, NEW.run_id)
      AND (TG_ARGV[0] <> 'activity' OR r.status IN
        ('Running','NeedsInput','NeedsInputIdle','Review','Crashed','HumanWorking','WaitingOnChildren','Waiting','Failed'))
  LOOP
    PERFORM attention_wake_scoped(TG_ARGV[0], 'projectId', NULL, owner.project_id);
    IF TG_ARGV[0] <> 'activity' THEN
      PERFORM attention_wake_scoped('company', 'companyId', NULL, owner.company_id);
    END IF;
  END LOOP;
  RETURN NULL;
END;
$$;
--> statement-breakpoint
CREATE FUNCTION notify_attention_delivery_wake() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM attention_wake_scoped('activity', 'projectId', NULL, e.project_id)
  FROM webhook_events e WHERE e.id = NEW.event_id;
  RETURN NULL;
END;
$$;
--> statement-breakpoint
-- A blocker and its blocked task may belong to different projects. Resolve
-- the dependent endpoint even when the reader cannot see the blocker itself.
CREATE FUNCTION notify_attention_relation_wake() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM attention_wake_scoped('project', 'projectId', NULL, t.project_id)
  FROM tasks t WHERE t.id IN (
    CASE WHEN OLD.kind = 'blocks' THEN OLD.to_task_id WHEN OLD.kind IN ('depends_on','requires') THEN OLD.from_task_id END,
    CASE WHEN NEW.kind = 'blocks' THEN NEW.to_task_id WHEN NEW.kind IN ('depends_on','requires') THEN NEW.from_task_id END
  );
  RETURN NULL;
END;
$$;
--> statement-breakpoint
CREATE FUNCTION notify_attention_task_blocker_wake() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM attention_wake_scoped('project', 'projectId', NULL, dependent.project_id)
  FROM (
    SELECT t.project_id FROM task_relations rel JOIN tasks t ON t.id = rel.to_task_id
    WHERE rel.from_task_id = NEW.id AND rel.kind = 'blocks'
    UNION
    SELECT t.project_id FROM task_relations rel JOIN tasks t ON t.id = rel.from_task_id
    WHERE rel.to_task_id = NEW.id AND rel.kind IN ('depends_on','requires')
  ) dependent WHERE dependent.project_id IS DISTINCT FROM NEW.project_id;
  RETURN NULL;
END;
$$;
--> statement-breakpoint
CREATE FUNCTION notify_attention_vault_wake() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  owner record;
BEGIN
  FOR owner IN SELECT DISTINCT v.project_id, v.company_id FROM agent_memory_vaults v
    WHERE v.id IN (OLD.vault_id, NEW.vault_id)
  LOOP
    PERFORM attention_wake_scoped('project', 'projectId', NULL, owner.project_id);
    PERFORM attention_wake_scoped('company', 'companyId', NULL, owner.company_id);
  END LOOP;
  RETURN NULL;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER attention_task_activity_wake
  AFTER INSERT ON task_activity FOR EACH ROW
  EXECUTE FUNCTION notify_attention_wake('activity');
--> statement-breakpoint
CREATE TRIGGER attention_task_activity_counters_wake
  AFTER UPDATE OF project_id, task_id, actor_id, event_kind, payload, created_at ON task_activity FOR EACH ROW
  WHEN ((OLD.project_id, OLD.task_id, OLD.actor_id, OLD.event_kind, OLD.payload, OLD.created_at) IS DISTINCT FROM (NEW.project_id, NEW.task_id, NEW.actor_id, NEW.event_kind, NEW.payload, NEW.created_at))
  EXECUTE FUNCTION notify_attention_wake('project');
--> statement-breakpoint
CREATE TRIGGER attention_task_activity_removed_wake
  AFTER DELETE ON task_activity FOR EACH ROW
  EXECUTE FUNCTION notify_attention_wake('project');
--> statement-breakpoint
CREATE TRIGGER attention_domain_event_wake
  AFTER INSERT ON domain_events FOR EACH ROW
  WHEN (NEW.kind IN (
    'agent.activity_changed','agent.incident_changed','task.qualification_changed','task.launch_changed',
    'run.operational_attention_acknowledged','run.operational_cleanup_changed','run.pr_merged',
    'run.done','run.failed','run.crashed','run.abandoned','run.review','run.escalated',
    'run.rework_claimed','run.rework_returned','gate.failed','task.clarification_requested',
    'run.review_opened','run.needs_input'))
  EXECUTE FUNCTION notify_attention_wake('activity');
--> statement-breakpoint
CREATE TRIGGER attention_domain_event_removed_wake
  AFTER DELETE ON domain_events FOR EACH ROW
  WHEN (OLD.kind IN ('run.done','run.failed','run.crashed','run.abandoned','run.review','run.escalated','run.rework_claimed','run.rework_returned','gate.failed'))
  EXECUTE FUNCTION notify_attention_wake('project');
--> statement-breakpoint
CREATE TRIGGER attention_webhook_event_wake
  AFTER INSERT ON webhook_events FOR EACH ROW
  WHEN (NEW.type = 'run.needs_input')
  EXECUTE FUNCTION notify_attention_wake('activity');
--> statement-breakpoint
CREATE TRIGGER attention_settled_delivery_insert_wake
  AFTER INSERT ON webhook_deliveries FOR EACH ROW
  WHEN (NEW.status IN ('delivered','dead'))
  EXECUTE FUNCTION notify_attention_delivery_wake();
--> statement-breakpoint
CREATE TRIGGER attention_settled_delivery_update_wake
  AFTER UPDATE OF status, updated_at ON webhook_deliveries FOR EACH ROW
  WHEN ((OLD.status, OLD.updated_at) IS DISTINCT FROM (NEW.status, NEW.updated_at) AND NEW.status IN ('delivered','dead'))
  EXECUTE FUNCTION notify_attention_delivery_wake();
--> statement-breakpoint
CREATE TRIGGER attention_workspace_promoted_insert_wake
  AFTER INSERT ON workspaces FOR EACH ROW
  WHEN (NEW.promoted_at IS NOT NULL)
  EXECUTE FUNCTION notify_attention_wake('activity');
--> statement-breakpoint
CREATE TRIGGER attention_workspace_promoted_wake
  AFTER UPDATE OF promoted_at ON workspaces FOR EACH ROW
  WHEN ((OLD.promoted_at) IS DISTINCT FROM (NEW.promoted_at) AND NEW.promoted_at IS NOT NULL)
  EXECUTE FUNCTION notify_attention_wake('activity');
--> statement-breakpoint
-- A node may finish before its Run settles in the same transaction. Match the
-- durable activity scan against the final Run status in either write order.
CREATE CONSTRAINT TRIGGER attention_node_progress_insert_wake
  AFTER INSERT ON node_attempts DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
  WHEN (NEW.started_at IS NOT NULL OR NEW.ended_at IS NOT NULL)
  EXECUTE FUNCTION notify_attention_run_wake('activity');
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER attention_node_progress_wake
  AFTER UPDATE OF started_at, ended_at ON node_attempts DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
  WHEN ((OLD.started_at, OLD.ended_at) IS DISTINCT FROM (NEW.started_at, NEW.ended_at) AND (NEW.started_at IS NOT NULL OR NEW.ended_at IS NOT NULL))
  EXECUTE FUNCTION notify_attention_run_wake('activity');
--> statement-breakpoint
CREATE TRIGGER attention_runs_lifecycle_wake
  AFTER INSERT OR DELETE ON runs FOR EACH ROW
  EXECUTE FUNCTION notify_attention_wake('project_or_company');
--> statement-breakpoint
CREATE TRIGGER attention_runs_change_wake
  AFTER UPDATE OF project_id, company_id, task_id, status, current_step_id, execution_policy, launched_at, promoted_head_sha, operational_terminal, operational_cleanup, promotion_hold, parent_run_id ON runs FOR EACH ROW
  WHEN ((OLD.project_id, OLD.company_id, OLD.task_id, OLD.status, OLD.current_step_id, OLD.execution_policy, OLD.launched_at, OLD.promoted_head_sha, OLD.operational_terminal, OLD.operational_cleanup, OLD.promotion_hold, OLD.parent_run_id) IS DISTINCT FROM (NEW.project_id, NEW.company_id, NEW.task_id, NEW.status, NEW.current_step_id, NEW.execution_policy, NEW.launched_at, NEW.promoted_head_sha, NEW.operational_terminal, NEW.operational_cleanup, NEW.promotion_hold, NEW.parent_run_id))
  EXECUTE FUNCTION notify_attention_wake('project_or_company');
--> statement-breakpoint
CREATE TRIGGER attention_workspaces_lifecycle_wake
  AFTER INSERT OR DELETE ON workspaces FOR EACH ROW
  EXECUTE FUNCTION notify_attention_wake('project');
--> statement-breakpoint
CREATE TRIGGER attention_workspaces_change_wake
  AFTER UPDATE OF project_id, promotion_state, pr_state, removed_at, promoted_at ON workspaces FOR EACH ROW
  WHEN ((OLD.project_id, OLD.promotion_state, OLD.pr_state, OLD.removed_at, OLD.promoted_at) IS DISTINCT FROM (NEW.project_id, NEW.promotion_state, NEW.pr_state, NEW.removed_at, NEW.promoted_at))
  EXECUTE FUNCTION notify_attention_wake('project');
--> statement-breakpoint
CREATE TRIGGER attention_tasks_lifecycle_wake
  AFTER INSERT OR DELETE ON tasks FOR EACH ROW
  EXECUTE FUNCTION notify_attention_wake('project');
--> statement-breakpoint
CREATE TRIGGER attention_tasks_change_wake
  AFTER UPDATE OF project_id, status, triage_status ON tasks FOR EACH ROW
  WHEN ((OLD.project_id, OLD.status, OLD.triage_status) IS DISTINCT FROM (NEW.project_id, NEW.status, NEW.triage_status))
  EXECUTE FUNCTION notify_attention_wake('project');
--> statement-breakpoint
CREATE TRIGGER attention_task_blocker_wake
  AFTER UPDATE OF status ON tasks FOR EACH ROW
  WHEN ((OLD.status) IS DISTINCT FROM (NEW.status))
  EXECUTE FUNCTION notify_attention_task_blocker_wake();
--> statement-breakpoint
CREATE TRIGGER attention_task_relations_wake
  AFTER INSERT OR DELETE OR UPDATE OF kind, from_task_id, to_task_id ON task_relations FOR EACH ROW
  EXECUTE FUNCTION notify_attention_relation_wake();
--> statement-breakpoint
CREATE TRIGGER attention_run_waits_lifecycle_wake
  AFTER INSERT OR DELETE ON run_waits FOR EACH ROW
  EXECUTE FUNCTION notify_attention_wake('project');
--> statement-breakpoint
CREATE TRIGGER attention_run_waits_change_wake
  AFTER UPDATE OF project_id, state, deadline_at, result, resume_state ON run_waits FOR EACH ROW
  WHEN ((OLD.project_id, OLD.state, OLD.deadline_at, OLD.result, OLD.resume_state) IS DISTINCT FROM (NEW.project_id, NEW.state, NEW.deadline_at, NEW.result, NEW.resume_state))
  EXECUTE FUNCTION notify_attention_wake('project');
--> statement-breakpoint
CREATE TRIGGER attention_hitl_requests_wake
  AFTER INSERT OR DELETE OR UPDATE OF run_id, responded_at, superseded_at, activation_state, kind, schema, response, flow_answer_accepted_at, flow_node_attempt_id, scratch_question_ready_at, specialist_input_revision ON hitl_requests FOR EACH ROW
  EXECUTE FUNCTION notify_attention_run_wake('project');
--> statement-breakpoint
CREATE TRIGGER attention_node_attempts_wake
  AFTER INSERT OR DELETE OR UPDATE OF run_id, node_id, attempt, status, action_resume ON node_attempts FOR EACH ROW
  EXECUTE FUNCTION notify_attention_run_wake('project');
--> statement-breakpoint
CREATE TRIGGER attention_gate_results_wake
  AFTER INSERT OR DELETE OR UPDATE OF run_id, node_attempt_id, gate_id, kind, mode, status, verdict, input_artifact_refs ON gate_results FOR EACH ROW
  EXECUTE FUNCTION notify_attention_run_wake('project');
--> statement-breakpoint
CREATE TRIGGER attention_artifact_instances_wake
  AFTER INSERT OR DELETE OR UPDATE OF run_id, artifact_def_id, validity, required_for ON artifact_instances FOR EACH ROW
  EXECUTE FUNCTION notify_attention_run_wake('project');
--> statement-breakpoint
CREATE TRIGGER attention_evaluation_participants_wake
  AFTER INSERT OR DELETE OR UPDATE OF run_id, source_type, removed_at ON evaluation_participants FOR EACH ROW
  EXECUTE FUNCTION notify_attention_run_wake('project');
--> statement-breakpoint
CREATE TRIGGER attention_flow_wait_manifest_wake
  AFTER UPDATE OF manifest ON flows FOR EACH ROW
  WHEN ((OLD.manifest) IS DISTINCT FROM (NEW.manifest))
  EXECUTE FUNCTION notify_attention_wake('project');
--> statement-breakpoint
CREATE TRIGGER attention_agent_incident_occurrences_wake
  AFTER INSERT OR DELETE OR UPDATE OF episode_id, run_id, channel, source_fact_key ON agent_incident_occurrences FOR EACH ROW
  EXECUTE FUNCTION notify_attention_wake('episode');
--> statement-breakpoint
CREATE TRIGGER attention_agent_incident_occurrence_readers_wake
  AFTER INSERT OR DELETE OR UPDATE OF user_id, occurrence_id ON agent_incident_occurrence_readers FOR EACH ROW
  EXECUTE FUNCTION notify_attention_wake('owner');
--> statement-breakpoint
CREATE TRIGGER attention_agent_incident_episodes_wake
  AFTER INSERT OR DELETE OR UPDATE OF project_id, state, attention_revision, content_revision ON agent_incident_episodes FOR EACH ROW
  EXECUTE FUNCTION notify_attention_wake('project');
--> statement-breakpoint
CREATE TRIGGER attention_operational_run_acknowledgements_wake
  AFTER INSERT OR DELETE OR UPDATE OF user_id, run_id, acknowledged_at, revision ON operational_run_acknowledgements FOR EACH ROW
  EXECUTE FUNCTION notify_attention_wake('owner');
--> statement-breakpoint
CREATE TRIGGER attention_agent_incident_reader_states_wake
  AFTER INSERT OR DELETE OR UPDATE OF user_id, episode_id, acknowledged_at, attention_revision ON agent_incident_reader_states FOR EACH ROW
  EXECUTE FUNCTION notify_attention_wake('owner');
--> statement-breakpoint
CREATE TRIGGER attention_user_activity_cursors_wake
  AFTER INSERT OR DELETE OR UPDATE OF user_id, seen_through ON user_activity_cursors FOR EACH ROW
  EXECUTE FUNCTION notify_attention_wake('owner');
--> statement-breakpoint
CREATE TRIGGER attention_inbox_items_wake
  AFTER INSERT OR DELETE OR UPDATE OF recipient_type, recipient_id, project_id, task_id, event_kind, source_ref, read_at ON inbox_items FOR EACH ROW
  EXECUTE FUNCTION notify_attention_wake('inbox');
--> statement-breakpoint
CREATE TRIGGER attention_task_clarifications_wake
  AFTER INSERT OR DELETE OR UPDATE OF origin_kind, recipient_user_id, task_id, status, blocking ON task_clarifications FOR EACH ROW
  EXECUTE FUNCTION notify_attention_wake('clarification');
--> statement-breakpoint
CREATE TRIGGER attention_project_members_wake
  AFTER INSERT OR DELETE OR UPDATE OF role, project_id, user_id ON project_members FOR EACH ROW
  EXECUTE FUNCTION notify_attention_wake('authority');
--> statement-breakpoint
CREATE TRIGGER attention_user_delete_wake
  AFTER DELETE ON users FOR EACH ROW
  EXECUTE FUNCTION notify_attention_wake('user_access');
--> statement-breakpoint
CREATE TRIGGER attention_user_access_wake
  AFTER UPDATE OF role, account_status, must_change_password, password_hash ON users FOR EACH ROW
  WHEN ((OLD.role, OLD.account_status, OLD.must_change_password, OLD.password_hash IS NULL)
    IS DISTINCT FROM (NEW.role, NEW.account_status, NEW.must_change_password, NEW.password_hash IS NULL))
  EXECUTE FUNCTION notify_attention_wake('user_access');
--> statement-breakpoint
CREATE TRIGGER attention_oidc_logout_wake
  AFTER INSERT OR UPDATE ON oidc_logout_revocations FOR EACH ROW
  EXECUTE FUNCTION notify_attention_wake('reauth');
--> statement-breakpoint
CREATE TRIGGER attention_company_grants_wake
  AFTER INSERT OR DELETE OR UPDATE OF principal_type, principal_id, company_id, action, confirmation_classes, revoked_at ON company_grants FOR EACH ROW
  EXECUTE FUNCTION notify_attention_wake('grant');
--> statement-breakpoint
CREATE TRIGGER attention_projects_lifecycle_wake
  AFTER INSERT OR DELETE ON projects FOR EACH ROW
  EXECUTE FUNCTION notify_attention_wake('policy');
--> statement-breakpoint
CREATE TRIGGER attention_projects_change_wake
  AFTER UPDATE OF archived_at, brain_enabled ON projects FOR EACH ROW
  WHEN ((OLD.archived_at, OLD.brain_enabled) IS DISTINCT FROM (NEW.archived_at, NEW.brain_enabled))
  EXECUTE FUNCTION notify_attention_wake('policy');
--> statement-breakpoint
CREATE TRIGGER attention_companies_wake
  AFTER INSERT OR DELETE ON companies FOR EACH ROW
  EXECUTE FUNCTION notify_attention_wake('policy');
--> statement-breakpoint
CREATE TRIGGER attention_agent_memory_proposals_wake
  AFTER INSERT OR DELETE OR UPDATE OF vault_id, state, version, source_restrictions ON agent_memory_proposals FOR EACH ROW
  EXECUTE FUNCTION notify_attention_vault_wake();
--> statement-breakpoint
CREATE TRIGGER attention_agent_memory_promotions_wake
  AFTER INSERT OR DELETE ON agent_memory_promotions FOR EACH ROW
  EXECUTE FUNCTION notify_attention_vault_wake();
--> statement-breakpoint
CREATE TRIGGER attention_agent_memory_vaults_wake
  AFTER DELETE ON agent_memory_vaults FOR EACH ROW
  EXECUTE FUNCTION notify_attention_wake('project_or_company');
--> statement-breakpoint
CREATE TRIGGER attention_agent_memory_cutover_wake
  AFTER INSERT OR UPDATE OR DELETE ON agent_memory_cutover FOR EACH ROW
  EXECUTE FUNCTION notify_attention_wake('policy');
--> statement-breakpoint
CREATE TRIGGER attention_agent_memory_redactions_wake
  AFTER INSERT OR DELETE ON agent_memory_redactions FOR EACH ROW
  EXECUTE FUNCTION notify_attention_wake('policy');
--> statement-breakpoint
CREATE TRIGGER attention_agent_project_link_lifecycle_wake
  AFTER INSERT OR DELETE ON agent_project_links FOR EACH ROW
  EXECUTE FUNCTION notify_attention_wake('policy');
--> statement-breakpoint
CREATE TRIGGER attention_agent_project_link_access_wake
  AFTER UPDATE OF agent_id, project_id ON agent_project_links FOR EACH ROW
  WHEN ((OLD.agent_id, OLD.project_id) IS DISTINCT FROM (NEW.agent_id, NEW.project_id))
  EXECUTE FUNCTION notify_attention_wake('policy');
--> statement-breakpoint
CREATE TRIGGER attention_agent_project_link_review_wake
  AFTER UPDATE OF enabled, memory_enabled ON agent_project_links FOR EACH ROW
  WHEN ((OLD.enabled, OLD.memory_enabled) IS DISTINCT FROM (NEW.enabled, NEW.memory_enabled))
  EXECUTE FUNCTION notify_attention_wake('project');
--> statement-breakpoint
CREATE TRIGGER attention_company_specialist_bindings_lifecycle_wake
  AFTER INSERT OR DELETE ON company_specialist_bindings FOR EACH ROW
  EXECUTE FUNCTION notify_attention_wake('policy');
--> statement-breakpoint
CREATE TRIGGER attention_company_specialist_bindings_change_wake
  AFTER UPDATE OF company_id, agent_id, revision, enabled, detached_at ON company_specialist_bindings FOR EACH ROW
  WHEN ((OLD.company_id, OLD.agent_id, OLD.revision, OLD.enabled, OLD.detached_at) IS DISTINCT FROM (NEW.company_id, NEW.agent_id, NEW.revision, NEW.enabled, NEW.detached_at))
  EXECUTE FUNCTION notify_attention_wake('policy');
--> statement-breakpoint
CREATE TRIGGER attention_stand_targets_wake
  AFTER INSERT OR DELETE OR UPDATE OF config_revision, incarnation_id, enabled ON stand_targets FOR EACH ROW
  EXECUTE FUNCTION notify_attention_wake('policy');
--> statement-breakpoint
CREATE TRIGGER attention_specialist_assignments_lifecycle_wake
  AFTER INSERT OR DELETE ON specialist_assignments FOR EACH ROW
  EXECUTE FUNCTION notify_attention_wake('project_or_company');
--> statement-breakpoint
CREATE TRIGGER attention_specialist_assignments_change_wake
  AFTER UPDATE OF status, input_revision, context_revision ON specialist_assignments FOR EACH ROW
  WHEN ((OLD.status, OLD.input_revision, OLD.context_revision) IS DISTINCT FROM (NEW.status, NEW.input_revision, NEW.context_revision))
  EXECUTE FUNCTION notify_attention_wake('project_or_company');
--> statement-breakpoint
CREATE TRIGGER attention_assignment_source_owner_wake
  AFTER UPDATE OF project_id, company_id ON specialist_assignments FOR EACH ROW
  WHEN ((OLD.project_id, OLD.company_id) IS DISTINCT FROM (NEW.project_id, NEW.company_id))
  EXECUTE FUNCTION notify_attention_wake('policy');
--> statement-breakpoint
CREATE TRIGGER attention_assignment_source_removed_wake
  AFTER DELETE ON specialist_assignments FOR EACH ROW
  EXECUTE FUNCTION notify_attention_wake('policy');
--> statement-breakpoint
-- A project question can stay open while its Run captures a newly restricted
-- source. Product follow-ups in the same project can inherit that restriction.
CREATE TRIGGER attention_run_source_wake
  AFTER UPDATE OF knowledge_access, company_execution_snapshot, result_contract, workspace_mode ON runs FOR EACH ROW
  WHEN ((OLD.knowledge_access, OLD.company_execution_snapshot, OLD.result_contract->>'nativeContract', OLD.workspace_mode = 'shared')
    IS DISTINCT FROM (NEW.knowledge_access, NEW.company_execution_snapshot, NEW.result_contract->>'nativeContract', NEW.workspace_mode = 'shared'))
  EXECUTE FUNCTION notify_attention_wake('policy');
--> statement-breakpoint
CREATE TRIGGER attention_memory_injection_added_wake
  AFTER INSERT ON agent_memory_injections FOR EACH ROW WHEN (NEW.application_state <> 'retired')
  EXECUTE FUNCTION notify_attention_wake('policy');
--> statement-breakpoint
CREATE TRIGGER attention_memory_injection_removed_wake
  AFTER DELETE ON agent_memory_injections FOR EACH ROW WHEN (OLD.application_state <> 'retired')
  EXECUTE FUNCTION notify_attention_wake('policy');
--> statement-breakpoint
CREATE TRIGGER attention_memory_injection_access_wake
  AFTER UPDATE OF run_id, tree, application_state ON agent_memory_injections FOR EACH ROW
  WHEN ((OLD.run_id, OLD.tree->'references', OLD.application_state = 'retired') IS DISTINCT FROM
        (NEW.run_id, NEW.tree->'references', NEW.application_state = 'retired'))
  EXECUTE FUNCTION notify_attention_wake('policy');
--> statement-breakpoint
CREATE TRIGGER attention_followup_source_added_wake
  AFTER INSERT ON scratch_runs FOR EACH ROW WHEN (NEW.product_source IS NOT NULL)
  EXECUTE FUNCTION notify_attention_wake('policy');
--> statement-breakpoint
CREATE TRIGGER attention_followup_source_removed_wake
  AFTER DELETE ON scratch_runs FOR EACH ROW WHEN (OLD.product_source IS NOT NULL)
  EXECUTE FUNCTION notify_attention_wake('policy');
--> statement-breakpoint
CREATE TRIGGER attention_followup_source_change_wake
  AFTER UPDATE OF product_source ON scratch_runs FOR EACH ROW
  WHEN (OLD.product_source IS DISTINCT FROM NEW.product_source)
  EXECUTE FUNCTION notify_attention_wake('policy');
--> statement-breakpoint
CREATE TRIGGER attention_product_source_revision_removed_wake
  AFTER DELETE ON product_artifact_revisions FOR EACH ROW WHEN (OLD.artifact_id IS NOT NULL)
  EXECUTE FUNCTION notify_attention_wake('policy');
--> statement-breakpoint
CREATE TRIGGER attention_product_source_revision_detached_wake
  AFTER UPDATE OF artifact_id ON product_artifact_revisions FOR EACH ROW
  WHEN (OLD.artifact_id IS NOT NULL AND NEW.artifact_id IS NULL)
  EXECUTE FUNCTION notify_attention_wake('policy');
--> statement-breakpoint
CREATE TRIGGER attention_specialist_run_links_wake
  AFTER INSERT OR DELETE OR UPDATE OF assignment_id, run_id, input_revision ON specialist_run_links FOR EACH ROW
  EXECUTE FUNCTION notify_attention_run_wake('project');
