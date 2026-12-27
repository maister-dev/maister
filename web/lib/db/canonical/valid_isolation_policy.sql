CREATE OR REPLACE FUNCTION public.valid_isolation_policy(value jsonb, effective boolean)
 RETURNS boolean
 LANGUAGE plpgsql
 IMMUTABLE
AS $function$
DECLARE
  grants constant text[] := ARRAY['destinationIds','serviceIds','toolIds','mcpIds','readOnlyRootIds','writableRootIds'];
  fields constant text[] := ARRAY['workspace','network','limits','hardLimits'];
  bound_fields constant text[] := ARRAY['timeoutMs','memoryBytes','processes','cpuMillicores'];
  item text;
  limits jsonb := value->'limits';
  hard jsonb := value->'hardLimits';
BEGIN
  IF effective THEN
    IF NOT public.isolation_object(value, grants || fields || ARRAY['version'], grants || fields || ARRAY['version'])
       OR value->'version' IS DISTINCT FROM '1'::jsonb THEN RETURN false; END IF;
  ELSIF NOT public.isolation_object(value, grants || fields || ARRAY['required'], ARRAY[]::text[])
       OR value = '{}'::jsonb
       OR (value ? 'required' AND value->'required' IS DISTINCT FROM 'true'::jsonb) THEN
    RETURN false;
  END IF;
  IF octet_length(value::text) > 17408
     OR (value ? 'workspace' AND (value->'workspace' IN ('"none"','"repo_read"','"worktree"')) IS NOT TRUE)
     OR (value ? 'network' AND (value->'network' IN ('"none"','"allowlist"','"public"')) IS NOT TRUE) THEN
    RETURN false;
  END IF;
  FOREACH item IN ARRAY grants LOOP
    IF NOT (value ? item) THEN CONTINUE; END IF;
    IF jsonb_typeof(value->item) IS DISTINCT FROM 'array' THEN RETURN false; END IF;
    IF jsonb_array_length(value->item) > 32 OR EXISTS (
      SELECT 1 FROM jsonb_array_elements(value->item) AS entry(ref)
      WHERE jsonb_typeof(ref) <> 'string' OR (ref #>> '{}') !~ '^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$'
    ) OR (SELECT count(DISTINCT ref) FROM jsonb_array_elements(value->item) AS entry(ref)) <> jsonb_array_length(value->item) THEN
      RETURN false;
    END IF;
  END LOOP;
  IF (value->>'network' IN ('none','public') AND coalesce(value->'destinationIds','[]') <> '[]')
     OR (value->>'network' = 'none' AND coalesce(value->'serviceIds','[]') <> '[]') THEN RETURN false; END IF;
  IF value ? 'limits' THEN
    IF NOT public.isolation_object(limits, bound_fields, CASE WHEN effective THEN bound_fields ELSE ARRAY[]::text[] END)
       OR limits = '{}'::jsonb
       OR (limits ? 'timeoutMs' AND NOT public.isolation_uint(limits->'timeoutMs',1,86400000))
       OR (limits ? 'memoryBytes' AND NOT public.isolation_uint(limits->'memoryBytes',1,68719476736))
       OR (limits ? 'processes' AND NOT public.isolation_uint(limits->'processes',1,4096))
       OR (limits ? 'cpuMillicores' AND NOT public.isolation_uint(limits->'cpuMillicores',1,64000)) THEN RETURN false; END IF;
  END IF;
  IF value ? 'hardLimits' THEN
    IF jsonb_typeof(hard) IS DISTINCT FROM 'array' THEN RETURN false; END IF;
    IF jsonb_array_length(hard) > 3 OR EXISTS (
      SELECT 1 FROM jsonb_array_elements(hard) entry(ref)
      WHERE ref NOT IN ('"memoryBytes"','"processes"','"cpuMillicores"')
    ) OR (SELECT count(DISTINCT ref) FROM jsonb_array_elements(hard) entry(ref)) <> jsonb_array_length(hard) THEN
      RETURN false;
    END IF;
  END IF;
  RETURN octet_length(public.isolation_canonical_json(value)) <= 16384;
END $function$;
