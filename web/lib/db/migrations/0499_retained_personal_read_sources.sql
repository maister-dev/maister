ALTER TABLE "librarian_memory_read_receipts" DROP CONSTRAINT "librarian_memory_read_revision_fk";
--> statement-breakpoint
ALTER TABLE "librarian_memory_read_receipts" ADD CONSTRAINT "librarian_memory_read_revision_check" CHECK ("librarian_memory_read_receipts"."revision" >= 1);
--> statement-breakpoint
ALTER TABLE "scratch_runs" ADD COLUMN "lesson_sources_from_launch" boolean DEFAULT false NOT NULL;
--> statement-breakpoint
-- The predecessor could start its source ledger after launch and cascade-delete a
-- read receipt with its source. Preserve the surviving pins without assuming
-- that they account for every input to an old assistant passage or result.
WITH unresolved AS (
  SELECT i.id, i.user_id, ref->>'scratchRunId' AS run_id, ref->>'evidenceKey' AS episode
  FROM librarian_memory_items i CROSS JOIN LATERAL jsonb_array_elements(i.source_refs) ref
  WHERE ref ? 'scratchRunId' AND NOT EXISTS (
    SELECT FROM librarian_scratch_lesson_receipts l
    JOIN scratch_runs s ON s.run_id=l.source_run_id AND s.created_by_user_id=l.user_id
    JOIN run_messages m ON m.run_id=s.run_id AND m.id=l.candidate#>>'{source,id}'
    JOIN scratch_lesson_source_audiences a ON a.run_id=s.run_id AND a.source_kind='message'
      AND a.source_id=m.id AND a.visibility='private'
    WHERE l.user_id=i.user_id AND l.published_item_id=i.id AND l.candidate_slot=0
      AND l.source_run_id=ref->>'scratchRunId' AND l.episode_key=ref->>'evidenceKey'
      AND l.candidate#>>'{source,kind}'='message' AND l.candidate#>>'{source,key}'=l.episode_key
      AND l.candidate#>>'{source,digest}'=a.digest AND a.digest=ref->>'digest'
      AND a.digest=encode(sha256(convert_to(m.content,'UTF8')),'hex')
      AND m.role='user' AND m.sender_user_id=i.user_id AND m.delivery IS DISTINCT FROM 'queued'
  )
), retained AS (
  SELECT id,jsonb_build_object('kind','unknown_scratch_lineage','projectId',NULL,'evidenceKey',episode) AS source
  FROM unresolved
  UNION
  SELECT u.id,jsonb_build_object('kind','personal_revision','projectId',NULL,'itemId',r.item_id,'revision',r.revision)
  FROM unresolved u JOIN librarian_memory_read_receipts r ON r.consumer_kind='scratch'
    AND r.consumer_id=u.run_id AND r.user_id=u.user_id
)
UPDATE librarian_memory_items i SET source_refs=i.source_refs || d.sources
FROM (
  SELECT r.id,jsonb_agg(r.source ORDER BY r.source) AS sources
  FROM retained r JOIN librarian_memory_items original ON original.id=r.id
  WHERE NOT original.source_refs @> jsonb_build_array(r.source)
  GROUP BY r.id
) d WHERE d.id=i.id;
--> statement-breakpoint
-- An exact personal page opened successfully before any surviving receipt for this
-- Run. A list/search request can be empty, and manual lesson extraction also
-- protects Scratch visibility. Neither proves this Run consumed a personal page.
WITH missing_reads AS (
  SELECT DISTINCT t.bound_run_id AS run_id
  FROM token_audit_log a
  JOIN project_tokens t ON t.id=a.token_id
    AND t.origin_kind IN ('scratch_knowledge','scratch_personal_memory')
  JOIN scratch_runs s ON s.run_id=t.bound_run_id AND s.created_by_user_id=t.owner_user_id
  WHERE a.method='GET' AND a.endpoint='GET /api/v1/ext/librarian/memory/[itemId]'
    AND a.result='ok' AND a.status_code=200
    AND NOT EXISTS (
      SELECT FROM librarian_memory_read_receipts p WHERE p.user_id=t.owner_user_id
        AND p.consumer_kind='scratch' AND p.consumer_id=t.bound_run_id AND p.read_at<=a.created_at
    )
)
UPDATE runs r SET knowledge_access=CASE WHEN r.knowledge_access IS NULL
  THEN '{"schemaVersion":2,"state":"unknown","generation":1,"restrictions":[]}'::jsonb
  ELSE r.knowledge_access || jsonb_build_object(
    'state','unknown','generation',least((r.knowledge_access->>'generation')::numeric+1,2147483647))
  END
FROM missing_reads m WHERE r.id=m.run_id AND r.run_kind='scratch'
  AND r.knowledge_access->>'state' IS DISTINCT FROM 'unknown';
--> statement-breakpoint
-- Folder receipts used to list leaf records only. Even an empty reference array
-- could have accompanied folder names. Preserve known restrictions and mark the
-- capture incomplete, without deriving source IDs from today's folder contents.
UPDATE runs r SET knowledge_access=coalesce(r.knowledge_access,
  '{"schemaVersion":2,"generation":1,"restrictions":[]}'::jsonb) || jsonb_build_object(
    'state','unknown','generation',least(coalesce((r.knowledge_access->>'generation')::numeric,0)+1,2147483647))
WHERE r.knowledge_access->>'state' IS DISTINCT FROM 'unknown' AND EXISTS (
  SELECT FROM knowledge_navigation_receipts n WHERE n.run_id=r.id AND n.operation='folders'
    AND NOT n.selection ? 'folderSourcesVersion'
);
--> statement-breakpoint
-- Older snapshots also name exact personal revisions. Retain missing or
-- Scratch-derived items without assuming they are still accessible. Propagate
-- both kinds of evidence along recorded message, range and summary selections.
WITH RECURSIVE publications AS (
  SELECT o.turn_id AS author_id,i.id AS page_id FROM librarian_operations o
  JOIN librarian_conversations c ON c.id=o.conversation_id
  JOIN librarian_memory_items i ON i.user_id=c.user_id AND i.id=o.result#>>'{body,itemId}' AND i.origin='explicit'
  WHERE o.kind='memory_remember' AND o.status='succeeded' AND o.result->>'statusCode'='201'
  UNION
  SELECT proposed.turn_id,i.id FROM librarian_operations proposed
  JOIN librarian_cards card ON card.id=proposed.result#>>'{body,cardId}' AND card.conversation_id=proposed.conversation_id
    AND card.kind='memory_suggestion' AND card.status='accepted' AND card.payload->>'action'='memory_suggest'
  JOIN librarian_operations accepted ON accepted.conversation_id=card.conversation_id AND accepted.kind='card_decide'
    AND accepted.status='succeeded' AND accepted.idempotency_key='card:'||card.id
    AND accepted.result#>>'{body,cardId}'=card.id AND accepted.result#>>'{body,status}'='accepted'
  JOIN librarian_conversations c ON c.id=card.conversation_id
  JOIN librarian_memory_items i ON i.user_id=c.user_id AND i.id=accepted.result#>>'{body,memoryItemId}' AND i.origin='accepted_suggestion'
  WHERE proposed.kind='card_propose' AND proposed.status='succeeded' AND proposed.result->>'statusCode'='201'
), affected(kind,id,user_id,item_id,revision,forget_generation) AS (
  SELECT 'turn'::text,n.librarian_turn_id,NULL::text,NULL::text,NULL::int,NULL::int
  FROM knowledge_navigation_receipts n
  WHERE n.operation='folders' AND n.librarian_turn_id IS NOT NULL AND NOT n.selection ? 'folderSourcesVersion'
  UNION
  SELECT 'turn',s.turn_id,c.user_id,ref.key,ref.value::int,c.forget_generation
  FROM librarian_context_snapshots s JOIN librarian_turns t ON t.id=s.turn_id
  JOIN librarian_conversations c ON c.id=t.conversation_id
  CROSS JOIN LATERAL jsonb_each_text(s.memory_item_revisions) ref
  LEFT JOIN librarian_memory_items i ON i.user_id=c.user_id AND i.id=ref.key
  WHERE i.id IS NULL OR jsonb_path_exists(i.source_refs,'$[*].scratchRunId')
  UNION
  SELECT 'turn',r.turn_id,r.user_id,r.item_id,r.revision,r.forget_generation
  FROM librarian_memory_read_receipts r JOIN librarian_turns t ON t.id=r.turn_id
  JOIN librarian_conversations c ON c.id=t.conversation_id AND c.user_id=r.user_id
  LEFT JOIN librarian_memory_items i ON i.user_id=r.user_id AND i.id=r.item_id
  WHERE r.consumer_kind='librarian' AND r.consumer_id=r.turn_id
    AND (i.id IS NULL OR jsonb_path_exists(i.source_refs,'$[*].scratchRunId'))
  UNION
  SELECT child.*
  FROM affected a CROSS JOIN LATERAL (
    SELECT e.kind,e.id,a.user_id,a.item_id,a.revision,a.forget_generation FROM (
      SELECT 'summary'::text,s.id FROM librarian_messages m JOIN librarian_segment_summaries s
        ON s.segment_id=m.segment_id AND m.seq BETWEEN s.from_seq AND s.to_seq
      WHERE a.kind='turn' AND m.turn_id=a.id AND m.author_kind<>'owner'
      UNION ALL
      SELECT 'turn',s.turn_id FROM librarian_messages m JOIN librarian_context_snapshots s ON m.id=ANY(s.message_ids)
      WHERE a.kind='turn' AND m.turn_id=a.id AND m.author_kind<>'owner'
      UNION ALL
      SELECT 'turn',s.turn_id FROM librarian_context_snapshots s
      WHERE a.kind='summary' AND s.summary_revisions ? a.id
      UNION ALL
      SELECT 'item',p.page_id FROM publications p WHERE a.kind='turn' AND p.author_id=a.id
    ) e(kind,id)
    UNION ALL
    SELECT 'turn',s.turn_id,c.user_id,a.id,(s.memory_item_revisions->>a.id)::int,c.forget_generation
    FROM librarian_context_snapshots s JOIN librarian_turns t ON t.id=s.turn_id
    JOIN librarian_conversations c ON c.id=t.conversation_id
    JOIN librarian_memory_items i ON i.user_id=c.user_id AND i.id=a.id
    WHERE a.kind='item' AND s.memory_item_revisions ? a.id
    UNION ALL
    SELECT 'turn',r.turn_id,r.user_id,r.item_id,r.revision,r.forget_generation
    FROM librarian_memory_read_receipts r JOIN librarian_turns t ON t.id=r.turn_id
    JOIN librarian_conversations c ON c.id=t.conversation_id AND c.user_id=r.user_id
    WHERE a.kind='item' AND r.item_id=a.id AND r.consumer_kind='librarian' AND r.consumer_id=r.turn_id
  ) child
), published_sources AS (
  SELECT p.page_id,CASE WHEN a.item_id IS NULL
    THEN jsonb_build_object('kind','unknown_folder_sources','projectId',NULL,'turnId',a.id)
    ELSE jsonb_build_object('kind','personal_revision','projectId',NULL,'itemId',a.item_id,'revision',a.revision)
  END AS ref FROM affected a JOIN publications p ON a.kind='turn' AND a.id=p.author_id
), protect_pages AS (
  UPDATE librarian_memory_items i SET source_refs=i.source_refs || refs.sources FROM (
    SELECT p.page_id,jsonb_agg(DISTINCT p.ref ORDER BY p.ref) AS sources FROM published_sources p
    JOIN librarian_memory_items current ON current.id=p.page_id
    WHERE NOT current.source_refs @> jsonb_build_array(p.ref) GROUP BY p.page_id
  ) refs WHERE refs.page_id=i.id
), personal_reads AS (
  INSERT INTO librarian_memory_read_receipts(user_id,consumer_kind,consumer_id,turn_id,item_id,revision,forget_generation)
  SELECT user_id,'librarian',consumer,consumer,item_id,revision,forget_generation FROM affected
  CROSS JOIN LATERAL (SELECT CASE WHEN kind='summary' THEN 'summary:'||id ELSE id END) p(consumer)
  WHERE kind IN ('turn','summary') AND item_id IS NOT NULL ON CONFLICT DO NOTHING
), summaries AS (
  UPDATE librarian_segment_summaries s SET knowledge_access=coalesce(s.knowledge_access,
    '{"schemaVersion":2,"generation":1,"restrictions":[]}'::jsonb) || jsonb_build_object(
      'state','unknown','generation',least(coalesce((s.knowledge_access->>'generation')::numeric,0)+1,2147483647))
  WHERE s.knowledge_access->>'state' IS DISTINCT FROM 'unknown'
    AND s.id IN (SELECT id FROM affected WHERE kind='summary' AND item_id IS NULL)
)
UPDATE librarian_turns t SET knowledge_access=coalesce(t.knowledge_access,
  '{"schemaVersion":2,"generation":1,"restrictions":[]}'::jsonb) || jsonb_build_object(
    'state','unknown','generation',least(coalesce((t.knowledge_access->>'generation')::numeric,0)+1,2147483647))
WHERE t.knowledge_access->>'state' IS DISTINCT FROM 'unknown'
  AND t.id IN (SELECT id FROM affected WHERE kind='turn' AND item_id IS NULL);
--> statement-breakpoint
-- Space used the caller's user principal without a navigation receipt. Its
-- successful token audit identifies the consuming turn, but contains no result
-- metadata. Mark only identified turns and content traceable to their replies.
WITH affected AS (
  SELECT t.id,jsonb_build_object('sourceKind','discussion','sourceId',t.id,'projectId',NULL,
    'sourceRevision',NULL,'restrictionClass','unknown_folder_sources') AS ref
  FROM space_discussion_turns t JOIN token_audit_log a ON a.space_discussion_turn_id=t.id
  WHERE a.endpoint='GET /api/v1/ext/knowledge/folders' AND a.method='GET' AND a.result='ok' AND a.status_code=200
  GROUP BY t.id
  HAVING count(*) > (SELECT count(*) FROM knowledge_navigation_receipts n WHERE n.run_id=t.run_id
    AND n.operation='folders' AND n.selection ? 'folderSourcesVersion')
), turn_sources AS (
  INSERT INTO space_discussion_turn_sources(id,turn_id,source_kind,source_id,restriction_class)
  SELECT gen_random_uuid()::text,a.id,'discussion',a.id,'unknown_folder_sources' FROM affected a
  WHERE NOT EXISTS (SELECT FROM space_discussion_turn_sources s WHERE s.turn_id=a.id
    AND s.source_kind='discussion' AND s.source_id=a.id AND s.restriction_class='unknown_folder_sources')
), replies AS (
  SELECT m.id,m.discussion_id,a.ref FROM space_discussion_messages m
  JOIN affected a ON a.id=m.turn_id WHERE m.role='assistant'
), messages AS (
  UPDATE space_discussion_messages m SET visibility_refs=m.visibility_refs || jsonb_build_array(r.ref)
  FROM replies r WHERE (m.id=r.id OR (m.discussion_id=r.discussion_id AND m.ask_response_to_id=r.id))
    AND NOT m.visibility_refs @> jsonb_build_array(r.ref)
), proposal_sources AS (
  SELECT DISTINCT p.proposal_id,p.revision,a.ref FROM space_proposal_revisions p JOIN affected a ON a.id=p.turn_id
  UNION
  SELECT p.proposal_id,p.revision,r.ref FROM space_proposal_revisions p JOIN replies r ON r.id=p.source_message_id
), revisions AS (
  SELECT p.id,jsonb_agg(DISTINCT s.ref ORDER BY s.ref) AS refs FROM space_proposal_revisions p
  JOIN proposal_sources s ON p.proposal_id=s.proposal_id AND p.revision>=s.revision
  WHERE NOT p.visibility_refs @> jsonb_build_array(s.ref) GROUP BY p.id
)
UPDATE space_proposal_revisions p SET visibility_refs=p.visibility_refs || r.refs FROM revisions r WHERE p.id=r.id;
