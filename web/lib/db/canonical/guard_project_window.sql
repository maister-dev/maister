CREATE OR REPLACE FUNCTION public.guard_project_window()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
DECLARE owner project_transfer_objects;
BEGIN
  IF TG_OP='DELETE' THEN
    IF OLD.consumed_at IS NOT NULL AND EXISTS (
      SELECT FROM project_transfer_objects WHERE id=OLD.object_id FOR SHARE) THEN
      RAISE EXCEPTION USING ERRCODE='23514', MESSAGE='Consumed project window belongs to its sealed object';
    END IF;
    RETURN OLD;
  END IF;
  SELECT * INTO STRICT owner FROM project_transfer_objects WHERE id=NEW.object_id FOR UPDATE;
  IF (TG_OP='INSERT' AND NEW.expires_at<=clock_timestamp())
     OR (TG_OP='UPDATE' AND NEW.consumed_at IS NOT NULL AND (NEW.consumed_at>OLD.expires_at OR OLD.expires_at<=clock_timestamp())) THEN
    RAISE EXCEPTION USING ERRCODE='23514', CONSTRAINT='project_transfer_window_expired',
      MESSAGE='Project transfer window is expired';
  END IF;
  IF owner.sealed_at IS NOT NULL OR NEW.expires_at>owner.expires_at
    OR NEW.start_byte>owner.byte_length-NEW.byte_length
    OR (NEW.body IS NOT NULL AND encode(sha256(NEW.body),'hex')<>NEW.sha256)
    OR (NEW.body IS NULL AND (owner.direction='toHost' OR NEW.consumed_at IS NOT NULL))
    OR (TG_OP='INSERT' AND (NEW.consumed_at IS NOT NULL OR (owner.direction='fromHost' AND NEW.body IS NOT NULL)))
    OR (TG_OP='UPDATE' AND (OLD.consumed_at IS NOT NULL OR
        (NEW.ticket_id,NEW.object_id,NEW.session_id,NEW.generation,NEW.correlation_id,
         NEW.start_byte,NEW.byte_length,NEW.sha256,NEW.expires_at) IS DISTINCT FROM
        (OLD.ticket_id,OLD.object_id,OLD.session_id,OLD.generation,OLD.correlation_id,
         OLD.start_byte,OLD.byte_length,OLD.sha256,OLD.expires_at)
        OR NEW.consumed_at IS NULL)) THEN
    RAISE EXCEPTION USING ERRCODE='23514', MESSAGE='Invalid project transfer window';
  END IF;
  IF EXISTS (
    SELECT 1 FROM project_transfer_windows w
    WHERE w.object_id = NEW.object_id AND w.ticket_id <> NEW.ticket_id
      AND int8range(w.start_byte, w.start_byte + w.byte_length)
        && int8range(NEW.start_byte, NEW.start_byte + NEW.byte_length)
  ) THEN
    RAISE EXCEPTION USING ERRCODE='23514', CONSTRAINT='project_transfer_window_overlap',
      MESSAGE='Project transfer windows must not overlap';
  END IF;
  RETURN NEW;
END $function$;
