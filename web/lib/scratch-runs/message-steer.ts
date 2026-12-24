import "server-only";

import type { BoundClient, ExecutionHosts } from "@/lib/execution-host";
import type { PreparedSteer } from "@/lib/execution-host/client";
import type { Db as ExecutionDb } from "@/lib/execution-host/db";
import type { scratchPromptContentBlocks } from "@/lib/scratch-runs/attachments";

import { and, desc, eq } from "drizzle-orm";

import { wakeQueuedScratchDispatch } from "./queued-dispatch";
import { log, type ScratchMessageDelivery } from "./service-types";

import { executionCommands, runMessages } from "@/lib/db/schema";
import { isMaisterError } from "@/lib/errors";
import { canSteerPrompt } from "@/lib/execution-host/steer-admission";
import {
  settleSteerCommand,
  steerRefusalReason,
} from "@/lib/execution-host/steer-settlement";

/** ADR-182 D-D1/D-D2: the running turn a busy message can be steered into —
 * the run's newest owned scratch prompt, accepted on the current assignment and
 * session, on an incarnation that advertised steering. Anything else queues. */
export async function prepareBusyScratchSteer(
  tx: ExecutionDb,
  input: {
    runId: string;
    assignmentId: string | null;
    hostSessionId: string;
    client: BoundClient;
    contentBlocks: NonNullable<ReturnType<typeof scratchPromptContentBlocks>>;
  },
): Promise<(PreparedSteer & { parentCommandId: string }) | null> {
  if (!input.assignmentId || input.client.assignment.id !== input.assignmentId)
    return null;
  const [parent] = await tx
    .select()
    .from(executionCommands)
    .where(
      and(
        eq(executionCommands.runId, input.runId),
        eq(executionCommands.kind, "session.prompt"),
        eq(executionCommands.ownerKind, "scratch_message"),
        eq(executionCommands.state, "accepted"),
        eq(executionCommands.executionAssignmentId, input.assignmentId),
        eq(executionCommands.targetSessionId, input.hostSessionId),
      ),
    )
    .orderBy(desc(executionCommands.createdAt))
    .limit(1);
  const incarnationId = (parent?.ownerRef as { incarnationId?: unknown } | null)
    ?.incarnationId;

  if (!parent || typeof incarnationId !== "string") return null;
  if (!(await canSteerPrompt(tx, input.client.host, parent, incarnationId)))
    return null;
  const prepared = await input.client.prepareSteer(tx, input.hostSessionId, {
    contentBlocks: input.contentBlocks,
    parentCommandId: parent.id,
  });

  return { ...prepared, parentCommandId: parent.id };
}

/** Deliver a busy-arm steer after its intent committed; the settlement runs in
 * the transaction that writes the ledger's terminal state. */
export async function deliverBusyScratchSteer(
  db: ExecutionDb,
  runId: string,
  messageId: string,
  steer: PreparedSteer,
  executionHosts?: ExecutionHosts,
): Promise<ScratchMessageDelivery> {
  const command = { id: steer.commandId, runId };
  let settled = false;

  try {
    await steer.deliver({
      onAck: async (tx) => {
        await settleSteerCommand(tx, command, { kind: "injected" });
        settled = true;
      },
      onReject: async (tx, error) => {
        await settleSteerCommand(tx, command, {
          kind: "refused",
          reason: steerRefusalReason(error),
        });
        settled = true;
      },
    });
  } catch (err) {
    if (!settled) {
      log.warn(
        {
          runId,
          messageId,
          commandId: steer.commandId,
          code: isMaisterError(err) ? err.code : "UNKNOWN",
          reason: isMaisterError(err) ? (err.details?.reason ?? null) : null,
        },
        "scratch-steer-outcome-pending",
      );

      return "steered";
    }
  }
  const [row] = await db
    .select({ delivery: runMessages.delivery })
    .from(runMessages)
    .where(eq(runMessages.id, messageId));

  if (row?.delivery !== "queued") return "steered";
  log.info(
    { runId, messageId, reason: "steer_refused" },
    "scratch-message-queued",
  );
  wakeQueuedScratchDispatch(db, runId, executionHosts);

  return "queued";
}
