CREATE OR REPLACE FUNCTION public.valid_isolation_decision(value jsonb, witness boolean)
 RETURNS boolean
 LANGUAGE sql
 IMMUTABLE
AS $function$
  SELECT (octet_length(value::text) <= 20480 AND jsonb_typeof(value->'slot') = 'string'
    AND value->>'slot' ~ '^([A-Za-z0-9._-]{1,128}|[A-Za-z0-9][A-Za-z0-9._:-]{0,255})$'
    AND public.valid_isolation_sources(value->'sourceRevisions')
    AND (CASE WHEN witness THEN
      public.isolation_object(value, ARRAY['slot','sourceRevisions','decisionDigest'], ARRAY['slot','sourceRevisions','decisionDigest'])
      AND jsonb_typeof(value->'decisionDigest') = 'string' AND value->>'decisionDigest' ~ '^[a-f0-9]{64}$'
    ELSE
      public.isolation_object(value, ARRAY['version','slot','runnerId','required','policy','policyDigest','sourceRevisions'], ARRAY['version','slot','runnerId','required','policy','policyDigest','sourceRevisions'])
      AND value->'version' = '1'::jsonb AND jsonb_typeof(value->'required') = 'boolean'
      AND (value->'runnerId' = 'null'::jsonb OR (jsonb_typeof(value->'runnerId') = 'string' AND length(value->>'runnerId') BETWEEN 1 AND 256))
      AND (value->>'runnerId' IS NOT DISTINCT FROM value#>>'{sourceRevisions,runner,id}')
      AND jsonb_typeof(value->'policyDigest') = 'string' AND value->>'policyDigest' ~ '^[a-f0-9]{64}$'
      AND public.valid_isolation_policy(value->'policy',true)
    END)) IS TRUE
$function$;
