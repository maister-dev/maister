import type {
  IsolationApplied,
  IsolationCapability,
  IsolationIntent,
} from "../../runtime/execution-isolation";
import type { ProjectSetup } from "../../runtime/execution-host-project-operation";
import type { HostState } from "./host-state";
import type {
  IsolationRegistration,
  IsolationReservation,
} from "./isolation-store";
import type { WorkspaceFileRoot } from "./workspace-file-root";

import { randomUUID } from "node:crypto";

import {
  isolationCapabilityDigest,
  parseIsolationIntent,
} from "../../runtime/execution-isolation";
import { workspaceEvidenceDigest } from "../../runtime/workspace-prepare";

import { SupervisorError } from "./types";

type SetupWitness = Extract<
  IsolationRegistration["witness"],
  { driver: "darwin_seatbelt" }
>;

/** Trusted local driver composition. The request cannot select a launcher. */
export type ProtectedProjectSetupDriver = Readonly<{
  readCurrentCapability: () => IsolationCapability | null;
  run: (
    input: Readonly<{
      directory: WorkspaceFileRoot;
      timeoutMs: number;
      signal: AbortSignal;
      register: (witness: SetupWitness) => void;
      assertReleaseAuthority: () => void;
    }>,
  ) => Promise<
    Readonly<{
      /** The native driver must prove empty scope before returning. */
      scopeKey: string;
      exitCode: number;
      retirementDigest: string;
    }>
  >;
}>;

function unavailable(): SupervisorError {
  return new SupervisorError(
    "PRECONDITION",
    "Protected dependency setup is unavailable",
    {
      details: { reason: "isolation_unavailable" },
    },
  );
}

/** Bind a sealed setup claim to a current native capability and independent operation receipt. */
export function qualifyProtectedProjectSetup(
  input: Readonly<{
    state: HostState;
    claim: ProjectSetup;
    intent: IsolationIntent;
    driver: ProtectedProjectSetupDriver;
  }>,
) {
  const { state, claim, driver } = input;
  const intent = parseIsolationIntent(input.intent);
  const { owner, target, policy } = intent;
  const deadline = Date.parse(intent.expiresAt);

  if (
    owner.kind !== "project_setup" ||
    owner.operationId !== claim.operationId ||
    owner.scope.projectId !== claim.projectId ||
    target.hostKey !== state.hostKey ||
    target.storeId !== claim.storeId ||
    target.storeId !== state.storeId ||
    target.bootId !== state.bootId ||
    target.workspace !== null ||
    intent.authorityDigest !== claim.authorityDigest ||
    deadline > Date.parse(claim.deadline) ||
    policy.workspace !== "none" ||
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
  )
    throw unavailable();

  function assertCapability(): void {
    const capability = driver.readCurrentCapability();

    if (
      deadline <= Date.now() ||
      !capability ||
      capability.driver !== "darwin_seatbelt" ||
      capability.hostKey !== target.hostKey ||
      capability.storeId !== target.storeId ||
      capability.bootId !== target.bootId ||
      isolationCapabilityDigest(capability) !== target.capabilityDigest ||
      !capability.profiles.some(
        (profile) =>
          profile.workloadClass === "project_setup" &&
          profile.workspace === "none" &&
          profile.network === "none",
      )
    )
      throw unavailable();
  }

  assertCapability();
  const reservation: IsolationReservation = Object.freeze({
    executionId: randomUUID(),
    owner: Object.freeze({
      kind: "project_setup",
      operationId: claim.operationId,
    }),
    driver: "darwin_seatbelt",
    capabilityDigest: target.capabilityDigest,
    policyDigest: intent.policyDigest,
    authorityDigest: intent.authorityDigest,
    requestDigest: claim.requestDigest,
    physical: Object.freeze({
      key: claim.physicalKey,
      generation: claim.installGeneration,
    }),
    nextRetryAt: new Date().toISOString(),
  });
  const proof = {
    executionId: reservation.executionId,
    requestDigest: reservation.requestDigest,
    policyDigest: reservation.policyDigest,
    capabilityDigest: reservation.capabilityDigest,
  };
  let witness: SetupWitness | undefined;
  let applied: IsolationApplied | undefined;

  function assertAuthority(): void {
    assertCapability();
    state.projectOperations.requireProtectedSetup(claim, reservation);
  }

  function assertRegistered(): void {
    const current = state.isolation.get(reservation.executionId);

    if (
      !witness ||
      current?.phase !== "registered" ||
      current.native_scope_key !== witness.scopeKey
    )
      throw unavailable();
  }

  return Object.freeze({
    reservation,
    assertCapability,
    assertCompletionAuthority(): void {
      assertAuthority();
      assertRegistered();
    },
    async run(directory: WorkspaceFileRoot, enteringNative: () => void) {
      assertAuthority();
      const launchStartedAt = performance.now();
      const timeoutMs = Math.min(
        60_000,
        policy.limits.timeoutMs,
        deadline - Date.now(),
      );

      if (timeoutMs <= 0) throw unavailable();
      const launchDeadline = launchStartedAt + timeoutMs;
      const signal = AbortSignal.timeout(timeoutMs);

      function launchExpired(): boolean {
        return signal.aborted || performance.now() >= launchDeadline;
      }

      function assertLaunchAuthority(): void {
        assertAuthority();
        if (launchExpired()) throw unavailable();
      }

      enteringNative();
      const result = await driver.run({
        directory,
        timeoutMs,
        signal,
        register(next) {
          assertLaunchAuthority();
          if (witness) throw unavailable();
          state.isolation.registerCommand({ ...proof, witness: next });
          witness = Object.freeze({ ...next });
        },
        assertReleaseAuthority() {
          assertRegistered();
          assertLaunchAuthority();
          applied ??= Object.freeze({
            version: 1,
            owner,
            target,
            policyDigest: intent.policyDigest,
            authorityDigest: intent.authorityDigest,
            executionId: reservation.executionId,
            driver: "darwin_seatbelt",
            class: "isolated",
            appliedAt: new Date().toISOString(),
          });
        },
      });

      if (
        !applied ||
        !witness ||
        result.scopeKey !== witness.scopeKey ||
        !/^[0-9a-f]{64}$/u.test(result.retirementDigest) ||
        !Number.isInteger(result.exitCode) ||
        result.exitCode < 0 ||
        result.exitCode > 255
      )
        throw unavailable();

      return {
        exitCode: result.exitCode,
        timedOut: launchExpired(),
        completion: {
          application: {
            ...proof,
            appliedDigest: workspaceEvidenceDigest(applied),
          },
          evidence: applied,
          retirement: {
            ...proof,
            kind: "scope_empty" as const,
            nativeScopeKey: result.scopeKey,
            retirementDigest: result.retirementDigest,
          },
        },
      };
    },
    noStart() {
      state.isolation.retire({
        ...proof,
        kind: "no_start",
        retirementDigest: workspaceEvidenceDigest({
          protocol: "project-setup-no-start.v1",
          ...proof,
          target,
        }),
      });
    },
    hold() {
      if (state.isolation.get(reservation.executionId)?.phase !== "retired")
        state.isolation.hold({
          ...proof,
          reason: "scope_unverified",
          nextRetryAt: new Date().toISOString(),
        });
    },
  });
}
