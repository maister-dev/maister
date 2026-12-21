CREATE OR REPLACE FUNCTION public.project_host_retry_source(source_id text, expected_mode text)
 RETURNS jsonb
 LANGUAGE sql
AS $function$
  SELECT w.preparation_source
  FROM workspaces w
  JOIN runs r ON r.id=w.run_id AND r.project_id=w.project_id
  JOIN execution_commands prep ON prep.target_session_id=w.id AND prep.kind='workspace.prepare'
    AND prep.run_id=w.run_id AND prep.execution_host_id=w.execution_host_id
    AND prep.execution_assignment_id=w.preparation_assignment_id
    AND prep.payload->>'mode'=expected_mode AND prep.payload->>'commit'=w.base_commit
    AND prep.payload->>'repositoryId'=w.project_id AND prep.payload->>'inputDigest'=w.workspace_input_digest
    AND (
      (prep.state='succeeded' AND w.execution_workspace_id IS NOT NULL
        AND prep.result->'workspace' @> jsonb_build_object('handle',w.execution_workspace_id,
          'generation',w.workspace_generation,'mode',expected_mode,'observedCommit',w.base_commit))
      OR (prep.state='failed' AND w.execution_workspace_id IS NULL)
    )
  WHERE w.run_id=source_id AND w.ownership_kind='host_owned'
    AND w.preparation_source IS NOT NULL AND w.preparation_source=project_host_preparation_source(w)
    AND NOT EXISTS (SELECT FROM workspaces other WHERE other.run_id=source_id AND other.id<>w.id)
    AND NOT EXISTS (SELECT FROM execution_commands other WHERE other.run_id=source_id
      AND other.kind='workspace.prepare' AND other.target_session_id=w.id AND other.id<>prep.id)
  FOR SHARE OF w,prep
$function$;
