import "server-only";

import type { LocalPackage } from "@/lib/db/schema";
import type { Db as ExecutionDb } from "@/lib/execution-host/db";

import { randomUUID } from "node:crypto";

import { and, desc, eq, isNull } from "drizzle-orm";
import pino from "pino";

import { validateAndApplyFlowAssistantAction } from "./apply";
import {
  createMalformedActionResult,
  encodeFlowActionResultPayload,
  parseFlowActionResultPayload,
  parseAssistantActionBlocks,
  type FlowActionResultPayload,
  type ParsedAssistantActionBlocks,
} from "./protocol";

import * as schema from "@/lib/db/schema";
import { isMaisterError } from "@/lib/errors";
import { withWorkingDirLock } from "@/lib/local-packages/lock";
import { appendScratchMessage } from "@/lib/scratch-runs/messages";

type Db = any;

const log = pino({
  name: "studio/flow-assistant/turn",
  level: process.env.LOG_LEVEL ?? "info",
});

const { flowAssistantActions, scratchMessages } = schema as unknown as Record<
  string,
  any
>;

type FlowAssistantTurnIdentity = Readonly<{
  runId: string;
  localPackageId: string;
  lockGeneration: string;
  actionId: string;
}>;

export async function journalFlowAssistantTurnAction(
  tx: ExecutionDb,
  identity: FlowAssistantTurnIdentity & { assistantEventId: string },
): Promise<void> {
  const [message] = await tx
    .select({ id: schema.runMessages.id, content: schema.runMessages.content })
    .from(schema.runMessages)
    .where(
      and(
        eq(schema.runMessages.runId, identity.runId),
        isNull(schema.runMessages.nodeAttemptId),
        eq(schema.runMessages.role, "assistant"),
        eq(schema.runMessages.supervisorEventId, identity.assistantEventId),
      ),
    );

  if (!message) return;
  const parsed = parseAssistantActionBlocks(message.content);

  if (parsed.kind === "parsed")
    await journalParsedAction(tx, identity, message.id, parsed);
}

async function journalParsedAction(
  tx: ExecutionDb,
  identity: FlowAssistantTurnIdentity,
  messageId: string,
  parsed: Extract<ParsedAssistantActionBlocks, { kind: "parsed" }>,
): Promise<void> {
  await updateAssistantMessage({
    db: tx,
    messageId,
    content: visibleAssistantText(parsed.sanitizedText, parsed.kind),
  });
  await tx
    .insert(schema.flowAssistantActions)
    .values({
      id: identity.actionId,
      runId: identity.runId,
      localPackageId: identity.localPackageId,
      lockGeneration: identity.lockGeneration,
      messageId,
      action: parsed.action,
    })
    .onConflictDoNothing({ target: schema.flowAssistantActions.messageId });
}

async function loadJournalledAction(
  db: ExecutionDb,
  identity: FlowAssistantTurnIdentity,
): Promise<schema.FlowAssistantActionRow | undefined> {
  const [row] = await db
    .select()
    .from(schema.flowAssistantActions)
    .where(
      and(
        eq(schema.flowAssistantActions.id, identity.actionId),
        eq(schema.flowAssistantActions.runId, identity.runId),
        eq(schema.flowAssistantActions.localPackageId, identity.localPackageId),
        eq(schema.flowAssistantActions.lockGeneration, identity.lockGeneration),
      ),
    );

  return row;
}

export async function applyJournalledFlowAssistantTurnAction(args: {
  db: ExecutionDb;
  localPackage: LocalPackage;
  runId: string;
  actionId: string;
  lockGeneration: string;
  assertCanApply: () => Promise<void>;
}): Promise<FlowActionResultPayload | null> {
  const action = await loadJournalledAction(args.db, {
    ...args,
    localPackageId: args.localPackage.id,
  });

  if (!action) return null;
  if (action.result !== null)
    return parseFlowActionResultPayload(action.result);

  return applyJournalledAction({ ...args, intent: action });
}

export async function postProcessFlowAssistantTurn(args: {
  db: Db;
  localPackage: LocalPackage;
  runId: string;
  /** The turn's server-minted action id, also carried by its prompt owner. */
  actionId?: string;
  lockGeneration: string;
  assertCanApply: () => Promise<void>;
}): Promise<FlowActionResultPayload | null> {
  // A pending action from an earlier, interrupted turn is settled before this
  // turn's own message is read: extraction sanitizes the message, so without
  // durable intent that action would be lost rather than replayed.
  const recovered = await settlePendingFlowAssistantActions(args);

  if (args.actionId) {
    const recorded = await loadJournalledAction(args.db, {
      ...args,
      localPackageId: args.localPackage.id,
      actionId: args.actionId,
    });

    if (recorded) return parseFlowActionResultPayload(recorded.result);
  }
  const latest = await loadLatestAssistantMessage(args.db, args.runId);

  if (!latest) return recovered;

  log.debug(
    {
      localPackageId: args.localPackage.id,
      runId: args.runId,
      messageId: latest.id,
      byteLength: Buffer.byteLength(latest.content, "utf8"),
    },
    "flow assistant parse attempt",
  );

  const parsed = parseAssistantActionBlocks(latest.content);

  if (parsed.kind === "none") return recovered;

  // Sanitizing the message consumes the action. Retain it in the same
  // transaction so a crash before the package apply keeps a recoverable intent.
  if (parsed.kind === "malformed") {
    await updateAssistantMessage({
      db: args.db,
      messageId: latest.id,
      content: visibleAssistantText(parsed.sanitizedText, parsed.kind),
    });
    const result = createMalformedActionResult({
      issues: parsed.issueSummary,
    });

    await insertActionResultMessage({
      db: args.db,
      runId: args.runId,
      result,
    });
    log.warn(
      {
        localPackageId: args.localPackage.id,
        runId: args.runId,
        issueCount: result.issueCount,
      },
      "flow assistant malformed action hidden",
    );

    return result;
  }

  await args.db.transaction((tx: ExecutionDb) =>
    journalParsedAction(
      tx,
      {
        ...args,
        localPackageId: args.localPackage.id,
        actionId: args.actionId ?? randomUUID(),
      },
      latest.id,
      parsed,
    ),
  );

  log.info(
    {
      localPackageId: args.localPackage.id,
      runId: args.runId,
      actionId: parsed.action.actionId,
      operationCount: parsed.action.operations.length,
    },
    "flow assistant action extracted",
  );

  const [intent] = await args.db
    .select()
    .from(flowAssistantActions)
    .where(eq(flowAssistantActions.messageId, latest.id));

  return applyJournalledAction({ ...args, intent });
}

/** Apply one retained intent and settle it forward exactly once. */
async function applyJournalledAction(args: {
  db: Db;
  localPackage: LocalPackage;
  runId: string;
  assertCanApply: () => Promise<void>;
  intent: {
    id: string;
    state: string;
    action: Record<string, unknown>;
  };
}): Promise<FlowActionResultPayload | null> {
  if (args.intent.state !== "pending") return null;

  try {
    return await withWorkingDirLock(
      args.localPackage.id,
      async () => {
        const [current] = await args.db
          .select({ state: flowAssistantActions.state })
          .from(flowAssistantActions)
          .where(eq(flowAssistantActions.id, args.intent.id));

        if (current?.state !== "pending") return null;
        const applyResult = await validateAndApplyFlowAssistantAction({
          localPackage: args.localPackage,
          runId: args.runId,
          action: args.intent.action as never,
          assertCanApply: args.assertCanApply,
        });
        const settled = await settleAction({
          db: args.db,
          id: args.intent.id,
          state: applyResult.ok ? "applied" : "rejected",
          result: applyResult.result,
        });

        if (!settled) return null;
        await insertActionResultMessage({
          db: args.db,
          runId: args.runId,
          result: applyResult.result,
        });

        return applyResult.result;
      },
      args.db,
    );
  } catch (error) {
    if (
      !isMaisterError(error) ||
      error.code !== "CONFLICT" ||
      error.details?.reason !== "operation_in_progress"
    )
      throw error;
    log.info(
      {
        localPackageId: args.localPackage.id,
        runId: args.runId,
        actionId: args.intent.id,
      },
      "Flow Assistant action deferred while the package is being written",
    );

    return null;
  }
}

/** CAS out of `pending`; a competing settlement wins and this caller yields. */
async function settleAction(args: {
  db: Db;
  id: string;
  state: "applied" | "rejected" | "skipped";
  result?: FlowActionResultPayload;
}): Promise<boolean> {
  const rows = await args.db
    .update(flowAssistantActions)
    .set({
      state: args.state,
      completedAt: new Date(),
      ...(args.result ? { result: args.result } : {}),
    })
    .where(
      and(
        eq(flowAssistantActions.id, args.id),
        eq(flowAssistantActions.state, "pending"),
      ),
    )
    .returning({ id: flowAssistantActions.id });

  return rows.length > 0;
}

/** An action authorized by a lock generation that no longer holds is settled
 * `skipped`; the package is never edited by a superseded editor session. */
export async function settlePendingFlowAssistantActions(args: {
  db: Db;
  localPackage: LocalPackage;
  runId: string;
  lockGeneration: string;
  assertCanApply: () => Promise<void>;
}): Promise<FlowActionResultPayload | null> {
  const pending: Array<{
    id: string;
    state: string;
    lockGeneration: string;
    action: Record<string, unknown>;
  }> = await args.db
    .select()
    .from(flowAssistantActions)
    .where(
      and(
        eq(flowAssistantActions.runId, args.runId),
        eq(flowAssistantActions.state, "pending"),
      ),
    );
  let last: FlowActionResultPayload | null = null;

  for (const intent of pending) {
    if (intent.lockGeneration !== args.lockGeneration) {
      await settleAction({ db: args.db, id: intent.id, state: "skipped" });
      log.warn(
        {
          localPackageId: args.localPackage.id,
          runId: args.runId,
          actionId: intent.id,
        },
        "flow assistant action skipped by a newer lock generation",
      );
      continue;
    }
    last = (await applyJournalledAction({ ...args, intent })) ?? last;
  }

  return last;
}

async function loadLatestAssistantMessage(
  db: Db,
  runId: string,
): Promise<{ id: string; content: string } | null> {
  const rows: Array<{ id: string; content: string }> = await db
    .select({ id: scratchMessages.id, content: scratchMessages.content })
    .from(scratchMessages)
    .where(
      and(
        eq(scratchMessages.runId, runId),
        eq(scratchMessages.role, "assistant"),
      ),
    )
    .orderBy(desc(scratchMessages.sequence))
    .limit(1);

  return rows[0] ?? null;
}

async function updateAssistantMessage(args: {
  db: Db;
  messageId: string;
  content: string;
}): Promise<void> {
  await args.db
    .update(scratchMessages)
    .set({ content: args.content })
    .where(eq(scratchMessages.id, args.messageId));
}

async function insertActionResultMessage(args: {
  db: Db;
  runId: string;
  result: FlowActionResultPayload;
}): Promise<void> {
  await args.db.transaction((tx: ExecutionDb) =>
    appendScratchMessage(tx, {
      runId: args.runId,
      role: "system",
      content: encodeFlowActionResultPayload(args.result),
    }),
  );
}

function visibleAssistantText(
  text: string,
  kind: "parsed" | "malformed",
): string {
  if (text.trim()) return text.trim();

  return kind === "parsed"
    ? "I prepared a Flow update for MAIster to validate."
    : "I prepared an action, but MAIster could not read it.";
}
