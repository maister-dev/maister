SET CONSTRAINTS ALL IMMEDIATE;--> statement-breakpoint
ALTER TABLE "workspaces" DROP CONSTRAINT "workspaces_preservation_outcome_check";--> statement-breakpoint
CREATE INDEX "execution_runtime_objects_diagnostic_available_idx" ON "execution_runtime_objects" USING btree ("run_id") WHERE "execution_runtime_objects"."kind" = 'diagnostic' AND "execution_runtime_objects"."state" = 'available';--> statement-breakpoint
ALTER TABLE "workspaces" ADD CONSTRAINT "workspaces_preservation_outcome_check" CHECK ("workspaces"."preservation_outcome" IS NULL OR "workspaces"."preservation_outcome" IN ('not_needed', 'ref_created', 'snapshot_created', 'diagnostic_archived', 'legacy_unknown'));
--> statement-breakpoint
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
--> statement-breakpoint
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
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.guard_retained_workspace_publication()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF (OLD.kind = 'workspace.publish' OR NEW.kind = 'workspace.publish') AND
      ROW(OLD.kind, OLD.run_id, OLD.execution_host_id, OLD.execution_assignment_id,
          OLD.assignment_epoch, OLD.target_session_id, OLD.payload, OLD.created_at)
      IS DISTINCT FROM
      ROW(NEW.kind, NEW.run_id, NEW.execution_host_id, NEW.execution_assignment_id,
          NEW.assignment_epoch, NEW.target_session_id, NEW.payload, NEW.created_at)
    THEN
      RAISE EXCEPTION USING ERRCODE = '23514', CONSTRAINT = 'retained_workspace_publication_owner',
        MESSAGE = 'Retained publication request is immutable';
    END IF;
    IF NEW.kind <> 'workspace.publish' OR OLD.kind = 'workspace.publish' THEN RETURN NEW; END IF;
  END IF;
  IF NEW.kind <> 'workspace.publish' THEN RETURN NEW; END IF;
  IF EXISTS (
    SELECT 1 FROM runs r WHERE r.id = NEW.run_id AND r.agent_kind = 'operational'
  ) THEN
    RAISE EXCEPTION USING ERRCODE = '23514', CONSTRAINT = 'operational_delivery_forbidden',
      MESSAGE = 'Operational runs cannot publish retained workspaces';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM workspaces w JOIN runs r ON r.id=w.run_id JOIN execution_assignments a
      ON a.id = NEW.execution_assignment_id AND a.run_id = w.run_id
        AND a.execution_host_id = w.execution_host_id
        AND a.execution_workspace_id = w.execution_workspace_id AND a.epoch = NEW.assignment_epoch
        AND a.state = 'released' AND r.execution_assignment_id = a.id
    WHERE w.run_id = NEW.run_id AND w.execution_host_id = NEW.execution_host_id
      AND w.execution_workspace_id = NEW.target_session_id AND w.ownership_kind = 'host_owned'
      AND w.removed_at IS NULL AND w.workspace_generation::text = NEW.payload->>'generation'
      AND w.promotion_state = 'claiming' AND w.promotion_attempt_id = NEW.payload->>'claimId'
      AND w.lifecycle_operation_state <> 'claiming' AND w.git_recovery_claim IS NULL
      AND r.agent_kind IS DISTINCT FROM 'operational'
      AND w.retained_fence < (CASE WHEN NEW.payload->>'fence' ~ '^[1-9][0-9]{0,15}$' THEN (NEW.payload->>'fence')::numeric END)
    FOR UPDATE OF w
  ) OR EXISTS (
    SELECT 1 FROM execution_commands c
    WHERE c.kind IN ('workspace.publish', 'workspace.preserve', 'workspace.sync') AND c.execution_host_id = NEW.execution_host_id
      AND c.target_session_id = NEW.target_session_id AND (
        c.payload->>'claimId' = NEW.payload->>'claimId' OR
        (c.kind='workspace.preserve' AND c.state='succeeded') OR
        (CASE WHEN c.payload->>'fence' ~ '^[1-9][0-9]{0,15}$' THEN (c.payload->>'fence')::numeric END)
          >= (CASE WHEN NEW.payload->>'fence' ~ '^[1-9][0-9]{0,15}$' THEN (NEW.payload->>'fence')::numeric END) OR
        c.state NOT IN ('succeeded', 'failed')
      )
  ) THEN
    RAISE EXCEPTION USING ERRCODE = '23514', CONSTRAINT = 'retained_workspace_publication_owner',
      MESSAGE = 'Publication requires an exclusive retained workspace claim and a fresh fence';
  END IF;
  RETURN NEW;
END $function$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.guard_retained_workspace_sync()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
DECLARE
  probe_id text := NEW.payload->>'resolverProbeId';
  prepare_id text := NEW.payload->'resolver'->>'commandId';
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF (NEW.kind = 'workspace.sync' OR OLD.kind = 'workspace.sync')
      AND ROW(OLD.kind, OLD.run_id, OLD.execution_host_id, OLD.execution_assignment_id,
              OLD.assignment_epoch, OLD.target_session_id, OLD.payload, OLD.created_at)
      IS DISTINCT FROM
          ROW(NEW.kind, NEW.run_id, NEW.execution_host_id, NEW.execution_assignment_id,
              NEW.assignment_epoch, NEW.target_session_id, NEW.payload, NEW.created_at)
    THEN
      RAISE EXCEPTION USING ERRCODE = '23514', CONSTRAINT = 'retained_workspace_sync_owner',
        MESSAGE = 'Retained sync request is immutable';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.kind NOT IN ('workspace.sync', 'workspace.publish', 'workspace.preserve') THEN RETURN NEW; END IF;
  IF NEW.kind = 'workspace.sync' AND EXISTS (
    SELECT 1 FROM runs r WHERE r.id = NEW.run_id AND r.agent_kind = 'operational'
  ) THEN
    RAISE EXCEPTION USING ERRCODE = '23514', CONSTRAINT = 'operational_delivery_forbidden',
      MESSAGE = 'Operational runs cannot sync retained workspaces';
  END IF;
  IF NEW.kind = 'workspace.sync' AND NOT EXISTS (
    SELECT 1 FROM workspaces w
    JOIN runs r ON r.id=w.run_id
    JOIN run_sync_attempts s ON s.workspace_id=w.id AND s.run_id=w.run_id AND s.id=w.lifecycle_operation_attempt_id
    JOIN execution_assignments a ON a.id=NEW.execution_assignment_id AND a.run_id=w.run_id
      AND a.execution_host_id=w.execution_host_id AND a.execution_workspace_id=w.execution_workspace_id
      AND a.epoch=NEW.assignment_epoch AND a.state='released'
    WHERE w.run_id=NEW.run_id AND w.execution_host_id=NEW.execution_host_id AND w.execution_workspace_id=NEW.target_session_id
      AND w.ownership_kind='host_owned' AND w.removed_at IS NULL AND to_jsonb(w.workspace_generation)=NEW.payload->'generation'
      AND r.execution_assignment_id=a.id AND r.status=w.lifecycle_operation_expected_run_status
      AND w.promotion_state<>'claiming' AND w.git_recovery_claim IS NULL
      AND w.lifecycle_operation_state='claiming' AND w.lifecycle_operation_name='sync'
      AND w.lifecycle_operation_attempt_id=NEW.payload->>'claimId'
      AND NEW.payload->>'fence' ~ '^[1-9][0-9]{0,15}$'
      AND s.strategy=NEW.payload->>'strategy'
      AND ((prepare_id IS NULL AND s.phase='starting' AND s.mode='mechanical')
        OR (prepare_id IS NOT NULL AND ((s.phase='verifying' AND s.mode='agent'
          AND (NEW.payload->'resolver'->>'action'='abort' OR s.error_code IS NULL))
          OR (NEW.payload->'resolver'->>'action'='abort' AND s.phase='starting' AND s.mode='mechanical'))))
      AND s.head_sha_before=NEW.payload->'expected'->>'head'
      AND s.target_sha=NEW.payload->'expected'->>'priorTarget'
      AND NEW.payload->'expected'->>'remoteId'=r.project_id
    FOR UPDATE OF w
  ) THEN
    RAISE EXCEPTION USING ERRCODE = '23514', CONSTRAINT = 'retained_workspace_sync_owner',
      MESSAGE = 'Sync requires the held operation, matching attempt and released owner';
  END IF;
  IF NEW.kind='workspace.sync' AND (
    (probe_id IS NOT NULL) IS DISTINCT FROM COALESCE(NEW.payload->>'onConflict'='prepareResolver', false)
    OR (probe_id IS NOT NULL AND prepare_id IS NOT NULL)
    OR (NEW.payload ? 'resolver' AND (prepare_id IS NULL
      OR COALESCE(NEW.payload->'resolver'->>'action', '') NOT IN ('verify','abort')))
    OR ((probe_id IS NOT NULL OR prepare_id IS NOT NULL) AND NOT EXISTS (
      SELECT 1 FROM execution_commands c
      WHERE c.id=COALESCE(probe_id,prepare_id) AND c.kind='workspace.sync'
        AND c.run_id=NEW.run_id AND c.execution_host_id=NEW.execution_host_id
        AND c.target_session_id=NEW.target_session_id AND c.state='succeeded'
        AND c.result ? 'eventId' AND c.result ? 'conflictedFiles'
        AND c.payload->'claimId'=NEW.payload->'claimId'
        AND c.payload->'generation'=NEW.payload->'generation'
        AND c.payload->'strategy'=NEW.payload->'strategy'
        AND c.payload->'expected'=NEW.payload->'expected'
        AND c.payload->'publish' IS NOT DISTINCT FROM NEW.payload->'publish'
        AND (CASE WHEN c.payload->>'fence' ~ '^[1-9][0-9]{0,15}$' THEN (c.payload->>'fence')::numeric END)
            < (CASE WHEN NEW.payload->>'fence' ~ '^[1-9][0-9]{0,15}$' THEN (NEW.payload->>'fence')::numeric END)
        AND ((probe_id IS NOT NULL AND c.payload ? 'resolverIntent')
          OR (prepare_id IS NOT NULL AND c.result ? 'resolverPrepared'
            AND c.payload->>'onConflict'='prepareResolver'))
    ))
  ) THEN
    RAISE EXCEPTION USING ERRCODE='23514', CONSTRAINT='retained_workspace_sync_owner',
      MESSAGE='Resolver requires its exact prior workspace command and verified conflict';
  END IF;
  IF EXISTS (
    SELECT 1 FROM execution_commands c
    WHERE c.kind IN ('workspace.sync', 'workspace.publish', 'workspace.preserve')
      AND (NEW.kind='workspace.sync' OR c.kind='workspace.sync')
      AND c.execution_host_id=NEW.execution_host_id AND c.target_session_id=NEW.target_session_id
      AND (c.state NOT IN ('succeeded','failed') OR (c.payload->>'claimId'=NEW.payload->>'claimId'
        AND NOT COALESCE((c.id=COALESCE(probe_id,'') OR c.id=COALESCE(prepare_id,'')
          OR (prepare_id IS NOT NULL AND c.payload ? 'resolverIntent')
          OR (prepare_id IS NOT NULL AND NEW.payload->'resolver'->>'action'='abort'
            AND c.payload->'resolver'->>'commandId'=prepare_id
            AND c.payload->'resolver'->>'action'='verify' AND c.state='failed'
            AND c.last_error ? 'eventId')), false))
        OR (CASE WHEN c.payload->>'fence' ~ '^[1-9][0-9]{0,15}$' THEN (c.payload->>'fence')::numeric END)
           >= (CASE WHEN NEW.payload->>'fence' ~ '^[1-9][0-9]{0,15}$' THEN (NEW.payload->>'fence')::numeric END))
  ) THEN
    RAISE EXCEPTION USING ERRCODE = '23514', CONSTRAINT = 'retained_workspace_sync_owner',
      MESSAGE = 'Sync and other operations require one fresh workspace fence';
  END IF;
  RETURN NEW;
END $function$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.guard_execution_command_request()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
DECLARE
  c execution_commands%ROWTYPE;
  digest_input jsonb;
  ref text;
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF EXISTS (SELECT 1 FROM execution_commands WHERE id = OLD.command_id AND retired_at IS NULL) THEN
      RAISE EXCEPTION USING ERRCODE = '23514', CONSTRAINT = 'private_command_unsettled',
        MESSAGE = 'An unretired command needs its original private request';
    END IF;
    RETURN OLD;
  END IF;
  IF TG_OP = 'UPDATE' THEN
    RAISE EXCEPTION USING ERRCODE = '23514', CONSTRAINT = 'private_command_immutable',
      MESSAGE = 'A private command request is immutable';
  END IF;
  SELECT * INTO c FROM execution_commands
    WHERE id = NEW.command_id AND payload->'privateRequestVersion' = '1'::jsonb
    FOR UPDATE;
  IF NOT FOUND OR c.kind <> NEW.kind OR NEW.request_version <> 1
    OR c.retired_at IS NOT NULL OR c.state <> 'queued' OR c.attempts <> 0
    OR (c.target_session_id IS NULL) <> (NEW.kind = 'mcp.prepare')
    OR NOT EXISTS (
      SELECT 1 FROM execution_assignments a WHERE a.id = c.execution_assignment_id
        AND a.execution_host_id = c.execution_host_id AND a.run_id = c.run_id
        AND a.epoch = c.assignment_epoch
    ) THEN
    RAISE EXCEPTION USING ERRCODE = '23514', CONSTRAINT = 'private_command_owner',
      MESSAGE = 'A new private command requires its matching owner and target';
  END IF;
  digest_input := jsonb_build_object('version', NEW.request_version, 'commandId', c.id,
    'kind', c.kind, 'hostId', c.execution_host_id, 'runId', c.run_id,
    'assignmentId', c.execution_assignment_id, 'assignmentEpoch', c.assignment_epoch,
    'target', c.target_session_id, 'issuedAt', to_char(c.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'payload', NEW.payload);
  IF task_launch_admission_digest(digest_input) IS DISTINCT FROM NEW.request_sha256
    OR NEW.payload ?| ARRAY['credential','credentials','token','env','headers','authorization']
    OR (NEW.kind = 'session.steer' AND
        (NEW.payload->>'parentCommandId' IS DISTINCT FROM c.payload->>'parentCommandId'
          OR NEW.payload - ARRAY['parentCommandId','contentBlocks'] <> '{}'::jsonb
          OR jsonb_typeof(NEW.payload->'contentBlocks') IS DISTINCT FROM 'array'))
    OR (NEW.kind = 'mcp.prepare' AND
        (NEW.payload->>'artifactDigest' IS DISTINCT FROM c.payload->>'artifactDigest'
          OR NEW.payload - ARRAY['refId','artifactDigest','packageName','registryName','version','runtime','integrity','executable'] <> '{}'::jsonb))
    OR (NEW.kind = 'workspace.publication' AND
        (NEW.payload->>'action' IS DISTINCT FROM c.payload->>'action'
          OR NEW.payload->>'remote' IS DISTINCT FROM 'origin'
          OR NEW.payload - ARRAY['action','remote','headRef','expectedHead','expectedRemoteHead','repoIdentity','baseRef','title','body','draft'] <> '{}'::jsonb))
  THEN
    RAISE EXCEPTION USING ERRCODE = '23514', CONSTRAINT = 'private_command_digest',
      MESSAGE = 'Private command identity or request digest mismatch';
  END IF;
  IF NEW.kind = 'workspace.publication' AND EXISTS (
    SELECT 1 FROM runs r WHERE r.id = c.run_id AND r.agent_kind = 'operational'
  ) THEN
    RAISE EXCEPTION USING ERRCODE = '23514', CONSTRAINT = 'operational_delivery_forbidden',
      MESSAGE = 'Operational runs cannot publish retained workspaces';
  END IF;
  IF NEW.kind = 'session.steer' THEN
    FOR ref IN SELECT DISTINCT block->>'objectId' FROM jsonb_array_elements(NEW.payload->'contentBlocks') block
      WHERE block->>'type' = 'runtime_object' ORDER BY 1
    LOOP
      PERFORM 1 FROM execution_runtime_objects o WHERE o.id = ref
        AND o.run_id = c.run_id AND o.execution_host_id = c.execution_host_id
        AND o.execution_assignment_id = c.execution_assignment_id AND o.assignment_epoch = c.assignment_epoch
        AND o.state = 'available' FOR UPDATE;
      IF NOT FOUND THEN
        RAISE EXCEPTION USING ERRCODE = '23514', CONSTRAINT = 'private_command_object_owner',
          MESSAGE = 'Steering requires a sealed object under the original owner';
      END IF;
    END LOOP;
  END IF;
  RETURN NEW;
END $function$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.check_operational_run_state()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
DECLARE
  receipt jsonb := NEW.operational_terminal;
  cleanup jsonb := NEW.operational_cleanup;
  baseline jsonb := NEW.operational_integrity_baseline;
  is_company_flow boolean := (NEW.run_kind = 'flow' AND NEW.company_id IS NOT NULL);
  baseline_changed boolean := (TG_OP = 'INSERT' OR NEW.operational_integrity_baseline IS DISTINCT FROM OLD.operational_integrity_baseline);
BEGIN
  IF NEW.agent_kind IS DISTINCT FROM 'operational' AND NOT (is_company_flow AND (baseline IS NOT NULL OR cleanup IS NOT NULL)) THEN
    RETURN NEW;
  END IF;
  IF baseline IS NOT NULL THEN
    IF baseline->'version' = '3'::jsonb THEN
      IF NOT operational_host_baseline_v3_valid(baseline) THEN
        RAISE EXCEPTION 'invalid operational V3 integrity baseline' USING ERRCODE='23514', CONSTRAINT='runs_operational_baseline_check';
      END IF;
      IF baseline_changed THEN
        IF current_setting('maister.remote_operational_writer', true) IS DISTINCT FROM 'v1' THEN
          RAISE EXCEPTION 'Remote operational writer capability v1 is required'
            USING ERRCODE = '23514', CONSTRAINT = 'remote_operational_writer_required';
        END IF;
        IF NOT EXISTS (
          SELECT 1 FROM operational_integrity_observations obs
          WHERE obs.id = baseline->>'observationId'
            AND obs.run_id = NEW.id
            AND obs.resource_id = baseline->'owner'->>'resourceId'
            AND obs.verdict = 'clean'
            AND obs.generation = (baseline->>'generation')::integer
            AND obs.baseline_digest = baseline->>'baselineDigest'
            AND obs.materialization_digest IS NOT DISTINCT FROM (baseline->>'materializationDigest')
            AND obs.context_vector_digest IS NOT DISTINCT FROM (baseline->>'contextVectorDigest')
            AND ((obs.generation = 0 AND obs.stage = 'capture') OR (obs.generation > 0 AND obs.stage = 'advance'))
        ) THEN
          RAISE EXCEPTION 'V3 operational baseline requires a matching committed clean observation'
            USING ERRCODE = '23514', CONSTRAINT = 'runs_operational_baseline_immutable';
        END IF;
      END IF;
    ELSIF NOT (
      jsonb_typeof(baseline) = 'object' AND baseline ?& ARRAY['version','generation','resourceKind','capturedAt','head','branch','indexDigest','source','platform'] AND
      baseline->>'generation' ~ '^[0-9]{1,9}$' AND jsonb_typeof(baseline->'generation') = 'number' AND
      baseline->>'resourceKind' IN ('worktree','ephemeral_checkout','plain_directory','shared_repository') AND
      pg_input_is_valid(baseline->>'capturedAt', 'timestamp with time zone')
    ) IS TRUE THEN
      RAISE EXCEPTION 'invalid operational integrity baseline' USING ERRCODE='23514', CONSTRAINT='runs_operational_baseline_check';
    END IF;
  END IF;
  IF NEW.agent_kind = 'operational' AND receipt IS NOT NULL THEN
    IF NOT (receipt ?& ARRAY['version','status','cause','effectiveOutcome','successful','validation','integrity','baselineGeneration','resultRevision','reasonCodes','evidenceIds'] AND
      length(receipt->>'cause') BETWEEN 1 AND 256 AND
      (receipt->'resultRevision' = 'null'::jsonb OR jsonb_typeof(receipt->'resultRevision') = 'number' AND receipt->>'resultRevision' ~ '^[1-9][0-9]{0,8}$') AND
      CASE NEW.status
        WHEN 'Done' THEN receipt->>'effectiveOutcome' = 'success'
        WHEN 'Failed' THEN receipt->>'effectiveOutcome' IN ('partial','blocked','failed')
        WHEN 'Crashed' THEN receipt->>'effectiveOutcome' = 'crashed'
        WHEN 'Abandoned' THEN receipt->>'effectiveOutcome' = 'cancelled'
        ELSE false
      END) IS TRUE THEN
      RAISE EXCEPTION 'invalid operational terminal decision' USING ERRCODE='23514', CONSTRAINT='runs_operational_terminal_check';
    END IF;
  END IF;
  IF cleanup IS NOT NULL THEN
    IF NOT (cleanup ?& ARRAY['version','resourceKind','workspace','state','revision','armedAt','attempts','dueAt','errorCode','evidenceIds','removedAt','releasedAt','lease','rearmReceipt'] AND
      NEW.status IN ('Done','Failed','Crashed','Abandoned') AND
      pg_input_is_valid(cleanup->>'armedAt', 'timestamp with time zone') AND
      (cleanup->'dueAt' = 'null'::jsonb OR pg_input_is_valid(cleanup->>'dueAt', 'timestamp with time zone')) AND
      ((cleanup->>'resourceKind' <> 'worktree' AND NOT EXISTS (SELECT 1 FROM workspaces w WHERE w.run_id = NEW.id)) OR cleanup->'lease' = 'null'::jsonb) AND
      (cleanup->'lease' = 'null'::jsonb OR
        length(cleanup->'lease'->>'id') > 0 AND length(cleanup->'lease'->>'owner') > 0 AND pg_input_is_valid(cleanup->'lease'->>'expiresAt', 'timestamp with time zone'))
    ) IS TRUE THEN
      RAISE EXCEPTION 'invalid operational cleanup intent' USING ERRCODE='23514', CONSTRAINT='runs_operational_cleanup_check';
    END IF;
  END IF;
  RETURN NEW;
END $function$;
