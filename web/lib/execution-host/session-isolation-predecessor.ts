import "server-only";

import type { ExecutionAssignment, ExecutionCommand } from "@/lib/db/schema";
import type { SessionCreateOwner } from "./create-owner-contract";
import type { Db } from "./db";

import { and, desc, eq, ne } from "drizzle-orm";

import { readRetainedIsolationDemand } from "./operation-demand";

import {
  executionAssignments,
  executionCommands,
  executionIsolationBindings,
  nodeAttempts,
  runSessionIncarnations,
  runSessions,
} from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import { requiresIsolation } from "@/lib/execution-isolation/policy-helpers";

export function isolationCreateUnavailable(): never {
  throw new MaisterError(
    "PRECONDITION",
    "This session requires a verified isolation owner",
    { details: { reason: "isolation_unavailable" } },
  );
}

export type ProtectedSessionSlot = Readonly<{
  runId: string;
  sessionName: string;
  electedCommandId?: string;
}>;

/** The immutable preparation owner may be older than the session we just
 * checkpointed. Prove the last released epoch, without borrowing an earlier
 * successful retirement if the most recent incarnation is still unsettled. */
export async function readTaskSessionSuccessor(
  db: Db,
  assignment: ExecutionAssignment,
  input: Readonly<{
    sessionName: string;
    hostKey: string;
    storeId: string;
    workspaceGeneration: number;
    policyDigest: string;
    owner?: SessionCreateOwner;
  }>,
): Promise<string | undefined> {
  const [prior] = await db
    .select({
      incarnation: runSessionIncarnations,
      binding: executionIsolationBindings,
      assignment: executionAssignments,
      sessionAssignmentId: runSessions.executionAssignmentId,
      sessionAcpId: runSessions.acpSessionId,
    })
    .from(runSessionIncarnations)
    .innerJoin(
      runSessions,
      eq(runSessions.id, runSessionIncarnations.runSessionId),
    )
    .innerJoin(
      executionAssignments,
      eq(executionAssignments.id, runSessionIncarnations.executionAssignmentId),
    )
    .leftJoin(
      executionIsolationBindings,
      eq(executionIsolationBindings.incarnationId, runSessionIncarnations.id),
    )
    .where(
      and(
        eq(runSessionIncarnations.runId, assignment.runId),
        eq(runSessions.runId, assignment.runId),
        eq(runSessions.sessionName, input.sessionName),
        eq(runSessionIncarnations.assignmentEpoch, assignment.epoch - 1),
      ),
    )
    .orderBy(
      desc(runSessionIncarnations.createdAt),
      desc(runSessionIncarnations.id),
    )
    .limit(1);

  if (!prior) isolationCreateUnavailable();
  const { incarnation, binding, assignment: released } = prior;
  // A successful create ACK rebinds the logical session and marks the old
  // checkpoint superseded. Later creates in that epoch use the ordinary slot guard.
  const rebound = prior.sessionAssignmentId === assignment.id;

  if (
    released.runId !== assignment.runId ||
    released.epoch !== incarnation.assignmentEpoch ||
    released.executionHostId !== assignment.executionHostId ||
    released.executionWorkspaceId !== assignment.executionWorkspaceId ||
    released.state !== "released" ||
    (released.releasedReason !== "checkpointed" &&
      released.releasedReason !== "parked") ||
    incarnation.executionHostId !== assignment.executionHostId ||
    (!rebound &&
      ((incarnation.state !== "checkpointed" &&
        incarnation.state !== "exited") ||
        prior.sessionAssignmentId !== released.id ||
        prior.sessionAcpId !== incarnation.acpSessionId)) ||
    !incarnation.acpSessionId ||
    !binding ||
    binding.ownerKind !== "acp_session" ||
    binding.runId !== assignment.runId ||
    binding.assignmentId !== released.id ||
    binding.assignmentEpoch !== released.epoch ||
    binding.sessionName !== input.sessionName ||
    binding.executionHostId !== assignment.executionHostId ||
    binding.hostKey !== input.hostKey ||
    binding.hostStoreId !== input.storeId ||
    binding.workspaceHandle !== assignment.executionWorkspaceId ||
    binding.workspaceGeneration !== input.workspaceGeneration ||
    binding.policyDigest !== input.policyDigest ||
    binding.state !== "retired" ||
    binding.retirementKind !== "scope_empty" ||
    !binding.physicalRetiredAt ||
    !binding.retirementDigest
  )
    isolationCreateUnavailable();
  if (rebound) return undefined;

  // The driver rebinds the accepted answer to the new owner before creating
  // the session. The create transaction independently locks that exact visit.
  if (input.owner?.variant === "node") {
    const [attempt] = await db
      .select({ resume: nodeAttempts.actionResume })
      .from(nodeAttempts)
      .where(
        and(
          eq(nodeAttempts.id, input.owner.nodeAttemptId),
          eq(nodeAttempts.runId, assignment.runId),
          eq(nodeAttempts.executionAssignmentId, assignment.id),
          eq(nodeAttempts.actionPromptOrdinal, input.owner.promptOrdinal),
        ),
      );

    if (!attempt) isolationCreateUnavailable();
    const { resume } = attempt;

    if (
      resume?.kind === "node_question" &&
      (resume.sourceAssignmentId !== released.id ||
        resume.sourceIncarnationId !== incarnation.id ||
        resume.assignmentId !== assignment.id ||
        resume.resumeSessionId !== incarnation.acpSessionId ||
        resume.promptOrdinal !== input.owner.promptOrdinal)
    )
      isolationCreateUnavailable();
  }

  return incarnation.acpSessionId;
}

type ProtectedSessionPredecessor = Readonly<{
  command: ExecutionCommand;
  hostKey: string;
  storeId: string;
  state: (typeof executionIsolationBindings.$inferSelect)["state"];
  claimToken: string | null;
  nextRetryAt: Date | null;
  retryDeadlineAt: Date;
}>;

/** A logical slot can be occupied across releases or manager restarts. */
export async function readProtectedSessionPredecessor(
  db: Db,
  slot: ProtectedSessionSlot,
): Promise<ProtectedSessionPredecessor | undefined> {
  const [binding] = await db
    .select({
      command: executionCommands,
      hostKey: executionIsolationBindings.hostKey,
      storeId: executionIsolationBindings.hostStoreId,
      state: executionIsolationBindings.state,
      claimToken: executionIsolationBindings.claimToken,
      nextRetryAt: executionIsolationBindings.nextRetryAt,
      retryDeadlineAt: executionIsolationBindings.retryDeadlineAt,
    })
    .from(executionIsolationBindings)
    .innerJoin(
      executionCommands,
      eq(executionCommands.id, executionIsolationBindings.commandId),
    )
    .where(
      and(
        eq(executionIsolationBindings.ownerKind, "acp_session"),
        eq(executionIsolationBindings.runId, slot.runId),
        eq(executionIsolationBindings.sessionName, slot.sessionName),
        ne(executionIsolationBindings.state, "retired"),
        slot.electedCommandId
          ? ne(executionCommands.id, slot.electedCommandId)
          : undefined,
      ),
    )
    .orderBy(executionCommands.createdAt, executionCommands.id)
    .limit(1);

  return binding;
}

/** The immediate (unowned) path cannot retain a protected request for recovery. */
export async function assertUnownedCreateAllowed(
  db: Db,
  runId: string,
  payload: object,
): Promise<void> {
  if ("isolationIntent" in payload || "isolationBinding" in payload)
    isolationCreateUnavailable();
  const { isolation } = await readRetainedIsolationDemand(db, runId);

  if (requiresIsolation(isolation)) isolationCreateUnavailable();
}
