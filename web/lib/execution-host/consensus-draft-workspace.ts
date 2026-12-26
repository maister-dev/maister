import "server-only";

import type { Db } from "./db";
import type { ConsensusDraftPayload } from "@/lib/flows/graph/consensus/drafts";
import type { RunnerSnapshot } from "@/lib/acp-runners/resolve";

import { and, eq, sql } from "drizzle-orm";
import { workspaceEvidenceDigest } from "../../../runtime/workspace-prepare";
import {
  executionAssignments,
  executionHosts,
  nodeAttempts,
  runs,
  workspaces,
} from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import { mintPlacement } from "./placement";
import { assertParentRunnerSlot } from "@/lib/flows/graph/consensus/agent-slots";
import { assertChildPlacement } from "./project-placement";
import { reserveHostWorkspace } from "./workspace-preparation";
import { usesHostWorkspacePreparation } from "@/lib/execution-host/workspace-prep-predicates";

type DraftIdentity = Readonly<{
  projectId: string;
  parentRunId: string;
  rootRunId: string;
  taskId: string | null;
  nodeId: string;
  nodeAttemptId: string;
}>;

function invalidDraft(): never {
  throw new MaisterError(
    "CONFLICT",
    "The consensus draft no longer belongs to this parent attempt",
    {
      details: { reason: "consensus_child_scope_changed" },
    },
  );
}

/** The parent may park as soon as fan-out commits. Keep its immutable source,
 * never its mutable worktree or its capacity reservation. */
export async function readDraftSource(db: Db, input: DraftIdentity) {
  const [source] = await db
    .select({
      workspace: workspaces,
      host: executionHosts,
      parent: runs,
      assignment: executionAssignments,
      attempt: nodeAttempts,
    })
    .from(workspaces)
    .innerJoin(runs, eq(workspaces.runId, runs.id))
    .leftJoin(
      executionAssignments,
      eq(executionAssignments.id, runs.executionAssignmentId),
    )
    .leftJoin(executionHosts, eq(executionHosts.id, workspaces.executionHostId))
    .leftJoin(
      nodeAttempts,
      and(
        eq(nodeAttempts.runId, runs.id),
        eq(nodeAttempts.id, input.nodeAttemptId),
      ),
    )
    .where(
      and(
        eq(runs.id, input.parentRunId),
        eq(workspaces.ownershipKind, "host_owned"),
      ),
    );
  if (!source) return null;
  const { workspace: w, host, parent, attempt, assignment } = source;
  if (
    !host ||
    host.retiredAt ||
    !usesHostWorkspacePreparation(host) ||
    parent.projectId !== input.projectId ||
    w.projectId !== input.projectId ||
    parent.taskId !== input.taskId ||
    (parent.rootRunId ?? parent.id) !== input.rootRunId ||
    parent.currentStepId !== input.nodeId ||
    parent.status !== "Running" ||
    parent.runKind !== "flow" ||
    parent.companyCancellationIntent ||
    !attempt ||
    attempt.nodeId !== input.nodeId ||
    attempt.nodeType !== "consensus" ||
    attempt.status !== "Running" ||
    !assignment ||
    assignment.state !== "active" ||
    assignment.addressedStopRequestedAt ||
    assignment.runId !== parent.id ||
    assignment.executionHostId !== host.id ||
    !w.executionWorkspaceId ||
    assignment.executionWorkspaceId !== w.executionWorkspaceId ||
    w.removedAt ||
    w.archivedAt ||
    !w.baseCommit ||
    !w.workspaceGeneration ||
    w.workspaceMaterializationGeneration !== w.workspaceGeneration
  )
    invalidDraft();
  return {
    host,
    workspaceId: w.id,
    commit: w.baseCommit,
    branch: w.baseBranch ?? w.branch,
    generation: w.workspaceGeneration,
    assignmentId: assignment.id,
    createdByUserId: parent.createdByUserId,
  };
}

export type DraftSource = NonNullable<
  Awaited<ReturnType<typeof readDraftSource>>
>;

export async function lockDraftSource(
  tx: Db,
  input: DraftIdentity & { participantId: string },
  observed: DraftSource,
  runner: RunnerSnapshot,
  agentId?: string,
): Promise<void> {
  await tx.execute(
    sql`SELECT id FROM runs WHERE id=${input.parentRunId} FOR UPDATE`,
  );
  await tx.execute(
    sql`SELECT id FROM node_attempts WHERE id=${input.nodeAttemptId} FOR UPDATE`,
  );
  await tx.execute(
    sql`SELECT id FROM workspaces WHERE id=${observed.workspaceId} FOR SHARE`,
  );
  const current = await readDraftSource(tx, input);
  if (
    !current ||
    current.assignmentId !== observed.assignmentId ||
    current.host.id !== observed.host.id ||
    current.workspaceId !== observed.workspaceId ||
    current.commit !== observed.commit ||
    current.generation !== observed.generation ||
    current.createdByUserId !== observed.createdByUserId
  )
    invalidDraft();
  await assertParentRunnerSlot(
    tx,
    input.parentRunId,
    `consensus:${input.nodeId}:${input.participantId}`,
    runner,
  );
  await assertChildPlacement(tx, current.host, {
    projectId: input.projectId,
    policyKind: "pinned",
    runnerIds: [runner.id],
    runnerConfigs: { [runner.id]: workspaceEvidenceDigest(runner) },
    agentId,
    readOnlyCheckout: true,
  });
}

export async function reserveRunnerDraft(
  tx: Db,
  source: DraftSource,
  runId: string,
  projectId: string,
  runner: RunnerSnapshot,
  payload: ConsensusDraftPayload,
): Promise<void> {
  const { host, commit, branch } = source;
  const assignment = await mintPlacement(tx, { host, runId, reason: "launch" });
  await reserveHostWorkspace(
    tx,
    { host, assignment },
    { projectId, branch, baseBranch: branch, baseCommit: commit },
    {
      mode: "readOnlyCheckout",
      repositoryId: projectId,
      commit,
      inputDigest: workspaceEvidenceDigest({
        runId,
        runnerId: runner.id,
        payload,
        commit,
      }),
    },
  );
}
