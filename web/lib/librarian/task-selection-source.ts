import "server-only";

import type { SqlTransaction } from "@/lib/db/sql-types";

import { createHash } from "node:crypto";

import { sql } from "drizzle-orm";
import { z } from "zod";

import { MaisterError } from "@/lib/errors";

export const fileSelector = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("composer"),
    position: z.number().int().min(1).max(6),
  }),
  z.strictObject({
    kind: z.literal("answer"),
    questionKey: z.string().min(1).max(128),
    fieldId: z.string().min(1).max(128),
  }),
]);

const fileMetadata = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  mediaType: z.string().min(1),
  sizeBytes: z.number().int().positive(),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
});

type SourceOwner = Readonly<{
  turnId: string;
  ownerId: string;
  segmentId: string;
  conversationId: string;
}>;

export function selectionChanged(): never {
  throw new MaisterError(
    "PRECONDITION",
    "Review the current task, audience and files before selecting again",
    { details: { reason: "target_changed" } },
  );
}

// Read retained material from the original turn, never the last prompt or a client locator.
export async function readSelectionSource(
  tx: SqlTransaction,
  owner: SourceOwner,
  source: z.infer<typeof fileSelector>,
) {
  const origin = sql`FROM librarian_conversations c
    JOIN librarian_turns t ON t.conversation_id=c.id AND t.segment_id=c.current_segment_id
    JOIN librarian_messages m ON m.id=t.message_id AND m.segment_id=t.segment_id
      AND m.conversation_id=c.id AND m.author_kind='owner' AND m.delivery_state IN ('accepted','processed')
    `;
  const bound = sql`c.user_id=${owner.ownerId} AND c.id=${owner.conversationId}
    AND c.reset_state='none' AND t.id=${owner.turnId} AND t.variant='owner_message' AND t.segment_id=${owner.segmentId}`;

  if (source.kind === "composer") {
    const { rows } =
      await tx.execute(sql`SELECT a.id,a.file_name AS name,a.verified_media_type AS "mediaType",
      a.byte_size AS "sizeBytes",a.sha256,a.content_bytes AS bytes
      ${origin}
      JOIN dialogue_attachments a ON a.librarian_message_id=m.id AND a.owner_kind='librarian_message'
        AND a.created_by_user_id=c.user_id AND a.ordinal=${source.position - 1}
      WHERE ${bound} FOR SHARE OF m,a`);
    const file = fileMetadata
      .extend({ bytes: z.instanceof(Buffer) })
      .safeParse(rows[0]);

    if (!file.success || rows.length !== 1) selectionChanged();
    const { bytes, ...meta } = file.data;

    if (
      bytes.length !== meta.sizeBytes ||
      createHash("sha256").update(bytes).digest("hex") !== meta.sha256
    )
      selectionChanged();

    return { ...source, ...meta };
  }
  if (process.env.MAISTER_R3_LIBRARIAN_FILE_QUESTIONS !== "1")
    selectionChanged();
  const { rows } =
    await tx.execute(sql`SELECT p.id,p.source_witness->>'name' AS name,p.verified_media_type AS "mediaType",
    u.size_bytes AS "sizeBytes",p.sha256,p.generation,p.object_id AS "objectId",q.id AS "questionId"
    ${origin}
    JOIN librarian_cards q ON q.conversation_id=c.id AND q.segment_id=t.segment_id
      AND q.question_turn_id=t.id AND q.question_key=${source.questionKey} AND q.kind='question'
      AND q.status='accepted' AND q.question_answer IS NOT NULL
    JOIN media_question_subjects s ON s.librarian_card_id=q.id AND s.id=q.id AND s.run_id=c.run_id
    JOIN hitl_media_uses a ON a.request_id=s.id AND a.field_id=${source.fieldId}
      AND a.role='answer' AND a.source_kind='publication' AND a.source_id=a.publication_id
    JOIN hitl_media_uploads u ON u.request_id=s.id AND u.run_id=s.run_id AND u.field_id=a.field_id
      AND u.responder_id=c.user_id AND u.state='claimed' AND u.publication_id=a.publication_id
    JOIN media_publications p ON p.id=u.publication_id AND p.run_id=s.run_id AND p.state='available'
      AND p.source_kind='responder_upload' AND p.sha256=u.sha256 AND p.size_bytes=u.size_bytes
      AND p.source_witness->>'requestId'=s.id AND p.source_witness->>'fieldId'=a.field_id
      AND p.source_witness->>'responderId'=c.user_id
    JOIN execution_runtime_objects o ON o.id=p.object_id AND o.run_id=s.run_id AND o.generation=p.generation
      AND o.state='available' AND o.sha256=p.sha256 AND o.size_bytes=p.size_bytes AND o.source_event_id IS NOT NULL
    WHERE ${bound} FOR SHARE OF m,q,s,a,u,p,o`);
  const file = fileMetadata
    .extend({
      generation: z.number().int(),
      objectId: z.string(),
      questionId: z.string(),
    })
    .safeParse(rows[0]);

  if (!file.success || rows.length !== 1) selectionChanged();

  return { ...source, ...file.data };
}
