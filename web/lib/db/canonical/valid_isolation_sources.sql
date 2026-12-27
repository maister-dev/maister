CREATE OR REPLACE FUNCTION public.valid_isolation_sources(value jsonb)
 RETURNS boolean
 LANGUAGE sql
 IMMUTABLE
AS $function$
  SELECT (public.isolation_object(value, ARRAY['platform','project','runner','authorityDigest'], ARRAY['platform','project','runner','authorityDigest'])
    AND public.isolation_uint(value->'platform',0,9007199254740991)
    AND jsonb_typeof(value->'authorityDigest') = 'string' AND value->>'authorityDigest' ~ '^[a-f0-9]{64}$'
    AND NOT EXISTS (SELECT 1 FROM (VALUES (value->'project'),(value->'runner')) AS scoped(ref)
      WHERE (ref = 'null'::jsonb OR (public.isolation_object(ref,ARRAY['id','revision'],ARRAY['id','revision'])
        AND jsonb_typeof(ref->'id') = 'string' AND length(ref->>'id') BETWEEN 1 AND 256
        AND public.isolation_uint(ref->'revision',0,9007199254740991))) IS NOT TRUE)) IS TRUE
$function$;
