import "server-only";

import type { OfflineCommand } from "@/lib/execution-isolation/offline-commands";
import type { StoredIsolationDecision } from "@/lib/db/isolation-storage-types";
import type {
  ExecutionAssignment,
  ExecutionCommand,
  ExecutionHost,
} from "@/lib/db/schema";
import type { IsolationIntent } from "../../../runtime/execution-isolation";
import type { WorkspaceWorkloadRequest } from "../../../runtime/workspace-prepare";
import type { Db } from "./db";

import { randomUUID } from "node:crypto";

import { and, eq, isNull } from "drizzle-orm";

import { parseIsolationIntent } from "../../../runtime/execution-isolation";
import {
  workspaceCommandRequestDigest,
  workspaceEvidenceDigest,
} from "../../../runtime/workspace-prepare";
import { readQualifiedIsolationCapability } from "./capability-evidence";
import {
  readRetainedIsolationDemand,
  requiresIsolation,
} from "./operation-demand";
import { workspaceWorkloadCommandId } from "./workspace-workload-id";
import { nodeWorkloadDeclarationId } from "@/lib/flows/addressed-workload-input";
import {
  nodeAttempts,
  runs,
  executionIsolationBindings as bindings,
} from "@/lib/db/schema";
import { rereadTaskFlowIsolationAuthority } from "@/lib/execution-isolation/flow-authority";
import {
  refuseUnqualifiedCompanion,
  requireProtectedRunnerReadiness,
} from "@/lib/execution-isolation/preflight";
import { publishRunIsolationChanged } from "@/lib/execution-isolation/run-projection-events";

type Admission = Readonly<{
  decision: StoredIsolationDecision;
  probeCount: number;
  commands: readonly OfflineCommand[];
}>;

/** Reopen the selected revision outside the command transaction. */
export async function readWorkspaceAdmission(
  db: Db,
  runId: string,
): Promise<Admission | null> {
  const demand = await readRetainedIsolationDemand(db, runId);
  if (!requiresIsolation(demand.isolation)) return null;
  const decision = demand.isolation?.workspace;
  if (!decision?.required || decision.runnerId !== null)
    refuseUnqualifiedCompanion("flow_command");
  const authority = await rereadTaskFlowIsolationAuthority(db, {
    kind: "run",
    id: runId,
  });
  if (
    !authority?.workspace ||
    workspaceEvidenceDigest(decision) !==
      workspaceEvidenceDigest(authority.workspace)
  )
    refuseUnqualifiedCompanion("requirement_probe");
  return {
    decision,
    probeCount: authority.probeCount,
    commands: authority.commands,
  };
}

type CommandInput = Pick<
  WorkspaceWorkloadRequest["payload"],
  | "workload"
  | "declarationId"
  | "generation"
  | "templateContext"
  | "answerFiles"
  | "artifactKeys"
>;

/** Bind the declaration to the currently running node attempt or the ordered Pending probe. */
async function operationKey(
  db: Db,
  assignment: ExecutionAssignment,
  admission: Admission,
  payload: CommandInput,
): Promise<string> {
  if (payload.workload === "requirementProbe") {
    const index = Number(payload.declarationId.slice("probe:".length));
    if (
      !Number.isSafeInteger(index) ||
      index < 0 ||
      index >= admission.probeCount ||
      payload.declarationId !== `probe:${index}`
    )
      refuseUnqualifiedCompanion("requirement_probe");
    return `preflight:${payload.declarationId}`;
  }
  const node = admission.commands.find(
    ({ nodeId, workload }) =>
      payload.workload === workload &&
      payload.declarationId === nodeWorkloadDeclarationId(nodeId),
  );
  if (!node) refuseUnqualifiedCompanion("flow_command");
  const attempts = await db
    .select({ id: nodeAttempts.id })
    .from(nodeAttempts)
    .innerJoin(runs, eq(runs.id, nodeAttempts.runId))
    .where(
      and(
        eq(runs.id, assignment.runId),
        eq(runs.status, "Running"),
        eq(runs.currentStepId, node.nodeId),
        eq(runs.executionAssignmentId, assignment.id),
        eq(nodeAttempts.executionAssignmentId, assignment.id),
        eq(nodeAttempts.status, "Running"),
        eq(nodeAttempts.nodeId, node.nodeId),
        eq(nodeAttempts.nodeType, node.workload),
        isNull(nodeAttempts.endedAt),
      ),
    )
    .limit(2);
  if (attempts.length !== 1) refuseUnqualifiedCompanion("flow_command");
  return `node:${attempts[0].id}`;
}

export async function workspaceIntent(
  db: Db,
  admission: Admission | null,
  assignment: ExecutionAssignment,
  host: ExecutionHost,
  payload: CommandInput,
  commandId: string,
  issuedAt: Date,
): Promise<IsolationIntent | undefined> {
  if (!admission) return undefined;
  const { decision } = admission;
  const expectedId = workspaceWorkloadCommandId({
    runId: assignment.runId,
    assignmentId: assignment.id,
    operationKey: await operationKey(db, assignment, admission, payload),
  });
  if (
    commandId !== expectedId ||
    payload.templateContext ||
    payload.answerFiles?.length ||
    payload.artifactKeys?.length ||
    !assignment.executionWorkspaceId ||
    assignment.executionHostId !== host.id ||
    assignment.state !== "active" ||
    assignment.addressedStopRequestedAt ||
    host.kind !== "local_direct"
  )
    refuseUnqualifiedCompanion("flow_command");
  const demand = await readRetainedIsolationDemand(db, assignment.runId);
  if (
    !demand.isolation?.workspace ||
    workspaceEvidenceDigest(demand.isolation.workspace) !==
      workspaceEvidenceDigest(decision)
  )
    refuseUnqualifiedCompanion("requirement_probe");
  await requireProtectedRunnerReadiness(db, host, demand);
  const evidence = readQualifiedIsolationCapability(host, null);
  if (evidence?.capability.driver !== "darwin_seatbelt")
    refuseUnqualifiedCompanion("requirement_probe");
  return parseIsolationIntent({
    version: 1,
    owner: {
      kind: "workspace_command",
      commandId,
      runId: assignment.runId,
      assignmentId: assignment.id,
      assignmentEpoch: assignment.epoch,
    },
    target: {
      hostKey: host.hostKey,
      storeId: evidence.capability.storeId,
      bootId: evidence.capability.bootId,
      capabilityDigest: evidence.digest,
      workspace: {
        id: assignment.executionWorkspaceId,
        generation: payload.generation,
      },
    },
    authorityDigest: decision.sourceRevisions.authorityDigest,
    policy: decision.policy,
    policyDigest: decision.policyDigest,
    expiresAt: new Date(
      issuedAt.getTime() + decision.policy.limits.timeoutMs,
    ).toISOString(),
  });
}

function requestDigest(request: WorkspaceWorkloadRequest): string {
  const workspace = request.payload.isolationIntent?.target.workspace;
  if (!workspace) refuseUnqualifiedCompanion("flow_command");
  return workspaceCommandRequestDigest(request, {
    operationId: "stageCRunWorkload",
    target: {
      kind: "workspace",
      handle: workspace.id,
      generation: workspace.generation,
    },
  });
}

export async function persistWorkspaceIsolation(
  tx: Db,
  command: ExecutionCommand,
  request: WorkspaceWorkloadRequest,
): Promise<void> {
  const intent = request.payload.isolationIntent;
  if (!intent?.target.workspace || intent.owner.kind !== "workspace_command")
    refuseUnqualifiedCompanion("flow_command");
  const { target } = intent;
  const id = randomUUID();
  await tx.insert(bindings).values({
    id,
    ownerKind: "workspace_command",
    commandId: command.id,
    runId: command.runId,
    assignmentId: command.executionAssignmentId,
    assignmentEpoch: command.assignmentEpoch,
    executionHostId: command.executionHostId,
    hostKey: target.hostKey,
    hostStoreId: target.storeId,
    hostBootId: target.bootId,
    capabilityDigest: target.capabilityDigest,
    workspaceHandle: intent.target.workspace.id,
    workspaceGeneration: intent.target.workspace.generation,
    policyDigest: intent.policyDigest,
    authorityDigest: intent.authorityDigest,
    requestDigest: requestDigest(request),
    isolationIntent: { ...intent, owner: intent.owner },
    state: "pending",
    retryDeadlineAt: new Date(intent.expiresAt),
  });
  await publishRunIsolationChanged(tx, command.runId, id, "pending");
}

/** Only the original, never-dispatched direct command may cross this boundary. */
export async function assertWorkspaceDispatch(
  db: Db,
  command: ExecutionCommand,
  request: WorkspaceWorkloadRequest,
  assignment: ExecutionAssignment,
  host: ExecutionHost,
): Promise<void> {
  const admission = await readWorkspaceAdmission(db, command.runId);
  const expected = await workspaceIntent(
    db,
    admission,
    assignment,
    host,
    request.payload,
    command.id,
    command.createdAt,
  );
  if (
    !expected ||
    Date.parse(expected.expiresAt) <= Date.now() ||
    workspaceEvidenceDigest(expected) !==
      workspaceEvidenceDigest(request.payload.isolationIntent)
  )
    refuseUnqualifiedCompanion("flow_command");
  const [binding] = await db
    .select({
      requestDigest: bindings.requestDigest,
      intent: bindings.isolationIntent,
    })
    .from(bindings)
    .where(
      and(
        eq(bindings.commandId, command.id),
        eq(bindings.ownerKind, "workspace_command"),
        eq(bindings.state, "pending"),
        isNull(bindings.stopRequestedAt),
      ),
    );
  if (
    !binding ||
    binding.requestDigest !== requestDigest(request) ||
    workspaceEvidenceDigest(expected) !==
      workspaceEvidenceDigest(binding.intent)
  )
    refuseUnqualifiedCompanion("flow_command");
}
