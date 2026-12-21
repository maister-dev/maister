CREATE OR REPLACE FUNCTION public.operational_host_baseline_v3_valid(witness jsonb)
 RETURNS boolean
 LANGUAGE sql
 IMMUTABLE
AS $function$
  SELECT (
    jsonb_typeof(witness) = 'object'
    AND witness->'version' = '3'::jsonb
    AND witness ?& ARRAY[
      'version','generation','resourceKind','capturedAt','head','branch',
      'observationId','baselineDigest','sourceDigest','sourceEntryCount',
      'materializationDigest','contextVectorDigest','owner',
      'gitIdentity','indexDigest','indexContentDigest','historyDigest',
      'gitConfigDigest','worktreeConfigDigest','refs'
    ]
    AND (witness - ARRAY[
      'version','generation','resourceKind','capturedAt','head','branch',
      'observationId','baselineDigest','sourceDigest','sourceEntryCount',
      'materializationDigest','contextVectorDigest','owner',
      'gitIdentity','indexDigest','indexContentDigest','historyDigest',
      'gitConfigDigest','worktreeConfigDigest','refs'
    ]) = '{}'::jsonb
    AND jsonb_typeof(witness->'generation') = 'number'
    AND witness->>'generation' ~ '^[0-9]{1,9}$'
    AND witness->>'resourceKind' IN ('worktree','ephemeral_checkout','plain_directory')
    AND pg_input_is_valid(witness->>'capturedAt', 'timestamp with time zone')
    AND jsonb_typeof(witness->'observationId') = 'string'
    AND length(witness->>'observationId') BETWEEN 1 AND 128
    AND witness->>'baselineDigest' ~ '^[a-f0-9]{64}$'
    AND witness->>'sourceDigest' ~ '^[a-f0-9]{64}$'
    AND jsonb_typeof(witness->'sourceEntryCount') = 'number'
    AND witness->>'sourceEntryCount' ~ '^[0-9]{1,9}$'
    AND (witness->'materializationDigest' = 'null'::jsonb
      OR witness->>'materializationDigest' ~ '^[a-f0-9]{64}$')
    AND (witness->'contextVectorDigest' = 'null'::jsonb
      OR witness->>'contextVectorDigest' ~ '^[a-f0-9]{64}$')
    AND jsonb_typeof(witness->'owner') = 'object'
    AND (witness->'owner') ?& ARRAY[
      'kind','executionHostId','hostStoreId','scopeKind','scopeId',
      'resourceId','workspaceId','workspaceHandle','workspaceGeneration'
    ]
    AND ((witness->'owner') - ARRAY[
      'kind','executionHostId','hostStoreId','scopeKind','scopeId',
      'resourceId','workspaceId','workspaceHandle','workspaceGeneration'
    ]) = '{}'::jsonb
    AND witness->'owner'->>'kind' = 'execution_host'
    AND length(witness->'owner'->>'executionHostId') BETWEEN 1 AND 128
    AND length(witness->'owner'->>'hostStoreId') BETWEEN 1 AND 128
    AND witness->'owner'->>'scopeKind' IN ('project','company')
    AND length(witness->'owner'->>'scopeId') BETWEEN 1 AND 128
    AND length(witness->'owner'->>'resourceId') BETWEEN 1 AND 128
    AND length(witness->'owner'->>'workspaceId') BETWEEN 1 AND 128
    AND witness->'owner'->>'workspaceHandle' ~ '^ws_[0-9a-f]{32}$'
    AND jsonb_typeof(witness->'owner'->'workspaceGeneration') = 'number'
    AND witness->'owner'->>'workspaceGeneration' ~ '^[1-9][0-9]{0,8}$'
    AND jsonb_typeof(witness->'refs') = 'object'
    AND CASE WHEN witness->>'resourceKind' = 'plain_directory' THEN (
      witness->'head' = 'null'::jsonb
      AND witness->'branch' = 'null'::jsonb
      AND witness->'gitIdentity' = 'null'::jsonb
      AND witness->'indexDigest' = 'null'::jsonb
      AND witness->'indexContentDigest' = 'null'::jsonb
      AND witness->'historyDigest' = 'null'::jsonb
      AND witness->'gitConfigDigest' = 'null'::jsonb
      AND witness->'worktreeConfigDigest' = 'null'::jsonb
      AND witness->'refs' = '{}'::jsonb
    ) ELSE (
      witness->>'head' ~ '^([a-f0-9]{40}|[a-f0-9]{64})$'
      AND (witness->'branch' = 'null'::jsonb
        OR (jsonb_typeof(witness->'branch') = 'string' AND length(witness->>'branch') BETWEEN 1 AND 256))
      AND witness->>'gitIdentity' ~ '^[a-f0-9]{64}$'
      AND witness->>'indexDigest' ~ '^[a-f0-9]{64}$'
      AND witness->>'indexContentDigest' ~ '^[a-f0-9]{64}$'
      AND witness->>'historyDigest' ~ '^[a-f0-9]{64}$'
      AND witness->>'gitConfigDigest' ~ '^[a-f0-9]{64}$'
      AND (witness->'worktreeConfigDigest' = 'null'::jsonb
        OR witness->>'worktreeConfigDigest' ~ '^[a-f0-9]{64}$')
      AND (
        SELECT coalesce(bool_and((
          length(entry.key) BETWEEN 1 AND 256
          AND entry.value ~ '^([a-f0-9]{40}|[a-f0-9]{64})$'
        ) IS TRUE), true)
        FROM jsonb_each_text(witness->'refs') AS entry(key, value)
      )
    ) END
  ) IS TRUE
$function$;
