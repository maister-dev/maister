-- The same live source policy applies at capture, dispatch, history and redemption.
-- The caller locks the token, account and subscription at irreversible boundaries.
CREATE OR REPLACE FUNCTION notification_reference_target(viewer text, issuer text, fact text, source jsonb)
RETURNS jsonb LANGUAGE plpgsql STABLE AS $$
DECLARE
  pid text := source->>'projectId';
  resource text := source->>'resourceId';
  task text := source->>'taskId';
  rid text := source->>'runId';
  project_slug text;
  grants jsonb;
  required_grant text;
  administrator boolean;
BEGIN
  SELECT t.scopes,u.role='admin' INTO grants,administrator
    FROM project_tokens t JOIN users u ON u.id=t.owner_user_id
    WHERE t.id=issuer AND t.owner_user_id=viewer AND t.token_kind='user' AND t.project_id IS NULL
      AND t.revoked_at IS NULL AND (t.expires_at IS NULL OR t.expires_at>statement_timestamp())
      AND t.origin_kind IS NULL AND t.bound_run_id IS NULL AND t.agent_id IS NULL
      AND t.knowledge_node_attempt_id IS NULL AND t.company_id IS NULL AND t.company_run_id IS NULL
      AND t.installation_run_id IS NULL AND t.librarian_turn_id IS NULL AND t.space_discussion_turn_id IS NULL
      AND t.name<>'' AND t.name !~ '^(agent|orchestrator)-run:' AND u.account_status='active'
      AND t.scopes ? 'notifications:events' AND t.scopes ?| ARRAY['notifications:subscriptions','*'];
  IF NOT FOUND OR resource IS NULL THEN RETURN NULL; END IF;
  IF fact='initiative.hold_changed' THEN
    IF grants ? 'initiatives:read' AND EXISTS (
      SELECT FROM space_initiatives i JOIN spaces s ON s.id=i.space_id
        JOIN space_members m ON m.space_id=s.id AND m.user_id=viewer
        JOIN users recipient ON recipient.id=m.user_id AND NOT recipient.must_change_password
      WHERE i.id=resource AND s.status='active' AND s.retired_at IS NULL
        AND i.current_agreement_revision::text=source->>'agreementRevision'
        AND EXISTS (
          SELECT FROM space_agreement_revisions a
          JOIN space_proposal_revisions r ON r.proposal_id=a.proposal_id AND r.revision=a.proposal_revision
          WHERE a.initiative_id=i.id AND a.agreement_revision=i.current_agreement_revision
            AND jsonb_array_length(a.participating_project_ids)>0
            AND NOT EXISTS (
              SELECT FROM jsonb_array_elements_text(a.participating_project_ids) AS p(id)
              WHERE NOT administrator AND NOT EXISTS (
                SELECT FROM project_members pm WHERE pm.project_id=p.id AND pm.user_id=viewer))
            -- Sources requiring a separate knowledge or artifact resolver are Web-only.
            AND NOT EXISTS (
              SELECT FROM jsonb_array_elements(r.visibility_refs) AS refs(ref)
              WHERE coalesce(ref->>'sourceKind','') NOT IN ('board','repo_file')
                OR NOT EXISTS (SELECT FROM projects pr WHERE pr.id=ref->>'projectId' AND pr.archived_at IS NULL)
                OR (NOT administrator AND NOT EXISTS (
                  SELECT FROM project_members pm WHERE pm.project_id=ref->>'projectId' AND pm.user_id=viewer
                    AND (ref->>'sourceKind'='board' OR pm.role IN ('member','admin','owner')))))
        )
    ) THEN RETURN jsonb_build_object('kind',fact,'resourceId',resource); END IF;
    RETURN NULL;
  END IF;
  SELECT p.slug INTO project_slug FROM projects p WHERE p.id=pid AND p.archived_at IS NULL AND
    (administrator OR EXISTS(SELECT FROM project_members m WHERE m.project_id=p.id AND m.user_id=viewer));
  IF NOT FOUND THEN RETURN NULL; END IF;
  CASE fact
    WHEN 'task.changed' THEN
      required_grant:='tasks:read';
      IF resource IS DISTINCT FROM task THEN RETURN NULL; END IF;
    WHEN 'comment.created' THEN
      required_grant:='comments:read';
      IF NOT EXISTS (SELECT FROM task_comments WHERE id=resource AND task_id=task AND project_id=pid) THEN RETURN NULL; END IF;
    WHEN 'clarification.changed' THEN
      required_grant:='tasks:read';
      IF NOT EXISTS (SELECT FROM task_clarifications WHERE id=resource AND task_id=task
          AND (recipient_user_id IS NULL OR viewer IN (recipient_user_id,requester_user_id))) THEN RETURN NULL; END IF;
    WHEN 'schedule.changed' THEN
      IF NOT grants ? 'schedules:read' OR NOT (
        (source->>'family'='agent_schedules' AND EXISTS (SELECT FROM agent_schedules WHERE id=resource AND project_id=pid))
        OR (source->>'family'='run_schedules' AND EXISTS (SELECT FROM run_schedules WHERE id=resource AND project_id=pid))
        OR (source->>'family'='scheduled_task_launches' AND EXISTS (SELECT FROM scheduled_task_launches WHERE id=resource AND project_id=pid))
      ) THEN RETURN NULL; END IF;
      required_grant:='schedules:read';
    WHEN 'launch.changed','result.changed','hitl.delivery_changed' THEN
      required_grant:=CASE WHEN fact='hitl.delivery_changed' THEN 'hitl:read' ELSE 'runs:read' END;
      IF NOT EXISTS(SELECT FROM runs r WHERE r.id=rid AND r.project_id=pid AND r.company_id IS NULL
         AND (r.run_kind IN ('agent','flow') OR (r.run_kind='scratch' AND EXISTS(
           SELECT FROM scratch_runs sr WHERE sr.run_id=rid AND sr.project_id=pid AND sr.created_by_user_id=viewer)))) THEN RETURN NULL; END IF;
      IF fact='launch.changed' AND resource IS DISTINCT FROM rid THEN RETURN NULL; END IF;
      IF fact='result.changed' AND NOT EXISTS(SELECT FROM run_results WHERE id=resource AND run_id=rid) THEN RETURN NULL; END IF;
      IF fact='hitl.delivery_changed' AND NOT EXISTS(SELECT FROM hitl_requests WHERE id=resource AND run_id=rid
         AND (answer_attribution->>'ownerUserId' IS NULL OR answer_attribution->>'ownerUserId'=viewer)
         AND (flow_answer_user_id IS NULL OR flow_answer_user_id=viewer)
         AND NOT EXISTS(SELECT FROM hitl_api_answer_receipts api WHERE api.hitl_request_id=resource
            AND api.owner_user_id IS NOT NULL AND api.owner_user_id<>viewer)) THEN RETURN NULL; END IF;
    ELSE RETURN NULL;
  END CASE;
  IF NOT grants ?| ARRAY[required_grant,'*'] OR (task IS NOT NULL AND
    NOT EXISTS(SELECT FROM tasks WHERE id=task AND project_id=pid)) THEN RETURN NULL; END IF;
  RETURN jsonb_strip_nulls(jsonb_build_object('kind',fact,'resourceId',resource,'projectSlug',project_slug,
    'runId',rid,'taskId',task,'hitlRequestId',CASE WHEN fact='hitl.delivery_changed' THEN resource END,
    'clarificationId',CASE WHEN fact='clarification.changed' THEN resource END));
END $$;
