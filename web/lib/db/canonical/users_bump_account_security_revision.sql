CREATE OR REPLACE FUNCTION public.users_bump_account_security_revision()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
BEGIN
  IF ROW(NEW.account_status, NEW.role, NEW.must_change_password, NEW.password_hash)
    IS DISTINCT FROM ROW(OLD.account_status, OLD.role, OLD.must_change_password, OLD.password_hash)
  THEN
    NEW.account_security_revision := OLD.account_security_revision + 1;
  ELSE
    NEW.account_security_revision := OLD.account_security_revision;
  END IF;
  RETURN NEW;
END;
$function$;
