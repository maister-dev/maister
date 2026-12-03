SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
SET LOCAL statement_timeout = '120s';
--> statement-breakpoint
ALTER TABLE brain_snapshots ADD COLUMN legacy_duplicate boolean NOT NULL DEFAULT false;
--> statement-breakpoint
-- Pre-0015 writers could persist the same ambient delivery more than once.
-- Keep all original evidence. The first receipt continues to own the deduplication key.
WITH historical AS (
  SELECT id, row_number() OVER (
    PARTITION BY run_id, node_attempt_id, surface, query_hash, retrieval_mode, embedding_model
    ORDER BY created_at, id
  ) AS ordinal
  FROM brain_snapshots
  WHERE trigger = 'ambient' AND run_id IS NOT NULL AND surface IN ('flow', 'agent', 'company_agent', 'company_flow')
)
UPDATE brain_snapshots s SET legacy_duplicate = true
FROM historical h WHERE h.id = s.id AND h.ordinal > 1;
--> statement-breakpoint
DROP INDEX IF EXISTS brain_snapshots_run_ambient_dedup_uq;
--> statement-breakpoint
CREATE UNIQUE INDEX brain_snapshots_run_ambient_dedup_uq
  ON brain_snapshots(run_id, node_attempt_id, surface, query_hash, retrieval_mode, embedding_model)
  NULLS NOT DISTINCT
  WHERE NOT legacy_duplicate AND trigger = 'ambient' AND run_id IS NOT NULL AND surface IN ('flow', 'agent', 'company_agent', 'company_flow');
--> statement-breakpoint
ALTER TABLE brain_record_changes ADD COLUMN edit_reason text
  CHECK (edit_reason IS NULL OR char_length(edit_reason) BETWEEN 1 AND 2000);
