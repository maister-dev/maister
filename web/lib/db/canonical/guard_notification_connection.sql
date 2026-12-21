CREATE OR REPLACE FUNCTION public.guard_notification_connection()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
BEGIN
  IF TG_OP='UPDATE' AND OLD.connection_id IS NOT NULL AND
     ROW(NEW.connection_id,NEW.owner_user_id,NEW.webhook_subscription_id,NEW.purpose) IS DISTINCT FROM
     ROW(OLD.connection_id,OLD.owner_user_id,OLD.webhook_subscription_id,OLD.purpose) THEN
    RAISE EXCEPTION 'Notification connection identity is immutable' USING ERRCODE='23514';
  END IF;
  IF NEW.transport='webhook' AND NEW.held_reason IS NULL AND NOT EXISTS (
    SELECT FROM webhook_subscriptions w WHERE w.id=NEW.webhook_subscription_id AND w.owner_user_id=NEW.owner_user_id
      AND w.project_id IS NULL AND w.purpose=NEW.purpose AND w.enabled=NEW.enabled AND w.destination_revision=NEW.intent_revision
      AND w.event_types=CASE WHEN NEW.purpose='reference' THEN NEW.filters->'events' ELSE NEW.event_types END
  ) THEN
    RAISE EXCEPTION 'A matching personal webhook destination is required' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $function$;
