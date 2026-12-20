SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
CREATE TABLE "hitl_api_answer_receipts" (
	"hitl_request_id" text PRIMARY KEY NOT NULL,
	"token_id" text NOT NULL,
	"owner_user_id" text,
	"credential_class" text NOT NULL,
	"accepted_at" timestamp with time zone NOT NULL,
	"answer_digest" text NOT NULL,
	CONSTRAINT "hitl_api_answer_owner" CHECK (("hitl_api_answer_receipts"."credential_class" IN ('P','U') AND "hitl_api_answer_receipts"."owner_user_id" IS NOT NULL)
      OR ("hitl_api_answer_receipts"."credential_class" = 'S' AND "hitl_api_answer_receipts"."owner_user_id" IS NULL)),
	CONSTRAINT "hitl_api_answer_digest" CHECK ("hitl_api_answer_receipts"."answer_digest" ~ '^[a-f0-9]{64}$')
);
--> statement-breakpoint
ALTER TABLE "hitl_requests" ADD COLUMN "accepted_id" text;--> statement-breakpoint
ALTER TABLE "hitl_requests" ADD COLUMN "answer_accepted_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "hitl_requests" ADD COLUMN "closed_undelivered_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "hitl_requests" ADD COLUMN "delivery_attempt_count" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "hitl_requests" ADD COLUMN "delivery_command_id" text;--> statement-breakpoint
ALTER TABLE "hitl_requests" ADD COLUMN "last_delivery_error_code" text;--> statement-breakpoint
ALTER TABLE "hitl_requests" ADD COLUMN "last_delivery_error_reason" text;--> statement-breakpoint
ALTER TABLE "hitl_requests" ADD COLUMN "retrigger_event_id" bigint;--> statement-breakpoint
ALTER TABLE "hitl_requests" ADD COLUMN "successor_run_id" text;--> statement-breakpoint
ALTER TABLE "hitl_requests" ADD COLUMN "continuation_outcome" text;--> statement-breakpoint
ALTER TABLE "hitl_requests" ADD COLUMN "continuation_reason" text;--> statement-breakpoint
ALTER TABLE "hitl_api_answer_receipts" ADD CONSTRAINT "hitl_api_answer_receipts_hitl_request_id_hitl_requests_id_fk" FOREIGN KEY ("hitl_request_id") REFERENCES "public"."hitl_requests"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "hitl_delivery_command_uq" ON "hitl_requests" USING btree ("delivery_command_id") WHERE "hitl_requests"."delivery_command_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "hitl_retrigger_event_idx" ON "hitl_requests" USING btree ("retrigger_event_id") WHERE "hitl_requests"."retrigger_event_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "hitl_successor_run_idx" ON "hitl_requests" USING btree ("successor_run_id") WHERE "hitl_requests"."successor_run_id" IS NOT NULL;--> statement-breakpoint
ALTER TABLE "hitl_requests" ADD CONSTRAINT "hitl_requests_accepted_id_unique" UNIQUE("accepted_id");--> statement-breakpoint
ALTER TABLE "hitl_requests" ADD CONSTRAINT "hitl_accepted_pair" CHECK (("hitl_requests"."accepted_id" IS NULL) = ("hitl_requests"."answer_accepted_at" IS NULL)) NOT VALID;--> statement-breakpoint
ALTER TABLE "hitl_requests" VALIDATE CONSTRAINT "hitl_accepted_pair";--> statement-breakpoint
ALTER TABLE "hitl_requests" ADD CONSTRAINT "hitl_delivery_attempts" CHECK ("hitl_requests"."delivery_attempt_count" >= 0) NOT VALID;--> statement-breakpoint
ALTER TABLE "hitl_requests" VALIDATE CONSTRAINT "hitl_delivery_attempts";--> statement-breakpoint
ALTER TABLE "hitl_requests" ADD CONSTRAINT "hitl_continuation_outcome" CHECK ("hitl_requests"."continuation_outcome" IN ('pending','queued','continued','refused','skipped','terminal')) NOT VALID;--> statement-breakpoint
ALTER TABLE "hitl_requests" VALIDATE CONSTRAINT "hitl_continuation_outcome";
--> statement-breakpoint
CREATE FUNCTION guard_hitl_answer_receipt() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_TABLE_NAME = 'hitl_api_answer_receipts' THEN
    RAISE EXCEPTION 'API answer provenance is immutable' USING ERRCODE='23514';
  END IF;
  IF OLD.accepted_id IS NOT NULL AND (
    NEW.accepted_id IS DISTINCT FROM OLD.accepted_id OR NEW.answer_accepted_at IS DISTINCT FROM OLD.answer_accepted_at
    OR NEW.answer_attribution IS DISTINCT FROM OLD.answer_attribution
    OR NEW.kind IS DISTINCT FROM OLD.kind OR NEW.step_id IS DISTINCT FROM OLD.step_id
    OR (OLD.kind IN ('form','human') AND (OLD.schema ? 'structuredAsk' OR OLD.schema->>'kind' = 'structured_ask')
        AND (NEW.response IS DISTINCT FROM OLD.response OR NEW.additional_note IS DISTINCT FROM OLD.additional_note
          OR NEW.schema IS DISTINCT FROM OLD.schema))
    OR NEW.run_id IS DISTINCT FROM OLD.run_id OR NEW.id IS DISTINCT FROM OLD.id
    OR (OLD.delivery_command_id IS NOT NULL AND NEW.delivery_command_id IS DISTINCT FROM OLD.delivery_command_id)
    OR (OLD.retrigger_event_id IS NOT NULL AND NEW.retrigger_event_id IS DISTINCT FROM OLD.retrigger_event_id)
    OR (OLD.successor_run_id IS NOT NULL AND NEW.successor_run_id IS DISTINCT FROM OLD.successor_run_id)
  ) THEN
    RAISE EXCEPTION 'Accepted HITL identity is immutable' USING ERRCODE='23514';
  END IF;
  IF NEW.kind='permission' AND NEW.responded_at IS NOT NULL AND OLD.responded_at IS NULL
     AND NEW.response->'_closed'->>'reason' IN ('permission_not_pending','session_ended','request_changed','not_requested','delivery_rejected') THEN
    NEW.closed_undelivered_at := NEW.responded_at;
    NEW.last_delivery_error_code := 'HITL_TIMEOUT';
    NEW.last_delivery_error_reason := NEW.response->'_closed'->>'reason';
    NEW.continuation_outcome := 'terminal';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER hitl_answer_receipt_guard BEFORE UPDATE ON hitl_requests
  FOR EACH ROW EXECUTE FUNCTION guard_hitl_answer_receipt();
--> statement-breakpoint
CREATE TRIGGER hitl_api_answer_receipt_guard BEFORE UPDATE ON hitl_api_answer_receipts
  FOR EACH ROW EXECUTE FUNCTION guard_hitl_answer_receipt();
