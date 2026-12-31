import "server-only";

import type { Logger } from "pino";
import type { ExecutionCommand } from "@/lib/db/schema";
import type { ExecutionHosts } from "./client/types";
import type { Db } from "./db";

import {
  and,
  desc,
  eq,
  gt,
  inArray,
  isNotNull,
  isNull,
  ne,
  or,
  sql,
} from "drizzle-orm";

import {
  executionAssignments,
  executionCommands,
  executionIsolationBindings as bindings,
  projectAgentConversationTurns as turns,
  runs,
} from "@/lib/db/schema";
import { isMaisterError } from "@/lib/errors";

import { createExecutionHosts } from "./client";
import { createReceiptRequestDigest } from "./command-receipt";
import { readCreateIntent } from "./create-intent-contract";
import { transportForExecutionHost } from "./default-transport";
import { getHostById } from "./hosts";
import { redactPrivateLogger } from "./private-logger";
import { readIsolationReceiptStore } from "./isolation-retirement";
import { foldProtectedCreateReceipt } from "./protected-create-receipt";
import {
  lockCurrentSessionAssignment,
  staleSessionBinding,
} from "./session-binding";

export type CreateStopAuthority = Readonly<{
  hosts: ExecutionHosts;
  authorize: (tx: Db) => Promise<void>;
}>;

/** A live address comes only from the original accepted receipt. DELETE
 * acknowledges teardown, but only the original create can prove retirement. */
export async function stopProtectedCreate(
  db: Db,
  command: ExecutionCommand,
  authority: CreateStopAuthority,
  baseLogger: Logger,
): Promise<"waiting" | "retired" | "stopped"> {
  if (command.state === "failed" || command.state === "fenced") {
    const [binding] = await db
      .select({ state: bindings.state })
      .from(bindings)
      .where(eq(bindings.commandId, command.id));

    if (binding?.state === "retired") return "retired";
  }
  const host = await getHostById(db, command.executionHostId);

  if (!host || host.retiredAt) return "waiting";
  const { intent, envelope } = readCreateIntent(command, host.hostKey);
  const logger = intent.owner.variant === "project_agent_conversation"
    ? redactPrivateLogger(baseLogger) : baseLogger;
  const target = intent.isolationIntent?.target;

  if (!target || (await readIsolationReceiptStore(db, host)) !== target.storeId)
    return "waiting";
  const transport = transportForExecutionHost(host, authority.hosts.transport);
  const receipt = await transport.getCommandReceipt(command.id);
  const evidence = receipt?.evidenceV2;
  const pending = evidence?.pendingCreate;

  if (evidence?.isolationRetirement) {
    const folded = await foldProtectedCreateReceipt(
      db,
      command,
      host,
      receipt,
      { logger, now: new Date() },
    );

    return folded === "retired" ? "retired" : "waiting";
  }
  if (
    !pending ||
    evidence.phase !== "accepted" ||
    evidence.kind !== "session.create" ||
    evidence.commandId !== command.id ||
    evidence.runId !== command.runId ||
    evidence.assignmentId !== command.executionAssignmentId ||
    evidence.assignmentEpoch !== command.assignmentEpoch ||
    evidence.hostKey !== host.hostKey ||
    pending.storeId !== target.storeId ||
    pending.bootId !== target.bootId ||
    host.lastBootId !== target.bootId ||
    evidence.requestSha256 !== createReceiptRequestDigest(envelope)
  )
    return "waiting";

  const client = await authority.hosts.forAssignment({
    id: command.executionAssignmentId,
  });
  const deleted = await client.deleteSession(pending.hostSessionId, {
    async assertCommit(tx) {
      const assignment = await lockCurrentSessionAssignment(tx, {
        runId: command.runId,
        assignmentId: command.executionAssignmentId,
      });

      const createOwner = intent.owner;
      const [privateStop] = createOwner.variant === "project_agent_conversation"
        ? await tx.select({id: turns.runId}).from(turns)
          .where(and(eq(turns.runId, command.runId),eq(turns.conversationId,createOwner.conversationId),
            isNotNull(turns.stopRequestedAt),isNull(turns.settledAt))).for("share")
        : [];
      if (
        !assignment ||
        (createOwner.variant === "project_agent_conversation"
          ? createOwner.turnRunId !== command.runId || !privateStop
          : !assignment.addressedStopRequestedAt) ||
        assignment.epoch !== command.assignmentEpoch ||
        assignment.executionHostId !== host.id
      )
        throw staleSessionBinding(command.runId, command.executionAssignmentId);
      await authority.authorize(tx);
      const [owner] = await tx
        .select({ id: bindings.id })
        .from(bindings)
        .where(
          and(
            eq(bindings.commandId, command.id),
            eq(bindings.requestDigest, intent.requestSha256),
            eq(bindings.hostKey, host.hostKey),
            eq(bindings.hostStoreId, pending.storeId),
            eq(bindings.hostBootId, pending.bootId),
            ne(bindings.state, "retired"),
          ),
        )
        .for("no key update");

      if (!owner)
        throw staleSessionBinding(command.runId, command.executionAssignmentId);
    },
  });
  const terminal = await transport.getCommandReceipt(command.id);
  const folded = await foldProtectedCreateReceipt(db, command, host, terminal, {
    logger,
    now: new Date(),
  });

  if (folded !== "retired") return "waiting";

  return deleted.outcome === "terminated" ? "stopped" : "retired";
}

const CREATE_STOP_BATCH = 16;
type CreateStopCursor = Readonly<{ requestedAt: string; commandId: string }>;
const createStopPositions = {
  agent: new WeakMap<Db, CreateStopCursor>(),
  flow: new WeakMap<Db, CreateStopCursor>(),
};

/** Retry one receipt read per interrupted operator Stop, independently of
 * the ready-to-finalize batch. A legacy peer without an address never makes
 * the worker wait for the interactive Stop deadline or spend a ready slot.
 */
export async function recoverProtectedCreateStops(
  db: Db,
  kind: "flow" | "agent",
  authorize: (
    reader: Db,
    claim: Readonly<{
      projectId: string | null;
      requestedBy: string;
      runId: string;
    }>,
  ) => Promise<void>,
  logger: Logger,
): Promise<void> {
  // Walk backwards so new arrivals cannot push an older Stop out of reach.
  // Keep PostgreSQL timestamp precision across the page boundary.
  const positions = createStopPositions[kind];
  const after = positions.get(db);
  const requestedAt = executionAssignments.addressedStopRequestedAt;
  const page = await db
    .select({
      command: executionCommands,
      projectId: runs.projectId,
      requestedBy: executionAssignments.addressedStopRequestedBy,
      requestedAt: sql<string>`${requestedAt}::text`,
    })
    .from(executionAssignments)
    .innerJoin(
      runs,
      and(
        eq(runs.id, executionAssignments.runId),
        eq(runs.executionAssignmentId, executionAssignments.id),
      ),
    )
    .innerJoin(
      executionCommands,
      eq(executionCommands.executionAssignmentId, executionAssignments.id),
    )
    .innerJoin(bindings, eq(bindings.commandId, executionCommands.id))
    .where(
      and(
        eq(runs.runKind, kind),
        isNull(runs.agentConversationId),
        eq(executionAssignments.state, "active"),
        isNotNull(requestedAt),
        after && sql`(${requestedAt}, ${executionCommands.id}) <
          (${after.requestedAt}::timestamptz, ${after.commandId})`,
        isNotNull(executionAssignments.addressedStopRequestedBy),
        eq(executionCommands.kind, "session.create"),
        gt(executionCommands.attempts, 0),
        isNull(executionCommands.retiredAt),
        eq(bindings.ownerKind, "acp_session"),
        isNull(bindings.appliedAt),
        ne(bindings.state, "retired"),
        or(
          inArray(executionCommands.state, [
            "queued",
            "delivering",
            "accepted",
          ]),
          inArray(executionCommands.transportState, [
            "unknown",
            "reconciliation_required",
          ]),
        ),
      ),
    )
    .orderBy(desc(requestedAt), desc(executionCommands.id))
    .limit(CREATE_STOP_BATCH + 1);
  const pending = page.slice(0, CREATE_STOP_BATCH);

  // An overlapping sweep may already have advanced on this database.
  if (positions.get(db) !== after) return;
  if (page.length > CREATE_STOP_BATCH) {
    const last = pending[CREATE_STOP_BATCH - 1]!;

    positions.set(db, { requestedAt: last.requestedAt, commandId: last.command.id });
  } else {
    positions.delete(db);
  }
  if (!pending.length) return;
  const hosts = createExecutionHosts({ db });

  await Promise.all(
    pending.map(async ({ command, projectId, requestedBy }) => {
      if (!requestedBy || !command.createIntent?.isolationIntent) return;
      const claim = { projectId, requestedBy, runId: command.runId };
      try {
        await authorize(db, claim);
        await stopProtectedCreate(
          db,
          command,
          {
            hosts,
            authorize: (tx) => authorize(tx, claim),
          },
          logger,
        );
      } catch (error) {
        logger.warn(
          {
            commandId: command.id,
            runId: command.runId,
            code: isMaisterError(error) ? error.code : "CRASH",
            reason: isMaisterError(error) ? error.details?.reason : undefined,
          },
          "protected create Stop recovery deferred",
        );
      }
    }),
  );
}
