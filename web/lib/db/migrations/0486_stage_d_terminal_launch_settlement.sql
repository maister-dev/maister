CREATE OR REPLACE FUNCTION public.settle_task_launch_for_terminal_run()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
DECLARE current_run runs%ROWTYPE; intent task_launch_intents%ROWTYPE;
BEGIN
  SELECT * INTO current_run FROM runs WHERE id=NEW.id;
  IF NOT FOUND OR current_run.task_launch_intent_id IS NULL OR current_run.status NOT IN ('Done','Failed','Crashed','Abandoned') THEN RETURN NULL; END IF;
  SELECT * INTO intent FROM task_launch_intents WHERE id=current_run.task_launch_intent_id FOR UPDATE;
  IF NOT FOUND OR intent.state IN ('settled','cancelled','failed') THEN RETURN NULL; END IF;
  IF intent.run_id IS DISTINCT FROM current_run.id OR intent.state NOT IN ('run_bound','held','queued','preparing') THEN
    RAISE EXCEPTION 'Terminal execution must settle its own bound launch'
      USING ERRCODE='23514',CONSTRAINT='task_launch_terminal_owner';
  END IF;
  PERFORM set_config('maister.stage_d_terminal_settlement', intent.id, true);
  BEGIN
    UPDATE task_launch_intents SET state='settled',terminal_outcome=current_run.status,
      state_version=state_version+1,lease_token=NULL,lease_expires_at=NULL,updated_at=clock_timestamp()
      WHERE id=intent.id RETURNING * INTO intent;
  EXCEPTION WHEN OTHERS THEN
    PERFORM set_config('maister.stage_d_terminal_settlement', '', true);
    RAISE;
  END;
  PERFORM set_config('maister.stage_d_terminal_settlement', '', true);
  INSERT INTO domain_events(project_id,task_id,run_id,kind,actor_type,actor_id,payload,occurred_at)
    VALUES(intent.project_id,intent.task_id,current_run.id,'task.launch_changed','system',NULL,
      jsonb_build_object('intentId',intent.id,'state',intent.state,'stateVersion',intent.state_version,'basis',intent.basis->>'kind'),clock_timestamp());
  RETURN NULL;
END $function$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.guard_stage_d_launch_envelope()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
DECLARE
  envelope task_launch_requests%ROWTYPE;
  project_requires_placement boolean;
BEGIN
  IF TG_OP = 'INSERT' AND current_setting('maister.stage_d_placement_writer', true) IS DISTINCT FROM 'v1' THEN
    SELECT p.execution_host_auto_placement OR h.kind = 'outbound'
      INTO project_requires_placement
      FROM projects p
      LEFT JOIN execution_hosts h ON h.id = p.default_execution_host_id
      WHERE p.id = NEW.project_id
      FOR SHARE OF p;
    IF project_requires_placement THEN
      RAISE EXCEPTION 'Current project policy requires a Stage D launch writer'
        USING ERRCODE = '23514', CONSTRAINT = 'stage_d_launch_policy_writer';
    END IF;
  END IF;

  SELECT * INTO envelope FROM task_launch_requests WHERE id = NEW.id FOR UPDATE;
  IF FOUND THEN
    IF ROW(envelope.task_id, envelope.project_id, envelope.principal_kind, envelope.principal_id,
           envelope.operation, envelope.request_key, envelope.payload_digest, envelope.reservation_lane)
       IS DISTINCT FROM
       ROW(NEW.task_id, NEW.project_id, NEW.principal_kind, NEW.principal_id,
           NEW.operation, NEW.request_key, NEW.payload_digest, NEW.reservation_lane) THEN
      RAISE EXCEPTION 'Task launch identity differs from its request envelope'
        USING ERRCODE = '23514', CONSTRAINT = 'task_launch_request_identity';
    END IF;
    IF envelope.policy_version = 2
       AND current_setting('maister.stage_d_placement_writer', true) IS DISTINCT FROM 'v1'
       AND NOT (
         TG_OP = 'UPDATE'
         AND pg_trigger_depth() > 1
         AND NEW.state = 'settled'
         AND OLD.state IN ('run_bound', 'held', 'queued', 'preparing')
         AND current_setting('maister.stage_d_terminal_settlement', true) = NEW.id
       ) THEN
      RAISE EXCEPTION 'A Stage D writer is required for this launch request'
        USING ERRCODE = '23514', CONSTRAINT = 'stage_d_placement_writer';
    END IF;
    IF TG_OP = 'INSERT' AND envelope.state <> 'accepted' THEN
      RAISE EXCEPTION 'Accept the request envelope before inserting its immutable intent'
        USING ERRCODE = '23514', CONSTRAINT = 'task_launch_request_state';
    END IF;
  ELSE
    -- Until the backfill reaches this key, an update by a v1 worker can mirror
    -- its immutable request identity. New v1 writes always mirror immediately.
    INSERT INTO task_launch_requests (
      id, project_id, task_id, principal_kind, principal_id, operation, request_key,
      payload_digest, state, reservation_lane, state_version, policy_version, requested_at
    ) VALUES (
      NEW.id, NEW.project_id, NEW.task_id, NEW.principal_kind, NEW.principal_id, NEW.operation, NEW.request_key,
      NEW.payload_digest, 'accepted', NEW.reservation_lane, NEW.state_version, 1, NEW.accepted_at
    ) ON CONFLICT (id) DO NOTHING;
  END IF;
  RETURN NEW;
END;
$function$;
