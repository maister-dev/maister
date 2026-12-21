CREATE OR REPLACE FUNCTION public.isolation_workspace_request_digest(command execution_commands, host_key text)
 RETURNS text
 LANGUAGE sql
 IMMUTABLE
AS $function$
  SELECT public.isolation_json_digest(jsonb_build_object(
    'operationId','stageCRunWorkload',
    'target',jsonb_build_object('kind','workspace','handle',command.target_session_id,'generation',command.payload->'generation'),
    'hostKey',host_key,'workspaceProtocol',1,
    'command',jsonb_build_object('id',command.id,'kind',command.kind,
      'issuedAt',to_char(command.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')),
    'owner',jsonb_build_object('kind','assignment','hostKey',host_key,'runId',command.run_id,
      'assignmentId',command.execution_assignment_id,'assignmentEpoch',command.assignment_epoch),
    'payload',command.payload
  ))
$function$;
