-- The conversation marker is immutable. Child notifications require a surviving
-- public parent, including explicit child removal and FK cascade callbacks.
CREATE FUNCTION public.maister_shared_signal_run(run_key text)
 RETURNS boolean
 LANGUAGE sql
 STABLE STRICT
AS $function$
  SELECT EXISTS (
    SELECT 1 FROM public.runs r WHERE r.id = run_key AND r.agent_conversation_id IS NULL
  )
$function$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.maister_emit_agent_activity_change()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
BEGIN
  IF NEW.agent_conversation_id IS NULL AND NEW.project_id IS NOT NULL AND (NEW.run_kind='agent' OR NEW.source_agent_id IS NOT NULL)
    AND (TG_OP='INSERT' OR NEW.status IS DISTINCT FROM OLD.status
      OR NEW.checkpoint_at IS DISTINCT FROM OLD.checkpoint_at
      OR NEW.execution_assignment_id IS DISTINCT FROM OLD.execution_assignment_id) THEN
    INSERT INTO domain_events(kind,project_id,run_id,actor_type,occurred_at,payload)
    VALUES ('agent.activity_changed',NEW.project_id,NEW.id,'system',clock_timestamp(),
      jsonb_build_object('projectId',NEW.project_id,'agentId',NEW.source_agent_id,
        'runId',NEW.id,'status',NEW.status));
  END IF;
  RETURN NEW;
END $function$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.capture_notification_reference()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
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
      WHEN 'runs' THEN
        IF NEW.agent_conversation_id IS NOT NULL THEN RETURN NEW; END IF;
        rid:=NEW.id; pid:=NEW.project_id;
      WHEN 'hitl_requests','run_results' THEN
        rid:=NEW.run_id;
        SELECT project_id INTO pid FROM public.runs WHERE id=rid AND agent_conversation_id IS NULL;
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
END $function$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.notification_reference_target(viewer text, issuer text, fact text, source jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE
AS $function$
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
         AND r.agent_conversation_id IS NULL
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
END $function$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.notify_attention_wake()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
BEGIN
  IF TG_TABLE_NAME = 'runs' THEN
    IF OLD.agent_conversation_id IS NOT NULL OR NEW.agent_conversation_id IS NOT NULL THEN
      RETURN NULL;
    END IF;
  ELSIF TG_TABLE_NAME IN ('workspaces', 'domain_events', 'webhook_events', 'agent_memory_injections',
      'operational_run_acknowledgements', 'agent_incident_occurrences', 'run_waits') THEN
    IF (OLD.run_id IS NOT NULL AND NOT public.maister_shared_signal_run(OLD.run_id))
       OR (NEW.run_id IS NOT NULL AND NOT public.maister_shared_signal_run(NEW.run_id)) THEN
      RETURN NULL;
    END IF;
  END IF;
  CASE TG_ARGV[0]
    WHEN 'policy', 'reauth' THEN
      PERFORM pg_notify('maister_attention_wake', jsonb_build_object('kind', TG_ARGV[0])::text);
    WHEN 'activity' THEN
      IF TG_TABLE_NAME = 'task_activity' THEN
        PERFORM attention_wake_project_activity(NEW.project_id, CASE
          WHEN NEW.event_kind IN ('comment_added','statement_accepted','source_detached','agent_summon_suppressed','execution_target_changed') THEN 'project_activity'
          ELSE 'activity' END);
      ELSE
        IF TG_OP = 'UPDATE' AND OLD.project_id IS DISTINCT FROM NEW.project_id THEN
          PERFORM attention_wake_activity(OLD.project_id, OLD.run_id);
        END IF;
        PERFORM attention_wake_activity(NEW.project_id, NEW.run_id);
      END IF;
    WHEN 'project_activity' THEN
      IF TG_OP = 'UPDATE' AND OLD.project_id IS DISTINCT FROM NEW.project_id THEN
        PERFORM attention_wake_project_activity(OLD.project_id, 'project_activity');
      END IF;
      IF TG_OP = 'DELETE' THEN
        PERFORM attention_wake_project_activity(OLD.project_id, 'project_activity');
      ELSE
        PERFORM attention_wake_project_activity(NEW.project_id, 'project_activity');
      END IF;
    WHEN 'project' THEN
      PERFORM attention_wake_scoped(TG_ARGV[0], 'projectId', OLD.project_id, NEW.project_id);
    WHEN 'company' THEN
      PERFORM attention_wake_scoped('company', 'companyId', OLD.company_id, NEW.company_id);
    WHEN 'project_or_company' THEN
      PERFORM attention_wake_scoped('project', 'projectId', OLD.project_id, NEW.project_id);
      PERFORM attention_wake_scoped('company', 'companyId', OLD.company_id, NEW.company_id);
    WHEN 'owner', 'authority' THEN
      PERFORM attention_wake_scoped(TG_ARGV[0], 'userId', OLD.user_id, NEW.user_id);
    WHEN 'user_access' THEN
      PERFORM attention_wake_scoped('authority', 'userId', OLD.id, NEW.id);
    WHEN 'grant' THEN
      PERFORM attention_wake_scoped('authority', 'userId',
        CASE WHEN OLD.principal_type = 'user' THEN OLD.principal_id END,
        CASE WHEN NEW.principal_type = 'user' THEN NEW.principal_id END);
    WHEN 'episode' THEN
      PERFORM attention_wake_scoped('project', 'projectId', NULL, e.project_id)
      FROM agent_incident_episodes e WHERE e.id IN (OLD.episode_id, NEW.episode_id);
    WHEN 'inbox' THEN
      PERFORM attention_wake_scoped('owner', 'userId',
        CASE WHEN OLD.recipient_type = 'user' THEN OLD.recipient_id END,
        CASE WHEN NEW.recipient_type = 'user' THEN NEW.recipient_id END);
    WHEN 'clarification' THEN
      PERFORM attention_wake_scoped('owner', 'userId',
        CASE WHEN OLD.origin_kind = 'user' THEN OLD.recipient_user_id END,
        CASE WHEN NEW.origin_kind = 'user' THEN NEW.recipient_user_id END);
  END CASE;
  RETURN NULL;
END;
$function$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.notify_attention_run_wake()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
DECLARE
  owner record;
BEGIN
  FOR owner IN
    SELECT DISTINCT r.project_id, r.company_id,
      CASE WHEN TG_ARGV[0] = 'activity' THEN r.id END AS run_id
    FROM runs r
    WHERE r.id IN (OLD.run_id, NEW.run_id) AND r.agent_conversation_id IS NULL
      AND (TG_ARGV[0] <> 'activity' OR r.status IN
        ('Running','NeedsInput','NeedsInputIdle','Review','Crashed','HumanWorking','WaitingOnChildren','Waiting','Failed'))
  LOOP
    IF TG_ARGV[0] = 'activity' THEN
      PERFORM attention_wake_activity(owner.project_id, owner.run_id);
    ELSE
      PERFORM attention_wake_scoped(TG_ARGV[0], 'projectId', NULL, owner.project_id);
      PERFORM attention_wake_scoped('company', 'companyId', NULL, owner.company_id);
    END IF;
  END LOOP;
  RETURN NULL;
END;
$function$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.notify_librarian_target_wake()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
DECLARE
  owner_id text;
  target_id text := CASE WHEN TG_OP = 'DELETE' THEN OLD.id ELSE NEW.id END;
BEGIN
  IF TG_TABLE_NAME = 'runs' THEN
    IF OLD.agent_conversation_id IS NOT NULL OR NEW.agent_conversation_id IS NOT NULL THEN
      RETURN NULL;
    END IF;
  ELSIF TG_TABLE_NAME = 'hitl_requests' THEN
    IF (OLD.run_id IS NOT NULL AND NOT public.maister_shared_signal_run(OLD.run_id))
       OR (NEW.run_id IS NOT NULL AND NOT public.maister_shared_signal_run(NEW.run_id)) THEN
      RETURN NULL;
    END IF;
  END IF;
  -- The partial GIN index contains only pending cards. Unrelated task/run
  -- writes never send a notification, even to listeners in other processes.
  FOR owner_id IN
    SELECT DISTINCT c.user_id
    FROM librarian_cards card
    JOIN librarian_conversations c ON c.id = card.conversation_id
    WHERE card.status = 'pending' AND card.expires_at > now()
      AND card.target @> jsonb_build_object(TG_ARGV[0], target_id)
  LOOP
    PERFORM pg_notify('maister_librarian_wake',
                      jsonb_build_object('kind', 'work', 'ownerId', owner_id)::text);
  END LOOP;
  RETURN NULL;
END;
$function$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.maister_run_peek_hint()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
DECLARE
  current_row jsonb;
  previous_row jsonb;
  changed boolean;
  run_id text;
  old_run_id text;
  root_id text;
BEGIN
  IF TG_TABLE_NAME = 'runs' THEN
    IF OLD.agent_conversation_id IS NOT NULL OR NEW.agent_conversation_id IS NOT NULL THEN
      RETURN NULL;
    END IF;
  END IF;
  IF TG_OP <> 'DELETE' THEN current_row := to_jsonb(NEW); END IF;
  IF TG_OP <> 'INSERT' THEN previous_row := to_jsonb(OLD); END IF;
  IF TG_TABLE_NAME = 'execution_events' THEN
    IF TG_OP = 'DELETE' OR current_row->>'ingest_disposition' <> 'accepted' OR current_row->>'run_sequence' IS NULL THEN RETURN NULL; END IF;
    IF TG_OP = 'UPDATE' AND previous_row->>'ingest_disposition' = 'accepted' AND previous_row->>'run_sequence' IS NOT DISTINCT FROM current_row->>'run_sequence' THEN RETURN NULL; END IF;
  ELSIF TG_OP = 'UPDATE' THEN
    SELECT bool_or(previous_row->key IS DISTINCT FROM current_row->key) INTO changed
      FROM unnest(string_to_array(TG_ARGV[1], ',')) AS key;
    IF NOT changed THEN RETURN NULL; END IF;
  END IF;
  current_row := coalesce(current_row, previous_row);
  IF TG_TABLE_NAME = 'runs' THEN
    run_id := current_row->>'id';
  ELSE
    run_id := current_row->>'run_id';
    old_run_id := previous_row->>'run_id';
  END IF;
  IF TG_TABLE_NAME = 'runs' OR public.maister_shared_signal_run(run_id) THEN
    IF TG_TABLE_NAME = 'workspaces' THEN
      SELECT coalesce(root_run_id,id) INTO root_id FROM public.runs WHERE id=run_id;
    ELSIF TG_TABLE_NAME = 'runs' THEN
      root_id := current_row->>'root_run_id';
    END IF;
    PERFORM pg_notify('maister_run_peek', jsonb_build_object(
      'source', TG_TABLE_NAME, 'topic', TG_ARGV[0], 'runId', run_id,
      'parentRunId', CASE WHEN TG_TABLE_NAME = 'runs' AND public.maister_shared_signal_run(current_row->>'parent_run_id')
                          THEN current_row->>'parent_run_id' END,
      'previousParentRunId', CASE WHEN TG_TABLE_NAME = 'runs' AND public.maister_shared_signal_run(previous_row->>'parent_run_id')
                                  THEN previous_row->>'parent_run_id' END,
      'rootRunId', CASE WHEN public.maister_shared_signal_run(root_id) THEN root_id END
    )::text);
  END IF;
  IF old_run_id IS NOT NULL AND old_run_id IS DISTINCT FROM run_id AND public.maister_shared_signal_run(old_run_id) THEN
    PERFORM pg_notify('maister_run_peek', jsonb_build_object('source',TG_TABLE_NAME,'topic',TG_ARGV[0],'runId',old_run_id,'parentRunId',NULL,'previousParentRunId',NULL,'rootRunId',NULL)::text);
  END IF;
  RETURN NULL;
END;
$function$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.maister_run_messages_peek_hint()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
DECLARE
  target_run_id text;
  previous_run_id text;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NOT (
      OLD.run_id IS DISTINCT FROM NEW.run_id
      OR OLD.node_attempt_id IS DISTINCT FROM NEW.node_attempt_id
      OR OLD.sequence IS DISTINCT FROM NEW.sequence
      OR OLD.role IS DISTINCT FROM NEW.role
      OR OLD.content IS DISTINCT FROM NEW.content
      OR OLD.supervisor_event_id IS DISTINCT FROM NEW.supervisor_event_id
      OR OLD.prompt_dispatch_key IS DISTINCT FROM NEW.prompt_dispatch_key
      OR OLD.created_at IS DISTINCT FROM NEW.created_at
    ) THEN
      RETURN NULL;
    END IF;
  END IF;
  IF TG_OP = 'DELETE' THEN
    target_run_id := OLD.run_id;
  ELSE
    target_run_id := NEW.run_id;
    IF TG_OP = 'UPDATE' THEN
      previous_run_id := OLD.run_id;
    END IF;
  END IF;
  IF public.maister_shared_signal_run(target_run_id) THEN
    PERFORM pg_notify(
      'maister_run_peek',
      jsonb_build_object(
        'source', 'run_messages',
        'topic', 'transcript',
        'runId', target_run_id,
        'parentRunId', NULL,
        'previousParentRunId', NULL,
        'rootRunId', NULL
      )::text
    );
  END IF;
  IF previous_run_id IS NOT NULL AND previous_run_id IS DISTINCT FROM target_run_id
     AND public.maister_shared_signal_run(previous_run_id) THEN
    PERFORM pg_notify(
      'maister_run_peek',
      jsonb_build_object(
        'source', 'run_messages',
        'topic', 'transcript',
        'runId', previous_run_id,
        'parentRunId', NULL,
        'previousParentRunId', NULL,
        'rootRunId', NULL
      )::text
    );
  END IF;
  RETURN NULL;
END;
$function$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.maister_execution_events_peek_hint()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
BEGIN
  IF NEW.ingest_disposition IS DISTINCT FROM 'accepted' OR NEW.run_sequence IS NULL THEN
    RETURN NULL;
  END IF;
  IF TG_OP = 'UPDATE'
    AND OLD.ingest_disposition = 'accepted'
    AND OLD.run_sequence IS NOT DISTINCT FROM NEW.run_sequence
    AND OLD.run_id IS NOT DISTINCT FROM NEW.run_id
  THEN
    RETURN NULL;
  END IF;
  IF public.maister_shared_signal_run(NEW.run_id) THEN
    PERFORM pg_notify(
      'maister_run_peek',
      jsonb_build_object(
        'source', 'execution_events',
        'topic', 'execution',
        'runId', NEW.run_id,
        'parentRunId', NULL,
        'previousParentRunId', NULL,
        'rootRunId', NULL
      )::text
    );
  END IF;
  IF TG_OP = 'UPDATE' AND OLD.run_id IS NOT NULL AND OLD.run_id IS DISTINCT FROM NEW.run_id
     AND public.maister_shared_signal_run(OLD.run_id) THEN
    PERFORM pg_notify(
      'maister_run_peek',
      jsonb_build_object(
        'source', 'execution_events',
        'topic', 'execution',
        'runId', OLD.run_id,
        'parentRunId', NULL,
        'previousParentRunId', NULL,
        'rootRunId', NULL
      )::text
    );
  END IF;
  RETURN NULL;
END;
$function$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.maister_run_inspector_wake()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
DECLARE
  projection text;
  shared_root text;
BEGIN
  IF TG_OP = 'UPDATE' AND OLD.ingest_disposition = 'accepted'
     AND OLD.run_sequence IS NOT DISTINCT FROM NEW.run_sequence AND OLD.run_id = NEW.run_id THEN
    RETURN NULL;
  END IF;

  projection := public.maister_run_inspector_event_kind(NEW.event_type, NEW.payload);
  IF projection IS NULL THEN RETURN NULL; END IF;
  SELECT CASE WHEN projection = 'workspace' THEN
    CASE WHEN parent_run_id IS NULL THEN id
      WHEN workspace_mode = 'shared' AND public.maister_shared_signal_run(root_run_id) THEN root_run_id END
    END
  INTO shared_root FROM public.runs WHERE id = NEW.run_id AND agent_conversation_id IS NULL;
  IF NOT FOUND THEN RETURN NULL; END IF;
  PERFORM pg_notify('maister_run_inspector', jsonb_build_object(
    'runId', NEW.run_id, 'kind', projection, 'sharedRoot', shared_root
  )::text);
  RETURN NULL;
END;
$function$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.maister_run_graph_wake()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
DECLARE
  previous_run text;
  current_run text;
BEGIN
  IF TG_TABLE_NAME = 'runs' THEN
    IF OLD.run_kind = 'flow' THEN previous_run := OLD.id; END IF;
    IF NEW.run_kind = 'flow' THEN current_run := NEW.id; END IF;
  ELSIF TG_TABLE_NAME = 'run_waits' THEN
    IF OLD.state = 'open' THEN previous_run := OLD.run_id; END IF;
    IF NEW.state = 'open' THEN current_run := NEW.run_id; END IF;
  ELSE
    previous_run := OLD.run_id;
    current_run := NEW.run_id;
  END IF;

  IF previous_run IS NOT NULL AND previous_run IS DISTINCT FROM current_run
      AND (TG_TABLE_NAME = 'runs' OR public.maister_shared_signal_run(previous_run)) THEN
    PERFORM pg_notify('maister_run_graph', json_build_object('runId', previous_run)::text);
  END IF;
  IF current_run IS NOT NULL AND (TG_TABLE_NAME = 'runs' OR public.maister_shared_signal_run(current_run)) THEN
    PERFORM pg_notify('maister_run_graph', json_build_object('runId', current_run)::text);
  END IF;
  RETURN NULL;
END;
$function$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.maister_flow_question_prompt_hint()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
DECLARE
  run_key text;
BEGIN
  IF TG_TABLE_NAME = 'project_tokens' THEN
    run_key := NEW.bound_run_id;
  ELSE
    run_key := NEW.run_id;
  END IF;

  IF NOT public.maister_shared_signal_run(run_key) THEN RETURN NULL; END IF;
  PERFORM pg_notify('maister_flow_question_prompt', jsonb_build_object(
    'source', TG_TABLE_NAME, 'runId', run_key, 'id', NEW.id
  )::text);
  RETURN NULL;
END;
$function$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.attention_wake_run_relation(parent_id text, child_id text, child_project text)
 RETURNS void
 LANGUAGE sql
AS $function$
  SELECT pg_notify('maister_attention_activity_scope', jsonb_build_object(
    'kind', 'run_relation', 'projectId', parent.project_id, 'relatedProjectId', child_project,
    'parentRunId', parent.id, 'runId', child_id
  )::text)
  FROM runs parent WHERE parent.id = parent_id AND parent.agent_conversation_id IS NULL
    AND parent.project_id IS NOT NULL AND child_project IS NOT NULL
$function$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.notify_attention_delivery_wake()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
BEGIN
  PERFORM attention_wake_activity(e.project_id, e.run_id)
  FROM webhook_events e WHERE e.id = NEW.event_id
    AND (e.run_id IS NULL OR public.maister_shared_signal_run(e.run_id));
  RETURN NULL;
END;
$function$;
