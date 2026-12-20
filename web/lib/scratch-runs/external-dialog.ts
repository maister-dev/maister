import "server-only";
import type { Db } from "@/lib/execution-host/db";
import type { ExtCtx } from "@/lib/tokens/ext-handler";

import { sql } from "drizzle-orm";
import { NextResponse } from "next/server";
import pino from "pino";
import { z } from "zod";

import {
  consumeScratchInputDraftsInTx,
  externalScratchInputIdsSchema,
  loadSealedScratchInputDrafts,
} from "./external-inputs";
import {
  scratchError,
  scratchSnapshot,
  lockScratchReader,
  ownScratch,
  personalScope,
  scratchRows,
} from "./external-view";
import { sendScratchUserMessage } from "./service";

import { privateJson } from "@/lib/api/private-json";
import { getDb } from "@/lib/db/client";
import { isMaisterError, MaisterError } from "@/lib/errors";
import { contentDigest } from "@/lib/evaluations/digest";
import { runEventWakeBus } from "@/lib/execution-host/events/run-wake";
import { readBoundedJson } from "@/lib/http/bounded-json";
import {
  operationKey,
  qualifiedNativeUUID,
} from "@/lib/tokens/external-operation-key";
import { handleExt } from "@/lib/tokens/ext-handler";
import { admitOperatorMessage } from "@/lib/tokens/operator-admission";
import { publicWrite } from "@/lib/tokens/project-write";
import {
  issueCursor,
  readCursor,
  resyncRequired,
  snapshotRetention,
} from "@/lib/tokens/snapshot-cursor";

const log = pino({
  name: "scratch-dialog",
  level: process.env.LOG_LEVEL ?? "info",
});
const input = z.strictObject({
  clientMessageId: operationKey,
  turnId: z.string().min(1).max(256),
  message: z.string().trim().min(1).max(60000),
  inputIds: externalScratchInputIdsSchema.optional(),
});
const cursor = z.string().min(1).max(2048).optional();
const page = z.strictObject({
  cursor,
  limit: z
    .string()
    .regex(/^[1-9][0-9]?$|^100$/)
    .transform(Number)
    .optional(),
});
const wait = z.strictObject({
  cursor,
  timeoutSeconds: z
    .string()
    .regex(/^[1-9]$|^[12][0-9]$|^30$/)
    .transform(Number)
    .optional(),
});

type Reader = { db: Db; context: ExtCtx; runId: string };

// Once the native prompt intent commits, its command owner handles redrive.
// A long response must not keep the HTTP caller waiting for the model.
async function dispatch(args: Parameters<typeof sendScratchUserMessage>[0]) {
  let committed = false;

  await new Promise<void>((resolve, reject) => {
    void sendScratchUserMessage({
      ...args,
      onPromptCommitted() {
        committed = true;
        resolve();
      },
    }).then(
      () => resolve(),
      (error: unknown) => {
        if (!committed) {
          reject(error);

          return;
        }
        log.warn(
          {
            runId: args.runId,
            code: isMaisterError(error) ? error.code : "CRASH",
          },
          "Scratch prompt failed after admission",
        );
      },
    );
  });
}
async function send(
  { db, context, runId }: Reader,
  request: Request,
  endpoint: string,
  slug: string,
) {
  if (
    request.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !==
    "application/json"
  )
    return privateJson({ code: "CONFIG", message: "JSON required" }, 415);
  const parsed = input.safeParse(await readBoundedJson(request, 262144));

  if (
    !parsed.success ||
    parsed.data.clientMessageId.startsWith("scratch-ask:") ||
    request.headers.get("Idempotency-Key") !== parsed.data.clientMessageId
  )
    throw new MaisterError("CONFIG", "Use the same client message ID and key");
  const body = parsed.data;
  const destination =
    "/api/v1/ext/projects/" +
    encodeURIComponent(slug) +
    "/scratch-runs/" +
    encodeURIComponent(runId) +
    "/messages";
  const write = publicWrite({
    context,
    request,
    kind: "externalScratchSend",
    destination,
    body,
  });

  if (!write) throw new MaisterError("CONFIG", "Missing message key");
  await ownScratch(db, context, runId);
  const { ownerUserId } = personalScope(context);
  const inputIds = body.inputIds ?? [];
  const nativeRequestId = qualifiedNativeUUID(context.actor.tokenId, write);
  const response = await admitOperatorMessage({
    db,
    context,
    endpoint,
    runId,
    write,
    nativeKind: "scratch_message",
    send: async (_viaOperationId, reserveMessage, getOperationId) => {
      const uploadedFiles =
        inputIds.length > 0
          ? await loadSealedScratchInputDrafts(db, {
              tokenId: context.actor.tokenId,
              ownerUserId,
              projectId: context.projectId,
              runId,
              inputIds,
            })
          : [];

      return dispatch({
        runId,
        operatorUserId: ownerUserId,
        expectedTurnId: body.turnId,
        recordAccepted: async (tx: Db) => {
          await ownScratch(tx, context, runId);
          if (inputIds.length > 0) {
            await consumeScratchInputDraftsInTx(tx, {
              tokenId: context.actor.tokenId,
              ownerUserId,
              projectId: context.projectId,
              runId,
              inputIds,
              operationId: getOperationId() ?? nativeRequestId,
            });
          }
        },
        body: {
          content: body.message,
          requestId: nativeRequestId,
          attachments: [],
        },
        uploadedFiles,
        reserveMessage,
      });
    },
  });

  runEventWakeBus.wake(runId);

  return response;
}

async function transcript(
  { db, context, runId }: Reader,
  query: z.infer<typeof page>,
) {
  const scope = { ...personalScope(context), runId };
  const pos = query.cursor
    ? readCursor("scratch-page", scope, query.cursor)
    : null;
  const limit = query.limit ?? 25;

  return scratchSnapshot(db, async (tx) => {
    await lockScratchReader(tx, context);
    await ownScratch(tx, context, runId);
    const where = sql`m.run_id=${runId} AND m.role IN ('user','assistant') AND coalesce(m.via_operation_id,'') NOT LIKE 'scratch-ask:%'`;
    const {
      rows: [snapshot],
    } =
      await tx.execute(sql`SELECT md5(string_agg(m.id||':'||m.xmin::text||':'||coalesce(c.checkpoint_commit,''),',' ORDER BY m.sequence)) AS digest
 FROM run_messages m LEFT JOIN scratch_turn_checkpoints c ON c.run_id=m.run_id AND c.source_message_id=m.id WHERE ${where}`);
    const version = contentDigest(snapshot);

    if (query.cursor && (!pos || pos.version !== version))
      return resyncRequired();
    const { rows } = await tx.execute<{
      messageId: string;
      turnId: string | null;
      sequence: number;
      role: string;
      status: string;
      text: string;
      truncated: boolean;
      checkpointId: string | null;
    }>(sql`SELECT m.id AS "messageId",m.sequence,m.role,
 coalesce(m.delivery,'recorded') AS status,left(m.content,65536) AS text,length(m.content)>65536 AS truncated,
 c.source_message_id AS "checkpointId",
 CASE WHEN m.role='user' THEN m.id ELSE (
   SELECT coalesce(prompt.owner_ref->>'messageId',created.create_intent->'continuation'->>'sourceMessageId')
   FROM execution_events e
   JOIN execution_events accepted ON accepted.run_id=e.run_id AND accepted.execution_assignment_id=e.execution_assignment_id
     AND accepted.event_stream_id=e.event_stream_id AND accepted.host_session_id=e.host_session_id
     AND accepted.ingest_disposition='accepted' AND accepted.host_sequence<=e.host_sequence
     AND accepted.payload->>'phase'='accepted' AND accepted.payload->>'kind'='session.prompt'
   JOIN execution_commands prompt ON prompt.id=accepted.payload->>'commandId' AND prompt.run_id=m.run_id
     AND prompt.execution_assignment_id=e.execution_assignment_id AND prompt.kind='session.prompt' AND prompt.owner_kind='scratch_message'
   LEFT JOIN execution_events terminal ON terminal.id=prompt.terminal_event_id
   LEFT JOIN execution_commands created ON created.run_id=m.run_id AND created.execution_assignment_id=e.execution_assignment_id
     AND created.kind='session.create' AND created.state='succeeded' AND created.create_intent->'continuation'->>'kind'=prompt.owner_ref->>'variant'
   WHERE e.run_id=m.run_id AND e.run_sequence=m.first_supervisor_event_id::bigint AND e.ingest_disposition='accepted'
     AND (terminal.id IS NULL OR terminal.host_sequence>=e.host_sequence)
   ORDER BY accepted.host_sequence DESC LIMIT 1
 ) END AS "turnId"
 FROM run_messages m LEFT JOIN scratch_turn_checkpoints c ON c.run_id=m.run_id AND c.source_message_id=m.id WHERE ${where}
 AND m.sequence>${Number(pos?.anchor ?? -1)} ORDER BY m.sequence ASC LIMIT ${limit + 1}`);
    const items = rows.slice(0, limit).map((row) => ({
      ...row,
      turnId: row.turnId ?? undefined,
      text: row.text || undefined,
      checkpointId: row.checkpointId ?? undefined,
      selectionIds: row.truncated ? [] : [row.messageId],
    }));

    return privateJson({
      items,
      nextCursor:
        rows.length > limit
          ? issueCursor("scratch-page", scope, {
              version,
              anchor: String(items[limit - 1].sequence),
              expiresAt: pos?.expiresAt ?? Date.now() + snapshotRetention,
            })
          : undefined,
    });
  });
}

async function changed(
  reader: Reader,
  previous: string | undefined,
  timeout: number,
  signal: AbortSignal,
) {
  const { db, context, runId } = reader;
  const deadline = Date.now() + timeout;
  const scope = { ...personalScope(context), runId };

  for (;;) {
    const ctrl = new AbortController();
    const wake = runEventWakeBus.wait(
      runId,
      Math.max(1, Math.min(5000, deadline - Date.now())),
      AbortSignal.any([signal, ctrl.signal]),
    );

    try {
      const position = previous
        ? readCursor("scratch-turn", scope, previous)
        : null;
      const view = await scratchSnapshot(db, async (tx) => {
        await lockScratchReader(tx, context);

        return scratchRows(tx, context, { runId, limit: 1 });
      });

      if (previous && !position) return null;
      const data = z
        .object({ cursor: z.string() })
        .parse(await view.clone().json());
      const version = readCursor("scratch-turn", scope, data.cursor)?.version;

      if (!version) return null;
      const different = version !== position?.version;

      if (different || signal.aborted || Date.now() >= deadline)
        return {
          view,
          different,
          cursor: data.cursor,
          eventId: contentDigest([scope, version]),
        };
      await wake;
    } finally {
      ctrl.abort();
    }
  }
}

async function stream(reader: Reader, request: Request) {
  const ctrl = new AbortController();
  const signal = AbortSignal.any([request.signal, ctrl.signal]);
  let previous = request.headers.get("Last-Event-ID") ?? undefined;
  const initial = await changed(reader, previous, 0, signal);

  if (!initial) return resyncRequired();
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>(
    {
      start(controller) {
        if (!initial.different)
          controller.enqueue(encoder.encode(": ready\n\n"));
      },
      async pull(controller) {
        try {
          const next = await changed(reader, previous, 15000, signal);

          if (signal.aborted || !next) {
            controller.close();

            return;
          }
          if (next.different) {
            const { cursor, eventId } = next;

            controller.enqueue(
              encoder.encode(
                "id: " +
                  cursor +
                  "\ndata: " +
                  JSON.stringify({ type: "changed", cursor, eventId }) +
                  "\n\n",
              ),
            );
            previous = cursor;
          } else controller.enqueue(encoder.encode(": keep-alive\n\n"));
        } catch (error) {
          if (signal.aborted) return;
          log.info(
            {
              runId: reader.runId,
              reason: isMaisterError(error) ? error.code : "CRASH",
            },
            "Scratch stream closed",
          );
          if (!isMaisterError(error)) controller.error(error);
          else controller.close();
        }
      },
      cancel() {
        ctrl.abort();
      },
    },
    { highWaterMark: 0 },
  );

  return new NextResponse(body, {
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "private, no-store",
      Vary: "Authorization",
      "X-Accel-Buffering": "no",
    },
  });
}

export async function dialogResponse(
  request: Request,
  { slug, runId }: { slug: string; runId: string },
  action: "send" | "messages" | "wait" | "stream",
) {
  const db = getDb();
  const method = action === "send" ? "POST" : "GET";
  const endpoint =
    method +
    " /api/v1/ext/projects/[slug]/scratch-runs/[runId]/" +
    (action === "send" ? "messages" : action);

  return handleExt(
    request,
    {
      slug,
      db,
      method,
      endpoint,
      scopeLabel: action === "send" ? "scratch:message" : "scratch:read",
      publicCredentials: ["P"],
      successAuditInWork: action === "send",
    },
    async (context) => {
      const reader = { db, context, runId };

      try {
        const query = new URL(request.url).searchParams;
        const params = Object.fromEntries(query);

        if (Object.keys(params).length === query.size) {
          if (action === "messages") {
            const parsed = page.safeParse(params);

            if (parsed.success) return await transcript(reader, parsed.data);
          }
          if (action === "wait") {
            const parsed = wait.safeParse(params);

            if (parsed.success)
              return (
                (
                  await changed(
                    reader,
                    parsed.data.cursor,
                    (parsed.data.timeoutSeconds ?? 20) * 1000,
                    request.signal,
                  )
                )?.view ?? resyncRequired()
              );
          }
          if (!query.size && action === "stream")
            return await stream(reader, request);
          if (!query.size && action === "send")
            return await send(reader, request, endpoint, slug);
        }

        return privateJson({ code: "CONFIG", message: "Invalid query" }, 400);
      } catch (error) {
        return scratchError(error);
      }
    },
  );
}
