import type { HostState } from "./host-state";
import type { IsolationReservation } from "./isolation-store";
import type { WorkspaceFileRoot } from "./workspace-file-root";
import type {
  DarwinOwnedScopeOwner,
  DarwinOwnedScopeRegistration,
  DarwinVerifiedScopeRetirement,
} from "./darwin-owned-scope";

import { canonicalCommandJson } from "../../runtime/command-json";
import { workspaceEvidenceDigest } from "../../runtime/workspace-prepare";

import { assertOwnedSessionScope } from "./darwin-owned-scope";
import {
  isolationOwnerProof,
  retireNoStartIsolationScope,
} from "./protected-isolation-pipeline";

type DurableDarwinOwnerInput = Readonly<{
  reservation: IsolationReservation;
  workspace: WorkspaceFileRoot;
  hostSessionId: string;
  assertCurrent: () => Promise<void>;
  assertAdmission?: () => void;
}>;

function refuse(message: string): never {
  throw new Error(message);
}

/** Join a private native gate to its existing accepted SQLite create owner. */
export function createDurableDarwinScopeOwner(
  state: HostState,
  input: DurableDarwinOwnerInput,
): DarwinOwnedScopeOwner {
  const reservation = structuredClone(input.reservation);
  const workspace = { ...input.workspace };
  const { hostSessionId } = input;
  const { owner, workspace: address, physical } = reservation;

  if (
    !("commandId" in owner) ||
    owner.kind !== "acp_session" ||
    !address ||
    !physical ||
    !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(hostSessionId)
  )
    return refuse(
      "A durable Darwin scope requires its accepted ACP create owner",
    );

  const { commandId, runId, assignmentId, epoch, slot } = owner;
  const { handle, generation } = address;
  const { key: physicalKey, generation: physicalGeneration } = physical;
  const target = Object.freeze({
    hostKey: state.hostKey,
    storeId: state.storeId,
    bootId: state.bootId,
  });

  const proof = isolationOwnerProof(reservation);
  const originalReservation = canonicalCommandJson(reservation);
  const originalAddress = canonicalCommandJson({ target, workspace });

  function readScope() {
    const scope = state.isolation.get(proof.executionId);

    if (
      !scope ||
      scope.owner_kind !== "acp_session" ||
      scope.command_id !== commandId ||
      scope.acp_slot !== (slot ?? null) ||
      scope.run_id !== runId ||
      scope.assignment_id !== assignmentId ||
      scope.epoch !== epoch ||
      scope.host_key !== target.hostKey ||
      scope.store_id !== target.storeId ||
      scope.supervisor_boot_id !== target.bootId ||
      scope.driver !== reservation.driver ||
      scope.workspace_handle !== handle ||
      scope.workspace_generation !== generation ||
      scope.physical_key !== physicalKey ||
      scope.physical_generation !== physicalGeneration ||
      scope.policy_digest !== proof.policyDigest ||
      scope.authority_digest !== reservation.authorityDigest ||
      scope.capability_digest !== proof.capabilityDigest ||
      scope.request_digest !== proof.requestDigest
    ) {
      return refuse(
        "Darwin scope does not match its original durable create reservation",
      );
    }

    return scope;
  }

  function assertAcceptedReceipt(): void {
    const receipt = state.getReceipt(commandId);

    if (
      receipt?.phase !== "accepted" ||
      receipt.kind !== "session.create" ||
      receipt.requestDigest !== proof.requestDigest ||
      receipt.hostKey !== target.hostKey ||
      receipt.runId !== runId ||
      receipt.assignmentId !== assignmentId ||
      receipt.epoch !== epoch ||
      (receipt.hostSessionId !== null &&
        receipt.hostSessionId !== hostSessionId)
    )
      refuse("Scope lost its accepted create receipt");
  }

  function assertWorkspaceOwner(): void {
    const adopted = state.getWorkspace(handle);
    const execution = state.getWorkspaceExecutionState(handle);

    if (
      !adopted ||
      adopted.runId !== runId ||
      adopted.releasedAt !== null ||
      adopted.realPath !== workspace.realPath ||
      state.isolation.hasOtherWorkspaceHold(physicalKey, proof.executionId) ||
      state.hasActiveWorkspaceWorkload(physicalKey, {
        realPath: workspace.realPath,
      }) ||
      state.hasActiveSessionProcessForWorkspace(
        workspace.realPath,
        commandId,
      ) ||
      execution?.generation !== generation ||
      execution.operationClaimId !== null
    ) {
      return refuse(
        "Darwin scope lost its accepted command, assignment, or physical workspace generation",
      );
    }
  }

  function assertAcceptedOwner() {
    const scope = readScope();
    const fence = state.getFence(runId);
    assertAcceptedReceipt();
    assertWorkspaceOwner();
    if (
      (scope.phase !== "pending" && scope.phase !== "registered") ||
      fence?.assignmentId !== assignmentId ||
      fence.epoch !== epoch
    )
      refuse("Scope lost its active assignment");

    return scope;
  }

  function assertNativeRegistration(value: DarwinOwnedScopeRegistration): void {
    if (
      originalReservation !== canonicalCommandJson(value.reservation) ||
      value.registration.witness.driver !== reservation.driver ||
      value.registration.executionId !== proof.executionId ||
      value.registration.capabilityDigest !== proof.capabilityDigest ||
      value.registration.policyDigest !== proof.policyDigest ||
      value.registration.requestDigest !== proof.requestDigest
    ) {
      refuse(
        "Darwin native evidence differs from the accepted create reservation",
      );
    }
  }

  function assertReleaseAuthority(): void {
    input.assertAdmission?.();
    if (assertAcceptedOwner().phase !== "registered")
      refuse(
        "Darwin scope registration was not committed before authorization",
      );
  }

  function recordPreflightNoStart(attempt: DarwinOwnedScopeOwner): void {
    // Fencing revokes future execution, not the original owner's proof
    // that its monitor exited before releasing authorization.
    const stored = readScope();
    assertAcceptedReceipt();
    assertWorkspaceOwner();
    const companion = state.isolationMcpFacades.get(proof.executionId);
    const attemptedAddress = { target: attempt.target, workspace: attempt.workspace };

    if (
      (stored.phase !== "pending" &&
        !(reservation.driver === "linux_bwrap" && stored.phase === "retiring")) ||
      stored.registered_at !== null ||
      stored.native_scope_key !== null ||
      stored.applied_at !== null ||
      attempt.hostSessionId !== hostSessionId ||
      canonicalCommandJson(attempt.reservation) !== originalReservation ||
      canonicalCommandJson(attemptedAddress) !== originalAddress ||
      state.sessionProcessesForRun(runId).some(
        (row) => row.commandId === commandId,
      ) ||
      (companion &&
        (companion.host_session_id !== hostSessionId ||
          companion.authority_digest !== reservation.authorityDigest ||
          companion.phase !== "retired" ||
          companion.retirement_kind !== "no_start"))
    )
      refuse("Darwin preflight does not match an unstarted pending create");

    retireNoStartIsolationScope(state, proof, {
      protocol:
        reservation.driver === "linux_bwrap"
          ? "linux-before-bootstrap.v1"
          : "darwin-before-bootstrap.v1",
      ...proof,
      target,
      hostSessionId,
      companion: companion?.retirement_digest ?? null,
    });
  }

  function recordVerifiedRetirement(
    evidence: DarwinVerifiedScopeRetirement,
  ): void {
    assertNativeRegistration(evidence.scope);
    const stored = readScope();
    const { registration, workerPid } = evidence.scope;
    const witness = registration.witness;
    const retirementDigest = workspaceEvidenceDigest({
      protocol:
        reservation.driver === "linux_bwrap"
          ? "linux-native-retirement.v1"
          : "darwin-native-retirement.v1",
      executionId: proof.executionId,
      hostKey: stored.host_key,
      storeId: stored.store_id,
      bootId: stored.supervisor_boot_id,
      workspace: address,
      physical,
      witness,
      workerPid,
      terminal: evidence.terminal,
      authorizationSent: evidence.authorizationSent,
    });

    if (stored.native_scope_key === null) {
      if (evidence.authorizationSent || evidence.terminal.exitCode !== 137)
        refuse(
          "Unregistered Darwin scope lacks positive pre-authorization stop evidence",
        );
      state.isolation.retire({ ...proof, kind: "no_start", retirementDigest });

      return;
    }
    if (
      stored.native_scope_key !== witness.scopeKey ||
      (stored.native_witness_json !== null &&
        stored.native_witness_json !== canonicalCommandJson(witness))
    ) {
      refuse("Darwin retirement does not refer to the registered native scope");
    }
    const process = state
      .sessionProcessesForRun(runId)
      .find((row) => row.commandId === commandId);

    if (
      process?.processGroup !== workerPid ||
      process.hostSessionId !== hostSessionId
    )
      refuse(
        "Darwin retirement does not refer to the registered process owner",
      );
    state.isolation.retire({
      ...proof,
      kind: "scope_empty",
      nativeScopeKey: witness.scopeKey,
      retirementDigest,
    });
  }

  const durableOwner: DarwinOwnedScopeOwner = {
    hostSessionId,
    reservation,
    target,
    workspace,
    async registerScope(scope) {
      assertNativeRegistration(scope);
      assertAcceptedOwner();
      state.registerSessionProcess({
        commandId,
        runId,
        assignmentId,
        epoch,
        hostSessionId,
        processGroup: scope.workerPid,
        isolation: scope.registration,
      });
    },
    async assertCurrent() {
      await input.assertCurrent();
      assertReleaseAuthority();
    },
    assertReleaseAuthority,
    lifecycle: {
      requestRetirement: () => state.isolation.requestRetirement(proof),
      recordPreflightNoStart,
      recordVerifiedRetirement,
      holdUncertainRetirement() {
        if (readScope().phase !== "retired")
          state.isolation.hold({
            ...proof,
            reason: "scope_unverified",
            nextRetryAt: new Date().toISOString(),
          });
      },
    },
  };

  assertOwnedSessionScope(durableOwner, reservation.driver);
  assertAcceptedOwner();

  return durableOwner;
}
