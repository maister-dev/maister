ALTER TABLE "task_launch_requests" ADD COLUMN "terminal_witness" jsonb;--> statement-breakpoint
ALTER TABLE "task_launch_requests" ADD COLUMN "source_witness" jsonb;--> statement-breakpoint
ALTER TABLE "task_launch_requests" ADD CONSTRAINT "task_launch_requests_terminal_receipt_ck" CHECK ((
      ("task_launch_requests"."terminal_witness" IS NULL AND "task_launch_requests"."state" NOT IN ('cancelled', 'expired', 'replaced'))
      OR ("task_launch_requests"."policy_version" = 2 AND "task_launch_requests"."state" IN ('cancelled', 'expired', 'replaced', 'held')
        AND jsonb_typeof("task_launch_requests"."terminal_witness") = 'object'
        AND octet_length("task_launch_requests"."terminal_witness"::text) <= 2048
        AND length("task_launch_requests"."terminal_witness"->>'reason') BETWEEN 1 AND 128
        AND "task_launch_requests"."terminal_witness" - ARRAY['reason', 'requestKey', 'actorId', 'successorRequestId'] = '{}'::jsonb)
    ) IS TRUE);--> statement-breakpoint
ALTER TABLE "task_launch_requests" ADD CONSTRAINT "task_launch_requests_verified_source_ck" CHECK ((
      ("task_launch_requests"."source_witness" IS NULL AND ("task_launch_requests"."policy_version" = 1 OR "task_launch_requests"."state" <> 'accepted'))
      OR ("task_launch_requests"."policy_version" = 2 AND "task_launch_requests"."state" = 'accepted'
        AND jsonb_typeof("task_launch_requests"."source_witness") = 'object'
        AND octet_length("task_launch_requests"."source_witness"::text) <= 2048
        AND "task_launch_requests"."source_witness" ?& ARRAY['commit', 'sourceRevision', 'hostId', 'binding']
        AND "task_launch_requests"."source_witness" - ARRAY['commit', 'sourceRevision', 'hostId', 'binding'] = '{}'::jsonb
        AND ("task_launch_requests"."source_witness"->'commit' = 'null'::jsonb OR "task_launch_requests"."source_witness"->>'commit' ~ '^[a-f0-9]{40,64}$')
        AND "task_launch_requests"."source_witness"->>'sourceRevision' = "task_launch_requests"."request_witness"->>'sourceRevision'
        AND length("task_launch_requests"."source_witness"->>'hostId') BETWEEN 1 AND 128
        AND ("task_launch_requests"."policy_kind" <> 'pinned' OR "task_launch_requests"."source_witness"->>'hostId' = "task_launch_requests"."policy_host_id"))
    ) IS TRUE);--> statement-breakpoint
CREATE FUNCTION guard_stage_d_source_receipt_transition() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT ((OLD.state = 'pending_source' AND NEW.state IN ('accepted', 'held', 'expired', 'cancelled', 'replaced'))
    OR (OLD.state = 'held' AND NEW.state IN ('cancelled', 'replaced'))) THEN
    RAISE EXCEPTION 'The Stage D source request disposition is immutable'
      USING ERRCODE = '23514', CONSTRAINT = 'task_launch_source_transition';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER task_launch_requests_stage_d_receipt_transition
BEFORE UPDATE ON task_launch_requests
FOR EACH ROW WHEN (OLD.policy_version = 2)
EXECUTE FUNCTION guard_stage_d_source_receipt_transition();
