SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
CREATE TABLE "agent_event_claims" (
	"id" text PRIMARY KEY DEFAULT gen_random_uuid()::text NOT NULL,
	"project_id" text NOT NULL,
	"source_agent_id" text NOT NULL,
	"trigger_source" text NOT NULL,
	"issuer_kind" text NOT NULL,
	"issuer_key" text NOT NULL,
	"issuer_token_id" text,
	"external_event_id" bigint NOT NULL,
	"payload_digest" text NOT NULL,
	"task_id" text,
	"run_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "agent_event_claim_identity" UNIQUE("project_id","source_agent_id","trigger_source","issuer_key","external_event_id"),
	CONSTRAINT "agent_event_claim_shape" CHECK ("agent_event_claims"."external_event_id" > 0 AND "agent_event_claims"."payload_digest" ~ '^[0-9a-f]{64}$' AND
      (("agent_event_claims"."trigger_source"='domain_event' AND "agent_event_claims"."issuer_kind"='native' AND "agent_event_claims"."issuer_key"='domain_events' AND "agent_event_claims"."issuer_token_id" IS NULL)
       OR ("agent_event_claims"."trigger_source"='webhook' AND "agent_event_claims"."issuer_kind" IN ('S','U') AND "agent_event_claims"."issuer_token_id" IS NOT NULL
        AND "agent_event_claims"."issuer_key"="agent_event_claims"."issuer_token_id" AND length("agent_event_claims"."issuer_key")>0)))
);
--> statement-breakpoint
CREATE TABLE "agent_event_quarantine" (
	"project_id" text NOT NULL,
	"source_agent_id" text NOT NULL,
	"external_event_id" bigint NOT NULL,
	"trigger_source" text NOT NULL,
	CONSTRAINT "agent_event_quarantine_project_id_source_agent_id_external_event_id_trigger_source_pk" PRIMARY KEY("project_id","source_agent_id","external_event_id","trigger_source"),
	CONSTRAINT "agent_event_quarantine_source" CHECK ("agent_event_quarantine"."trigger_source" IN ('domain_event','webhook','*'))
);
--> statement-breakpoint
ALTER TABLE "agent_trigger_attempts" ADD COLUMN "agent_event_claim_id" text;--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "agent_event_claim_id" text;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "agent_event_claim_id" text;--> statement-breakpoint
ALTER TABLE "agent_event_claims" ADD CONSTRAINT "agent_event_claims_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_event_quarantine" ADD CONSTRAINT "agent_event_quarantine_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_trigger_attempts" ADD CONSTRAINT "agent_trigger_attempts_agent_event_claim_id_agent_event_claims_id_fk" FOREIGN KEY ("agent_event_claim_id") REFERENCES "public"."agent_event_claims"("id") ON DELETE no action ON UPDATE no action NOT VALID;--> statement-breakpoint
ALTER TABLE "agent_trigger_attempts" VALIDATE CONSTRAINT "agent_trigger_attempts_agent_event_claim_id_agent_event_claims_id_fk";--> statement-breakpoint
ALTER TABLE "runs" ADD CONSTRAINT "runs_agent_event_claim_id_agent_event_claims_id_fk" FOREIGN KEY ("agent_event_claim_id") REFERENCES "public"."agent_event_claims"("id") ON DELETE no action ON UPDATE no action NOT VALID;--> statement-breakpoint
ALTER TABLE "runs" VALIDATE CONSTRAINT "runs_agent_event_claim_id_agent_event_claims_id_fk";--> statement-breakpoint
ALTER TABLE "tasks" ADD CONSTRAINT "tasks_agent_event_claim_id_agent_event_claims_id_fk" FOREIGN KEY ("agent_event_claim_id") REFERENCES "public"."agent_event_claims"("id") ON DELETE no action ON UPDATE no action NOT VALID;--> statement-breakpoint
ALTER TABLE "tasks" VALIDATE CONSTRAINT "tasks_agent_event_claim_id_agent_event_claims_id_fk";--> statement-breakpoint
CREATE INDEX "agent_trigger_attempt_claim_idx" ON "agent_trigger_attempts" USING btree ("agent_event_claim_id");--> statement-breakpoint
CREATE UNIQUE INDEX "runs_agent_event_claim_uq" ON "runs" USING btree ("agent_event_claim_id") WHERE "runs"."agent_event_claim_id" IS NOT NULL AND "runs"."company_id" IS NULL AND "runs"."retry_of_run_id" IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "tasks_agent_event_claim_uq" ON "tasks" USING btree ("agent_event_claim_id") WHERE "tasks"."agent_event_claim_id" IS NOT NULL;
--> statement-breakpoint
-- Keep the digest independent of mention enrichment and binding revisions.
CREATE FUNCTION agent_event_digest(body jsonb) RETURNS text LANGUAGE sql IMMUTABLE STRICT AS $$
  SELECT encode(sha256(convert_to(body::text,'UTF8')),'hex')
$$;
--> statement-breakpoint
CREATE FUNCTION backfill_agent_event_claims() RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO agent_event_claims(project_id,source_agent_id,trigger_source,issuer_kind,issuer_key,
    external_event_id,payload_digest,task_id,run_id)
  SELECT r.project_id,coalesce(r.source_agent_id,r.agent_id),'domain_event','native','domain_events',
    e.id,agent_event_digest(jsonb_build_array(e.kind,e.payload)),t.id,r.id
  FROM runs r JOIN domain_events e ON e.id=r.trigger_event_id AND e.project_id=r.project_id
  LEFT JOIN tasks t ON t.id=r.task_id AND t.project_id=r.project_id
    AND t.agent_id=coalesce(r.source_agent_id,r.agent_id) AND t.trigger_event_id=e.id
  WHERE r.trigger_source='domain_event' AND r.company_id IS NULL AND r.retry_of_run_id IS NULL
    AND r.agent_event_claim_id IS NULL AND coalesce(r.source_agent_id,r.agent_id) IS NOT NULL
    AND e.id>0 AND e.company_id IS NULL
    AND NOT EXISTS (SELECT 1 FROM agent_event_quarantine q
      WHERE q.project_id=r.project_id AND q.source_agent_id=coalesce(r.source_agent_id,r.agent_id)
        AND q.external_event_id=e.id AND q.trigger_source IN ('*','domain_event'))
  ON CONFLICT ON CONSTRAINT agent_event_claim_identity DO NOTHING;

  -- A stopped worker can have an accepted task intent but no Run. Require a
  -- single matching native reservation. An existing task is not a carrier.
  WITH pending AS (
    SELECT a.id,a.project_id,a.source_agent_id,e.id event_id,
      agent_event_digest(jsonb_build_array(e.kind,e.payload)) digest,
      count(*) OVER (PARTITION BY a.project_id,a.source_agent_id,e.id) owners
    FROM agent_trigger_attempts a
    JOIN domain_events e ON e.project_id=a.project_id AND e.id=a.trigger_event_id
    JOIN task_launch_intents i ON i.project_id=a.project_id
      AND i.principal_kind='system' AND i.state IN ('queued','preparing','held')
      AND i.run_id IS NULL AND i.original_run_id IS NULL
    CROSS JOIN LATERAL (SELECT i.settings_snapshot->'serverExecution' src) s
    WHERE a.company_id IS NULL AND e.company_id IS NULL AND e.id>0
      AND a.trigger_source='domain_event' AND a.outcome='queued'
      AND a.run_id IS NULL AND a.original_run_id IS NULL AND a.agent_event_claim_id IS NULL
      AND i.settings_snapshot->'version'='2'::jsonb AND src->>'kind'='agent_trigger'
      AND i.principal_id='agent_trigger:'||(src->>'id')
      AND src->>'projectId'=a.project_id AND src->>'taskId'=i.task_id
      AND src#>>'{execution,agentId}'=a.source_agent_id
      AND src#>>'{execution,triggerSource}'='domain_event'
      AND src#>'{execution,triggerEventId}'=to_jsonb(e.id)
      AND src#>>'{execution,agentTriggerReservation,attemptId}'=a.id
      AND src#>>'{execution,agentTriggerReservation,runId}'=a.reserved_run_id
      AND NOT EXISTS (SELECT 1 FROM agent_event_quarantine q WHERE q.project_id=a.project_id
        AND q.source_agent_id=a.source_agent_id AND q.external_event_id=e.id
        AND q.trigger_source IN ('*','domain_event'))
  ), admitted AS (
    INSERT INTO agent_event_claims(project_id,source_agent_id,trigger_source,issuer_kind,
      issuer_key,external_event_id,payload_digest)
    SELECT project_id,source_agent_id,'domain_event','native','domain_events',event_id,digest
    FROM pending WHERE owners=1
    ON CONFLICT ON CONSTRAINT agent_event_claim_identity DO NOTHING
    RETURNING id,project_id,source_agent_id,external_event_id
  )
  UPDATE agent_trigger_attempts a SET agent_event_claim_id=c.id FROM pending p JOIN admitted c
    ON c.project_id=p.project_id AND c.source_agent_id=p.source_agent_id AND c.external_event_id=p.event_id
  WHERE a.id=p.id;

  -- An old worker may have bound that exact reservation during expansion.
  UPDATE agent_event_claims c SET run_id=r.id
  FROM agent_trigger_attempts a JOIN runs r ON r.id=a.reserved_run_id AND r.project_id=a.project_id
    AND r.trigger_source=a.trigger_source AND r.trigger_event_id=a.trigger_event_id
    AND coalesce(r.source_agent_id,r.agent_id)=a.source_agent_id AND r.retry_of_run_id IS NULL
  WHERE a.agent_event_claim_id=c.id AND c.issuer_kind='native' AND c.run_id IS NULL
    AND a.original_run_id=r.id AND r.agent_event_claim_id IS NULL;

  UPDATE runs r SET agent_event_claim_id=c.id FROM agent_event_claims c
  WHERE r.id=c.run_id AND r.agent_event_claim_id IS NULL AND c.issuer_kind='native';
  WITH RECURSIVE retry_chain AS (
    SELECT r.id, r.project_id, r.agent_event_claim_id
    FROM runs r
    WHERE r.agent_event_claim_id IS NOT NULL AND r.company_id IS NULL
    UNION ALL
    SELECT child.id, child.project_id, rc.agent_event_claim_id
    FROM runs child
    JOIN retry_chain rc ON child.retry_of_run_id = rc.id AND child.project_id = rc.project_id
    WHERE child.agent_event_claim_id IS NULL AND child.company_id IS NULL
  )
  UPDATE runs r SET agent_event_claim_id=rc.agent_event_claim_id FROM retry_chain rc
  WHERE r.id=rc.id AND r.agent_event_claim_id IS NULL;
  UPDATE tasks t SET agent_event_claim_id=c.id FROM agent_event_claims c
  WHERE t.id=c.task_id AND t.agent_event_claim_id IS NULL AND c.issuer_kind='native';
  UPDATE agent_trigger_attempts a SET agent_event_claim_id=c.id FROM agent_event_claims c
  WHERE a.project_id=c.project_id AND a.source_agent_id=c.source_agent_id
    AND a.trigger_source=c.trigger_source AND a.trigger_event_id=c.external_event_id
    AND c.issuer_kind='native' AND a.agent_event_claim_id IS NULL
    AND coalesce(a.original_run_id,a.run_id,a.reserved_run_id)=c.run_id;

  INSERT INTO agent_event_quarantine(project_id,source_agent_id,external_event_id,trigger_source)
  SELECT project_id,coalesce(source_agent_id,agent_id),trigger_event_id,
    CASE WHEN trigger_source IN ('domain_event','webhook') THEN trigger_source ELSE '*' END
  FROM runs WHERE company_id IS NULL AND project_id IS NOT NULL AND retry_of_run_id IS NULL
    AND trigger_event_id IS NOT NULL AND agent_event_claim_id IS NULL AND coalesce(source_agent_id,agent_id) IS NOT NULL
  UNION ALL
  SELECT t.project_id,t.agent_id,t.trigger_event_id,coalesce((
    SELECT r.trigger_source FROM runs r WHERE r.task_id=t.id AND r.project_id=t.project_id
      AND r.trigger_event_id=t.trigger_event_id AND r.agent_id=t.agent_id AND r.retry_of_run_id IS NULL
      AND r.company_id IS NULL AND r.trigger_source IN ('domain_event','webhook')
    LIMIT 1),'*')
  FROM tasks t WHERE t.trigger_event_id IS NOT NULL AND t.agent_event_claim_id IS NULL AND t.agent_id IS NOT NULL
  UNION ALL
  SELECT a.project_id,a.source_agent_id,a.trigger_event_id,'domain_event'
  FROM agent_trigger_attempts a WHERE a.project_id IS NOT NULL AND a.trigger_event_id IS NOT NULL
    AND a.agent_event_claim_id IS NULL AND NOT EXISTS (
      SELECT 1 FROM agent_event_claims c WHERE c.project_id=a.project_id AND c.source_agent_id=a.source_agent_id
        AND c.trigger_source='domain_event' AND c.external_event_id=a.trigger_event_id)
  ON CONFLICT DO NOTHING;
END $$;
--> statement-breakpoint
SELECT backfill_agent_event_claims();
--> statement-breakpoint
CREATE FUNCTION guard_agent_event_claim() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='UPDATE' AND (
    (to_jsonb(OLD)-'task_id'-'run_id') IS DISTINCT FROM (to_jsonb(NEW)-'task_id'-'run_id')
    OR (OLD.task_id IS NOT NULL AND NEW.task_id IS DISTINCT FROM OLD.task_id)
    OR (OLD.run_id IS NOT NULL AND NEW.run_id IS DISTINCT FROM OLD.run_id)
  ) THEN
    RAISE EXCEPTION 'Immutable agent event identity or effect' USING ERRCODE='23514';
  END IF;
  IF EXISTS (SELECT 1 FROM agent_event_quarantine q WHERE q.project_id=NEW.project_id
    AND q.source_agent_id=NEW.source_agent_id AND q.external_event_id=NEW.external_event_id
    AND q.trigger_source IN ('*',NEW.trigger_source)) THEN
    RAISE EXCEPTION 'agent_event_identity_unknown' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER agent_event_claim_immutable BEFORE INSERT OR UPDATE ON agent_event_claims
  FOR EACH ROW EXECUTE FUNCTION guard_agent_event_claim();
--> statement-breakpoint
-- Prepared here, activated only after the old writers have drained.
CREATE FUNCTION guard_agent_event_writer() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  c agent_event_claims%ROWTYPE;
  source_id text;
  source_kind text;
  replacement text;
BEGIN
  IF TG_OP='UPDATE' THEN
    IF OLD.agent_event_claim_id IS DISTINCT FROM NEW.agent_event_claim_id
       OR OLD.trigger_event_id IS DISTINCT FROM NEW.trigger_event_id THEN
      RAISE EXCEPTION 'Immutable project event identity' USING ERRCODE='23514';
    END IF;
    -- Allow FK ON DELETE SET NULL on agent_id when the referenced agent row was deleted.
    IF TG_TABLE_NAME='tasks' AND OLD.agent_id IS NOT NULL AND NEW.agent_id IS NULL
       AND OLD.project_id IS NOT DISTINCT FROM NEW.project_id
       AND NOT EXISTS (SELECT 1 FROM agents WHERE id=OLD.agent_id) THEN
      RETURN NEW;
    END IF;
    IF TG_TABLE_NAME='runs' THEN
      IF OLD.agent_id IS NOT NULL AND NEW.agent_id IS NULL
         AND OLD.project_id IS NOT DISTINCT FROM NEW.project_id
         AND OLD.company_id IS NOT DISTINCT FROM NEW.company_id
         AND OLD.source_agent_id IS NOT DISTINCT FROM NEW.source_agent_id
         AND OLD.trigger_source IS NOT DISTINCT FROM NEW.trigger_source
         AND OLD.retry_of_run_id IS NOT DISTINCT FROM NEW.retry_of_run_id
         AND OLD.task_id IS NOT DISTINCT FROM NEW.task_id
         AND NOT EXISTS (SELECT 1 FROM agents WHERE id=OLD.agent_id) THEN
        RETURN NEW;
      END IF;
    END IF;
  END IF;
  IF TG_TABLE_NAME <> 'tasks' THEN
    IF NEW.company_id IS NOT NULL THEN
      IF NEW.agent_event_claim_id IS NOT NULL THEN
        RAISE EXCEPTION 'Company event cannot use a project claim' USING ERRCODE='23514';
      END IF;
      RETURN NEW;
    END IF;
    source_kind := NEW.trigger_source;
    source_id := NEW.source_agent_id;
  END IF;
  IF NEW.trigger_event_id IS NULL AND NEW.agent_event_claim_id IS NULL THEN RETURN NEW; END IF;
  IF TG_TABLE_NAME='tasks' THEN
    source_id := NEW.agent_id;
  ELSIF TG_TABLE_NAME='runs' THEN
    source_id := coalesce(source_id,NEW.agent_id);
    replacement := NEW.retry_of_run_id;
  END IF;
  IF current_setting('maister.agent_event_claim_writer',true) IS DISTINCT FROM 'v1' THEN
    RAISE EXCEPTION 'Project event requires maister.agent_event_claim_writer v1' USING ERRCODE='23514';
  END IF;
  SELECT * INTO c FROM agent_event_claims WHERE id=NEW.agent_event_claim_id FOR UPDATE;
  IF NOT FOUND OR c.project_id IS DISTINCT FROM NEW.project_id OR c.source_agent_id IS DISTINCT FROM source_id
    OR c.external_event_id IS DISTINCT FROM NEW.trigger_event_id
    OR (TG_TABLE_NAME <> 'tasks' AND c.trigger_source IS DISTINCT FROM source_kind)
    OR (TG_TABLE_NAME='tasks' AND c.task_id IS NOT NULL AND c.task_id<>NEW.id)
    OR (TG_TABLE_NAME='runs' AND replacement IS NULL AND c.run_id IS NOT NULL AND c.run_id<>NEW.id)
    OR (replacement IS NOT NULL AND NOT EXISTS (SELECT 1 FROM runs r WHERE r.id=replacement AND r.agent_event_claim_id=c.id))
  THEN RAISE EXCEPTION 'Project event claim mismatch' USING ERRCODE='23514'; END IF;
  IF TG_TABLE_NAME='runs' AND replacement IS NULL THEN
    IF c.task_id IS NOT NULL AND c.task_id IS DISTINCT FROM NEW.task_id THEN
      RAISE EXCEPTION 'Project event carrier mismatch' USING ERRCODE='23514';
    END IF;
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE FUNCTION link_agent_event_effect() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_TABLE_NAME='tasks' THEN
    UPDATE agent_event_claims SET task_id=NEW.id WHERE id=NEW.agent_event_claim_id;
  ELSIF NEW.retry_of_run_id IS NULL THEN
    UPDATE agent_event_claims SET run_id=NEW.id WHERE id=NEW.agent_event_claim_id;
  END IF;
  RETURN NEW;
END $$;
