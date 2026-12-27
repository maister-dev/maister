-- The JSON checks are immutable and shared by the existing owner rows.
CREATE FUNCTION public.isolation_uuid_text(value text) RETURNS boolean
LANGUAGE sql IMMUTABLE AS $$
  SELECT (value ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$') IS TRUE
$$;
--> statement-breakpoint
CREATE FUNCTION public.isolation_object(value jsonb, allowed text[], required text[]) RETURNS boolean
LANGUAGE sql IMMUTABLE AS $$
  SELECT (jsonb_typeof(value) = 'object' AND value ?& required AND value - allowed = '{}'::jsonb) IS TRUE
$$;
--> statement-breakpoint
CREATE FUNCTION public.isolation_uint(value jsonb, minimum bigint, maximum bigint) RETURNS boolean
LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE WHEN jsonb_typeof(value) = 'number' AND value::text ~ '^(0|[1-9][0-9]{0,15})$'
    THEN value::text::bigint BETWEEN minimum AND maximum ELSE false END
$$;
--> statement-breakpoint
CREATE FUNCTION public.valid_isolation_policy(value jsonb, effective boolean) RETURNS boolean
LANGUAGE plpgsql IMMUTABLE AS $$
DECLARE
  grants constant text[] := ARRAY['destinationIds','serviceIds','toolIds','mcpIds','readOnlyRootIds','writableRootIds'];
  fields constant text[] := ARRAY['workspace','network','limits','hardLimits'];
  bound_fields constant text[] := ARRAY['timeoutMs','memoryBytes','processes','cpuMillicores'];
  item text;
  limits jsonb := value->'limits';
  hard jsonb := value->'hardLimits';
BEGIN
  IF effective THEN
    IF NOT public.isolation_object(value, grants || fields || ARRAY['version'], grants || fields || ARRAY['version'])
       OR value->'version' IS DISTINCT FROM '1'::jsonb THEN RETURN false; END IF;
  ELSIF NOT public.isolation_object(value, grants || fields || ARRAY['required'], ARRAY[]::text[])
       OR value = '{}'::jsonb
       OR (value ? 'required' AND value->'required' IS DISTINCT FROM 'true'::jsonb) THEN
    RETURN false;
  END IF;
  IF octet_length(value::text) > 17408
     OR (value ? 'workspace' AND (value->'workspace' IN ('"none"','"repo_read"','"worktree"')) IS NOT TRUE)
     OR (value ? 'network' AND (value->'network' IN ('"none"','"allowlist"','"public"')) IS NOT TRUE) THEN
    RETURN false;
  END IF;
  FOREACH item IN ARRAY grants LOOP
    IF NOT (value ? item) THEN CONTINUE; END IF;
    IF jsonb_typeof(value->item) IS DISTINCT FROM 'array' THEN RETURN false; END IF;
    IF jsonb_array_length(value->item) > 32 OR EXISTS (
      SELECT 1 FROM jsonb_array_elements(value->item) AS entry(ref)
      WHERE jsonb_typeof(ref) <> 'string' OR (ref #>> '{}') !~ '^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$'
    ) OR (SELECT count(DISTINCT ref) FROM jsonb_array_elements(value->item) AS entry(ref)) <> jsonb_array_length(value->item) THEN
      RETURN false;
    END IF;
  END LOOP;
  IF (value->>'network' IN ('none','public') AND coalesce(value->'destinationIds','[]') <> '[]')
     OR (value->>'network' = 'none' AND coalesce(value->'serviceIds','[]') <> '[]') THEN RETURN false; END IF;
  IF value ? 'limits' THEN
    IF NOT public.isolation_object(limits, bound_fields, CASE WHEN effective THEN bound_fields ELSE ARRAY[]::text[] END)
       OR limits = '{}'::jsonb
       OR (limits ? 'timeoutMs' AND NOT public.isolation_uint(limits->'timeoutMs',1,86400000))
       OR (limits ? 'memoryBytes' AND NOT public.isolation_uint(limits->'memoryBytes',1,68719476736))
       OR (limits ? 'processes' AND NOT public.isolation_uint(limits->'processes',1,4096))
       OR (limits ? 'cpuMillicores' AND NOT public.isolation_uint(limits->'cpuMillicores',1,64000)) THEN RETURN false; END IF;
  END IF;
  IF value ? 'hardLimits' THEN
    IF jsonb_typeof(hard) IS DISTINCT FROM 'array' THEN RETURN false; END IF;
    IF jsonb_array_length(hard) > 3 OR EXISTS (
      SELECT 1 FROM jsonb_array_elements(hard) entry(ref)
      WHERE ref NOT IN ('"memoryBytes"','"processes"','"cpuMillicores"')
    ) OR (SELECT count(DISTINCT ref) FROM jsonb_array_elements(hard) entry(ref)) <> jsonb_array_length(hard) THEN
      RETURN false;
    END IF;
  END IF;
  RETURN octet_length(public.isolation_canonical_json(value)) <= 16384;
END $$;
--> statement-breakpoint
CREATE FUNCTION public.valid_isolation_sources(value jsonb) RETURNS boolean
LANGUAGE sql IMMUTABLE AS $$
  SELECT (public.isolation_object(value, ARRAY['platform','project','runner','authorityDigest'], ARRAY['platform','project','runner','authorityDigest'])
    AND public.isolation_uint(value->'platform',0,9007199254740991)
    AND jsonb_typeof(value->'authorityDigest') = 'string' AND value->>'authorityDigest' ~ '^[a-f0-9]{64}$'
    AND NOT EXISTS (SELECT 1 FROM (VALUES (value->'project'),(value->'runner')) AS scoped(ref)
      WHERE (ref = 'null'::jsonb OR (public.isolation_object(ref,ARRAY['id','revision'],ARRAY['id','revision'])
        AND jsonb_typeof(ref->'id') = 'string' AND length(ref->>'id') BETWEEN 1 AND 256
        AND public.isolation_uint(ref->'revision',0,9007199254740991))) IS NOT TRUE)) IS TRUE
$$;
--> statement-breakpoint
CREATE FUNCTION public.valid_isolation_decision(value jsonb, witness boolean) RETURNS boolean
LANGUAGE sql IMMUTABLE AS $$
  SELECT (octet_length(value::text) <= 20480 AND jsonb_typeof(value->'slot') = 'string'
    AND value->>'slot' ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$'
    AND public.valid_isolation_sources(value->'sourceRevisions')
    AND (CASE WHEN witness THEN
      public.isolation_object(value, ARRAY['slot','sourceRevisions','decisionDigest'], ARRAY['slot','sourceRevisions','decisionDigest'])
      AND jsonb_typeof(value->'decisionDigest') = 'string' AND value->>'decisionDigest' ~ '^[a-f0-9]{64}$'
    ELSE
      public.isolation_object(value, ARRAY['version','slot','runnerId','required','policy','policyDigest','sourceRevisions'], ARRAY['version','slot','runnerId','required','policy','policyDigest','sourceRevisions'])
      AND value->'version' = '1'::jsonb AND jsonb_typeof(value->'required') = 'boolean'
      AND (value->'runnerId' = 'null'::jsonb OR (jsonb_typeof(value->'runnerId') = 'string' AND length(value->>'runnerId') BETWEEN 1 AND 256))
      AND (value->>'runnerId' IS NOT DISTINCT FROM value#>>'{sourceRevisions,runner,id}')
      AND jsonb_typeof(value->'policyDigest') = 'string' AND value->>'policyDigest' ~ '^[a-f0-9]{64}$'
      AND public.valid_isolation_policy(value->'policy',true)
    END)) IS TRUE
$$;
--> statement-breakpoint
CREATE FUNCTION public.valid_isolation_slot_list(items jsonb, witness boolean) RETURNS boolean
LANGUAGE plpgsql IMMUTABLE AS $$
BEGIN
  IF jsonb_typeof(items) IS DISTINCT FROM 'array' THEN RETURN false; END IF;
  RETURN jsonb_array_length(items) BETWEEN 1 AND 64
    AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(items) AS entry(item)
                    WHERE NOT public.valid_isolation_decision(item,witness))
    AND (SELECT count(DISTINCT item->>'slot') FROM jsonb_array_elements(items) AS entry(item)) = jsonb_array_length(items);
END $$;
--> statement-breakpoint
CREATE FUNCTION public.valid_isolation_launch_witness(version smallint, value jsonb) RETURNS boolean
LANGUAGE sql IMMUTABLE AS $$
  SELECT (CASE WHEN version IS NULL THEN value IS NULL ELSE version = 1 AND value->'version' = '1'::jsonb
    AND public.isolation_object(value, ARRAY['version','slots','workspace'], ARRAY['version','slots','workspace'])
    AND octet_length(value::text) <= 65536 AND public.valid_isolation_slot_list(value->'slots',true)
    AND (value->'workspace' = 'null'::jsonb OR (value#>>'{workspace,slot}' = 'workspace_command'
      AND public.valid_isolation_decision(value->'workspace',true))) END) IS TRUE
$$;
--> statement-breakpoint
CREATE FUNCTION public.valid_isolation_task_settings(version smallint, settings jsonb) RETURNS boolean
LANGUAGE plpgsql IMMUTABLE AS $$
DECLARE
  slots jsonb := settings->'sessions';
BEGIN
  IF jsonb_typeof(slots) IS DISTINCT FROM 'array' THEN RETURN (version IS NULL AND NOT (settings ? 'isolationWorkspaceDecision')) IS TRUE; END IF;
  IF version IS NULL THEN
    RETURN (NOT (settings ? 'isolationWorkspaceDecision') AND NOT EXISTS (
      SELECT 1 FROM jsonb_array_elements(slots) item WHERE item ? 'isolationDecision'
    )) IS TRUE;
  END IF;
  RETURN (version = 1 AND settings->'version' = '2'::jsonb AND jsonb_array_length(slots) BETWEEN 1 AND 64
    AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(slots) item WHERE
      NOT public.valid_isolation_decision(item->'isolationDecision',false)
      OR item->>'sessionName' IS DISTINCT FROM item#>>'{isolationDecision,slot}'
      OR item->>'runnerId' IS DISTINCT FROM item#>>'{isolationDecision,runnerId}')
    AND (settings->'isolationWorkspaceDecision' = 'null'::jsonb
      OR (settings#>>'{isolationWorkspaceDecision,slot}' = 'workspace_command'
        AND public.valid_isolation_decision(settings->'isolationWorkspaceDecision',false)))) IS TRUE;
END $$;
--> statement-breakpoint
CREATE FUNCTION public.valid_isolation_run_capture(version smallint, intent_id text, value jsonb) RETURNS boolean
LANGUAGE sql IMMUTABLE AS $$
  SELECT (CASE WHEN version IS NULL OR intent_id IS NOT NULL THEN (version IS NULL OR version = 1) AND value IS NULL
    ELSE version = 1 AND public.isolation_object(value,ARRAY['slots','workspace'],ARRAY['slots','workspace'])
      AND octet_length(value::text) <= 131072 AND public.valid_isolation_slot_list(value->'slots',false)
      AND (value->'workspace' = 'null'::jsonb OR (value#>>'{workspace,slot}' = 'workspace_command'
        AND public.valid_isolation_decision(value->'workspace',false)))
    END) IS TRUE
$$;
--> statement-breakpoint
CREATE FUNCTION public.valid_isolation_operation_capture(version smallint, purpose text, value jsonb) RETURNS boolean
LANGUAGE sql IMMUTABLE AS $$
  SELECT (CASE WHEN version IS NULL THEN value IS NULL ELSE version = 1 AND purpose IN ('dependency_setup','mcp_probe')
    AND value->>'slot' = purpose AND public.valid_isolation_decision(value,false) END) IS TRUE
$$;
--> statement-breakpoint
CREATE FUNCTION public.valid_isolation_dispatch_intent(value jsonb) RETURNS boolean
LANGUAGE sql IMMUTABLE AS $$
  SELECT (public.isolation_object(value,ARRAY['version','policy','policyDigest','authorityDigest','owner','target','expiresAt'],
    ARRAY['version','policy','policyDigest','authorityDigest','owner','target','expiresAt'])
    AND octet_length(value::text) <= 20480 AND value->'version' = '1'::jsonb
    AND public.valid_isolation_policy(value->'policy',true)
    AND jsonb_typeof(value->'policyDigest') = 'string' AND value->>'policyDigest' ~ '^[a-f0-9]{64}$'
    AND jsonb_typeof(value->'authorityDigest') = 'string' AND value->>'authorityDigest' ~ '^[a-f0-9]{64}$'
    AND jsonb_typeof(value->'owner') = 'object'
    AND (NOT (value->'owner' ? 'runId') OR (jsonb_typeof(value->'owner'->'runId') = 'string'
      AND value->'owner'->>'runId' ~ '^[A-Za-z0-9._-]{1,128}$'
      AND (value->'owner'->>'runId') NOT IN ('.', '..')))
    AND ((value->'owner'->>'kind' NOT IN ('acp_session','workspace_command')) IS NOT FALSE
      OR (value->'owner' ? 'runId'))
    AND public.isolation_object(value->'target',ARRAY['hostKey','storeId','bootId','capabilityDigest','workspace'],
      ARRAY['hostKey','storeId','bootId','capabilityDigest','workspace'])
    AND jsonb_typeof(value->'expiresAt') = 'string'
    AND value->>'expiresAt' ~ '^[0-9]{4}-((0[13578]|1[02])-(0[1-9]|[12][0-9]|3[01])|(0[469]|11)-(0[1-9]|[12][0-9]|30)|02-(0[1-9]|[12][0-9]))T([01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9](\.[0-9]+)?Z$') IS TRUE
$$;
--> statement-breakpoint
CREATE TABLE "execution_isolation_bindings" (
	"id" uuid PRIMARY KEY NOT NULL,
	"owner_kind" text NOT NULL,
	"command_id" text,
	"run_id" text,
	"assignment_id" text,
	"assignment_epoch" integer,
	"operation_id" uuid,
	"execution_host_id" text NOT NULL,
	"host_key" text NOT NULL,
	"host_store_id" text NOT NULL,
	"host_boot_id" text NOT NULL,
	"capability_digest" text NOT NULL,
	"workspace_handle" text,
	"workspace_generation" integer,
	"slot_key" text,
	"session_name" text,
	"create_generation" integer,
	"policy_digest" text NOT NULL,
	"authority_digest" text NOT NULL,
	"request_digest" text NOT NULL,
	"isolation_intent" jsonb,
	"execution_id" uuid,
	"incarnation_id" text,
	"driver" text,
	"applied_digest" text,
	"applied_at" timestamp with time zone,
	"state" text NOT NULL,
	"hold_reason" text,
	"stop_requested_at" timestamp with time zone,
	"retirement_kind" text,
	"retirement_digest" text,
	"physical_retired_at" timestamp with time zone,
	"next_retry_at" timestamp with time zone,
	"retry_deadline_at" timestamp with time zone NOT NULL,
	"claim_token" uuid,
	"claim_expires_at" timestamp with time zone,
	"compacted_at" timestamp with time zone,
	CONSTRAINT "isolation_binding_owner_ck" CHECK ((
      num_nonnulls("execution_isolation_bindings"."command_id", "execution_isolation_bindings"."operation_id") = 1
      AND (("execution_isolation_bindings"."command_id" IS NOT NULL AND num_nonnulls("execution_isolation_bindings"."run_id", "execution_isolation_bindings"."assignment_id", "execution_isolation_bindings"."assignment_epoch") = 3 AND "execution_isolation_bindings"."assignment_epoch" > 0
            AND "execution_isolation_bindings"."owner_kind" IN ('acp_session', 'workspace_command'))
        OR ("execution_isolation_bindings"."operation_id" IS NOT NULL AND num_nonnulls("execution_isolation_bindings"."run_id", "execution_isolation_bindings"."assignment_id", "execution_isolation_bindings"."assignment_epoch") = 0
            AND "execution_isolation_bindings"."owner_kind" IN ('project_setup', 'mcp_probe')))
      AND (("execution_isolation_bindings"."owner_kind" = 'acp_session' AND "execution_isolation_bindings"."slot_key" ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$'
            AND length("execution_isolation_bindings"."session_name") BETWEEN 1 AND 256 AND "execution_isolation_bindings"."create_generation" >= 0)
        OR ("execution_isolation_bindings"."owner_kind" <> 'acp_session' AND num_nonnulls("execution_isolation_bindings"."slot_key", "execution_isolation_bindings"."session_name", "execution_isolation_bindings"."create_generation") = 0))
    ) IS TRUE),
	CONSTRAINT "isolation_binding_target_ck" CHECK ((
      "execution_isolation_bindings"."host_key" ~ '^[A-Za-z0-9_-]{8,64}$' AND "execution_isolation_bindings"."host_store_id" ~ '^[A-Za-z0-9_-]{1,128}$'
      AND public.isolation_uuid_text("execution_isolation_bindings"."host_boot_id")
      AND "execution_isolation_bindings"."policy_digest" ~ '^[a-f0-9]{64}$' AND "execution_isolation_bindings"."authority_digest" ~ '^[a-f0-9]{64}$'
      AND "execution_isolation_bindings"."request_digest" ~ '^[a-f0-9]{64}$' AND "execution_isolation_bindings"."capability_digest" ~ '^[a-f0-9]{64}$'
      AND (num_nonnulls("execution_isolation_bindings"."workspace_handle", "execution_isolation_bindings"."workspace_generation") = 0
        OR ("execution_isolation_bindings"."workspace_handle" ~ '^ws_[a-f0-9]{32}$' AND "execution_isolation_bindings"."workspace_generation" > 0))
      AND ("execution_isolation_bindings"."isolation_intent" IS NULL OR public.valid_isolation_dispatch_intent("execution_isolation_bindings"."isolation_intent"))
      AND (("execution_isolation_bindings"."isolation_intent" IS NULL) = ("execution_isolation_bindings"."compacted_at" IS NOT NULL))
    ) IS TRUE),
	CONSTRAINT "isolation_binding_application_ck" CHECK ((
      (num_nonnulls("execution_isolation_bindings"."driver", "execution_isolation_bindings"."applied_digest", "execution_isolation_bindings"."applied_at") = 0 AND "execution_isolation_bindings"."incarnation_id" IS NULL
        AND "execution_isolation_bindings"."state" <> 'applied'
        OR ("execution_isolation_bindings"."driver" IN ('darwin_seatbelt', 'linux_bwrap') AND "execution_isolation_bindings"."applied_digest" ~ '^[a-f0-9]{64}$'
          AND "execution_isolation_bindings"."applied_at" IS NOT NULL AND "execution_isolation_bindings"."execution_id" IS NOT NULL AND "execution_isolation_bindings"."state" <> 'pending'
          AND (("execution_isolation_bindings"."owner_kind" = 'acp_session') = ("execution_isolation_bindings"."incarnation_id" IS NOT NULL))))
    ) IS TRUE),
	CONSTRAINT "isolation_binding_lifecycle_ck" CHECK ((
      "execution_isolation_bindings"."state" IN ('pending','applied','retiring','held','retired')
      AND (("execution_isolation_bindings"."state" = 'held') = ("execution_isolation_bindings"."hold_reason" IS NOT NULL))
      AND ("execution_isolation_bindings"."hold_reason" IS NULL OR "execution_isolation_bindings"."hold_reason" IN ('receipt_unavailable','proof_mismatch','scope_unverified','owner_conflict'))
      AND ("execution_isolation_bindings"."state" <> 'retiring' OR "execution_isolation_bindings"."stop_requested_at" IS NOT NULL)
      AND ("execution_isolation_bindings"."state" <> 'applied' OR "execution_isolation_bindings"."stop_requested_at" IS NULL)
      AND (("execution_isolation_bindings"."claim_token" IS NULL) = ("execution_isolation_bindings"."claim_expires_at" IS NULL))
      AND ("execution_isolation_bindings"."compacted_at" IS NULL OR "execution_isolation_bindings"."state" = 'retired')
      AND (("execution_isolation_bindings"."state" <> 'retired' AND num_nonnulls("execution_isolation_bindings"."retirement_kind", "execution_isolation_bindings"."retirement_digest", "execution_isolation_bindings"."physical_retired_at") = 0)
        OR ("execution_isolation_bindings"."state" = 'retired' AND "execution_isolation_bindings"."next_retry_at" IS NULL AND "execution_isolation_bindings"."claim_token" IS NULL
            AND "execution_isolation_bindings"."retirement_digest" ~ '^[a-f0-9]{64}$' AND "execution_isolation_bindings"."physical_retired_at" IS NOT NULL
            AND (("execution_isolation_bindings"."retirement_kind" = 'no_start' AND "execution_isolation_bindings"."execution_id" IS NULL AND "execution_isolation_bindings"."applied_at" IS NULL)
              OR ("execution_isolation_bindings"."retirement_kind" IN ('scope_empty','boot_changed') AND "execution_isolation_bindings"."execution_id" IS NOT NULL))))
    ) IS TRUE)
);
--> statement-breakpoint
ALTER TABLE "execution_commands" DROP CONSTRAINT "execution_commands_create_intent_check";--> statement-breakpoint
ALTER TABLE "platform_acp_runners" ADD COLUMN "isolation_revision" bigint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "platform_acp_runners" ADD COLUMN "isolation_policy" jsonb;--> statement-breakpoint
ALTER TABLE "platform_runtime_settings" ADD COLUMN "isolation_revision" bigint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "platform_runtime_settings" ADD COLUMN "isolation_policy" jsonb;--> statement-breakpoint
ALTER TABLE "platform_runtime_settings" ADD COLUMN "isolation_admission_state" text DEFAULT 'prepare' NOT NULL;--> statement-breakpoint
ALTER TABLE "project_host_operations" ADD COLUMN "isolation_capture_version" smallint;--> statement-breakpoint
ALTER TABLE "project_host_operations" ADD COLUMN "isolation_decision" jsonb;--> statement-breakpoint
ALTER TABLE "projects" ADD COLUMN "isolation_revision" bigint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "projects" ADD COLUMN "isolation_policy" jsonb;--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "isolation_capture_version" smallint;--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "isolation_decisions" jsonb;--> statement-breakpoint
ALTER TABLE "task_launch_intents" ADD COLUMN "isolation_capture_version" smallint;--> statement-breakpoint
ALTER TABLE "task_launch_requests" ADD COLUMN "isolation_capture_version" smallint;--> statement-breakpoint
CREATE UNIQUE INDEX "isolation_binding_command_uq" ON "execution_isolation_bindings" USING btree ("command_id") WHERE "execution_isolation_bindings"."command_id" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "isolation_binding_operation_uq" ON "execution_isolation_bindings" USING btree ("operation_id") WHERE "execution_isolation_bindings"."operation_id" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "isolation_binding_incarnation_uq" ON "execution_isolation_bindings" USING btree ("incarnation_id") WHERE "execution_isolation_bindings"."incarnation_id" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "isolation_binding_execution_uq" ON "execution_isolation_bindings" USING btree ("execution_host_id","host_store_id","execution_id") WHERE "execution_isolation_bindings"."execution_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "isolation_binding_due_idx" ON "execution_isolation_bindings" USING btree ("execution_host_id","host_store_id","next_retry_at","id") WHERE "execution_isolation_bindings"."state" <> 'retired' AND "execution_isolation_bindings"."next_retry_at" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "isolation_binding_workspace_idx" ON "execution_isolation_bindings" USING btree ("execution_host_id","workspace_handle","host_store_id","workspace_generation") WHERE "execution_isolation_bindings"."state" <> 'retired' AND "execution_isolation_bindings"."workspace_handle" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "isolation_binding_run_idx" ON "execution_isolation_bindings" USING btree ("run_id","assignment_id","id") WHERE "execution_isolation_bindings"."run_id" IS NOT NULL AND "execution_isolation_bindings"."state" <> 'retired';--> statement-breakpoint
CREATE INDEX "isolation_binding_run_projection_idx" ON "execution_isolation_bindings" USING btree ("run_id","assignment_id","slot_key");--> statement-breakpoint
ALTER TABLE "execution_assignments" ADD CONSTRAINT "isolation_assignment_owner_uq" UNIQUE("id","run_id","execution_host_id","epoch");--> statement-breakpoint
ALTER TABLE "execution_commands" ADD CONSTRAINT "isolation_command_owner_uq" UNIQUE("id","run_id","execution_assignment_id","execution_host_id","assignment_epoch");--> statement-breakpoint
ALTER TABLE "project_host_operations" ADD CONSTRAINT "isolation_operation_owner_uq" UNIQUE("id","execution_host_id","host_store_id");--> statement-breakpoint
ALTER TABLE "run_session_incarnations" ADD CONSTRAINT "isolation_incarnation_owner_uq" UNIQUE("id","run_id","execution_assignment_id","execution_host_id","assignment_epoch");--> statement-breakpoint
ALTER TABLE "execution_commands" ADD CONSTRAINT "execution_commands_create_intent_check" CHECK ("execution_commands"."create_intent" IS NULL OR ("execution_commands"."kind" = 'session.create'
        AND jsonb_typeof("execution_commands"."create_intent") = 'object' AND "execution_commands"."create_intent"->'version' = '1'::jsonb
        AND jsonb_typeof("execution_commands"."create_intent"->'owner') = 'object'
        AND "execution_commands"."create_intent"->'owner'->>'variant' IN ('node', 'gate_ai', 'gate_skill', 'agent', 'librarian', 'consensus_verifier', 'consensus_synthesis', 'scratch', 'package_scratch', 'gate_chat', 'sync_resolver', 'flow_resume', 'scratch_resume', 'space_discussion')
        AND ("execution_commands"."create_intent" - ARRAY['version','owner','operationKey','generation','supersedesCommandId','sessionFallback','requestCanonicalJson','requestSha256','continuation','isolationIntent']) = '{}'::jsonb
        AND jsonb_typeof("execution_commands"."create_intent"->'sessionFallback') = 'boolean'
        AND CASE WHEN "execution_commands"."create_intent"->'owner'->>'variant' IN ('consensus_verifier', 'consensus_synthesis', 'scratch', 'package_scratch', 'gate_chat', 'sync_resolver', 'flow_resume', 'scratch_resume', 'space_discussion') THEN
          ((("execution_commands"."create_intent"->'owner')->>'variant' = 'consensus_verifier' AND ("execution_commands"."create_intent"->'owner') ?& ARRAY['variant','nodeAttemptId','round','verifierId','targetId','verdictId']::text[] AND ("execution_commands"."create_intent"->'owner') - ARRAY['variant','nodeAttemptId','round','verifierId','targetId','verdictId']::text[] = '{}'::jsonb AND jsonb_typeof(("execution_commands"."create_intent"->'owner')->'variant') = 'string' AND length(("execution_commands"."create_intent"->'owner')->>'variant') BETWEEN 1 AND 128 AND jsonb_typeof(("execution_commands"."create_intent"->'owner')->'nodeAttemptId') = 'string' AND length(("execution_commands"."create_intent"->'owner')->>'nodeAttemptId') BETWEEN 1 AND 128 AND CASE WHEN jsonb_typeof(("execution_commands"."create_intent"->'owner')->'round') = 'number' THEN (("execution_commands"."create_intent"->'owner')->>'round')::numeric BETWEEN 0 AND 9007199254740991 AND (("execution_commands"."create_intent"->'owner')->>'round') ~ '^[0-9]+$' ELSE false END AND jsonb_typeof(("execution_commands"."create_intent"->'owner')->'verifierId') = 'string' AND length(("execution_commands"."create_intent"->'owner')->>'verifierId') BETWEEN 1 AND 128 AND jsonb_typeof(("execution_commands"."create_intent"->'owner')->'targetId') = 'string' AND length(("execution_commands"."create_intent"->'owner')->>'targetId') BETWEEN 1 AND 128 AND jsonb_typeof(("execution_commands"."create_intent"->'owner')->'verdictId') = 'string' AND length(("execution_commands"."create_intent"->'owner')->>'verdictId') BETWEEN 1 AND 128 AND "execution_commands"."create_intent"->>'operationKey' = 'consensus-create:verifier:' || (("execution_commands"."create_intent"->'owner')->>'verdictId')) OR (("execution_commands"."create_intent"->'owner')->>'variant' = 'consensus_synthesis' AND ("execution_commands"."create_intent"->'owner') ?& ARRAY['variant','nodeAttemptId','round','synthesisId']::text[] AND ("execution_commands"."create_intent"->'owner') - ARRAY['variant','nodeAttemptId','round','synthesisId']::text[] = '{}'::jsonb AND jsonb_typeof(("execution_commands"."create_intent"->'owner')->'variant') = 'string' AND length(("execution_commands"."create_intent"->'owner')->>'variant') BETWEEN 1 AND 128 AND jsonb_typeof(("execution_commands"."create_intent"->'owner')->'nodeAttemptId') = 'string' AND length(("execution_commands"."create_intent"->'owner')->>'nodeAttemptId') BETWEEN 1 AND 128 AND CASE WHEN jsonb_typeof(("execution_commands"."create_intent"->'owner')->'round') = 'number' THEN (("execution_commands"."create_intent"->'owner')->>'round')::numeric BETWEEN 0 AND 9007199254740991 AND (("execution_commands"."create_intent"->'owner')->>'round') ~ '^[0-9]+$' ELSE false END AND jsonb_typeof(("execution_commands"."create_intent"->'owner')->'synthesisId') = 'string' AND length(("execution_commands"."create_intent"->'owner')->>'synthesisId') BETWEEN 1 AND 128 AND "execution_commands"."create_intent"->>'operationKey' = 'consensus-create:synthesis:' || (("execution_commands"."create_intent"->'owner')->>'synthesisId')) OR (("execution_commands"."create_intent"->'owner')->>'variant' = 'scratch' AND ("execution_commands"."create_intent"->'owner') ?& ARRAY['variant','scratchRunId','turnId','promptOrdinal']::text[] AND ("execution_commands"."create_intent"->'owner') - ARRAY['variant','scratchRunId','turnId','promptOrdinal']::text[] = '{}'::jsonb AND jsonb_typeof(("execution_commands"."create_intent"->'owner')->'variant') = 'string' AND length(("execution_commands"."create_intent"->'owner')->>'variant') BETWEEN 1 AND 128 AND jsonb_typeof(("execution_commands"."create_intent"->'owner')->'scratchRunId') = 'string' AND length(("execution_commands"."create_intent"->'owner')->>'scratchRunId') BETWEEN 1 AND 128 AND jsonb_typeof(("execution_commands"."create_intent"->'owner')->'turnId') = 'string' AND length(("execution_commands"."create_intent"->'owner')->>'turnId') BETWEEN 1 AND 128 AND CASE WHEN jsonb_typeof(("execution_commands"."create_intent"->'owner')->'promptOrdinal') = 'number' THEN (("execution_commands"."create_intent"->'owner')->>'promptOrdinal')::numeric BETWEEN 0 AND 9007199254740991 AND (("execution_commands"."create_intent"->'owner')->>'promptOrdinal') ~ '^[0-9]+$' ELSE false END AND "execution_commands"."create_intent"->>'operationKey' = 'scratch-create:' || (("execution_commands"."create_intent"->'owner')->>'turnId') || ':' || (("execution_commands"."create_intent"->'owner')->>'promptOrdinal')) OR (("execution_commands"."create_intent"->'owner')->>'variant' = 'package_scratch' AND ("execution_commands"."create_intent"->'owner') ?& ARRAY['variant','scratchRunId','turnId','promptOrdinal','localPackageId','postprocessActionId','lockGeneration']::text[] AND ("execution_commands"."create_intent"->'owner') - ARRAY['variant','scratchRunId','turnId','promptOrdinal','localPackageId','postprocessActionId','lockGeneration']::text[] = '{}'::jsonb AND jsonb_typeof(("execution_commands"."create_intent"->'owner')->'variant') = 'string' AND length(("execution_commands"."create_intent"->'owner')->>'variant') BETWEEN 1 AND 128 AND jsonb_typeof(("execution_commands"."create_intent"->'owner')->'scratchRunId') = 'string' AND length(("execution_commands"."create_intent"->'owner')->>'scratchRunId') BETWEEN 1 AND 128 AND jsonb_typeof(("execution_commands"."create_intent"->'owner')->'turnId') = 'string' AND length(("execution_commands"."create_intent"->'owner')->>'turnId') BETWEEN 1 AND 128 AND CASE WHEN jsonb_typeof(("execution_commands"."create_intent"->'owner')->'promptOrdinal') = 'number' THEN (("execution_commands"."create_intent"->'owner')->>'promptOrdinal')::numeric BETWEEN 0 AND 9007199254740991 AND (("execution_commands"."create_intent"->'owner')->>'promptOrdinal') ~ '^[0-9]+$' ELSE false END AND jsonb_typeof(("execution_commands"."create_intent"->'owner')->'localPackageId') = 'string' AND length(("execution_commands"."create_intent"->'owner')->>'localPackageId') BETWEEN 1 AND 128 AND jsonb_typeof(("execution_commands"."create_intent"->'owner')->'postprocessActionId') = 'string' AND length(("execution_commands"."create_intent"->'owner')->>'postprocessActionId') BETWEEN 1 AND 128 AND jsonb_typeof(("execution_commands"."create_intent"->'owner')->'lockGeneration') = 'string' AND length(("execution_commands"."create_intent"->'owner')->>'lockGeneration') BETWEEN 1 AND 128 AND "execution_commands"."create_intent"->>'operationKey' = 'package_scratch-create:' || (("execution_commands"."create_intent"->'owner')->>'turnId') || ':' || (("execution_commands"."create_intent"->'owner')->>'promptOrdinal')) OR (("execution_commands"."create_intent"->'owner')->>'variant' = 'gate_chat' AND ("execution_commands"."create_intent"->'owner') ?& ARRAY['variant','hitlRequestId','turnId','userMessageId']::text[] AND ("execution_commands"."create_intent"->'owner') - ARRAY['variant','hitlRequestId','turnId','userMessageId']::text[] = '{}'::jsonb AND jsonb_typeof(("execution_commands"."create_intent"->'owner')->'variant') = 'string' AND length(("execution_commands"."create_intent"->'owner')->>'variant') BETWEEN 1 AND 128 AND jsonb_typeof(("execution_commands"."create_intent"->'owner')->'hitlRequestId') = 'string' AND length(("execution_commands"."create_intent"->'owner')->>'hitlRequestId') BETWEEN 1 AND 128 AND jsonb_typeof(("execution_commands"."create_intent"->'owner')->'turnId') = 'string' AND length(("execution_commands"."create_intent"->'owner')->>'turnId') BETWEEN 1 AND 128 AND jsonb_typeof(("execution_commands"."create_intent"->'owner')->'userMessageId') = 'string' AND length(("execution_commands"."create_intent"->'owner')->>'userMessageId') BETWEEN 1 AND 128 AND "execution_commands"."create_intent"->>'operationKey' = 'gate-chat-create:' || (("execution_commands"."create_intent"->'owner')->>'turnId')) OR (("execution_commands"."create_intent"->'owner')->>'variant' = 'sync_resolver' AND ("execution_commands"."create_intent"->'owner') ?& ARRAY['variant','syncAttemptId','operationAttemptId','promptOrdinal']::text[] AND ("execution_commands"."create_intent"->'owner') - ARRAY['variant','syncAttemptId','operationAttemptId','promptOrdinal']::text[] = '{}'::jsonb AND jsonb_typeof(("execution_commands"."create_intent"->'owner')->'variant') = 'string' AND length(("execution_commands"."create_intent"->'owner')->>'variant') BETWEEN 1 AND 128 AND jsonb_typeof(("execution_commands"."create_intent"->'owner')->'syncAttemptId') = 'string' AND length(("execution_commands"."create_intent"->'owner')->>'syncAttemptId') BETWEEN 1 AND 128 AND jsonb_typeof(("execution_commands"."create_intent"->'owner')->'operationAttemptId') = 'string' AND length(("execution_commands"."create_intent"->'owner')->>'operationAttemptId') BETWEEN 1 AND 128 AND CASE WHEN jsonb_typeof(("execution_commands"."create_intent"->'owner')->'promptOrdinal') = 'number' THEN (("execution_commands"."create_intent"->'owner')->>'promptOrdinal')::numeric BETWEEN 0 AND 9007199254740991 AND (("execution_commands"."create_intent"->'owner')->>'promptOrdinal') ~ '^[0-9]+$' ELSE false END AND "execution_commands"."create_intent"->>'operationKey' = 'sync-resolver-create:' || (("execution_commands"."create_intent"->'owner')->>'syncAttemptId') || ':' || (("execution_commands"."create_intent"->'owner')->>'promptOrdinal')) OR (("execution_commands"."create_intent"->'owner')->>'variant' = 'flow_resume' AND ("execution_commands"."create_intent"->'owner') ?& ARRAY['variant','runSessionId','sourceIncarnationId']::text[] AND ("execution_commands"."create_intent"->'owner') - ARRAY['variant','runSessionId','sourceIncarnationId']::text[] = '{}'::jsonb AND jsonb_typeof(("execution_commands"."create_intent"->'owner')->'variant') = 'string' AND length(("execution_commands"."create_intent"->'owner')->>'variant') BETWEEN 1 AND 128 AND jsonb_typeof(("execution_commands"."create_intent"->'owner')->'runSessionId') = 'string' AND length(("execution_commands"."create_intent"->'owner')->>'runSessionId') BETWEEN 1 AND 128 AND jsonb_typeof(("execution_commands"."create_intent"->'owner')->'sourceIncarnationId') = 'string' AND length(("execution_commands"."create_intent"->'owner')->>'sourceIncarnationId') BETWEEN 1 AND 128 AND "execution_commands"."create_intent"->>'operationKey' = 'flow_resume-create:' || (("execution_commands"."create_intent"->'owner')->>'sourceIncarnationId')) OR (("execution_commands"."create_intent"->'owner')->>'variant' = 'scratch_resume' AND ("execution_commands"."create_intent"->'owner') ?& ARRAY['variant','runSessionId','sourceIncarnationId']::text[] AND ("execution_commands"."create_intent"->'owner') - ARRAY['variant','runSessionId','sourceIncarnationId']::text[] = '{}'::jsonb AND jsonb_typeof(("execution_commands"."create_intent"->'owner')->'variant') = 'string' AND length(("execution_commands"."create_intent"->'owner')->>'variant') BETWEEN 1 AND 128 AND jsonb_typeof(("execution_commands"."create_intent"->'owner')->'runSessionId') = 'string' AND length(("execution_commands"."create_intent"->'owner')->>'runSessionId') BETWEEN 1 AND 128 AND jsonb_typeof(("execution_commands"."create_intent"->'owner')->'sourceIncarnationId') = 'string' AND length(("execution_commands"."create_intent"->'owner')->>'sourceIncarnationId') BETWEEN 1 AND 128 AND "execution_commands"."create_intent"->>'operationKey' = 'scratch_resume-create:' || (("execution_commands"."create_intent"->'owner')->>'sourceIncarnationId')) OR (("execution_commands"."create_intent"->'owner')->>'variant' = 'space_discussion' AND ("execution_commands"."create_intent"->'owner') ?& ARRAY['variant','discussionId','turnId','promptOrdinal']::text[] AND ("execution_commands"."create_intent"->'owner') - ARRAY['variant','discussionId','turnId','promptOrdinal']::text[] = '{}'::jsonb AND jsonb_typeof(("execution_commands"."create_intent"->'owner')->'variant') = 'string' AND length(("execution_commands"."create_intent"->'owner')->>'variant') BETWEEN 1 AND 128 AND jsonb_typeof(("execution_commands"."create_intent"->'owner')->'discussionId') = 'string' AND length(("execution_commands"."create_intent"->'owner')->>'discussionId') BETWEEN 1 AND 128 AND jsonb_typeof(("execution_commands"."create_intent"->'owner')->'turnId') = 'string' AND length(("execution_commands"."create_intent"->'owner')->>'turnId') BETWEEN 1 AND 128 AND CASE WHEN jsonb_typeof(("execution_commands"."create_intent"->'owner')->'promptOrdinal') = 'number' THEN (("execution_commands"."create_intent"->'owner')->>'promptOrdinal')::numeric BETWEEN 0 AND 9007199254740991 AND (("execution_commands"."create_intent"->'owner')->>'promptOrdinal') ~ '^[0-9]+$' ELSE false END AND "execution_commands"."create_intent"->>'operationKey' = 'space-discussion-create:' || (("execution_commands"."create_intent"->'owner')->>'turnId') || ':' || (("execution_commands"."create_intent"->'owner')->>'promptOrdinal')))
        WHEN "execution_commands"."create_intent"->'owner'->>'variant' = 'agent' THEN
          (("execution_commands"."create_intent"->'owner') - ARRAY['variant','turnId','promptOrdinal']) = '{}'::jsonb
          AND jsonb_typeof("execution_commands"."create_intent"->'owner'->'turnId') = 'string'
          AND length("execution_commands"."create_intent"->'owner'->>'turnId') BETWEEN 1 AND 128
          AND ("execution_commands"."create_intent"->'owner'->>'promptOrdinal') ~ '^(0|[1-9][0-9]*)$'
          AND "execution_commands"."create_intent"->>'operationKey' = 'agent-create:' || ("execution_commands"."create_intent"->'owner'->>'turnId') || ':' || ("execution_commands"."create_intent"->'owner'->>'promptOrdinal')
        WHEN "execution_commands"."create_intent"->'owner'->>'variant' = 'librarian' THEN
          (("execution_commands"."create_intent"->'owner') - ARRAY['variant','turnId','promptOrdinal']) = '{}'::jsonb
          AND jsonb_typeof("execution_commands"."create_intent"->'owner'->'turnId') = 'string'
          AND length("execution_commands"."create_intent"->'owner'->>'turnId') BETWEEN 1 AND 128
          AND ("execution_commands"."create_intent"->'owner'->>'promptOrdinal') ~ '^(0|[1-9][0-9]*)$'
          AND "execution_commands"."create_intent"->>'operationKey' = 'librarian-create:' || ("execution_commands"."create_intent"->'owner'->>'turnId') || ':' || ("execution_commands"."create_intent"->'owner'->>'promptOrdinal')
        ELSE jsonb_typeof("execution_commands"."create_intent"->'owner'->'nodeAttemptId') = 'string'
        AND CASE WHEN "execution_commands"."create_intent"->'owner'->>'variant' = 'node' THEN
          (("execution_commands"."create_intent"->'owner') - ARRAY['variant','nodeAttemptId','promptOrdinal']) = '{}'::jsonb
          AND ("execution_commands"."create_intent"->'owner'->>'promptOrdinal') ~ '^(0|[1-9][0-9]*)$'
          AND "execution_commands"."create_intent"->>'operationKey' = 'flow-create:node:' || ("execution_commands"."create_intent"->'owner'->>'nodeAttemptId') || ':' || ("execution_commands"."create_intent"->'owner'->>'promptOrdinal')
        ELSE (("execution_commands"."create_intent"->'owner') - ARRAY['variant','nodeAttemptId','gateId','evaluationId']) = '{}'::jsonb
          AND jsonb_typeof("execution_commands"."create_intent"->'owner'->'gateId') = 'string'
          AND jsonb_typeof("execution_commands"."create_intent"->'owner'->'evaluationId') = 'string'
          AND "execution_commands"."create_intent"->>'operationKey' = 'flow-create:' || ("execution_commands"."create_intent"->'owner'->>'variant') || ':' || ("execution_commands"."create_intent"->'owner'->>'evaluationId') END END
        AND CASE WHEN "execution_commands"."create_intent"->'owner'->>'variant' IN ('scratch', 'package_scratch') THEN
          jsonb_typeof("execution_commands"."create_intent"->'continuation') = 'object'
          AND "execution_commands"."create_intent"->'continuation' ?& ARRAY['version','kind','sourceMessageId','payload']
          AND (("execution_commands"."create_intent"->'continuation') - ARRAY['version','kind','sourceMessageId','payload','recoveryState']) = '{}'::jsonb
          AND "execution_commands"."create_intent"->'continuation'->'version' = '1'::jsonb
          AND CASE WHEN "execution_commands"."create_intent"->'owner'->>'variant' = 'scratch' THEN "execution_commands"."create_intent"->'continuation'->>'kind' IN ('initial','recovery') ELSE "execution_commands"."create_intent"->'continuation'->>'kind' IN ('package_initial','package_recovery') END
          AND CASE WHEN "execution_commands"."create_intent"->'continuation'->>'kind' IN ('recovery','package_recovery') THEN
            jsonb_typeof("execution_commands"."create_intent"->'continuation'->'recoveryState') = 'object'
            AND "execution_commands"."create_intent"->'continuation'->'recoveryState' ?& ARRAY['status','currentStepId','resumeRequestedAt']
            AND (("execution_commands"."create_intent"->'continuation'->'recoveryState') - ARRAY['status','currentStepId','resumeRequestedAt']) = '{}'::jsonb
            AND "execution_commands"."create_intent"->'continuation'->'recoveryState'->>'status' IN ('Crashed','NeedsInputIdle')
            AND ("execution_commands"."create_intent"->'continuation'->'recoveryState'->'currentStepId' = 'null'::jsonb OR jsonb_typeof("execution_commands"."create_intent"->'continuation'->'recoveryState'->'currentStepId') = 'string')
            AND ("execution_commands"."create_intent"->'continuation'->'recoveryState'->'resumeRequestedAt' = 'null'::jsonb OR jsonb_typeof("execution_commands"."create_intent"->'continuation'->'recoveryState'->'resumeRequestedAt') = 'string')
          ELSE NOT ("execution_commands"."create_intent"->'continuation' ? 'recoveryState') END
          AND ("execution_commands"."create_intent"->'continuation'->'sourceMessageId' = 'null'::jsonb OR jsonb_typeof("execution_commands"."create_intent"->'continuation'->'sourceMessageId') = 'string' AND length("execution_commands"."create_intent"->'continuation'->>'sourceMessageId') BETWEEN 1 AND 128)
          AND ("execution_commands"."create_intent"->'continuation'->'payload' = 'null'::jsonb OR jsonb_typeof("execution_commands"."create_intent"->'continuation'->'payload') = 'object'
            AND "execution_commands"."create_intent"->'continuation'->'payload' ?& ARRAY['stepId','prompt']
            AND (("execution_commands"."create_intent"->'continuation'->'payload') - ARRAY['stepId','prompt','contentBlocks','readOnlyTurn','nodeAttemptId']) = '{}'::jsonb
            AND jsonb_typeof("execution_commands"."create_intent"->'continuation'->'payload'->'stepId') = 'string'
            AND jsonb_typeof("execution_commands"."create_intent"->'continuation'->'payload'->'prompt') = 'string'
            AND length("execution_commands"."create_intent"->'continuation'->'payload'->>'prompt') <= 1000000)
        WHEN "execution_commands"."create_intent"->'owner'->>'variant' = 'sync_resolver' THEN
          jsonb_typeof("execution_commands"."create_intent"->'continuation') = 'object'
          AND "execution_commands"."create_intent"->'continuation' ?& ARRAY['version','kind','prompt','runnerTier']
          AND (("execution_commands"."create_intent"->'continuation') - ARRAY['version','kind','prompt','runnerTier']) = '{}'::jsonb
          AND "execution_commands"."create_intent"->'continuation'->'version' = '1'::jsonb
          AND "execution_commands"."create_intent"->'continuation'->>'kind' = 'sync_resolver'
          AND jsonb_typeof("execution_commands"."create_intent"->'continuation'->'runnerTier') = 'string'
          AND length("execution_commands"."create_intent"->'continuation'->>'runnerTier') BETWEEN 1 AND 128
          AND jsonb_typeof("execution_commands"."create_intent"->'continuation'->'prompt') = 'object'
          AND "execution_commands"."create_intent"->'continuation'->'prompt' ?& ARRAY['stepId','prompt']
          AND (("execution_commands"."create_intent"->'continuation'->'prompt') - ARRAY['stepId','prompt']) = '{}'::jsonb
          AND "execution_commands"."create_intent"->'continuation'->'prompt'->>'stepId' = 'sync'
          AND jsonb_typeof("execution_commands"."create_intent"->'continuation'->'prompt'->'prompt') = 'string'
          AND length("execution_commands"."create_intent"->'continuation'->'prompt'->>'prompt') <= 1000000
        ELSE NOT ("execution_commands"."create_intent" ? 'continuation') END
        AND length("execution_commands"."create_intent"->>'operationKey') BETWEEN 1 AND 256
        AND ("execution_commands"."create_intent"->>'generation') ~ '^(0|[1-9][0-9]*)$'
        AND ("execution_commands"."create_intent"->>'generation')::numeric <= 2147483647
        AND (("execution_commands"."create_intent"->'generation' = '0'::jsonb AND "execution_commands"."create_intent"->'supersedesCommandId' = 'null'::jsonb)
          OR ("execution_commands"."create_intent"->>'generation')::numeric > 0 AND jsonb_typeof("execution_commands"."create_intent"->'supersedesCommandId') = 'string')
        AND "execution_commands"."create_intent"->>'requestSha256' = encode(sha256(convert_to("execution_commands"."create_intent"->>'requestCanonicalJson', 'UTF8')), 'hex')
        AND ("execution_commands"."create_intent"->>'requestCanonicalJson')::jsonb->'command'->>'id' = "execution_commands"."id"
        AND ("execution_commands"."create_intent"->>'requestCanonicalJson')::jsonb->'command'->>'kind' = "execution_commands"."kind"
        AND ("execution_commands"."create_intent"->>'requestCanonicalJson')::jsonb->'fence'->>'runId' = "execution_commands"."run_id"
        AND ("execution_commands"."create_intent"->>'requestCanonicalJson')::jsonb->'fence'->>'assignmentId' = "execution_commands"."execution_assignment_id"
        AND ("execution_commands"."create_intent"->>'requestCanonicalJson')::jsonb->'fence'->'assignmentEpoch' = to_jsonb("execution_commands"."assignment_epoch")
        AND CASE WHEN "execution_commands"."create_intent"->'owner'->>'variant' IN ('agent', 'librarian', 'scratch', 'package_scratch', 'gate_chat', 'sync_resolver', 'flow_resume', 'scratch_resume', 'space_discussion') THEN
          NOT (("execution_commands"."create_intent"->>'requestCanonicalJson')::jsonb->'payload' ? 'nodeAttemptId')
        ELSE ("execution_commands"."create_intent"->>'requestCanonicalJson')::jsonb->'payload'->>'nodeAttemptId' = "execution_commands"."create_intent"->'owner'->>'nodeAttemptId' END
      ) IS TRUE) NOT VALID;--> statement-breakpoint
ALTER TABLE "execution_commands" VALIDATE CONSTRAINT "execution_commands_create_intent_check";--> statement-breakpoint
ALTER TABLE "platform_acp_runners" ADD CONSTRAINT "runners_isolation_policy_ck" CHECK ("platform_acp_runners"."isolation_revision" BETWEEN 0 AND 9007199254740991 AND ("platform_acp_runners"."isolation_policy" IS NULL OR ("platform_acp_runners"."isolation_revision" > 0 AND public.valid_isolation_policy("platform_acp_runners"."isolation_policy", false)))) NOT VALID;--> statement-breakpoint
ALTER TABLE "platform_acp_runners" VALIDATE CONSTRAINT "runners_isolation_policy_ck";--> statement-breakpoint
ALTER TABLE "platform_runtime_settings" ADD CONSTRAINT "platform_isolation_policy_ck" CHECK ("platform_runtime_settings"."isolation_revision" BETWEEN 0 AND 9007199254740991 AND ("platform_runtime_settings"."isolation_policy" IS NULL OR ("platform_runtime_settings"."isolation_revision" > 0 AND public.valid_isolation_policy("platform_runtime_settings"."isolation_policy", false)))) NOT VALID;--> statement-breakpoint
ALTER TABLE "platform_runtime_settings" VALIDATE CONSTRAINT "platform_isolation_policy_ck";--> statement-breakpoint
ALTER TABLE "platform_runtime_settings" ADD CONSTRAINT "platform_isolation_state_ck" CHECK (("platform_runtime_settings"."isolation_admission_state" IN ('prepare','active','drain') AND ("platform_runtime_settings"."id" = 'singleton' OR ("platform_runtime_settings"."isolation_admission_state" = 'prepare' AND "platform_runtime_settings"."isolation_revision" = 0))) IS TRUE) NOT VALID;--> statement-breakpoint
ALTER TABLE "platform_runtime_settings" VALIDATE CONSTRAINT "platform_isolation_state_ck";--> statement-breakpoint
ALTER TABLE "project_host_operations" ADD CONSTRAINT "project_host_operations_isolation_capture_ck" CHECK (public.valid_isolation_operation_capture("project_host_operations"."isolation_capture_version", "project_host_operations"."purpose", "project_host_operations"."isolation_decision")) NOT VALID;--> statement-breakpoint
ALTER TABLE "project_host_operations" VALIDATE CONSTRAINT "project_host_operations_isolation_capture_ck";--> statement-breakpoint
ALTER TABLE "projects" ADD CONSTRAINT "projects_isolation_policy_ck" CHECK ("projects"."isolation_revision" BETWEEN 0 AND 9007199254740991 AND ("projects"."isolation_policy" IS NULL OR ("projects"."isolation_revision" > 0 AND public.valid_isolation_policy("projects"."isolation_policy", false)))) NOT VALID;--> statement-breakpoint
ALTER TABLE "projects" VALIDATE CONSTRAINT "projects_isolation_policy_ck";--> statement-breakpoint
ALTER TABLE "runs" ADD CONSTRAINT "runs_isolation_capture_ck" CHECK (public.valid_isolation_run_capture("runs"."isolation_capture_version", "runs"."task_launch_intent_id", "runs"."isolation_decisions")) NOT VALID;--> statement-breakpoint
ALTER TABLE "runs" VALIDATE CONSTRAINT "runs_isolation_capture_ck";--> statement-breakpoint
ALTER TABLE "task_launch_intents" ADD CONSTRAINT "task_launch_intents_isolation_capture_ck" CHECK (public.valid_isolation_task_settings("task_launch_intents"."isolation_capture_version", "task_launch_intents"."settings_snapshot")) NOT VALID;--> statement-breakpoint
ALTER TABLE "task_launch_intents" VALIDATE CONSTRAINT "task_launch_intents_isolation_capture_ck";--> statement-breakpoint
ALTER TABLE "task_launch_requests" ADD CONSTRAINT "task_launch_requests_isolation_capture_ck" CHECK (public.valid_isolation_launch_witness("task_launch_requests"."isolation_capture_version", "task_launch_requests"."request_witness"->'isolation')) NOT VALID;--> statement-breakpoint
ALTER TABLE "task_launch_requests" VALIDATE CONSTRAINT "task_launch_requests_isolation_capture_ck";
--> statement-breakpoint
ALTER TABLE "execution_isolation_bindings" ADD CONSTRAINT "isolation_binding_command_fk" FOREIGN KEY ("command_id","run_id","assignment_id","execution_host_id","assignment_epoch") REFERENCES "public"."execution_commands"("id","run_id","execution_assignment_id","execution_host_id","assignment_epoch") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "execution_isolation_bindings" ADD CONSTRAINT "isolation_binding_assignment_fk" FOREIGN KEY ("assignment_id","run_id","execution_host_id","assignment_epoch") REFERENCES "public"."execution_assignments"("id","run_id","execution_host_id","epoch") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "execution_isolation_bindings" ADD CONSTRAINT "isolation_binding_incarnation_fk" FOREIGN KEY ("incarnation_id","run_id","assignment_id","execution_host_id","assignment_epoch") REFERENCES "public"."run_session_incarnations"("id","run_id","execution_assignment_id","execution_host_id","assignment_epoch") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "execution_isolation_bindings" ADD CONSTRAINT "isolation_binding_operation_fk" FOREIGN KEY ("operation_id","execution_host_id","host_store_id") REFERENCES "public"."project_host_operations"("id","execution_host_id","host_store_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
-- Preserve the lazy platform singleton in prepare. Serialize its first creation
-- with legacy admissions that observed no singleton.
CREATE FUNCTION public.isolation_platform_settings() RETURNS public.platform_runtime_settings
LANGUAGE plpgsql AS $$
DECLARE
  settings public.platform_runtime_settings%ROWTYPE;
BEGIN
  SELECT * INTO settings FROM public.platform_runtime_settings WHERE id='singleton' FOR SHARE;
  IF NOT FOUND THEN
    PERFORM pg_advisory_xact_lock_shared(hashtextextended('maister.isolation.settings.singleton',0));
    SELECT * INTO settings FROM public.platform_runtime_settings WHERE id='singleton' FOR SHARE;
    IF NOT FOUND THEN
      settings.isolation_revision := 0;
      settings.isolation_admission_state := 'prepare';
    END IF;
  END IF;
  RETURN settings;
END $$;
--> statement-breakpoint
ALTER TABLE public.execution_isolation_bindings ALTER CONSTRAINT isolation_binding_assignment_fk DEFERRABLE INITIALLY DEFERRED;
--> statement-breakpoint
ALTER TABLE public.execution_isolation_bindings ALTER CONSTRAINT isolation_binding_incarnation_fk DEFERRABLE INITIALLY DEFERRED;
--> statement-breakpoint
CREATE FUNCTION public.assert_isolation_writer() RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
  IF current_setting('maister.isolation_writer', true) IS DISTINCT FROM 'v1' THEN
    RAISE EXCEPTION 'Execution isolation writer v1 is required'
      USING ERRCODE='23514', CONSTRAINT='isolation_writer_required';
  END IF;
END $$;
--> statement-breakpoint
CREATE FUNCTION public.guard_isolation_settings() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  mode text;
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF TG_TABLE_NAME = 'platform_runtime_settings' AND OLD.id = 'singleton'
       AND (OLD.isolation_revision > 0 OR OLD.isolation_admission_state <> 'prepare') THEN
      RAISE EXCEPTION 'The isolation settings singleton has a retained writer floor'
        USING ERRCODE='23514', CONSTRAINT='isolation_settings_immutable';
    END IF;
    RETURN OLD;
  END IF;

  IF TG_TABLE_NAME = 'platform_runtime_settings' THEN
    IF TG_OP='INSERT' AND NEW.id='singleton'
       AND NOT EXISTS (SELECT 1 FROM public.platform_runtime_settings WHERE id='singleton') THEN
      PERFORM pg_advisory_xact_lock(hashtextextended('maister.isolation.settings.singleton',0));
    END IF;
    mode := NEW.isolation_admission_state;
    IF TG_OP = 'UPDATE' AND OLD.isolation_admission_state IS DISTINCT FROM mode THEN
      PERFORM public.assert_isolation_writer();
      IF OLD.id <> 'singleton' OR NEW.id <> OLD.id OR mode = 'prepare'
         OR (OLD.isolation_admission_state = 'prepare' AND mode <> 'active') THEN
        RAISE EXCEPTION 'Invalid transition of the retained isolation writer floor'
          USING ERRCODE='23514', CONSTRAINT='isolation_settings_immutable';
      END IF;
    ELSIF TG_OP = 'INSERT' AND mode <> 'prepare' THEN
      RAISE EXCEPTION 'Initialize the isolation singleton in prepare'
        USING ERRCODE='23514', CONSTRAINT='isolation_settings_immutable';
    END IF;
    IF TG_OP = 'UPDATE' AND OLD.id = 'singleton' AND NEW.id <> OLD.id THEN
      RAISE EXCEPTION 'The isolation settings singleton id is immutable'
        USING ERRCODE='23514', CONSTRAINT='isolation_settings_immutable';
    END IF;
  END IF;

  IF (TG_OP = 'INSERT' AND (NEW.isolation_revision <> 0 OR NEW.isolation_policy IS NOT NULL))
     OR (TG_OP = 'UPDATE' AND ROW(OLD.isolation_revision,OLD.isolation_policy)
                             IS DISTINCT FROM ROW(NEW.isolation_revision,NEW.isolation_policy)) THEN
    PERFORM public.assert_isolation_writer();
    IF (TG_OP = 'INSERT' AND NEW.isolation_revision <> 1)
       OR (TG_OP = 'UPDATE' AND NEW.isolation_revision <> OLD.isolation_revision + 1) THEN
      RAISE EXCEPTION 'An isolation settings edit must advance exactly one revision'
        USING ERRCODE='23514', CONSTRAINT='isolation_settings_revision';
    END IF;
    IF mode IS NULL THEN
      mode := coalesce((SELECT isolation_admission_state FROM public.platform_runtime_settings WHERE id='singleton'),'prepare');
    END IF;
    IF mode = 'prepare' AND NEW.isolation_policy->'required' = 'true'::jsonb THEN
      RAISE EXCEPTION 'Requirements can be set after the isolation writer floor activates'
        USING ERRCODE='23514', CONSTRAINT='isolation_admission_disabled';
    END IF;
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER platform_isolation_settings_guard BEFORE INSERT OR UPDATE OR DELETE ON public.platform_runtime_settings
  FOR EACH ROW EXECUTE FUNCTION public.guard_isolation_settings();
--> statement-breakpoint
CREATE TRIGGER runner_isolation_settings_guard BEFORE INSERT OR UPDATE ON public.platform_acp_runners
  FOR EACH ROW EXECUTE FUNCTION public.guard_isolation_settings();
--> statement-breakpoint
CREATE TRIGGER project_isolation_settings_guard BEFORE INSERT OR UPDATE ON public.projects
  FOR EACH ROW EXECUTE FUNCTION public.guard_isolation_settings();
--> statement-breakpoint
-- Canonical capture values have bounded integers and ASCII keys. Sort keys in byte order.
CREATE FUNCTION public.isolation_json_digest(value jsonb) RETURNS text
LANGUAGE plpgsql IMMUTABLE STRICT AS $$
DECLARE
  encoded text;
BEGIN
  encoded := public.isolation_canonical_json(value);
  RETURN encode(sha256(convert_to(encoded,'UTF8')),'hex');
END $$;
--> statement-breakpoint
CREATE FUNCTION public.isolation_canonical_json(value jsonb) RETURNS text
LANGUAGE plpgsql IMMUTABLE STRICT AS $$
DECLARE
  parts text;
BEGIN
  CASE jsonb_typeof(value)
  WHEN 'object' THEN
    SELECT string_agg(to_jsonb(key)::text || ':' || public.isolation_canonical_json(item),',' ORDER BY key COLLATE "C")
      INTO parts FROM jsonb_each(value) AS entries(key,item);
    RETURN '{' || coalesce(parts,'') || '}';
  WHEN 'array' THEN
    SELECT string_agg(public.isolation_canonical_json(item),',' ORDER BY ord) INTO parts
      FROM jsonb_array_elements(value) WITH ORDINALITY AS entries(item,ord);
    RETURN '[' || coalesce(parts,'') || ']';
  ELSE RETURN value::text;
  END CASE;
END $$;
--> statement-breakpoint
CREATE FUNCTION public.assert_isolation_decision_current(value jsonb, project_scope text, is_witness boolean) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE
  settings public.platform_runtime_settings%ROWTYPE;
  project public.projects%ROWTYPE;
  runner public.platform_acp_runners%ROWTYPE;
  sources jsonb := value->'sourceRevisions';
  runner_id text := sources#>>'{runner,id}';
  required boolean;
BEGIN
  settings := public.isolation_platform_settings();
  IF project_scope IS NOT NULL THEN
    SELECT * INTO project FROM public.projects WHERE id=project_scope FOR SHARE;
    IF NOT FOUND THEN RAISE foreign_key_violation USING MESSAGE='Isolation project owner is missing'; END IF;
  END IF;
  IF runner_id IS NOT NULL THEN
    SELECT * INTO runner FROM public.platform_acp_runners WHERE id=runner_id FOR SHARE;
    IF NOT FOUND THEN RAISE foreign_key_violation USING MESSAGE='Isolation runner owner is missing'; END IF;
  END IF;
  IF sources->'platform' IS DISTINCT FROM to_jsonb(settings.isolation_revision)
     OR sources->'project' IS DISTINCT FROM
       (CASE WHEN project_scope IS NULL THEN 'null'::jsonb ELSE jsonb_build_object('id',project_scope,'revision',project.isolation_revision) END)
     OR sources->'runner' IS DISTINCT FROM
       (CASE WHEN runner_id IS NULL THEN 'null'::jsonb ELSE jsonb_build_object('id',runner_id,'revision',runner.isolation_revision) END) THEN
    RAISE EXCEPTION 'Isolation settings revisions or tenant changed before admission'
      USING ERRCODE='23514', CONSTRAINT='isolation_capture_current';
  END IF;
  required := coalesce(settings.isolation_policy->'required' = 'true'::jsonb,false)
    OR coalesce(project.isolation_policy->'required' = 'true'::jsonb,false)
    OR coalesce(runner.isolation_policy->'required' = 'true'::jsonb,false);
  IF (required OR (NOT is_witness AND value->'required' = 'true'::jsonb))
     AND settings.isolation_admission_state <> 'active' THEN
    RAISE EXCEPTION 'Required isolation admission is disabled'
      USING ERRCODE='23514', CONSTRAINT='isolation_admission_disabled';
  END IF;
  IF NOT is_witness AND ((required AND value->'required' IS DISTINCT FROM 'true'::jsonb)
     OR value->>'policyDigest' IS DISTINCT FROM public.isolation_json_digest(value->'policy')) THEN
    RAISE EXCEPTION 'Isolation decision does not preserve the policy or requirement'
      USING ERRCODE='23514', CONSTRAINT='isolation_capture_current';
  END IF;
END $$;
--> statement-breakpoint
CREATE FUNCTION public.guard_isolation_capture() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  mode text;
  capture jsonb;
  old_capture jsonb;
  owner_changed boolean := false;
  decisions jsonb;
  workspace jsonb;
  item jsonb;
  request public.task_launch_requests%ROWTYPE;
  intent public.task_launch_intents%ROWTYPE;
  witness jsonb;
  ordinal bigint;
  revised boolean := false;
BEGIN
  CASE TG_TABLE_NAME
  WHEN 'task_launch_requests' THEN
    capture := NEW.request_witness->'isolation';
    IF TG_OP = 'UPDATE' THEN
      old_capture := OLD.request_witness->'isolation';
      revised := NEW.state = 'accepted' AND OLD.state = 'pending_source';
    END IF;
  WHEN 'task_launch_intents' THEN
    capture := NEW.settings_snapshot;
    IF TG_OP = 'UPDATE' THEN old_capture := OLD.settings_snapshot; END IF;
  WHEN 'runs' THEN
    capture := NEW.isolation_decisions;
    IF TG_OP = 'UPDATE' THEN
      old_capture := OLD.isolation_decisions;
      owner_changed := NEW.company_id IS DISTINCT FROM OLD.company_id
        OR NEW.task_launch_intent_id IS DISTINCT FROM OLD.task_launch_intent_id;
    END IF;
  ELSE
    IF NEW.purpose NOT IN ('dependency_setup','mcp_probe') AND NEW.isolation_capture_version IS NULL THEN RETURN NEW; END IF;
    capture := NEW.isolation_decision;
    IF TG_OP = 'UPDATE' THEN old_capture := OLD.isolation_decision; END IF;
  END CASE;

  IF TG_OP = 'UPDATE' THEN
    IF NEW.isolation_capture_version IS DISTINCT FROM OLD.isolation_capture_version
       OR ((NEW.isolation_capture_version IS NOT NULL OR TG_TABLE_NAME = 'task_launch_requests')
          AND capture IS DISTINCT FROM old_capture)
       OR (NEW.isolation_capture_version IS NOT NULL AND (NEW.project_id IS DISTINCT FROM OLD.project_id
          OR owner_changed)) THEN
      RAISE EXCEPTION 'The admitted isolation capture is immutable'
        USING ERRCODE='23514', CONSTRAINT='isolation_capture_immutable';
    END IF;
    IF NEW.isolation_capture_version IS NOT NULL THEN PERFORM public.assert_isolation_writer(); END IF;
    IF NOT revised THEN RETURN NEW; END IF;
  END IF;

  mode := (public.isolation_platform_settings()).isolation_admission_state;
  IF mode <> 'prepare' OR NEW.isolation_capture_version IS NOT NULL THEN
    PERFORM public.assert_isolation_writer();
    IF NEW.isolation_capture_version IS DISTINCT FROM 1 THEN
      RAISE EXCEPTION 'Current admissions require a complete isolation capture'
        USING ERRCODE='23514', CONSTRAINT='isolation_capture_required';
    END IF;
  ELSE RETURN NEW;
  END IF;

  CASE TG_TABLE_NAME
  WHEN 'task_launch_requests' THEN
    IF NOT public.valid_isolation_launch_witness(NEW.isolation_capture_version,capture) THEN
      RAISE check_violation USING MESSAGE='Invalid isolation reservation witness', CONSTRAINT='task_launch_requests_isolation_capture_ck';
    END IF;
    decisions := capture->'slots';
    workspace := capture->'workspace';
  WHEN 'task_launch_intents' THEN
    IF NOT public.valid_isolation_task_settings(NEW.isolation_capture_version,capture) THEN
      RAISE check_violation USING MESSAGE='Invalid isolation intent snapshot', CONSTRAINT='task_launch_intents_isolation_capture_ck';
    END IF;
    SELECT * INTO request FROM public.task_launch_requests WHERE id=NEW.id FOR SHARE;
    witness := request.request_witness->'isolation';
    SELECT coalesce(jsonb_agg(slots.item->'isolationDecision' ORDER BY slots.position),'[]') INTO decisions
      FROM jsonb_array_elements(capture->'sessions') WITH ORDINALITY AS slots(item,position);
    workspace := capture->'isolationWorkspaceDecision';
    IF request.isolation_capture_version IS DISTINCT FROM 1 OR request.project_id IS DISTINCT FROM NEW.project_id
       OR request.task_id IS DISTINCT FROM NEW.task_id
       OR jsonb_array_length(witness->'slots') IS DISTINCT FROM jsonb_array_length(decisions) THEN
      RAISE check_violation USING MESSAGE='Task intent requires its original isolation reservation', CONSTRAINT='isolation_capture_binding';
    END IF;
    FOR item, ordinal IN SELECT * FROM jsonb_array_elements(decisions) WITH ORDINALITY LOOP
      IF (witness->'slots'->((ordinal-1)::integer)) IS DISTINCT FROM jsonb_build_object(
        'slot', item->'slot','sourceRevisions',item->'sourceRevisions','decisionDigest',public.isolation_json_digest(item)) THEN
        RAISE check_violation USING MESSAGE='Task isolation slot disagrees with its original reservation', CONSTRAINT='isolation_capture_binding';
      END IF;
    END LOOP;
    IF witness->'workspace' IS DISTINCT FROM (CASE WHEN workspace = 'null'::jsonb THEN 'null'::jsonb ELSE jsonb_build_object(
      'slot',workspace->'slot','sourceRevisions',workspace->'sourceRevisions','decisionDigest',public.isolation_json_digest(workspace)) END) THEN
      RAISE check_violation USING MESSAGE='Task workspace policy disagrees with its original reservation', CONSTRAINT='isolation_capture_binding';
    END IF;
  WHEN 'runs' THEN
    IF NOT public.valid_isolation_run_capture(NEW.isolation_capture_version,NEW.task_launch_intent_id,capture) THEN
      RAISE check_violation USING MESSAGE='Invalid Run isolation capture', CONSTRAINT='runs_isolation_capture_ck';
    END IF;
    IF NEW.task_launch_intent_id IS NOT NULL THEN
      SELECT * INTO intent FROM public.task_launch_intents WHERE id=NEW.task_launch_intent_id FOR SHARE;
      IF intent.isolation_capture_version IS DISTINCT FROM 1 OR intent.project_id IS DISTINCT FROM NEW.project_id
         OR intent.task_id IS DISTINCT FROM NEW.task_id THEN
        RAISE check_violation USING MESSAGE='Run must use its original task isolation capture', CONSTRAINT='isolation_capture_binding';
      END IF;
      IF mode = 'drain' AND (intent.settings_snapshot#>'{isolationWorkspaceDecision,required}' = 'true'
        OR EXISTS (SELECT 1 FROM jsonb_array_elements(intent.settings_snapshot->'sessions') entry
                   WHERE entry#>'{isolationDecision,required}' = 'true')) THEN
        RAISE check_violation USING MESSAGE='Required isolation admission is disabled', CONSTRAINT='isolation_admission_disabled';
      END IF;
      RETURN NEW;
    END IF;
    decisions := capture->'slots';
    workspace := capture->'workspace';
  ELSE
    IF NOT public.valid_isolation_operation_capture(NEW.isolation_capture_version,NEW.purpose,capture) THEN
      RAISE check_violation USING MESSAGE='Invalid operation isolation capture', CONSTRAINT='project_host_operations_isolation_capture_ck';
    END IF;
    PERFORM public.assert_isolation_decision_current(capture,NEW.project_id,false);
    RETURN NEW;
  END CASE;

  -- Acquire distinct runner rows in deterministic order before reading their revisions.
  PERFORM id FROM public.projects WHERE id=NEW.project_id FOR SHARE;
  PERFORM runner_row.id FROM public.platform_acp_runners runner_row
    WHERE runner_row.id IN (SELECT entry#>>'{sourceRevisions,runner,id}' FROM jsonb_array_elements(decisions) entry
      UNION SELECT workspace#>>'{sourceRevisions,runner,id}') ORDER BY runner_row.id FOR SHARE;
  FOR item IN SELECT * FROM jsonb_array_elements(decisions) LOOP
    PERFORM public.assert_isolation_decision_current(item,NEW.project_id,TG_TABLE_NAME='task_launch_requests');
  END LOOP;
  IF workspace IS DISTINCT FROM 'null'::jsonb THEN
    PERFORM public.assert_isolation_decision_current(workspace,NEW.project_id,TG_TABLE_NAME='task_launch_requests');
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER task_launch_requests_zz_isolation_capture_guard BEFORE INSERT OR UPDATE ON public.task_launch_requests
  FOR EACH ROW EXECUTE FUNCTION public.guard_isolation_capture();
--> statement-breakpoint
CREATE TRIGGER task_launch_intents_isolation_capture_guard BEFORE INSERT OR UPDATE ON public.task_launch_intents
  FOR EACH ROW EXECUTE FUNCTION public.guard_isolation_capture();
--> statement-breakpoint
CREATE TRIGGER runs_isolation_capture_guard BEFORE INSERT OR UPDATE ON public.runs
  FOR EACH ROW EXECUTE FUNCTION public.guard_isolation_capture();
--> statement-breakpoint
CREATE TRIGGER project_ops_isolation_capture_guard BEFORE INSERT OR UPDATE ON public.project_host_operations
  FOR EACH ROW EXECUTE FUNCTION public.guard_isolation_capture();
--> statement-breakpoint
CREATE FUNCTION public.isolation_run_decisions(run_key text) RETURNS jsonb
LANGUAGE sql STABLE AS $$
  SELECT CASE WHEN r.task_launch_intent_id IS NULL THEN r.isolation_decisions
         ELSE jsonb_build_object('slots',(SELECT jsonb_agg(slot->'isolationDecision')
            FROM jsonb_array_elements(i.settings_snapshot->'sessions') slot),
            'workspace',i.settings_snapshot->'isolationWorkspaceDecision') END
  FROM public.runs r LEFT JOIN public.task_launch_intents i ON i.id=r.task_launch_intent_id
  WHERE r.id=run_key AND r.isolation_capture_version=1
$$;
--> statement-breakpoint
CREATE FUNCTION public.isolation_run_slot(capture jsonb, slot_key text) RETURNS jsonb
LANGUAGE sql IMMUTABLE AS $$
  SELECT item FROM jsonb_array_elements(capture->'slots') item
  WHERE item->>'slot'=slot_key
$$;
--> statement-breakpoint
CREATE FUNCTION public.isolation_protected_slots(capture jsonb) RETURNS boolean
LANGUAGE sql IMMUTABLE AS $$
  SELECT EXISTS (SELECT 1 FROM jsonb_array_elements(capture->'slots') item WHERE item->'required'='true'::jsonb)
$$;
--> statement-breakpoint
CREATE FUNCTION public.isolation_target_is_current(binding public.execution_isolation_bindings) RETURNS boolean
LANGUAGE sql STABLE AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.execution_hosts h
    LEFT JOIN public.execution_host_enrollments e ON e.host_id=h.id
    WHERE h.id=binding.execution_host_id AND h.host_key=binding.host_key
      AND h.last_boot_id=binding.host_boot_id AND h.retired_at IS NULL
      AND ((h.kind='outbound' AND e.store_id=binding.host_store_id AND e.credential_revoked_at IS NULL)
        OR (h.kind='local_direct' AND h.capabilities#>>'{capabilityEvidence,storeId}'=binding.host_store_id
          AND h.capabilities#>>'{capabilityEvidence,bootId}'=binding.host_boot_id))
  ) AND (
    binding.command_id IS NULL OR EXISTS (
      SELECT 1 FROM public.execution_assignments a
      JOIN public.runs r ON r.id=a.run_id AND r.execution_assignment_id=a.id
      JOIN public.workspaces w ON w.run_id=r.id AND w.execution_host_id=a.execution_host_id
        AND w.execution_workspace_id=a.execution_workspace_id
      WHERE a.id=binding.assignment_id AND a.run_id=binding.run_id AND a.epoch=binding.assignment_epoch
        AND a.execution_host_id=binding.execution_host_id AND a.state='active'
        AND a.execution_workspace_id=binding.workspace_handle
        AND w.workspace_generation=binding.workspace_generation AND w.ownership_kind='host_owned'
        AND w.removed_at IS NULL
    )
  )
$$;
--> statement-breakpoint
CREATE FUNCTION public.isolation_workspace_request_digest(command public.execution_commands, host_key text) RETURNS text
LANGUAGE sql IMMUTABLE AS $$
  SELECT public.isolation_json_digest(jsonb_build_object(
    'operationId','stageCRunWorkload',
    'target',jsonb_build_object('kind','workspace','handle',command.target_session_id,'generation',command.payload->'generation'),
    'hostKey',host_key,'workspaceProtocol',1,
    'command',jsonb_build_object('id',command.id,'kind',command.kind,
      'issuedAt',to_char(command.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')),
    'owner',jsonb_build_object('kind','assignment','hostKey',host_key,'runId',command.run_id,
      'assignmentId',command.execution_assignment_id,'assignmentEpoch',command.assignment_epoch),
    'payload',command.payload
  ))
$$;
--> statement-breakpoint
CREATE FUNCTION public.guard_isolation_binding() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  command public.execution_commands%ROWTYPE;
  operation public.project_host_operations%ROWTYPE;
  decision jsonb;
  target jsonb;
  intent_owner jsonb;
  expected_owner jsonb;
  command_payload jsonb;
  receipt_retired_at timestamptz;
BEGIN
  PERFORM public.assert_isolation_writer();
  IF TG_OP = 'DELETE' THEN
    IF OLD.state <> 'retired' OR OLD.compacted_at IS NULL
       OR EXISTS (SELECT 1 FROM public.execution_commands WHERE id=OLD.command_id)
       OR EXISTS (SELECT 1 FROM public.project_host_operations WHERE id=OLD.operation_id) THEN
      RAISE check_violation USING MESSAGE='Isolation evidence still has a retained owner', CONSTRAINT='isolation_binding_immutable';
    END IF;
    RETURN OLD;
  END IF;
  IF TG_OP = 'UPDATE' THEN
    IF (to_jsonb(NEW) - ARRAY['isolation_intent','execution_id','incarnation_id','driver','applied_digest','applied_at',
         'state','hold_reason','stop_requested_at','retirement_kind','retirement_digest','physical_retired_at',
         'next_retry_at','claim_token','claim_expires_at','compacted_at'])
        IS DISTINCT FROM (to_jsonb(OLD) - ARRAY['isolation_intent','execution_id','incarnation_id','driver','applied_digest','applied_at',
         'state','hold_reason','stop_requested_at','retirement_kind','retirement_digest','physical_retired_at',
         'next_retry_at','claim_token','claim_expires_at','compacted_at'])
       OR (OLD.execution_id IS NOT NULL AND NEW.execution_id IS DISTINCT FROM OLD.execution_id)
       OR (OLD.applied_at IS NOT NULL AND ROW(NEW.incarnation_id,NEW.driver,NEW.applied_digest,NEW.applied_at)
             IS DISTINCT FROM ROW(OLD.incarnation_id,OLD.driver,OLD.applied_digest,OLD.applied_at))
       OR (OLD.stop_requested_at IS NOT NULL AND NEW.stop_requested_at IS DISTINCT FROM OLD.stop_requested_at)
       OR (OLD.state='retired' AND ROW(NEW.state,NEW.retirement_kind,NEW.retirement_digest,NEW.physical_retired_at,
              NEW.execution_id,NEW.incarnation_id,NEW.driver,NEW.applied_digest,NEW.applied_at,NEW.stop_requested_at)
             IS DISTINCT FROM ROW(OLD.state,OLD.retirement_kind,OLD.retirement_digest,OLD.physical_retired_at,
              OLD.execution_id,OLD.incarnation_id,OLD.driver,OLD.applied_digest,OLD.applied_at,OLD.stop_requested_at))
       OR (OLD.state <> 'pending' AND NEW.state = 'pending') THEN
      RAISE check_violation USING MESSAGE='Isolation identity and evidence are immutable', CONSTRAINT='isolation_binding_immutable';
    END IF;
  ELSIF NEW.state <> 'pending' OR NEW.execution_id IS NOT NULL OR NEW.stop_requested_at IS NOT NULL THEN
    RAISE check_violation USING MESSAGE='New isolation binding starts pending', CONSTRAINT='isolation_binding_immutable';
  END IF;

  IF NEW.command_id IS NOT NULL THEN
    SELECT * INTO command FROM public.execution_commands WHERE id=NEW.command_id;
    IF NOT FOUND THEN RAISE foreign_key_violation USING MESSAGE='Missing isolation command owner', CONSTRAINT='isolation_binding_command_fk'; END IF;
    receipt_retired_at := command.retired_at;
  ELSE
    SELECT * INTO operation FROM public.project_host_operations WHERE id=NEW.operation_id;
    IF NOT FOUND THEN RAISE foreign_key_violation USING MESSAGE='Missing isolation operation owner', CONSTRAINT='isolation_binding_operation_fk'; END IF;
    receipt_retired_at := operation.retired_at;
  END IF;
  IF TG_OP = 'UPDATE' AND (NEW.isolation_intent IS DISTINCT FROM OLD.isolation_intent
                         OR NEW.compacted_at IS DISTINCT FROM OLD.compacted_at) THEN
    IF OLD.compacted_at IS NOT NULL OR OLD.state <> 'retired' OR NEW.isolation_intent IS NOT NULL
       OR NEW.compacted_at IS NULL OR NEW.compacted_at IS DISTINCT FROM receipt_retired_at
       OR (NEW.command_id IS NOT NULL AND (command.create_intent IS NOT NULL OR command.request_canonical_json IS NOT NULL
           OR command.receipt_evidence IS NOT NULL)) THEN
      RAISE check_violation USING MESSAGE='Compaction requires the matching retired receipt', CONSTRAINT='isolation_binding_immutable';
    END IF;
  END IF;

  IF TG_OP = 'UPDATE' THEN
    IF OLD.applied_at IS NULL AND NEW.applied_at IS NOT NULL THEN
      IF NEW.state <> 'applied' OR NOT public.isolation_target_is_current(NEW)
         OR (NEW.operation_id IS NOT NULL AND operation.retired_at IS NOT NULL) THEN
        RAISE check_violation USING MESSAGE='Application requires a current isolation owner', CONSTRAINT='isolation_binding_address';
      END IF;
    END IF;
    RETURN NEW;
  END IF;

  target := NEW.isolation_intent->'target';
  intent_owner := NEW.isolation_intent->'owner';
  IF NOT public.isolation_target_is_current(NEW)
     OR target->>'hostKey' IS DISTINCT FROM NEW.host_key OR target->>'storeId' IS DISTINCT FROM NEW.host_store_id
     OR target->>'bootId' IS DISTINCT FROM NEW.host_boot_id OR target->>'capabilityDigest' IS DISTINCT FROM NEW.capability_digest
     OR target->'workspace' IS DISTINCT FROM (CASE WHEN NEW.workspace_handle IS NULL THEN 'null'::jsonb
         ELSE jsonb_build_object('id',NEW.workspace_handle,'generation',NEW.workspace_generation) END)
     OR NEW.isolation_intent->>'policyDigest' IS DISTINCT FROM NEW.policy_digest
     OR NEW.isolation_intent->>'authorityDigest' IS DISTINCT FROM NEW.authority_digest THEN
    RAISE check_violation USING MESSAGE='Isolation target differs from its authenticated host and command', CONSTRAINT='isolation_binding_address';
  END IF;
  IF NEW.command_id IS NOT NULL THEN
    expected_owner := jsonb_build_object('kind',NEW.owner_kind,'runId',NEW.run_id,'commandId',NEW.command_id,
      'assignmentId',NEW.assignment_id,'assignmentEpoch',NEW.assignment_epoch);
    IF NEW.owner_kind='acp_session' THEN
      expected_owner := expected_owner || jsonb_build_object('slot',NEW.slot_key);
      decision := public.isolation_run_slot(public.isolation_run_decisions(NEW.run_id),NEW.slot_key);
      command_payload := command.create_intent->'requestCanonicalJson';
      IF command.kind <> 'session.create' OR command.create_intent->'isolationIntent' IS DISTINCT FROM NEW.isolation_intent
         OR command.create_intent->'generation' IS DISTINCT FROM to_jsonb(NEW.create_generation)
         OR command.create_intent->>'requestSha256' IS DISTINCT FROM NEW.request_digest
         OR (command_payload #>> '{}')::jsonb#>>'{payload,sessionName}' IS DISTINCT FROM NEW.session_name
         OR (command_payload #>> '{}')::jsonb#>>'{payload,executionWorkspaceId}' IS DISTINCT FROM NEW.workspace_handle
         OR (command_payload #>> '{}')::jsonb#>>'{fence,hostKey}' IS DISTINCT FROM NEW.host_key
         OR (command_payload #>> '{}')::jsonb#>'{payload,isolationIntent}' IS DISTINCT FROM NEW.isolation_intent THEN
        RAISE check_violation USING MESSAGE='Protected ACP create command differs from its isolation binding', CONSTRAINT='isolation_binding_address';
      END IF;
    ELSE
      decision := public.isolation_run_decisions(NEW.run_id)->'workspace';
      IF command.kind <> 'workspace.run' OR command.target_session_id IS DISTINCT FROM NEW.workspace_handle
         OR command.payload->'generation' IS DISTINCT FROM to_jsonb(NEW.workspace_generation)
         OR command.payload->'isolationIntent' IS DISTINCT FROM NEW.isolation_intent
         OR public.isolation_workspace_request_digest(command,NEW.host_key) IS DISTINCT FROM NEW.request_digest THEN
        RAISE check_violation USING MESSAGE='Workspace command differs from its isolation binding', CONSTRAINT='isolation_binding_address';
      END IF;
    END IF;
  ELSE
    expected_owner := jsonb_build_object('kind',NEW.owner_kind,'operationId',NEW.operation_id,
      'scope',jsonb_build_object('kind','project','projectId',operation.project_id));
    decision := operation.isolation_decision;
    IF operation.project_id IS NULL OR operation.purpose IS DISTINCT FROM
         (CASE WHEN NEW.owner_kind='project_setup' THEN 'dependency_setup' ELSE 'mcp_probe' END)
       OR operation.request_digest IS DISTINCT FROM NEW.request_digest
       OR NEW.workspace_handle IS NOT NULL THEN
      RAISE check_violation USING MESSAGE='Project operation differs from its isolation binding', CONSTRAINT='isolation_binding_address';
    END IF;
  END IF;
  IF intent_owner IS DISTINCT FROM expected_owner OR decision->'required' IS DISTINCT FROM 'true'::jsonb
     OR decision->'policy' IS DISTINCT FROM NEW.isolation_intent->'policy'
     OR decision->>'policyDigest' IS DISTINCT FROM NEW.policy_digest
     OR decision#>>'{sourceRevisions,authorityDigest}' IS DISTINCT FROM NEW.authority_digest THEN
    RAISE check_violation USING MESSAGE='Isolation intent differs from the admitted decision', CONSTRAINT='isolation_binding_address';
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER execution_isolation_binding_guard BEFORE INSERT OR UPDATE OR DELETE ON public.execution_isolation_bindings
  FOR EACH ROW EXECUTE FUNCTION public.guard_isolation_binding();
--> statement-breakpoint
CREATE FUNCTION public.guard_isolation_command() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  capture jsonb;
  mode text;
  binding public.execution_isolation_bindings%ROWTYPE;
  session_bound boolean;
  present_required boolean;
BEGIN
  IF TG_OP <> 'INSERT' THEN
    SELECT * INTO binding FROM public.execution_isolation_bindings WHERE command_id=OLD.id;
    IF FOUND THEN
      PERFORM public.assert_isolation_writer();
      IF TG_OP = 'DELETE' OR NEW.retired_at IS DISTINCT FROM OLD.retired_at THEN
        IF binding.state <> 'retired' OR (TG_OP='DELETE' AND binding.compacted_at IS NULL) THEN
          RAISE check_violation USING MESSAGE='Physical isolation retirement is unresolved', CONSTRAINT='isolation_binding_retirement_required';
        END IF;
      END IF;
    END IF;
    IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  END IF;
  IF NEW.kind NOT IN ('session.create','workspace.run','session.prompt','session.input','session.steer','workspace.release') THEN RETURN NEW; END IF;
  -- Retries and completion of an old command can still settle its history.
  IF TG_OP = 'UPDATE' AND NEW.state IS NOT DISTINCT FROM OLD.state THEN RETURN NEW; END IF;
  capture := public.isolation_run_decisions(NEW.run_id);
  present_required := public.isolation_protected_slots(capture)
      OR coalesce(capture#>'{workspace,required}'='true',false);
  IF TG_OP = 'INSERT' THEN
    mode := (public.isolation_platform_settings()).isolation_admission_state;
    IF mode <> 'prepare' OR present_required OR NEW.create_intent ? 'isolationIntent' THEN
      PERFORM public.assert_isolation_writer();
    END IF;
    IF mode <> 'prepare' AND capture IS NULL AND NEW.kind IN ('session.create','workspace.run') THEN
      RAISE check_violation USING MESSAGE='Launch requires an isolation-era admission', CONSTRAINT='isolation_capture_required';
    END IF;
  END IF;
  IF NEW.kind = 'workspace.run' AND NEW.state IN ('queued','delivering') AND present_required
     AND capture#>'{workspace,required}' IS NULL THEN
    RAISE check_violation USING MESSAGE='Protected workspace command lacks an admitted workload decision', CONSTRAINT='isolation_capture_required';
  END IF;
  IF NEW.kind = 'workspace.release' AND NEW.state IN ('queued','delivering') AND EXISTS (
    SELECT 1 FROM public.execution_isolation_bindings b WHERE b.run_id=NEW.run_id AND b.state<>'retired'
  ) THEN
    RAISE check_violation USING MESSAGE='Outstanding isolation scope holds this workspace', CONSTRAINT='isolation_binding_retirement_required';
  END IF;
  IF NEW.kind IN ('session.prompt','session.input','session.steer') AND NEW.state IN ('queued','delivering') AND present_required THEN
    PERFORM public.assert_isolation_writer();
    SELECT EXISTS (SELECT 1 FROM public.run_session_incarnations i
      JOIN public.run_sessions s ON s.id=i.run_session_id
      LEFT JOIN public.execution_isolation_bindings b ON b.incarnation_id=i.id
      WHERE i.run_id=NEW.run_id AND i.execution_host_id=NEW.execution_host_id AND i.execution_assignment_id=NEW.execution_assignment_id
        AND i.assignment_epoch=NEW.assignment_epoch AND i.host_session_id=NEW.target_session_id AND i.state IN ('created','active')
        AND ((b.state='applied' AND b.stop_requested_at IS NULL)
          OR (b.id IS NULL AND public.isolation_run_slot(capture,s.session_name)->'required'='false')))
      INTO session_bound;
    IF NOT session_bound THEN
      RAISE check_violation USING MESSAGE='Prompt, input or steer needs its applied isolation scope', CONSTRAINT='isolation_binding_application_required';
    END IF;
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER execution_commands_isolation_guard BEFORE INSERT OR UPDATE OR DELETE ON public.execution_commands
  FOR EACH ROW EXECUTE FUNCTION public.guard_isolation_command();
--> statement-breakpoint
CREATE FUNCTION public.guard_isolation_operation_retirement() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  binding public.execution_isolation_bindings%ROWTYPE;
BEGIN
  SELECT * INTO binding FROM public.execution_isolation_bindings WHERE operation_id=OLD.id;
  IF FOUND THEN
    PERFORM public.assert_isolation_writer();
    IF binding.state <> 'retired' OR (TG_OP = 'DELETE' AND binding.compacted_at IS NULL) THEN
      RAISE check_violation USING MESSAGE='Physical isolation retirement is unresolved', CONSTRAINT='isolation_binding_retirement_required';
    END IF;
  END IF;
  IF TG_OP='DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER project_ops_isolation_retire_guard BEFORE UPDATE OF retired_at OR DELETE ON public.project_host_operations
  FOR EACH ROW EXECUTE FUNCTION public.guard_isolation_operation_retirement();
--> statement-breakpoint
CREATE FUNCTION public.check_isolation_owner_binding() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  capture jsonb;
  required boolean;
  session_slot text;
  effective_create_intent jsonb;
  binding public.execution_isolation_bindings%ROWTYPE;
  owner_retired_at timestamptz;
BEGIN
  IF TG_TABLE_NAME='execution_commands' THEN
    IF NEW.kind NOT IN ('session.create','workspace.run') THEN RETURN NULL; END IF;
    SELECT retired_at INTO owner_retired_at FROM public.execution_commands WHERE id=NEW.id;
    IF NOT FOUND THEN RETURN NULL; END IF;
    SELECT * INTO binding FROM public.execution_isolation_bindings WHERE command_id=NEW.id;
    capture := public.isolation_run_decisions(NEW.run_id);
    IF NEW.kind='session.create' THEN
      effective_create_intent := CASE
        WHEN TG_OP = 'UPDATE' AND NEW.retired_at IS NOT NULL THEN COALESCE(NEW.create_intent, OLD.create_intent)
        ELSE NEW.create_intent
      END;
      session_slot := (effective_create_intent->>'requestCanonicalJson')::jsonb#>>'{payload,sessionName}';
      required := (effective_create_intent ? 'isolationIntent') OR (public.isolation_protected_slots(capture)
           AND public.isolation_run_slot(capture,session_slot)->'required' IS DISTINCT FROM 'false'::jsonb);
    ELSE
      required := capture#>'{workspace,required}'='true'::jsonb;
    END IF;
  ELSE
    SELECT retired_at INTO owner_retired_at FROM public.project_host_operations WHERE id=NEW.id;
    IF NOT FOUND THEN RETURN NULL; END IF;
    SELECT * INTO binding FROM public.execution_isolation_bindings WHERE operation_id=NEW.id;
    required := NEW.isolation_decision->'required'='true'::jsonb;
  END IF;
  IF required AND binding.id IS NULL THEN
    RAISE check_violation USING MESSAGE='Protected execution owner requires its original binding', CONSTRAINT='isolation_binding_required';
  END IF;
  IF binding.id IS NOT NULL AND binding.compacted_at IS DISTINCT FROM owner_retired_at THEN
    RAISE check_violation USING MESSAGE='Isolation and owner receipt must compact together', CONSTRAINT='isolation_binding_retirement_required';
  END IF;
  RETURN NULL;
END $$;
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER isolation_command_binding_required AFTER INSERT OR UPDATE OF retired_at ON public.execution_commands
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION public.check_isolation_owner_binding();
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER isolation_operation_binding_required AFTER INSERT OR UPDATE OF retired_at ON public.project_host_operations
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION public.check_isolation_owner_binding();
--> statement-breakpoint
CREATE FUNCTION public.check_isolation_incarnation_binding() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  incarnation public.run_session_incarnations%ROWTYPE;
  capture jsonb;
  logical_name text;
  required boolean;
BEGIN
  IF TG_TABLE_NAME='execution_isolation_bindings' THEN
    IF NEW.incarnation_id IS NULL THEN RETURN NULL; END IF;
    SELECT * INTO incarnation FROM public.run_session_incarnations WHERE id=NEW.incarnation_id;
    IF NOT FOUND THEN RETURN NULL; END IF;
    SELECT session_name INTO logical_name FROM public.run_sessions WHERE id=incarnation.run_session_id;
    IF logical_name IS DISTINCT FROM NEW.session_name OR incarnation.host_boot_id IS DISTINCT FROM NEW.host_boot_id
       OR incarnation.origin <> 'native' THEN
      RAISE check_violation USING MESSAGE='Isolation incarnation differs from the applied target', CONSTRAINT='isolation_binding_application_required';
    END IF;
  ELSE
    SELECT * INTO incarnation FROM public.run_session_incarnations WHERE id=NEW.id;
    IF NOT FOUND OR incarnation.state NOT IN ('created','active','checkpointed') THEN RETURN NULL; END IF;
    capture := public.isolation_run_decisions(incarnation.run_id);
    SELECT session_name INTO logical_name FROM public.run_sessions WHERE id=incarnation.run_session_id;
    required := public.isolation_protected_slots(capture) AND public.isolation_run_slot(capture,logical_name)->'required'
       IS DISTINCT FROM 'false'::jsonb;
    IF required AND NOT EXISTS (SELECT 1 FROM public.execution_isolation_bindings
      WHERE incarnation_id=incarnation.id AND applied_at IS NOT NULL) THEN
      RAISE check_violation USING MESSAGE='Protected incarnation requires applied evidence', CONSTRAINT='isolation_binding_application_required';
    END IF;
  END IF;
  RETURN NULL;
END $$;
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER isolation_incarnation_evidence_required AFTER INSERT OR UPDATE OF state, run_session_id, host_boot_id, origin ON public.run_session_incarnations
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION public.check_isolation_incarnation_binding();
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER isolation_binding_incarnation_match AFTER INSERT OR UPDATE OF incarnation_id ON public.execution_isolation_bindings
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION public.check_isolation_incarnation_binding();

--> statement-breakpoint
CREATE FUNCTION public.guard_isolation_workspace_release() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF (TG_OP='DELETE' OR NEW.removed_at IS DISTINCT FROM OLD.removed_at) AND EXISTS (
    SELECT 1 FROM public.execution_isolation_bindings binding
    WHERE binding.execution_host_id=OLD.execution_host_id
      AND binding.workspace_handle=OLD.execution_workspace_id AND binding.state<>'retired'
  ) THEN
    RAISE check_violation USING MESSAGE='Physical isolation retirement holds this workspace', CONSTRAINT='isolation_binding_retirement_required';
  END IF;
  IF TG_OP='DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER isolation_workspace_release_guard BEFORE UPDATE OF removed_at OR DELETE ON public.workspaces
  FOR EACH ROW EXECUTE FUNCTION public.guard_isolation_workspace_release();

--> statement-breakpoint
CREATE TABLE "execution_isolation_setting_edits" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "execution_isolation_setting_edits_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"scope" text NOT NULL,
	"owner_id" text NOT NULL,
	"revision" bigint NOT NULL,
	"actor_user_id" text NOT NULL,
	"cleared" boolean NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "isolation_setting_edit_shape_ck" CHECK (
      "execution_isolation_setting_edits"."scope" IN ('platform', 'runner', 'project')
      AND ("execution_isolation_setting_edits"."scope" <> 'platform' OR "execution_isolation_setting_edits"."owner_id" = 'singleton')
      AND length("execution_isolation_setting_edits"."owner_id") BETWEEN 1 AND 256
      AND length("execution_isolation_setting_edits"."actor_user_id") BETWEEN 1 AND 256
      AND "execution_isolation_setting_edits"."revision" BETWEEN 1 AND 9007199254740991
    )
);

--> statement-breakpoint
CREATE FUNCTION public.guard_isolation_setting_edit() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP <> 'INSERT' THEN
    RAISE check_violation USING MESSAGE='Execution isolation settings audit is append-only',
      CONSTRAINT='isolation_setting_edit_immutable';
  END IF;
  PERFORM public.assert_isolation_writer();
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER isolation_setting_edit_guard BEFORE INSERT OR UPDATE OR DELETE ON public.execution_isolation_setting_edits
  FOR EACH ROW EXECUTE FUNCTION public.guard_isolation_setting_edit();
