CREATE OR REPLACE FUNCTION public.guard_isolation_capture()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
DECLARE
  mode text;
  capture jsonb;
  old_capture jsonb;
  owner_changed boolean := false;
  decisions jsonb;
  workspace jsonb;
  item jsonb;
  request public.task_launch_requests%ROWTYPE;
  intent public.task_launch_intents%ROWTYPE;
  witness jsonb;
  ordinal bigint;
  revised boolean := false;
BEGIN
  CASE TG_TABLE_NAME
  WHEN 'task_launch_requests' THEN
    capture := NEW.request_witness->'isolation';
    IF TG_OP = 'UPDATE' THEN
      old_capture := OLD.request_witness->'isolation';
      revised := NEW.state = 'accepted' AND OLD.state = 'pending_source';
    END IF;
  WHEN 'task_launch_intents' THEN
    capture := NEW.settings_snapshot;
    IF TG_OP = 'UPDATE' THEN old_capture := OLD.settings_snapshot; END IF;
  WHEN 'runs' THEN
    capture := NEW.isolation_decisions;
    IF TG_OP = 'UPDATE' THEN
      old_capture := OLD.isolation_decisions;
      owner_changed := NEW.company_id IS DISTINCT FROM OLD.company_id
        OR NEW.task_launch_intent_id IS DISTINCT FROM OLD.task_launch_intent_id;
    END IF;
  ELSE
    IF NEW.purpose NOT IN ('dependency_setup','mcp_probe') AND NEW.isolation_capture_version IS NULL THEN RETURN NEW; END IF;
    capture := NEW.isolation_decision;
    IF TG_OP = 'UPDATE' THEN old_capture := OLD.isolation_decision; END IF;
  END CASE;

  IF TG_OP = 'UPDATE' THEN
    IF NEW.isolation_capture_version IS DISTINCT FROM OLD.isolation_capture_version
       OR ((NEW.isolation_capture_version IS NOT NULL OR TG_TABLE_NAME = 'task_launch_requests')
          AND capture IS DISTINCT FROM old_capture)
       OR (NEW.isolation_capture_version IS NOT NULL AND (NEW.project_id IS DISTINCT FROM OLD.project_id
          OR owner_changed)) THEN
      RAISE EXCEPTION 'The admitted isolation capture is immutable'
        USING ERRCODE='23514', CONSTRAINT='isolation_capture_immutable';
    END IF;
    IF NEW.isolation_capture_version IS NOT NULL THEN PERFORM public.assert_isolation_writer(); END IF;
    IF NOT revised THEN RETURN NEW; END IF;
  END IF;

  mode := (public.isolation_platform_settings()).isolation_admission_state;
  IF mode <> 'prepare' OR NEW.isolation_capture_version IS NOT NULL THEN
    PERFORM public.assert_isolation_writer();
    IF NEW.isolation_capture_version IS DISTINCT FROM 1 THEN
      RAISE EXCEPTION 'Current admissions require a complete isolation capture'
        USING ERRCODE='23514', CONSTRAINT='isolation_capture_required';
    END IF;
  ELSE RETURN NEW;
  END IF;

  CASE TG_TABLE_NAME
  WHEN 'task_launch_requests' THEN
    IF NOT public.valid_isolation_launch_witness(NEW.isolation_capture_version,capture) THEN
      RAISE check_violation USING MESSAGE='Invalid isolation reservation witness', CONSTRAINT='task_launch_requests_isolation_capture_ck';
    END IF;
    decisions := capture->'slots';
    workspace := capture->'workspace';
  WHEN 'task_launch_intents' THEN
    IF NOT public.valid_isolation_task_settings(NEW.isolation_capture_version,capture) THEN
      RAISE check_violation USING MESSAGE='Invalid isolation intent snapshot', CONSTRAINT='task_launch_intents_isolation_capture_ck';
    END IF;
    SELECT * INTO request FROM public.task_launch_requests WHERE id=NEW.id FOR SHARE;
    witness := request.request_witness->'isolation';
    SELECT coalesce(jsonb_agg(slots.item->'isolationDecision' ORDER BY slots.position),'[]') INTO decisions
      FROM jsonb_array_elements(capture->'sessions') WITH ORDINALITY AS slots(item,position);
    workspace := capture->'isolationWorkspaceDecision';
    IF request.isolation_capture_version IS DISTINCT FROM 1 OR request.project_id IS DISTINCT FROM NEW.project_id
       OR request.task_id IS DISTINCT FROM NEW.task_id
       OR jsonb_array_length(witness->'slots') IS DISTINCT FROM jsonb_array_length(decisions) THEN
      RAISE check_violation USING MESSAGE='Task intent requires its original isolation reservation', CONSTRAINT='isolation_capture_binding';
    END IF;
    FOR item, ordinal IN SELECT * FROM jsonb_array_elements(decisions) WITH ORDINALITY LOOP
      IF (witness->'slots'->((ordinal-1)::integer)) IS DISTINCT FROM jsonb_build_object(
        'slot', item->'slot','sourceRevisions',item->'sourceRevisions','decisionDigest',public.isolation_json_digest(item)) THEN
        RAISE check_violation USING MESSAGE='Task isolation slot disagrees with its original reservation', CONSTRAINT='isolation_capture_binding';
      END IF;
    END LOOP;
    IF witness->'workspace' IS DISTINCT FROM (CASE WHEN workspace = 'null'::jsonb THEN 'null'::jsonb ELSE jsonb_build_object(
      'slot',workspace->'slot','sourceRevisions',workspace->'sourceRevisions','decisionDigest',public.isolation_json_digest(workspace)) END) THEN
      RAISE check_violation USING MESSAGE='Task workspace policy disagrees with its original reservation', CONSTRAINT='isolation_capture_binding';
    END IF;
  WHEN 'runs' THEN
    IF NOT public.valid_isolation_run_capture(NEW.isolation_capture_version,NEW.task_launch_intent_id,capture) THEN
      RAISE check_violation USING MESSAGE='Invalid Run isolation capture', CONSTRAINT='runs_isolation_capture_ck';
    END IF;
    IF NEW.task_launch_intent_id IS NOT NULL THEN
      SELECT * INTO intent FROM public.task_launch_intents WHERE id=NEW.task_launch_intent_id FOR SHARE;
      IF intent.isolation_capture_version IS DISTINCT FROM 1 OR intent.project_id IS DISTINCT FROM NEW.project_id
         OR intent.task_id IS DISTINCT FROM NEW.task_id THEN
        RAISE check_violation USING MESSAGE='Run must use its original task isolation capture', CONSTRAINT='isolation_capture_binding';
      END IF;
      IF mode = 'drain' AND (intent.settings_snapshot#>'{isolationWorkspaceDecision,required}' = 'true'
        OR EXISTS (SELECT 1 FROM jsonb_array_elements(intent.settings_snapshot->'sessions') entry
                   WHERE entry#>'{isolationDecision,required}' = 'true')) THEN
        RAISE check_violation USING MESSAGE='Required isolation admission is disabled', CONSTRAINT='isolation_admission_disabled';
      END IF;
      RETURN NEW;
    END IF;
    decisions := capture->'slots';
    workspace := capture->'workspace';
  ELSE
    IF NOT public.valid_isolation_operation_capture(NEW.isolation_capture_version,NEW.purpose,capture) THEN
      RAISE check_violation USING MESSAGE='Invalid operation isolation capture', CONSTRAINT='project_host_operations_isolation_capture_ck';
    END IF;
    PERFORM public.assert_isolation_decision_current(capture,NEW.project_id,false);
    RETURN NEW;
  END CASE;

  -- Acquire distinct runner rows in deterministic order before reading their revisions.
  PERFORM id FROM public.projects WHERE id=NEW.project_id FOR SHARE;
  PERFORM runner_row.id FROM public.platform_acp_runners runner_row
    WHERE runner_row.id IN (SELECT entry#>>'{sourceRevisions,runner,id}' FROM jsonb_array_elements(decisions) entry
      UNION SELECT workspace#>>'{sourceRevisions,runner,id}') ORDER BY runner_row.id FOR SHARE;
  FOR item IN SELECT * FROM jsonb_array_elements(decisions) LOOP
    PERFORM public.assert_isolation_decision_current(item,NEW.project_id,TG_TABLE_NAME='task_launch_requests');
  END LOOP;
  IF workspace IS DISTINCT FROM 'null'::jsonb THEN
    PERFORM public.assert_isolation_decision_current(workspace,NEW.project_id,TG_TABLE_NAME='task_launch_requests');
  END IF;
  RETURN NEW;
END $function$;
