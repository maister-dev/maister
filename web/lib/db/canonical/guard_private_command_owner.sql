CREATE OR REPLACE FUNCTION public.guard_private_command_owner()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.payload ? 'privateRequestVersion' AND
      (OLD.payload->'privateRequestVersion' IS DISTINCT FROM NEW.payload->'privateRequestVersion'
       OR OLD.retired_at IS NOT NULL) THEN
    RAISE EXCEPTION USING ERRCODE = '23514', CONSTRAINT = 'private_command_identity',
      MESSAGE = 'A private command must declare its version at issuance';
  END IF;
  IF OLD.payload ? 'privateRequestVersion' THEN
    IF TG_OP = 'DELETE' THEN
      RAISE EXCEPTION USING ERRCODE = '23514', CONSTRAINT = 'private_command_unsettled',
        MESSAGE = 'Private command evidence must be retired before deletion';
    END IF;
    IF ROW(OLD.id,OLD.run_id,OLD.execution_assignment_id,OLD.assignment_epoch,OLD.execution_host_id,
           OLD.kind,OLD.target_session_id,OLD.created_at) IS DISTINCT FROM
       ROW(NEW.id,NEW.run_id,NEW.execution_assignment_id,NEW.assignment_epoch,NEW.execution_host_id,
           NEW.kind,NEW.target_session_id,NEW.created_at)
       OR (NEW.retired_at IS NULL AND NEW.payload IS DISTINCT FROM OLD.payload)
       OR (NEW.retired_at IS NOT NULL AND (OLD.state NOT IN ('succeeded','failed','fenced')
           OR OLD.completed_at IS NULL OR NEW.state <> OLD.state
           OR NEW.payload ? 'privateRequestVersion')) THEN
      RAISE EXCEPTION USING ERRCODE = '23514', CONSTRAINT = 'private_command_identity',
        MESSAGE = 'The private request owner cannot be changed';
    END IF;
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END $function$;
