DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM projects WHERE repo_path IS NULL OR btrim(repo_path)='') THEN
    RAISE EXCEPTION USING ERRCODE='23514', CONSTRAINT='projects_source_kind_shape_ck',
      MESSAGE='Repair invalid local project paths before upgrading the source schema';
  END IF;
END $$;
--> statement-breakpoint
CREATE TABLE "project_host_operations" (
	"id" uuid PRIMARY KEY NOT NULL,
	"project_id" text,
	"registration_intent_id" text,
	"scoped_key" text NOT NULL,
	"purpose" text NOT NULL,
	"actor_user_id" text,
	"service_owner_ref" text,
	"execution_host_id" text NOT NULL,
	"host_store_id" text NOT NULL,
	"consent_epoch" bigint,
	"grant_revision" bigint,
	"source_revision" bigint,
	"checkout_generation" integer,
	"request_digest" text NOT NULL,
	"request_payload" jsonb NOT NULL,
	"state" text NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"max_attempts" integer NOT NULL,
	"claim_token" uuid,
	"lease_expires_at" timestamp with time zone,
	"next_attempt_at" timestamp with time zone,
	"deadline_at" timestamp with time zone NOT NULL,
	"receipt_ref" jsonb,
	"receipt_digest" text,
	"accepted_at" timestamp with time zone,
	"completed_at" timestamp with time zone,
	"applied_at" timestamp with time zone,
	"retired_at" timestamp with time zone,
	"error_code" text,
	"error_reason" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "project_host_operations_shape" CHECK (("project_host_operations"."purpose" IN
    ('registration_inspect','remote_mutation','config_commit','config_push','flow_link_sync',
     'dependency_setup','mcp_probe','provider_observation','checkout_disposal'))
      AND ("project_host_operations"."consent_epoch">=0)
      AND ("project_host_operations"."grant_revision">=1)
      AND ("project_host_operations"."source_revision">=0)
      AND ("project_host_operations"."checkout_generation" > 0)
      AND ("project_host_operations"."request_digest" ~ '^[a-f0-9]{64}$')
      AND (jsonb_typeof("project_host_operations"."request_payload")='object' AND octet_length("project_host_operations"."request_payload"::text)<=1048576)
      AND ("project_host_operations"."state" IN ('queued','delivering','accepted','succeeded','failed','reconciliation_required','cancelled'))
      AND ("project_host_operations"."max_attempts" > 0)
      AND ("project_host_operations"."receipt_digest" ~ '^[a-f0-9]{64}$')
      AND (num_nonnulls("project_host_operations"."project_id", "project_host_operations"."registration_intent_id")=1 AND num_nonnulls("project_host_operations"."actor_user_id","project_host_operations"."service_owner_ref")=1)
      AND (("project_host_operations"."purpose"='registration_inspect')=("project_host_operations"."registration_intent_id" IS NOT NULL))
      AND ((("project_host_operations"."registration_intent_id" IS NOT NULL AND "project_host_operations"."actor_user_id" IS NOT NULL AND "project_host_operations"."consent_epoch" IS NOT NULL
          AND "project_host_operations"."grant_revision" IS NULL AND "project_host_operations"."source_revision" IS NULL)
      OR ("project_host_operations"."project_id" IS NOT NULL AND "project_host_operations"."grant_revision" IS NOT NULL AND "project_host_operations"."source_revision" IS NOT NULL AND "project_host_operations"."consent_epoch" IS NULL)) IS TRUE)
      AND ("project_host_operations"."purpose" NOT IN ('remote_mutation','config_commit','config_push','flow_link_sync','checkout_disposal')
      OR "project_host_operations"."checkout_generation" IS NOT NULL)
      AND ("project_host_operations"."attempts" BETWEEN 0 AND "project_host_operations"."max_attempts")
      AND (("project_host_operations"."claim_token" IS NULL)=("project_host_operations"."lease_expires_at" IS NULL))
      AND ("project_host_operations"."state"<>'delivering' OR "project_host_operations"."claim_token" IS NOT NULL)
      AND ("project_host_operations"."state"<>'accepted' OR "project_host_operations"."accepted_at" IS NOT NULL)
      AND ("project_host_operations"."state" NOT IN ('succeeded','failed','cancelled') OR "project_host_operations"."claim_token" IS NULL)
      AND ("project_host_operations"."state" IN ('succeeded','failed','cancelled') OR "project_host_operations"."next_attempt_at" IS NOT NULL)
      AND ("project_host_operations"."state"<>'cancelled' OR "project_host_operations"."accepted_at" IS NULL)
      AND ("project_host_operations"."state"<>'succeeded' OR ("project_host_operations"."accepted_at" IS NOT NULL AND "project_host_operations"."applied_at" IS NOT NULL AND "project_host_operations"."receipt_digest" IS NOT NULL))
      AND ("project_host_operations"."applied_at" IS NULL OR "project_host_operations"."completed_at" IS NOT NULL)
      AND ("project_host_operations"."retired_at" IS NULL OR "project_host_operations"."applied_at" IS NOT NULL))
);
--> statement-breakpoint
CREATE TABLE "project_registration_intents" (
	"id" text PRIMARY KEY NOT NULL,
	"reserved_project_id" text NOT NULL,
	"idempotency_key" uuid NOT NULL,
	"actor_user_id" text NOT NULL,
	"execution_host_id" text NOT NULL,
	"expected_store_id" text NOT NULL,
	"locator" text NOT NULL,
	"locator_digest" text NOT NULL,
	"canonical_digest" text NOT NULL,
	"confirmation_digest" text,
	"state" text NOT NULL,
	"consent_required" boolean NOT NULL,
	"consent_epoch" bigint DEFAULT 0 NOT NULL,
	"consent_owner_user_id" text,
	"consent_granted_at" timestamp with time zone,
	"consent_revoked_at" timestamp with time zone,
	"preview_revision" integer DEFAULT 1 NOT NULL,
	"observed_default_ref" text,
	"observed_commit" text,
	"manifest_state" text,
	"manifest_digest" text,
	"manifest_snapshot" jsonb,
	"committed_project_id" text,
	"error_code" text,
	"error_reason" text,
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "project_registration_intents_reserved_project_id_unique" UNIQUE("reserved_project_id"),
	CONSTRAINT "project_registration_intents_actor_user_id_idempotency_key_unique" UNIQUE("actor_user_id","idempotency_key"),
	CONSTRAINT "project_registration_intents_shape" CHECK (("project_registration_intents"."locator_digest" ~ '^[a-f0-9]{64}$')
      AND ("project_registration_intents"."canonical_digest" ~ '^[a-f0-9]{64}$')
      AND ("project_registration_intents"."confirmation_digest" ~ '^[a-f0-9]{64}$')
      AND ("project_registration_intents"."state" IN ('pending_consent','inspecting','reviewed','committed','cancelled','expired','failed'))
      AND ("project_registration_intents"."consent_epoch" >= 0)
      AND ("project_registration_intents"."preview_revision" > 0)
      AND ("project_registration_intents"."manifest_state" IN ('present','absent'))
      AND ("project_registration_intents"."manifest_digest" ~ '^[a-f0-9]{64}$')
      AND ("project_registration_intents"."manifest_snapshot" IS NULL OR
    (jsonb_typeof("project_registration_intents"."manifest_snapshot")='object' AND octet_length("project_registration_intents"."manifest_snapshot"::text)<=1048576) IS TRUE)
      AND (("project_registration_intents"."state"='committed') = ("project_registration_intents"."committed_project_id" IS NOT NULL))
      AND (("project_registration_intents"."state"='committed') = ("project_registration_intents"."confirmation_digest" IS NOT NULL))
      AND ("project_registration_intents"."committed_project_id" IS NULL OR ("project_registration_intents"."committed_project_id" = "project_registration_intents"."reserved_project_id") IS TRUE)
      AND ("project_registration_intents"."state"<>'pending_consent' OR "project_registration_intents"."consent_required")
      AND (("project_registration_intents"."state"='failed')=("project_registration_intents"."error_code" IS NOT NULL) AND ("project_registration_intents"."state"='failed')=("project_registration_intents"."error_reason" IS NOT NULL))
      AND (NOT "project_registration_intents"."consent_required" OR "project_registration_intents"."consent_owner_user_id" IS NOT NULL)
      AND (("project_registration_intents"."state" NOT IN ('inspecting','reviewed','committed') OR NOT "project_registration_intents"."consent_required" OR
    ("project_registration_intents"."consent_epoch" > 0 AND "project_registration_intents"."consent_granted_at" IS NOT NULL AND "project_registration_intents"."consent_revoked_at" IS NULL)) IS TRUE)
      AND (("project_registration_intents"."state" NOT IN ('reviewed','committed') OR (
    length("project_registration_intents"."observed_default_ref")>0 AND "project_registration_intents"."observed_commit" ~ '^[a-f0-9]{40}([a-f0-9]{24})?$' AND
    (("project_registration_intents"."manifest_state"='absent' AND "project_registration_intents"."manifest_snapshot" IS NULL AND "project_registration_intents"."manifest_digest" IS NULL) OR
     ("project_registration_intents"."manifest_state"='present' AND "project_registration_intents"."manifest_digest" IS NOT NULL AND
       ("project_registration_intents"."state"='committed' OR "project_registration_intents"."manifest_snapshot" IS NOT NULL))))) IS TRUE))
);
--> statement-breakpoint
CREATE TABLE "project_registration_tombstones" (
	"actor_key_digest" text PRIMARY KEY NOT NULL,
	"actor_intent_digest" text NOT NULL,
	"canonical_digest" text NOT NULL,
	"confirmation_digest" text,
	"replay_until" timestamp with time zone NOT NULL,
	CONSTRAINT "project_registration_tombstones_actor_intent_digest_unique" UNIQUE("actor_intent_digest"),
	CONSTRAINT "project_registration_tombstones_shape" CHECK (("project_registration_tombstones"."actor_key_digest" ~ '^[a-f0-9]{64}$')
      AND ("project_registration_tombstones"."actor_intent_digest" ~ '^[a-f0-9]{64}$')
      AND ("project_registration_tombstones"."canonical_digest" ~ '^[a-f0-9]{64}$')
      AND ("project_registration_tombstones"."confirmation_digest" ~ '^[a-f0-9]{64}$'))
);
--> statement-breakpoint
ALTER TABLE "project_config_push_intents" DROP CONSTRAINT "project_config_push_owner_check";--> statement-breakpoint
ALTER TABLE "projects" ALTER COLUMN "repo_path" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "project_config_persist_operations" ADD COLUMN "execution_host_id" text;--> statement-breakpoint
ALTER TABLE "project_config_persist_operations" ADD COLUMN "host_store_id" text;--> statement-breakpoint
ALTER TABLE "project_config_persist_operations" ADD COLUMN "host_operation_id" uuid;--> statement-breakpoint
ALTER TABLE "project_config_persist_operations" ADD COLUMN "settled_operation_digest" text;--> statement-breakpoint
ALTER TABLE "project_config_persist_operations" ADD COLUMN "checkout_generation" integer;--> statement-breakpoint
ALTER TABLE "project_config_push_intents" ADD COLUMN "execution_host_id" text;--> statement-breakpoint
ALTER TABLE "project_config_push_intents" ADD COLUMN "host_store_id" text;--> statement-breakpoint
ALTER TABLE "project_config_push_intents" ADD COLUMN "host_operation_id" uuid;--> statement-breakpoint
ALTER TABLE "project_config_push_intents" ADD COLUMN "settled_operation_digest" text;--> statement-breakpoint
ALTER TABLE "project_config_push_intents" ADD COLUMN "checkout_generation" integer;--> statement-breakpoint
ALTER TABLE "projects" ADD COLUMN "source_kind" text DEFAULT 'local' NOT NULL;--> statement-breakpoint
ALTER TABLE "projects" ADD COLUMN "source_locator_digest" text;--> statement-breakpoint
ALTER TABLE "projects" ADD COLUMN "managed_checkout_generation" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "workspaces" ADD COLUMN "preparation_source" jsonb;--> statement-breakpoint
ALTER TABLE "project_host_operations" ADD CONSTRAINT "project_host_operations_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_host_operations" ADD CONSTRAINT "project_host_operations_registration_intent_id_project_registration_intents_id_fk" FOREIGN KEY ("registration_intent_id") REFERENCES "public"."project_registration_intents"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_host_operations" ADD CONSTRAINT "project_host_operations_actor_user_id_users_id_fk" FOREIGN KEY ("actor_user_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_host_operations" ADD CONSTRAINT "project_host_operations_execution_host_id_execution_hosts_id_fk" FOREIGN KEY ("execution_host_id") REFERENCES "public"."execution_hosts"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_registration_intents" ADD CONSTRAINT "project_registration_intents_actor_user_id_users_id_fk" FOREIGN KEY ("actor_user_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_registration_intents" ADD CONSTRAINT "project_registration_intents_execution_host_id_execution_hosts_id_fk" FOREIGN KEY ("execution_host_id") REFERENCES "public"."execution_hosts"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_registration_intents" ADD CONSTRAINT "project_registration_intents_consent_owner_user_id_users_id_fk" FOREIGN KEY ("consent_owner_user_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_registration_intents" ADD CONSTRAINT "project_registration_intents_committed_project_id_projects_id_fk" FOREIGN KEY ("committed_project_id") REFERENCES "public"."projects"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "project_operation_once" ON "project_host_operations" USING btree ("project_id","purpose","scoped_key") WHERE "project_host_operations"."project_id" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "registration_operation_once" ON "project_host_operations" USING btree ("registration_intent_id","purpose","scoped_key") WHERE "project_host_operations"."registration_intent_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "project_operation_due" ON "project_host_operations" USING btree ("next_attempt_at","id") WHERE "project_host_operations"."next_attempt_at" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "project_registration_expiry" ON "project_registration_intents" USING btree ("expires_at","id") WHERE "project_registration_intents"."state" IN ('pending_consent','inspecting','reviewed','failed');--> statement-breakpoint
CREATE INDEX "project_registration_tombstone_expiry" ON "project_registration_tombstones" USING btree ("replay_until");--> statement-breakpoint
ALTER TABLE "project_config_persist_operations" ADD CONSTRAINT "project_config_persist_operations_execution_host_id_execution_hosts_id_fk" FOREIGN KEY ("execution_host_id") REFERENCES "public"."execution_hosts"("id") ON DELETE restrict ON UPDATE no action NOT VALID;--> statement-breakpoint
ALTER TABLE "project_config_persist_operations" VALIDATE CONSTRAINT "project_config_persist_operations_execution_host_id_execution_hosts_id_fk";--> statement-breakpoint
ALTER TABLE "project_config_persist_operations" ADD CONSTRAINT "project_config_persist_operations_host_operation_id_project_host_operations_id_fk" FOREIGN KEY ("host_operation_id") REFERENCES "public"."project_host_operations"("id") ON DELETE restrict ON UPDATE no action NOT VALID;--> statement-breakpoint
ALTER TABLE "project_config_persist_operations" VALIDATE CONSTRAINT "project_config_persist_operations_host_operation_id_project_host_operations_id_fk";--> statement-breakpoint
ALTER TABLE "project_config_push_intents" ADD CONSTRAINT "project_config_push_intents_execution_host_id_execution_hosts_id_fk" FOREIGN KEY ("execution_host_id") REFERENCES "public"."execution_hosts"("id") ON DELETE restrict ON UPDATE no action NOT VALID;--> statement-breakpoint
ALTER TABLE "project_config_push_intents" VALIDATE CONSTRAINT "project_config_push_intents_execution_host_id_execution_hosts_id_fk";--> statement-breakpoint
ALTER TABLE "project_config_push_intents" ADD CONSTRAINT "project_config_push_intents_host_operation_id_project_host_operations_id_fk" FOREIGN KEY ("host_operation_id") REFERENCES "public"."project_host_operations"("id") ON DELETE restrict ON UPDATE no action NOT VALID;--> statement-breakpoint
ALTER TABLE "project_config_push_intents" VALIDATE CONSTRAINT "project_config_push_intents_host_operation_id_project_host_operations_id_fk";--> statement-breakpoint
CREATE INDEX "config_persist_host_operation" ON "project_config_persist_operations" USING btree ("host_operation_id") WHERE "project_config_persist_operations"."host_operation_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "config_push_host_operation" ON "project_config_push_intents" USING btree ("host_operation_id") WHERE "project_config_push_intents"."host_operation_id" IS NOT NULL;--> statement-breakpoint
ALTER TABLE "project_config_persist_operations" ADD CONSTRAINT "config_persist_host_scope" CHECK ((((
    num_nonnulls("project_config_persist_operations"."execution_host_id","project_config_persist_operations"."host_store_id","project_config_persist_operations"."checkout_generation","project_config_persist_operations"."host_operation_id","project_config_persist_operations"."settled_operation_digest")=0
    OR ("project_config_persist_operations"."execution_host_id" IS NOT NULL AND "project_config_persist_operations"."host_store_id" IS NOT NULL AND "project_config_persist_operations"."owner_process_id" IS NULL AND (
      ("project_config_persist_operations"."accepted_at" IS NULL AND "project_config_persist_operations"."state" IN ('previewed','noop','stale','failed')
        AND "project_config_persist_operations"."host_operation_id" IS NULL AND "project_config_persist_operations"."settled_operation_digest" IS NULL)
      OR ("project_config_persist_operations"."accepted_at" IS NOT NULL AND "project_config_persist_operations"."state"<>'previewed' AND "project_config_persist_operations"."checkout_generation" IS NOT NULL AND
        (("project_config_persist_operations"."host_operation_id" IS NOT NULL AND "project_config_persist_operations"."settled_operation_digest" IS NULL)
         OR ("project_config_persist_operations"."state" IN ('committed','noop','stale','failed') AND "project_config_persist_operations"."host_operation_id" IS NULL
             AND "project_config_persist_operations"."settled_operation_digest" IS NOT NULL))))
  )) IS TRUE))
      AND ("project_config_persist_operations"."checkout_generation" IS NULL OR "project_config_persist_operations"."checkout_generation">0)
      AND ("project_config_persist_operations"."settled_operation_digest" IS NULL OR "project_config_persist_operations"."settled_operation_digest" ~ '^[a-f0-9]{64}$')) NOT VALID;--> statement-breakpoint
ALTER TABLE "project_config_persist_operations" VALIDATE CONSTRAINT "config_persist_host_scope";--> statement-breakpoint
ALTER TABLE "project_config_push_intents" ADD CONSTRAINT "config_push_host_scope" CHECK ((((
    num_nonnulls("project_config_push_intents"."execution_host_id","project_config_push_intents"."host_store_id","project_config_push_intents"."checkout_generation","project_config_push_intents"."host_operation_id","project_config_push_intents"."settled_operation_digest")=0
    OR ("project_config_push_intents"."execution_host_id" IS NOT NULL AND "project_config_push_intents"."host_store_id" IS NOT NULL AND "project_config_push_intents"."owner_process_id" IS NULL AND (
      ("project_config_push_intents"."accepted_at" IS NULL AND "project_config_push_intents"."state" IN ('previewed','stale')
        AND "project_config_push_intents"."host_operation_id" IS NULL AND "project_config_push_intents"."settled_operation_digest" IS NULL AND "project_config_push_intents"."checkout_generation" IS NOT NULL)
      OR ("project_config_push_intents"."accepted_at" IS NOT NULL AND "project_config_push_intents"."state"<>'previewed' AND "project_config_push_intents"."checkout_generation" IS NOT NULL AND
        (("project_config_push_intents"."host_operation_id" IS NOT NULL AND "project_config_push_intents"."settled_operation_digest" IS NULL)
         OR ("project_config_push_intents"."state" IN ('succeeded','stale','failed') AND "project_config_push_intents"."host_operation_id" IS NULL
             AND "project_config_push_intents"."settled_operation_digest" IS NOT NULL))))
  )) IS TRUE))
      AND ("project_config_push_intents"."checkout_generation" IS NULL OR "project_config_push_intents"."checkout_generation">0)
      AND ("project_config_push_intents"."settled_operation_digest" IS NULL OR "project_config_push_intents"."settled_operation_digest" ~ '^[a-f0-9]{64}$')) NOT VALID;--> statement-breakpoint
ALTER TABLE "project_config_push_intents" VALIDATE CONSTRAINT "config_push_host_scope";--> statement-breakpoint
ALTER TABLE "project_config_push_intents" ADD CONSTRAINT "project_config_push_owner_check" CHECK ((
    ("project_config_push_intents"."execution_host_id" IS NULL AND ("project_config_push_intents"."process_group" IS NULL OR "project_config_push_intents"."process_group">0)
     AND ("project_config_push_intents"."state" NOT IN ('pending','unknown') OR
       ("project_config_push_intents"."owner_token" IS NOT NULL AND "project_config_push_intents"."owner_process_id" IS NOT NULL AND "project_config_push_intents"."owner_process_id">0)))
    OR ("project_config_push_intents"."execution_host_id" IS NOT NULL AND "project_config_push_intents"."owner_process_id" IS NULL AND "project_config_push_intents"."process_group" IS NULL
      AND ("project_config_push_intents"."state" NOT IN ('pending','unknown') OR ("project_config_push_intents"."owner_token" IS NOT NULL AND "project_config_push_intents"."host_operation_id" IS NOT NULL))))) NOT VALID;--> statement-breakpoint
ALTER TABLE "project_config_push_intents" VALIDATE CONSTRAINT "project_config_push_owner_check";--> statement-breakpoint
ALTER TABLE "projects" ADD CONSTRAINT "projects_source_kind_shape_ck" CHECK (((
      ("projects"."source_kind"='local' AND "projects"."repo_path" IS NOT NULL AND btrim("projects"."repo_path")<>'' AND "projects"."source_locator_digest" IS NULL)
      OR ("projects"."source_kind"='remote' AND "projects"."repo_path" IS NULL AND "projects"."maister_yaml_path" IS NULL AND
        btrim("projects"."repo_url")<>'' AND "projects"."source_locator_digest" ~ '^[a-f0-9]{64}$')
    ) AND "projects"."managed_checkout_generation">=0) IS TRUE) NOT VALID;--> statement-breakpoint
ALTER TABLE "projects" VALIDATE CONSTRAINT "projects_source_kind_shape_ck";
--> statement-breakpoint
CREATE FUNCTION public.require_remote_project_writer() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_ARGV[0]='source' THEN
    IF ((TG_OP <> 'INSERT' AND OLD.source_kind='remote') OR
        (TG_OP <> 'DELETE' AND NEW.source_kind='remote'))
        AND current_setting('maister.remote_project_source_writer',true) IS DISTINCT FROM 'v1' THEN
      RAISE EXCEPTION USING ERRCODE='23514', CONSTRAINT='remote_project_source_writer_required',
        MESSAGE='Remote project source writer v1 required';
    END IF;
  ELSIF current_setting('maister.remote_project_ops_writer',true) IS DISTINCT FROM 'v1' THEN
    IF TG_ARGV[0]='operation' OR
        (TG_OP <> 'INSERT' AND to_jsonb(OLD)->>'execution_host_id' IS NOT NULL) OR
        (TG_OP <> 'DELETE' AND to_jsonb(NEW)->>'execution_host_id' IS NOT NULL) THEN
      RAISE EXCEPTION USING ERRCODE='23514', CONSTRAINT='remote_project_ops_writer_required',
        MESSAGE='Remote project operations writer v1 required';
    END IF;
  END IF;
  IF TG_OP='DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER check_projects_writer BEFORE INSERT OR UPDATE OR DELETE ON projects
  FOR EACH ROW EXECUTE FUNCTION require_remote_project_writer('source');
--> statement-breakpoint
CREATE TRIGGER check_project_registration_intents_writer BEFORE INSERT OR UPDATE OR DELETE ON project_registration_intents
  FOR EACH ROW EXECUTE FUNCTION require_remote_project_writer('operation');
--> statement-breakpoint
CREATE TRIGGER check_project_registration_tombstones_writer BEFORE INSERT OR UPDATE OR DELETE ON project_registration_tombstones
  FOR EACH ROW EXECUTE FUNCTION require_remote_project_writer('operation');
--> statement-breakpoint
CREATE TRIGGER check_project_host_operations_writer BEFORE INSERT OR UPDATE OR DELETE ON project_host_operations
  FOR EACH ROW EXECUTE FUNCTION require_remote_project_writer('operation');
--> statement-breakpoint
CREATE TRIGGER check_project_config_persist_operations_writer BEFORE INSERT OR UPDATE OR DELETE ON project_config_persist_operations
  FOR EACH ROW EXECUTE FUNCTION require_remote_project_writer('config');
--> statement-breakpoint
CREATE TRIGGER check_project_config_push_intents_writer BEFORE INSERT OR UPDATE OR DELETE ON project_config_push_intents
  FOR EACH ROW EXECUTE FUNCTION require_remote_project_writer('config');
--> statement-breakpoint
CREATE FUNCTION public.check_project_locator(locator text, fingerprint text) RETURNS boolean
LANGUAGE sql IMMUTABLE AS $$
  SELECT (length(locator) BETWEEN 1 AND 4096
    AND locator !~ '[[:space:][:cntrl:]\\?#]'
    AND (locator ~ '^(https://|ssh://([a-zA-Z_][a-zA-Z0-9_-]{0,63}@)?)([a-z0-9.-]+|\[[0-9a-f:]+\])(:[0-9]{1,5})?/.+$'
      OR locator ~* '^[a-z_][a-z0-9_-]{0,63}@[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?:[a-z0-9_~./][a-z0-9_~./-]+$')
    AND encode(sha256(convert_to(locator,'UTF8')),'hex')=fingerprint) IS TRUE
$$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.advance_execution_host_source_revision()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='UPDATE' THEN
    IF NEW.source_kind IS DISTINCT FROM OLD.source_kind THEN
      RAISE EXCEPTION USING ERRCODE='23514', CONSTRAINT='project_source_kind_immutable',
        MESSAGE='Project source conversion must be explicit';
    END IF;
    IF NEW.execution_host_source_revision IS DISTINCT FROM OLD.execution_host_source_revision THEN
      RAISE EXCEPTION USING ERRCODE='23514', CONSTRAINT='execution_host_source_revision_owned',
        MESSAGE='Project source revisions are advanced by repository changes';
    END IF;
    IF NEW.managed_checkout_generation NOT BETWEEN OLD.managed_checkout_generation AND OLD.managed_checkout_generation::bigint+1 THEN
      RAISE EXCEPTION USING ERRCODE='23514', CONSTRAINT='project_checkout_generation_monotone',
        MESSAGE='Managed checkout generation must advance exactly once';
    END IF;
    IF (NEW.source_kind, NEW.repo_url, NEW.source_locator_digest, NEW.main_branch)
        IS DISTINCT FROM (OLD.source_kind, OLD.repo_url, OLD.source_locator_digest, OLD.main_branch) THEN
      NEW.execution_host_source_revision := OLD.execution_host_source_revision + 1;
      UPDATE execution_host_project_grants SET revoked_at=clock_timestamp()
        WHERE project_id=OLD.id AND revoked_at IS NULL;
      DELETE FROM execution_host_project_readiness WHERE project_id=OLD.id;
    END IF;
  END IF;
  IF NEW.source_kind='remote' AND NOT check_project_locator(NEW.repo_url,NEW.source_locator_digest) THEN
    RAISE EXCEPTION USING ERRCODE='23514', CONSTRAINT='remote_project_source_locator',
      MESSAGE='Remote source requires its approved credential-free locator and digest';
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
DROP TRIGGER project_execution_host_source_revision ON projects;
--> statement-breakpoint
CREATE TRIGGER project_execution_host_source_revision BEFORE INSERT OR UPDATE OF
  source_kind, repo_url, source_locator_digest, main_branch, execution_host_source_revision, managed_checkout_generation
  ON projects FOR EACH ROW EXECUTE FUNCTION advance_execution_host_source_revision();
--> statement-breakpoint
CREATE FUNCTION public.project_host_preparation_source(w workspaces) RETURNS jsonb
LANGUAGE sql AS $$
  SELECT jsonb_build_object(
    'version',1,'projectId',p.id,'sourceRevision',p.execution_host_source_revision::text,
    'sourceDigest',coalesce(p.source_locator_digest,task_launch_admission_digest(to_jsonb(p.repo_path))),
    'commit',w.base_commit,'hostId',h.id,'generation',w.workspace_generation,
    'storeId',CASE WHEN h.kind='outbound' THEN e.store_id ELSE h.capabilities->'capabilityEvidence'->>'storeId' END,
    'grantRevision',g.revision::text,'bindingDigest',g.binding_digest)
  FROM projects p
  JOIN execution_hosts h ON h.id=w.execution_host_id AND h.retired_at IS NULL
  LEFT JOIN execution_host_enrollments e ON e.host_id=h.id AND e.credential_revoked_at IS NULL
  LEFT JOIN execution_host_project_grants g ON g.host_id=e.host_id AND g.project_id=p.id
    AND g.source_revision=p.execution_host_source_revision::text AND g.revoked_at IS NULL
    AND g.binding_ack_action='install' AND g.repository_id=p.id
  WHERE p.id=w.project_id AND w.ownership_kind='host_owned' AND w.root_workspace_id IS NULL
    AND w.base_commit ~ '^[a-f0-9]{40}([a-f0-9]{24})?$' AND w.workspace_generation>0
    AND ((h.kind='outbound' AND g.revision IS NOT NULL AND length(e.store_id)>0)
      OR (h.kind<>'outbound' AND p.source_kind='local' AND length(h.capabilities->'capabilityEvidence'->>'storeId')>0))
  FOR SHARE OF p,h
$$;
--> statement-breakpoint
CREATE FUNCTION public.freeze_project_preparation_source() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='INSERT' THEN
    IF NEW.preparation_source IS NOT NULL THEN
      RAISE EXCEPTION USING ERRCODE='23514', CONSTRAINT='project_preparation_source_owned',
        MESSAGE='Preparation source must be derived at workspace reservation';
    END IF;
    IF NEW.ownership_kind='host_owned' AND NEW.base_commit IS NOT NULL THEN
      NEW.preparation_source:=project_host_preparation_source(NEW);
    END IF;
  ELSIF NEW.preparation_source IS DISTINCT FROM OLD.preparation_source THEN
    RAISE EXCEPTION USING ERRCODE='23514', CONSTRAINT='project_preparation_source_owned',
      MESSAGE='Workspace preparation source is immutable';
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER project_preparation_source BEFORE INSERT OR UPDATE OF preparation_source ON workspaces
  FOR EACH ROW EXECUTE FUNCTION freeze_project_preparation_source();
--> statement-breakpoint
CREATE FUNCTION public.project_host_retry_source(source_id text, expected_mode text) RETURNS jsonb
LANGUAGE sql AS $$
  SELECT w.preparation_source
  FROM workspaces w
  JOIN runs r ON r.id=w.run_id AND r.project_id=w.project_id
  JOIN execution_commands prep ON prep.target_session_id=w.id AND prep.kind='workspace.prepare'
    AND prep.run_id=w.run_id AND prep.execution_host_id=w.execution_host_id
    AND prep.execution_assignment_id=w.preparation_assignment_id AND prep.state='succeeded'
    AND prep.payload->>'mode'=expected_mode AND prep.payload->>'commit'=w.base_commit
    AND prep.payload->>'repositoryId'=w.project_id AND prep.payload->>'inputDigest'=w.workspace_input_digest
    AND prep.result->'workspace' @> jsonb_build_object('handle',w.execution_workspace_id,
      'generation',w.workspace_generation,'mode',expected_mode,'observedCommit',w.base_commit)
  WHERE w.run_id=source_id AND w.ownership_kind='host_owned' AND w.execution_workspace_id IS NOT NULL
    AND w.preparation_source IS NOT NULL AND w.preparation_source=project_host_preparation_source(w)
    AND NOT EXISTS (SELECT FROM workspaces other WHERE other.run_id=source_id AND other.id<>w.id)
    AND NOT EXISTS (SELECT FROM execution_commands other WHERE other.run_id=source_id
      AND other.kind='workspace.prepare' AND other.target_session_id=w.id AND other.id<>prep.id)
  FOR SHARE OF w,prep
$$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.project_worktree_retry_source(source_id text) RETURNS jsonb LANGUAGE sql AS $$
  SELECT jsonb_build_object('workspaceId',w.id,'baseCommit',w.base_commit,'baseBranch',w.base_branch) ||
    CASE WHEN w.ownership_kind='host_owned' THEN
      (SELECT jsonb_build_object('repositorySha256',task_launch_admission_digest(witness),'preparation',witness)
        FROM project_host_retry_source(source_id,'ownWorktree') witness WHERE witness IS NOT NULL)
    WHEN p.source_kind='local' AND p.repo_path=w.parent_repo_path THEN
      jsonb_build_object('repositorySha256',task_launch_admission_digest(to_jsonb(w.parent_repo_path))) END
  FROM workspaces w JOIN runs r ON r.id=w.run_id AND r.project_id=w.project_id
  JOIN projects p ON p.id=w.project_id
  WHERE w.run_id=source_id AND w.base_commit ~ '^[a-f0-9]{40}([a-f0-9]{24})?$'
    AND char_length(w.base_branch) BETWEEN 1 AND 1024
    AND NOT EXISTS (SELECT FROM workspaces other WHERE other.run_id=source_id AND other.id<>w.id)
  FOR SHARE OF w,p
$$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.project_readonly_retry_source(source_id text) RETURNS jsonb LANGUAGE sql AS $$
  SELECT CASE WHEN EXISTS (SELECT FROM workspaces w WHERE w.run_id=source_id AND w.ownership_kind='host_owned') THEN
    (SELECT jsonb_build_object('commit',witness->>'commit','repositorySha256',task_launch_admission_digest(witness),
      'preparation',witness) FROM project_host_retry_source(source_id,'readOnlyCheckout') witness WHERE witness IS NOT NULL)
  WHEN project.source_kind='local'
    AND source.operational_integrity_baseline->>'resourceKind' IN ('shared_repository','ephemeral_checkout')
    AND source.operational_integrity_baseline->>'head' ~ '^([a-f0-9]{40}|[a-f0-9]{64})$'
    AND source.operational_integrity_baseline->'owner'->>'repoPath'=project.repo_path
    AND source.operational_integrity_baseline->'owner'->>'projectSlug'=project.slug
    THEN jsonb_build_object('commit',source.operational_integrity_baseline->>'head',
      'repositorySha256',task_launch_admission_digest(to_jsonb(project.repo_path))) END
  FROM runs source JOIN projects project ON project.id=source.project_id
  WHERE source.id=source_id AND source.agent_workspace='repo_read'
  FOR SHARE OF project
$$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.guard_project_specialist_replacement_retry()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
DECLARE
  witness jsonb := NEW.recipe->'replacement';
BEGIN
  IF TG_OP='INSERT' THEN
    IF NEW.recipe->'version' IS DISTINCT FROM '2'::jsonb
       OR NEW.recipe->>'strategy' IS DISTINCT FROM 'pre_work_retry'
       OR coalesce(NEW.recipe->'trigger'->>'source','') NOT IN ('manual','cron','domain_event','webhook')
       OR NEW.actor_user_id IS NULL OR NEW.actor_identity <> 'user:' || NEW.actor_user_id
       OR NEW.state <> 'accepted' OR NEW.created_run_id IS NOT NULL
       OR NOT EXISTS (
      SELECT 1 FROM runs source
      JOIN specialist_run_links link ON link.run_id=source.id AND link.work_id IS NULL
      JOIN specialist_assignments subject ON subject.id=link.assignment_id AND subject.project_id=source.project_id
      JOIN specialist_input_revisions input ON input.assignment_id=subject.id AND input.revision=subject.input_revision
      JOIN specialist_owner_claims owner ON owner.assignment_id=subject.id AND owner.run_id=source.id AND owner.placement_id=source.execution_assignment_id
      JOIN run_sessions session ON session.run_id=source.id AND session.session_name='default'
      WHERE source.id=NEW.source_run_id AND source.project_id=NEW.project_id
        AND source.source_agent_id=NEW.source_agent_id AND source.run_kind='agent' AND source.agent_kind='operational'
        AND source.parent_run_id IS NULL AND NOT source.persistent AND source.workspace_mode IS DISTINCT FROM 'shared'
        AND ((source.agent_workspace='none' AND NOT (witness ?| ARRAY['worktree','readOnly']))
          OR (source.agent_workspace='worktree' AND NOT (witness ? 'readOnly')
            AND witness->'worktree'=project_worktree_retry_source(source.id))
          OR (source.agent_workspace='repo_read' AND NOT (witness ? 'worktree')
            AND witness->'readOnly'=project_readonly_retry_source(source.id)))
        AND NEW.recipe->'taskId'=coalesce(to_jsonb(source.task_id),'null'::jsonb)
        AND source.trigger_source=NEW.recipe->'trigger'->>'source'
        AND (
          (source.task_id IS NULL AND source.trigger_source='manual' AND subject.origin->>'kind'='manual'
            AND source.agent_schedule_id IS NULL AND source.scheduled_request_snapshot IS NULL AND source.trigger_event_id IS NULL AND NOT (witness ?| ARRAY['cron','event','comment','webhook']))
          OR (source.task_id IS NULL AND source.trigger_source='webhook' AND subject.origin->>'kind'='webhook'
            AND NOT (witness ?| ARRAY['cron','event','comment'])
            AND NEW.recipe->'trigger'->'eventId'='null'::jsonb
            AND NEW.recipe->'trigger'->'payload'=source.trigger_payload
            AND witness->>'webhook'=project_webhook_retry_receipt(source.id,NEW.actor_user_id))
          OR (source.task_id IS NULL AND source.trigger_source='cron' AND subject.origin->>'kind'='schedule'
            AND subject.origin->>'scheduleId'=witness->'cron'->>'scheduleId'
            AND subject.origin->>'triggerAttemptId'=witness->'cron'->>'attemptId'
            AND source.scheduled_request_snapshot=NEW.recipe->'scheduledRequestSnapshot'
            AND NOT (witness ?| ARRAY['event','comment','webhook'])
            AND project_cron_retry_source_matches(source.id,NEW.actor_user_id,witness->'cron'))
          OR (source.task_id IS NULL AND source.trigger_source='domain_event' AND subject.origin->>'kind'='event'
            AND NOT (witness ?| ARRAY['cron','comment','webhook'])
            AND subject.origin->>'subscriptionId'=witness->'event'->>'scheduleId'
            AND subject.origin->>'eventId'=witness->'event'->>'eventId'
            AND NEW.recipe->'trigger'->'eventId'=to_jsonb(source.trigger_event_id)
            AND NEW.recipe->'trigger'->'payload'=source.trigger_payload
            AND project_event_retry_source_matches(source.id,NEW.actor_user_id,witness->'event'))
          OR (source.task_id IS NOT NULL AND source.trigger_source='domain_event' AND subject.origin->>'kind'='task_comment'
            AND NOT (witness ?| ARRAY['cron','event','webhook'])
            AND subject.origin->>'taskId'=source.task_id
            AND subject.origin->>'commentId'=source.trigger_payload->'payload'->>'commentId'
            AND NEW.recipe->'trigger'->'eventId'=to_jsonb(source.trigger_event_id)
            AND NEW.recipe->'trigger'->'payload'=source.trigger_payload
            AND project_comment_retry_source_matches(source.id,NEW.actor_user_id,witness->'comment')
            AND EXISTS (SELECT 1 FROM task_comments comment WHERE comment.id=subject.origin->>'commentId'
              AND comment.body=input.objective_input->>'input' FOR SHARE))
        )
        AND source.status IN ('Failed','Crashed') AND source.ended_at IS NOT NULL
        AND source.result_contract IS NOT NULL AND source.operational_terminal IS NOT NULL
        AND subject.status='active'
        AND subject.requester->>'kind'='user' AND subject.requester->>'id'=NEW.actor_user_id
        AND link.role IN ('specialist','continuation') AND link.input_revision=input.revision
        AND specialist_current_root_id(subject.id,subject.input_revision)=source.id
        AND NOT specialist_other_unsettled_root(subject.id,source.id)
        AND source.knowledge_access->>'state'='complete'
        AND source.knowledge_access->'restrictions' @> jsonb_build_array(jsonb_build_object(
          'kind','assignment_input','assignmentId',subject.id,'inputRevision',input.revision,'inputSha256',input.digest))
        AND witness-ARRAY['cron','event','comment','webhook','worktree','readOnly']=jsonb_build_object('sourceRunId',source.id,'assignmentId',subject.id,
          'inputRevision',input.revision,'inputSha256',input.digest,'assignmentRevision',subject.revision,
          'contextRevision',subject.context_revision,'ownerEpoch',owner.epoch,
          'resultSha256',task_launch_admission_digest(source.result_contract),'sourceSha256',company_retry_source_digest(source))
        AND NEW.recipe->'runner'=session.runner_snapshot AND NEW.selected_runner_id=session.runner_id
        AND company_retry_has_dispatch_witness(source.id)
        AND NOT EXISTS(SELECT 1 FROM execution_assignments placement WHERE placement.run_id=source.id AND placement.state='active')
        AND NOT EXISTS(SELECT 1 FROM run_sessions bound WHERE bound.run_id=source.id AND bound.acp_session_id IS NOT NULL)
        AND NOT EXISTS(SELECT 1 FROM run_session_incarnations incarnation WHERE incarnation.run_id=source.id AND incarnation.state IN ('created','active'))
        AND NOT EXISTS(SELECT 1 FROM execution_commands command WHERE command.run_id=source.id
          AND (command.kind IN ('session.prompt','session.steer') OR (command.kind='session.create'
            AND (command.state='failed' AND command.receipt_evidence->>'phase'='rejected'
              AND command.receipt_evidence->>'inflight'='false') IS NOT TRUE)))
    ) THEN
      RAISE EXCEPTION 'Project replacement retry requires the exact settled source and native assignment'
        USING ERRCODE='23514', CONSTRAINT='project_specialist_replacement_reference';
    END IF;
  ELSIF NEW.state='launched' AND OLD.state IS DISTINCT FROM NEW.state AND NOT EXISTS (
    SELECT 1 FROM runs successor JOIN runs source ON source.id=successor.retry_of_run_id
    JOIN specialist_run_links link ON link.run_id=successor.id
    JOIN run_sessions session ON session.run_id=successor.id AND session.session_name='default'
    WHERE successor.id=NEW.created_run_id AND successor.id=NEW.successor_run_id
      AND successor.project_id=NEW.project_id AND source.id=NEW.source_run_id
      AND successor.status='Pending' AND successor.parent_run_id IS NULL AND successor.task_id IS NOT DISTINCT FROM source.task_id
      AND successor.source_agent_id=NEW.source_agent_id AND successor.created_by_user_id=NEW.actor_user_id
      AND successor.trigger_source=source.trigger_source
      AND successor.trigger_event_id IS NOT DISTINCT FROM source.trigger_event_id
      AND successor.trigger_payload IS NOT DISTINCT FROM source.trigger_payload
      AND successor.agent_chain_depth=source.agent_chain_depth
      AND successor.agent_schedule_id IS NOT DISTINCT FROM source.agent_schedule_id
      AND successor.scheduled_request_snapshot IS NOT DISTINCT FROM source.scheduled_request_snapshot
      AND successor.agent_workspace=source.agent_workspace
      AND (NOT (witness ? 'worktree') OR EXISTS (
        SELECT 1 FROM workspaces workspace WHERE workspace.run_id=successor.id
          AND workspace.project_id=successor.project_id
          AND workspace.base_commit=witness->'worktree'->>'baseCommit'
          AND workspace.base_branch=witness->'worktree'->>'baseBranch'
          AND ((workspace.ownership_kind='legacy_path' AND NOT (witness->'worktree' ? 'preparation')
            AND task_launch_admission_digest(to_jsonb(workspace.parent_repo_path))=witness->'worktree'->>'repositorySha256')
          OR (workspace.ownership_kind='host_owned' AND workspace.preparation_source=witness->'worktree'->'preparation'
            AND workspace.preparation_source=project_host_preparation_source(workspace)))
        FOR SHARE))
      AND (NOT coalesce(witness->'readOnly' ? 'preparation',false) OR EXISTS (
        SELECT 1 FROM workspaces workspace WHERE workspace.run_id=successor.id
          AND workspace.project_id=successor.project_id AND workspace.ownership_kind='host_owned'
          AND workspace.preparation_source=witness->'readOnly'->'preparation'
          AND workspace.preparation_source=project_host_preparation_source(workspace) FOR SHARE))
      AND successor.result_contract=source.result_contract AND successor.knowledge_access=source.knowledge_access
      AND link.role='continuation' AND link.work_id IS NULL AND link.assignment_id=witness->>'assignmentId'
      AND to_jsonb(link.input_revision)=witness->'inputRevision' AND session.runner_snapshot=NEW.recipe->'runner'
  ) THEN
    RAISE EXCEPTION 'Project replacement retry must reserve the exact successor before settling its receipt'
      USING ERRCODE='23514', CONSTRAINT='project_specialist_replacement_successor';
  END IF;
  RETURN NEW;
END $function$;
--> statement-breakpoint
CREATE FUNCTION public.guard_project_registration_source() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT check_project_locator(NEW.locator,NEW.locator_digest) OR
      (TG_OP='UPDATE' AND (
        ROW(NEW.id,NEW.reserved_project_id,NEW.idempotency_key,NEW.actor_user_id,NEW.execution_host_id,
            NEW.expected_store_id,NEW.locator,NEW.locator_digest,NEW.canonical_digest,NEW.consent_required,
            NEW.consent_owner_user_id,NEW.created_at,NEW.expires_at)
        IS DISTINCT FROM
        ROW(OLD.id,OLD.reserved_project_id,OLD.idempotency_key,OLD.actor_user_id,OLD.execution_host_id,
            OLD.expected_store_id,OLD.locator,OLD.locator_digest,OLD.canonical_digest,OLD.consent_required,
            OLD.consent_owner_user_id,OLD.created_at,OLD.expires_at)
        OR NEW.preview_revision<OLD.preview_revision OR NEW.consent_epoch<OLD.consent_epoch
        OR ((NEW.consent_granted_at,NEW.consent_revoked_at) IS DISTINCT FROM (OLD.consent_granted_at,OLD.consent_revoked_at)
          AND NEW.consent_epoch<=OLD.consent_epoch)
        OR (OLD.state IN ('committed','expired','cancelled') AND
            (to_jsonb(OLD)-'manifest_snapshot'-'updated_at' IS DISTINCT FROM to_jsonb(NEW)-'manifest_snapshot'-'updated_at'
              OR (NEW.manifest_snapshot IS NOT NULL AND OLD.manifest_snapshot IS DISTINCT FROM NEW.manifest_snapshot))))) THEN
    RAISE EXCEPTION USING ERRCODE='23514', CONSTRAINT='registration_source_immutable',
      MESSAGE='Registration requires an immutable reviewed source and monotone consent';
  END IF;
  IF NEW.state='committed' AND (TG_OP='INSERT' OR OLD.state<>'committed') AND
    (TG_OP='INSERT' OR OLD.state<>'reviewed' OR NEW.expires_at<=clock_timestamp() OR
      OLD.consent_epoch<>NEW.consent_epoch OR OLD.preview_revision<>NEW.preview_revision OR
      (OLD.observed_default_ref, OLD.observed_commit, OLD.manifest_state, OLD.manifest_digest)
        IS DISTINCT FROM (NEW.observed_default_ref, NEW.observed_commit, NEW.manifest_state, NEW.manifest_digest)
      OR NOT EXISTS (SELECT FROM projects p WHERE p.id=NEW.reserved_project_id AND p.source_kind='remote'
        AND p.source_locator_digest=NEW.locator_digest AND p.repo_url=NEW.locator FOR SHARE)) THEN
    RAISE EXCEPTION USING ERRCODE='23514', CONSTRAINT='registration_preview_current',
      MESSAGE='Registration must commit its current reviewed preview';
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER registration_source_guard BEFORE INSERT OR UPDATE ON project_registration_intents
  FOR EACH ROW EXECUTE FUNCTION guard_project_registration_source();
--> statement-breakpoint
CREATE FUNCTION public.guard_project_operation_source() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='INSERT' THEN
    IF NEW.state<>'queued' OR NEW.attempts<>0 OR NEW.claim_token IS NOT NULL OR
      NEW.deadline_at<=NEW.created_at OR NEW.accepted_at IS NOT NULL OR NEW.completed_at IS NOT NULL OR
      (NEW.registration_intent_id IS NOT NULL AND NOT EXISTS (
        SELECT FROM project_registration_intents i WHERE i.id=NEW.registration_intent_id
          AND i.actor_user_id=NEW.actor_user_id AND i.execution_host_id=NEW.execution_host_id
          AND i.expected_store_id=NEW.host_store_id AND i.consent_epoch=NEW.consent_epoch
          AND i.expires_at>clock_timestamp() AND i.state IN ('inspecting','reviewed') FOR SHARE))
      OR (NEW.project_id IS NOT NULL AND NOT EXISTS (
        SELECT FROM execution_host_project_grants g
        JOIN execution_host_enrollments e ON e.host_id=g.host_id
        JOIN projects p ON p.id=g.project_id
        WHERE g.host_id=NEW.execution_host_id AND g.project_id=NEW.project_id
          AND g.revision=NEW.grant_revision AND e.store_id=NEW.host_store_id
          AND g.source_revision=NEW.source_revision::text
          AND (NEW.purpose='checkout_disposal' OR
            (g.revoked_at IS NULL AND g.binding_ack_action='install' AND g.applied_at IS NOT NULL
              AND e.credential_revoked_at IS NULL AND p.execution_host_source_revision=NEW.source_revision))
          FOR SHARE OF g,e,p)) THEN
      RAISE EXCEPTION USING ERRCODE='23514', CONSTRAINT='project_operation_owner',
        MESSAGE='A project operation needs a current scoped reservation';
    END IF;
  ELSIF ROW(NEW.id,NEW.project_id,NEW.registration_intent_id,NEW.scoped_key,NEW.purpose,NEW.actor_user_id,
      NEW.service_owner_ref,NEW.execution_host_id,NEW.host_store_id,NEW.consent_epoch,NEW.grant_revision,
      NEW.source_revision,NEW.checkout_generation,NEW.request_digest,NEW.request_payload,NEW.max_attempts,
      NEW.deadline_at,NEW.created_at) IS DISTINCT FROM
    ROW(OLD.id,OLD.project_id,OLD.registration_intent_id,OLD.scoped_key,OLD.purpose,OLD.actor_user_id,
      OLD.service_owner_ref,OLD.execution_host_id,OLD.host_store_id,OLD.consent_epoch,OLD.grant_revision,
      OLD.source_revision,OLD.checkout_generation,OLD.request_digest,OLD.request_payload,OLD.max_attempts,
      OLD.deadline_at,OLD.created_at)
    OR NEW.attempts<OLD.attempts OR NEW.attempts>OLD.attempts+1
    OR (OLD.accepted_at IS NOT NULL AND OLD.accepted_at IS DISTINCT FROM NEW.accepted_at)
    OR (OLD.completed_at IS NOT NULL AND OLD.completed_at IS DISTINCT FROM NEW.completed_at)
    OR (OLD.applied_at IS NOT NULL AND OLD.applied_at IS DISTINCT FROM NEW.applied_at)
    OR (OLD.retired_at IS NOT NULL AND OLD.retired_at IS DISTINCT FROM NEW.retired_at)
    OR (OLD.receipt_digest IS NOT NULL AND OLD.receipt_digest IS DISTINCT FROM NEW.receipt_digest)
    OR (OLD.state IN ('succeeded','cancelled','failed') AND
        (to_jsonb(OLD)-'retired_at'-'updated_at') IS DISTINCT FROM (to_jsonb(NEW)-'retired_at'-'updated_at'))
    OR (NEW.state='cancelled' AND OLD.state<>'queued')
    OR (NEW.state='queued' AND OLD.state NOT IN ('queued','delivering')) THEN
    RAISE EXCEPTION USING ERRCODE='23514', CONSTRAINT='project_operation_identity',
      MESSAGE='Project operation scope, request and original receipts are immutable';
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER project_operation_guard BEFORE INSERT OR UPDATE ON project_host_operations
  FOR EACH ROW EXECUTE FUNCTION guard_project_operation_source();
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.project_config_guard_intent()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
DECLARE
  allowed boolean;
BEGIN
  IF (NEW.execution_host_id, NEW.host_store_id) IS DISTINCT FROM (OLD.execution_host_id, OLD.host_store_id)
    OR (OLD.checkout_generation IS NOT NULL AND NEW.checkout_generation IS DISTINCT FROM OLD.checkout_generation)
    OR (OLD.settled_operation_digest IS NOT NULL AND NEW.settled_operation_digest IS DISTINCT FROM OLD.settled_operation_digest)
    OR (OLD.host_operation_id IS NOT NULL AND NEW.host_operation_id IS DISTINCT FROM OLD.host_operation_id AND
        (NEW.host_operation_id IS NOT NULL OR NOT EXISTS (
          SELECT FROM project_host_operations op WHERE op.id=OLD.host_operation_id AND op.applied_at IS NOT NULL
            AND op.retired_at IS NOT NULL AND op.receipt_digest IS NOT NULL AND NEW.cleanup_state='complete'
            AND NEW.expires_at<=clock_timestamp()
            AND NEW.settled_operation_digest=task_launch_admission_digest(jsonb_build_object(
              'operationId',op.id,'projectId',op.project_id,'hostId',op.execution_host_id,'storeId',op.host_store_id,
              'purpose',op.purpose,'generation',op.checkout_generation,'request',op.request_digest,'outcome',op.receipt_digest))
            FOR SHARE))) THEN
    RAISE EXCEPTION 'project configuration target and receipts are immutable' USING ERRCODE='23514';
  END IF;
  IF ROW(NEW.id, NEW.project_id, NEW.actor_user_id, NEW.snapshot, NEW.snapshot_digest, NEW.expires_at, NEW.created_at)
     IS DISTINCT FROM
     ROW(OLD.id, OLD.project_id, OLD.actor_user_id, OLD.snapshot, OLD.snapshot_digest, OLD.expires_at, OLD.created_at) THEN
    RAISE EXCEPTION 'project configuration review is immutable' USING ERRCODE = '23514';
  END IF;
  IF OLD.accepted_at IS NOT NULL AND NEW.accepted_at IS DISTINCT FROM OLD.accepted_at THEN
    RAISE EXCEPTION 'accepted configuration intent is immutable' USING ERRCODE = '23514';
  END IF;
  IF TG_TABLE_NAME = 'project_config_persist_operations' THEN
    IF (NEW.repository_key IS DISTINCT FROM OLD.repository_key AND NOT (
         OLD.execution_host_id IS NOT NULL AND OLD.accepted_at IS NULL AND NEW.accepted_at IS NOT NULL
         AND NEW.checkout_generation IS NOT NULL AND NEW.host_operation_id IS NOT NULL))
       OR (OLD.prepared_sha IS NOT NULL AND NEW.prepared_sha IS DISTINCT FROM OLD.prepared_sha)
       OR (OLD.committed_sha IS NOT NULL AND NEW.committed_sha IS DISTINCT FROM OLD.committed_sha) THEN
      RAISE EXCEPTION 'project configuration provenance is immutable' USING ERRCODE = '23514';
    END IF;
    allowed := NEW.state = OLD.state OR CASE OLD.state
      WHEN 'previewed' THEN NEW.state IN ('preparing','noop','stale','failed')
      WHEN 'preparing' THEN NEW.state IN ('prepared','failed','stale','recovery_required')
      WHEN 'prepared' THEN NEW.state IN ('publishing','stale','recovery_required')
      WHEN 'publishing' THEN NEW.state IN ('committed','recovery_required')
      WHEN 'recovery_required' THEN NEW.state IN ('prepared','publishing','committed','failed','stale')
      ELSE false END;
  ELSE
    IF NEW.operation_id IS DISTINCT FROM OLD.operation_id THEN
      RAISE EXCEPTION 'project configuration push parent is immutable' USING ERRCODE = '23514';
    END IF;
    allowed := NEW.state = OLD.state OR CASE OLD.state
      WHEN 'previewed' THEN NEW.state IN ('pending','stale')
      WHEN 'pending' THEN NEW.state IN ('succeeded','failed','unknown')
      WHEN 'unknown' THEN NEW.state IN ('succeeded','failed','stale')
      ELSE false END;
  END IF;
  IF NOT allowed THEN
    RAISE EXCEPTION 'project configuration transition % -> % is not allowed', OLD.state, NEW.state
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$function$;
--> statement-breakpoint
CREATE FUNCTION public.guard_project_config_operation() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  is_push boolean := TG_TABLE_NAME='project_config_push_intents';
BEGIN
  IF NEW.execution_host_id IS NULL THEN RETURN NEW; END IF;
  IF (TG_OP='INSERT' AND (NEW.host_operation_id IS NOT NULL OR NEW.settled_operation_digest IS NOT NULL))
      OR (NEW.host_operation_id IS NOT NULL AND NOT EXISTS (
        SELECT FROM project_host_operations op WHERE op.id=NEW.host_operation_id AND op.project_id=NEW.project_id
          AND op.purpose=CASE WHEN is_push THEN 'config_push' ELSE 'config_commit' END
          AND op.execution_host_id=NEW.execution_host_id AND op.host_store_id=NEW.host_store_id
          AND op.actor_user_id=NEW.actor_user_id AND op.checkout_generation=NEW.checkout_generation
          AND op.scoped_key=NEW.id FOR SHARE)) THEN
    RAISE EXCEPTION USING ERRCODE='23514', CONSTRAINT='project_config_operation_owner',
      MESSAGE='Configuration effect must use its own project, actor, checkout and operation';
  END IF;
  IF is_push THEN
    IF NOT EXISTS (SELECT FROM project_config_persist_operations p WHERE p.id=NEW.operation_id
        AND p.execution_host_id=NEW.execution_host_id AND p.host_store_id=NEW.host_store_id
        AND p.checkout_generation=NEW.checkout_generation AND p.state='committed' FOR SHARE) THEN
      RAISE EXCEPTION USING ERRCODE='23514', CONSTRAINT='project_config_push_owner',
        MESSAGE='Push requires its original committed checkout';
    END IF;
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER project_config_persist_scope BEFORE INSERT OR UPDATE ON project_config_persist_operations
  FOR EACH ROW EXECUTE FUNCTION guard_project_config_operation();
--> statement-breakpoint
CREATE TRIGGER project_config_push_scope BEFORE INSERT OR UPDATE ON project_config_push_intents
  FOR EACH ROW EXECUTE FUNCTION guard_project_config_operation();
