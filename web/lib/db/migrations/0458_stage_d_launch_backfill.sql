CREATE TABLE "task_launch_request_backfill" (
	"id" text PRIMARY KEY NOT NULL,
	"after_intent_id" text,
	"scanned" bigint DEFAULT 0 NOT NULL,
	"complete" boolean DEFAULT false NOT NULL,
	"completed_at" timestamp with time zone,
	CONSTRAINT "task_launch_request_backfill_singleton_ck" CHECK ("task_launch_request_backfill"."id" = 'singleton'),
	CONSTRAINT "task_launch_request_backfill_state_ck" CHECK ("task_launch_request_backfill"."scanned" >= 0 AND "task_launch_request_backfill"."complete" = ("task_launch_request_backfill"."completed_at" IS NOT NULL))
);
--> statement-breakpoint
INSERT INTO task_launch_request_backfill (id) VALUES ('singleton');
--> statement-breakpoint
CREATE FUNCTION backfill_stage_d_launch_requests(batch_size integer)
RETURNS TABLE (after_intent_id text, scanned bigint, complete boolean)
LANGUAGE plpgsql AS $$
DECLARE progress task_launch_request_backfill%ROWTYPE;
DECLARE last_id text;
DECLARE page_size bigint;
BEGIN
  IF batch_size IS NULL OR batch_size < 1 OR batch_size > 10000 THEN
    RAISE EXCEPTION 'Stage D request backfill batch size must be between 1 and 10000'
      USING ERRCODE = '22023';
  END IF;
  SELECT * INTO STRICT progress FROM task_launch_request_backfill WHERE id = 'singleton' FOR UPDATE;
  IF NOT progress.complete THEN
    WITH page AS MATERIALIZED (
      SELECT i.id, i.project_id, i.task_id, i.principal_kind, i.principal_id,
             i.operation, i.request_key, i.payload_digest, i.reservation_lane, i.state_version, i.accepted_at
      FROM task_launch_intents i
      WHERE progress.after_intent_id IS NULL OR i.id > progress.after_intent_id
      ORDER BY i.id
      LIMIT batch_size
    ), mirrored AS (
      INSERT INTO task_launch_requests (
        id, project_id, task_id, principal_kind, principal_id, operation, request_key,
        payload_digest, state, reservation_lane, state_version, policy_version, requested_at
      )
      SELECT id, project_id, task_id, principal_kind, principal_id, operation, request_key,
             payload_digest, 'accepted', reservation_lane, state_version, 1, accepted_at
      FROM page
      ON CONFLICT (id) DO NOTHING
    )
    SELECT max(id), count(*) INTO last_id, page_size FROM page;

    UPDATE task_launch_request_backfill p SET
      after_intent_id = coalesce(last_id, p.after_intent_id),
      scanned = p.scanned + page_size,
      complete = page_size < batch_size,
      completed_at = CASE WHEN page_size < batch_size THEN clock_timestamp() ELSE NULL END
    WHERE p.id = 'singleton'
    RETURNING p.* INTO progress;
  END IF;

  RETURN QUERY SELECT progress.after_intent_id, progress.scanned, progress.complete;
END;
$$;
