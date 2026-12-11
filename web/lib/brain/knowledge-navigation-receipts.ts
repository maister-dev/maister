import "server-only";

import type { KnowledgeTransaction } from "./knowledge-access";
import type { KnowledgeReadConsumer } from "./knowledge-disclosure";

import { sql } from "drizzle-orm";
import { z } from "zod";

import { currentKnowledgeNodeAttemptPolicy } from "./knowledge-node-policy";

export const knowledgeNavigationOperation = z.enum([
  "search",
  "get",
  "folders",
  "connections",
  "result",
  "witness",
]);
export const knowledgeNavigationReference = z.object({
  kind: z.enum(["knowledge", "run_result", "witness"]),
  id: z.string().min(1).max(128),
  label: z.string().max(256).optional(),
  relation: z.enum(["mention", "relation", "shared_tag"]).optional(),
  property: z.enum(["depends_on", "related_to"]).optional(),
  revision: z.number().int().positive().optional(),
  position: z.number().int().positive().optional(),
  matchedBy: z
    .array(z.enum(["vector", "fts", "trigram"]))
    .max(3)
    .readonly()
    .optional(),
});
export type TraceRef = z.infer<typeof knowledgeNavigationReference>;

export async function retainKnowledgeNavigation(
  tx: KnowledgeTransaction,
  consumer: KnowledgeReadConsumer,
  command: z.infer<typeof knowledgeNavigationOperation>,
  selection: Readonly<Record<string, unknown>>,
  references: readonly TraceRef[],
): Promise<void> {
  if (!consumer) return;
  const details = JSON.stringify(selection);
  const refs = JSON.stringify(references.slice(0, 80));

  if (consumer.runId === null) {
    await tx.execute(sql`
      INSERT INTO knowledge_navigation_receipts(librarian_turn_id,operation,selection,"references")
      VALUES(${consumer.librarianTurnId},${command},${details}::jsonb,${refs}::jsonb)
    `);

    return;
  }
  await tx.execute(sql`
    INSERT INTO knowledge_navigation_receipts(run_id,node_attempt_id,scratch_turn_key,operation,selection,"references")
    SELECT r.id,n.id,s.active_prompt_intent->'owner'->'ref'->>'turnId',${command},${details}::jsonb,${refs}::jsonb
    FROM runs r LEFT JOIN scratch_runs s ON s.run_id=r.id
    LEFT JOIN LATERAL (
      SELECT a.id FROM node_attempts a WHERE ${currentKnowledgeNodeAttemptPolicy("a", sql`r.id`, sql`r.current_step_id`)}
      ORDER BY a.attempt DESC LIMIT 1
    ) n ON true WHERE r.id=${consumer.runId}
  `);
}

/** The Space source ledger governs replay; the underlying Run retains exact tool hops. */
export async function retainSpaceKnowledgeNavigation(
  tx: KnowledgeTransaction,
  turnId: string,
  command: z.infer<typeof knowledgeNavigationOperation>,
  selection: Readonly<Record<string, unknown>>,
  references: readonly TraceRef[],
): Promise<void> {
  await tx.execute(sql`
    INSERT INTO knowledge_navigation_receipts(run_id,operation,selection,"references")
    SELECT r.id,${command},${JSON.stringify(selection)}::jsonb,${JSON.stringify(references.slice(0, 80))}::jsonb
    FROM space_discussion_turns t JOIN runs r ON r.id=t.run_id
    WHERE t.id=${turnId} AND r.run_kind='space_librarian'
  `);
}
