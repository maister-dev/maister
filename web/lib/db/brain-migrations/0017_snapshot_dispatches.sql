SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
CREATE TABLE brain_snapshot_dispatches (
  prompt_dispatch_key text PRIMARY KEY CHECK (length(prompt_dispatch_key) BETWEEN 1 AND 512),
  snapshot_id text NOT NULL REFERENCES brain_snapshots(id) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE INDEX brain_snapshot_dispatches_snapshot_idx ON brain_snapshot_dispatches(snapshot_id);
