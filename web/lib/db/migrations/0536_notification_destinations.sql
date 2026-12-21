SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
CREATE TABLE "initiative_hold_transitions" (
	"initiative_id" text NOT NULL,
	"agreement_revision" integer NOT NULL,
	"review_basis_id" text NOT NULL,
	"proof_version" text NOT NULL,
	"reason" text NOT NULL,
	"expires_at" timestamp with time zone,
	"event_id" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "initiative_hold_transitions_initiative_id_agreement_revision_review_basis_id_proof_version_pk" PRIMARY KEY("initiative_id","agreement_revision","review_basis_id","proof_version")
);
--> statement-breakpoint
CREATE TABLE "notification_delivery_attempts" (
	"delivery_id" text NOT NULL,
	"attempt" integer NOT NULL,
	"dispatched_at" timestamp with time zone DEFAULT now() NOT NULL,
	"finished_at" timestamp with time zone,
	"result_code" text,
	"replay_allowed" boolean DEFAULT false NOT NULL,
	CONSTRAINT "notification_delivery_attempts_delivery_id_attempt_pk" PRIMARY KEY("delivery_id","attempt")
);
--> statement-breakpoint
CREATE TABLE "notification_delivery_receipts" (
	"delivery_id" text PRIMARY KEY NOT NULL,
	"owner_user_id" text NOT NULL,
	"subscription_id" text NOT NULL,
	"target_id" text NOT NULL,
	"connection_id" text NOT NULL,
	"event_id" text NOT NULL,
	"purpose" text NOT NULL,
	"destination_revision" integer NOT NULL,
	"intent_revision" integer NOT NULL,
	"event_type" text NOT NULL,
	"source_reference" jsonb NOT NULL,
	"state" text DEFAULT 'queued' NOT NULL,
	"reason" text,
	"attempt_count" integer DEFAULT 0 NOT NULL,
	"replay_of" text,
	"occurred_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "notification_delivery_state_check" CHECK ("notification_delivery_receipts"."purpose" IN ('attention','reference') AND "notification_delivery_receipts"."state" IN ('queued','sent','failed','cancelled','unknown') AND "notification_delivery_receipts"."attempt_count">=0 AND "notification_delivery_receipts"."intent_revision">=1 AND "notification_delivery_receipts"."destination_revision">=1)
);
--> statement-breakpoint
CREATE TABLE "notification_destination_reviews" (
	"consent_digest" text PRIMARY KEY NOT NULL,
	"owner_user_id" text NOT NULL,
	"issuer_token_id" text NOT NULL,
	"input_digest" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"consumed_at" timestamp with time zone,
	"subscription_id" text
);
--> statement-breakpoint
ALTER TABLE "notification_subscriptions" ADD COLUMN "connection_id" text;--> statement-breakpoint
ALTER TABLE "notification_subscriptions" ADD COLUMN "webhook_subscription_id" text;--> statement-breakpoint
ALTER TABLE "notification_subscriptions" ADD COLUMN "intent_revision" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "notification_subscriptions" ADD COLUMN "purpose" text DEFAULT 'attention' NOT NULL;--> statement-breakpoint
ALTER TABLE "notification_subscriptions" ADD COLUMN "filters" jsonb;--> statement-breakpoint
ALTER TABLE "notification_subscriptions" ADD COLUMN "issuer_token_id" text;--> statement-breakpoint
ALTER TABLE "notification_subscriptions" ADD COLUMN "held_reason" text;--> statement-breakpoint
ALTER TABLE "webhook_deliveries" ADD COLUMN "target_destination_revision" integer;--> statement-breakpoint
ALTER TABLE "webhook_deliveries" ADD COLUMN "target_intent_revision" integer;--> statement-breakpoint
ALTER TABLE "webhook_deliveries" ADD COLUMN "connection_id" text;--> statement-breakpoint
ALTER TABLE "webhook_subscriptions" ADD COLUMN "purpose" text;--> statement-breakpoint
ALTER TABLE "webhook_subscriptions" ADD COLUMN "destination_revision" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "notification_delivery_attempts" ADD CONSTRAINT "notification_delivery_attempts_delivery_id_notification_delivery_receipts_delivery_id_fk" FOREIGN KEY ("delivery_id") REFERENCES "public"."notification_delivery_receipts"("delivery_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "notification_destination_reviews" ADD CONSTRAINT "notification_destination_reviews_owner_user_id_users_id_fk" FOREIGN KEY ("owner_user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "initiative_hold_event_uq" ON "initiative_hold_transitions" USING btree ("event_id");--> statement-breakpoint
CREATE INDEX "notification_receipt_history_idx" ON "notification_delivery_receipts" USING btree ("owner_user_id","subscription_id","created_at" DESC,"delivery_id" DESC);--> statement-breakpoint
CREATE INDEX "notification_receipt_queued_event_idx" ON "notification_delivery_receipts" USING btree ("event_id") WHERE "notification_delivery_receipts"."state" = 'queued';--> statement-breakpoint
CREATE INDEX "notification_receipt_retention_idx" ON "notification_delivery_receipts" USING btree ("updated_at") WHERE "notification_delivery_receipts"."state" IN ('sent','failed','cancelled');--> statement-breakpoint
CREATE UNIQUE INDEX "notification_receipt_event_uq" ON "notification_delivery_receipts" USING btree ("connection_id","event_id","destination_revision");--> statement-breakpoint
CREATE INDEX "notification_review_expiry_idx" ON "notification_destination_reviews" USING btree ("expires_at");--> statement-breakpoint
ALTER TABLE "notification_subscriptions" ADD CONSTRAINT "notification_subscriptions_webhook_subscription_id_webhook_subscriptions_id_fk" FOREIGN KEY ("webhook_subscription_id") REFERENCES "public"."webhook_subscriptions"("id") ON DELETE restrict ON UPDATE no action NOT VALID;--> statement-breakpoint
ALTER TABLE "notification_subscriptions" VALIDATE CONSTRAINT "notification_subscriptions_webhook_subscription_id_webhook_subscriptions_id_fk";--> statement-breakpoint
CREATE UNIQUE INDEX "notification_connection_uq" ON "notification_subscriptions" USING btree ("connection_id") WHERE "notification_subscriptions"."connection_id" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "notification_personal_target_uq" ON "notification_subscriptions" USING btree ("webhook_subscription_id") WHERE "notification_subscriptions"."webhook_subscription_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "notification_subscriptions_reference_enabled_idx" ON "notification_subscriptions" USING btree ("id") WHERE "notification_subscriptions"."purpose" = 'reference' AND "notification_subscriptions"."enabled";--> statement-breakpoint
ALTER TABLE "notification_subscriptions" ADD CONSTRAINT "notification_intent_check" CHECK ("notification_subscriptions"."intent_revision" >= 1 AND "notification_subscriptions"."purpose" IN ('attention','reference')) NOT VALID;--> statement-breakpoint
ALTER TABLE "notification_subscriptions" VALIDATE CONSTRAINT "notification_intent_check";--> statement-breakpoint
ALTER TABLE "webhook_deliveries" ADD CONSTRAINT "webhook_deliveries_snapshot_check" CHECK (num_nonnulls("webhook_deliveries"."target_destination_revision","webhook_deliveries"."target_intent_revision","webhook_deliveries"."connection_id") = 0 OR
      ("webhook_deliveries"."subscription_id" IS NOT NULL AND "webhook_deliveries"."connection_id" IS NOT NULL AND "webhook_deliveries"."target_destination_revision" IS NOT NULL AND "webhook_deliveries"."target_intent_revision" IS NOT NULL AND "webhook_deliveries"."target_destination_revision">=1 AND "webhook_deliveries"."target_intent_revision">=1)) NOT VALID;--> statement-breakpoint
ALTER TABLE "webhook_deliveries" VALIDATE CONSTRAINT "webhook_deliveries_snapshot_check";--> statement-breakpoint
ALTER TABLE "webhook_subscriptions" ADD CONSTRAINT "webhook_subscriptions_revision_check" CHECK ("webhook_subscriptions"."destination_revision" >= 1) NOT VALID;--> statement-breakpoint
ALTER TABLE "webhook_subscriptions" VALIDATE CONSTRAINT "webhook_subscriptions_revision_check";--> statement-breakpoint
ALTER TABLE "webhook_subscriptions" ADD CONSTRAINT "webhook_subscriptions_purpose_check" CHECK ("webhook_subscriptions"."purpose" IS NULL OR
      ("webhook_subscriptions"."owner_user_id" IS NOT NULL AND "webhook_subscriptions"."project_id" IS NULL AND "webhook_subscriptions"."purpose" IN ('attention','reference'))) NOT VALID;--> statement-breakpoint
ALTER TABLE "webhook_subscriptions" VALIDATE CONSTRAINT "webhook_subscriptions_purpose_check";
--> statement-breakpoint
-- A destination change always invalidates snapshots, including direct administrative edits.
CREATE FUNCTION advance_webhook_destination_revision() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.purpose IS NOT NULL AND
    ROW(NEW.owner_user_id,NEW.project_id,NEW.purpose) IS DISTINCT FROM ROW(OLD.owner_user_id,OLD.project_id,OLD.purpose) THEN
    RAISE EXCEPTION 'Personal webhook ownership is immutable' USING ERRCODE='23514';
  END IF;
  IF NEW.destination_revision=OLD.destination_revision+1 OR ROW(NEW.url,NEW.method,NEW.headers,NEW.signing_secret_ref,NEW.secondary_signing_secret_ref,NEW.enabled,NEW.event_types)
    IS DISTINCT FROM ROW(OLD.url,OLD.method,OLD.headers,OLD.signing_secret_ref,OLD.secondary_signing_secret_ref,OLD.enabled,OLD.event_types) THEN
    NEW.destination_revision := OLD.destination_revision+1;
  ELSE
    NEW.destination_revision := OLD.destination_revision;
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER webhook_destination_revision BEFORE UPDATE ON webhook_subscriptions
  FOR EACH ROW EXECUTE FUNCTION advance_webhook_destination_revision();
--> statement-breakpoint
-- Freeze personal recipients in the same statement as the fact, before asynchronous fan-out.
CREATE FUNCTION snapshot_notification_destinations() RETURNS trigger LANGUAGE plpgsql AS $$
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
END $$;
--> statement-breakpoint
CREATE TRIGGER notification_destination_snapshot AFTER INSERT ON webhook_events
  FOR EACH ROW EXECUTE FUNCTION snapshot_notification_destinations();
