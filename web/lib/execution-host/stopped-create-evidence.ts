import "server-only";

import type { ExecutionCommand } from "@/lib/db/schema";
import type { Db } from "./db";

import { and, eq, inArray, isNotNull, isNull, or } from "drizzle-orm";

import { hasSessionCreateQuiescence } from "../../../runtime/session-create-quiescence";
import {
  executionAssignments,
  executionCommands,
  executionHosts,
  executionIsolationBindings,
  runs,
  runSessionIncarnations,
  runSessions,
} from "@/lib/db/schema";
import { isMaisterError } from "@/lib/errors";

import { readCreateIntent } from "./create-intent-contract";
import {
  matchSessionIsolationRetirement,
  matchesStoredIsolationRetirement,
  matchesUnsentSessionRetirement,
} from "./isolation-retirement";
import { wasProvenUnsent } from "./outbound-command-continuity";

/** Direct inventory can outlive the assignment. Ordinary creates have no
 * isolation binding, so require the exact local pre-POST fence and its intent. */
function matchesOrdinaryCreateFence(
  command: ExecutionCommand,
  hostKey: string,
): boolean {
  const details = command.lastError?.details;

  if (
    command.attempts < 1 ||
    !wasProvenUnsent(command) ||
    command.retiredAt ||
    command.receiptEvidence ||
    command.terminalEventId ||
    command.result ||
    command.lastError?.isolationRetirement ||
    command.lastError?.code !== "CONFLICT" ||
    !details ||
    typeof details !== "object" ||
    !("reason" in details) ||
    !("commandId" in details) ||
    details.commandId !== command.id
  )
    return false;
  const fenced =
    command.state === "fenced" && details.reason === "assignment_fenced";
  const stopped =
    command.state === "failed" &&
    details.reason === "addressed_stop_before_session_delivery" &&
    command.lastError.reason === details.reason;

  if (!fenced && !stopped) return false;
  try {
    const { intent } = readCreateIntent(command, hostKey);

    return !intent.isolationIntent;
  } catch (error) {
    if (isMaisterError(error)) return false;
    throw error;
  }
}

/** A rejected or unsent create has no session lifecycle. Only the addressed Stop that
 * owns this assignment may substitute its exact pre-application retirement.
 * Earlier epochs can retain checkpointed incarnations and their ACP handles.
 */
export async function hasRetiredStoppedCreate(
  db: Db,
  run: Readonly<{ id: string; executionAssignmentId: string | null }>,
): Promise<boolean> {
  const assignmentId = run.executionAssignmentId;

  if (!assignmentId) return false;
  const [incarnation] = await db
    .select({ id: runSessionIncarnations.id })
    .from(runSessionIncarnations)
    .where(
      and(
        eq(runSessionIncarnations.runId, run.id),
        or(
          eq(runSessionIncarnations.executionAssignmentId, assignmentId),
          isNull(runSessionIncarnations.executionAssignmentId),
          inArray(runSessionIncarnations.state, ["created", "active"]),
        ),
      ),
    )
    .limit(1);
  if (incarnation) return false;
  const [bound] = await db
    .select({ id: runSessions.id })
    .from(runSessions)
    .where(
      and(
        eq(runSessions.runId, run.id),
        or(
          eq(runSessions.executionAssignmentId, assignmentId),
          isNull(runSessions.executionAssignmentId),
        ),
        or(
          isNotNull(runSessions.hostSessionId),
          isNotNull(runSessions.acpSessionId),
        ),
      ),
    )
    .limit(1);

  if (bound) return false;
  const [effect] = await db
    .select({ id: executionCommands.id })
    .from(executionCommands)
    .where(
      and(
        eq(executionCommands.executionAssignmentId, assignmentId),
        inArray(executionCommands.kind, [
          "session.prompt",
          "session.steer",
          "session.input",
        ]),
      ),
    )
    .limit(1);
  if (effect) return false;

  const commands = await db
    .select({
      command: executionCommands,
      binding: executionIsolationBindings,
      epoch: executionAssignments.epoch,
      hostId: executionHosts.id,
      hostKey: executionHosts.hostKey,
      hostKind: executionHosts.kind,
      runKind: runs.runKind,
    })
    .from(executionAssignments)
    .innerJoin(runs, eq(runs.id, executionAssignments.runId))
    .innerJoin(
      executionHosts,
      eq(executionHosts.id, executionAssignments.executionHostId),
    )
    .innerJoin(
      executionCommands,
      eq(executionCommands.executionAssignmentId, executionAssignments.id),
    )
    .leftJoin(
      executionIsolationBindings,
      eq(executionIsolationBindings.commandId, executionCommands.id),
    )
    .where(
      and(
        eq(executionAssignments.id, assignmentId),
        eq(executionAssignments.runId, run.id),
        isNotNull(executionAssignments.addressedStopRequestedAt),
        isNotNull(executionAssignments.addressedStopRequestedBy),
        eq(executionCommands.kind, "session.create"),
        or(
          and(
            eq(executionAssignments.state, "active"),
            eq(runs.executionAssignmentId, assignmentId),
          ),
          and(
            eq(executionAssignments.state, "released"),
            eq(runs.status, "Abandoned"),
            or(
              isNull(runs.executionAssignmentId),
              eq(runs.executionAssignmentId, assignmentId),
            ),
          ),
        ),
      ),
    );

  return (
    commands.length > 0 &&
    commands.every((row) => {
      const { command, binding } = row;
      const receipt = command.receiptEvidence;
      const owner = command.createIntent?.owner;

      if (
        command.kind !== "session.create" ||
        command.runId !== run.id ||
        command.executionHostId !== row.hostId ||
        command.assignmentEpoch !== row.epoch ||
        (owner?.variant !== "node" && owner?.variant !== "agent")
      )
        return false;
      if (!binding)
        return (
          row.hostKind === "local_direct" &&
          (owner.variant === "node"
            ? row.runKind === "flow"
            : row.runKind === "agent") &&
          matchesOrdinaryCreateFence(command, row.hostKey)
        );
      if (binding.appliedAt || binding.incarnationId) return false;
      if (command.transportState === "not_sent")
        return matchesUnsentSessionRetirement(command, binding);
      if (
        command.state !== "failed" ||
        command.attempts < 1 ||
        command.transportState !== "acknowledged" ||
        receipt?.evidenceV2?.phase !== "rejected" ||
        !hasSessionCreateQuiescence(receipt.evidenceV2.terminal?.error)
      )
        return false;
      const proof = matchSessionIsolationRetirement(command, binding, receipt);

      return !!proof && matchesStoredIsolationRetirement(binding, proof);
    })
  );
}
