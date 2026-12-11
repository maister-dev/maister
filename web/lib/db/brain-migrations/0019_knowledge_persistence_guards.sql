-- Retain the path on each historical revision while releasing its active
-- reservation when the head is expired, superseded or withdrawn. Keep the
-- existing deferrable constraint names for atomic snapshot path swaps.
ALTER TABLE brain_items
  DROP CONSTRAINT brain_items_project_path_unique,
  DROP CONSTRAINT brain_items_company_path_unique,
  ADD COLUMN active_path_key text GENERATED ALWAYS AS (
    CASE WHEN status = 'active' THEN path_key END
  ) STORED,
  ADD CONSTRAINT brain_items_project_path_unique UNIQUE (project_id, active_path_key) DEFERRABLE INITIALLY IMMEDIATE,
  ADD CONSTRAINT brain_items_company_path_unique UNIQUE (company_id, active_path_key) DEFERRABLE INITIALLY IMMEDIATE;
--> statement-breakpoint
CREATE INDEX brain_lesson_extractions_proposal_idx ON brain_lesson_extractions (proposal_id);
--> statement-breakpoint
CREATE INDEX brain_lesson_extractions_run_idx ON brain_lesson_extractions (run_id);
