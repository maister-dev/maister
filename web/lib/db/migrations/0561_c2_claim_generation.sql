-- ADR-255 (P5/EDGE-DAR-03): monotonic C2 admission claim generation so delayed
-- clearC2Claim or stale sweep cleanup compares generation + arm + target before
-- clearing and can never erase a replacement claim for the same task ID.
ALTER TABLE "tasks" ADD COLUMN "queue_claim_generation" integer DEFAULT 0 NOT NULL;
