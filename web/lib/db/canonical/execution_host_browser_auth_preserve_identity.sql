CREATE OR REPLACE FUNCTION public.execution_host_browser_auth_preserve_identity()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
BEGIN
  IF ROW(NEW.id, NEW.instance_id, NEW.attempt_id, NEW.host_key, NEW.store_id,
      NEW.public_key, NEW.key_fingerprint, NEW.display_label, NEW.platform, NEW.arch,
      NEW.protocol_version, NEW.display_digest, NEW.request_digest, NEW.discovery_at,
      NEW.policy_revision, NEW.created_at, NEW.expires_at)
    IS DISTINCT FROM ROW(OLD.id, OLD.instance_id, OLD.attempt_id, OLD.host_key, OLD.store_id,
      OLD.public_key, OLD.key_fingerprint, OLD.display_label, OLD.platform, OLD.arch,
      OLD.protocol_version, OLD.display_digest, OLD.request_digest, OLD.discovery_at,
      OLD.policy_revision, OLD.created_at, OLD.expires_at)
  THEN
    RAISE EXCEPTION USING
      ERRCODE = '23514',
      CONSTRAINT = 'execution_host_browser_auth_immutable',
      MESSAGE = 'browser authorization identity and deadline are immutable';
  END IF;
  RETURN NEW;
END;
$function$;
