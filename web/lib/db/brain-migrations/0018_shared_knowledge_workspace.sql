ALTER TABLE brain_items
  ADD COLUMN path text,
  ADD COLUMN path_key text,
  ADD CONSTRAINT brain_items_path_shape_check CHECK (
    (path IS NULL AND path_key IS NULL) OR
    (path IS NOT NULL AND path_key IS NOT NULL AND octet_length(path) BETWEEN 1 AND 512 AND octet_length(path_key) BETWEEN 1 AND 512)
  ),
  ADD CONSTRAINT brain_items_project_path_unique UNIQUE (project_id, path_key) DEFERRABLE INITIALLY IMMEDIATE,
  ADD CONSTRAINT brain_items_company_path_unique UNIQUE (company_id, path_key) DEFERRABLE INITIALLY IMMEDIATE;
--> statement-breakpoint
ALTER TABLE brain_record_revisions
  ADD COLUMN path text,
  ADD COLUMN tags jsonb CHECK (tags IS NULL OR jsonb_typeof(tags) = 'array'),
  ADD COLUMN aliases jsonb CHECK (aliases IS NULL OR (jsonb_typeof(aliases) = 'array' AND jsonb_array_length(aliases) <= 20)),
  ADD COLUMN frontmatter text CHECK (frontmatter IS NULL OR octet_length(frontmatter) <= 16000);
--> statement-breakpoint
-- Only the live head has a trustworthy pre-migration tag snapshot.
ALTER TABLE brain_record_revisions DISABLE TRIGGER brain_record_revisions_immutable;
UPDATE brain_record_revisions r SET tags = i.tags
FROM brain_items i WHERE r.record_id = i.id AND r.revision = i.current_revision;
ALTER TABLE brain_record_revisions ENABLE TRIGGER brain_record_revisions_immutable;
--> statement-breakpoint
CREATE TABLE brain_workspace_link_occurrences (
  record_id text NOT NULL,
  revision integer NOT NULL,
  occurrence integer NOT NULL CHECK (occurrence >= 0),
  kind text NOT NULL CHECK (kind IN ('relation', 'mention', 'source')),
  target_kind text NOT NULL CHECK (target_kind IN ('knowledge', 'repository_section', 'run', 'run_result', 'witness')),
  target_id text NOT NULL,
  target_revision integer CHECK (target_revision > 0),
  token text,
  start_offset integer,
  end_offset integer,
  property text,
  PRIMARY KEY (record_id, revision, occurrence),
  FOREIGN KEY (record_id, revision) REFERENCES brain_record_revisions(record_id, revision) ON DELETE CASCADE,
  CHECK ((
    (kind = 'relation' AND property IN ('depends_on', 'related_to') AND start_offset IS NULL AND end_offset IS NULL)
    OR (kind = 'mention' AND property IS NULL AND start_offset >= 0 AND end_offset > start_offset)
    OR (kind = 'source' AND property IS NULL AND start_offset IS NULL AND end_offset IS NULL)
  ) IS TRUE)
);
--> statement-breakpoint
CREATE INDEX brain_workspace_links_incoming_idx
ON brain_workspace_link_occurrences (target_kind, target_id, target_revision, record_id, revision);
--> statement-breakpoint
CREATE TABLE brain_lesson_extractions (
  project_id text NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  run_id text NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  episode_key text NOT NULL CHECK (episode_key ~ '^[0-9a-f]{64}$'),
  candidate_slot integer NOT NULL CHECK (candidate_slot >= 0),
  candidate_version integer NOT NULL DEFAULT 1 CHECK (candidate_version > 0),
  proposal_id text REFERENCES brain_proposals(id) ON DELETE RESTRICT,
  state text NOT NULL CHECK (state IN ('pending', 'ready', 'insufficient')),
  candidate jsonb,
  lease_token text,
  lease_until timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (project_id, run_id, episode_key, candidate_slot),
  CHECK ((lease_token IS NULL) = (lease_until IS NULL) AND (lease_token IS NULL OR state = 'pending')),
  CHECK (candidate IS NULL OR (jsonb_typeof(candidate) = 'object' AND pg_column_size(candidate) <= 524288))
);
--> statement-breakpoint
CREATE TABLE brain_workspace_snapshot_receipts (
  project_id text NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  actor_user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  delivery_key text NOT NULL,
  request_digest text NOT NULL CHECK (request_digest ~ '^[0-9a-f]{64}$'),
  outcome jsonb NOT NULL CHECK (jsonb_typeof(outcome) = 'object' AND pg_column_size(outcome) <= 524288),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (project_id, actor_user_id, delivery_key)
);
--> statement-breakpoint
CREATE TABLE librarian_memory_embeddings (
  user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  item_id text NOT NULL,
  revision integer NOT NULL,
  body_hash text NOT NULL CHECK (body_hash ~ '^[0-9a-f]{64}$'),
  model text NOT NULL,
  dimensions integer NOT NULL CHECK (dimensions BETWEEN 1 AND 2000),
  generation text NOT NULL CHECK (generation ~ '^[0-9a-f]{64}$'),
  forget_generation integer NOT NULL CHECK (forget_generation >= 0),
  state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'ready', 'poisoned')),
  vector vector,
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts BETWEEN 0 AND 5),
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  lease_token text,
  lease_until timestamptz,
  PRIMARY KEY (user_id, item_id, revision, model, dimensions, generation),
  FOREIGN KEY (item_id, revision) REFERENCES librarian_memory_item_revisions(item_id, revision) ON DELETE CASCADE,
  CHECK ((state = 'ready') = (vector IS NOT NULL)),
  CHECK (vector IS NULL OR vector_dims(vector) = dimensions),
  CHECK ((lease_token IS NULL) = (lease_until IS NULL) AND (lease_token IS NULL OR state = 'pending'))
);
--> statement-breakpoint
CREATE INDEX librarian_memory_embeddings_due_idx
ON librarian_memory_embeddings (model, dimensions, generation, next_attempt_at, user_id, item_id)
WHERE state = 'pending';
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.brain_check_current_revision()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
DECLARE consistent boolean;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM brain_items WHERE id=NEW.id) THEN RETURN NULL; END IF;
  SELECT (i.title=r.title AND i.content=r.assertion AND i.kind=r.kind AND i.path IS NOT DISTINCT FROM r.path AND i.tags IS NOT DISTINCT FROM r.tags AND i.source_restrictions IS NOT DISTINCT FROM r.source_restrictions) INTO consistent
  FROM brain_items i JOIN brain_record_revisions r ON r.record_id=i.id AND r.revision=i.current_revision
  WHERE i.id=NEW.id;
  IF consistent IS DISTINCT FROM true THEN
    RAISE EXCEPTION 'Knowledge head must match its immutable revision' USING ERRCODE='23514', CONSTRAINT='brain_record_head_matches_revision';
  END IF;
  IF EXISTS (SELECT 1 FROM brain_items i JOIN brain_record_grants g ON g.record_id=i.id WHERE i.id=NEW.id AND i.visibility='owner_grants' AND g.revoked_at IS NULL) THEN
    RAISE EXCEPTION 'Narrower record grants require a restricted projection' USING ERRCODE='23514', CONSTRAINT='brain_record_grants_require_restriction';
  END IF;
  RETURN NULL;
END $function$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.brain_capture_legacy_revision()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
BEGIN
  IF current_setting('maister.knowledge_writer',true) = 'native_v1' THEN RETURN NULL; END IF;
  IF TG_OP = 'UPDATE' AND NEW.current_revision=OLD.current_revision THEN RETURN NULL; END IF;
  INSERT INTO brain_record_revisions(record_id,revision,assertion,title,kind,basis,content_sha256,attribution,freshness,limitations,provenance,source_restrictions,path,tags)
  VALUES (NEW.id,NEW.current_revision,NEW.content,NEW.title,NEW.kind,'unknown',encode(sha256(convert_to(NEW.content,'UTF8')),'hex'),
    jsonb_build_object('kind','legacy_unknown','id',NULL,'runId',NEW.source_run_id,'attemptId',NEW.source_node_attempt_id),
    jsonb_build_object('state','unknown','applicability','unknown','observedAt',NULL,'sourceAt',NULL,'capturedAt',now()),
    '["Legacy writer metadata does not establish submitting identity, observation time or confirmation."]'::jsonb,'legacy_writer',NEW.source_restrictions,NEW.path,NEW.tags);
  RETURN NULL;
END $function$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.brain_legacy_revision_write()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
DECLARE old_provenance text;
BEGIN
  -- Only trusted native services set this transaction-local writer declaration.
  IF current_setting('maister.knowledge_writer',true) = 'native_v1' THEN RETURN NEW; END IF;
  IF TG_OP = 'INSERT' AND NEW.path IS NOT NULL THEN
    RAISE EXCEPTION 'Native revision authority is required' USING ERRCODE='23514', CONSTRAINT='brain_record_native_writer_required';
  END IF;
  IF TG_OP = 'UPDATE' THEN
    IF NEW.path IS DISTINCT FROM OLD.path OR NEW.path_key IS DISTINCT FROM OLD.path_key THEN
      RAISE EXCEPTION 'Native revision authority is required' USING ERRCODE='23514', CONSTRAINT='brain_record_native_writer_required';
    END IF;
    IF NEW.current_revision <> OLD.current_revision THEN
      RAISE EXCEPTION 'Native revision authority is required' USING ERRCODE='23514', CONSTRAINT='brain_record_native_writer_required';
    END IF;
    IF NEW.title IS NOT DISTINCT FROM OLD.title AND NEW.content IS NOT DISTINCT FROM OLD.content AND NEW.kind IS NOT DISTINCT FROM OLD.kind AND NEW.tags IS NOT DISTINCT FROM OLD.tags THEN RETURN NEW; END IF;
    SELECT provenance INTO old_provenance FROM brain_record_revisions WHERE record_id=OLD.id AND revision=OLD.current_revision;
    IF old_provenance IN ('submitted', 'human_direct') THEN
      RAISE EXCEPTION 'Structured assertions require an attributed correction' USING ERRCODE='23514', CONSTRAINT='brain_record_native_writer_required';
    END IF;
    NEW.current_revision := OLD.current_revision + 1;
  END IF;
  RETURN NEW;
END $function$;
