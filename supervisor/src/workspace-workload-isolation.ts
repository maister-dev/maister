import type {
  IsolationApplied,
  IsolationCapability,
  IsolationIntent,
} from "../../runtime/execution-isolation";
import type { WorkspaceWorkloadRequest } from "../../runtime/workspace-prepare";
import type { AppendRuntimeEventInput, HostState } from "./host-state";
import type {
  IsolationReservation,
  IsolationRetirement,
} from "./isolation-store";
import type { QualifiedWorkspaceCommand } from "./workspace-workload-process";

import { isOfflineWorktreeCommandPolicy } from "../../runtime/execution-isolation";

import { workspaceIsolationKey } from "./isolation-store";
import {
  buildIsolatedAppliedEvidence,
  createDarwinIsolationReservation,
  holdUnretiredIsolationScope,
  isolationOwnerProof,
  isolationUnavailable,
  noStartRetirementEvidence,
  verifyDarwinIsolationCapability,
} from "./protected-isolation-pipeline";
import { SupervisorError } from "./types";
import { supportsQualifiedOfflineWorkload } from "./workspace-workload-process";

/** Host composition only. The assigned intent never selects a driver. */
export type OfflineWorkspaceCommandDriver = Readonly<{
  createCommand(
    input: Readonly<{
      state: HostState;
      intent: IsolationIntent;
      reservation: IsolationReservation;
      assertCapability: () => void;
      markNativeLaunchStarted?: () => void;
      recordRetirement: (
        retirement: IsolationRetirement,
        appliedAt?: string,
      ) => void;
    }>,
  ): QualifiedWorkspaceCommand;
}>;

export function offlineWorkspaceUnavailable(): SupervisorError {
  return new SupervisorError(
    "PRECONDITION",
    "The assigned offline workspace command is unavailable on this host",
    { details: { reason: "isolation_unavailable" } },
  );
}

function unavailable(): never {
  return isolationUnavailable(
    "The assigned offline workspace command is unavailable on this host",
  );
}

export function prepareOfflineWorkspaceCommand(
  input: Readonly<{
    request: WorkspaceWorkloadRequest;
    handle: string;
    requestDigest: string;
    state: HostState;
    driver: OfflineWorkspaceCommandDriver | undefined;
    readCurrentCapability: () => IsolationCapability | undefined;
  }>,
) {
  const {
    request,
    handle,
    requestDigest,
    state,
    driver,
    readCurrentCapability,
  } = input;
  const intent = request.payload.isolationIntent;
  const workspace = state.getWorkspace(handle);
  const retained = state.getWorkspaceExecutionState(handle);
  const assignment = request.owner;
  const generation = request.payload.generation;
  const fence = state.getFence(assignment.runId);

  if (
    process.platform !== "darwin" ||
    !intent ||
    state.isolation.getCommand(request.command.id) ||
    !workspace ||
    workspace.runId !== assignment.runId ||
    workspace.releasedAt !== null ||
    workspace.kind !== "git_worktree" ||
    workspace.contextMounts?.length ||
    retained?.preparationMode !== "ownWorktree" ||
    retained.generation !== generation ||
    retained.operationClaimId !== null ||
    state.hasActiveWorkspaceGitOperation(workspace.realPath, request.command.id) ||
    retained.materializationGeneration !== request.payload.inputGeneration ||
    retained.materializationDigest !== request.payload.inputDigest ||
    fence?.assignmentId !== assignment.assignmentId ||
    fence.epoch !== assignment.assignmentEpoch ||
    !supportsQualifiedOfflineWorkload(request.payload.workload) ||
    request.payload.templateContext ||
    request.payload.answerFiles?.length
  )
    unavailable();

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
    !isOfflineWorktreeCommandPolicy(policy)
  )
    unavailable();

  const deadline = Date.parse(intent.expiresAt);

  function assertCapability(): OfflineWorkspaceCommandDriver {
    if (
      !driver ||
      !verifyDarwinIsolationCapability({
        capability: readCurrentCapability(),
        capabilityDigest: target.capabilityDigest,
        expiresAtMs: deadline,
        checkOsArch: true,
        matchProfile: (profile) =>
          profile.workloadClass === "workspace_command" &&
          profile.workspace === "worktree" &&
          profile.network === "none",
      })
    )
      unavailable();

    return driver;
  }

  const reservation = createDarwinIsolationReservation({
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
  });
  const proof = isolationOwnerProof(reservation);
  let enteredDriver = false;
  let retirement: IsolationRetirement | undefined;
  let applied: IsolationApplied | undefined;
  const outputEvents: AppendRuntimeEventInput[] = [];

  const command: QualifiedWorkspaceCommand = async (commandInput) => {
    if (commandInput.signal.aborted) {
      throw new SupervisorError(
        "CONFLICT",
        "The workspace workload was cancelled before launch",
        { details: { reason: "workspace_workload_cancelled" } },
      );
    }
    const currentDriver = assertCapability();

    return currentDriver.createCommand({
      state,
      intent,
      reservation,
      assertCapability,
      markNativeLaunchStarted() {
        enteredDriver = true;
      },
      recordRetirement(evidence, appliedAt) {
        if (
          retirement ||
          evidence.executionId !== proof.executionId ||
          evidence.capabilityDigest !== proof.capabilityDigest ||
          evidence.policyDigest !== proof.policyDigest ||
          evidence.requestDigest !== proof.requestDigest ||
          (evidence.kind !== "scope_empty" && evidence.kind !== "no_start")
        )
          unavailable();
        retirement = evidence;
        if (appliedAt && evidence.kind === "scope_empty") {
          applied = buildIsolatedAppliedEvidence({
            owner,
            target,
            executionId: proof.executionId,
            policyDigest: proof.policyDigest,
            authorityDigest: intent.authorityDigest,
            appliedAt,
          });
        }
      },
    })(commandInput);
  };

  function holdIfUnretired(): void {
    holdUnretiredIsolationScope(state, proof, { skipIfHeld: true });
  }

  return {
    reservation,
    command,
    assertCapability,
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

      return noStartRetirementEvidence(proof, {
        protocol: "workspace-command-no-start.v1",
        ...proof,
      });
    },
  };
}

export type PreparedOfflineWorkspaceCommand = ReturnType<
  typeof prepareOfflineWorkspaceCommand
>;
