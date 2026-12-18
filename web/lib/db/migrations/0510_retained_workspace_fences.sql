CREATE TABLE "retained_workspace_captures" (
	"command_id" uuid PRIMARY KEY NOT NULL,
	"claim_id" text NOT NULL,
	"actor_user_id" text NOT NULL,
	"assignment_id" text NOT NULL,
	"assignment_epoch" integer NOT NULL,
	"host_store_id" text NOT NULL,
	"request_digest" text NOT NULL,
	"object_id" text NOT NULL,
	"workspace_id" text NOT NULL,
	"run_id" text NOT NULL,
	"execution_host_id" text NOT NULL,
	"workspace_handle" text NOT NULL,
	"generation" integer NOT NULL,
	"fence" bigint NOT NULL,
	"publication_id" text NOT NULL,
	"state" text DEFAULT 'claimed' NOT NULL,
	"claimed_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"settled_at" timestamp with time zone,
	CONSTRAINT "retained_workspace_captures_claim_id_unique" UNIQUE("claim_id"),
	CONSTRAINT "retained_workspace_captures_publication_id_unique" UNIQUE("publication_id"),
	CONSTRAINT "retained_workspace_capture_fence" UNIQUE("workspace_id","generation","fence"),
	CONSTRAINT "retained_workspace_capture_shape" CHECK (
      "retained_workspace_captures"."command_id"::text = "retained_workspace_captures"."object_id" AND "retained_workspace_captures"."assignment_epoch" > 0
      AND "retained_workspace_captures"."request_digest" ~ '^[a-f0-9]{64}$' AND length("retained_workspace_captures"."host_store_id") > 0
      AND "retained_workspace_captures"."claim_id" ~ '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'
      AND "retained_workspace_captures"."fence" BETWEEN 1 AND 9007199254740991 AND "retained_workspace_captures"."generation" > 0
      AND "retained_workspace_captures"."expires_at" > "retained_workspace_captures"."claimed_at" AND "retained_workspace_captures"."expires_at" <= "retained_workspace_captures"."claimed_at" + interval '5 minutes'
      AND (("retained_workspace_captures"."state" IN ('claimed', 'uncertain') AND "retained_workspace_captures"."settled_at" IS NULL)
        OR ("retained_workspace_captures"."state" IN ('sealed', 'failed') AND "retained_workspace_captures"."settled_at" IS NOT NULL))
    )
);
--> statement-breakpoint
ALTER TABLE "workspaces" ADD COLUMN "retained_fence" bigint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "retained_workspace_captures" ADD CONSTRAINT "retained_workspace_captures_actor_user_id_users_id_fk" FOREIGN KEY ("actor_user_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "retained_workspace_captures" ADD CONSTRAINT "retained_workspace_captures_assignment_id_execution_assignments_id_fk" FOREIGN KEY ("assignment_id") REFERENCES "public"."execution_assignments"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "retained_workspace_captures" ADD CONSTRAINT "retained_workspace_captures_object_id_execution_runtime_objects_id_fk" FOREIGN KEY ("object_id") REFERENCES "public"."execution_runtime_objects"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "retained_workspace_captures" ADD CONSTRAINT "retained_workspace_captures_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "retained_workspace_captures" ADD CONSTRAINT "retained_workspace_captures_run_id_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."runs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "retained_workspace_captures" ADD CONSTRAINT "retained_workspace_captures_execution_host_id_execution_hosts_id_fk" FOREIGN KEY ("execution_host_id") REFERENCES "public"."execution_hosts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "retained_workspace_captures" ADD CONSTRAINT "retained_workspace_capture_publication_fk" FOREIGN KEY ("run_id","publication_id") REFERENCES "public"."media_publications"("run_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "retained_capture_active" ON "retained_workspace_captures" USING btree ("workspace_id") WHERE "retained_workspace_captures"."settled_at" IS NULL;--> statement-breakpoint
ALTER TABLE "workspaces" ADD CONSTRAINT "workspaces_retained_fence_range" CHECK ("workspaces"."retained_fence" BETWEEN 0 AND 9007199254740991) NOT VALID;--> statement-breakpoint
ALTER TABLE "workspaces" VALIDATE CONSTRAINT "workspaces_retained_fence_range";
--> statement-breakpoint
UPDATE workspaces w SET retained_fence=history.highest
FROM (
  SELECT execution_host_id, target_session_id, max((payload->>'fence')::bigint) AS highest
  FROM execution_commands
  WHERE kind IN ('workspace.publish', 'workspace.sync', 'workspace.preserve')
    AND CASE WHEN payload->>'fence' ~ '^[1-9][0-9]{0,15}$'
      THEN (payload->>'fence')::bigint <= 9007199254740991 ELSE false END
  GROUP BY execution_host_id, target_session_id
) history
WHERE w.execution_host_id=history.execution_host_id AND w.execution_workspace_id=history.target_session_id;
--> statement-breakpoint
CREATE FUNCTION guard_retained_workspace_capture() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='DELETE' THEN
    IF OLD.settled_at IS NULL THEN
      RAISE EXCEPTION USING ERRCODE='23514', CONSTRAINT='retained_workspace_capture_pending',
        MESSAGE='An unresolved workspace capture still owns its object and physical workspace';
    END IF;
    RETURN OLD;
  END IF;
  IF TG_OP='UPDATE' THEN
    IF OLD.settled_at IS NOT NULL OR
      (to_jsonb(OLD)-'state'-'settled_at') IS DISTINCT FROM (to_jsonb(NEW)-'state'-'settled_at') OR
      (OLD.state='uncertain' AND NEW.state='claimed') OR
      (NEW.state='sealed' AND NOT EXISTS (
        SELECT 1 FROM media_publications p WHERE p.id=NEW.publication_id AND p.run_id=NEW.run_id AND p.state='available'
      )) THEN
      RAISE EXCEPTION USING ERRCODE='23514', CONSTRAINT='retained_workspace_capture_immutable',
        MESSAGE='Retained capture settlement requires its original claim and verified publication';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.state<>'claimed' OR NEW.expires_at<=clock_timestamp() OR NEW.claimed_at>clock_timestamp()
    OR NOT EXISTS (
      SELECT 1 FROM workspaces w
      JOIN runs r ON r.id=w.run_id
      JOIN execution_assignments a ON a.id=r.execution_assignment_id AND a.run_id=r.id
        AND a.execution_host_id=w.execution_host_id AND a.execution_workspace_id=w.execution_workspace_id
        AND a.state='released'
      JOIN execution_hosts h ON h.id=w.execution_host_id
      LEFT JOIN execution_host_enrollments e ON e.host_id=h.id
      JOIN execution_runtime_objects o ON o.id=NEW.object_id AND o.run_id=r.id
        AND o.execution_host_id=a.execution_host_id AND o.execution_assignment_id=a.id AND o.assignment_epoch=a.epoch
        AND o.state='pending' AND o.generation=1 AND o.kind='diagnostic'
        AND o.logical_name='workspace-attachment' AND o.retention_class='run'
      JOIN media_publications p ON p.id=NEW.publication_id AND p.run_id=r.id
        AND p.state='pending' AND p.source_kind='workspace_capture'
        AND p.producer_scope='user:'||NEW.actor_user_id AND p.request_digest=NEW.request_digest
        AND p.reserved_object_id=NEW.object_id AND p.source_witness->>'base'=w.base_commit
        AND p.source_witness->>'workspaceId'=w.id
        AND p.source_witness->>'assignmentId'=a.id AND p.source_witness->>'executionHostId'=a.execution_host_id
        AND p.source_witness->>'assignmentEpoch'=a.epoch::text
        AND p.source_witness->>'workspaceGeneration'=w.workspace_generation::text
      WHERE w.id=NEW.workspace_id AND w.run_id=NEW.run_id
        AND a.id=NEW.assignment_id AND a.epoch=NEW.assignment_epoch
        AND NEW.host_store_id=CASE WHEN h.kind='outbound' THEN e.store_id
          ELSE h.capabilities->'capabilityEvidence'->>'storeId' END
        AND w.ownership_kind='host_owned' AND w.removed_at IS NULL
        AND w.execution_host_id=NEW.execution_host_id AND w.execution_workspace_id=NEW.workspace_handle
        AND w.workspace_generation=NEW.generation AND w.retained_fence<NEW.fence
        AND NOT EXISTS (
          SELECT 1 FROM retained_workspace_captures current_claim
          WHERE current_claim.workspace_id=w.id AND current_claim.settled_at IS NULL
        )
        AND w.promotion_state<>'claiming' AND w.lifecycle_operation_state<>'claiming'
        AND r.company_cancellation_intent IS NULL
      FOR UPDATE OF w, o, p
    ) OR EXISTS (
      SELECT 1 FROM execution_commands c
      WHERE c.execution_host_id=NEW.execution_host_id AND c.target_session_id=NEW.workspace_handle
        AND c.kind IN ('workspace.sync','workspace.publish','workspace.preserve','workspace.release')
        AND (c.state NOT IN ('succeeded','failed') OR
          (c.kind IN ('workspace.preserve','workspace.release') AND c.state='succeeded'))
    ) THEN
      RAISE EXCEPTION USING ERRCODE='23514', CONSTRAINT='retained_workspace_capture_owner',
        MESSAGE='Capture requires the unclaimed physical workspace and its original released assignment';
  END IF;
  UPDATE workspaces SET retained_fence=NEW.fence WHERE id=NEW.workspace_id;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER guard_retained_workspace_capture BEFORE INSERT OR UPDATE OR DELETE ON retained_workspace_captures
  FOR EACH ROW EXECUTE FUNCTION guard_retained_workspace_capture();
--> statement-breakpoint
CREATE FUNCTION hold_retained_workspace_capture() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='UPDATE' AND NEW.retained_fence < OLD.retained_fence THEN
    RAISE EXCEPTION USING ERRCODE='23514', CONSTRAINT='retained_workspace_fence_regression',
      MESSAGE='A retained workspace fence cannot move backwards';
  END IF;
  IF (TG_OP='DELETE' OR ROW(OLD.run_id, OLD.execution_host_id, OLD.execution_workspace_id,
       OLD.workspace_generation, OLD.removed_at, OLD.retained_fence, OLD.promotion_state, OLD.lifecycle_operation_state)
      IS DISTINCT FROM ROW(NEW.run_id, NEW.execution_host_id, NEW.execution_workspace_id,
       NEW.workspace_generation, NEW.removed_at, NEW.retained_fence, NEW.promotion_state, NEW.lifecycle_operation_state))
    AND EXISTS (SELECT 1 FROM retained_workspace_captures c
      WHERE c.execution_host_id=OLD.execution_host_id AND c.workspace_handle=OLD.execution_workspace_id
        AND c.settled_at IS NULL)
  THEN
    RAISE EXCEPTION USING ERRCODE='23514', CONSTRAINT='retained_workspace_capture_pending',
      MESSAGE='A pending capture blocks competing operations and removal';
  END IF;
  IF TG_OP='DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER hold_retained_workspace_capture BEFORE DELETE OR UPDATE ON workspaces
  FOR EACH ROW EXECUTE FUNCTION hold_retained_workspace_capture();
--> statement-breakpoint
CREATE FUNCTION guard_retained_workspace_fence() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  candidate bigint;
BEGIN
  IF NEW.kind NOT IN ('workspace.sync','workspace.preserve','workspace.publish','workspace.release') THEN RETURN NEW; END IF;
  IF NEW.kind='workspace.release' AND NEW.payload='{}'::jsonb THEN
    IF EXISTS (SELECT 1 FROM workspaces w WHERE w.execution_host_id=NEW.execution_host_id
        AND w.execution_workspace_id=NEW.target_session_id AND w.removed_at IS NULL
        AND w.ownership_kind='host_owned' FOR UPDATE OF w) THEN
      RAISE EXCEPTION USING ERRCODE='23514', CONSTRAINT='retained_workspace_preservation_required',
        MESSAGE='Bare release is not authority to dispose of a retained checkout';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.payload->>'fence' ~ '^[1-9][0-9]{0,15}$' AND jsonb_typeof(NEW.payload->'fence')='number' THEN
    candidate := (NEW.payload->>'fence')::bigint;
  END IF;
  IF NEW.kind='workspace.release' THEN
    IF EXISTS (SELECT 1 FROM workspaces w WHERE w.run_id=NEW.run_id AND w.execution_host_id=NEW.execution_host_id
      AND w.execution_workspace_id=NEW.target_session_id AND w.retained_fence=candidate FOR UPDATE OF w) THEN
      RETURN NEW;
    END IF;
  ELSIF candidate<=9007199254740991 THEN
    UPDATE workspaces w SET retained_fence=candidate WHERE w.run_id=NEW.run_id
      AND w.execution_host_id=NEW.execution_host_id AND w.execution_workspace_id=NEW.target_session_id
      AND w.workspace_generation::text=NEW.payload->>'generation'
      AND w.ownership_kind='host_owned' AND w.removed_at IS NULL AND w.retained_fence<candidate;
    IF FOUND THEN RETURN NEW; END IF;
  END IF;
  RAISE EXCEPTION USING ERRCODE='23514', CONSTRAINT='retained_workspace_fence_required',
    MESSAGE='A retained operation requires a fresh fence or the exact paired release';
END $$;
--> statement-breakpoint
CREATE TRIGGER record_retained_workspace_fence BEFORE INSERT ON execution_commands
  FOR EACH ROW EXECUTE FUNCTION guard_retained_workspace_fence();
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.guard_retained_workspace_publication()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF (OLD.kind = 'workspace.publish' OR NEW.kind = 'workspace.publish') AND
      ROW(OLD.kind, OLD.run_id, OLD.execution_host_id, OLD.execution_assignment_id,
          OLD.assignment_epoch, OLD.target_session_id, OLD.payload, OLD.created_at)
      IS DISTINCT FROM
      ROW(NEW.kind, NEW.run_id, NEW.execution_host_id, NEW.execution_assignment_id,
          NEW.assignment_epoch, NEW.target_session_id, NEW.payload, NEW.created_at)
    THEN
      RAISE EXCEPTION USING ERRCODE = '23514', CONSTRAINT = 'retained_workspace_publication_owner',
        MESSAGE = 'Retained publication request is immutable';
    END IF;
    IF NEW.kind <> 'workspace.publish' OR OLD.kind = 'workspace.publish' THEN RETURN NEW; END IF;
  END IF;
  IF NEW.kind <> 'workspace.publish' THEN RETURN NEW; END IF;
  IF NOT EXISTS (
    SELECT 1 FROM workspaces w JOIN runs r ON r.id=w.run_id JOIN execution_assignments a
      ON a.id = NEW.execution_assignment_id AND a.run_id = w.run_id
        AND a.execution_host_id = w.execution_host_id
        AND a.execution_workspace_id = w.execution_workspace_id AND a.epoch = NEW.assignment_epoch
        AND a.state = 'released' AND r.execution_assignment_id = a.id
    WHERE w.run_id = NEW.run_id AND w.execution_host_id = NEW.execution_host_id
      AND w.execution_workspace_id = NEW.target_session_id AND w.ownership_kind = 'host_owned'
      AND w.removed_at IS NULL AND w.workspace_generation::text = NEW.payload->>'generation'
      AND w.promotion_state = 'claiming' AND w.promotion_attempt_id = NEW.payload->>'claimId'
      AND w.lifecycle_operation_state <> 'claiming'
      AND w.retained_fence < (NEW.payload->>'fence')::numeric
      AND NEW.payload->>'fence' ~ '^[1-9][0-9]{0,15}$'
    FOR UPDATE OF w
  ) OR EXISTS (
    SELECT 1 FROM execution_commands c
    WHERE c.kind IN ('workspace.publish', 'workspace.preserve', 'workspace.sync') AND c.execution_host_id = NEW.execution_host_id
      AND c.target_session_id = NEW.target_session_id AND (
        c.payload->>'claimId' = NEW.payload->>'claimId' OR
        (c.kind='workspace.preserve' AND c.state='succeeded') OR
        (c.payload->>'fence')::numeric >= (NEW.payload->>'fence')::numeric OR
        c.state NOT IN ('succeeded', 'failed')
      )
  ) THEN
    RAISE EXCEPTION USING ERRCODE = '23514', CONSTRAINT = 'retained_workspace_publication_owner',
      MESSAGE = 'Publication requires an exclusive retained workspace claim and a fresh fence';
  END IF;
  RETURN NEW;
END $function$;
