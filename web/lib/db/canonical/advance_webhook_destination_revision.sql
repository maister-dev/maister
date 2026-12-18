CREATE OR REPLACE FUNCTION public.advance_webhook_destination_revision()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
BEGIN
  IF OLD.purpose IS NOT NULL AND
    ROW(NEW.owner_user_id,NEW.project_id,NEW.purpose) IS DISTINCT FROM ROW(OLD.owner_user_id,OLD.project_id,OLD.purpose) THEN
    RAISE EXCEPTION 'Personal webhook ownership is immutable' USING ERRCODE='23514';
  END IF;
  IF NEW.destination_revision=OLD.destination_revision+1 OR ROW(NEW.url,NEW.method,NEW.headers,NEW.signing_secret_ref,NEW.secondary_signing_secret_ref,NEW.enabled,NEW.event_types)
    IS DISTINCT FROM ROW(OLD.url,OLD.method,OLD.headers,OLD.signing_secret_ref,OLD.secondary_signing_secret_ref,OLD.enabled,OLD.event_types) THEN
    NEW.destination_revision := OLD.destination_revision+1;
  ELSE
    NEW.destination_revision := OLD.destination_revision;
  END IF;
  RETURN NEW;
END $function$;
