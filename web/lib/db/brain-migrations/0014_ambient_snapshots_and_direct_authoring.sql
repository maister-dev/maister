SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
SET LOCAL statement_timeout = '120s';
--> statement-breakpoint
ALTER TABLE brain_snapshots DROP CONSTRAINT brain_snapshots_owner_check;
--> statement-breakpoint
ALTER TABLE brain_snapshots ALTER COLUMN embedding_model DROP NOT NULL;
--> statement-breakpoint
ALTER TABLE brain_snapshots
  ADD COLUMN surface text NOT NULL DEFAULT 'explicit',
  ADD COLUMN librarian_turn_id text REFERENCES librarian_turns(id) ON DELETE CASCADE,
  ADD COLUMN space_discussion_turn_id text REFERENCES space_discussion_turns(id) ON DELETE CASCADE,
  ADD COLUMN scratch_message_id text,
  ADD COLUMN scratch_turn_seq integer,
  ADD COLUMN retrieval_mode text NOT NULL DEFAULT 'hybrid',
  ADD COLUMN rendered_chars integer NOT NULL DEFAULT 0,
  ADD COLUMN scope_counts jsonb NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN dismissed_refs jsonb NOT NULL DEFAULT '[]'::jsonb;
--> statement-breakpoint
UPDATE brain_snapshots
SET surface = 'flow'
WHERE trigger = 'ambient' AND run_id IS NOT NULL AND project_id IS NOT NULL;
--> statement-breakpoint
ALTER TABLE brain_snapshots
  ADD CONSTRAINT brain_snapshots_surface_check
    CHECK (surface IN ('flow', 'scratch', 'agent', 'company_agent', 'company_flow', 'librarian', 'space_discussion', 'explicit')),
  ADD CONSTRAINT brain_snapshots_retrieval_mode_check
    CHECK (retrieval_mode IN ('hybrid', 'lexical-only')),
  ADD CONSTRAINT brain_snapshots_embedding_mode_check
    CHECK ((retrieval_mode = 'hybrid') = (embedding_model IS NOT NULL)),
  ADD CONSTRAINT brain_snapshots_rendered_chars_check
    CHECK (rendered_chars >= 0),
  ADD CONSTRAINT brain_snapshots_scratch_seq_check
    CHECK (scratch_turn_seq IS NULL OR scratch_turn_seq >= 0),
  ADD CONSTRAINT brain_snapshots_scope_counts_check
    CHECK (jsonb_typeof(scope_counts) = 'object'),
  ADD CONSTRAINT brain_snapshots_dismissed_refs_check
    CHECK (jsonb_typeof(dismissed_refs) = 'array'),
  ADD CONSTRAINT brain_snapshots_owner_check CHECK (
    NOT (project_id IS NOT NULL AND company_id IS NOT NULL)
    AND (
      (surface = 'librarian' AND librarian_turn_id IS NOT NULL AND project_id IS NULL AND company_id IS NULL)
      OR (surface = 'space_discussion' AND space_discussion_turn_id IS NOT NULL AND project_id IS NULL AND company_id IS NULL)
      OR (surface = 'scratch' AND run_id IS NOT NULL AND scratch_message_id IS NOT NULL AND company_id IS NULL)
      OR (surface IN ('flow', 'agent') AND project_id IS NOT NULL AND run_id IS NOT NULL)
      OR (surface IN ('company_agent', 'company_flow') AND company_id IS NOT NULL AND project_id IS NULL AND run_id IS NOT NULL)
      OR (surface = 'explicit' AND ((project_id IS NULL) <> (company_id IS NULL)))
    )
  );
--> statement-breakpoint
CREATE INDEX brain_snapshots_librarian_turn_idx
  ON brain_snapshots(librarian_turn_id) WHERE librarian_turn_id IS NOT NULL;
--> statement-breakpoint
CREATE INDEX brain_snapshots_space_turn_idx
  ON brain_snapshots(space_discussion_turn_id) WHERE space_discussion_turn_id IS NOT NULL;
--> statement-breakpoint
CREATE INDEX brain_snapshots_scratch_msg_idx
  ON brain_snapshots(run_id, scratch_message_id) WHERE scratch_message_id IS NOT NULL;
--> statement-breakpoint
CREATE INDEX brain_snapshots_run_attempt_idx
  ON brain_snapshots(run_id, node_attempt_id) WHERE run_id IS NOT NULL;
--> statement-breakpoint
CREATE UNIQUE INDEX brain_snapshots_librarian_turn_uq
  ON brain_snapshots(librarian_turn_id) WHERE surface = 'librarian' AND librarian_turn_id IS NOT NULL;
--> statement-breakpoint
CREATE UNIQUE INDEX brain_snapshots_space_turn_uq
  ON brain_snapshots(space_discussion_turn_id) WHERE surface = 'space_discussion' AND space_discussion_turn_id IS NOT NULL;
--> statement-breakpoint
CREATE UNIQUE INDEX brain_snapshots_scratch_msg_uq
  ON brain_snapshots(run_id, scratch_message_id) WHERE surface = 'scratch' AND scratch_message_id IS NOT NULL;
--> statement-breakpoint
CREATE UNIQUE INDEX brain_snapshots_run_ambient_dedup_uq
  ON brain_snapshots(run_id, node_attempt_id, surface, query_hash, retrieval_mode, embedding_model)
  NULLS NOT DISTINCT
  WHERE trigger = 'ambient' AND run_id IS NOT NULL AND surface IN ('flow', 'agent', 'company_agent', 'company_flow');
--> statement-breakpoint
ALTER TABLE brain_record_revisions DROP CONSTRAINT brain_record_revisions_provenance_check;
--> statement-breakpoint
ALTER TABLE brain_record_revisions ADD CONSTRAINT brain_record_revisions_provenance_check
  CHECK (provenance IN ('submitted', 'human_direct', 'legacy_migration', 'legacy_writer'));
--> statement-breakpoint
ALTER TABLE brain_record_revisions DROP CONSTRAINT brain_record_revisions_content_bounds;
--> statement-breakpoint
ALTER TABLE brain_record_revisions ADD CONSTRAINT brain_record_revisions_content_bounds
  CHECK (provenance NOT IN ('submitted', 'human_direct') OR (length(title) BETWEEN 1 AND 256 AND length(assertion) BETWEEN 1 AND 32000));
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.brain_legacy_revision_write() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE old_provenance text;
BEGIN
  -- Only trusted native services set this transaction-local writer declaration.
  IF current_setting('maister.knowledge_writer',true) = 'native_v1' THEN RETURN NEW; END IF;
  IF TG_OP = 'UPDATE' THEN
    IF NEW.current_revision <> OLD.current_revision THEN
      RAISE EXCEPTION 'Native revision authority is required' USING ERRCODE='23514', CONSTRAINT='brain_record_native_writer_required';
    END IF;
    IF NEW.title IS NOT DISTINCT FROM OLD.title AND NEW.content IS NOT DISTINCT FROM OLD.content AND NEW.kind IS NOT DISTINCT FROM OLD.kind THEN RETURN NEW; END IF;
    SELECT provenance INTO old_provenance FROM brain_record_revisions WHERE record_id=OLD.id AND revision=OLD.current_revision;
    IF old_provenance IN ('submitted', 'human_direct') THEN
      RAISE EXCEPTION 'Structured assertions require an attributed correction' USING ERRCODE='23514', CONSTRAINT='brain_record_native_writer_required';
    END IF;
    NEW.current_revision := OLD.current_revision + 1;
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TABLE brain_direct_write_deliveries (
  id text PRIMARY KEY DEFAULT gen_random_uuid()::text,
  project_id text REFERENCES projects(id) ON DELETE CASCADE,
  company_id text REFERENCES companies(id) ON DELETE RESTRICT,
  principal_key text NOT NULL CHECK (length(principal_key) BETWEEN 1 AND 256),
  delivery_key text NOT NULL CHECK (length(delivery_key) BETWEEN 8 AND 128),
  request_digest text NOT NULL CHECK (request_digest ~ '^[a-f0-9]{64}$'),
  record_id text NOT NULL REFERENCES brain_items(id) ON DELETE CASCADE,
  revision integer NOT NULL CHECK (revision > 0),
  received_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK ((project_id IS NULL) <> (company_id IS NULL)),
  FOREIGN KEY (record_id, revision) REFERENCES brain_record_revisions(record_id, revision) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE UNIQUE INDEX brain_direct_write_deliveries_project_uq
  ON brain_direct_write_deliveries(project_id, principal_key, delivery_key) WHERE project_id IS NOT NULL;
--> statement-breakpoint
CREATE UNIQUE INDEX brain_direct_write_deliveries_company_uq
  ON brain_direct_write_deliveries(company_id, principal_key, delivery_key) WHERE company_id IS NOT NULL;
--> statement-breakpoint
CREATE TRIGGER brain_direct_write_deliveries_immutable
  BEFORE UPDATE OR DELETE ON brain_direct_write_deliveries
  FOR EACH ROW EXECUTE FUNCTION brain_guard_submission_history();
--> statement-breakpoint
CREATE TABLE brain_freshness_overrides (
  id text PRIMARY KEY DEFAULT gen_random_uuid()::text,
  override_sequence bigint GENERATED ALWAYS AS IDENTITY NOT NULL UNIQUE,
  record_id text NOT NULL,
  record_revision integer NOT NULL CHECK (record_revision > 0),
  state text NOT NULL CHECK (state IN ('stale', 'current')),
  reason text NOT NULL CHECK (length(reason) BETWEEN 1 AND 2000),
  actor jsonb NOT NULL CHECK (jsonb_typeof(actor) = 'object'),
  idempotency_key text NOT NULL CHECK (length(idempotency_key) BETWEEN 8 AND 128),
  request_digest text NOT NULL CHECK (request_digest ~ '^[a-f0-9]{64}$'),
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (record_id, idempotency_key),
  FOREIGN KEY (record_id, record_revision) REFERENCES brain_record_revisions(record_id, revision) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE INDEX brain_freshness_overrides_revision_order_idx
  ON brain_freshness_overrides(record_id, record_revision, override_sequence DESC);
--> statement-breakpoint
CREATE TRIGGER brain_freshness_overrides_immutable
  BEFORE UPDATE OR DELETE ON brain_freshness_overrides
  FOR EACH ROW EXECUTE FUNCTION brain_reject_history_mutation();
