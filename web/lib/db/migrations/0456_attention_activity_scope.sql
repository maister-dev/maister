-- The original channel stays compatible with existing listeners. On the second
-- channel, only the enumerated Task activity sources witness an isolated project.
CREATE FUNCTION public.attention_wake_project_activity(project_id text, scope_kind text)
RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  IF project_id IS NOT NULL THEN
    PERFORM pg_notify('maister_attention_wake', jsonb_build_object('kind', 'activity', 'projectId', project_id)::text);
    PERFORM pg_notify('maister_attention_activity_scope', jsonb_build_object('kind', scope_kind, 'projectId', project_id)::text);
  END IF;
END;
$$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.attention_wake_activity(project_id text, run_id text)
RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  IF run_id IS NULL THEN
    PERFORM attention_wake_project_activity(project_id, 'activity');
  ELSIF project_id IS NOT NULL THEN
    PERFORM pg_notify('maister_attention_wake',
      jsonb_build_object('kind', 'activity', 'projectId', project_id, 'runId', run_id)::text);
  END IF;
END;
$$;
--> statement-breakpoint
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
          WHEN NEW.event_kind IN ('comment_added','statement_accepted','source_detached','agent_summon_suppressed') THEN 'project_activity'
          ELSE 'activity' END);
      ELSE
        IF TG_OP = 'UPDATE' AND OLD.project_id IS DISTINCT FROM NEW.project_id THEN
          PERFORM attention_wake_activity(OLD.project_id, OLD.run_id);
        END IF;
        PERFORM attention_wake_activity(NEW.project_id, NEW.run_id);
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
-- These hints stay internal until a reader is authorized for both endpoints.
-- A relation's projects suffice; neither its task IDs nor its kind are disclosed.
CREATE FUNCTION public.attention_wake_task_relation(from_task text, to_task text) RETURNS void LANGUAGE sql AS $$
  SELECT pg_notify('maister_attention_activity_scope', jsonb_build_object(
    'kind', 'relation', 'projectId', least(a.project_id, b.project_id),
    'relatedProjectId', greatest(a.project_id, b.project_id)
  )::text)
  FROM tasks a, tasks b WHERE a.id = from_task AND b.id = to_task
$$;
--> statement-breakpoint
CREATE FUNCTION public.notify_attention_task_relation_scope() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND (OLD.from_task_id, OLD.to_task_id, OLD.kind)
    IS NOT DISTINCT FROM (NEW.from_task_id, NEW.to_task_id, NEW.kind) THEN RETURN NULL; END IF;
  IF TG_OP <> 'INSERT' THEN PERFORM attention_wake_task_relation(OLD.from_task_id, OLD.to_task_id); END IF;
  IF TG_OP = 'INSERT' OR (TG_OP = 'UPDATE' AND (OLD.from_task_id, OLD.to_task_id) IS DISTINCT FROM (NEW.from_task_id, NEW.to_task_id)) THEN
    PERFORM attention_wake_task_relation(NEW.from_task_id, NEW.to_task_id);
  END IF;
  RETURN NULL;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER attention_task_relation_scope AFTER INSERT OR DELETE OR UPDATE OF from_task_id, to_task_id, kind ON public.task_relations
FOR EACH ROW EXECUTE FUNCTION public.notify_attention_task_relation_scope();
--> statement-breakpoint
-- Capture a removed Task's endpoints before its foreign-key cascade removes the
-- relationship and its owner can no longer be resolved.
CREATE FUNCTION public.notify_attention_removed_task_relations() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM attention_wake_task_relation(r.from_task_id, r.to_task_id)
  FROM task_relations r WHERE r.from_task_id = OLD.id OR r.to_task_id = OLD.id;
  RETURN OLD;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER attention_removed_task_relations BEFORE DELETE ON public.tasks
FOR EACH ROW EXECUTE FUNCTION public.notify_attention_removed_task_relations();
--> statement-breakpoint
-- Resolve the parent on the writer connection. The stream verifies both projects
-- and both retained Runs independently, including for a detached or moved child.
CREATE FUNCTION public.attention_wake_run_relation(parent_id text, child_id text, child_project text)
RETURNS void LANGUAGE sql AS $$
  SELECT pg_notify('maister_attention_activity_scope', jsonb_build_object(
    'kind', 'run_relation', 'projectId', parent.project_id, 'relatedProjectId', child_project,
    'parentRunId', parent.id, 'runId', child_id
  )::text)
  FROM runs parent WHERE parent.id = parent_id AND parent.project_id IS NOT NULL AND child_project IS NOT NULL
$$;
--> statement-breakpoint
CREATE FUNCTION public.notify_attention_run_relation_scope() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP <> 'INSERT' AND OLD.parent_run_id IS NOT NULL THEN
    PERFORM attention_wake_run_relation(OLD.parent_run_id, OLD.id, OLD.project_id);
  END IF;
  IF TG_OP <> 'DELETE' AND NEW.parent_run_id IS NOT NULL THEN
    PERFORM attention_wake_run_relation(NEW.parent_run_id, NEW.id, NEW.project_id);
  END IF;
  RETURN NULL;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER attention_run_relation_insert AFTER INSERT ON public.runs
FOR EACH ROW WHEN (NEW.parent_run_id IS NOT NULL) EXECUTE FUNCTION public.notify_attention_run_relation_scope();
--> statement-breakpoint
CREATE TRIGGER attention_run_relation_delete AFTER DELETE ON public.runs
FOR EACH ROW WHEN (OLD.parent_run_id IS NOT NULL) EXECUTE FUNCTION public.notify_attention_run_relation_scope();
--> statement-breakpoint
CREATE TRIGGER attention_run_relation_change AFTER UPDATE OF project_id, parent_run_id ON public.runs FOR EACH ROW
WHEN ((OLD.parent_run_id IS NOT NULL OR NEW.parent_run_id IS NOT NULL)
  AND (OLD.project_id, OLD.parent_run_id) IS DISTINCT FROM (NEW.project_id, NEW.parent_run_id))
EXECUTE FUNCTION public.notify_attention_run_relation_scope();
