ALTER TABLE "agent_schedules" DROP CONSTRAINT "agent_schedules_event_shape_check";--> statement-breakpoint
ALTER TABLE "agent_trigger_attempts" DROP CONSTRAINT "agent_trigger_attempt_shape_check";--> statement-breakpoint
ALTER TABLE "agent_schedules" ADD CONSTRAINT "agent_schedules_event_shape_check" CHECK (("agent_schedules"."trigger_type" <> 'event') OR ("agent_schedules"."event_match" IS NOT NULL AND jsonb_typeof("agent_schedules"."event_match") = 'object' AND (NOT ("agent_schedules"."event_match" ? 'filters') OR (jsonb_typeof("agent_schedules"."event_match"->'filters') = 'object' AND "agent_schedules"."event_match"->'filters' <> '{}'::jsonb))));--> statement-breakpoint
ALTER TABLE "agent_trigger_attempts" ADD CONSTRAINT "agent_trigger_attempt_shape_check" CHECK (("agent_trigger_attempts"."fence" > 0 AND "agent_trigger_attempts"."trigger_source" IN ('cron','domain_event') AND "agent_trigger_attempts"."provenance" IN ('claim','legacy_latest') AND jsonb_typeof("agent_trigger_attempts"."binding_snapshot") = 'object' AND (("agent_trigger_attempts"."project_id" IS NOT NULL AND "agent_trigger_attempts"."company_id" IS NULL AND ("agent_trigger_attempts"."binding_snapshot"->'version'='1'::jsonb OR (
      "agent_trigger_attempts"."binding_snapshot"->'version'='3'::jsonb
      AND "agent_trigger_attempts"."binding_snapshot" ?& ARRAY['version','scheduleId','triggerType','cronExpr','timezone','eventKinds','owner','review']
      AND "agent_trigger_attempts"."binding_snapshot"-ARRAY['version','scheduleId','triggerType','cronExpr','timezone','eventKinds','eventFilters','owner','review']='{}'::jsonb
      AND (NOT ("agent_trigger_attempts"."binding_snapshot" ? 'eventFilters') OR ("agent_trigger_attempts"."binding_snapshot"->>'triggerType'='event' AND jsonb_typeof("agent_trigger_attempts"."binding_snapshot"->'eventFilters')='object' AND "agent_trigger_attempts"."binding_snapshot"->'eventFilters'<>'{}'::jsonb))
      AND "agent_trigger_attempts"."binding_snapshot"->'owner'=jsonb_build_object('kind','project','projectId',"agent_trigger_attempts"."project_id")
      AND "agent_trigger_attempts"."binding_snapshot"->>'triggerType' IN ('cron','event')
      AND (CASE WHEN jsonb_typeof(("agent_trigger_attempts"."binding_snapshot"->'review'))='object' AND jsonb_typeof(("agent_trigger_attempts"."binding_snapshot"->'review')->'sourceRevision')='number' THEN
    ("agent_trigger_attempts"."binding_snapshot"->'review') ?& ARRAY['schemaVersion','reviewerUserId','reviewedAt','sourceRevision','sourceSha256']
    AND ((("agent_trigger_attempts"."binding_snapshot"->'review')->'schemaVersion'='1'::jsonb AND ("agent_trigger_attempts"."binding_snapshot"->'review')-ARRAY['schemaVersion','reviewerUserId','reviewedAt','sourceRevision','sourceSha256']='{}'::jsonb)
      OR (("agent_trigger_attempts"."binding_snapshot"->'review')->'schemaVersion'='2'::jsonb AND ("agent_trigger_attempts"."binding_snapshot"->'review') ?& ARRAY['eventCursor','sourceSharing']
        AND ("agent_trigger_attempts"."binding_snapshot"->'review')-ARRAY['schemaVersion','reviewerUserId','reviewedAt','sourceRevision','sourceSha256','eventCursor','sourceSharing']='{}'::jsonb
        AND ("agent_trigger_attempts"."binding_snapshot"->'review')->>'sourceSharing' IN ('none','producing_run')
        AND CASE WHEN jsonb_typeof(("agent_trigger_attempts"."binding_snapshot"->'review')->'eventCursor')='string' AND ("agent_trigger_attempts"."binding_snapshot"->'review')->>'eventCursor' ~ '^(0|[1-9][0-9]{0,18})$'
          THEN (("agent_trigger_attempts"."binding_snapshot"->'review')->>'eventCursor')::numeric<=9223372036854775807 ELSE false END))
    AND jsonb_typeof(("agent_trigger_attempts"."binding_snapshot"->'review')->'reviewerUserId')='string' AND char_length(("agent_trigger_attempts"."binding_snapshot"->'review')->>'reviewerUserId') BETWEEN 1 AND 128
    AND jsonb_typeof(("agent_trigger_attempts"."binding_snapshot"->'review')->'reviewedAt')='string' AND ("agent_trigger_attempts"."binding_snapshot"->'review')->>'reviewedAt' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}([.][0-9]+)?Z$'
    AND (("agent_trigger_attempts"."binding_snapshot"->'review')->>'sourceRevision')::numeric BETWEEN 1 AND 2147483647 AND mod((("agent_trigger_attempts"."binding_snapshot"->'review')->>'sourceRevision')::numeric,1)=0
    AND jsonb_typeof(("agent_trigger_attempts"."binding_snapshot"->'review')->'sourceSha256')='string' AND ("agent_trigger_attempts"."binding_snapshot"->'review')->>'sourceSha256' ~ '^[a-f0-9]{64}$'
    AND pg_column_size(("agent_trigger_attempts"."binding_snapshot"->'review'))<=2048
    ELSE false END) IS TRUE
      AND jsonb_typeof("agent_trigger_attempts"."binding_snapshot"->'eventKinds')='array'
      AND pg_column_size("agent_trigger_attempts"."binding_snapshot")<=8192)))
    OR ("agent_trigger_attempts"."project_id" IS NULL AND "agent_trigger_attempts"."company_id" IS NOT NULL AND CASE WHEN jsonb_typeof("agent_trigger_attempts"."binding_snapshot")='object' AND jsonb_typeof("agent_trigger_attempts"."binding_snapshot"->'sourceRevision')='number' THEN
      "agent_trigger_attempts"."binding_snapshot"->'version'='2'::jsonb
      AND "agent_trigger_attempts"."binding_snapshot" ?& ARRAY['version','scheduleId','triggerType','cronExpr','timezone','eventKinds','owner','sourceRevision','specialistBinding','coordinatorFlowBinding']
      AND "agent_trigger_attempts"."binding_snapshot"-ARRAY['version','scheduleId','triggerType','cronExpr','timezone','eventKinds','eventFilters','owner','sourceRevision','specialistBinding','coordinatorFlowBinding']='{}'::jsonb
      AND (NOT ("agent_trigger_attempts"."binding_snapshot" ? 'eventFilters') OR ("agent_trigger_attempts"."binding_snapshot"->>'triggerType'='event' AND jsonb_typeof("agent_trigger_attempts"."binding_snapshot"->'eventFilters')='object' AND "agent_trigger_attempts"."binding_snapshot"->'eventFilters'<>'{}'::jsonb))
      AND "agent_trigger_attempts"."binding_snapshot"->'owner'=jsonb_build_object('kind','company','companyId',"agent_trigger_attempts"."company_id")
      AND "agent_trigger_attempts"."binding_snapshot"->>'triggerType' IN ('cron','event')
      AND ("agent_trigger_attempts"."binding_snapshot"->>'sourceRevision')::numeric BETWEEN 1 AND 2147483647 AND mod(("agent_trigger_attempts"."binding_snapshot"->>'sourceRevision')::numeric,1)=0
      AND (CASE WHEN jsonb_typeof(("agent_trigger_attempts"."binding_snapshot"->'specialistBinding'))='object' AND jsonb_typeof(("agent_trigger_attempts"."binding_snapshot"->'specialistBinding')->'revision')='number' THEN
    ("agent_trigger_attempts"."binding_snapshot"->'specialistBinding') ?& ARRAY['id','revision','snapshotSha256']
    AND ("agent_trigger_attempts"."binding_snapshot"->'specialistBinding')-ARRAY['id','revision','snapshotSha256']='{}'::jsonb
    AND jsonb_typeof(("agent_trigger_attempts"."binding_snapshot"->'specialistBinding')->'id')='string' AND char_length(("agent_trigger_attempts"."binding_snapshot"->'specialistBinding')->>'id') BETWEEN 1 AND 128
    AND (("agent_trigger_attempts"."binding_snapshot"->'specialistBinding')->>'revision')::numeric BETWEEN 1 AND 2147483647 AND mod((("agent_trigger_attempts"."binding_snapshot"->'specialistBinding')->>'revision')::numeric,1)=0
    AND jsonb_typeof(("agent_trigger_attempts"."binding_snapshot"->'specialistBinding')->'snapshotSha256')='string' AND ("agent_trigger_attempts"."binding_snapshot"->'specialistBinding')->>'snapshotSha256' ~ '^[a-f0-9]{64}$'
    ELSE false END) IS TRUE
      AND (("agent_trigger_attempts"."binding_snapshot"->'coordinatorFlowBinding')='null'::jsonb OR (CASE WHEN jsonb_typeof(("agent_trigger_attempts"."binding_snapshot"->'coordinatorFlowBinding'))='object' AND jsonb_typeof(("agent_trigger_attempts"."binding_snapshot"->'coordinatorFlowBinding')->'revision')='number' THEN
    ("agent_trigger_attempts"."binding_snapshot"->'coordinatorFlowBinding') ?& ARRAY['id','revision','snapshotSha256']
    AND ("agent_trigger_attempts"."binding_snapshot"->'coordinatorFlowBinding')-ARRAY['id','revision','snapshotSha256']='{}'::jsonb
    AND jsonb_typeof(("agent_trigger_attempts"."binding_snapshot"->'coordinatorFlowBinding')->'id')='string' AND char_length(("agent_trigger_attempts"."binding_snapshot"->'coordinatorFlowBinding')->>'id') BETWEEN 1 AND 128
    AND (("agent_trigger_attempts"."binding_snapshot"->'coordinatorFlowBinding')->>'revision')::numeric BETWEEN 1 AND 2147483647 AND mod((("agent_trigger_attempts"."binding_snapshot"->'coordinatorFlowBinding')->>'revision')::numeric,1)=0
    AND jsonb_typeof(("agent_trigger_attempts"."binding_snapshot"->'coordinatorFlowBinding')->'snapshotSha256')='string' AND ("agent_trigger_attempts"."binding_snapshot"->'coordinatorFlowBinding')->>'snapshotSha256' ~ '^[a-f0-9]{64}$'
    ELSE false END) IS TRUE)
      AND jsonb_typeof("agent_trigger_attempts"."binding_snapshot"->'eventKinds')='array'
      AND pg_column_size("agent_trigger_attempts"."binding_snapshot")<=8192
      ELSE false END)) IS TRUE AND "agent_trigger_attempts"."binding_snapshot"->>'scheduleId' = "agent_trigger_attempts"."schedule_id" AND (("agent_trigger_attempts"."settled_at" IS NULL AND "agent_trigger_attempts"."outcome" IS NULL) OR ("agent_trigger_attempts"."settled_at" IS NOT NULL AND "agent_trigger_attempts"."outcome" IN ('launched','queued','refused','deduplicated','suppressed','failed','unknown'))) AND ("agent_trigger_attempts"."run_id" IS NULL OR "agent_trigger_attempts"."original_run_id" = "agent_trigger_attempts"."run_id")) IS TRUE);

--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.guard_project_reviewed_trigger_insert() RETURNS trigger LANGUAGE plpgsql AS $function$
DECLARE source agent_schedules%ROWTYPE;
BEGIN
  IF NEW.project_id IS NULL OR NEW.company_id IS NOT NULL THEN RETURN NEW; END IF;
  SELECT * INTO source FROM agent_schedules WHERE id=NEW.schedule_id FOR SHARE;
  IF NEW.binding_snapshot->'version' IS DISTINCT FROM '3'::jsonb THEN
    IF FOUND AND source.project_source_review IS NOT NULL THEN
      RAISE EXCEPTION 'Reviewed project sources require a version-three invocation' USING ERRCODE='23514',CONSTRAINT='agent_trigger_project_review_reference';
    END IF;
    RETURN NEW;
  END IF;
  IF NOT FOUND OR NEW.provenance<>'claim' OR source.project_id IS NULL OR source.company_id IS NOT NULL
    OR source.project_id IS DISTINCT FROM NEW.project_id OR NEW.company_id IS NOT NULL
    OR source.agent_id IS DISTINCT FROM NEW.source_agent_id OR source.project_source_review IS NULL
    OR NEW.fence IS DISTINCT FROM source.last_attempt_fence
    OR NEW.binding_snapshot->'review' IS DISTINCT FROM source.project_source_review
    OR NEW.binding_snapshot->>'triggerType' IS DISTINCT FROM source.trigger_type
    OR NEW.binding_snapshot->>'cronExpr' IS DISTINCT FROM source.cron_expr
    OR NEW.binding_snapshot->>'timezone' IS DISTINCT FROM source.timezone
    OR NEW.binding_snapshot->'eventKinds' IS DISTINCT FROM COALESCE(source.event_match->'kinds','[]'::jsonb)
    OR COALESCE(NEW.binding_snapshot->'eventFilters','null'::jsonb) IS DISTINCT FROM COALESCE(source.event_match->'filters','null'::jsonb)
    OR NOT source.enabled THEN
    RAISE EXCEPTION 'Reviewed project invocation must match its actual source and review' USING ERRCODE='23514',CONSTRAINT='agent_trigger_project_review_reference';
  END IF;
  IF source.trigger_type='cron' THEN
    IF NEW.trigger_source<>'cron' OR NEW.trigger_event_id IS NOT NULL OR
      NEW.scheduled_request_snapshot IS DISTINCT FROM jsonb_build_object(
        'version',1,'scheduleId',source.id,'triggerAttemptId',NEW.id,'requestAtLaunch',source.request_at_launch) THEN
      RAISE EXCEPTION 'Reviewed project cron must retain its exact recurring request' USING ERRCODE='23514',CONSTRAINT='agent_trigger_project_review_reference';
    END IF;
  ELSIF source.trigger_type='event' THEN
    IF source.project_source_review->'schemaVersion' IS DISTINCT FROM '2'::jsonb OR NEW.trigger_source<>'domain_event' OR NEW.scheduled_request_snapshot IS NOT NULL OR NOT EXISTS(
      SELECT 1 FROM domain_events event WHERE event.id=NEW.trigger_event_id AND event.project_id=source.project_id
        AND event.company_id IS NULL AND event.id>(source.project_source_review->>'eventCursor')::bigint AND source.created_at<=event.created_at AND source.event_match->'kinds' ? event.kind) THEN
      RAISE EXCEPTION 'Reviewed project event must match its actual owned source event' USING ERRCODE='23514',CONSTRAINT='agent_trigger_project_review_reference';
    END IF;
  ELSE
    RAISE EXCEPTION 'Only cron and event sources can carry project reviews' USING ERRCODE='23514',CONSTRAINT='agent_trigger_project_review_reference';
  END IF;
  RETURN NEW;
END $function$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.project_event_retry_source_matches(source_id text, requester_id text, appointment jsonb) RETURNS boolean LANGUAGE sql AS $function$
  SELECT EXISTS (
    SELECT 1 FROM runs source
    JOIN agent_trigger_attempts invocation ON invocation.id=appointment->>'attemptId'
      AND invocation.reserved_run_id=source.id AND invocation.run_id=source.id
    JOIN agent_schedules schedule ON schedule.id=invocation.schedule_id AND schedule.id=source.agent_schedule_id
    JOIN domain_events fact ON fact.id=source.trigger_event_id AND fact.id=invocation.trigger_event_id
    WHERE source.id=source_id AND source.retry_of_run_id IS NULL AND source.project_id IS NOT NULL
      AND source.company_id IS NULL AND source.trigger_source='domain_event' AND source.scheduled_request_snapshot IS NULL
      AND appointment=jsonb_build_object('schemaVersion',1,'kind','event','runId',source.id,
        'attemptId',invocation.id,'scheduleId',schedule.id,'eventId',fact.id)
      AND invocation.project_id=source.project_id AND invocation.company_id IS NULL
      AND invocation.source_agent_id=source.source_agent_id AND invocation.trigger_source='domain_event'
      AND invocation.provenance='claim' AND invocation.outcome IN ('queued','launched','deduplicated')
      AND invocation.binding_snapshot->'review'=schedule.project_source_review
      AND invocation.binding_snapshot->'eventKinds'=schedule.event_match->'kinds'
      AND COALESCE(invocation.binding_snapshot->'eventFilters','null'::jsonb)=COALESCE(schedule.event_match->'filters','null'::jsonb)
      AND invocation.binding_snapshot->'eventKinds' ? fact.kind
      AND schedule.project_id=source.project_id AND schedule.company_id IS NULL
      AND schedule.enabled AND schedule.trigger_type='event' AND schedule.agent_id=source.source_agent_id
      AND schedule.project_source_review->>'reviewerUserId'=requester_id
      AND fact.project_id=source.project_id AND fact.company_id IS NULL
      AND (fact.run_id IS NULL OR schedule.project_source_review->>'sourceSharing'='producing_run')
    FOR SHARE OF invocation,schedule,fact
  )
$function$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.check_company_trigger_attempt_scope()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
DECLARE source agent_schedules;
BEGIN
  IF NEW.company_id IS NULL THEN RETURN NEW; END IF;
  SELECT * INTO source FROM agent_schedules WHERE id=NEW.schedule_id;
  IF source.id IS NULL OR source.project_id IS NOT NULL OR source.company_id IS DISTINCT FROM NEW.company_id OR source.agent_id IS DISTINCT FROM NEW.source_agent_id OR source.last_attempt_fence IS DISTINCT FROM NEW.fence OR
     NEW.binding_snapshot->>'triggerType' IS DISTINCT FROM source.trigger_type OR
     (NEW.binding_snapshot->>'sourceRevision')::numeric IS DISTINCT FROM source.company_config_revision::numeric OR
     NEW.binding_snapshot->'specialistBinding'->>'id' IS DISTINCT FROM source.company_specialist_binding_id OR
     NEW.binding_snapshot->'coordinatorFlowBinding'->>'id' IS DISTINCT FROM source.company_flow_binding_id OR
     NEW.binding_snapshot->>'cronExpr' IS DISTINCT FROM source.cron_expr OR
     NEW.binding_snapshot->>'timezone' IS DISTINCT FROM source.timezone OR
     NEW.binding_snapshot->'eventKinds' IS DISTINCT FROM COALESCE(source.event_match->'kinds','[]'::jsonb) OR
     COALESCE(NEW.binding_snapshot->'eventFilters','null'::jsonb) IS DISTINCT FROM COALESCE(source.event_match->'filters','null'::jsonb) OR
     (source.trigger_type='cron') IS DISTINCT FROM (NEW.trigger_source='cron') OR
     (source.trigger_type='cron') IS DISTINCT FROM (NEW.trigger_event_id IS NULL) THEN
    RAISE EXCEPTION 'Company invocation must preserve its exact source identity and configuration' USING ERRCODE='23514';
  END IF;
  IF source.trigger_type='cron' AND (NEW.scheduled_request_snapshot IS NULL OR NEW.scheduled_request_snapshot->>'requestAtLaunch' IS DISTINCT FROM source.request_at_launch) THEN
    RAISE EXCEPTION 'Company cron invocation must retain its actual version-one request input' USING ERRCODE='23514';
  END IF;
  IF NOT EXISTS(SELECT 1 FROM company_specialist_binding_revisions r JOIN company_specialist_bindings b ON b.id=r.binding_id
    WHERE b.id=source.company_specialist_binding_id AND b.company_id=NEW.company_id AND b.agent_id=NEW.source_agent_id
      AND r.revision::numeric=(NEW.binding_snapshot->'specialistBinding'->>'revision')::numeric
      AND r.snapshot_digest=NEW.binding_snapshot->'specialistBinding'->>'snapshotSha256') THEN
    RAISE EXCEPTION 'Company invocation professional configuration witness is unavailable' USING ERRCODE='23514';
  END IF;
  IF source.company_flow_binding_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM company_flow_binding_revisions r JOIN company_flow_bindings b ON b.id=r.binding_id
    WHERE b.id=source.company_flow_binding_id AND b.company_id=NEW.company_id
      AND r.revision::numeric=(NEW.binding_snapshot->'coordinatorFlowBinding'->>'revision')::numeric
      AND r.snapshot_digest=NEW.binding_snapshot->'coordinatorFlowBinding'->>'snapshotSha256') THEN
    RAISE EXCEPTION 'Company invocation coordinator configuration witness is unavailable' USING ERRCODE='23514';
  END IF;
  IF NEW.trigger_source='domain_event' AND NOT EXISTS(SELECT 1 FROM domain_events e WHERE e.id=NEW.trigger_event_id AND e.company_id=NEW.company_id AND e.project_id IS NULL) THEN
    RAISE EXCEPTION 'Company invocation event must have the same explicit owner' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END;
$function$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.company_event_retry_source(source_id text, requester_id text)
 RETURNS TABLE(schedule_id text, event_id bigint, chain_depth integer, producing_run_id text)
 LANGUAGE sql
AS $function$
  SELECT schedule.id,event.id,source.agent_chain_depth,producing.id
  FROM runs source
  JOIN agent_trigger_attempts invocation ON invocation.reserved_run_id=source.id AND invocation.run_id=source.id
  JOIN agent_schedules schedule ON schedule.id=invocation.schedule_id AND schedule.id=source.agent_schedule_id
  JOIN domain_events event ON event.id=invocation.trigger_event_id AND event.id=source.trigger_event_id
  JOIN runs producing ON producing.id=event.run_id AND producing.company_id=source.company_id AND producing.project_id IS NULL
  JOIN company_grants sharing ON sharing.company_id=source.company_id AND sharing.principal_type='agent'
    AND sharing.principal_id=source.source_agent_id AND sharing.action='assignments:read' AND sharing.revoked_at IS NULL
  WHERE source.id=source_id AND source.trigger_source='domain_event' AND source.retry_of_run_id IS NULL
    AND source.company_id IS NOT NULL AND source.project_id IS NULL AND source.scheduled_request_snapshot IS NULL
    AND schedule.company_id=source.company_id AND schedule.project_id IS NULL AND schedule.enabled
    AND schedule.trigger_type='event' AND schedule.created_by=requester_id
    AND invocation.company_id=source.company_id AND invocation.project_id IS NULL
    AND invocation.trigger_source='domain_event' AND invocation.outcome IN ('queued','launched','deduplicated')
    AND invocation.binding_snapshot->'sourceRevision'=to_jsonb(schedule.company_config_revision)
    AND invocation.binding_snapshot->'specialistBinding'=source.company_execution_snapshot->'specialistBinding'
    AND invocation.binding_snapshot->'coordinatorFlowBinding' IS NOT DISTINCT FROM
      coalesce(source.company_execution_snapshot->'coordinatorFlowBinding','null'::jsonb)
    AND invocation.binding_snapshot->'eventKinds' ? event.kind
    AND COALESCE(invocation.binding_snapshot->'eventFilters','null'::jsonb) IS NOT DISTINCT FROM COALESCE(schedule.event_match->'filters','null'::jsonb)
    AND event.company_id=source.company_id AND event.project_id IS NULL
    AND producing.knowledge_access->>'state'='complete'
  FOR SHARE OF invocation,schedule,event,producing,sharing
$function$;
