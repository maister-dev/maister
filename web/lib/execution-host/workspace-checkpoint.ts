import "server-only";

import type { Db } from "./db";
import type { ExecutionCommand } from "@/lib/db/schema";

import pino from "pino";
import { and, desc, eq, inArray, isNull, lte, sql } from "drizzle-orm";

import { WORKSPACE_GIT_CHECKPOINT_PREFIX, workspaceEvidenceDigest } from "../../../runtime/workspace-prepare";

import { workloadVariants } from "../../../runtime/execution-host-profile";
import { readActiveDeliveryLease } from "./enrollment/session-lease";
import { COMMAND_POLICY } from "@/lib/execution-host/deliverer-policy";
import { issueCommand } from "./ledger";
import { deterministicRuntimeObjectId } from "./runtime-objects";
import { assertWorkspaceRunAuthority } from "./workspace-input-authority";

import {
  executionAssignments,
  executionCommands,
  executionHosts,
  nodeAttempts,
  runs,
  workspaces,
} from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";

const log = pino({ name: "workspace-checkpoint" });

/** A relay can be picked up by another Web replica after its issuer loses the driver or workspace. */
export async function assertOutboundGitAuthority(
  db: Db, runId: string, assignmentId: string, hostId: string, handle: string, generation: number,
): Promise<void> {
  const lease = await readActiveDeliveryLease(db, hostId);
  if (!lease)
    throw new MaisterError(
      "EXECUTOR_UNAVAILABLE",
      "The execution host channel is unavailable",
      {
        details: { reason: "host_channel_unavailable", hostId },
      },
    );
  if (
    !lease.effectiveOperations.includes("sendWorkspaceGitCommand") ||
    !lease.effectiveOperations.includes(
      workloadVariants.sendWorkspaceGitCommand.token,
    )
  )
    throw new MaisterError("PRECONDITION", "The owner has no negotiated Git checkpoint channel", {
      details: { reason: "host_transport_operations_unavailable", hostId },
    });
  const [current] = await db.select({ id: runs.id }).from(runs)
    .innerJoin(workspaces, eq(workspaces.runId, runs.id))
    .innerJoin(executionAssignments, eq(executionAssignments.id, runs.executionAssignmentId))
    .where(and(
      eq(runs.id, runId), eq(runs.runKind, "flow"), inArray(runs.status, ["Running", "NeedsInput"]),
      isNull(runs.companyCancellationIntent), eq(runs.executionAssignmentId, assignmentId),
      sql`${runs.flowDriverLeaseExpiresAt} > clock_timestamp()`,
      eq(executionAssignments.runId, runId), eq(executionAssignments.executionHostId, hostId),
      eq(executionAssignments.state, "active"), isNull(executionAssignments.addressedStopRequestedAt),
      eq(executionAssignments.executionWorkspaceId, handle), eq(workspaces.ownershipKind, "host_owned"),
      eq(workspaces.executionHostId, hostId), eq(workspaces.executionWorkspaceId, handle),
      eq(workspaces.workspaceGeneration, generation), isNull(workspaces.removedAt),
    ));
  if (!current) throw staleCheckpoint();
}

export type AddressedGitOperation = Readonly<
  {
    runId: string;
    assignmentId: string;
    operationKey: string;
    assertDriver?: (tx: Db) => Promise<void>;
  } & (
    | { kind: "workspace.checkpoint" }
    | {
        kind: "workspace.restore";
        checkpointId: string;
        policy?: "fresh-attempt";
      }
  )
>;

function staleCheckpoint(): MaisterError {
  return new MaisterError(
    "CHECKPOINT",
    "Git operation requires the current owned workspace and checkpoint",
    {
      details: { reason: "workspace_checkpoint_unknown" },
    },
  );
}

function gitOperationId(runId: string, assignmentId: string, operationKey: string): string {
  return deterministicRuntimeObjectId({
    runId,
    sourceKey: `workspace-git:${assignmentId}:${operationKey}`,
    sha256: workspaceEvidenceDigest("workspace-git-v1"),
  });
}

export function attemptCheckpointKey(attemptId: string): string {
  return `attempt-checkpoint:${attemptId}`;
}

/** A gates-only return has no action of its own. Never search past a visit with missing evidence. */
export async function verifiedAttemptCheckpoint(
  db: Db, runId: string, nodeId: string,
): Promise<{ id: string; ref: string }> {
  const [attempt] = await db.select({
    id: nodeAttempts.id, ref: nodeAttempts.checkpointRef, assignmentId: nodeAttempts.executionAssignmentId,
  }).from(nodeAttempts).where(and(
    eq(nodeAttempts.runId, runId), eq(nodeAttempts.nodeId, nodeId),
    isNull(nodeAttempts.ownerUserId), sql`${nodeAttempts.actionCompletion}->>'source' IS DISTINCT FROM 'human_rework'`,
  )).orderBy(desc(nodeAttempts.attempt)).limit(1);
  if (attempt?.assignmentId) {
    const id = gitOperationId(runId, attempt.assignmentId, attemptCheckpointKey(attempt.id));
    if (attempt.ref === WORKSPACE_GIT_CHECKPOINT_PREFIX + id) {
      const [command] = await db.select({ id: executionCommands.id })
        .from(executionCommands)
        .innerJoin(workspaces, eq(workspaces.runId, executionCommands.runId))
        .where(and(
          eq(executionCommands.id, id), eq(executionCommands.runId, runId),
          eq(executionCommands.kind, "workspace.checkpoint"), eq(executionCommands.state, "succeeded"),
          eq(executionCommands.executionAssignmentId, attempt.assignmentId),
          eq(executionCommands.executionHostId, workspaces.executionHostId),
          eq(executionCommands.targetSessionId, workspaces.executionWorkspaceId),
          eq(workspaces.ownershipKind, "host_owned"), isNull(workspaces.removedAt),
          sql`${executionCommands.result}->>'checkpointId' = ${id}`,
          sql`${executionCommands.result}->'generation' = to_jsonb(${workspaces.workspaceGeneration})`,
        ));
      if (command) return { id, ref: attempt.ref };
    }
  }
  throw new MaisterError("PRECONDITION", "The last executable attempt has no verified checkpoint", {
    details: { reason: "workspace_checkpoint_unknown", runId, nodeId },
  });
}

/** Journal the exact checkpoint or restore before sending it to the execution host. */
export async function reserveWorkspaceGitOperation(
  db: Db,
  input: AddressedGitOperation,
): Promise<ExecutionCommand> {
  return db.transaction(async (tx) => {
    await input.assertDriver?.(tx);
    const [run] = await tx
      .select({ status: runs.status, assignmentId: runs.executionAssignmentId })
      .from(runs)
      .where(eq(runs.id, input.runId))
      .for("no key update");
    const [assignment] = await tx
      .select()
      .from(executionAssignments)
      .where(
        and(
          eq(executionAssignments.id, input.assignmentId),
          eq(executionAssignments.runId, input.runId),
        ),
      )
      .for("no key update");
    if (
      !run ||
      run.assignmentId !== input.assignmentId ||
      (run.status !== "Running" && run.status !== "NeedsInput") ||
      assignment?.state !== "active" ||
      assignment.addressedStopRequestedAt ||
      !assignment.executionWorkspaceId
    )
      throw staleCheckpoint();
    await assertWorkspaceRunAuthority(tx, input.runId);
    const [workspace] = await tx
      .select({ generation: workspaces.workspaceGeneration })
      .from(workspaces)
      .where(
        and(
          eq(workspaces.runId, input.runId),
          eq(workspaces.ownershipKind, "host_owned"),
          eq(workspaces.executionHostId, assignment.executionHostId),
          eq(workspaces.executionWorkspaceId, assignment.executionWorkspaceId),
          isNull(workspaces.removedAt),
        ),
      )
      .for("share");
    if (!workspace?.generation) throw staleCheckpoint();
    const generation = workspace.generation;
    const payload =
      input.kind === "workspace.restore"
        ? {
            generation,
            checkpointId: input.checkpointId,
            ...(input.policy ? { policy: input.policy } : {}),
          }
        : { generation };
    if (input.kind === "workspace.restore") {
      const [checkpoint] = await tx
        .select({ result: executionCommands.result })
        .from(executionCommands)
        .where(
          and(
            eq(executionCommands.id, input.checkpointId),
            eq(executionCommands.kind, "workspace.checkpoint"),
            eq(executionCommands.runId, input.runId),
            eq(executionCommands.executionHostId, assignment.executionHostId),
            lte(executionCommands.assignmentEpoch, assignment.epoch),
            eq(
              executionCommands.targetSessionId,
              assignment.executionWorkspaceId,
            ),
            eq(executionCommands.state, "succeeded"),
          ),
        );
      if (
        checkpoint?.result?.generation !== generation ||
        checkpoint.result.checkpointId !== input.checkpointId ||
        typeof checkpoint.result.tree !== "string" ||
        (input.policy === "fresh-attempt" && typeof checkpoint.result.baseTree !== "string")
      )
        throw new MaisterError("PRECONDITION", "The retained checkpoint cannot verify the requested workspace policy", {
          details: { reason: "workspace_checkpoint_unknown", runId: input.runId, checkpointId: input.checkpointId },
        });
    }
    const id = gitOperationId(input.runId, assignment.id, input.operationKey);
    const [existing] = await tx
      .select()
      .from(executionCommands)
      .where(eq(executionCommands.id, id));
    if (existing) {
      if (
        existing.kind !== input.kind ||
        existing.executionAssignmentId !== assignment.id ||
        existing.targetSessionId !== assignment.executionWorkspaceId ||
        workspaceEvidenceDigest(existing.payload) !==
          workspaceEvidenceDigest(payload)
      )
        throw staleCheckpoint();

      return existing;
    }
    const [host] = await tx
      .select()
      .from(executionHosts)
      .where(
        and(
          eq(executionHosts.id, assignment.executionHostId),
          isNull(executionHosts.retiredAt),
        ),
      );
    if (!host) throw staleCheckpoint();
    if (host.kind === "outbound") {
      if (!input.assertDriver)
        throw new MaisterError("PRECONDITION", "An outbound checkpoint requires the assigned Flow driver");
      await assertOutboundGitAuthority(tx, input.runId, assignment.id, host.id, assignment.executionWorkspaceId, generation);
    }
    const { row } = await issueCommand(tx, {
      id,
      host,
      assignment,
      kind: input.kind,
      payload,
      targetSessionId: assignment.executionWorkspaceId,
      maxAttempts: COMMAND_POLICY[input.kind].maxAttempts,
    });

    log.debug({
      runId: input.runId, commandId: id, kind: input.kind, operationKey: workspaceEvidenceDigest(input.operationKey),
      assignmentEpoch: assignment.epoch, generation,
    }, "reserved Git operation");
    return row;
  });
}
