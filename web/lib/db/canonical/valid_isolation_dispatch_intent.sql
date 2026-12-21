CREATE OR REPLACE FUNCTION public.valid_isolation_dispatch_intent(value jsonb)
 RETURNS boolean
 LANGUAGE sql
 IMMUTABLE
AS $function$
  SELECT (public.isolation_object(value,ARRAY['version','policy','policyDigest','authorityDigest','owner','target','expiresAt'],
    ARRAY['version','policy','policyDigest','authorityDigest','owner','target','expiresAt'])
    AND octet_length(value::text) <= 20480 AND value->'version' = '1'::jsonb
    AND public.valid_isolation_policy(value->'policy',true)
    AND value->>'policyDigest' ~ '^[a-f0-9]{64}$' AND value->>'authorityDigest' ~ '^[a-f0-9]{64}$'
    AND jsonb_typeof(value->'owner') = 'object'
    AND public.isolation_object(value->'target',ARRAY['hostKey','storeId','bootId','capabilityDigest','workspace'],
      ARRAY['hostKey','storeId','bootId','capabilityDigest','workspace'])
    AND value->>'expiresAt' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9:.]+Z$') IS TRUE
$function$;
