CREATE OR REPLACE FUNCTION public.guard_workspace_git_command()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF OLD.kind IN ('workspace.checkpoint', 'workspace.restore') AND
      (NEW.kind, NEW.run_id, NEW.execution_assignment_id, NEW.execution_host_id, NEW.assignment_epoch,
       NEW.target_session_id, NEW.payload) IS DISTINCT FROM
      (OLD.kind, OLD.run_id, OLD.execution_assignment_id, OLD.execution_host_id, OLD.assignment_epoch,
       OLD.target_session_id, OLD.payload)
    THEN
      RAISE EXCEPTION 'Workspace Git command identity is immutable'
        USING ERRCODE = '23514', CONSTRAINT = 'workspace_git_command_immutable';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.kind NOT IN ('workspace.checkpoint', 'workspace.restore') THEN RETURN NEW; END IF;
  PERFORM 1 FROM runs WHERE id = NEW.run_id FOR NO KEY UPDATE;
  IF NEW.payload ? 'recovery' THEN
    IF NOT EXISTS (
      SELECT 1 FROM runs r
      JOIN execution_assignments a ON a.run_id=r.id AND a.id=r.execution_assignment_id
      JOIN workspaces w ON w.run_id=r.id AND w.project_id=r.project_id
      JOIN execution_hosts h ON h.id=w.execution_host_id
      LEFT JOIN execution_host_enrollments e ON e.host_id=h.id AND e.credential_revoked_at IS NULL
      WHERE r.id=NEW.run_id AND r.run_kind='flow' AND r.company_cancellation_intent IS NULL
        AND a.id=NEW.execution_assignment_id AND a.epoch=NEW.assignment_epoch
        AND a.execution_host_id=NEW.execution_host_id AND a.addressed_stop_requested_at IS NULL
        AND w.ownership_kind='host_owned' AND w.removed_at IS NULL AND w.archived_at IS NULL
        AND w.execution_host_id=a.execution_host_id AND w.execution_workspace_id=a.execution_workspace_id
        AND w.execution_workspace_id=NEW.target_session_id AND w.promotion_state<>'claiming'
        AND w.lifecycle_operation_state<>'claiming' AND h.retired_at IS NULL
        AND w.git_recovery_claim->>'commandId'=NEW.id
        AND w.git_recovery_claim->'recovery'=NEW.payload->'recovery'
        AND to_jsonb(w.workspace_generation)=NEW.payload->'generation'
        AND NEW.payload->'recovery'->>'variant'='workspace.git.recovery.v1'
        AND NEW.payload->'recovery'->>'runId'=r.id
        AND NEW.payload->'recovery'->>'hostId'=h.id
        AND NEW.payload->'recovery'->>'storeId'=CASE WHEN h.kind='outbound' THEN e.store_id ELSE h.capabilities->'capabilityEvidence'->>'storeId' END
        AND NEW.payload->'recovery'->>'assignmentId'=a.id
        AND NEW.payload->'recovery'->'assignmentEpoch'=to_jsonb(a.epoch)
        AND NEW.payload->'recovery'->'fence'=to_jsonb(w.retained_fence)
        AND NEW.payload->'recovery'->>'actorId'<>''
        AND NEW.payload->'recovery'->>'claimId'<>''
        AND NEW.payload->'recovery'->>'expectedTree' ~ '^([0-9a-f]{40}|[0-9a-f]{64})$'
        AND NOT (NEW.payload ? 'policy')
        AND (
          (
            r.status IN ('NeedsInput','NeedsInputIdle') AND a.state IN ('active','released')
            AND EXISTS (
              SELECT 1 FROM hitl_requests pause
              JOIN gate_chat_turns chat ON chat.hitl_request_id=pause.id AND chat.run_id=pause.run_id
              JOIN gate_chat_messages msg ON msg.id=chat.user_message_id AND msg.run_id=pause.run_id
              JOIN node_attempts n ON n.run_id=pause.run_id AND n.node_id=pause.step_id
              WHERE pause.id=NEW.payload->'recovery'->>'claimId' AND pause.run_id=r.id
                AND pause.kind IN ('human','form') AND pause.responded_at IS NULL AND pause.response IS NULL
                AND pause.superseded_at IS NULL AND pause.step_id=r.current_step_id
                AND n.id=w.git_recovery_claim->>'attemptId' AND n.status='NeedsInput'
                AND chat.id=w.git_recovery_claim->>'turnId' AND chat.state='pending'
                AND msg.hitl_request_id=pause.id AND msg.author_user_id=NEW.payload->'recovery'->>'actorId'
            )
            AND (
              (NEW.kind='workspace.checkpoint' AND NEW.payload->'recovery'->>'action'='gate_chat_baseline'
               AND NEW.payload->'recovery'->>'checkpointId'=NEW.id
               AND NEW.payload->'recovery'->>'expectedHead' ~ '^([0-9a-f]{40}|[0-9a-f]{64})$'
               AND NEW.payload->'recovery'->>'indexDigest' ~ '^[0-9a-f]{64}$'
               AND NOT EXISTS (
                 SELECT 1 FROM execution_commands prior
                 WHERE prior.run_id=r.id AND prior.kind='workspace.checkpoint'
                   AND prior.state <> 'failed'
                   AND prior.payload->'recovery'->>'action'='gate_chat_baseline'
                   AND prior.payload->'recovery'->>'claimId'=NEW.payload->'recovery'->>'claimId'
                   AND NOT EXISTS (
                     SELECT 1 FROM execution_commands dirty
                     WHERE dirty.run_id=r.id AND dirty.kind='workspace.checkpoint' AND dirty.state='succeeded'
                       AND dirty.payload->'recovery'->>'action'='dirty_resolution'
                       AND dirty.payload->'recovery'->>'claimId'=NEW.payload->'recovery'->>'claimId'
                       AND (dirty.payload->'recovery'->>'fence')::bigint > (prior.payload->'recovery'->>'fence')::bigint
                   )
               ))
              OR (NEW.kind='workspace.restore' AND NEW.payload->'recovery'->>'action'='gate_chat_rollback'
                AND NEW.payload->'recovery'->>'checkpointId'=NEW.payload->>'checkpointId'
                AND EXISTS (
                  SELECT 1 FROM execution_commands base
                  WHERE base.id=NEW.payload->>'checkpointId'
                    AND base.run_id=r.id AND base.kind='workspace.checkpoint' AND base.state='succeeded'
                    AND base.payload->'recovery'->>'action'='gate_chat_baseline'
                    AND base.payload->'recovery'->>'claimId'=NEW.payload->'recovery'->>'claimId'
                    AND base.payload->'recovery'->>'storeId'=NEW.payload->'recovery'->>'storeId'
                    AND base.result->>'tree'=NEW.payload->'recovery'->>'expectedTree'
                    AND NOT EXISTS (
                      SELECT 1 FROM execution_commands dirty
                      WHERE dirty.run_id=r.id AND dirty.kind='workspace.checkpoint' AND dirty.state='succeeded'
                        AND dirty.payload->'recovery'->>'action'='dirty_resolution'
                        AND dirty.payload->'recovery'->>'claimId'=NEW.payload->'recovery'->>'claimId'
                        AND (dirty.payload->'recovery'->>'fence')::bigint > (base.payload->'recovery'->>'fence')::bigint
                    )
                ))
            )
          ) OR (
            NEW.kind='workspace.restore'
            AND NEW.payload->'recovery'->>'checkpointId'=NEW.payload->>'checkpointId'
            AND NEW.payload->'recovery'->>'action'='restart'
            AND r.status IN ('Failed','Crashed') AND a.state='released'
            AND EXISTS (
              SELECT 1 FROM node_attempts n
              WHERE n.id=w.git_recovery_claim->>'attemptId' AND n.run_id=r.id
                AND n.node_id=r.current_step_id AND n.checkpoint_ref='host-checkpoint:'||(NEW.payload->>'checkpointId')
                AND (n.status='Failed' OR (n.status='Running' AND n.ended_at IS NULL))
            )
          ) OR (
            NEW.kind='workspace.checkpoint'
            AND NEW.payload->'recovery'->>'checkpointId'=NEW.id
            AND NEW.payload->'recovery'->>'action'='dirty_resolution'
            AND NEW.payload->'recovery'->>'choice' IN ('commit','discard','proceed')
            AND NEW.payload->'recovery'->>'expectedHead' ~ '^([0-9a-f]{40}|[0-9a-f]{64})$'
            AND NEW.payload->'recovery'->>'indexDigest' ~ '^[0-9a-f]{64}$'
            AND r.status IN ('NeedsInput','NeedsInputIdle') AND a.state IN ('active','released')
            AND EXISTS (
              SELECT 1 FROM hitl_requests pause
              JOIN node_attempts n ON n.run_id=pause.run_id AND n.node_id=pause.step_id
              WHERE pause.id=NEW.payload->'recovery'->>'claimId' AND pause.run_id=r.id
                AND pause.kind='human' AND pause.responded_at IS NULL AND pause.response IS NULL
                AND pause.superseded_at IS NULL AND pause.dirty_resolution IS NULL
                AND pause.step_id=r.current_step_id
                AND n.id=w.git_recovery_claim->>'attemptId' AND n.status='NeedsInput'
                AND NOT EXISTS (
                  SELECT 1 FROM gate_chat_turns chat WHERE chat.hitl_request_id=pause.id AND chat.state='pending'
                )
            )
          )
        )
      FOR SHARE OF w
    ) THEN
      RAISE EXCEPTION 'Workspace recovery requires the current retained Git claim'
        USING ERRCODE = '23514', CONSTRAINT = 'workspace_git_recovery_owner_required';
    END IF;
  ELSIF NOT EXISTS (
    SELECT 1 FROM execution_assignments assignment JOIN runs run ON run.id = assignment.run_id
    JOIN workspaces workspace ON workspace.run_id = run.id
    WHERE run.id = NEW.run_id AND run.status IN ('Running', 'NeedsInput') AND run.execution_assignment_id = assignment.id
      AND assignment.id = NEW.execution_assignment_id AND assignment.state = 'active' AND assignment.epoch = NEW.assignment_epoch
      AND assignment.execution_host_id = NEW.execution_host_id AND assignment.addressed_stop_requested_at IS NULL
      AND workspace.ownership_kind = 'host_owned' AND workspace.removed_at IS NULL
      AND workspace.git_recovery_claim IS NULL
      AND NOT EXISTS (SELECT 1 FROM gate_chat_turns chat WHERE chat.run_id=run.id AND chat.state='pending')
      AND workspace.execution_host_id = assignment.execution_host_id
      AND workspace.execution_workspace_id = assignment.execution_workspace_id AND workspace.execution_workspace_id = NEW.target_session_id
      AND to_jsonb(workspace.workspace_generation) = NEW.payload->'generation'
    FOR SHARE OF workspace
  ) THEN
    RAISE EXCEPTION 'Workspace Git command requires the current assignment and generation'
      USING ERRCODE = '23514', CONSTRAINT = 'workspace_git_command_owner_required';
  END IF;
  IF NEW.kind = 'workspace.restore' AND NOT EXISTS (
    SELECT 1 FROM execution_commands checkpoint WHERE checkpoint.id = NEW.payload->>'checkpointId'
      AND checkpoint.kind = 'workspace.checkpoint' AND checkpoint.state = 'succeeded'
      AND checkpoint.run_id = NEW.run_id AND checkpoint.execution_host_id = NEW.execution_host_id
      AND (coalesce(checkpoint.payload->'recovery'->>'action','')='gate_chat_baseline')
          = (coalesce(NEW.payload->'recovery'->>'action','')='gate_chat_rollback')
      AND checkpoint.assignment_epoch <= NEW.assignment_epoch
      AND checkpoint.target_session_id = NEW.target_session_id AND checkpoint.result->'generation' = NEW.payload->'generation'
  ) THEN
    RAISE EXCEPTION 'Workspace restore requires a retained checkpoint for the same owner'
      USING ERRCODE = '23514', CONSTRAINT = 'workspace_restore_checkpoint_required';
  END IF;
  RETURN NEW;
END $function$;
