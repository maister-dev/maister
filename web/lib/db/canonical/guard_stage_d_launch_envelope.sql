CREATE OR REPLACE FUNCTION public.guard_stage_d_launch_envelope()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
DECLARE envelope task_launch_requests%ROWTYPE;
BEGIN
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
    IF envelope.policy_version = 2 AND current_setting('maister.stage_d_placement_writer', true) IS DISTINCT FROM 'v1' THEN
      RAISE EXCEPTION 'A Stage D writer is required for this launch request'
        USING ERRCODE = '23514', CONSTRAINT = 'stage_d_placement_writer';
    END IF;
    IF TG_OP = 'INSERT' AND envelope.state <> 'accepted' THEN
      RAISE EXCEPTION 'Accept the request envelope before inserting its immutable intent'
        USING ERRCODE = '23514', CONSTRAINT = 'task_launch_request_state';
    END IF;
  ELSIF TG_OP = 'INSERT' THEN
    -- During coexistence the v1 admission transaction also creates its envelope.
    INSERT INTO task_launch_requests (
      id, project_id, task_id, principal_kind, principal_id, operation, request_key,
      payload_digest, state, reservation_lane, state_version, policy_version, requested_at
    ) VALUES (
      NEW.id, NEW.project_id, NEW.task_id, NEW.principal_kind, NEW.principal_id, NEW.operation, NEW.request_key,
      NEW.payload_digest, 'accepted', NEW.reservation_lane, NEW.state_version, 1, NEW.accepted_at
    );
  ELSE
    RAISE EXCEPTION 'The task launch request envelope is missing'
      USING ERRCODE = '23514', CONSTRAINT = 'task_launch_request_identity';
  END IF;
  RETURN NEW;
END;
$function$;
