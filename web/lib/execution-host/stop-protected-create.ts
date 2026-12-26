import "server-only";

import type { Logger } from "pino";
import type { ExecutionCommand } from "@/lib/db/schema";
import type { ExecutionHosts } from "./client/types";
import type { Db } from "./db";

import { and, eq, ne } from "drizzle-orm";

import { executionIsolationBindings as bindings } from "@/lib/db/schema";

import { createReceiptRequestDigest } from "./command-receipt";
import { readCreateIntent } from "./create-intent-contract";
import { transportForExecutionHost } from "./default-transport";
import { getHostById } from "./hosts";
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
  logger: Logger,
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

      if (
        !assignment?.addressedStopRequestedAt ||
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
