CREATE OR REPLACE FUNCTION public.valid_isolation_dispatch_intent(value jsonb)
 RETURNS boolean
 LANGUAGE sql
 IMMUTABLE
AS $function$
  SELECT (public.isolation_object(value,ARRAY['version','policy','policyDigest','authorityDigest','owner','target','expiresAt'],
    ARRAY['version','policy','policyDigest','authorityDigest','owner','target','expiresAt'])
    AND octet_length(value::text) <= 20480 AND value->'version' = '1'::jsonb
    AND public.valid_isolation_policy(value->'policy',true)
    AND jsonb_typeof(value->'policyDigest') = 'string' AND value->>'policyDigest' ~ '^[a-f0-9]{64}$'
    AND jsonb_typeof(value->'authorityDigest') = 'string' AND value->>'authorityDigest' ~ '^[a-f0-9]{64}$'
    AND jsonb_typeof(value->'owner') = 'object'
    AND (NOT (value->'owner' ? 'runId') OR (jsonb_typeof(value->'owner'->'runId') = 'string'
      AND value->'owner'->>'runId' ~ '^[A-Za-z0-9._-]{1,128}$'
      AND (value->'owner'->>'runId') NOT IN ('.', '..')))
    AND ((value->'owner'->>'kind' NOT IN ('acp_session','workspace_command')) IS NOT FALSE
      OR (value->'owner' ? 'runId'))
    AND public.isolation_object(value->'target',ARRAY['hostKey','storeId','bootId','capabilityDigest','workspace'],
      ARRAY['hostKey','storeId','bootId','capabilityDigest','workspace'])
    AND jsonb_typeof(value->'expiresAt') = 'string'
    AND value->>'expiresAt' ~ '^[0-9]{4}-((0[13578]|1[02])-(0[1-9]|[12][0-9]|3[01])|(0[469]|11)-(0[1-9]|[12][0-9]|30)|02-(0[1-9]|[12][0-9]))T([01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9](\.[0-9]+)?Z$') IS TRUE
$function$;
