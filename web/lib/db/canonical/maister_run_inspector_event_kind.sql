CREATE OR REPLACE FUNCTION public.maister_run_inspector_event_kind(event_type text, payload jsonb)
 RETURNS text
 LANGUAGE sql
 IMMUTABLE PARALLEL SAFE
AS $function$
  SELECT CASE
    WHEN event_type = 'usage.recorded' THEN 'usage'
    WHEN event_type IN ('session.exited', 'session.crashed', 'workspace.command.terminal')
      OR (event_type = 'session.command' AND payload->>'kind' = 'session.prompt'
          AND (payload->>'phase' = 'completed' OR payload ? 'contentRef'))
      OR (event_type = 'session.update' AND payload #>> '{update,sessionUpdate}' IN ('tool_call', 'tool_call_update')
          AND payload #>> '{update,status}' IN ('completed', 'failed')
          AND coalesce(payload #>> '{update,kind}', '') NOT IN ('read', 'search', 'think', 'fetch', 'switch_mode'))
    THEN 'workspace'
  END
$function$;
