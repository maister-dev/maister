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
