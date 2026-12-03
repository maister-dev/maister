ALTER TABLE "scratch_runs" ADD COLUMN "visibility" text;--> statement-breakpoint
UPDATE "scratch_runs" SET "visibility" = 'project' WHERE "visibility" IS NULL;--> statement-breakpoint
ALTER TABLE "scratch_runs" ALTER COLUMN "visibility" SET DEFAULT 'private', ALTER COLUMN "visibility" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "scratch_runs" ADD COLUMN "visibility_changed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "scratch_runs" ADD COLUMN "visibility_changed_by" text;--> statement-breakpoint
ALTER TABLE "scratch_runs" ADD CONSTRAINT "scratch_runs_visibility_changed_by_users_id_fk" FOREIGN KEY ("visibility_changed_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "scratch_runs_project_visibility_owner_idx" ON "scratch_runs" USING btree ("project_id","visibility","created_by_user_id") WHERE "scratch_runs"."project_id" IS NOT NULL;--> statement-breakpoint
ALTER TABLE "scratch_runs" ADD CONSTRAINT "scratch_runs_visibility_check" CHECK ("scratch_runs"."visibility" IN ('private', 'project'));--> statement-breakpoint
ALTER TABLE "scratch_runs" ADD CONSTRAINT "scratch_runs_linked_task_visibility_check" CHECK ("scratch_runs"."linked_task_id" IS NULL OR "scratch_runs"."visibility" = 'project');
--> statement-breakpoint
-- Keep the run identity on internal activity hints so the SSE reader can
-- authorize even late commits whose timestamps precede its replay cursor.
CREATE FUNCTION attention_wake_activity(project_id text, run_id text)
RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  IF project_id IS NOT NULL THEN
    PERFORM pg_notify('maister_attention_wake', jsonb_strip_nulls(
      jsonb_build_object('kind', 'activity', 'projectId', project_id, 'runId', run_id)
    )::text);
  END IF;
END;
$$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION notify_attention_wake() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  CASE TG_ARGV[0]
    WHEN 'policy', 'reauth' THEN
      PERFORM pg_notify('maister_attention_wake', jsonb_build_object('kind', TG_ARGV[0])::text);
    WHEN 'activity' THEN
      IF TG_TABLE_NAME = 'task_activity' THEN
        PERFORM attention_wake_activity(NEW.project_id, NULL);
      ELSE
        IF TG_OP = 'UPDATE' AND OLD.project_id IS DISTINCT FROM NEW.project_id THEN
          PERFORM attention_wake_activity(OLD.project_id, OLD.run_id);
        END IF;
        PERFORM attention_wake_activity(NEW.project_id, NEW.run_id);
      END IF;
    WHEN 'project' THEN
      PERFORM attention_wake_scoped(TG_ARGV[0], 'projectId', OLD.project_id, NEW.project_id);
    WHEN 'company' THEN
      PERFORM attention_wake_scoped('company', 'companyId', OLD.company_id, NEW.company_id);
    WHEN 'project_or_company' THEN
      PERFORM attention_wake_scoped('project', 'projectId', OLD.project_id, NEW.project_id);
      PERFORM attention_wake_scoped('company', 'companyId', OLD.company_id, NEW.company_id);
    WHEN 'owner', 'authority' THEN
      PERFORM attention_wake_scoped(TG_ARGV[0], 'userId', OLD.user_id, NEW.user_id);
    WHEN 'user_access' THEN
      PERFORM attention_wake_scoped('authority', 'userId', OLD.id, NEW.id);
    WHEN 'grant' THEN
      PERFORM attention_wake_scoped('authority', 'userId',
        CASE WHEN OLD.principal_type = 'user' THEN OLD.principal_id END,
        CASE WHEN NEW.principal_type = 'user' THEN NEW.principal_id END);
    WHEN 'episode' THEN
      PERFORM attention_wake_scoped('project', 'projectId', NULL, e.project_id)
      FROM agent_incident_episodes e WHERE e.id IN (OLD.episode_id, NEW.episode_id);
    WHEN 'inbox' THEN
      PERFORM attention_wake_scoped('owner', 'userId',
        CASE WHEN OLD.recipient_type = 'user' THEN OLD.recipient_id END,
        CASE WHEN NEW.recipient_type = 'user' THEN NEW.recipient_id END);
    WHEN 'clarification' THEN
      PERFORM attention_wake_scoped('owner', 'userId',
        CASE WHEN OLD.origin_kind = 'user' THEN OLD.recipient_user_id END,
        CASE WHEN NEW.origin_kind = 'user' THEN NEW.recipient_user_id END);
  END CASE;
  RETURN NULL;
END;
$$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION notify_attention_run_wake() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  owner record;
BEGIN
  FOR owner IN
    SELECT DISTINCT r.project_id, r.company_id,
      CASE WHEN TG_ARGV[0] = 'activity' THEN r.id END AS run_id
    FROM runs r
    WHERE r.id IN (OLD.run_id, NEW.run_id)
      AND (TG_ARGV[0] <> 'activity' OR r.status IN
        ('Running','NeedsInput','NeedsInputIdle','Review','Crashed','HumanWorking','WaitingOnChildren','Waiting','Failed'))
  LOOP
    IF TG_ARGV[0] = 'activity' THEN
      PERFORM attention_wake_activity(owner.project_id, owner.run_id);
    ELSE
      PERFORM attention_wake_scoped(TG_ARGV[0], 'projectId', NULL, owner.project_id);
      PERFORM attention_wake_scoped('company', 'companyId', NULL, owner.company_id);
    END IF;
  END LOOP;
  RETURN NULL;
END;
$$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION notify_attention_delivery_wake() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM attention_wake_activity(e.project_id, e.run_id)
  FROM webhook_events e WHERE e.id = NEW.event_id;
  RETURN NULL;
END;
$$;
--> statement-breakpoint
CREATE FUNCTION notify_attention_conversation_visibility() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_notify('maister_attention_wake', jsonb_build_object(
    'kind', 'conversation', 'projectId', NEW.project_id
  )::text);
  RETURN NULL;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER attention_conversation_visibility_wake
  AFTER UPDATE OF visibility ON scratch_runs FOR EACH ROW
  WHEN (NEW.project_id IS NOT NULL AND NEW.visibility IS DISTINCT FROM OLD.visibility)
  EXECUTE FUNCTION notify_attention_conversation_visibility();
--> statement-breakpoint
-- Retain private Run facts for internal consumers without making them eligible
-- for project automation if the conversation is later shared.
CREATE FUNCTION capture_project_automation_audience() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  source_visibility text;
BEGIN
  IF NEW.project_id IS NOT NULL AND NEW.run_id IS NOT NULL AND EXISTS (
    SELECT 1 FROM runs WHERE id = NEW.run_id AND run_kind = 'scratch'
    FOR KEY SHARE
  ) THEN
    SELECT visibility INTO source_visibility
    FROM scratch_runs WHERE run_id = NEW.run_id FOR SHARE;

    NEW.payload := NEW.payload || jsonb_build_object(
      '_maisterProjectAutomationRestricted', source_visibility IS DISTINCT FROM 'project'
    );
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER domain_event_project_automation_audience
  BEFORE INSERT ON domain_events FOR EACH ROW
  EXECUTE FUNCTION capture_project_automation_audience();
