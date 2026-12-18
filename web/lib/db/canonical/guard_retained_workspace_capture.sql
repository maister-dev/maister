CREATE OR REPLACE FUNCTION public.guard_retained_workspace_capture()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
BEGIN
  IF TG_OP='DELETE' THEN
    IF OLD.settled_at IS NULL THEN
      RAISE EXCEPTION USING ERRCODE='23514', CONSTRAINT='retained_workspace_capture_pending',
        MESSAGE='An unresolved workspace capture still owns its object and physical workspace';
    END IF;
    RETURN OLD;
  END IF;
  IF TG_OP='UPDATE' THEN
    IF OLD.settled_at IS NOT NULL OR
      (to_jsonb(OLD)-'state'-'settled_at') IS DISTINCT FROM (to_jsonb(NEW)-'state'-'settled_at') OR
      (OLD.state='uncertain' AND NEW.state='claimed') OR
      (NEW.state='sealed' AND NOT EXISTS (
        SELECT 1 FROM media_publications p WHERE p.id=NEW.publication_id AND p.run_id=NEW.run_id AND p.state='available'
      )) THEN
      RAISE EXCEPTION USING ERRCODE='23514', CONSTRAINT='retained_workspace_capture_immutable',
        MESSAGE='Retained capture settlement requires its original claim and verified publication';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.state<>'claimed' OR NEW.expires_at<=clock_timestamp() OR NEW.claimed_at>clock_timestamp()
    OR NOT EXISTS (
      SELECT 1 FROM workspaces w
      JOIN runs r ON r.id=w.run_id
      JOIN execution_assignments a ON a.id=r.execution_assignment_id AND a.run_id=r.id
        AND a.execution_host_id=w.execution_host_id AND a.execution_workspace_id=w.execution_workspace_id
        AND a.state='released'
      JOIN execution_hosts h ON h.id=w.execution_host_id
      LEFT JOIN execution_host_enrollments e ON e.host_id=h.id
      JOIN execution_runtime_objects o ON o.id=NEW.object_id AND o.run_id=r.id
        AND o.execution_host_id=a.execution_host_id AND o.execution_assignment_id=a.id AND o.assignment_epoch=a.epoch
        AND o.state='pending' AND o.generation=1 AND o.kind='diagnostic'
        AND o.logical_name='workspace-attachment' AND o.retention_class='run'
      JOIN media_publications p ON p.id=NEW.publication_id AND p.run_id=r.id
        AND p.state='pending' AND p.source_kind='workspace_capture'
        AND p.producer_scope='user:'||NEW.actor_user_id AND p.request_digest=NEW.request_digest
        AND p.reserved_object_id=NEW.object_id AND p.source_witness->>'base'=w.base_commit
        AND p.source_witness->>'workspaceId'=w.id
        AND p.source_witness->>'assignmentId'=a.id AND p.source_witness->>'executionHostId'=a.execution_host_id
        AND p.source_witness->>'assignmentEpoch'=a.epoch::text
        AND p.source_witness->>'workspaceGeneration'=w.workspace_generation::text
      WHERE w.id=NEW.workspace_id AND w.run_id=NEW.run_id
        AND a.id=NEW.assignment_id AND a.epoch=NEW.assignment_epoch
        AND NEW.host_store_id=CASE WHEN h.kind='outbound' THEN e.store_id
          ELSE h.capabilities->'capabilityEvidence'->>'storeId' END
        AND w.ownership_kind='host_owned' AND w.removed_at IS NULL
        AND w.execution_host_id=NEW.execution_host_id AND w.execution_workspace_id=NEW.workspace_handle
        AND w.workspace_generation=NEW.generation AND w.retained_fence<NEW.fence
        AND NOT EXISTS (
          SELECT 1 FROM retained_workspace_captures current_claim
          WHERE current_claim.workspace_id=w.id AND current_claim.settled_at IS NULL
        )
        AND w.promotion_state<>'claiming' AND w.lifecycle_operation_state<>'claiming'
        AND w.git_recovery_claim IS NULL
        AND r.company_cancellation_intent IS NULL
      FOR UPDATE OF w, o, p
    ) OR EXISTS (
      SELECT 1 FROM execution_commands c
      WHERE c.execution_host_id=NEW.execution_host_id AND c.target_session_id=NEW.workspace_handle
        AND c.kind IN ('workspace.sync','workspace.publish','workspace.preserve','workspace.release')
        AND (c.state NOT IN ('succeeded','failed') OR
          (c.kind IN ('workspace.preserve','workspace.release') AND c.state='succeeded'))
    ) THEN
      RAISE EXCEPTION USING ERRCODE='23514', CONSTRAINT='retained_workspace_capture_owner',
        MESSAGE='Capture requires the unclaimed physical workspace and its original released assignment';
  END IF;
  UPDATE workspaces SET retained_fence=NEW.fence WHERE id=NEW.workspace_id;
  RETURN NEW;
END $function$;
