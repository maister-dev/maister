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
    (NEW.payload->>'disposition' IN ('archive','clean_verified','empty_verified')) IS NOT TRUE OR
    NOT EXISTS (
      SELECT 1 FROM workspaces w JOIN execution_commands prep
        ON prep.run_id=w.run_id AND prep.execution_assignment_id=w.preparation_assignment_id
        AND prep.execution_host_id=w.execution_host_id AND prep.kind='workspace.prepare' AND prep.state='succeeded'
        AND prep.target_session_id=w.id AND prep.result->'workspace' @> jsonb_build_object(
          'handle', w.execution_workspace_id, 'generation', w.workspace_generation, 'mode', prep.payload->>'mode')
      WHERE w.run_id=NEW.run_id AND w.execution_workspace_id=NEW.target_session_id
        AND prep.payload->>'mode'=CASE NEW.payload->>'disposition' WHEN 'archive' THEN 'ownWorktree'
          WHEN 'clean_verified' THEN 'readOnlyCheckout' WHEN 'empty_verified' THEN 'emptyDirectory' END
    ) OR EXISTS (
      SELECT 1 FROM execution_commands c
      WHERE c.run_id=NEW.run_id AND c.execution_host_id=NEW.execution_host_id AND c.target_session_id=NEW.target_session_id
        AND c.kind IN ('workspace.publish', 'workspace.preserve')
        AND (c.state NOT IN ('succeeded','failed') OR c.payload->>'claimId'=NEW.payload->>'claimId'
          OR (c.payload->>'fence')::numeric >= (NEW.payload->>'fence')::numeric)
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
            AND NOT (c.result ?| ARRAY['baseline','empty'])
          WHEN 'clean_verified' THEN NOT (c.result ?| ARRAY['retainedCommit','retainedRef','empty'])
            AND EXISTS (SELECT 1 FROM workspaces w WHERE w.run_id=c.run_id AND w.execution_workspace_id=c.target_session_id
              AND w.base_commit=c.result->>'baseline' AND w.base_commit ~ '^([0-9a-f]{40}|[0-9a-f]{64})$')
          WHEN 'empty_verified' THEN c.result->'empty'='true'::jsonb
            AND NOT (c.result ?| ARRAY['retainedCommit','retainedRef','baseline'])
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
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.require_addressed_workspace_disposal_receipt()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
BEGIN
  IF OLD.ownership_kind = 'host_owned' AND OLD.removed_at IS NULL AND NEW.removed_at IS NOT NULL AND
    (NEW.removal_kind IS NULL OR NEW.removal_kind IN ('archive','drop','discard','retention_gc','reconciliation'))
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
        AND NOT (released.result ?| ARRAY['retainedCommit','retainedRef','baseline','empty'])
        AND CASE released.payload->>'disposition'
          WHEN 'archive' THEN released.result->>'gitRegistration'='removed'
            AND preserved.result->>'retainedCommit'=NEW.archived_commit
            AND NEW.archived_commit ~ '^([0-9a-f]{40}|[0-9a-f]{64})$' AND NEW.preservation_outcome='snapshot_created'
            AND preserved.result->>'retainedRef'='refs/maister/retained-archives/'||OLD.execution_workspace_id||'/'||OLD.workspace_generation||'/'||preserved.id
            AND NOT (preserved.result ?| ARRAY['baseline','empty'])
          WHEN 'clean_verified' THEN released.result->>'gitRegistration'='removed'
            AND NEW.archived_commit IS NULL AND NEW.preservation_outcome='not_needed'
            AND preserved.result->>'baseline'=OLD.base_commit AND OLD.base_commit ~ '^([0-9a-f]{40}|[0-9a-f]{64})$'
            AND NOT (preserved.result ?| ARRAY['retainedCommit','retainedRef','empty'])
          WHEN 'empty_verified' THEN released.result->>'gitRegistration'='never_registered'
            AND NEW.archived_commit IS NULL AND NEW.preservation_outcome='not_needed'
            AND preserved.result->'empty'='true'::jsonb
            AND NOT (preserved.result ?| ARRAY['retainedCommit','retainedRef','baseline'])
          ELSE false END
        AND NEW.removal_kind=OLD.lifecycle_operation_name
    ) THEN
    RAISE EXCEPTION USING ERRCODE = '23514', CONSTRAINT = 'addressed_workspace_disposal_receipt',
      MESSAGE = 'An addressed workspace can only be marked removed from its verified disposal receipt';
  END IF;
  RETURN NEW;
END $function$;
