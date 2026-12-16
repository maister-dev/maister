CREATE OR REPLACE FUNCTION public.check_project_locator(locator text, fingerprint text)
 RETURNS boolean
 LANGUAGE sql
 IMMUTABLE
AS $function$
  SELECT (length(locator) BETWEEN 1 AND 4096
    AND locator !~ '[[:space:][:cntrl:]\\?#]'
    AND (locator ~ '^(https://|ssh://([a-zA-Z_][a-zA-Z0-9_-]{0,63}@)?)([a-z0-9.-]+|\[[0-9a-f:]+\])(:[0-9]{1,5})?/.+$'
      OR locator ~* '^[a-z_][a-z0-9_-]{0,63}@[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?:[a-z0-9_~./][a-z0-9_~./-]+$')
    AND encode(sha256(convert_to(locator,'UTF8')),'hex')=fingerprint) IS TRUE
$function$;
