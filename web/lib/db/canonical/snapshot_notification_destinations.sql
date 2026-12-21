CREATE OR REPLACE FUNCTION public.snapshot_notification_destinations()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
BEGIN
  IF NEW.project_id IS NOT NULL OR NEW.run_id IS NOT NULL OR NEW.type NOT IN
      ('attention.decision_opened','attention.decision_closed','attention.decisions_changed','attention.digest') THEN
    RETURN NEW;
  END IF;
  INSERT INTO notification_delivery_receipts
    (delivery_id,owner_user_id,subscription_id,target_id,connection_id,event_id,purpose,
      destination_revision,intent_revision,event_type,source_reference,occurred_at)
    SELECT gen_random_uuid()::text,n.owner_user_id,n.id,w.id,n.connection_id,NEW.id,n.purpose,
      w.destination_revision,n.intent_revision,NEW.type,jsonb_build_object('eventId',NEW.id),NEW.occurred_at
    FROM notification_subscriptions n
    JOIN users u ON u.id=n.owner_user_id AND u.account_status='active' AND NOT u.must_change_password
    JOIN webhook_subscriptions w ON w.id=n.webhook_subscription_id AND w.owner_user_id=n.owner_user_id
    WHERE n.owner_user_id=NEW.data->>'ownerUserId' AND n.transport='webhook' AND n.purpose='attention'
      AND n.enabled AND w.enabled AND n.held_reason IS NULL AND w.purpose=n.purpose AND n.connection_id IS NOT NULL
      AND n.intent_revision=w.destination_revision
      AND n.event_types ? NEW.type AND w.event_types ? NEW.type;
  RETURN NEW;
END $function$;
