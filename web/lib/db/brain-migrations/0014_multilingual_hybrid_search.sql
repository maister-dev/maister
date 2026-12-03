SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
SET LOCAL statement_timeout = '120s';
--> statement-breakpoint
CREATE EXTENSION IF NOT EXISTS pg_trgm;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.maister_build_multilingual_tsv(
  title text,
  body text,
  extra_a text DEFAULT '',
  extra_b text DEFAULT ''
) RETURNS tsvector
  LANGUAGE sql
  IMMUTABLE
  PARALLEL SAFE
AS $$
  SELECT
    setweight(to_tsvector('russian', coalesce(title, '') || ' ' || coalesce(extra_a, '')), 'A')
    || setweight(to_tsvector('english', coalesce(title, '') || ' ' || coalesce(extra_a, '')), 'A')
    || setweight(to_tsvector('simple', coalesce(title, '') || ' ' || coalesce(extra_a, '')), 'A')
    || setweight(to_tsvector('russian', coalesce(extra_b, '')), 'B')
    || setweight(to_tsvector('english', coalesce(extra_b, '')), 'B')
    || setweight(to_tsvector('simple', coalesce(extra_b, '')), 'B')
    || setweight(to_tsvector('russian', coalesce(body, '')), 'C')
    || setweight(to_tsvector('english', coalesce(body, '')), 'C')
    || setweight(to_tsvector('simple', coalesce(body, '')), 'C');
$$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.brain_jsonb_tags_text(tags jsonb)
  RETURNS text
  LANGUAGE sql
  IMMUTABLE
  PARALLEL SAFE
AS $$
  SELECT CASE
    WHEN tags IS NULL OR jsonb_typeof(tags) <> 'array' THEN ''
    ELSE coalesce((SELECT string_agg(elem, ' ') FROM jsonb_array_elements_text(tags) AS elem), '')
  END;
$$;
--> statement-breakpoint
ALTER TABLE brain_items
  ADD COLUMN tsv_multi tsvector GENERATED ALWAYS AS (
    public.maister_build_multilingual_tsv(title, content, '', public.brain_jsonb_tags_text(tags))
  ) STORED,
  ADD COLUMN trgm_title text GENERATED ALWAYS AS (
    left(lower(coalesce(title, '')), 1000)
  ) STORED,
  ADD COLUMN trgm_body text GENERATED ALWAYS AS (
    left(lower(coalesce(content, '')), 4000)
  ) STORED;
--> statement-breakpoint
CREATE INDEX brain_items_tsv_multi_gin ON brain_items USING gin (tsv_multi);
--> statement-breakpoint
CREATE INDEX brain_items_trgm_title_gin ON brain_items USING gin (trgm_title gin_trgm_ops);
--> statement-breakpoint
CREATE INDEX brain_items_trgm_body_gin ON brain_items USING gin (trgm_body gin_trgm_ops);
--> statement-breakpoint
ALTER TABLE brain_chunks
  ADD COLUMN tsv_multi tsvector GENERATED ALWAYS AS (
    public.maister_build_multilingual_tsv(
      title,
      content,
      coalesce(symbol, '') || ' ' || coalesce(path, ''),
      ''
    )
  ) STORED,
  ADD COLUMN trgm_title text GENERATED ALWAYS AS (
    left(lower(trim(coalesce(title, '') || ' ' || coalesce(symbol, '') || ' ' || coalesce(path, ''))), 1000)
  ) STORED,
  ADD COLUMN trgm_body text GENERATED ALWAYS AS (
    left(lower(coalesce(content, '')), 4000)
  ) STORED;
--> statement-breakpoint
CREATE INDEX brain_chunks_tsv_multi_gin ON brain_chunks USING gin (tsv_multi);
--> statement-breakpoint
CREATE INDEX brain_chunks_trgm_title_gin ON brain_chunks USING gin (trgm_title gin_trgm_ops);
--> statement-breakpoint
CREATE INDEX brain_chunks_trgm_body_gin ON brain_chunks USING gin (trgm_body gin_trgm_ops);
--> statement-breakpoint
ALTER TABLE brain_index_jobs ALTER COLUMN project_id DROP NOT NULL;
--> statement-breakpoint
ALTER TABLE brain_index_jobs ADD COLUMN company_id text REFERENCES companies(id) ON DELETE RESTRICT;
--> statement-breakpoint
ALTER TABLE brain_index_jobs ADD COLUMN attempts integer NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE brain_index_jobs ADD COLUMN next_attempt_at timestamptz;
--> statement-breakpoint
ALTER TABLE brain_index_jobs ADD COLUMN last_error jsonb;
--> statement-breakpoint
ALTER TABLE brain_index_jobs ADD CONSTRAINT brain_index_jobs_owner_check
  CHECK ((project_id IS NULL) <> (company_id IS NULL));
--> statement-breakpoint
ALTER TABLE brain_index_jobs ADD CONSTRAINT brain_index_jobs_company_source_check
  CHECK (company_id IS NULL OR source_id IS NULL);
--> statement-breakpoint
ALTER TABLE brain_index_jobs ADD CONSTRAINT brain_index_jobs_attempts_check
  CHECK (attempts >= 0);
--> statement-breakpoint
CREATE INDEX brain_index_jobs_company_idx ON brain_index_jobs(company_id, id) WHERE company_id IS NOT NULL;
--> statement-breakpoint
CREATE INDEX brain_index_jobs_claim_due_idx ON brain_index_jobs(status, next_attempt_at, created_at) WHERE status IN ('queued', 'running');
