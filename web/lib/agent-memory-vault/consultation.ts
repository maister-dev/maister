import "server-only";

import type { Db } from "@/lib/execution-host/db";
import type { ExecutionEvent } from "@/lib/db/schema";

import { createHash, randomUUID } from "node:crypto";

import { and, eq, inArray, sql } from "drizzle-orm";
import pino from "pino";
import { z } from "zod";

import {
  agentMemoryConsultations as consultations,
  agentMemoryRevisions as revisions,
} from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import {
  InvalidKeysetCursorError,
  parseCursorPayload,
  signCursorPayload,
} from "@/lib/keyset-cursor";

import { MAX_PAGE_CHARS, MAX_PAGE_ENTRIES } from "./limits";

const namespace = "maister.agent-memory.consultation.v1";
const logger = pino({
  name: "agent-memory-consultation",
  level: process.env.LOG_LEVEL ?? "info",
});
const hash = (text: string): string =>
  createHash("sha256").update(text).digest("hex");
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const source = {
  noteId: z.uuid(),
  revisionId: z.uuid(),
  path: z.string().min(1).max(512),
};
const nextCursor = z.string().max(2048).nullable();
const note = z.strictObject({
  ...source,
  kind: z.literal("note"),
  hash: digest,
  content: z.string().max(MAX_PAGE_CHARS),
  nextCursor,
});
const search = z.strictObject({
  hits: z
    .array(
      z.strictObject({
        ...source,
        score: z.number(),
        snippet: z.string().max(512),
      }),
    )
    .min(1)
    .max(MAX_PAGE_ENTRIES),
  nextCursor,
});
const proof = z.strictObject({
  nonce: z.uuid(),
  binding: digest,
  scope: z.enum(["note", "excerpt", "snippet"]),
  result: digest,
});

type Scope = z.infer<typeof proof>["scope"];
type Binding = {
  runId: string;
  vaultId: string;
  assignmentId: string;
  assignmentEpoch: number;
  incarnationId: string;
  turnId: string;
  promptCommandId: string;
  hostId: string;
  hostSessionId: string;
};

async function promptBinding(
  db: Db,
  runId: string,
  commandId?: string,
): Promise<Binding | null> {
  const { rows } = await db.execute<Binding>(sql`
    SELECT r.id AS "runId", v.id AS "vaultId", t.execution_assignment_id AS "assignmentId",
      t.assignment_epoch AS "assignmentEpoch", t.incarnation_id AS "incarnationId", t.id AS "turnId",
      c.id AS "promptCommandId", c.execution_host_id AS "hostId", c.target_session_id AS "hostSessionId"
    FROM runs r
    JOIN agent_memory_vaults v ON v.project_id=r.project_id AND v.agent_id=r.source_agent_id
    JOIN agent_turns t ON t.run_id=r.id AND t.variant<>'steer'
    JOIN run_sessions s ON s.id=t.run_session_id AND s.run_id=t.run_id AND s.session_name='default'
    JOIN run_session_incarnations i ON i.id=t.incarnation_id AND i.run_session_id=s.id AND i.run_id=t.run_id
      AND i.execution_assignment_id=t.execution_assignment_id AND i.assignment_epoch=t.assignment_epoch
    JOIN execution_commands c ON c.id=t.command_id AND c.run_id=t.run_id AND c.kind='session.prompt'
      AND c.execution_assignment_id=t.execution_assignment_id AND c.assignment_epoch=t.assignment_epoch
      AND c.execution_host_id=i.execution_host_id AND c.target_session_id=i.host_session_id
      AND c.owner_kind='agent_turn' AND c.owner_ref @> jsonb_build_object(
        'version',1,'runId',r.id,'assignmentId',t.execution_assignment_id,'assignmentEpoch',t.assignment_epoch,
        'incarnationId',i.id,'runSessionId',s.id,'turnId',t.id,'variant',t.variant,'promptOrdinal',t.ordinal)
    WHERE r.id=${runId} AND r.run_kind='agent' AND r.agent_conversation_id IS NULL
      ${
        commandId === undefined
          ? sql`AND t.state='dispatched' AND r.execution_assignment_id=t.execution_assignment_id
              AND i.state='active' AND c.state IN ('delivering','accepted')`
          : sql`AND c.id=${commandId} AND t.state IN ('dispatched','applied','superseded')`
      }
    LIMIT 2`);

  return rows.length === 1 ? rows[0] : null;
}

/** Capture the prompt before reading the vault. A later turn cannot inherit this reply. */
export async function memoryReplySigner(
  db: Db,
  runId: string,
): Promise<((scope: Scope, reply: unknown) => string | null) | null> {
  const owner = await promptBinding(db, runId);

  if (!owner) {
    logger.warn(
      { reason: "no_active_prompt" },
      "Memory consultation proof unavailable",
    );

    return null;
  }
  const binding = hash(JSON.stringify(owner));

  return (scope, reply) => {
    if (!(scope === "snippet" ? search : note).safeParse(reply).success) {
      logger.debug(
        { scope, reason: "no_returned_item" },
        "Memory consultation proof unavailable",
      );

      return null;
    }
    logger.info({ scope }, "Prepared memory reply proof");

    return signCursorPayload(namespace, {
      nonce: randomUUID(),
      binding,
      scope,
      result: hash(JSON.stringify(reply)),
    });
  };
}

const textBlock = z.strictObject({
  type: z.literal("text"),
  text: z.string().max(1024 * 1024),
});
const completed = z.object({
  sessionUpdate: z.literal("tool_call_update"),
  toolCallId: z.string().min(1).max(512),
  status: z.literal("completed"),
  truncated: z.literal(false).optional(),
  rawOutput: z.strictObject({
    isError: z.literal(false).optional(),
    _meta: z.strictObject({
      httpStatus: z.literal(200),
      operationId: z.uuid().optional(),
      maisterMemoryReceipt: z.string().max(2048),
    }),
    content: z.tuple([textBlock]),
  }),
  content: z
    .tuple([z.strictObject({ type: z.literal("content"), content: textBlock })])
    .optional(),
});

function verifiedDelivery(event: ExecutionEvent) {
  if (
    event.eventType !== "session.update" ||
    event.source !== "host" ||
    event.ingestDisposition !== "accepted" ||
    event.runSequence === null ||
    event.payload?.sessionName !== "default" ||
    event.payload.nodeAttemptId != null ||
    event.payload.contextReplay ||
    typeof event.payload.sourceCommandId !== "string"
  )
    return null;
  const update = event.payload.update;

  if (!update || typeof update !== "object" || !("rawOutput" in update))
    return null;
  const parsed = completed.safeParse(update);

  if (!parsed.success) {
    const raw = update.rawOutput;

    if (
      raw &&
      typeof raw === "object" &&
      "_meta" in raw &&
      raw._meta &&
      typeof raw._meta === "object" &&
      "maisterMemoryReceipt" in raw._meta
    )
      logger.warn(
        { reason: "incomplete_tool_reply" },
        "Rejected memory receipt",
      );

    return null;
  }
  const { rawOutput, content, toolCallId } = parsed.data;
  const text = rawOutput.content[0].text;

  if (content && content[0].content.text !== text) return null;
  const receipt = rawOutput._meta.maisterMemoryReceipt;

  try {
    const token = proof.safeParse(parseCursorPayload(namespace, receipt));

    if (!token.success || token.data.result !== hash(text)) {
      logger.warn(
        { reason: "reply_digest_mismatch" },
        "Rejected memory receipt",
      );

      return null;
    }
    const reply: unknown = JSON.parse(text);
    const { scope } = token.data;
    const items =
      scope === "snippet" ? search.parse(reply).hits : [note.parse(reply)];

    return {
      ...token.data,
      items,
      proofSha256: hash(token.data.nonce),
      commandId: event.payload.sourceCommandId,
      toolCallId,
    };
  } catch (error) {
    if (
      error instanceof InvalidKeysetCursorError ||
      error instanceof SyntaxError ||
      error instanceof z.ZodError
    ) {
      logger.warn({ reason: "invalid_proof" }, "Rejected memory receipt");

      return null;
    }
    throw error;
  }
}

type Receipt = typeof consultations.$inferInsert;

/** Record the ordered, delivered set, never the note text or the signed transport metadata. */
export async function recordMemoryConsultation(
  db: Db,
  event: ExecutionEvent,
): Promise<number> {
  const delivery = verifiedDelivery(event);

  if (!delivery) return 0;
  const owner = await promptBinding(db, event.runId, delivery.commandId);

  if (
    !owner ||
    hash(JSON.stringify(owner)) !== delivery.binding ||
    owner.hostId !== event.executionHostId ||
    owner.hostSessionId !== event.hostSessionId ||
    owner.assignmentId !== event.executionAssignmentId ||
    owner.assignmentEpoch !== event.assignmentEpoch ||
    (event.runSessionIncarnationId !== null &&
      owner.incarnationId !== event.runSessionIncarnationId)
  ) {
    logger.warn(
      { reason: "prompt_binding_mismatch" },
      "Rejected memory receipt",
    );

    return 0;
  }

  const ids = delivery.items.map((item) => item.revisionId);

  if (new Set(ids).size !== ids.length) return 0;
  const retained = await db
    .select({
      id: revisions.id,
      note: revisions.noteId,
      path: revisions.path,
      hash: revisions.contentSha256,
    })
    .from(revisions)
    .where(
      and(eq(revisions.vaultId, owner.vaultId), inArray(revisions.id, ids)),
    );
  const byId = new Map(retained.map((row) => [row.id, row]));
  const operationKey = hash(
    JSON.stringify([delivery.binding, delivery.toolCallId]),
  );
  const values: Receipt[] = [];

  for (const [itemOrdinal, item] of delivery.items.entries()) {
    const revision = byId.get(item.revisionId);

    if (
      !revision?.hash ||
      revision.note !== item.noteId ||
      revision.path !== item.path
    )
      return 0;
    const result = "snippet" in item ? item.snippet : item.content;
    const returnedSha256 = hash(result);

    if (
      "hash" in item &&
      (item.hash !== revision.hash ||
        (delivery.scope === "note" &&
          (returnedSha256 !== item.hash || item.nextCursor !== null)))
    )
      return 0;
    values.push({
      runId: owner.runId,
      vaultId: owner.vaultId,
      assignmentId: owner.assignmentId,
      assignmentEpoch: owner.assignmentEpoch,
      incarnationId: owner.incarnationId,
      turnId: owner.turnId,
      promptCommandId: owner.promptCommandId,
      operationKey,
      itemOrdinal,
      itemCount: ids.length,
      operationKind: delivery.scope === "snippet" ? "search" : "view",
      noteId: item.noteId,
      revisionId: item.revisionId,
      contentSha256: revision.hash,
      returnedScope: delivery.scope,
      returnedSha256,
      returnedBytes: Buffer.byteLength(result),
      resultSha256: delivery.result,
      proofSha256: delivery.proofSha256,
      receiptId: event.id,
      deliveredAt: event.occurredAt,
    });
  }

  return db.transaction(async (tx) => {
    const inserted = await tx
      .insert(consultations)
      .values(values)
      .onConflictDoNothing()
      .returning({ ordinal: consultations.itemOrdinal });

    if (inserted.length === values.length) {
      logger.debug(
        {
          evidence: delivery.scope === "snippet" ? "search_hit" : "consulted",
          scope: delivery.scope,
          items: values.length,
        },
        "memory-consultation-recorded",
      );

      return inserted.length;
    }
    const [existing] = await tx
      .select({
        count: consultations.itemCount,
        result: consultations.resultSha256,
        scope: consultations.returnedScope,
      })
      .from(consultations)
      .where(
        and(
          eq(consultations.runId, event.runId),
          eq(consultations.operationKey, operationKey),
          eq(consultations.itemOrdinal, 0),
        ),
      );

    if (
      inserted.length ||
      (existing &&
        (existing.count !== values.length ||
          existing.result !== delivery.result ||
          existing.scope !== delivery.scope))
    )
      throw new MaisterError(
        "CONFLICT",
        "Memory invocation already has a different verified result",
        { details: { reason: "memory_consultation_conflict" } },
      );

    // An exact replay or a previously consumed proof under another call cannot add evidence.
    return 0;
  });
}
