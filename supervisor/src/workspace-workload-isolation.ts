import type {
  IsolationApplied,
  IsolationCapability,
  IsolationIntent,
} from "../../runtime/execution-isolation";
import type { WorkspaceWorkloadRequest } from "../../runtime/workspace-prepare";
import type { AppendRuntimeEventInput, HostState } from "./host-state";
import type { IsolationReservation, IsolationRetirement } from "./isolation-store";
import type { QualifiedWorkspaceCommand } from "./workspace-workload-process";

import { randomUUID } from "node:crypto";

import { isolationCapabilityDigest } from "../../runtime/execution-isolation";
import { workspaceEvidenceDigest } from "../../runtime/workspace-prepare";
import { workspaceIsolationKey } from "./isolation-store";
import { SupervisorError } from "./types";
import { supportsQualifiedOfflineWorkload } from "./workspace-workload-process";

/** Host composition only. The assigned intent never selects a driver. */
export type OfflineWorkspaceCommandDriver = Readonly<{
  createCommand(input: Readonly<{
    state: HostState;
    intent: IsolationIntent;
    reservation: IsolationReservation;
    assertCapability: () => void;
    recordRetirement: (retirement: IsolationRetirement, appliedAt?: string) => void;
  }>): QualifiedWorkspaceCommand;
}>;

export function offlineWorkspaceUnavailable(): SupervisorError {
  return new SupervisorError(
    "PRECONDITION",
    "The assigned offline workspace command is unavailable on this host",
    { details: { reason: "isolation_unavailable" } },
  );
}

export function qualifyOfflineWorkspaceCommand(input: Readonly<{
  request: WorkspaceWorkloadRequest;
  handle: string;
  requestDigest: string;
  state: HostState;
  driver: OfflineWorkspaceCommandDriver | undefined;
  readCurrentCapability: () => IsolationCapability | undefined;
}>) {
  const { request, handle, requestDigest, state, driver, readCurrentCapability } = input;
  const intent = request.payload.isolationIntent;
  const workspace = state.getWorkspace(handle);
  const retained = state.getWorkspaceExecutionState(handle);
  const assignment = request.owner;
  const generation = request.payload.generation;
  const fence = state.getFence(assignment.runId);
  if (
    process.platform !== "darwin" ||
    !intent ||
    !driver ||
    !workspace ||
    workspace.runId !== assignment.runId ||
    workspace.releasedAt !== null ||
    workspace.kind !== "git_worktree" ||
    workspace.contextMounts?.length ||
    retained?.preparationMode !== "ownWorktree" ||
    retained.generation !== generation ||
    retained.operationClaimId !== null ||
    retained.materializationGeneration !== request.payload.inputGeneration ||
    retained.materializationDigest !== request.payload.inputDigest ||
    fence?.assignmentId !== assignment.assignmentId ||
    fence.epoch !== assignment.assignmentEpoch ||
    !supportsQualifiedOfflineWorkload(request.payload.workload) ||
    request.payload.templateContext ||
    request.payload.answerFiles?.length
  ) throw offlineWorkspaceUnavailable();

  const { owner, target, policy } = intent;
  if (
    owner.kind !== "workspace_command" ||
    owner.commandId !== request.command.id ||
    owner.runId !== assignment.runId ||
    owner.assignmentId !== assignment.assignmentId ||
    owner.assignmentEpoch !== assignment.assignmentEpoch ||
    target.hostKey !== state.hostKey ||
    target.storeId !== state.storeId ||
    target.bootId !== state.bootId ||
    target.workspace?.id !== handle ||
    target.workspace.generation !== generation ||
    policy.workspace !== "worktree" ||
    policy.network !== "none" ||
    [
      policy.hardLimits,
      policy.toolIds,
      policy.mcpIds,
      policy.destinationIds,
      policy.serviceIds,
      policy.readOnlyRootIds,
      policy.writableRootIds,
    ].some((values) => values.length)
  ) throw offlineWorkspaceUnavailable();

  const deadline = Date.parse(intent.expiresAt);
  function assertCapability(): void {
    const capability = readCurrentCapability();
    if (
      deadline <= Date.now() ||
      capability?.driver !== "darwin_seatbelt" ||
      capability.os !== "darwin" ||
      capability.arch !== process.arch ||
      isolationCapabilityDigest(capability) !== target.capabilityDigest ||
      !capability.profiles.some((profile) =>
        profile.workloadClass === "workspace_command" &&
        profile.workspace === "worktree" &&
        profile.network === "none",
      )
    ) throw offlineWorkspaceUnavailable();
  }

  assertCapability();
  const reservation: IsolationReservation = {
    executionId: randomUUID(),
    owner: {
      kind: "workspace_command",
      commandId: owner.commandId,
      runId: owner.runId,
      assignmentId: owner.assignmentId,
      epoch: owner.assignmentEpoch,
    },
    workspace: { handle, generation },
    physical: { key: workspaceIsolationKey(workspace.realPath), generation },
    capabilityDigest: target.capabilityDigest,
    policyDigest: intent.policyDigest,
    authorityDigest: intent.authorityDigest,
    requestDigest,
    driver: "darwin_seatbelt",
    nextRetryAt: new Date().toISOString(),
  };
  const proof = {
    executionId: reservation.executionId,
    capabilityDigest: reservation.capabilityDigest,
    policyDigest: reservation.policyDigest,
    requestDigest,
  };
  let enteredDriver = false;
  let retirement: IsolationRetirement | undefined;
  let applied: IsolationApplied | undefined;
  const outputEvents: AppendRuntimeEventInput[] = [];

  const command: QualifiedWorkspaceCommand = async (commandInput) => {
    assertCapability();
    enteredDriver = true;
    return driver.createCommand({
      state,
      intent,
      reservation,
      assertCapability,
      recordRetirement(evidence, appliedAt) {
        if (
          retirement ||
          evidence.executionId !== proof.executionId ||
          evidence.capabilityDigest !== proof.capabilityDigest ||
          evidence.policyDigest !== proof.policyDigest ||
          evidence.requestDigest !== proof.requestDigest ||
          (evidence.kind !== "scope_empty" && evidence.kind !== "no_start")
        ) throw offlineWorkspaceUnavailable();
        retirement = evidence;
        if (appliedAt && evidence.kind === "scope_empty") {
          applied = {
            version: 1,
            owner,
            target,
            executionId: proof.executionId,
            policyDigest: proof.policyDigest,
            authorityDigest: intent.authorityDigest,
            driver: "darwin_seatbelt",
            class: "isolated",
            appliedAt,
          };
        }
      },
    })(commandInput);
  };

  function holdIfUnretired(): void {
    const scope = state.isolation.get(reservation.executionId);
    if (scope && scope.phase !== "retired" && scope.phase !== "held")
      state.isolation.hold({
        ...proof,
        reason: "scope_unverified",
        nextRetryAt: new Date().toISOString(),
      });
  }

  return {
    reservation,
    command,
    outputEvents,
    recordOutput(event: AppendRuntimeEventInput): void {
      outputEvents.push(event);
    },
    scopeEmpty: () => retirement?.kind === "scope_empty",
    applied: () => applied,
    hasTerminalProof: () => Boolean(retirement) || !enteredDriver,
    provedNoStart: () => !enteredDriver || retirement?.kind === "no_start",
    holdIfUnretired,
    terminalRetirement(): IsolationRetirement | undefined {
      if (retirement) return retirement;
      if (enteredDriver) {
        holdIfUnretired();
        return undefined;
      }
      return {
        ...proof,
        kind: "no_start",
        retirementDigest: workspaceEvidenceDigest({
          protocol: "workspace-command-no-start.v1",
          ...proof,
        }),
      };
    },
  };
}

export type QualifiedOfflineWorkspaceCommand = ReturnType<typeof qualifyOfflineWorkspaceCommand>;
