CREATE EXTENSION IF NOT EXISTS pg_trgm;--> statement-breakpoint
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
$$;--> statement-breakpoint
ALTER TABLE "space_discussion_turn_sources" DROP CONSTRAINT "space_discussion_turn_sources_kind_check";--> statement-breakpoint
ALTER TABLE "agent_memory_note_index" ADD COLUMN "body_snippet" text;--> statement-breakpoint
ALTER TABLE "platform_runtime_settings" ADD COLUMN "ambient_memory_enabled" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "projects" ADD COLUMN "ambient_memory_enabled" boolean;--> statement-breakpoint
ALTER TABLE "spaces" ADD COLUMN "ambient_company_knowledge_enabled" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "space_discussion_turn_sources" ADD CONSTRAINT "space_discussion_turn_sources_kind_check" CHECK ("space_discussion_turn_sources"."source_kind" IN ('board','repo_file','brain','company_knowledge','artifact','discussion','reference'));--> statement-breakpoint
UPDATE "agent_memory_note_index" AS idx
SET "body_snippet" = left(payload."content", 4000)
FROM "agent_memory_revision_payloads" AS payload
WHERE payload."vault_id" = idx."vault_id"
  AND payload."note_id" = idx."note_id"
  AND payload."revision_id" = idx."revision_id"
  AND idx."body_snippet" IS NULL;--> statement-breakpoint
CREATE INDEX "agent_memory_index_tsv_multi_gin" ON "agent_memory_note_index" USING gin (public.maister_build_multilingual_tsv("path", "body_snippet", '', ''));--> statement-breakpoint
CREATE INDEX "agent_memory_index_path_trgm_gin" ON "agent_memory_note_index" USING gin ("path" gin_trgm_ops);--> statement-breakpoint
CREATE INDEX "agent_memory_index_body_snippet_trgm_gin" ON "agent_memory_note_index" USING gin (left("body_snippet", 4000) gin_trgm_ops);--> statement-breakpoint
CREATE INDEX "librarian_memory_item_revisions_tsv_multi_gin" ON "librarian_memory_item_revisions" USING gin (public.maister_build_multilingual_tsv('', "content", '', ''));--> statement-breakpoint
CREATE INDEX "librarian_memory_item_revisions_content_trgm_gin" ON "librarian_memory_item_revisions" USING gin (left("content", 4000) gin_trgm_ops);
