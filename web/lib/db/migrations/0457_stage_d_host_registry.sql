-- Same scheduler advisory lock as takeSchedulerLock(). Acquire before DDL
-- takes a relation lock a scheduler transaction may already need.
SELECT pg_advisory_xact_lock(1835100531);
--> statement-breakpoint
CREATE TABLE "execution_host_credentials" (
	"id" text PRIMARY KEY NOT NULL,
	"host_id" text NOT NULL,
	"generation" bigint NOT NULL,
	"public_key" text NOT NULL,
	"key_fingerprint" text NOT NULL,
	"rotation_attempt" text,
	"state" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone,
	"revoked_at" timestamp with time zone,
	CONSTRAINT "execution_host_credentials_key_fingerprint_unique" UNIQUE("key_fingerprint"),
	CONSTRAINT "execution_host_credentials_generation_uq" UNIQUE("host_id","generation"),
	CONSTRAINT "execution_host_credentials_rotation_uq" UNIQUE("host_id","rotation_attempt"),
	CONSTRAINT "execution_host_credentials_shape_ck" CHECK ((
      "execution_host_credentials"."generation" > 0 AND "execution_host_credentials"."key_fingerprint" ~ '^[a-f0-9]{64}$'
      AND char_length("execution_host_credentials"."public_key") BETWEEN 1 AND 256
      AND (("execution_host_credentials"."state" = 'active' AND "execution_host_credentials"."revoked_at" IS NULL)
        OR ("execution_host_credentials"."state" = 'pending' AND "execution_host_credentials"."expires_at" > "execution_host_credentials"."created_at" AND "execution_host_credentials"."rotation_attempt" IS NOT NULL AND "execution_host_credentials"."revoked_at" IS NULL)
        OR ("execution_host_credentials"."state" = 'revoked' AND "execution_host_credentials"."revoked_at" IS NOT NULL))
    ) IS TRUE)
);
--> statement-breakpoint
CREATE TABLE "execution_host_delivery" (
	"host_id" text PRIMARY KEY NOT NULL,
	"generation" bigint NOT NULL,
	"credential_generation" bigint NOT NULL,
	"session_id" text NOT NULL,
	"boot_id" text NOT NULL,
	"gateway_id" text NOT NULL,
	"mode" text NOT NULL,
	"attempt_id" text NOT NULL,
	"attempt_digest" text NOT NULL,
	"successor_public_key" text NOT NULL,
	"attachment_id" text,
	"poll_nonce" text,
	"expires_at" timestamp with time zone NOT NULL,
	"last_contact_at" timestamp with time zone NOT NULL,
	"closed_at" timestamp with time zone,
	CONSTRAINT "execution_host_delivery_session_id_unique" UNIQUE("session_id"),
	CONSTRAINT "execution_host_delivery_shape_ck" CHECK ((
      "execution_host_delivery"."generation" > 0 AND "execution_host_delivery"."attempt_digest" ~ '^[a-f0-9]{64}$'
      AND "execution_host_delivery"."expires_at" > "execution_host_delivery"."last_contact_at"
      AND (("execution_host_delivery"."mode" = 'wss' AND "execution_host_delivery"."attachment_id" IS NOT NULL AND "execution_host_delivery"."poll_nonce" IS NULL)
        OR ("execution_host_delivery"."mode" = 'httpsPoll' AND "execution_host_delivery"."attachment_id" IS NULL))
    ) IS TRUE)
);
--> statement-breakpoint
CREATE TABLE "execution_host_enrollments" (
	"host_id" text PRIMARY KEY NOT NULL,
	"instance_id" text NOT NULL,
	"owner_user_id" text,
	"store_id" text NOT NULL,
	"credential_revoked_at" timestamp with time zone,
	"drain_requested_at" timestamp with time zone,
	"slot_ceiling" integer,
	"revision" bigint DEFAULT 1 NOT NULL,
	"enrolled_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "execution_host_enrollments_instance_store_uq" UNIQUE("instance_id","store_id"),
	CONSTRAINT "execution_host_enrollments_revision_ck" CHECK ("execution_host_enrollments"."revision" > 0),
	CONSTRAINT "execution_host_enrollments_slots_ck" CHECK ("execution_host_enrollments"."slot_ceiling" BETWEEN 0 AND 1024)
);
--> statement-breakpoint
CREATE TABLE "execution_host_invitations" (
	"id" text PRIMARY KEY NOT NULL,
	"instance_id" text NOT NULL,
	"issued_by_user_id" text NOT NULL,
	"owner_user_id" text,
	"label" text NOT NULL,
	"secret_digest" text NOT NULL,
	"issued_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"revoked_at" timestamp with time zone,
	"consumed_at" timestamp with time zone,
	"redeemed_host_id" text,
	"redeemed_credential_id" text,
	"attempt_id" text,
	CONSTRAINT "execution_host_invitations_secret_digest_unique" UNIQUE("secret_digest"),
	CONSTRAINT "execution_host_invitations_redeemed_host_id_unique" UNIQUE("redeemed_host_id"),
	CONSTRAINT "execution_host_invitations_redeemed_credential_id_unique" UNIQUE("redeemed_credential_id"),
	CONSTRAINT "execution_host_invitations_shape_ck" CHECK ((
      "execution_host_invitations"."secret_digest" ~ '^[a-f0-9]{64}$' AND char_length("execution_host_invitations"."label") BETWEEN 1 AND 128
      AND "execution_host_invitations"."expires_at" > "execution_host_invitations"."issued_at"
      AND (("execution_host_invitations"."consumed_at" IS NULL AND "execution_host_invitations"."redeemed_host_id" IS NULL AND "execution_host_invitations"."redeemed_credential_id" IS NULL AND "execution_host_invitations"."attempt_id" IS NULL)
        OR ("execution_host_invitations"."consumed_at" < "execution_host_invitations"."expires_at" AND "execution_host_invitations"."redeemed_host_id" IS NOT NULL AND "execution_host_invitations"."redeemed_credential_id" IS NOT NULL AND "execution_host_invitations"."attempt_id" IS NOT NULL AND "execution_host_invitations"."revoked_at" IS NULL))
    ) IS TRUE)
);
--> statement-breakpoint
CREATE TABLE "execution_host_observations" (
	"host_id" text PRIMARY KEY NOT NULL,
	"observation_id" text NOT NULL,
	"observed_at" timestamp with time zone NOT NULL,
	"boot_id" text,
	"descriptor" jsonb NOT NULL,
	"owner_slots" integer,
	CONSTRAINT "execution_host_observations_limits_ck" CHECK (
      jsonb_typeof("execution_host_observations"."descriptor") = 'object' AND octet_length("execution_host_observations"."descriptor"::text) <= 32768
      AND ("execution_host_observations"."owner_slots" IS NULL OR "execution_host_observations"."owner_slots" BETWEEN 0 AND 1024)
    )
);
--> statement-breakpoint
CREATE TABLE "execution_host_project_grants" (
	"host_id" text NOT NULL,
	"project_id" text NOT NULL,
	"revision" bigint NOT NULL,
	"offer_revision" bigint,
	"approved_by_user_id" text NOT NULL,
	"approved_at" timestamp with time zone DEFAULT now() NOT NULL,
	"repository_id" text NOT NULL,
	"source_revision" text NOT NULL,
	"binding_digest" text NOT NULL,
	"applied_at" timestamp with time zone,
	"revoked_at" timestamp with time zone,
	CONSTRAINT "execution_host_project_grants_host_id_project_id_revision_pk" PRIMARY KEY("host_id","project_id","revision"),
	CONSTRAINT "execution_host_project_grants_shape_ck" CHECK ("execution_host_project_grants"."revision" > 0 AND "execution_host_project_grants"."binding_digest" ~ '^[a-f0-9]{64}$')
);
--> statement-breakpoint
CREATE TABLE "execution_host_project_offers" (
	"host_id" text NOT NULL,
	"project_id" text NOT NULL,
	"revision" bigint NOT NULL,
	"offered_at" timestamp with time zone NOT NULL,
	"withdrawn_at" timestamp with time zone,
	CONSTRAINT "execution_host_project_offers_host_id_project_id_revision_pk" PRIMARY KEY("host_id","project_id","revision"),
	CONSTRAINT "execution_host_project_offers_revision_ck" CHECK ("execution_host_project_offers"."revision" > 0)
);
--> statement-breakpoint
CREATE TABLE "execution_host_project_readiness" (
	"host_id" text NOT NULL,
	"project_id" text NOT NULL,
	"grant_revision" bigint NOT NULL,
	"runner_id" text NOT NULL,
	"runner_revision" text NOT NULL,
	"observation_id" text NOT NULL,
	"effective_profile_digest" text NOT NULL,
	"reason" text,
	"checked_at" timestamp with time zone NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	CONSTRAINT "execution_host_project_readiness_host_id_project_id_grant_revision_runner_id_pk" PRIMARY KEY("host_id","project_id","grant_revision","runner_id"),
	CONSTRAINT "execution_host_project_readiness_evidence_ck" CHECK ("execution_host_project_readiness"."expires_at" > "execution_host_project_readiness"."checked_at" AND "execution_host_project_readiness"."effective_profile_digest" ~ '^[a-f0-9]{64}$')
);
--> statement-breakpoint
CREATE TABLE "task_launch_host_reservations" (
	"intent_id" text PRIMARY KEY NOT NULL,
	"run_id" text NOT NULL,
	"host_id" text NOT NULL,
	"assignment_id" text,
	"pool" text NOT NULL,
	"state" text NOT NULL,
	"witness" jsonb NOT NULL,
	"reserved_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "task_launch_host_reservations_run_id_unique" UNIQUE("run_id"),
	CONSTRAINT "task_launch_host_reservations_assignment_id_unique" UNIQUE("assignment_id"),
	CONSTRAINT "task_launch_host_reservations_shape_ck" CHECK ("task_launch_host_reservations"."pool" IN ('flow','agent') AND
      (("task_launch_host_reservations"."state" = 'provisional' AND "task_launch_host_reservations"."assignment_id" IS NULL) OR
       ("task_launch_host_reservations"."state" = 'transferred' AND "task_launch_host_reservations"."assignment_id" IS NOT NULL) OR "task_launch_host_reservations"."state" = 'released'))
);
--> statement-breakpoint
CREATE TABLE "task_launch_requests" (
	"id" text PRIMARY KEY NOT NULL,
	"project_id" text NOT NULL,
	"task_id" text NOT NULL,
	"principal_kind" text NOT NULL,
	"principal_id" text NOT NULL,
	"operation" text NOT NULL,
	"request_key" text NOT NULL,
	"payload_digest" text NOT NULL,
	"state" text NOT NULL,
	"reservation_lane" text NOT NULL,
	"state_version" bigint NOT NULL,
	"policy_version" integer NOT NULL,
	"policy_kind" text,
	"policy_host_id" text,
	"requested_at" timestamp with time zone NOT NULL,
	"source_deadline" timestamp with time zone,
	"request_witness" jsonb,
	CONSTRAINT "task_launch_requests_key_uq" UNIQUE("principal_kind","principal_id","project_id","operation","request_key"),
	CONSTRAINT "task_launch_requests_policy_ck" CHECK ((
      "task_launch_requests"."state_version" > 0 AND "task_launch_requests"."payload_digest" ~ '^[a-f0-9]{64}$'
      AND "task_launch_requests"."state" IN ('pending_source','accepted','held','cancelled','expired','replaced')
      AND "task_launch_requests"."reservation_lane" IN ('ordinary','concurrent')
      AND (("task_launch_requests"."policy_version" = 1 AND "task_launch_requests"."policy_kind" IS NULL AND "task_launch_requests"."policy_host_id" IS NULL AND "task_launch_requests"."state" = 'accepted')
        OR ("task_launch_requests"."policy_version" = 2 AND "task_launch_requests"."request_witness" IS NOT NULL
          AND (("task_launch_requests"."policy_kind" = 'anyEligible' AND "task_launch_requests"."policy_host_id" IS NULL)
            OR ("task_launch_requests"."policy_kind" = 'pinned' AND "task_launch_requests"."policy_host_id" IS NOT NULL))))
      AND ("task_launch_requests"."state" <> 'pending_source' OR "task_launch_requests"."source_deadline" > "task_launch_requests"."requested_at")
    ) IS TRUE)
);
--> statement-breakpoint
ALTER TABLE "execution_hosts" DROP CONSTRAINT "execution_hosts_kind_check";--> statement-breakpoint
ALTER TABLE "execution_host_credentials" ADD CONSTRAINT "execution_host_credentials_host_id_execution_host_enrollments_host_id_fk" FOREIGN KEY ("host_id") REFERENCES "public"."execution_host_enrollments"("host_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "execution_host_delivery" ADD CONSTRAINT "execution_host_delivery_host_id_execution_host_enrollments_host_id_fk" FOREIGN KEY ("host_id") REFERENCES "public"."execution_host_enrollments"("host_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "execution_host_delivery" ADD CONSTRAINT "execution_host_delivery_credential_fk" FOREIGN KEY ("host_id","credential_generation") REFERENCES "public"."execution_host_credentials"("host_id","generation") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "execution_host_enrollments" ADD CONSTRAINT "execution_host_enrollments_host_id_execution_hosts_id_fk" FOREIGN KEY ("host_id") REFERENCES "public"."execution_hosts"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "execution_host_enrollments" ADD CONSTRAINT "execution_host_enrollments_owner_user_id_users_id_fk" FOREIGN KEY ("owner_user_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "execution_host_invitations" ADD CONSTRAINT "execution_host_invitations_issued_by_user_id_users_id_fk" FOREIGN KEY ("issued_by_user_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "execution_host_invitations" ADD CONSTRAINT "execution_host_invitations_owner_user_id_users_id_fk" FOREIGN KEY ("owner_user_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "execution_host_invitations" ADD CONSTRAINT "execution_host_invitations_redeemed_host_id_execution_host_enrollments_host_id_fk" FOREIGN KEY ("redeemed_host_id") REFERENCES "public"."execution_host_enrollments"("host_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "execution_host_invitations" ADD CONSTRAINT "execution_host_invitations_redeemed_credential_id_execution_host_credentials_id_fk" FOREIGN KEY ("redeemed_credential_id") REFERENCES "public"."execution_host_credentials"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "execution_host_observations" ADD CONSTRAINT "execution_host_observations_host_id_execution_hosts_id_fk" FOREIGN KEY ("host_id") REFERENCES "public"."execution_hosts"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "execution_host_project_grants" ADD CONSTRAINT "execution_host_project_grants_host_id_execution_host_enrollments_host_id_fk" FOREIGN KEY ("host_id") REFERENCES "public"."execution_host_enrollments"("host_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "execution_host_project_grants" ADD CONSTRAINT "execution_host_project_grants_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "execution_host_project_grants" ADD CONSTRAINT "execution_host_project_grants_approved_by_user_id_users_id_fk" FOREIGN KEY ("approved_by_user_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "execution_host_project_grants" ADD CONSTRAINT "execution_host_project_grants_offer_fk" FOREIGN KEY ("host_id","project_id","offer_revision") REFERENCES "public"."execution_host_project_offers"("host_id","project_id","revision") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "execution_host_project_offers" ADD CONSTRAINT "execution_host_project_offers_host_id_execution_host_enrollments_host_id_fk" FOREIGN KEY ("host_id") REFERENCES "public"."execution_host_enrollments"("host_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "execution_host_project_offers" ADD CONSTRAINT "execution_host_project_offers_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "execution_host_project_readiness" ADD CONSTRAINT "execution_host_project_readiness_grant_fk" FOREIGN KEY ("host_id","project_id","grant_revision") REFERENCES "public"."execution_host_project_grants"("host_id","project_id","revision") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "task_launch_host_reservations" ADD CONSTRAINT "task_launch_host_reservations_intent_id_task_launch_intents_id_fk" FOREIGN KEY ("intent_id") REFERENCES "public"."task_launch_intents"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "task_launch_host_reservations" ADD CONSTRAINT "task_launch_host_reservations_host_id_execution_hosts_id_fk" FOREIGN KEY ("host_id") REFERENCES "public"."execution_hosts"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "task_launch_host_reservations" ADD CONSTRAINT "task_launch_host_reservations_assignment_fk" FOREIGN KEY ("assignment_id","run_id","host_id") REFERENCES "public"."execution_assignments"("id","run_id","execution_host_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "task_launch_requests" ADD CONSTRAINT "task_launch_requests_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "task_launch_requests" ADD CONSTRAINT "task_launch_requests_task_id_tasks_id_fk" FOREIGN KEY ("task_id") REFERENCES "public"."tasks"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "task_launch_requests" ADD CONSTRAINT "task_launch_requests_policy_host_id_execution_hosts_id_fk" FOREIGN KEY ("policy_host_id") REFERENCES "public"."execution_hosts"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "execution_host_credentials_live_state_uq" ON "execution_host_credentials" USING btree ("host_id","state") WHERE "execution_host_credentials"."state" IN ('pending', 'active');--> statement-breakpoint
CREATE INDEX "execution_host_delivery_expiry_idx" ON "execution_host_delivery" USING btree ("expires_at") WHERE "execution_host_delivery"."closed_at" IS NULL;--> statement-breakpoint
CREATE INDEX "execution_host_invitations_expiry_idx" ON "execution_host_invitations" USING btree ("expires_at") WHERE "execution_host_invitations"."consumed_at" IS NULL AND "execution_host_invitations"."revoked_at" IS NULL;--> statement-breakpoint
CREATE INDEX "execution_host_observations_time_idx" ON "execution_host_observations" USING btree ("observed_at","host_id");--> statement-breakpoint
CREATE UNIQUE INDEX "execution_host_project_grants_current_uq" ON "execution_host_project_grants" USING btree ("project_id","host_id") WHERE "execution_host_project_grants"."revoked_at" IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "execution_host_project_offers_current_uq" ON "execution_host_project_offers" USING btree ("host_id","project_id") WHERE "execution_host_project_offers"."withdrawn_at" IS NULL;--> statement-breakpoint
CREATE INDEX "execution_host_project_readiness_selection_idx" ON "execution_host_project_readiness" USING btree ("project_id","runner_id","expires_at","host_id");--> statement-breakpoint
CREATE INDEX "task_launch_host_reservations_provisional_idx" ON "task_launch_host_reservations" USING btree ("host_id","pool") WHERE "task_launch_host_reservations"."state" = 'provisional';--> statement-breakpoint
CREATE UNIQUE INDEX "task_launch_requests_pending_ordinary_uq" ON "task_launch_requests" USING btree ("task_id") WHERE "task_launch_requests"."reservation_lane" = 'ordinary' AND "task_launch_requests"."state" IN ('pending_source','held');--> statement-breakpoint
CREATE INDEX "task_launch_requests_source_due_idx" ON "task_launch_requests" USING btree ("source_deadline","id") WHERE "task_launch_requests"."state" = 'pending_source';--> statement-breakpoint
ALTER TABLE "execution_hosts" ADD CONSTRAINT "execution_hosts_kind_check" CHECK ("execution_hosts"."kind" in ('local_direct', 'outbound'));
--> statement-breakpoint
-- Historical ownership is evidence, including a command accepted before slot
-- accounting was enabled. An untouched pending assignment has no debit.
INSERT INTO execution_host_slot_reservations (assignment_id, reserved_at)
SELECT a.id, coalesce(r.started_at, a.created_at)
FROM execution_assignments a
JOIN execution_hosts h ON h.id = a.execution_host_id
JOIN runs r ON r.id = a.run_id
WHERE h.capabilities ? 'workspaceProtocol'
  AND (
    (a.state = 'active' AND r.status IN ('Running', 'NeedsInput', 'HumanWorking'))
    OR EXISTS (
      SELECT 1 FROM execution_commands c
      WHERE c.execution_assignment_id = a.id AND c.attempts > 0
        AND c.kind IN ('workspace.prepare', 'workspace.materialize', 'workspace.run', 'session.create', 'session.prompt')
        AND NOT (c.kind='workspace.run' AND (
          (c.state='succeeded' AND coalesce(c.result->>'quiescence' = 'proved' AND c.result ? 'eventId', false))
          OR (c.state='failed' AND coalesce(c.last_error ? 'eventId', false))
        ))
        AND (c.state IN ('accepted','delivering','queued','fenced')
             OR c.transport_state IN ('unknown','reconciliation_required') OR c.kind = 'workspace.run')
    )
    OR EXISTS (
      SELECT 1 FROM run_session_incarnations i
      WHERE i.execution_assignment_id = a.id
        AND (i.state IN ('created','active') OR (i.state IN ('checkpointed','lost') AND NOT EXISTS (
          SELECT 1 FROM execution_events e WHERE e.execution_assignment_id = i.execution_assignment_id
            AND e.execution_host_id = i.execution_host_id AND e.host_session_id = i.host_session_id
            AND e.source = 'host' AND e.event_type IN ('session.exited','session.crashed')
        )))
    )
  )
ON CONFLICT (assignment_id) DO NOTHING;
--> statement-breakpoint
-- Stop the old write path between copying rows and installing its mirror.
LOCK TABLE task_launch_intents IN SHARE ROW EXCLUSIVE MODE;
--> statement-breakpoint
INSERT INTO task_launch_requests (
  id, project_id, task_id, principal_kind, principal_id, operation, request_key,
  payload_digest, state, reservation_lane, state_version, policy_version, requested_at
)
SELECT id, project_id, task_id, principal_kind, principal_id, operation, request_key,
       payload_digest, 'accepted', reservation_lane, state_version, 1, accepted_at
FROM task_launch_intents;
--> statement-breakpoint
ALTER TABLE "task_launch_intents" ADD CONSTRAINT "task_launch_intents_id_task_launch_requests_id_fk" FOREIGN KEY ("id") REFERENCES "public"."task_launch_requests"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
CREATE FUNCTION guard_stage_d_launch_envelope() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE envelope task_launch_requests%ROWTYPE;
BEGIN
  SELECT * INTO envelope FROM task_launch_requests WHERE id = NEW.id FOR UPDATE;
  IF FOUND THEN
    IF ROW(envelope.task_id, envelope.project_id, envelope.principal_kind, envelope.principal_id,
           envelope.operation, envelope.request_key, envelope.payload_digest, envelope.reservation_lane)
       IS DISTINCT FROM
       ROW(NEW.task_id, NEW.project_id, NEW.principal_kind, NEW.principal_id,
           NEW.operation, NEW.request_key, NEW.payload_digest, NEW.reservation_lane) THEN
      RAISE EXCEPTION 'Task launch identity differs from its request envelope'
        USING ERRCODE = '23514', CONSTRAINT = 'task_launch_request_identity';
    END IF;
    IF envelope.policy_version = 2 AND current_setting('maister.stage_d_placement_writer', true) IS DISTINCT FROM 'v1' THEN
      RAISE EXCEPTION 'A Stage D writer is required for this launch request'
        USING ERRCODE = '23514', CONSTRAINT = 'stage_d_placement_writer';
    END IF;
    IF TG_OP = 'INSERT' AND envelope.state <> 'accepted' THEN
      RAISE EXCEPTION 'Accept the request envelope before inserting its immutable intent'
        USING ERRCODE = '23514', CONSTRAINT = 'task_launch_request_state';
    END IF;
  ELSIF TG_OP = 'INSERT' THEN
    -- During coexistence the v1 admission transaction also creates its envelope.
    INSERT INTO task_launch_requests (
      id, project_id, task_id, principal_kind, principal_id, operation, request_key,
      payload_digest, state, reservation_lane, state_version, policy_version, requested_at
    ) VALUES (
      NEW.id, NEW.project_id, NEW.task_id, NEW.principal_kind, NEW.principal_id, NEW.operation, NEW.request_key,
      NEW.payload_digest, 'accepted', NEW.reservation_lane, NEW.state_version, 1, NEW.accepted_at
    );
  ELSE
    RAISE EXCEPTION 'The task launch request envelope is missing'
      USING ERRCODE = '23514', CONSTRAINT = 'task_launch_request_identity';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER task_launch_intents_01_stage_d_envelope
BEFORE INSERT OR UPDATE ON task_launch_intents
FOR EACH ROW EXECUTE FUNCTION guard_stage_d_launch_envelope();
--> statement-breakpoint
CREATE FUNCTION guard_stage_d_host_registry() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE addressed boolean;
BEGIN
  IF TG_TABLE_NAME = 'execution_hosts' THEN
    addressed := (CASE WHEN TG_OP = 'INSERT' THEN false ELSE OLD.kind = 'outbound' END)
              OR (CASE WHEN TG_OP = 'DELETE' THEN false ELSE NEW.kind = 'outbound' END);
    IF TG_OP <> 'DELETE' AND NEW.kind = 'outbound' AND NEW.transport IS DISTINCT FROM '{"kind":"outbound"}'::jsonb THEN
      RAISE EXCEPTION 'An outbound execution host has no direct endpoint'
        USING ERRCODE = '23514', CONSTRAINT = 'outbound_execution_host_transport';
    END IF;
  ELSE
    SELECT kind = 'outbound' INTO addressed FROM execution_hosts WHERE id = NEW.execution_host_id FOR SHARE;
  END IF;
  IF addressed AND current_setting('maister.stage_d_host_registry_writer', true) IS DISTINCT FROM 'v1' THEN
    RAISE EXCEPTION 'A Stage D writer is required for this execution host'
      USING ERRCODE = '23514', CONSTRAINT = 'stage_d_host_registry_writer';
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER execution_hosts_stage_d_writer
BEFORE INSERT OR UPDATE OR DELETE ON execution_hosts
FOR EACH ROW EXECUTE FUNCTION guard_stage_d_host_registry();
--> statement-breakpoint
CREATE TRIGGER execution_assignments_stage_d_writer
BEFORE INSERT OR UPDATE OF execution_host_id ON execution_assignments
FOR EACH ROW EXECUTE FUNCTION guard_stage_d_host_registry();
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.guard_task_launch_shared_reservation()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
BEGIN
  IF TG_TABLE_NAME = 'runs' THEN
    IF NEW.task_id IS NULL OR NEW.run_kind NOT IN ('flow', 'agent')
      OR NEW.agent_kind = 'operational' OR NEW.task_launch_intent_id IS NOT NULL
      OR NEW.status NOT IN ('Pending', 'Running', 'NeedsInput', 'NeedsInputIdle', 'HumanWorking', 'WaitingOnChildren') THEN
      RETURN NEW;
    END IF;
    IF TG_OP = 'UPDATE' THEN
      -- Same-run continuation keeps its historical receipt and reservation.
      -- Re-entering after release must compete with a newly accepted request.
      IF OLD.task_id IS NOT DISTINCT FROM NEW.task_id
        AND OLD.run_kind IN ('flow', 'agent')
        AND OLD.agent_kind IS DISTINCT FROM 'operational'
        AND OLD.task_launch_intent_id IS NULL
        AND OLD.status IN ('Pending', 'Running', 'NeedsInput', 'NeedsInputIdle', 'HumanWorking', 'WaitingOnChildren') THEN
        RETURN NEW;
      END IF;
    END IF;

    IF NEW.task_admission_snapshot->'version'='3'::jsonb THEN
      PERFORM assert_task_consensus_child_scope(NEW);
      RETURN NEW;
    END IF;

    PERFORM id FROM tasks WHERE id = NEW.task_id FOR UPDATE;
    IF EXISTS (
      SELECT 1 FROM task_launch_intents
      WHERE task_id = NEW.task_id
        AND state IN ('queued', 'preparing', 'run_bound', 'held')
    ) OR EXISTS (
      SELECT 1 FROM task_launch_requests WHERE task_id = NEW.task_id
        AND policy_version = 2 AND reservation_lane = 'ordinary'
        AND state IN ('pending_source','held')
    ) THEN
      RAISE EXCEPTION 'Task delivery is already reserved by an accepted launch request'
        USING ERRCODE = '23514', CONSTRAINT = 'task_launch_shared_reservation';
    END IF;
  ELSE
    IF NEW.reservation_lane <> 'ordinary'
      OR NEW.state NOT IN ('queued', 'preparing', 'run_bound', 'held') THEN
      RETURN NEW;
    END IF;
    IF TG_OP = 'UPDATE' THEN
      IF OLD.task_id IS NOT DISTINCT FROM NEW.task_id
        AND OLD.reservation_lane = 'ordinary'
        AND OLD.state IN ('queued', 'preparing', 'run_bound', 'held') THEN
        RETURN NEW;
      END IF;
    END IF;

    PERFORM id FROM tasks WHERE id = NEW.task_id FOR UPDATE;
    IF EXISTS (SELECT 1 FROM task_launch_intents WHERE task_id=NEW.task_id AND id<>NEW.id
      AND state IN ('queued','preparing','run_bound','held')) OR EXISTS (
      SELECT 1 FROM task_launch_requests WHERE task_id = NEW.task_id AND id <> NEW.id
        AND policy_version = 2 AND reservation_lane = 'ordinary'
        AND state IN ('pending_source','held')
    ) THEN
      RAISE EXCEPTION 'Ordinary delivery waits for the existing explicit delivery request'
        USING ERRCODE='23514',CONSTRAINT='task_launch_shared_reservation';
    END IF;
    IF EXISTS (
      SELECT 1 FROM runs
      WHERE task_id = NEW.task_id AND task_launch_intent_id IS NULL
        AND run_kind IN ('flow', 'agent') AND agent_kind IS DISTINCT FROM 'operational'
        AND (task_admission_snapshot->'version'='3'::jsonb AND task_admission_snapshot->>'mode'='execution_child'
          AND task_admission_snapshot->>'scope'='consensus_draft') IS DISTINCT FROM TRUE
        AND status IN ('Pending', 'Running', 'NeedsInput', 'NeedsInputIdle', 'HumanWorking', 'WaitingOnChildren')
    ) THEN
      RAISE EXCEPTION 'Task delivery is already reserved by a historical admission run'
        USING ERRCODE = '23514', CONSTRAINT = 'task_launch_shared_reservation';
    END IF;
  END IF;
  RETURN NEW;
END $function$;
--> statement-breakpoint
CREATE FUNCTION guard_stage_d_launch_source_reservation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND
     ROW(NEW.id, NEW.project_id, NEW.task_id, NEW.principal_kind, NEW.principal_id,
         NEW.operation, NEW.request_key, NEW.payload_digest, NEW.policy_version,
         NEW.policy_kind, NEW.policy_host_id, NEW.requested_at, NEW.reservation_lane,
         NEW.request_witness, NEW.source_deadline)
     IS DISTINCT FROM
     ROW(OLD.id, OLD.project_id, OLD.task_id, OLD.principal_kind, OLD.principal_id,
         OLD.operation, OLD.request_key, OLD.payload_digest, OLD.policy_version,
         OLD.policy_kind, OLD.policy_host_id, OLD.requested_at, OLD.reservation_lane,
         OLD.request_witness, OLD.source_deadline) THEN
    RAISE EXCEPTION 'A task launch request cannot change its original authority or input'
      USING ERRCODE = '23514', CONSTRAINT = 'task_launch_request_identity';
  END IF;

  IF NEW.policy_version = 1 THEN RETURN NEW; END IF;

  IF current_setting('maister.stage_d_placement_writer', true) IS DISTINCT FROM 'v1' THEN
    RAISE EXCEPTION 'A Stage D writer is required for this launch request'
      USING ERRCODE = '23514', CONSTRAINT = 'stage_d_placement_writer';
  END IF;
  IF TG_OP = 'UPDATE' AND NEW.state_version <= OLD.state_version THEN
    RAISE EXCEPTION 'A Stage D request transition must advance its public revision'
      USING ERRCODE = '23514', CONSTRAINT = 'task_launch_request_revision';
  END IF;
  PERFORM id FROM tasks WHERE id = NEW.task_id AND project_id = NEW.project_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'A task launch request must name the task project'
      USING ERRCODE = '23514', CONSTRAINT = 'task_launch_request_project';
  END IF;

  IF NEW.reservation_lane <> 'ordinary' OR NEW.state NOT IN ('pending_source','held') THEN
    RETURN NEW;
  END IF;

  IF EXISTS (
    SELECT 1 FROM task_launch_intents
    WHERE task_id = NEW.task_id AND id <> NEW.id
      AND state IN ('queued','preparing','run_bound','held')
  ) OR EXISTS (
    SELECT 1 FROM runs
    WHERE task_id = NEW.task_id AND task_launch_intent_id IS NULL
      AND run_kind IN ('flow','agent') AND agent_kind IS DISTINCT FROM 'operational'
      AND status IN ('Pending','Running','NeedsInput','NeedsInputIdle','HumanWorking','WaitingOnChildren')
      AND (task_admission_snapshot->'version'='3'::jsonb AND task_admission_snapshot->>'mode'='execution_child'
        AND task_admission_snapshot->>'scope'='consensus_draft') IS DISTINCT FROM TRUE
  ) THEN
    RAISE EXCEPTION 'Task delivery is already reserved'
      USING ERRCODE = '23514', CONSTRAINT = 'task_launch_shared_reservation';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER task_launch_requests_stage_d_reservation
BEFORE INSERT OR UPDATE ON task_launch_requests
FOR EACH ROW EXECUTE FUNCTION guard_stage_d_launch_source_reservation();
--> statement-breakpoint
CREATE FUNCTION guard_stage_d_host_debit() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF current_setting('maister.stage_d_placement_writer', true) IS DISTINCT FROM 'v1' THEN
    RAISE EXCEPTION 'A Stage D writer is required for this host reservation'
      USING ERRCODE = '23514', CONSTRAINT = 'stage_d_placement_writer';
  END IF;
  IF TG_OP = 'UPDATE' AND
     ROW(NEW.intent_id, NEW.run_id, NEW.host_id, NEW.pool)
       IS DISTINCT FROM ROW(OLD.intent_id, OLD.run_id, OLD.host_id, OLD.pool) THEN
    RAISE EXCEPTION 'A task launch host reservation cannot change its concrete owner'
      USING ERRCODE = '23514', CONSTRAINT = 'task_launch_host_reservation_immutable';
  END IF;
  IF NEW.state = 'transferred' AND NOT EXISTS (
    SELECT 1 FROM execution_host_slot_reservations WHERE assignment_id = NEW.assignment_id
  ) THEN
    RAISE EXCEPTION 'A transferred debit requires the assignment slot debit'
      USING ERRCODE = '23514', CONSTRAINT = 'task_launch_host_reservation_transfer';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER task_launch_host_reservations_stage_d_debit
BEFORE INSERT OR UPDATE ON task_launch_host_reservations
FOR EACH ROW EXECUTE FUNCTION guard_stage_d_host_debit();
