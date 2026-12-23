import "server-only";

import type { ExecutionCommand, ExecutionHost } from "@/lib/db/schema";
import type { ExecutionHostTransport } from "@/lib/execution-host/contracts";
import type { Db } from "@/lib/execution-host/db";
import type { RunIsolationProjection } from "./run-projection-contract";

import { and, eq, inArray, ne, sql } from "drizzle-orm";
import pino from "pino";

import { CommandJsonError } from "../../../runtime/command-json";
import { parseIsolationRetirement } from "../../../runtime/execution-isolation";
import { workspaceEvidenceDigest } from "../../../runtime/workspace-prepare";

import { readRunIsolationProjection } from "./run-projection";
import { publishRunIsolationChanged } from "./run-projection-events";

import {
  executionCommands,
  executionEvents,
  executionIsolationBindings,
  runs,
} from "@/lib/db/schema";
import { pgErrorOf } from "@/lib/db/pg-error";
import { isMaisterError, MaisterError } from "@/lib/errors";
import { normalizeCommandReceiptV2 } from "@/lib/execution-host/command-receipt";
import {
  isTerminalCommandState,
  markFailed,
  markFenced,
} from "@/lib/execution-host/commands";
import { settleOwnedCreateReceipt } from "@/lib/execution-host/create-ack";
import { transportForExecutionHost } from "@/lib/execution-host/default-transport";
import { matchesCreateRejectionReceipt } from "@/lib/execution-host/events/create-rejection";
import { getHostById } from "@/lib/execution-host/hosts";
import {
  foldSessionIsolationRetirement,
  matchesStoredIsolationRetirement,
  readIsolationReceiptStore,
} from "@/lib/execution-host/isolation-retirement";
import { EXECUTION_HOST_PERMANENTLY_LOST } from "@/lib/execution-host/types";
import { foldWorkspaceIsolationRetirement } from "@/lib/execution-host/workspace-isolation-retirement";
import {
  assertWorkspaceReceipt,
  retainedWorkspaceWorkloadRequest,
} from "@/lib/execution-host/workspace-prepare-delivery";

const log = pino({
  name: "execution-isolation:retry-verification",
  level: process.env.LOG_LEVEL ?? "info",
});

const DEFAULT_VERIFY_TIMEOUT_MS = 5_000;
const MAX_CANDIDATES = 64;

export type RetryVerificationResult = Readonly<{
  status: 200 | 202;
  isolation: RunIsolationProjection;
}>;

export type RetryVerificationOptions = Readonly<{
  now?: () => Date;
  timeoutMs?: number;
  transportForHost?: (host: ExecutionHost) => ExecutionHostTransport;
}>;

async function withBoundedTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;

  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () =>
            reject(
              new MaisterError(
                "EXECUTOR_UNAVAILABLE",
                "Verification lookup timed out",
                { details: { reason: "execution_host_unavailable" } },
              ),
            ),
          timeoutMs,
        );
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

async function boundVerificationLocks(tx: Pick<Db, "execute">): Promise<void> {
  await tx.execute(sql`SET LOCAL lock_timeout = '500ms'`);
}

async function scheduleHeldRetries(
  db: Db,
  bindingIds: readonly string[],
  at: Date,
): Promise<boolean> {
  if (bindingIds.length === 0) return false;

  try {
    await db.transaction(async (tx) => {
      await boundVerificationLocks(tx);
      await tx
        .update(executionIsolationBindings)
        .set({ nextRetryAt: at })
        .where(
          and(
            inArray(executionIsolationBindings.id, bindingIds),
            eq(executionIsolationBindings.state, "held"),
            sql`(${executionIsolationBindings.claimToken} IS NULL OR ${executionIsolationBindings.claimExpiresAt} <= clock_timestamp())`,
          ),
        );
    });

    return false;
  } catch (error) {
    if (pgErrorOf(error)?.code === "55P03") return true;
    throw error;
  }
}

type WorkspaceCommandReceipt = NonNullable<
  Awaited<ReturnType<NonNullable<ExecutionHostTransport["getWorkspaceCommandReceipt"]>>>
>;
type TerminalWorkloadReceipt = Extract<
  WorkspaceCommandReceipt,
  { operationId: "stageCRunWorkload"; phase: "completed" | "rejected" }
>;

async function settleTerminalWorkspaceBinding(
  tx: Db,
  command: ExecutionCommand,
  binding: typeof executionIsolationBindings.$inferSelect,
  host: ExecutionHost,
  receipt: TerminalWorkloadReceipt,
): Promise<"retired" | "pending"> {
  if (!receipt.isolationRetirement) return "pending";

  if (command.state === "accepted" || command.state === "delivering") {
    await foldWorkspaceIsolationRetirement(
      tx,
      command,
      host.hostKey,
      receipt,
    );

    return "retired";
  }

  let intent: ReturnType<typeof retainedWorkspaceWorkloadRequest>["payload"]["isolationIntent"];

  try {
    assertWorkspaceReceipt(command, host.hostKey, receipt);
    intent = retainedWorkspaceWorkloadRequest(command, host.hostKey).payload
      .isolationIntent;
  } catch (error) {
    if (
      error instanceof CommandJsonError ||
      (isMaisterError(error) && error.code === "ACP_PROTOCOL")
    )
      return "pending";
    throw error;
  }
  const proof = parseIsolationRetirement(receipt.isolationRetirement);

  if (
    !intent ||
    command.attempts < 1 ||
    binding.ownerKind !== "workspace_command" ||
    binding.executionHostId !== command.executionHostId ||
    binding.hostKey !== intent.target.hostKey ||
    binding.hostStoreId !== intent.target.storeId ||
    binding.hostBootId !== intent.target.bootId ||
    binding.capabilityDigest !== intent.target.capabilityDigest ||
    binding.runId !== command.runId ||
    binding.assignmentId !== command.executionAssignmentId ||
    binding.assignmentEpoch !== command.assignmentEpoch ||
    binding.workspaceHandle !== intent.target.workspace?.id ||
    binding.workspaceGeneration !== intent.target.workspace?.generation ||
    binding.requestDigest !== receipt.requestSha256 ||
    binding.policyDigest !== intent.policyDigest ||
    binding.authorityDigest !== intent.authorityDigest ||
    workspaceEvidenceDigest(binding.isolationIntent) !==
      workspaceEvidenceDigest(intent) ||
    (binding.executionId !== null &&
      binding.executionId !== proof.executionId)
  )
    return "pending";

  if (binding.state === "retired") {
    return matchesStoredIsolationRetirement(binding, proof)
      ? "retired"
      : "pending";
  }

  await tx
    .update(executionIsolationBindings)
    .set({
      state: "retired",
      holdReason: null,
      executionId: proof.executionId ?? null,
      retirementKind: proof.reason,
      retirementDigest: proof.evidenceDigest,
      physicalRetiredAt: new Date(proof.observedAt),
      nextRetryAt: null,
      claimToken: null,
      claimExpiresAt: null,
    })
    .where(eq(executionIsolationBindings.id, binding.id));
  await publishRunIsolationChanged(tx, command.runId, binding.id, "retired");

  return "retired";
}

/**
 * Trigger immediate bounded verification for held or outstanding prior
 * isolation bindings on a Run without acquiring contended Run locks or
 * deleting unverified scopes.
 */
export async function retryRunIsolationVerification(
  db: Db,
  runId: string,
  options?: RetryVerificationOptions,
): Promise<RetryVerificationResult> {
  const now = options?.now ?? (() => new Date());
  const timeoutMs = options?.timeoutMs ?? DEFAULT_VERIFY_TIMEOUT_MS;
  const resolveTransport =
    options?.transportForHost ??
    ((host: ExecutionHost) => transportForExecutionHost(host));

  const candidates = await db
    .select({
      binding: executionIsolationBindings,
      command: executionCommands,
    })
    .from(executionIsolationBindings)
    .innerJoin(runs, eq(runs.id, executionIsolationBindings.runId))
    .innerJoin(
      executionCommands,
      eq(executionCommands.id, executionIsolationBindings.commandId),
    )
    .where(
      and(
        eq(executionIsolationBindings.runId, runId),
        ne(executionIsolationBindings.state, "retired"),
        sql`(${executionIsolationBindings.state} = 'held' OR ${executionIsolationBindings.assignmentId} IS DISTINCT FROM ${runs.executionAssignmentId})`,
      ),
    )
    .orderBy(executionCommands.createdAt, executionIsolationBindings.id)
    .limit(MAX_CANDIDATES);

  if (candidates.length === 0) {
    throw new MaisterError(
      "CONFLICT",
      "No held isolation scope requires verification",
      { details: { reason: "isolation_verification_not_held" } },
    );
  }

  const at = now();
  const heldIds = candidates
    .filter(({ binding }) => binding.state === "held")
    .map(({ binding }) => binding.id);

  let anyPending = await scheduleHeldRetries(db, heldIds, at);
  let anyHostUnavailable = false;

  for (const { binding, command } of candidates) {
    const host = await getHostById(db, binding.executionHostId);
    const storeId = host ? await readIsolationReceiptStore(db, host) : null;

    if (
      !host ||
      host.retiredAt ||
      host.readinessReason === EXECUTION_HOST_PERMANENTLY_LOST ||
      host.hostKey !== binding.hostKey ||
      storeId !== binding.hostStoreId
    ) {
      anyHostUnavailable = true;
      continue;
    }

    const transport = resolveTransport(host);

    if (binding.ownerKind === "acp_session") {
      let receipt;

      try {
        receipt = await withBoundedTimeout(
          transport.getCommandReceipt(command.id),
          timeoutMs,
        );
      } catch (error) {
        if (isMaisterError(error) && error.code === "EXECUTOR_UNAVAILABLE") {
          anyHostUnavailable = true;
          continue;
        }
        throw error;
      }

      if (!receipt?.evidenceV2?.isolationRetirement) {
        anyPending = true;
        continue;
      }

      try {
        const outcome = await db.transaction(async (tx) => {
          await boundVerificationLocks(tx);
          const [unlockedRun] = await tx
            .select({ id: runs.id })
            .from(runs)
            .where(eq(runs.id, runId))
            .for("update", { skipLocked: true });

          if (!unlockedRun) return "contended" as const;

          const [currentCommand] = await tx
            .select()
            .from(executionCommands)
            .where(eq(executionCommands.id, command.id))
            .for("update");
          const [currentBinding] = await tx
            .select()
            .from(executionIsolationBindings)
            .where(eq(executionIsolationBindings.id, binding.id))
            .for("update");

          if (!currentCommand || !currentBinding) return "pending" as const;
          if (currentBinding.state === "retired") return "retired" as const;

          const {
            rows: [clock],
          } = await tx.execute<{ now: Date | string }>(
            sql`SELECT clock_timestamp() AS now`,
          );
          const dbNow = new Date(clock.now);

          if (
            currentBinding.claimToken &&
            currentBinding.claimExpiresAt &&
            currentBinding.claimExpiresAt > dbNow
          )
            return "pending" as const;

          if (currentBinding.claimToken) {
            await tx
              .update(executionIsolationBindings)
              .set({ claimToken: null, claimExpiresAt: null })
              .where(eq(executionIsolationBindings.id, currentBinding.id));
          }

          if (currentCommand.terminalEventId && receipt.evidenceV2) {
            const [event] = await tx
              .select()
              .from(executionEvents)
              .where(eq(executionEvents.id, currentCommand.terminalEventId));

            if (
              !event ||
              !matchesCreateRejectionReceipt(event, receipt.evidenceV2)
            )
              return "pending" as const;
          }

          const folded = await foldSessionIsolationRetirement(tx, {
            commandId: currentCommand.id,
            host: { id: host.id, hostKey: host.hostKey, storeId },
            receipt,
            now: at,
          });

          if (folded !== "retired") return "pending" as const;

          if (currentCommand.attempts >= 1 && receipt.evidenceV2) {
            const observed = normalizeCommandReceiptV2(receipt.evidenceV2);

            if (
              observed.phase === "completed" &&
              observed.body.retired !== true &&
              !isTerminalCommandState(currentCommand.state)
            )
              await settleOwnedCreateReceipt(tx, currentCommand, observed, {
                logger: log,
                now: at,
              });
            if (observed.phase === "rejected") {
              const reject =
                observed.body.code === "FENCED" ? markFenced : markFailed;
              const state =
                observed.body.code === "FENCED" ? "fenced" : "failed";

              if (!isTerminalCommandState(currentCommand.state))
                await reject(
                  tx,
                  currentCommand.id,
                  currentCommand.attempts,
                  observed.body,
                  { logger: log, now: at, transportState: "acknowledged" },
                );
              if (!currentCommand.receiptEvidence)
                await tx
                  .update(executionCommands)
                  .set({ receiptEvidence: observed })
                  .where(
                    and(
                      eq(executionCommands.id, currentCommand.id),
                      eq(executionCommands.state, state),
                      sql`${executionCommands.receiptEvidence} IS NULL`,
                    ),
                  );
            }
          }

          return "retired" as const;
        });

        if (outcome !== "retired") anyPending = true;
      } catch (error) {
        if (pgErrorOf(error)?.code === "55P03") {
          anyPending = true;
          continue;
        }
        throw error;
      }
    } else if (binding.ownerKind === "workspace_command") {
      if (!transport.getWorkspaceCommandReceipt) {
        anyHostUnavailable = true;
        continue;
      }

      let receipt;

      try {
        receipt = await withBoundedTimeout(
          transport.getWorkspaceCommandReceipt(command.id),
          timeoutMs,
        );
      } catch (error) {
        if (isMaisterError(error) && error.code === "EXECUTOR_UNAVAILABLE") {
          anyHostUnavailable = true;
          continue;
        }
        throw error;
      }

      if (
        !receipt ||
        receipt.operationId !== "stageCRunWorkload" ||
        (receipt.phase !== "completed" && receipt.phase !== "rejected") ||
        !receipt.isolationRetirement
      ) {
        anyPending = true;
        continue;
      }

      try {
        const outcome = await db.transaction(async (tx) => {
          await boundVerificationLocks(tx);
          const [unlockedRun] = await tx
            .select({ id: runs.id })
            .from(runs)
            .where(eq(runs.id, runId))
            .for("update", { skipLocked: true });

          if (!unlockedRun) return "contended" as const;

          const [currentCommand] = await tx
            .select()
            .from(executionCommands)
            .where(eq(executionCommands.id, command.id))
            .for("update");
          const [currentBinding] = await tx
            .select()
            .from(executionIsolationBindings)
            .where(eq(executionIsolationBindings.id, binding.id))
            .for("update");

          if (!currentCommand || !currentBinding) return "pending" as const;
          if (currentBinding.state === "retired") return "retired" as const;

          return settleTerminalWorkspaceBinding(
            tx,
            currentCommand,
            currentBinding,
            host,
            receipt,
          );
        });

        if (outcome !== "retired") anyPending = true;
      } catch (error) {
        if (pgErrorOf(error)?.code === "55P03") {
          anyPending = true;
          continue;
        }
        throw error;
      }
    }
  }

  if (anyHostUnavailable && !anyPending) {
    const [remaining] = await db
      .select({ id: executionIsolationBindings.id })
      .from(executionIsolationBindings)
      .innerJoin(runs, eq(runs.id, executionIsolationBindings.runId))
      .where(
        and(
          eq(executionIsolationBindings.runId, runId),
          ne(executionIsolationBindings.state, "retired"),
          sql`(${executionIsolationBindings.state} = 'held' OR ${executionIsolationBindings.assignmentId} IS DISTINCT FROM ${runs.executionAssignmentId})`,
        ),
      )
      .limit(1);

    if (remaining) {
      throw new MaisterError(
        "EXECUTOR_UNAVAILABLE",
        "Original execution host is unavailable for isolation verification",
        { details: { reason: "execution_host_unavailable" } },
      );
    }
  }

  const [stillUnverified] = await db
    .select({ id: executionIsolationBindings.id })
    .from(executionIsolationBindings)
    .innerJoin(runs, eq(runs.id, executionIsolationBindings.runId))
    .where(
      and(
        eq(executionIsolationBindings.runId, runId),
        ne(executionIsolationBindings.state, "retired"),
        sql`(${executionIsolationBindings.state} = 'held' OR ${executionIsolationBindings.assignmentId} IS DISTINCT FROM ${runs.executionAssignmentId})`,
      ),
    )
    .limit(1);

  const isolation = await readRunIsolationProjection(db, runId);

  return {
    status: stillUnverified || anyPending ? 202 : 200,
    isolation,
  };
}
