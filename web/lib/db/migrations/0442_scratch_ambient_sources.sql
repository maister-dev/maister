ALTER TABLE "run_messages" ADD COLUMN "sender_user_id" text;--> statement-breakpoint
ALTER TABLE "scratch_runs" ADD COLUMN "ambient_sources" jsonb;--> statement-breakpoint
ALTER TABLE "run_messages" ADD CONSTRAINT "run_messages_sender_user_id_users_id_fk" FOREIGN KEY ("sender_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;
--> statement-breakpoint
DO $$
BEGIN
  -- Brain is optional. A pre-0015 deployment has no per-message Scratch receipts.
  IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public'
             AND table_name = 'brain_snapshots' AND column_name = 'surface') THEN
    WITH captured AS (
      SELECT s.run_id,
        CASE
          WHEN fact->>'tier' = 'owned' AND jsonb_typeof(fact->'recordId') = 'string'
               AND length(fact->>'recordId') > 0 AND jsonb_typeof(fact->'revision') = 'number'
               AND fact->>'revision' ~ '^[1-9][0-9]*$'
          THEN jsonb_build_object('tier','owned','recordId',fact->'recordId','revision',fact->'revision')
          WHEN fact->>'tier' = 'indexed' AND jsonb_typeof(fact->'ownerId') = 'string'
               AND length(fact->>'ownerId') > 0 AND jsonb_typeof(fact->'chunkId') = 'string'
               AND length(fact->>'chunkId') > 0
          THEN jsonb_build_object('tier','indexed','projectId',fact->'ownerId','chunkId',fact->'chunkId')
          ELSE 'null'::jsonb
        END AS witness
      FROM brain_snapshots s CROSS JOIN LATERAL jsonb_array_elements(
        CASE WHEN jsonb_typeof(s.returned_items) = 'array' THEN s.returned_items ELSE '[null]'::jsonb END
      ) fact
      WHERE s.surface = 'scratch' AND s.trigger = 'ambient'
    ), per_run AS (
      SELECT run_id,jsonb_agg(DISTINCT witness ORDER BY witness) AS witnesses FROM captured GROUP BY run_id
    )
    UPDATE scratch_runs r SET ambient_sources = p.witnesses FROM per_run p WHERE p.run_id = r.run_id;
  END IF;
END $$;
