CREATE OR REPLACE FUNCTION public.valid_task_execution_witness(value jsonb)
 RETURNS boolean
 LANGUAGE sql
 IMMUTABLE
AS $function$
  SELECT (
    jsonb_typeof(value) = 'object'
    AND octet_length(value::text) <= 4096
    AND value ?& ARRAY['version','role','targetKind','flowId','attachmentId','targetRevision','inputRevision','attachmentDigest','resultContractSha256','predecessorRunId']
    AND value - ARRAY['version','role','targetKind','flowId','attachmentId','targetRevision','inputRevision','attachmentDigest','resultContractSha256','predecessorRunId'] = '{}'::jsonb
    AND value->'version' = '1'::jsonb
    AND value->>'role' IN ('primary', 'auxiliary')
    AND value->>'targetKind' IN ('flow', 'agent')
    AND jsonb_typeof(value->'targetRevision') = 'number'
    AND (value->>'targetRevision') ~ '^(0|[1-9][0-9]{0,9})$'
    AND jsonb_typeof(value->'inputRevision') = 'number'
    AND (value->>'inputRevision') ~ '^[1-9][0-9]{0,9}$'
    AND (
      (
        value->>'targetKind' = 'flow'
        AND jsonb_typeof(value->'flowId') = 'string'
        AND length(value->>'flowId') BETWEEN 1 AND 256
        AND value->'attachmentId' = 'null'::jsonb
        AND value->'attachmentDigest' = 'null'::jsonb
      )
      OR (
        value->>'targetKind' = 'agent'
        AND value->'flowId' = 'null'::jsonb
        AND jsonb_typeof(value->'attachmentId') = 'string'
        AND length(value->>'attachmentId') BETWEEN 1 AND 256
        AND (
          (value->>'role' = 'primary' AND jsonb_typeof(value->'attachmentDigest') = 'string' AND value->>'attachmentDigest' ~ '^[0-9a-f]{64}$')
          OR (value->>'role' = 'auxiliary' AND (value->'attachmentDigest' = 'null'::jsonb OR (jsonb_typeof(value->'attachmentDigest') = 'string' AND value->>'attachmentDigest' ~ '^[0-9a-f]{64}$')))
        )
      )
    )
    AND (value->'resultContractSha256' = 'null'::jsonb OR (jsonb_typeof(value->'resultContractSha256') = 'string' AND value->>'resultContractSha256' ~ '^[0-9a-f]{64}$'))
    AND (value->'predecessorRunId' = 'null'::jsonb OR (jsonb_typeof(value->'predecessorRunId') = 'string' AND length(value->>'predecessorRunId') BETWEEN 1 AND 256))
  ) IS TRUE
$function$;
