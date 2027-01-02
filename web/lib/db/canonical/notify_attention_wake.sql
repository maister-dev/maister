CREATE OR REPLACE FUNCTION public.notify_attention_wake()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
BEGIN
  IF TG_TABLE_NAME = 'runs' THEN
    IF OLD.agent_conversation_id IS NOT NULL OR NEW.agent_conversation_id IS NOT NULL THEN
      RETURN NULL;
    END IF;
  ELSIF TG_TABLE_NAME IN ('workspaces', 'domain_events', 'webhook_events', 'agent_memory_injections',
      'operational_run_acknowledgements', 'agent_incident_occurrences', 'run_waits') THEN
    IF (OLD.run_id IS NOT NULL AND NOT public.maister_shared_signal_run(OLD.run_id))
       OR (NEW.run_id IS NOT NULL AND NOT public.maister_shared_signal_run(NEW.run_id)) THEN
      RETURN NULL;
    END IF;
  END IF;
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
