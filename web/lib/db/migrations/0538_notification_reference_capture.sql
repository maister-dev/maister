SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
-- The same live source policy applies at capture, dispatch, history and redemption.
-- The caller locks the token, account and subscription at irreversible boundaries.
CREATE FUNCTION notification_reference_target(viewer text, issuer text, fact text, source jsonb)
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
      AND t.name<>'' AND t.name !~ '^(agent|orchestrator)-run:' AND u.account_status='active' AND NOT u.must_change_password
      AND t.scopes ? 'notifications:events' AND t.scopes ?| ARRAY['notifications:subscriptions','*'];
  IF NOT FOUND OR resource IS NULL THEN RETURN NULL; END IF;
  IF fact='initiative.hold_changed' THEN
    IF grants ? 'initiatives:read' AND EXISTS (
      SELECT FROM space_initiatives i JOIN spaces s ON s.id=i.space_id
        JOIN space_members m ON m.space_id=s.id AND m.user_id=viewer
      WHERE i.id=resource AND s.status='active' AND s.retired_at IS NULL
        AND i.current_agreement_revision::text=source->>'agreementRevision'
        AND NOT EXISTS(SELECT FROM space_initiative_tasks l
          WHERE l.initiative_id=i.id AND l.agreement_revision=i.current_agreement_revision AND l.state='active'
          AND NOT EXISTS(SELECT FROM space_projects sp WHERE sp.space_id=s.id AND sp.status='active'
            AND sp.project_id=l.project_id AND (administrator OR EXISTS
              (SELECT FROM project_members pm WHERE pm.project_id=sp.project_id AND pm.user_id=viewer))))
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
--> statement-breakpoint
CREATE FUNCTION capture_notification_reference() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  fact text:=TG_ARGV[0];
  resource text;
  task text;
  pid text;
  rid text;
  agreement text;
  source jsonb;
  recipient record;
  event_key text;
  delivery_key text;
  happened timestamptz:=clock_timestamp();
BEGIN
  IF NOT EXISTS(SELECT FROM notification_subscriptions n WHERE n.purpose='reference' AND n.enabled
      AND n.filters->'events' ? fact) THEN RETURN NEW; END IF;
  IF TG_TABLE_NAME='initiative_hold_transitions' THEN
    resource:=NEW.initiative_id;
    agreement:=NEW.agreement_revision::text;
  ELSIF TG_TABLE_NAME='scratch_runs' THEN
    rid:=NEW.run_id;
    resource:=rid;
    pid:=NEW.project_id;
    IF pid IS NULL THEN RETURN NEW; END IF;
  ELSE
    resource:=NEW.id;
    CASE TG_TABLE_NAME
      WHEN 'tasks' THEN task:=NEW.id; pid:=NEW.project_id;
      WHEN 'task_comments' THEN task:=NEW.task_id; pid:=NEW.project_id;
      WHEN 'task_clarifications' THEN task:=NEW.task_id; SELECT project_id INTO pid FROM tasks WHERE id=task;
      WHEN 'runs' THEN rid:=NEW.id; pid:=NEW.project_id;
      WHEN 'hitl_requests','run_results' THEN rid:=NEW.run_id; SELECT project_id INTO pid FROM runs WHERE id=rid;
      ELSE pid:=NEW.project_id;
    END CASE;
    IF pid IS NULL THEN RETURN NEW; END IF;
  END IF;
  source:=jsonb_strip_nulls(jsonb_build_object('family',TG_TABLE_NAME,'resourceId',resource,
      'taskId',task,'runId',rid,'projectId',pid,'agreementRevision',agreement));
  FOR recipient IN
    SELECT n.id,n.connection_id,n.intent_revision,n.owner_user_id,n.issuer_token_id,w.id AS target,w.destination_revision
    FROM notification_subscriptions n JOIN webhook_subscriptions w ON w.id=n.webhook_subscription_id
    WHERE n.enabled AND w.enabled AND n.purpose='reference' AND w.purpose=n.purpose AND n.held_reason IS NULL
      AND n.owner_user_id=w.owner_user_id AND n.intent_revision=w.destination_revision AND n.filters->'events' ? fact AND w.event_types ? fact
      AND (n.filters->'projectIds'='[]'::jsonb OR n.filters->'projectIds' ? pid)
      AND notification_reference_target(n.owner_user_id,n.issuer_token_id,fact,source) IS NOT NULL
  LOOP
    event_key:=gen_random_uuid()::text;
    delivery_key:=gen_random_uuid()::text;
    INSERT INTO webhook_events(id,type,data,occurred_at)
      VALUES(event_key,fact,jsonb_build_object('ownerUserId',recipient.owner_user_id,'reference',delivery_key),happened);
    INSERT INTO notification_delivery_receipts(delivery_id,owner_user_id,subscription_id,target_id,connection_id,
      event_id,purpose,destination_revision,intent_revision,event_type,source_reference,occurred_at)
      VALUES(delivery_key,recipient.owner_user_id,recipient.id,recipient.target,recipient.connection_id,
        event_key,'reference',recipient.destination_revision,recipient.intent_revision,fact,
        source||jsonb_build_object('issuer',recipient.issuer_token_id),happened);
  END LOOP;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER notification_tasks_insert AFTER INSERT ON tasks
  FOR EACH ROW EXECUTE FUNCTION capture_notification_reference('task.changed');
--> statement-breakpoint
CREATE TRIGGER notification_tasks_update AFTER UPDATE OF revision,title,prompt,status ON tasks
  FOR EACH ROW WHEN (ROW(OLD.revision,OLD.title,OLD.prompt,OLD.status) IS DISTINCT FROM ROW(NEW.revision,NEW.title,NEW.prompt,NEW.status))
  EXECUTE FUNCTION capture_notification_reference('task.changed');
--> statement-breakpoint
CREATE TRIGGER notification_task_comments_insert AFTER INSERT ON task_comments
  FOR EACH ROW EXECUTE FUNCTION capture_notification_reference('comment.created');
--> statement-breakpoint
CREATE TRIGGER notification_task_clarifications_insert AFTER INSERT ON task_clarifications
  FOR EACH ROW EXECUTE FUNCTION capture_notification_reference('clarification.changed');
--> statement-breakpoint
CREATE TRIGGER notification_task_clarifications_update AFTER UPDATE OF status ON task_clarifications
  FOR EACH ROW WHEN (ROW(OLD.status) IS DISTINCT FROM ROW(NEW.status))
  EXECUTE FUNCTION capture_notification_reference('clarification.changed');
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER notification_hitl_requests_update AFTER UPDATE OF answer_accepted_at,responded_at,closed_undelivered_at,continuation_outcome,delivery_attempt_count,superseded_at ON hitl_requests
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (ROW(OLD.answer_accepted_at,OLD.responded_at,OLD.closed_undelivered_at,OLD.continuation_outcome,OLD.delivery_attempt_count,OLD.superseded_at) IS DISTINCT FROM ROW(NEW.answer_accepted_at,NEW.responded_at,NEW.closed_undelivered_at,NEW.continuation_outcome,NEW.delivery_attempt_count,NEW.superseded_at))
  EXECUTE FUNCTION capture_notification_reference('hitl.delivery_changed');
--> statement-breakpoint
CREATE TRIGGER notification_agent_schedules_insert AFTER INSERT ON agent_schedules
  FOR EACH ROW EXECUTE FUNCTION capture_notification_reference('schedule.changed');
--> statement-breakpoint
CREATE TRIGGER notification_agent_schedules_update AFTER UPDATE OF enabled,trigger_type,cron_expr,timezone,event_match,request_at_launch,stand_inspection,project_source_review,installation_review ON agent_schedules
  FOR EACH ROW WHEN (ROW(OLD.enabled,OLD.trigger_type,OLD.cron_expr,OLD.timezone,OLD.event_match,OLD.request_at_launch,OLD.stand_inspection,OLD.project_source_review,OLD.installation_review) IS DISTINCT FROM ROW(NEW.enabled,NEW.trigger_type,NEW.cron_expr,NEW.timezone,NEW.event_match,NEW.request_at_launch,NEW.stand_inspection,NEW.project_source_review,NEW.installation_review))
  EXECUTE FUNCTION capture_notification_reference('schedule.changed');
--> statement-breakpoint
CREATE TRIGGER notification_run_schedules_insert AFTER INSERT ON run_schedules
  FOR EACH ROW EXECUTE FUNCTION capture_notification_reference('schedule.changed');
--> statement-breakpoint
CREATE TRIGGER notification_run_schedules_update AFTER UPDATE OF revision,enabled ON run_schedules
  FOR EACH ROW WHEN (ROW(OLD.revision,OLD.enabled) IS DISTINCT FROM ROW(NEW.revision,NEW.enabled))
  EXECUTE FUNCTION capture_notification_reference('schedule.changed');
--> statement-breakpoint
CREATE TRIGGER notification_scheduled_task_launches_insert AFTER INSERT ON scheduled_task_launches
  FOR EACH ROW EXECUTE FUNCTION capture_notification_reference('schedule.changed');
--> statement-breakpoint
CREATE TRIGGER notification_scheduled_task_launches_update AFTER UPDATE OF revision,state ON scheduled_task_launches
  FOR EACH ROW WHEN (ROW(OLD.revision,OLD.state) IS DISTINCT FROM ROW(NEW.revision,NEW.state))
  EXECUTE FUNCTION capture_notification_reference('schedule.changed');
--> statement-breakpoint
CREATE TRIGGER notification_runs_insert AFTER INSERT ON runs
  FOR EACH ROW WHEN (NEW.run_kind<>'scratch') EXECUTE FUNCTION capture_notification_reference('launch.changed');
--> statement-breakpoint
CREATE TRIGGER notification_scratch_insert AFTER INSERT ON scratch_runs
  FOR EACH ROW EXECUTE FUNCTION capture_notification_reference('launch.changed');
--> statement-breakpoint
CREATE TRIGGER notification_runs_update AFTER UPDATE OF status ON runs
  FOR EACH ROW WHEN (ROW(OLD.status) IS DISTINCT FROM ROW(NEW.status))
  EXECUTE FUNCTION capture_notification_reference('launch.changed');
--> statement-breakpoint
CREATE TRIGGER notification_run_results_insert AFTER INSERT ON run_results
  FOR EACH ROW EXECUTE FUNCTION capture_notification_reference('result.changed');
--> statement-breakpoint
CREATE TRIGGER notification_run_results_update AFTER UPDATE OF validity ON run_results
  FOR EACH ROW WHEN (ROW(OLD.validity) IS DISTINCT FROM ROW(NEW.validity))
  EXECUTE FUNCTION capture_notification_reference('result.changed');
--> statement-breakpoint
CREATE TRIGGER notification_initiative_hold_transitions_insert AFTER INSERT ON initiative_hold_transitions
  FOR EACH ROW EXECUTE FUNCTION capture_notification_reference('initiative.hold_changed');
