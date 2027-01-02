import "server-only";

import type { ExecutionAssignment } from "@/lib/db/schema";
import type { BoundClient } from "@/lib/execution-host/client";
import type { Db } from "@/lib/execution-host/db";
import type { PromptOwnerAdmission } from "@/lib/execution-host/ledger";

import { and, eq, inArray } from "drizzle-orm";

import { runs, runSessionIncarnations, runSessions } from "@/lib/db/schema";
import {
  initialAgentPromptKey,
  type PromptOwner,
} from "@/lib/execution-host/prompt-owner-contract";
import { PromptOwnerInvariantError } from "@/lib/execution-host/prompt-owner-errors";
import {
  ADMISSIBLE_PROMPT_INCARNATION_STATES,
  lockCurrentSessionAssignment,
  staleSessionBinding,
} from "@/lib/execution-host/session-binding";

type InitialAgentRef = Extract<
  Extract<PromptOwner, { kind: "agent_turn" }>["ref"],
  { variant: "initial" }
>;

export type AgentPromptSession = Pick<
  InitialAgentRef,
  | "version"
  | "runId"
  | "assignmentId"
  | "assignmentEpoch"
  | "runSessionId"
  | "incarnationId"
> &
  Readonly<{ placementReason: ExecutionAssignment["placementReason"] }>;

export type InitialPromptAdmissionOptions = Readonly<{
  verifyCompanyRun?: (tx: Db, runId: string) => Promise<void>;
}>;

export { initialAgentPromptKey };

export async function lockPromptTarget(
  tx: Db,
  client: BoundClient,
  hostSessionId: string,
  options?: InitialPromptAdmissionOptions,
): Promise<{ session: AgentPromptSession; conversationId: string | null }> {
  const runId = client.assignment.runId;
  const assignment = await lockCurrentSessionAssignment(tx, {
    runId,
    assignmentId: client.assignment.id,
  });

  if (
    !assignment ||
    assignment.epoch !== client.assignment.epoch ||
    assignment.executionHostId !== client.assignment.executionHostId
  )
    throw staleSessionBinding(runId, client.assignment.id);
  const [run] = await tx.select().from(runs).where(eq(runs.id, runId));

  if (run?.runKind !== "agent" || run.status !== "Running")
    throw new PromptOwnerInvariantError("agent_initial_admission_generation");
  if (run.companyId != null) {
    if (!options?.verifyCompanyRun) {
      throw new PromptOwnerInvariantError("company_session_context_required");
    }
    await options.verifyCompanyRun(tx, runId);
  }
  const [binding] = await tx
    .select({ session: runSessions, incarnation: runSessionIncarnations })
    .from(runSessions)
    .innerJoin(
      runSessionIncarnations,
      eq(runSessionIncarnations.runSessionId, runSessions.id),
    )
    .where(
      and(
        eq(runSessions.runId, runId),
        eq(runSessions.executionAssignmentId, assignment.id),
        eq(runSessions.hostSessionId, hostSessionId),
        eq(runSessionIncarnations.hostSessionId, hostSessionId),
        eq(runSessionIncarnations.executionAssignmentId, assignment.id),
        eq(runSessionIncarnations.assignmentEpoch, assignment.epoch),
        eq(runSessionIncarnations.executionHostId, assignment.executionHostId),
        inArray(runSessionIncarnations.state, [
          ...ADMISSIBLE_PROMPT_INCARNATION_STATES,
        ]),
      ),
    )
    .for("update")
    .limit(1);

  if (!binding)
    throw new PromptOwnerInvariantError("agent_initial_admission_session");

  const session: AgentPromptSession = {
    version: 1,
    runId,
    assignmentId: assignment.id,
    assignmentEpoch: assignment.epoch,
    runSessionId: binding.session.id,
    incarnationId: binding.incarnation.id,
    placementReason: assignment.placementReason,
  };

  return { session, conversationId: run.agentConversationId };
}

/** One first prompt belongs to the already persisted launch generation. */
export async function admitInitialAgentPrompt(
  tx: Db,
  client: BoundClient,
  hostSessionId: string,
  options?: InitialPromptAdmissionOptions,
): Promise<PromptOwnerAdmission> {
  const { session: target, conversationId } = await lockPromptTarget(
    tx,
    client,
    hostSessionId,
    options,
  );

  const { placementReason, ...session } = target;

  if (
    placementReason !== "launch" &&
    (conversationId !== null || placementReason !== "legacy_backfill")
  )
    throw new PromptOwnerInvariantError("agent_initial_admission_generation");

  return {
    owner: {
      kind: "agent_turn",
      ref: {
        ...session,
        variant: "initial",
        turnId: session.assignmentId,
        promptOrdinal: 0,
      },
    },
    logicalOperationKey: initialAgentPromptKey(session.assignmentId),
  };
}
