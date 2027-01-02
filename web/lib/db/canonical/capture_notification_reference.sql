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
