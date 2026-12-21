SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
-- Drain legacy senders and owner-only writers before this cutover. An already leased
-- delivery can have an irreversible request in flight and must be reconciled first.
LOCK TABLE notification_subscriptions,webhook_subscriptions,webhook_deliveries IN ACCESS EXCLUSIVE MODE;
--> statement-breakpoint
DO $$
DECLARE paired integer; held integer; quarantined integer;
BEGIN
  IF EXISTS(SELECT FROM webhook_deliveries d JOIN webhook_subscriptions w ON d.subscription_id=w.id
    WHERE w.owner_user_id IS NOT NULL AND d.status='pending' AND d.lease_expires_at>clock_timestamp()) THEN
    RAISE EXCEPTION 'Drain personal delivery workers before enabling destination revisions';
  END IF;
  WITH pairs AS (
    SELECT n.id AS intent,min(w.id) AS target
    FROM notification_subscriptions n JOIN users u ON u.id=n.owner_user_id AND u.account_status='active'
    JOIN webhook_subscriptions w ON w.owner_user_id=u.id AND w.project_id IS NULL
      AND w.event_types=n.event_types AND w.enabled=n.enabled
      AND w.purpose IS NULL AND jsonb_array_length(w.event_types)>0
      AND w.event_types <@ '["attention.decision_opened","attention.decision_closed","attention.decisions_changed","attention.digest"]'::jsonb
    WHERE n.transport='webhook' AND n.webhook_subscription_id IS NULL
    GROUP BY n.id HAVING count(*)=1 AND bool_and(w.name='Personal notifications' AND w.destination_revision=1)
      AND NOT EXISTS(SELECT FROM specialist_assignments a WHERE a.destination->>'subscriptionId'=min(w.id))
      AND NOT EXISTS(SELECT FROM specialist_delivery_receipts d WHERE d.snapshot->'destination'->>'subscriptionId'=min(w.id))
  ), linked AS (
    UPDATE notification_subscriptions n SET webhook_subscription_id=p.target,connection_id=gen_random_uuid()::text
      FROM pairs p WHERE n.id=p.intent RETURNING p.target
  )
  UPDATE webhook_subscriptions SET purpose='attention' WHERE id IN (SELECT target FROM linked);
  GET DIAGNOSTICS paired=ROW_COUNT;
  UPDATE notification_subscriptions SET enabled=false,held_reason='unproven_legacy_destination'
    WHERE transport='webhook' AND webhook_subscription_id IS NULL;
  GET DIAGNOSTICS held=ROW_COUNT;
  -- No last-known URL or signing revision was retained by the old sender.
  UPDATE webhook_deliveries d SET status='dead',lease_expires_at=NULL,last_error_kind='config',
    last_error_message='unproven_legacy_destination',updated_at=clock_timestamp()
    FROM webhook_subscriptions w WHERE w.id=d.subscription_id AND w.owner_user_id IS NOT NULL
      AND d.connection_id IS NULL AND d.status='pending';
  GET DIAGNOSTICS quarantined=ROW_COUNT;
  RAISE NOTICE 'Personal notifications paired=%, held=%, quarantined deliveries=%',paired,held,quarantined;
END $$;
--> statement-breakpoint
CREATE FUNCTION guard_notification_connection() RETURNS trigger LANGUAGE plpgsql AS $$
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
END $$;
--> statement-breakpoint
CREATE TRIGGER notification_connection_guard BEFORE INSERT OR UPDATE ON notification_subscriptions
  FOR EACH ROW EXECUTE FUNCTION guard_notification_connection();
--> statement-breakpoint
DROP INDEX "notification_subscriptions_owner_transport_key";--> statement-breakpoint
CREATE UNIQUE INDEX "notification_subscriptions_push_owner_uq" ON "notification_subscriptions" USING btree ("owner_user_id","transport") WHERE "notification_subscriptions"."transport" = 'web_push';--> statement-breakpoint
ALTER TABLE "notification_subscriptions" ADD CONSTRAINT "notification_subscription_binding_check" CHECK (
      ("notification_subscriptions"."transport"='web_push' AND "notification_subscriptions"."connection_id" IS NULL AND "notification_subscriptions"."webhook_subscription_id" IS NULL AND "notification_subscriptions"."purpose"='attention')
      OR ("notification_subscriptions"."transport"='webhook' AND (("notification_subscriptions"."held_reason" IS NOT NULL AND NOT "notification_subscriptions"."enabled")
        OR ("notification_subscriptions"."connection_id" IS NOT NULL AND "notification_subscriptions"."webhook_subscription_id" IS NOT NULL AND "notification_subscriptions"."held_reason" IS NULL)))) NOT VALID;--> statement-breakpoint
ALTER TABLE "notification_subscriptions" VALIDATE CONSTRAINT "notification_subscription_binding_check";
