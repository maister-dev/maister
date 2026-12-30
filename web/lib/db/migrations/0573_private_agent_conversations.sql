-- Closed storage envelopes. Native source permissions and citation matching
-- are evaluated under the current reader at projection and dispatch.
CREATE FUNCTION public.valid_agent_conversation_inputs(request jsonb, manifest jsonb)
RETURNS boolean LANGUAGE sql IMMUTABLE STRICT AS $$
 SELECT (public.isolation_object(request,
   ARRAY['version','kind','question','scope','references'],
   ARRAY['version','kind','question','scope','references'])
   AND octet_length(request::text)<=65536
   AND request->'version'='1'::jsonb AND request->>'kind' IN ('new','append','retry')
   AND jsonb_typeof(request->'question')='string' AND request->>'question' ~ '[^[:space:]]'
   AND length(request->>'question') BETWEEN 1 AND 4000
   AND jsonb_typeof(request->'scope')='object'
   AND request#>>'{scope,kind}' IN ('completed_attempt','settled_run','general','task','memory','comparison')
   AND jsonb_typeof(request->'references')='array'
   AND public.isolation_object(manifest,ARRAY['version','sources','restrictions'],ARRAY['version','sources','restrictions'])
   AND manifest->'version'='1'::jsonb AND jsonb_typeof(manifest->'sources')='array'
   AND jsonb_typeof(manifest->'restrictions')='array') IS TRUE
$$;
--> statement-breakpoint
CREATE FUNCTION public.valid_agent_conversation_answer(answer jsonb)
RETURNS boolean LANGUAGE plpgsql IMMUTABLE STRICT AS $$
DECLARE
  keys text[] := ARRAY['version','facts','rationale','interpretations','missingEvidence','suggestions','generalAdvice','clarification'];
  section text;
  item jsonb;
  entries int := 0;
BEGIN
  IF NOT public.isolation_object(answer,keys,keys) OR answer->'version'<>'1'::jsonb
     OR octet_length(answer::text)>16384 THEN RETURN false; END IF;
  FOREACH section IN ARRAY ARRAY['generalAdvice','clarification'] LOOP
    IF answer->section <> 'null'::jsonb THEN
      IF jsonb_typeof(answer->section)<>'string' OR length(answer->>section)>2000 OR answer->>section !~ '[^[:space:]]'
        THEN RETURN false; END IF;
      entries:=entries+1;
    END IF;
  END LOOP;
  FOREACH section IN ARRAY ARRAY['facts','rationale','interpretations','suggestions','missingEvidence'] LOOP
    IF jsonb_typeof(answer->section)<>'array' THEN RETURN false; END IF;
    IF jsonb_array_length(answer->section)>24 THEN RETURN false; END IF;
    FOR item IN SELECT value FROM jsonb_array_elements(answer->section) LOOP
      IF section='missingEvidence' THEN
        IF jsonb_typeof(item)<>'string' OR length(item#>>'{}') NOT BETWEEN 1 AND 512 THEN RETURN false; END IF;
      ELSE
        IF NOT public.isolation_object(item,ARRAY['text','citations'],ARRAY['text','citations'])
           OR jsonb_typeof(item->'text')<>'string' OR item->>'text' !~ '[^[:space:]]' OR length(item->>'text')>2000
           OR jsonb_typeof(item->'citations')<>'array' THEN RETURN false; END IF;
        IF jsonb_array_length(item->'citations') NOT BETWEEN 1 AND 24 THEN RETURN false; END IF;
      END IF;
      entries:=entries+1;
    END LOOP;
  END LOOP;
  RETURN entries>0;
END $$;
--> statement-breakpoint
CREATE TABLE "project_agent_conversation_turns" (
	"run_id" text PRIMARY KEY NOT NULL,
	"conversation_id" text NOT NULL,
	"ordinal" integer NOT NULL,
	"request_key" text NOT NULL,
	"request_digest" text NOT NULL,
	"prior_turn_run_id" text,
	"retry_of_turn_run_id" text,
	"request_envelope" jsonb NOT NULL,
	"context_manifest" jsonb NOT NULL,
	"answer_payload" jsonb,
	"disposition" text NOT NULL,
	"stop_requested_at" timestamp with time zone,
	"stop_reason" text,
	"queue_deadline_at" timestamp with time zone NOT NULL,
	"exec_deadline_at" timestamp with time zone,
	"settled_at" timestamp with time zone,
	"released_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "agent_turn_ordinal_uq" UNIQUE("conversation_id","ordinal"),
	CONSTRAINT "agent_turn_request_uq" UNIQUE("conversation_id","request_key"),
	CONSTRAINT "agent_turn_pair_uq" UNIQUE("run_id","conversation_id"),
	CONSTRAINT "agent_turn_disposition" CHECK ("project_agent_conversation_turns"."disposition" in ('queued', 'running', 'answered', 'invalid_answer', 'cancelled', 'queue_expired', 'exec_expired', 'failed', 'crashed', 'reconciliation_required')),
	CONSTRAINT "agent_turn_shape" CHECK ((
    length("project_agent_conversation_turns"."run_id") BETWEEN 1 AND 128 AND "project_agent_conversation_turns"."ordinal" BETWEEN 1 AND 64
    AND "project_agent_conversation_turns"."request_key" ~ '^[A-Za-z0-9_.:-]{8,128}$'
    AND "project_agent_conversation_turns"."request_digest" ~ '^[a-f0-9]{64}$'
    AND public.valid_agent_conversation_inputs("project_agent_conversation_turns"."request_envelope","project_agent_conversation_turns"."context_manifest")
    AND ("project_agent_conversation_turns"."answer_payload" IS NULL OR public.valid_agent_conversation_answer("project_agent_conversation_turns"."answer_payload"))
    AND ("project_agent_conversation_turns"."disposition"='answered')=("project_agent_conversation_turns"."answer_payload" IS NOT NULL)
    AND ("project_agent_conversation_turns"."disposition" IN ('queued','running','reconciliation_required'))=("project_agent_conversation_turns"."settled_at" IS NULL)
    AND ("project_agent_conversation_turns"."released_at" IS NULL OR "project_agent_conversation_turns"."settled_at" IS NOT NULL AND "project_agent_conversation_turns"."released_at" >= "project_agent_conversation_turns"."settled_at")
    AND ("project_agent_conversation_turns"."stop_requested_at" IS NULL)=("project_agent_conversation_turns"."stop_reason" IS NULL)
    AND ("project_agent_conversation_turns"."disposition"<>'queued' OR "project_agent_conversation_turns"."exec_deadline_at" IS NULL)
    AND ("project_agent_conversation_turns"."disposition" NOT IN ('running','answered','invalid_answer','exec_expired') OR "project_agent_conversation_turns"."exec_deadline_at" IS NOT NULL)
  ) IS TRUE)
);
--> statement-breakpoint
CREATE TABLE "project_agent_conversations" (
	"id" text PRIMARY KEY NOT NULL,
	"project_id" text NOT NULL,
	"owner_user_id" text NOT NULL,
	"source_agent_id" text NOT NULL,
	"agent_link_id" text NOT NULL,
	"creation_key" text NOT NULL,
	"creation_digest" text NOT NULL,
	"version" bigint DEFAULT 1 NOT NULL,
	"archived_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "agent_conversation_creation_uq" UNIQUE("owner_user_id","project_id","agent_link_id","creation_key"),
	CONSTRAINT "agent_conversation_shape" CHECK (
    length("project_agent_conversations"."id") BETWEEN 1 AND 128 AND "project_agent_conversations"."version" >= 1
    AND "project_agent_conversations"."creation_key" ~ '^[A-Za-z0-9_.:-]{8,128}$'
    AND "project_agent_conversations"."creation_digest" ~ '^[a-f0-9]{64}$')
);
--> statement-breakpoint
ALTER TABLE "execution_commands" DROP CONSTRAINT "execution_commands_create_intent_check";--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "agent_conversation_id" text;--> statement-breakpoint
ALTER TABLE "project_agent_conversation_turns" ADD CONSTRAINT "project_agent_conversation_turns_conversation_id_project_agent_conversations_id_fk" FOREIGN KEY ("conversation_id") REFERENCES "public"."project_agent_conversations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_agent_conversation_turns" ADD CONSTRAINT "agent_turn_prior_fk" FOREIGN KEY ("conversation_id","prior_turn_run_id") REFERENCES "public"."project_agent_conversation_turns"("conversation_id","run_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_agent_conversation_turns" ADD CONSTRAINT "agent_turn_retry_fk" FOREIGN KEY ("conversation_id","retry_of_turn_run_id") REFERENCES "public"."project_agent_conversation_turns"("conversation_id","run_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_agent_conversations" ADD CONSTRAINT "project_agent_conversations_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_agent_conversations" ADD CONSTRAINT "agent_conversation_owner_fk" FOREIGN KEY ("owner_user_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "agent_turn_open_uq" ON "project_agent_conversation_turns" USING btree ("conversation_id") WHERE "project_agent_conversation_turns"."released_at" IS NULL;--> statement-breakpoint
CREATE INDEX "agent_turn_deadline_idx" ON "project_agent_conversation_turns" USING btree ("queue_deadline_at","run_id") WHERE "project_agent_conversation_turns"."released_at" IS NULL;--> statement-breakpoint
CREATE INDEX "agent_conversation_list_idx" ON "project_agent_conversations" USING btree ("owner_user_id","project_id","source_agent_id","agent_link_id","updated_at" DESC NULLS LAST,"id" DESC NULLS LAST);--> statement-breakpoint
ALTER TABLE "runs" ADD CONSTRAINT "private_agent_run_shape" CHECK ("runs"."agent_conversation_id" IS NULL OR (
      "runs"."run_kind"='agent' AND "runs"."agent_kind"='code_delivery' AND NOT "runs"."persistent"
      AND "runs"."agent_workspace"='none' AND "runs"."flow_version"='agent' AND "runs"."flow_revision"='manual'
      AND "runs"."trigger_source"='manual' AND "runs"."project_id" IS NOT NULL AND "runs"."created_by_user_id" IS NOT NULL
      AND "runs"."source_agent_id" IS NOT NULL AND "runs"."agent_link_id" IS NOT NULL
      AND ("runs"."agent_id" IS NULL OR "runs"."agent_id"="runs"."source_agent_id")
      AND "runs"."activity_sort_at" IS NOT NULL AND "runs"."activity_timestamp_provenance"='launch'
      AND "runs"."launched_at" IS NOT NULL AND "runs"."agent_activity_snapshot" IS NOT NULL
      AND "runs"."task_id" IS NULL AND "runs"."flow_id" IS NULL AND "runs"."flow_revision_id" IS NULL
      AND "runs"."task_launch_intent_id" IS NULL AND "runs"."parent_run_id" IS NULL AND "runs"."root_run_id" IS NULL
      AND "runs"."execution_role" IS NULL AND "runs"."primary_attempt_number" IS NULL AND "runs"."execution_witness" IS NULL
      AND "runs"."result_contract" IS NULL AND "runs"."agent_event_claim_id" IS NULL AND "runs"."scheduled_launch_id" IS NULL
      AND "runs"."evaluation_batch_item_id" IS NULL AND "runs"."retry_of_run_id" IS NULL AND "runs"."local_package_id" IS NULL
      AND "runs"."delegation_snapshot" IS NULL AND "runs"."librarian_operation_id" IS NULL AND "runs"."agent_schedule_id" IS NULL
      AND "runs"."scheduled_request_snapshot" IS NULL AND "runs"."trigger_event_id" IS NULL AND "runs"."trigger_payload" IS NULL
      AND "runs"."status" IN ('Pending','Running','Done','Failed','Crashed','Abandoned')
      AND "runs"."isolation_capture_version"=1 AND "runs"."isolation_decisions"->'workspace'='null'::jsonb
      AND jsonb_array_length("runs"."isolation_decisions"->'slots')=1
      AND "runs"."isolation_decisions"#>>'{slots,0,slot}'='default'
      AND "runs"."isolation_decisions"#>'{slots,0,required}'='true'::jsonb
      AND "runs"."isolation_decisions"#>>'{slots,0,policy,workspace}'='none'
    ) IS TRUE);--> statement-breakpoint
ALTER TABLE "execution_commands" ADD CONSTRAINT "execution_commands_create_intent_check" CHECK ("execution_commands"."create_intent" IS NULL OR ("execution_commands"."kind" = 'session.create'
        AND jsonb_typeof("execution_commands"."create_intent") = 'object' AND "execution_commands"."create_intent"->'version' = '1'::jsonb
        AND jsonb_typeof("execution_commands"."create_intent"->'owner') = 'object'
        AND "execution_commands"."create_intent"->'owner'->>'variant' IN ('node', 'gate_ai', 'gate_skill', 'agent', 'librarian', 'consensus_verifier', 'consensus_synthesis', 'scratch', 'package_scratch', 'gate_chat', 'sync_resolver', 'flow_resume', 'scratch_resume', 'space_discussion', 'project_agent_conversation')
        AND ("execution_commands"."create_intent" - ARRAY['version','owner','operationKey','generation','supersedesCommandId','sessionFallback','requestCanonicalJson','requestSha256','continuation','isolationIntent']) = '{}'::jsonb
        AND jsonb_typeof("execution_commands"."create_intent"->'sessionFallback') = 'boolean'
        AND CASE WHEN "execution_commands"."create_intent"->'owner'->>'variant' IN ('consensus_verifier', 'consensus_synthesis', 'scratch', 'package_scratch', 'gate_chat', 'sync_resolver', 'flow_resume', 'scratch_resume', 'space_discussion', 'project_agent_conversation') THEN
          ((("execution_commands"."create_intent"->'owner')->>'variant' = 'consensus_verifier' AND ("execution_commands"."create_intent"->'owner') ?& ARRAY['variant','nodeAttemptId','round','verifierId','targetId','verdictId']::text[] AND ("execution_commands"."create_intent"->'owner') - ARRAY['variant','nodeAttemptId','round','verifierId','targetId','verdictId']::text[] = '{}'::jsonb AND jsonb_typeof(("execution_commands"."create_intent"->'owner')->'variant') = 'string' AND length(("execution_commands"."create_intent"->'owner')->>'variant') BETWEEN 1 AND 128 AND jsonb_typeof(("execution_commands"."create_intent"->'owner')->'nodeAttemptId') = 'string' AND length(("execution_commands"."create_intent"->'owner')->>'nodeAttemptId') BETWEEN 1 AND 128 AND CASE WHEN jsonb_typeof(("execution_commands"."create_intent"->'owner')->'round') = 'number' THEN (("execution_commands"."create_intent"->'owner')->>'round')::numeric BETWEEN 0 AND 9007199254740991 AND (("execution_commands"."create_intent"->'owner')->>'round') ~ '^[0-9]+$' ELSE false END AND jsonb_typeof(("execution_commands"."create_intent"->'owner')->'verifierId') = 'string' AND length(("execution_commands"."create_intent"->'owner')->>'verifierId') BETWEEN 1 AND 128 AND jsonb_typeof(("execution_commands"."create_intent"->'owner')->'targetId') = 'string' AND length(("execution_commands"."create_intent"->'owner')->>'targetId') BETWEEN 1 AND 128 AND jsonb_typeof(("execution_commands"."create_intent"->'owner')->'verdictId') = 'string' AND length(("execution_commands"."create_intent"->'owner')->>'verdictId') BETWEEN 1 AND 128 AND "execution_commands"."create_intent"->>'operationKey' = 'consensus-create:verifier:' || (("execution_commands"."create_intent"->'owner')->>'verdictId')) OR (("execution_commands"."create_intent"->'owner')->>'variant' = 'consensus_synthesis' AND ("execution_commands"."create_intent"->'owner') ?& ARRAY['variant','nodeAttemptId','round','synthesisId']::text[] AND ("execution_commands"."create_intent"->'owner') - ARRAY['variant','nodeAttemptId','round','synthesisId']::text[] = '{}'::jsonb AND jsonb_typeof(("execution_commands"."create_intent"->'owner')->'variant') = 'string' AND length(("execution_commands"."create_intent"->'owner')->>'variant') BETWEEN 1 AND 128 AND jsonb_typeof(("execution_commands"."create_intent"->'owner')->'nodeAttemptId') = 'string' AND length(("execution_commands"."create_intent"->'owner')->>'nodeAttemptId') BETWEEN 1 AND 128 AND CASE WHEN jsonb_typeof(("execution_commands"."create_intent"->'owner')->'round') = 'number' THEN (("execution_commands"."create_intent"->'owner')->>'round')::numeric BETWEEN 0 AND 9007199254740991 AND (("execution_commands"."create_intent"->'owner')->>'round') ~ '^[0-9]+$' ELSE false END AND jsonb_typeof(("execution_commands"."create_intent"->'owner')->'synthesisId') = 'string' AND length(("execution_commands"."create_intent"->'owner')->>'synthesisId') BETWEEN 1 AND 128 AND "execution_commands"."create_intent"->>'operationKey' = 'consensus-create:synthesis:' || (("execution_commands"."create_intent"->'owner')->>'synthesisId')) OR (("execution_commands"."create_intent"->'owner')->>'variant' = 'scratch' AND ("execution_commands"."create_intent"->'owner') ?& ARRAY['variant','scratchRunId','turnId','promptOrdinal']::text[] AND ("execution_commands"."create_intent"->'owner') - ARRAY['variant','scratchRunId','turnId','promptOrdinal']::text[] = '{}'::jsonb AND jsonb_typeof(("execution_commands"."create_intent"->'owner')->'variant') = 'string' AND length(("execution_commands"."create_intent"->'owner')->>'variant') BETWEEN 1 AND 128 AND jsonb_typeof(("execution_commands"."create_intent"->'owner')->'scratchRunId') = 'string' AND length(("execution_commands"."create_intent"->'owner')->>'scratchRunId') BETWEEN 1 AND 128 AND jsonb_typeof(("execution_commands"."create_intent"->'owner')->'turnId') = 'string' AND length(("execution_commands"."create_intent"->'owner')->>'turnId') BETWEEN 1 AND 128 AND CASE WHEN jsonb_typeof(("execution_commands"."create_intent"->'owner')->'promptOrdinal') = 'number' THEN (("execution_commands"."create_intent"->'owner')->>'promptOrdinal')::numeric BETWEEN 0 AND 9007199254740991 AND (("execution_commands"."create_intent"->'owner')->>'promptOrdinal') ~ '^[0-9]+$' ELSE false END AND "execution_commands"."create_intent"->>'operationKey' = 'scratch-create:' || (("execution_commands"."create_intent"->'owner')->>'turnId') || ':' || (("execution_commands"."create_intent"->'owner')->>'promptOrdinal')) OR (("execution_commands"."create_intent"->'owner')->>'variant' = 'package_scratch' AND ("execution_commands"."create_intent"->'owner') ?& ARRAY['variant','scratchRunId','turnId','promptOrdinal','localPackageId','postprocessActionId','lockGeneration']::text[] AND ("execution_commands"."create_intent"->'owner') - ARRAY['variant','scratchRunId','turnId','promptOrdinal','localPackageId','postprocessActionId','lockGeneration']::text[] = '{}'::jsonb AND jsonb_typeof(("execution_commands"."create_intent"->'owner')->'variant') = 'string' AND length(("execution_commands"."create_intent"->'owner')->>'variant') BETWEEN 1 AND 128 AND jsonb_typeof(("execution_commands"."create_intent"->'owner')->'scratchRunId') = 'string' AND length(("execution_commands"."create_intent"->'owner')->>'scratchRunId') BETWEEN 1 AND 128 AND jsonb_typeof(("execution_commands"."create_intent"->'owner')->'turnId') = 'string' AND length(("execution_commands"."create_intent"->'owner')->>'turnId') BETWEEN 1 AND 128 AND CASE WHEN jsonb_typeof(("execution_commands"."create_intent"->'owner')->'promptOrdinal') = 'number' THEN (("execution_commands"."create_intent"->'owner')->>'promptOrdinal')::numeric BETWEEN 0 AND 9007199254740991 AND (("execution_commands"."create_intent"->'owner')->>'promptOrdinal') ~ '^[0-9]+$' ELSE false END AND jsonb_typeof(("execution_commands"."create_intent"->'owner')->'localPackageId') = 'string' AND length(("execution_commands"."create_intent"->'owner')->>'localPackageId') BETWEEN 1 AND 128 AND jsonb_typeof(("execution_commands"."create_intent"->'owner')->'postprocessActionId') = 'string' AND length(("execution_commands"."create_intent"->'owner')->>'postprocessActionId') BETWEEN 1 AND 128 AND jsonb_typeof(("execution_commands"."create_intent"->'owner')->'lockGeneration') = 'string' AND length(("execution_commands"."create_intent"->'owner')->>'lockGeneration') BETWEEN 1 AND 128 AND "execution_commands"."create_intent"->>'operationKey' = 'package_scratch-create:' || (("execution_commands"."create_intent"->'owner')->>'turnId') || ':' || (("execution_commands"."create_intent"->'owner')->>'promptOrdinal')) OR (("execution_commands"."create_intent"->'owner')->>'variant' = 'gate_chat' AND ("execution_commands"."create_intent"->'owner') ?& ARRAY['variant','hitlRequestId','turnId','userMessageId']::text[] AND ("execution_commands"."create_intent"->'owner') - ARRAY['variant','hitlRequestId','turnId','userMessageId']::text[] = '{}'::jsonb AND jsonb_typeof(("execution_commands"."create_intent"->'owner')->'variant') = 'string' AND length(("execution_commands"."create_intent"->'owner')->>'variant') BETWEEN 1 AND 128 AND jsonb_typeof(("execution_commands"."create_intent"->'owner')->'hitlRequestId') = 'string' AND length(("execution_commands"."create_intent"->'owner')->>'hitlRequestId') BETWEEN 1 AND 128 AND jsonb_typeof(("execution_commands"."create_intent"->'owner')->'turnId') = 'string' AND length(("execution_commands"."create_intent"->'owner')->>'turnId') BETWEEN 1 AND 128 AND jsonb_typeof(("execution_commands"."create_intent"->'owner')->'userMessageId') = 'string' AND length(("execution_commands"."create_intent"->'owner')->>'userMessageId') BETWEEN 1 AND 128 AND "execution_commands"."create_intent"->>'operationKey' = 'gate-chat-create:' || (("execution_commands"."create_intent"->'owner')->>'turnId')) OR (("execution_commands"."create_intent"->'owner')->>'variant' = 'sync_resolver' AND ("execution_commands"."create_intent"->'owner') ?& ARRAY['variant','syncAttemptId','operationAttemptId','promptOrdinal']::text[] AND ("execution_commands"."create_intent"->'owner') - ARRAY['variant','syncAttemptId','operationAttemptId','promptOrdinal']::text[] = '{}'::jsonb AND jsonb_typeof(("execution_commands"."create_intent"->'owner')->'variant') = 'string' AND length(("execution_commands"."create_intent"->'owner')->>'variant') BETWEEN 1 AND 128 AND jsonb_typeof(("execution_commands"."create_intent"->'owner')->'syncAttemptId') = 'string' AND length(("execution_commands"."create_intent"->'owner')->>'syncAttemptId') BETWEEN 1 AND 128 AND jsonb_typeof(("execution_commands"."create_intent"->'owner')->'operationAttemptId') = 'string' AND length(("execution_commands"."create_intent"->'owner')->>'operationAttemptId') BETWEEN 1 AND 128 AND CASE WHEN jsonb_typeof(("execution_commands"."create_intent"->'owner')->'promptOrdinal') = 'number' THEN (("execution_commands"."create_intent"->'owner')->>'promptOrdinal')::numeric BETWEEN 0 AND 9007199254740991 AND (("execution_commands"."create_intent"->'owner')->>'promptOrdinal') ~ '^[0-9]+$' ELSE false END AND "execution_commands"."create_intent"->>'operationKey' = 'sync-resolver-create:' || (("execution_commands"."create_intent"->'owner')->>'syncAttemptId') || ':' || (("execution_commands"."create_intent"->'owner')->>'promptOrdinal')) OR (("execution_commands"."create_intent"->'owner')->>'variant' = 'flow_resume' AND ("execution_commands"."create_intent"->'owner') ?& ARRAY['variant','runSessionId','sourceIncarnationId']::text[] AND ("execution_commands"."create_intent"->'owner') - ARRAY['variant','runSessionId','sourceIncarnationId']::text[] = '{}'::jsonb AND jsonb_typeof(("execution_commands"."create_intent"->'owner')->'variant') = 'string' AND length(("execution_commands"."create_intent"->'owner')->>'variant') BETWEEN 1 AND 128 AND jsonb_typeof(("execution_commands"."create_intent"->'owner')->'runSessionId') = 'string' AND length(("execution_commands"."create_intent"->'owner')->>'runSessionId') BETWEEN 1 AND 128 AND jsonb_typeof(("execution_commands"."create_intent"->'owner')->'sourceIncarnationId') = 'string' AND length(("execution_commands"."create_intent"->'owner')->>'sourceIncarnationId') BETWEEN 1 AND 128 AND "execution_commands"."create_intent"->>'operationKey' = 'flow_resume-create:' || (("execution_commands"."create_intent"->'owner')->>'sourceIncarnationId')) OR (("execution_commands"."create_intent"->'owner')->>'variant' = 'scratch_resume' AND ("execution_commands"."create_intent"->'owner') ?& ARRAY['variant','runSessionId','sourceIncarnationId']::text[] AND ("execution_commands"."create_intent"->'owner') - ARRAY['variant','runSessionId','sourceIncarnationId']::text[] = '{}'::jsonb AND jsonb_typeof(("execution_commands"."create_intent"->'owner')->'variant') = 'string' AND length(("execution_commands"."create_intent"->'owner')->>'variant') BETWEEN 1 AND 128 AND jsonb_typeof(("execution_commands"."create_intent"->'owner')->'runSessionId') = 'string' AND length(("execution_commands"."create_intent"->'owner')->>'runSessionId') BETWEEN 1 AND 128 AND jsonb_typeof(("execution_commands"."create_intent"->'owner')->'sourceIncarnationId') = 'string' AND length(("execution_commands"."create_intent"->'owner')->>'sourceIncarnationId') BETWEEN 1 AND 128 AND "execution_commands"."create_intent"->>'operationKey' = 'scratch_resume-create:' || (("execution_commands"."create_intent"->'owner')->>'sourceIncarnationId')) OR (("execution_commands"."create_intent"->'owner')->>'variant' = 'space_discussion' AND ("execution_commands"."create_intent"->'owner') ?& ARRAY['variant','discussionId','turnId','promptOrdinal']::text[] AND ("execution_commands"."create_intent"->'owner') - ARRAY['variant','discussionId','turnId','promptOrdinal']::text[] = '{}'::jsonb AND jsonb_typeof(("execution_commands"."create_intent"->'owner')->'variant') = 'string' AND length(("execution_commands"."create_intent"->'owner')->>'variant') BETWEEN 1 AND 128 AND jsonb_typeof(("execution_commands"."create_intent"->'owner')->'discussionId') = 'string' AND length(("execution_commands"."create_intent"->'owner')->>'discussionId') BETWEEN 1 AND 128 AND jsonb_typeof(("execution_commands"."create_intent"->'owner')->'turnId') = 'string' AND length(("execution_commands"."create_intent"->'owner')->>'turnId') BETWEEN 1 AND 128 AND CASE WHEN jsonb_typeof(("execution_commands"."create_intent"->'owner')->'promptOrdinal') = 'number' THEN (("execution_commands"."create_intent"->'owner')->>'promptOrdinal')::numeric BETWEEN 0 AND 9007199254740991 AND (("execution_commands"."create_intent"->'owner')->>'promptOrdinal') ~ '^[0-9]+$' ELSE false END AND "execution_commands"."create_intent"->>'operationKey' = 'space-discussion-create:' || (("execution_commands"."create_intent"->'owner')->>'turnId') || ':' || (("execution_commands"."create_intent"->'owner')->>'promptOrdinal')) OR (("execution_commands"."create_intent"->'owner')->>'variant' = 'project_agent_conversation' AND ("execution_commands"."create_intent"->'owner') ?& ARRAY['variant','conversationId','turnRunId','promptOrdinal']::text[] AND ("execution_commands"."create_intent"->'owner') - ARRAY['variant','conversationId','turnRunId','promptOrdinal']::text[] = '{}'::jsonb AND jsonb_typeof(("execution_commands"."create_intent"->'owner')->'variant') = 'string' AND length(("execution_commands"."create_intent"->'owner')->>'variant') BETWEEN 1 AND 128 AND jsonb_typeof(("execution_commands"."create_intent"->'owner')->'conversationId') = 'string' AND length(("execution_commands"."create_intent"->'owner')->>'conversationId') BETWEEN 1 AND 128 AND jsonb_typeof(("execution_commands"."create_intent"->'owner')->'turnRunId') = 'string' AND length(("execution_commands"."create_intent"->'owner')->>'turnRunId') BETWEEN 1 AND 128 AND ("execution_commands"."create_intent"->'owner')->>'turnRunId' = "execution_commands"."run_id" AND jsonb_typeof(("execution_commands"."create_intent"->'owner')->'promptOrdinal') = 'number' AND ("execution_commands"."create_intent"->'owner')->>'promptOrdinal' = '0' AND "execution_commands"."create_intent"->>'operationKey' = 'project-agent-conversation-create:' || (("execution_commands"."create_intent"->'owner')->>'turnRunId') || ':' || (("execution_commands"."create_intent"->'owner')->>'promptOrdinal')))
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
        AND CASE WHEN "execution_commands"."create_intent"->'owner'->>'variant' IN ('agent', 'librarian', 'scratch', 'package_scratch', 'gate_chat', 'sync_resolver', 'flow_resume', 'scratch_resume', 'space_discussion', 'project_agent_conversation') THEN
          NOT (("execution_commands"."create_intent"->>'requestCanonicalJson')::jsonb->'payload' ? 'nodeAttemptId')
        ELSE ("execution_commands"."create_intent"->>'requestCanonicalJson')::jsonb->'payload'->>'nodeAttemptId' = "execution_commands"."create_intent"->'owner'->>'nodeAttemptId' END
      ) IS TRUE);
--> statement-breakpoint
ALTER TABLE project_agent_conversation_turns ADD CONSTRAINT agent_turn_run_fk
  FOREIGN KEY(run_id) REFERENCES runs(id) ON DELETE NO ACTION DEFERRABLE INITIALLY DEFERRED;
--> statement-breakpoint
ALTER TABLE runs ADD CONSTRAINT private_agent_run_turn_fk
  FOREIGN KEY(id,agent_conversation_id) REFERENCES project_agent_conversation_turns(run_id,conversation_id)
  MATCH SIMPLE ON DELETE NO ACTION DEFERRABLE INITIALLY DEFERRED;
--> statement-breakpoint
CREATE FUNCTION public.assert_project_agent_conversation_writer()
RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  IF current_setting('maister.project_agent_conversation_writer',true) IS DISTINCT FROM 'v1' THEN
    RAISE check_violation USING MESSAGE='Private conversation writer v1 required',
      CONSTRAINT='project_agent_conversation_writer_capability';
  END IF;
  PERFORM public.assert_direct_task_assignment_writer();
END $$;
--> statement-breakpoint
CREATE FUNCTION public.guard_project_agent_conversation()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM public.assert_project_agent_conversation_writer();
  IF TG_OP='DELETE' THEN RETURN OLD; END IF;
  IF TG_OP='INSERT' THEN
    PERFORM 1 FROM agent_project_links WHERE id=NEW.agent_link_id AND project_id=NEW.project_id
      AND agent_id=NEW.source_agent_id AND enabled FOR SHARE;
    IF NOT FOUND OR NEW.version<>1 OR NEW.archived_at IS NOT NULL THEN
      RAISE check_violation USING MESSAGE='A conversation needs its current attachment',
        CONSTRAINT='agent_conversation_attachment';
    END IF;
  ELSIF ROW(NEW.id,NEW.project_id,NEW.owner_user_id,NEW.source_agent_id,NEW.agent_link_id,
            NEW.creation_key,NEW.creation_digest,NEW.created_at)
        IS DISTINCT FROM
        ROW(OLD.id,OLD.project_id,OLD.owner_user_id,OLD.source_agent_id,OLD.agent_link_id,
            OLD.creation_key,OLD.creation_digest,OLD.created_at)
     OR NEW.version<OLD.version OR (NEW.archived_at IS DISTINCT FROM OLD.archived_at AND
        (NEW.version<>OLD.version+1 OR EXISTS (SELECT 1 FROM project_agent_conversation_turns
          WHERE conversation_id=OLD.id AND released_at IS NULL))) THEN
    RAISE check_violation USING MESSAGE='Conversation identity is immutable or a turn remains active',
      CONSTRAINT='agent_conversation_immutable';
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER agent_conversation_guard BEFORE INSERT OR UPDATE OR DELETE ON project_agent_conversations
  FOR EACH ROW EXECUTE FUNCTION public.guard_project_agent_conversation();
--> statement-breakpoint
CREATE FUNCTION public.guard_project_agent_turn()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  thread project_agent_conversations%ROWTYPE;
  prior project_agent_conversation_turns%ROWTYPE;
BEGIN
  PERFORM public.assert_project_agent_conversation_writer();
  IF TG_OP='DELETE' THEN RETURN OLD; END IF;
  IF TG_OP='INSERT' THEN
    SELECT * INTO thread FROM project_agent_conversations WHERE id=NEW.conversation_id FOR UPDATE;
    IF NOT FOUND OR thread.archived_at IS NOT NULL THEN
      RAISE check_violation USING MESSAGE='Conversation missing or archived', CONSTRAINT='agent_turn_inactive';
    END IF;
    SELECT * INTO prior FROM project_agent_conversation_turns
      WHERE conversation_id=NEW.conversation_id ORDER BY ordinal DESC LIMIT 1;
    IF NEW.disposition<>'queued' OR NEW.stop_requested_at IS NOT NULL
       OR NEW.ordinal<>coalesce(prior.ordinal,0)+1 OR NEW.prior_turn_run_id IS DISTINCT FROM prior.run_id
       OR (NEW.ordinal=1 AND (NEW.request_digest<>thread.creation_digest OR NEW.request_key<>thread.creation_key))
       OR NEW.request_envelope->>'kind' IS DISTINCT FROM
          (CASE WHEN NEW.ordinal=1 THEN 'new' WHEN NEW.retry_of_turn_run_id IS NULL THEN 'append' ELSE 'retry' END)
       OR (NEW.retry_of_turn_run_id IS NOT NULL AND NOT EXISTS (
          SELECT 1 FROM project_agent_conversation_turns WHERE run_id=NEW.retry_of_turn_run_id
            AND conversation_id=NEW.conversation_id AND ordinal<NEW.ordinal
            AND released_at IS NOT NULL AND disposition<>'answered' AND request_envelope-'kind'=NEW.request_envelope-'kind'))
    THEN RAISE check_violation USING MESSAGE='Invalid turn chain or request receipt',
       CONSTRAINT='agent_turn_append'; END IF;
  ELSIF ROW(NEW.run_id,NEW.conversation_id,NEW.ordinal,NEW.request_key,NEW.request_digest,NEW.prior_turn_run_id,
            NEW.retry_of_turn_run_id,NEW.request_envelope,NEW.context_manifest,NEW.queue_deadline_at,NEW.created_at)
        IS DISTINCT FROM
        ROW(OLD.run_id,OLD.conversation_id,OLD.ordinal,OLD.request_key,OLD.request_digest,OLD.prior_turn_run_id,
            OLD.retry_of_turn_run_id,OLD.request_envelope,OLD.context_manifest,OLD.queue_deadline_at,OLD.created_at)
     OR (OLD.released_at IS NOT NULL AND NEW IS DISTINCT FROM OLD)
     OR (OLD.settled_at IS NOT NULL AND (to_jsonb(OLD)-'released_at') IS DISTINCT FROM (to_jsonb(NEW)-'released_at'))
     OR (OLD.stop_requested_at IS NOT NULL AND (ROW(NEW.stop_requested_at,NEW.stop_reason)
         IS DISTINCT FROM ROW(OLD.stop_requested_at,OLD.stop_reason) OR NEW.answer_payload IS NOT NULL))
     OR (NEW.stop_requested_at IS NOT NULL AND NEW.answer_payload IS NOT NULL)
     OR (OLD.exec_deadline_at IS NOT NULL AND NEW.exec_deadline_at IS DISTINCT FROM OLD.exec_deadline_at)
     OR (OLD.disposition='queued' AND NEW.disposition NOT IN ('queued','running','cancelled','queue_expired'))
     OR (OLD.disposition IN ('running','reconciliation_required') AND NEW.disposition IN ('queued','queue_expired'))
     OR (OLD.disposition='reconciliation_required' AND NEW.disposition='running')
    THEN RAISE check_violation USING MESSAGE='Invalid private turn transition',
      CONSTRAINT='agent_turn_immutable'; END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER agent_turn_guard BEFORE INSERT OR UPDATE OR DELETE ON project_agent_conversation_turns
  FOR EACH ROW EXECUTE FUNCTION public.guard_project_agent_turn();
--> statement-breakpoint
CREATE FUNCTION public.guard_project_agent_run()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='DELETE' THEN
    IF OLD.agent_conversation_id IS NOT NULL THEN
      PERFORM public.assert_project_agent_conversation_writer();
      IF EXISTS (
        SELECT 1 FROM execution_isolation_bindings b
        LEFT JOIN execution_commands c ON c.id=b.command_id
        WHERE b.run_id=OLD.id AND (b.state<>'retired' OR b.compacted_at IS NULL OR b.compacted_at IS DISTINCT FROM c.retired_at)
      ) THEN RAISE check_violation USING MESSAGE='Private isolation receipt remains protected',
        CONSTRAINT='agent_run_isolation_protected'; END IF;
    END IF;
    RETURN OLD;
  END IF;
  IF TG_OP='UPDATE' AND NEW.agent_conversation_id IS DISTINCT FROM OLD.agent_conversation_id THEN
    RAISE check_violation USING MESSAGE='A Run cannot change conversation ownership',
      CONSTRAINT='agent_run_marker_immutable';
  END IF;
  IF NEW.agent_conversation_id IS NULL THEN RETURN NEW; END IF;
  PERFORM public.assert_project_agent_conversation_writer();
  IF TG_OP='INSERT' THEN
    IF NEW.agent_id IS DISTINCT FROM NEW.source_agent_id OR NEW.status<>'Pending'
       OR (public.isolation_platform_settings()).isolation_admission_state IS DISTINCT FROM 'active'
    THEN RAISE check_violation USING MESSAGE='Invalid private Run admission', CONSTRAINT='agent_run_admission'; END IF;
    PERFORM 1 FROM agent_project_links l WHERE l.id=NEW.agent_link_id AND l.project_id=NEW.project_id
      AND l.agent_id=NEW.source_agent_id AND l.enabled FOR SHARE;
    IF NOT FOUND THEN RAISE check_violation USING MESSAGE='Inactive private attachment',
      CONSTRAINT='agent_run_attachment'; END IF;
  ELSIF ROW(NEW.id,NEW.created_by_user_id,NEW.agent_link_id,NEW.project_id,NEW.source_agent_id,
            NEW.launched_at,NEW.agent_activity_snapshot,NEW.project_agent_profile,NEW.agent_config)
      IS DISTINCT FROM ROW(OLD.id,OLD.created_by_user_id,OLD.agent_link_id,OLD.project_id,OLD.source_agent_id,
            OLD.launched_at,OLD.agent_activity_snapshot,OLD.project_agent_profile,OLD.agent_config)
    OR (NEW.agent_id IS DISTINCT FROM OLD.agent_id AND (NEW.agent_id IS NOT NULL
        OR EXISTS (SELECT 1 FROM agents WHERE id=OLD.agent_id)))
  THEN RAISE check_violation USING MESSAGE='Private Run identity is immutable',
    CONSTRAINT='agent_run_binding_immutable'; END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER runs_private_agent_guard BEFORE INSERT OR UPDATE OR DELETE ON runs
  FOR EACH ROW EXECUTE FUNCTION public.guard_project_agent_run();
--> statement-breakpoint
CREATE FUNCTION public.check_project_agent_pair()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  old_run text;
  new_run text;
  target text;
  owner runs%ROWTYPE;
  slot run_sessions%ROWTYPE;
BEGIN
  IF TG_TABLE_NAME='runs' THEN
    IF TG_OP<>'INSERT' AND OLD.agent_conversation_id IS NOT NULL THEN old_run:=OLD.id; END IF;
    IF TG_OP<>'DELETE' AND NEW.agent_conversation_id IS NOT NULL THEN new_run:=NEW.id; END IF;
  ELSE
    IF TG_OP<>'INSERT' THEN old_run:=OLD.run_id; END IF;
    IF TG_OP<>'DELETE' THEN new_run:=NEW.run_id; END IF;
  END IF;
  FOR target IN SELECT DISTINCT x FROM unnest(ARRAY[old_run,new_run]) x WHERE x IS NOT NULL LOOP
    SELECT * INTO owner FROM runs WHERE id=target;
    IF NOT FOUND THEN CONTINUE; END IF;
    IF owner.agent_conversation_id IS NULL THEN
      IF TG_TABLE_NAME='project_agent_conversation_turns'
         AND EXISTS (SELECT 1 FROM project_agent_conversation_turns WHERE run_id=target)
      THEN RAISE check_violation USING MESSAGE='Unmarked Run cannot own a private turn',
        CONSTRAINT='agent_turn_private_run'; END IF;
      CONTINUE;
    END IF;
    PERFORM public.assert_project_agent_conversation_writer();
    IF NOT EXISTS (
      SELECT 1 FROM project_agent_conversation_turns t
      JOIN project_agent_conversations h ON h.id=t.conversation_id
      WHERE t.run_id=target AND h.id=owner.agent_conversation_id
        AND h.owner_user_id=owner.created_by_user_id AND h.project_id=owner.project_id
        AND h.source_agent_id=owner.source_agent_id AND h.agent_link_id=owner.agent_link_id
    ) THEN RAISE check_violation USING MESSAGE='Inconsistent private ownership', CONSTRAINT='agent_turn_owner'; END IF;
    IF TG_TABLE_NAME='run_sessions' AND TG_OP<>'INSERT' THEN
      IF TG_OP='DELETE' OR ROW(OLD.run_id,OLD.id,OLD.session_name,OLD.runner_snapshot,OLD.capability_agent,
            OLD.runner_resolution_tier)
          IS DISTINCT FROM ROW(NEW.run_id,NEW.id,NEW.session_name,NEW.runner_snapshot,NEW.capability_agent,
            NEW.runner_resolution_tier)
         OR (OLD.runner_id IS DISTINCT FROM NEW.runner_id AND (NEW.runner_id IS NOT NULL
              OR EXISTS (SELECT 1 FROM platform_acp_runners WHERE id=OLD.runner_id)))
      THEN RAISE check_violation USING MESSAGE='The original private session must survive',
        CONSTRAINT='agent_session_immutable'; END IF;
    END IF;
    SELECT * INTO slot FROM run_sessions WHERE run_id=target AND session_name='default';
    IF NOT FOUND OR slot.runner_snapshot->>'id' IS NULL
       OR slot.runner_snapshot->>'id' IS DISTINCT FROM owner.isolation_decisions#>>'{slots,0,runnerId}'
       OR (slot.runner_id IS NOT NULL AND slot.runner_id IS DISTINCT FROM slot.runner_snapshot->>'id')
       OR (slot.runner_id IS NULL AND EXISTS (SELECT 1 FROM platform_acp_runners WHERE id=slot.runner_snapshot->>'id'))
       OR slot.capability_agent IS DISTINCT FROM slot.runner_snapshot->>'capabilityAgent'
       OR EXISTS (SELECT 1 FROM run_sessions WHERE run_id=target AND session_name<>'default')
    THEN RAISE check_violation USING MESSAGE='A private turn requires one matching default session',
      CONSTRAINT='agent_turn_session'; END IF;
  END LOOP;
  RETURN NULL;
END $$;
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER zz_private_run_pair AFTER INSERT OR UPDATE OR DELETE ON runs
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION public.check_project_agent_pair();
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER zz_private_turn_pair AFTER INSERT OR UPDATE OR DELETE ON project_agent_conversation_turns
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION public.check_project_agent_pair();
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER zz_private_session_pair AFTER INSERT OR UPDATE OR DELETE ON run_sessions
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION public.check_project_agent_pair();
--> statement-breakpoint
CREATE FUNCTION public.guard_private_agent_command()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  thread text;
  owner jsonb := NEW.create_intent->'owner';
BEGIN
  SELECT agent_conversation_id INTO thread FROM runs WHERE id=NEW.run_id;
  IF thread IS NULL AND owner->>'variant' IS DISTINCT FROM 'project_agent_conversation' THEN RETURN NEW; END IF;
  PERFORM public.assert_project_agent_conversation_writer();
  IF thread IS NULL OR NEW.kind='session.create' AND (
    owner->>'variant' IS DISTINCT FROM 'project_agent_conversation'
    OR owner->>'conversationId' IS DISTINCT FROM thread
    OR owner->>'turnRunId' IS DISTINCT FROM NEW.run_id
    OR owner->'promptOrdinal' IS DISTINCT FROM '0'::jsonb
    OR NEW.create_intent->'sessionFallback' IS DISTINCT FROM 'false'::jsonb
    OR NEW.create_intent->>'operationKey' IS DISTINCT FROM ('project-agent-conversation-create:' || NEW.run_id || ':0')
  ) THEN RAISE check_violation USING MESSAGE='Invalid private create receipt', CONSTRAINT='agent_command_owner'; END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER private_agent_command_owner BEFORE INSERT ON execution_commands
  FOR EACH ROW WHEN (NEW.kind='session.create') EXECUTE FUNCTION public.guard_private_agent_command();
