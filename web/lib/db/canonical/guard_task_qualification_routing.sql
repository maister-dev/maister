CREATE OR REPLACE FUNCTION public.guard_task_qualification_routing()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
DECLARE
  target_kind text;
  flow_ref text;
  attachment_ref text;
BEGIN
  IF jsonb_typeof(NEW.routing) <> 'object' OR NEW.routing ? 'model' THEN
    RAISE EXCEPTION 'task qualification routing shape is invalid'
      USING ERRCODE = '23514', CONSTRAINT = 'task_qualification_routing_shape';
  END IF;

  IF NEW.routing ? 'schemaVersion' THEN
    PERFORM public.assert_direct_task_assignment_writer();
    IF NEW.routing->'schemaVersion' IS DISTINCT FROM '2'::jsonb
      OR (NEW.routing - ARRAY['schemaVersion','targetKind','flowId','runnerId','baseBranch',
          'attachmentId','expectedLinkRevision','enqueue','routeDigest','expected']) <> '{}'::jsonb
      OR jsonb_typeof(NEW.routing->'enqueue') IS DISTINCT FROM 'boolean'
      OR jsonb_typeof(NEW.routing->'targetKind') IS DISTINCT FROM 'string'
      OR jsonb_typeof(NEW.routing->'routeDigest') IS DISTINCT FROM 'string'
      OR NOT ((NEW.routing->>'routeDigest') ~ '^[a-f0-9]{64}$') THEN
      RAISE EXCEPTION 'task qualification v2 routing envelope is invalid'
        USING ERRCODE = '23514', CONSTRAINT = 'task_qualification_routing_shape';
    END IF;

    target_kind := NEW.routing->>'targetKind';

    IF target_kind = 'flow' THEN
      flow_ref := NEW.routing->>'flowId';
      IF jsonb_typeof(NEW.routing->'flowId') <> 'string'
        OR length(trim(coalesce(flow_ref, ''))) = 0
        OR (NEW.routing ? 'attachmentId' AND jsonb_typeof(NEW.routing->'attachmentId') <> 'null')
        OR (NEW.routing ? 'expectedLinkRevision' AND jsonb_typeof(NEW.routing->'expectedLinkRevision') IS DISTINCT FROM 'null')
        OR NEW.value->>'decision' <> 'ready' THEN
        RAISE EXCEPTION 'task qualification flow routing shape is invalid'
          USING ERRCODE = '23514', CONSTRAINT = 'task_qualification_routing_shape';
      END IF;
      IF NOT EXISTS (
        SELECT 1 FROM flows f WHERE f.id = flow_ref AND f.project_id = NEW.project_id
      ) THEN
        RAISE EXCEPTION 'task qualification routing flow must belong to the same project'
          USING ERRCODE = '23514', CONSTRAINT = 'task_qualification_routing_flow_scope';
      END IF;
    ELSIF target_kind = 'agent' THEN
      attachment_ref := NEW.routing->>'attachmentId';
      IF jsonb_typeof(NEW.routing->'attachmentId') <> 'string'
        OR length(trim(coalesce(attachment_ref, ''))) = 0
        OR jsonb_typeof(NEW.routing->'expectedLinkRevision') IS DISTINCT FROM 'number'
        OR NEW.routing->'expectedLinkRevision' > '2147483647'::jsonb
        OR NOT ((NEW.routing->>'expectedLinkRevision') ~ '^[1-9][0-9]*$')
        OR (NEW.routing ? 'flowId' AND jsonb_typeof(NEW.routing->'flowId') <> 'null')
        OR (NEW.routing ? 'runnerId' AND jsonb_typeof(NEW.routing->'runnerId') <> 'null')
        OR NEW.value->>'decision' <> 'ready' THEN
        RAISE EXCEPTION 'task qualification agent routing shape is invalid'
          USING ERRCODE = '23514', CONSTRAINT = 'task_qualification_routing_shape';
      END IF;
      IF NOT EXISTS (
        SELECT 1 FROM agent_project_links l WHERE l.id = attachment_ref AND l.project_id = NEW.project_id
      ) THEN
        RAISE EXCEPTION 'task qualification routing attachment must belong to the same project'
          USING ERRCODE = '23514', CONSTRAINT = 'task_qualification_routing_link_scope';
      END IF;
    ELSIF target_kind = 'none' THEN
      IF (NEW.routing ? 'flowId' AND jsonb_typeof(NEW.routing->'flowId') <> 'null')
        OR (NEW.routing ? 'attachmentId' AND jsonb_typeof(NEW.routing->'attachmentId') <> 'null')
        OR (NEW.routing ? 'expectedLinkRevision' AND jsonb_typeof(NEW.routing->'expectedLinkRevision') IS DISTINCT FROM 'null')
        OR (NEW.routing ? 'runnerId' AND jsonb_typeof(NEW.routing->'runnerId') <> 'null')
        OR coalesce(NEW.routing->'enqueue', 'false'::jsonb) <> 'false'::jsonb THEN
        RAISE EXCEPTION 'task qualification hold routing must not carry a target or enqueue'
          USING ERRCODE = '23514', CONSTRAINT = 'task_qualification_routing_shape';
      END IF;
    ELSE
      RAISE EXCEPTION 'task qualification routing targetKind is invalid'
        USING ERRCODE = '23514', CONSTRAINT = 'task_qualification_routing_shape';
    END IF;
  ELSE
    IF (NEW.routing ? 'attachmentId' AND jsonb_typeof(NEW.routing->'attachmentId') <> 'null')
      OR (NEW.routing ? 'expectedLinkRevision' AND jsonb_typeof(NEW.routing->'expectedLinkRevision') IS DISTINCT FROM 'null')
      OR NEW.routing->>'targetKind' = 'agent' THEN
      RAISE EXCEPTION 'legacy task qualification routing cannot target an agent attachment'
        USING ERRCODE = '23514', CONSTRAINT = 'task_qualification_routing_shape';
    END IF;
    flow_ref := NEW.routing->>'flowId';
    IF jsonb_typeof(NEW.routing->'flowId') = 'string' AND length(trim(flow_ref)) > 0 THEN
      IF NOT EXISTS (
        SELECT 1 FROM flows f WHERE f.id = flow_ref AND f.project_id = NEW.project_id
      ) THEN
        RAISE EXCEPTION 'task qualification routing flow must belong to the same project'
          USING ERRCODE = '23514', CONSTRAINT = 'task_qualification_routing_flow_scope';
      END IF;
    END IF;
  END IF;

  RETURN NEW;
END $function$;
