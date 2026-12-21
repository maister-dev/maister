CREATE OR REPLACE FUNCTION public.guard_retained_workspace_archive()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
DECLARE addressed boolean := NEW.kind = 'workspace.preserve'
  OR (NEW.kind = 'workspace.release' AND NEW.payload ? 'claimId');
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF (addressed OR OLD.kind = 'workspace.preserve' OR (OLD.kind = 'workspace.release' AND OLD.payload ? 'claimId'))
      AND ROW(OLD.kind, OLD.run_id, OLD.execution_host_id, OLD.execution_assignment_id, OLD.assignment_epoch,
               OLD.target_session_id, OLD.payload, OLD.created_at)
      IS DISTINCT FROM
          ROW(NEW.kind, NEW.run_id, NEW.execution_host_id, NEW.execution_assignment_id, NEW.assignment_epoch,
               NEW.target_session_id, NEW.payload, NEW.created_at)
    THEN
      RAISE EXCEPTION USING ERRCODE = '23514', CONSTRAINT = 'retained_workspace_archive_owner',
        MESSAGE = 'Retained archive request is immutable';
    END IF;
    RETURN NEW;
  END IF;
  IF NOT addressed THEN RETURN NEW; END IF;
  IF NOT EXISTS (
    SELECT 1 FROM workspaces w
    JOIN runs r ON r.id=w.run_id
    JOIN execution_assignments a ON a.id=NEW.execution_assignment_id AND a.run_id=w.run_id
      AND a.execution_host_id=w.execution_host_id AND a.execution_workspace_id=w.execution_workspace_id
      AND a.epoch=NEW.assignment_epoch AND a.state='released'
    WHERE w.run_id=NEW.run_id AND w.execution_host_id=NEW.execution_host_id AND w.execution_workspace_id=NEW.target_session_id
      AND w.ownership_kind='host_owned' AND w.removed_at IS NULL AND to_jsonb(w.workspace_generation)=NEW.payload->'generation'
      AND r.execution_assignment_id=a.id AND r.status=w.lifecycle_operation_expected_run_status
      AND w.promotion_state<>'claiming' AND w.git_recovery_claim IS NULL
      AND w.lifecycle_operation_state='claiming' AND w.lifecycle_operation_name IN ('archive','drop','discard','retention_gc')
      AND w.lifecycle_operation_attempt_id=NEW.payload->>'claimId'
      AND NEW.payload->>'fence' ~ '^[1-9][0-9]{0,15}$'
      AND NEW.payload->>'quiescenceId' ~ '^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$'
    FOR UPDATE OF w
  ) THEN
    RAISE EXCEPTION USING ERRCODE = '23514', CONSTRAINT = 'retained_workspace_archive_owner',
      MESSAGE = 'Archive requires the held operation and its released owner';
  END IF;
  IF NEW.kind='workspace.preserve' AND (
    (NEW.payload->>'disposition' IN ('archive','clean_verified','empty_verified','diagnostic_archive')) IS NOT TRUE OR
    NOT EXISTS (
      SELECT 1 FROM workspaces w JOIN execution_commands prep
        ON prep.run_id=w.run_id AND prep.execution_assignment_id=w.preparation_assignment_id
        AND prep.execution_host_id=w.execution_host_id AND prep.kind='workspace.prepare' AND prep.state='succeeded'
        AND prep.target_session_id=w.id AND prep.result->'workspace' @> jsonb_build_object(
          'handle', w.execution_workspace_id, 'generation', w.workspace_generation, 'mode', prep.payload->>'mode')
      WHERE w.run_id=NEW.run_id AND w.execution_workspace_id=NEW.target_session_id
        AND (
          (NEW.payload->>'disposition' = 'diagnostic_archive' AND prep.payload->>'mode' IN ('ownWorktree','readOnlyCheckout','emptyDirectory'))
          OR prep.payload->>'mode' = CASE NEW.payload->>'disposition'
            WHEN 'archive' THEN 'ownWorktree'
            WHEN 'clean_verified' THEN 'readOnlyCheckout'
            WHEN 'empty_verified' THEN 'emptyDirectory'
            ELSE NULL END
        )
    ) OR EXISTS (
      SELECT 1 FROM execution_commands c
      WHERE c.execution_host_id=NEW.execution_host_id AND c.target_session_id=NEW.target_session_id
        AND c.kind IN ('workspace.publish', 'workspace.preserve', 'workspace.sync')
        AND (c.state NOT IN ('succeeded','failed')
          OR (c.kind='workspace.preserve' AND c.state='succeeded')
          OR c.payload->>'claimId'=NEW.payload->>'claimId'
          OR (CASE WHEN c.payload->>'fence' ~ '^[1-9][0-9]{0,15}$' THEN (c.payload->>'fence')::numeric END)
             >= (CASE WHEN NEW.payload->>'fence' ~ '^[1-9][0-9]{0,15}$' THEN (NEW.payload->>'fence')::numeric END))
    )
  ) THEN
    RAISE EXCEPTION USING ERRCODE = '23514', CONSTRAINT = 'retained_workspace_archive_owner',
      MESSAGE = 'Preservation requires an unused archive claim and a fresh fence';
  END IF;
  IF NEW.kind='workspace.release' AND (
    NOT EXISTS (
      SELECT 1 FROM execution_commands c
      WHERE c.id=NEW.payload->>'dispositionId' AND c.kind='workspace.preserve' AND c.state='succeeded'
        AND c.run_id=NEW.run_id AND c.execution_host_id=NEW.execution_host_id
        AND c.execution_assignment_id=NEW.execution_assignment_id AND c.assignment_epoch=NEW.assignment_epoch
        AND c.target_session_id=NEW.target_session_id
        AND c.payload=(NEW.payload - 'proof' - 'dispositionId')
        AND c.payload->'generation'=NEW.payload->'generation' AND c.payload->'fence'=NEW.payload->'fence'
        AND c.payload->'claimId'=NEW.payload->'claimId' AND c.payload->'quiescenceId'=NEW.payload->'quiescenceId'
        AND c.payload->'disposition'=NEW.payload->'disposition'
        AND jsonb_typeof(NEW.payload->'proof')='string'
        AND NEW.payload->>'proof' ~ '^[0-9a-f]{64}$'
        AND NEW.payload->>'dispositionId' ~ '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'
        AND c.result @> (NEW.payload || jsonb_build_object('handle',NEW.target_session_id))
        AND CASE NEW.payload->>'disposition'
          WHEN 'archive' THEN c.result->>'retainedCommit' ~ '^([0-9a-f]{40}|[0-9a-f]{64})$'
            AND c.result->>'retainedRef'='refs/maister/retained-archives/'||NEW.target_session_id||'/'||(NEW.payload->>'generation')||'/'||c.id
            AND NOT (c.result ?| ARRAY['baseline','empty','diagnosticManifestId','evidenceObjectIds','evidenceDigest'])
          WHEN 'clean_verified' THEN NOT (c.result ?| ARRAY['retainedCommit','retainedRef','empty','diagnosticManifestId','evidenceObjectIds','evidenceDigest'])
            AND EXISTS (SELECT 1 FROM workspaces w WHERE w.run_id=c.run_id AND w.execution_workspace_id=c.target_session_id
              AND w.base_commit=c.result->>'baseline' AND w.base_commit ~ '^([0-9a-f]{40}|[0-9a-f]{64})$')
          WHEN 'empty_verified' THEN c.result->'empty'='true'::jsonb
            AND NOT (c.result ?| ARRAY['retainedCommit','retainedRef','baseline','diagnosticManifestId','evidenceObjectIds','evidenceDigest'])
          WHEN 'diagnostic_archive' THEN c.result->>'diagnosticManifestId' ~ '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'
            AND jsonb_typeof(c.result->'evidenceObjectIds')='array'
            AND jsonb_array_length(c.result->'evidenceObjectIds') >= 1
            AND c.result->'evidenceObjectIds' @> jsonb_build_array(c.result->'diagnosticManifestId')
            AND NOT EXISTS (
              SELECT 1 FROM jsonb_array_elements_text(c.result->'evidenceObjectIds') elem(id)
              WHERE elem.id !~ '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'
            )
            AND c.result->>'evidenceDigest' ~ '^[0-9a-f]{64}$'
            AND NOT (c.result ?| ARRAY['baseline','empty'])
            AND (
              (NOT (c.result ? 'retainedCommit') AND NOT (c.result ? 'retainedRef'))
              OR (
                c.result->>'retainedCommit' ~ '^([0-9a-f]{40}|[0-9a-f]{64})$'
                AND c.result->>'retainedRef'='refs/maister/retained-archives/'||NEW.target_session_id||'/'||(NEW.payload->>'generation')||'/'||c.id
                AND EXISTS (
                  SELECT 1 FROM workspaces w JOIN execution_commands prep
                    ON prep.run_id=w.run_id AND prep.execution_assignment_id=w.preparation_assignment_id
                    AND prep.execution_host_id=w.execution_host_id AND prep.kind='workspace.prepare'
                    AND prep.state='succeeded' AND prep.target_session_id=w.id
                  WHERE w.run_id=c.run_id AND w.execution_workspace_id=c.target_session_id
                    AND prep.payload->>'mode'='ownWorktree'
                )
              )
            )
          ELSE false END
    ) OR EXISTS (
      SELECT 1 FROM execution_commands c
      WHERE c.run_id=NEW.run_id AND c.kind='workspace.release' AND c.state<>'failed'
        AND c.payload->'dispositionId'=NEW.payload->'dispositionId'
    )
  ) THEN
    RAISE EXCEPTION USING ERRCODE = '23514', CONSTRAINT = 'retained_workspace_preservation_required',
      MESSAGE = 'Release requires the matching verified archive and no competing release';
  END IF;
  RETURN NEW;
END $function$;
