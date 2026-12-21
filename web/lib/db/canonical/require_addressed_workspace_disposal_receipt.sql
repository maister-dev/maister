CREATE OR REPLACE FUNCTION public.require_addressed_workspace_disposal_receipt()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
BEGIN
  IF OLD.ownership_kind = 'host_owned' AND OLD.removed_at IS NULL AND NEW.removed_at IS NOT NULL AND
    (NEW.removal_kind IS NULL OR NEW.removal_kind IN ('archive','drop','discard','retention_gc','reconciliation'))
    AND NOT (
      OLD.execution_workspace_id IS NULL
      AND NEW.removal_kind IN ('reconciliation','retention_gc')
      AND NEW.preservation_outcome = 'not_needed'
      AND NEW.archived_commit IS NULL
      AND EXISTS (
        SELECT 1 FROM execution_commands prep
        WHERE prep.run_id = OLD.run_id
          AND prep.execution_host_id = OLD.execution_host_id
          AND prep.execution_assignment_id = OLD.preparation_assignment_id
          AND prep.target_session_id = OLD.id
          AND prep.kind = 'workspace.prepare'
          AND prep.state = 'failed'
      )
      AND NOT EXISTS (
        SELECT 1 FROM execution_commands prep
        WHERE prep.run_id = OLD.run_id
          AND prep.execution_host_id = OLD.execution_host_id
          AND prep.execution_assignment_id = OLD.preparation_assignment_id
          AND prep.target_session_id = OLD.id
          AND prep.kind = 'workspace.prepare'
          AND prep.state = 'succeeded'
      )
    )
    AND NOT EXISTS (
      SELECT 1 FROM execution_commands released
      JOIN execution_commands preserved ON preserved.id=released.payload->>'dispositionId'
        AND preserved.kind='workspace.preserve' AND preserved.state='succeeded'
      WHERE released.kind='workspace.release' AND released.state='succeeded'
        AND released.run_id=OLD.run_id AND released.execution_host_id=OLD.execution_host_id
        AND released.target_session_id=OLD.execution_workspace_id
        AND released.payload->>'claimId'=OLD.lifecycle_operation_attempt_id
        AND released.payload->'generation'=to_jsonb(OLD.workspace_generation)
        AND released.payload->'fence'=to_jsonb(OLD.retained_fence)
        AND preserved.run_id=released.run_id AND preserved.execution_host_id=released.execution_host_id
        AND preserved.target_session_id=released.target_session_id
        AND preserved.execution_assignment_id=released.execution_assignment_id AND preserved.assignment_epoch=released.assignment_epoch
        AND preserved.payload=(released.payload - 'proof' - 'dispositionId')
        AND jsonb_typeof(released.payload->'proof')='string'
        AND released.payload->>'proof' ~ '^[0-9a-f]{64}$'
        AND preserved.result @> (released.payload || jsonb_build_object('handle',OLD.execution_workspace_id))
        AND released.result @> (released.payload || jsonb_build_object('handle',OLD.execution_workspace_id,'removed',true))
        AND NOT (released.result ?| ARRAY['retainedCommit','retainedRef','baseline','empty','diagnosticManifestId','evidenceObjectIds','evidenceDigest'])
        AND CASE released.payload->>'disposition'
          WHEN 'archive' THEN released.result->>'gitRegistration'='removed'
            AND preserved.result->>'retainedCommit'=NEW.archived_commit
            AND NEW.archived_commit ~ '^([0-9a-f]{40}|[0-9a-f]{64})$' AND NEW.preservation_outcome='snapshot_created'
            AND preserved.result->>'retainedRef'='refs/maister/retained-archives/'||OLD.execution_workspace_id||'/'||OLD.workspace_generation||'/'||preserved.id
            AND NOT (preserved.result ?| ARRAY['baseline','empty','diagnosticManifestId','evidenceObjectIds','evidenceDigest'])
          WHEN 'clean_verified' THEN released.result->>'gitRegistration'='removed'
            AND NEW.archived_commit IS NULL AND NEW.preservation_outcome='not_needed'
            AND preserved.result->>'baseline'=OLD.base_commit AND OLD.base_commit ~ '^([0-9a-f]{40}|[0-9a-f]{64})$'
            AND NOT (preserved.result ?| ARRAY['retainedCommit','retainedRef','empty','diagnosticManifestId','evidenceObjectIds','evidenceDigest'])
          WHEN 'empty_verified' THEN released.result->>'gitRegistration'='never_registered'
            AND NEW.archived_commit IS NULL AND NEW.preservation_outcome='not_needed'
            AND preserved.result->'empty'='true'::jsonb
            AND NOT (preserved.result ?| ARRAY['retainedCommit','retainedRef','baseline','diagnosticManifestId','evidenceObjectIds','evidenceDigest'])
          WHEN 'diagnostic_archive' THEN NEW.preservation_outcome='diagnostic_archived'
            AND preserved.result->>'diagnosticManifestId' ~ '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'
            AND jsonb_typeof(preserved.result->'evidenceObjectIds')='array'
            AND jsonb_array_length(preserved.result->'evidenceObjectIds') >= 1
            AND preserved.result->'evidenceObjectIds' @> jsonb_build_array(preserved.result->'diagnosticManifestId')
            AND NOT EXISTS (
              SELECT 1 FROM jsonb_array_elements_text(preserved.result->'evidenceObjectIds') elem(id)
              WHERE elem.id !~ '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'
            )
            AND preserved.result->>'evidenceDigest' ~ '^[0-9a-f]{64}$'
            AND NOT (preserved.result ?| ARRAY['baseline','empty'])
            AND EXISTS (
              SELECT 1 FROM execution_commands prep
              WHERE prep.run_id=OLD.run_id AND prep.execution_assignment_id=OLD.preparation_assignment_id
                AND prep.execution_host_id=OLD.execution_host_id AND prep.kind='workspace.prepare'
                AND prep.state='succeeded' AND prep.target_session_id=OLD.id
                AND (
                  (prep.payload->>'mode'='emptyDirectory'
                    AND released.result->>'gitRegistration'='never_registered'
                    AND NEW.archived_commit IS NULL
                    AND NOT (preserved.result ? 'retainedCommit') AND NOT (preserved.result ? 'retainedRef'))
                  OR (prep.payload->>'mode'='readOnlyCheckout'
                    AND released.result->>'gitRegistration'='removed'
                    AND NEW.archived_commit IS NULL
                    AND NOT (preserved.result ? 'retainedCommit') AND NOT (preserved.result ? 'retainedRef'))
                  OR (prep.payload->>'mode'='ownWorktree'
                    AND released.result->>'gitRegistration'='removed'
                    AND (
                      (NEW.archived_commit IS NULL AND NOT (preserved.result ? 'retainedCommit') AND NOT (preserved.result ? 'retainedRef'))
                      OR (
                        preserved.result->>'retainedCommit'=NEW.archived_commit
                        AND NEW.archived_commit ~ '^([0-9a-f]{40}|[0-9a-f]{64})$'
                        AND preserved.result->>'retainedRef'='refs/maister/retained-archives/'||OLD.execution_workspace_id||'/'||OLD.workspace_generation||'/'||preserved.id
                      )
                    ))
                )
            )
          ELSE false END
        AND NEW.removal_kind=OLD.lifecycle_operation_name
    ) THEN
    RAISE EXCEPTION USING ERRCODE = '23514', CONSTRAINT = 'addressed_workspace_disposal_receipt',
      MESSAGE = 'An addressed workspace can only be marked removed from its verified disposal receipt';
  END IF;
  RETURN NEW;
END $function$;
