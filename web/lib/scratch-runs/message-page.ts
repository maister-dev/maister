import "server-only";

import type { Db } from "@/lib/execution-host/db";
import type { ScratchDetail } from "./dialog";

import {
  and,
  asc,
  desc,
  eq,
  gt,
  inArray,
  isNull,
  lt,
  or,
  sql,
} from "drizzle-orm";

import { isScratchTranscriptClearCommand } from "./commands";

import {
  scratchTranscriptAssistantPredicate,
  scratchTranscriptClearPredicate,
} from "@/lib/db/scratch-transcript-predicates";
import { scratchAttachments, scratchMessages } from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import { parseQuickReplies } from "@/lib/run-transcript/transcript";

type PageRequest = {
  limit: number;
  before: number | null;
  after: number | null;
};

const messageColumns = {
  id: scratchMessages.id,
  runId: scratchMessages.runId,
  sequence: scratchMessages.sequence,
  role: scratchMessages.role,
  content: scratchMessages.content,
  supervisorEventId: scratchMessages.supervisorEventId,
  createdAt: scratchMessages.createdAt,
  delivery: scratchMessages.delivery,
  viaOperationId: scratchMessages.viaOperationId,
  projectionToolKey: scratchMessages.projectionToolKey,
  hasCheckpoint: sql<boolean>`EXISTS (SELECT 1 FROM scratch_turn_checkpoints checkpoint
    WHERE checkpoint.run_id=${scratchMessages.runId} AND checkpoint.source_message_id=${scratchMessages.id})`,
};

type MessageRow = Pick<
  typeof scratchMessages.$inferSelect,
  Exclude<keyof typeof messageColumns, "hasCheckpoint">
> & { hasCheckpoint: boolean };
type TranscriptRows = {
  messages: MessageRow[];
  attachments: (typeof scratchAttachments.$inferSelect)[];
  page: Omit<NonNullable<ScratchDetail["messagePage"]>, "activeAsk"> | null;
};

function queryInteger(
  params: URLSearchParams,
  key: string,
  min: number,
  max: number,
): number | null {
  const values = params.getAll(key);

  if (values.length === 0) return null;
  const value = Number(values[0]);

  if (
    values.length !== 1 ||
    !/^(0|[1-9]\d*)$/.test(values[0]!) ||
    value < min ||
    value > max
  )
    throw new MaisterError(
      "CONFIG",
      `Invalid ${key}: expected one integer from ${min} to ${max}`,
    );

  return value;
}

export function scratchMessagePageRequest(
  request: Request,
): PageRequest | null {
  const params = new URL(request.url).searchParams;
  const limit = queryInteger(params, "messageLimit", 1, 100);
  const before = queryInteger(params, "beforeSequence", 0, 2_147_483_647);
  const after = queryInteger(params, "afterSequence", 0, 2_147_483_647);

  if (before !== null && after !== null)
    throw new MaisterError(
      "CONFIG",
      "Specify either beforeSequence or afterSequence",
    );
  if (limit === null) {
    if (before !== null || after !== null)
      throw new MaisterError(
        "CONFIG",
        "A message sequence cursor requires messageLimit",
      );

    return null;
  }

  return { limit, before, after };
}

export function scratchVisibleMessageContent(row: {
  content: string;
  viaOperationId?: string | null;
}): string {
  return row.viaOperationId?.startsWith("scratch-ask:") ? "" : row.content;
}

export async function readScratchTranscript(
  db: Db,
  runId: string,
  request: PageRequest | null,
): Promise<TranscriptRows> {
  const run = eq(scratchMessages.runId, runId);
  const attachmentRun = eq(scratchAttachments.runId, runId);

  if (!request) {
    const [messages, attachments] = await Promise.all([
      db.select(messageColumns).from(scratchMessages).where(run),
      db
        .select()
        .from(scratchAttachments)
        .where(attachmentRun)
        .orderBy(
          sql`${scratchAttachments.ordinal} ASC NULLS LAST`,
          asc(scratchAttachments.createdAt),
          asc(scratchAttachments.id),
        ),
    ]);

    return {
      messages: messages.toSorted((a, b) => a.sequence - b.sequence),
      attachments,
      page: null,
    };
  }

  const { limit, before, after } = request;
  const sequence = scratchMessages.sequence;
  const scope = and(run, isNull(scratchMessages.nodeAttemptId));
  const rows = await db
    .select(messageColumns)
    .from(scratchMessages)
    .where(
      and(
        scope,
        before === null ? undefined : lt(sequence, before),
        after === null ? undefined : gt(sequence, after),
      ),
    )
    .orderBy(after === null ? desc(sequence) : asc(sequence))
    .limit(limit + 1);
  const messages = rows.slice(0, limit);

  if (after === null) messages.reverse();
  const first = messages[0]?.sequence;
  const last = messages.at(-1)?.sequence;
  const hasMore = rows.length > limit;
  const hasNewer =
    before !== null && last !== undefined ? gt(sequence, last) : undefined;
  const hasOlder =
    after !== null && first !== undefined ? lt(sequence, first) : undefined;
  // Only the opposite edge needs another index probe. The requested direction
  // already has its continuation witness in the extra row.
  const opposite = hasNewer ?? hasOlder;
  const latestPage = before === null && after === null;
  const coversHistory = latestPage && !hasMore;
  const visibleAssistant = latestPage
    ? messages.findLast((row) => row.role === "assistant")
    : undefined;
  const visibleClear = latestPage
    ? messages.findLast(
        (row) =>
          row.role === "user" &&
          isScratchTranscriptClearCommand(scratchVisibleMessageContent(row)),
      )
    : undefined;
  const [attachments, oppositeRows, clear, latestAssistant] = await Promise.all(
    [
      db
        .select()
        .from(scratchAttachments)
        .where(
          and(
            attachmentRun,
            or(
              isNull(scratchAttachments.messageId),
              inArray(
                scratchAttachments.messageId,
                messages.map(({ id }) => id),
              ),
            ),
          ),
        )
        .orderBy(
          sql`${scratchAttachments.ordinal} ASC NULLS LAST`,
          asc(scratchAttachments.createdAt),
          asc(scratchAttachments.id),
        ),
      opposite
        ? db
            .select({ sequence })
            .from(scratchMessages)
            .where(and(scope, opposite))
            .limit(1)
        : [],
      visibleClear || coversHistory
        ? []
        : db
            .select({ sequence })
            .from(scratchMessages)
            .where(and(run, scratchTranscriptClearPredicate(scratchMessages)))
            .orderBy(desc(sequence))
            .limit(1),
      visibleAssistant || coversHistory
        ? []
        : db
            .select({
              content: scratchMessages.content,
              viaOperationId: scratchMessages.viaOperationId,
            })
            .from(scratchMessages)
            .where(
              and(run, scratchTranscriptAssistantPredicate(scratchMessages)),
            )
            .orderBy(desc(sequence))
            .limit(1),
    ],
  );
  const assistant = visibleAssistant ?? latestAssistant[0];

  return {
    messages,
    attachments,
    page: {
      nextBeforeSequence: (after === null ? hasMore : oppositeRows.length > 0)
        ? (first ?? null)
        : null,
      nextAfterSequence: (after !== null ? hasMore : oppositeRows.length > 0)
        ? (last ?? null)
        : null,
      latestClearSequence: visibleClear?.sequence ?? clear[0]?.sequence ?? null,
      quickReplies: assistant
        ? parseQuickReplies(scratchVisibleMessageContent(assistant))
        : [],
    },
  };
}
