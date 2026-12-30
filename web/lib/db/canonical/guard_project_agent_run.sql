CREATE OR REPLACE FUNCTION public.guard_project_agent_run()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
BEGIN
  IF TG_OP='DELETE' THEN
    IF OLD.agent_conversation_id IS NOT NULL THEN
      PERFORM public.assert_project_agent_conversation_writer();
      IF EXISTS (
        SELECT 1 FROM execution_isolation_bindings b
        LEFT JOIN execution_commands c ON c.id=b.command_id
        WHERE b.run_id=OLD.id AND (b.state<>'retired' OR b.compacted_at IS NULL OR b.compacted_at IS DISTINCT FROM c.retired_at)
      ) THEN RAISE check_violation USING MESSAGE='Private isolation receipt remains protected',
        CONSTRAINT='agent_run_isolation_protected'; END IF;
    END IF;
    RETURN OLD;
  END IF;
  IF TG_OP='UPDATE' AND NEW.agent_conversation_id IS DISTINCT FROM OLD.agent_conversation_id THEN
    RAISE check_violation USING MESSAGE='A Run cannot change conversation ownership',
      CONSTRAINT='agent_run_marker_immutable';
  END IF;
  IF NEW.agent_conversation_id IS NULL THEN RETURN NEW; END IF;
  PERFORM public.assert_project_agent_conversation_writer();
  IF TG_OP='INSERT' THEN
    IF NEW.agent_id IS DISTINCT FROM NEW.source_agent_id OR NEW.status<>'Pending'
       OR (public.isolation_platform_settings()).isolation_admission_state IS DISTINCT FROM 'active'
    THEN RAISE check_violation USING MESSAGE='Invalid private Run admission', CONSTRAINT='agent_run_admission'; END IF;
    PERFORM 1 FROM agent_project_links l WHERE l.id=NEW.agent_link_id AND l.project_id=NEW.project_id
      AND l.agent_id=NEW.source_agent_id AND l.enabled FOR SHARE;
    IF NOT FOUND THEN RAISE check_violation USING MESSAGE='Inactive private attachment',
      CONSTRAINT='agent_run_attachment'; END IF;
  ELSIF ROW(NEW.id,NEW.created_by_user_id,NEW.agent_link_id,NEW.project_id,NEW.source_agent_id,
            NEW.launched_at,NEW.agent_activity_snapshot,NEW.project_agent_profile,NEW.agent_config)
      IS DISTINCT FROM ROW(OLD.id,OLD.created_by_user_id,OLD.agent_link_id,OLD.project_id,OLD.source_agent_id,
            OLD.launched_at,OLD.agent_activity_snapshot,OLD.project_agent_profile,OLD.agent_config)
    OR (NEW.agent_id IS DISTINCT FROM OLD.agent_id AND (NEW.agent_id IS NOT NULL
        OR EXISTS (SELECT 1 FROM agents WHERE id=OLD.agent_id)))
  THEN RAISE check_violation USING MESSAGE='Private Run identity is immutable',
    CONSTRAINT='agent_run_binding_immutable'; END IF;
  RETURN NEW;
END $function$;
