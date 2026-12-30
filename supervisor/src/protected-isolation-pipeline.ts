import type {
  IsolationApplied,
  IsolationCapability,
  IsolationIntent,
} from "../../runtime/execution-isolation";
import type { ProjectReceipt } from "../../runtime/execution-host-project-operation";
import type { HostState } from "./host-state";
import type {
  IsolationRegistration,
  IsolationReservation,
} from "./isolation-store";

import { randomUUID } from "node:crypto";

import { canonicalCommandJson } from "../../runtime/command-json";
import {
  IsolationCapabilitySchema,
  isolationCapabilityDigest,
  parseIsolationIntent,
} from "../../runtime/execution-isolation";
import { workspaceEvidenceDigest } from "../../runtime/workspace-prepare";

import { SupervisorError } from "./types";

export type DarwinSeatbeltWitness = Extract<
  IsolationRegistration["witness"],
  { driver: "darwin_seatbelt" }
>;

export type IsolationOwnerProof = Readonly<{
  executionId: string;
  capabilityDigest: string;
  policyDigest: string;
  requestDigest: string;
}>;

export function isolationUnavailable(
  message = "The requested workload isolation is unavailable",
  cause?: unknown,
): never {
  throw new SupervisorError("PRECONDITION", message, {
    ...(cause !== undefined ? { cause } : {}),
    details: { reason: "isolation_unavailable" },
  });
}

export function isolationOwnerProof(
  reservation: Pick<
    IsolationReservation,
    "executionId" | "capabilityDigest" | "policyDigest" | "requestDigest"
  >,
): IsolationOwnerProof {
  const { executionId, capabilityDigest, policyDigest, requestDigest } =
    reservation;

  return { executionId, capabilityDigest, policyDigest, requestDigest };
}

export function createDarwinIsolationReservation(
  input: Parameters<typeof createSessionIsolationReservation>[0],
): IsolationReservation {
  return createSessionIsolationReservation(input, "darwin_seatbelt");
}

export function createSessionIsolationReservation(
  input: Readonly<{
    owner: IsolationReservation["owner"];
    capabilityDigest: string;
    policyDigest: string;
    authorityDigest: string;
    requestDigest: string;
    workspace?: IsolationReservation["workspace"];
    physical?: IsolationReservation["physical"];
    nextRetryAt?: string;
  }>,
  driver: IsolationReservation["driver"],
): IsolationReservation {
  return Object.freeze({
    executionId: randomUUID(),
    owner: Object.freeze({ ...input.owner }),
    driver,
    capabilityDigest: input.capabilityDigest,
    policyDigest: input.policyDigest,
    authorityDigest: input.authorityDigest,
    requestDigest: input.requestDigest,
    ...(input.workspace
      ? { workspace: Object.freeze({ ...input.workspace }) }
      : {}),
    ...(input.physical
      ? { physical: Object.freeze({ ...input.physical }) }
      : {}),
    nextRetryAt: input.nextRetryAt ?? new Date().toISOString(),
  });
}

export function verifyDarwinIsolationCapability(
  input: Parameters<typeof verifySessionIsolationCapability>[0],
): boolean {
  return verifySessionIsolationCapability(input, "darwin_seatbelt");
}

export function verifySessionIsolationCapability(
  input: Readonly<{
    capability: unknown;
    hostKey?: string;
    storeId?: string;
    bootId?: string;
    capabilityDigest: string;
    expiresAtMs: number;
    nowMs?: number;
    checkOsArch?: boolean;
    matchProfile: (profile: IsolationCapability["profiles"][number]) => boolean;
  }>,
  driver: IsolationReservation["driver"],
): boolean {
  const parsed = IsolationCapabilitySchema.safeParse(input.capability);
  const nowMs = input.nowMs ?? Date.now();

  if (!parsed.success || input.expiresAtMs <= nowMs) return false;

  const cap = parsed.data;

  if (cap.driver !== driver) return false;
  if (
    input.checkOsArch &&
    (cap.os !== process.platform || cap.arch !== process.arch)
  )
    return false;
  if (input.hostKey !== undefined && cap.hostKey !== input.hostKey)
    return false;
  if (input.storeId !== undefined && cap.storeId !== input.storeId)
    return false;
  if (input.bootId !== undefined && cap.bootId !== input.bootId) return false;

  return (
    isolationCapabilityDigest(cap) === input.capabilityDigest &&
    cap.profiles.some(input.matchProfile)
  );
}

export function hasEmptyOfflinePolicyGrants(
  policy: IsolationIntent["policy"],
): boolean {
  return [
    policy.hardLimits,
    policy.toolIds,
    policy.mcpIds,
    policy.destinationIds,
    policy.serviceIds,
    policy.readOnlyRootIds,
    policy.writableRootIds,
  ].every((values) => values.length === 0);
}

export function buildIsolatedAppliedEvidence(
  input: Readonly<{
    driver?: IsolationReservation["driver"];
    owner: IsolationIntent["owner"];
    target: IsolationIntent["target"];
    policyDigest: string;
    authorityDigest: string;
    executionId: string;
    hostSessionId?: string;
    appliedAt?: string;
  }>,
): IsolationApplied {
  return Object.freeze({
    version: 1,
    executionId: input.executionId,
    ...(input.hostSessionId ? { hostSessionId: input.hostSessionId } : {}),
    driver: input.driver ?? "darwin_seatbelt",
    class: "isolated",
    appliedAt: input.appliedAt ?? new Date().toISOString(),
    authorityDigest: input.authorityDigest,
    policyDigest: input.policyDigest,
    owner: input.owner,
    target: input.target,
  });
}

export function assertRegisteredIsolationScope(
  state: HostState,
  executionId: string,
  expectedScopeKey: string,
  fail: () => never,
): void {
  const current = state.isolation.get(executionId);

  if (
    !current ||
    current.phase !== "registered" ||
    current.native_scope_key !== expectedScopeKey
  )
    fail();
}

export function createBoundedIsolationDeadline(
  maxTimeoutMs: number,
  policyTimeoutMs: number,
  deadlineMs: number,
  onExpired: () => never,
) {
  const launchStartedAt = performance.now();
  const timeoutMs = Math.min(
    maxTimeoutMs,
    policyTimeoutMs,
    deadlineMs - Date.now(),
  );

  if (timeoutMs <= 0) onExpired();
  const launchDeadline = launchStartedAt + timeoutMs;
  const signal = AbortSignal.timeout(timeoutMs);

  return {
    timeoutMs,
    signal,
    isExpired(): boolean {
      return signal.aborted || performance.now() >= launchDeadline;
    },
  };
}

export function isValidScopeRetirementResult(
  result: Readonly<{
    scopeKey: string;
    exitCode: number;
    retirementDigest: string;
  }>,
  expectedScopeKey: string,
): boolean {
  return (
    result.scopeKey === expectedScopeKey &&
    /^[0-9a-f]{64}$/u.test(result.retirementDigest) &&
    Number.isInteger(result.exitCode) &&
    result.exitCode >= 0 &&
    result.exitCode <= 255
  );
}

export function holdUnretiredIsolationScope(
  state: HostState,
  proof: IsolationOwnerProof,
  options?: Readonly<{
    commandId?: string;
    skipIfRetired?: boolean;
    skipIfHeld?: boolean;
    nextRetryAt?: string;
  }>,
): void {
  if (options?.commandId && !state.isolation.hasCommandHold(options.commandId))
    return;

  if (options?.skipIfRetired || options?.skipIfHeld) {
    const scope = state.isolation.get(proof.executionId);

    if (options.skipIfRetired && scope?.phase === "retired") return;
    if (
      options.skipIfHeld &&
      (!scope || scope.phase === "retired" || scope.phase === "held")
    )
      return;
  }

  state.isolation.hold({
    ...proof,
    reason: "scope_unverified",
    nextRetryAt: options?.nextRetryAt ?? new Date().toISOString(),
  });
}

export function noStartRetirementEvidence(
  proof: IsolationOwnerProof,
  digestPayload: unknown,
) {
  return {
    ...proof,
    kind: "no_start" as const,
    retirementDigest: workspaceEvidenceDigest(digestPayload),
  };
}

export function retireNoStartIsolationScope(
  state: HostState,
  proof: IsolationOwnerProof,
  digestPayload: unknown,
): void {
  state.isolation.retire(noStartRetirementEvidence(proof, digestPayload));
}

export function createProtectedOperationQualification(
  input: Readonly<{
    state: HostState;
    intent: IsolationIntent;
    reservation: IsolationReservation;
    maxTimeoutMs: number;
    noStartProtocol: string;
    readCurrentCapability: () => IsolationCapability | null;
    workloadClass: "project_setup" | "mcp_probe";
    assertOperationAuthority: (reservation: IsolationReservation) => void;
    fail: (message?: string) => never;
  }>,
) {
  const {
    state,
    intent,
    reservation,
    maxTimeoutMs,
    noStartProtocol,
    readCurrentCapability,
    workloadClass,
    assertOperationAuthority,
    fail,
  } = input;
  const { owner, target, policy } = intent;
  const deadline = Date.parse(intent.expiresAt);
  const proof = isolationOwnerProof(reservation);

  function assertCapability(): void {
    const ok = verifyDarwinIsolationCapability({
      capability: readCurrentCapability(),
      hostKey: target.hostKey,
      storeId: target.storeId,
      bootId: target.bootId,
      capabilityDigest: target.capabilityDigest,
      expiresAtMs: deadline,
      matchProfile: (profile) =>
        profile.workloadClass === workloadClass &&
        profile.workspace === "none" &&
        profile.network === "none",
    });

    if (!ok) throw fail();
  }

  assertCapability();
  let witness: DarwinSeatbeltWitness | undefined;
  let applied: IsolationApplied | undefined;

  function assertAuthority(): void {
    assertCapability();
    assertOperationAuthority(reservation);
  }

  function assertRegistered(): void {
    if (!witness) throw fail();
    assertRegisteredIsolationScope(
      state,
      reservation.executionId,
      witness.scopeKey,
      fail,
    );
  }

  async function execute<
    TDriverResult extends Readonly<{
      scopeKey: string;
      exitCode: number;
      retirementDigest: string;
    }>,
  >(
    runDriver: (
      context: Readonly<{
        timeoutMs: number;
        signal: AbortSignal;
        register: (next: DarwinSeatbeltWitness) => void;
        assertReleaseAuthority: () => void;
      }>,
    ) => Promise<TDriverResult>,
    enteringNative: () => void,
  ) {
    assertAuthority();
    const bounded = createBoundedIsolationDeadline(
      maxTimeoutMs,
      policy.limits.timeoutMs,
      deadline,
      fail,
    );

    function assertLaunchAuthority(): void {
      assertAuthority();
      if (bounded.isExpired()) throw fail();
    }

    enteringNative();
    const result = await runDriver({
      timeoutMs: bounded.timeoutMs,
      signal: bounded.signal,
      register(next) {
        assertLaunchAuthority();
        if (witness) throw fail();
        state.isolation.registerCommand({ ...proof, witness: next });
        witness = Object.freeze({ ...next });
      },
      assertReleaseAuthority() {
        assertRegistered();
        assertLaunchAuthority();
        applied ??= buildIsolatedAppliedEvidence({
          owner,
          target,
          policyDigest: intent.policyDigest,
          authorityDigest: intent.authorityDigest,
          executionId: reservation.executionId,
        });
      },
    });

    const confirmedApplied = applied;
    const confirmedWitness = witness;

    if (
      !confirmedApplied ||
      !confirmedWitness ||
      !isValidScopeRetirementResult(result, confirmedWitness.scopeKey)
    )
      throw fail();

    return {
      result,
      timedOut: bounded.isExpired(),
      completion: {
        application: {
          ...proof,
          appliedDigest: workspaceEvidenceDigest(confirmedApplied),
        },
        evidence: confirmedApplied,
        retirement: {
          ...proof,
          kind: "scope_empty" as const,
          nativeScopeKey: result.scopeKey,
          retirementDigest: result.retirementDigest,
        },
      },
    };
  }

  return {
    reservation,
    assertCapability,
    assertAuthority,
    assertCompletionAuthority(): void {
      assertAuthority();
      assertRegistered();
    },
    execute,
    noStart(): void {
      retireNoStartIsolationScope(state, proof, {
        protocol: noStartProtocol,
        ...proof,
        target,
      });
    },
    hold(): void {
      holdUnretiredIsolationScope(state, proof, { skipIfRetired: true });
    },
  };
}

export function verifyProtectedOperationReplay(
  input: Readonly<{
    state: HostState;
    ownerKind: "project_setup" | "mcp_probe";
    operationId: string;
    projectId: string;
    requestDigest: string;
    authorityDigest: string;
    deadline: string;
    intent: IsolationIntent;
    receipt: ProjectReceipt;
    requireRetiredOnRejectedOrRetired?: boolean;
    onAcceptedUnretired?: (
      scope: NonNullable<ReturnType<HostState["isolation"]["getOperation"]>>,
    ) => ProjectReceipt;
    fail: (message?: string) => never;
  }>,
): ProjectReceipt {
  const {
    state,
    ownerKind,
    operationId,
    projectId,
    requestDigest,
    authorityDigest,
    deadline,
    receipt,
    fail,
  } = input;
  const intent = parseIsolationIntent(input.intent);
  const scope = state.isolation.getOperation(operationId);
  const absence = receipt.isolationRetirement;

  if (
    !scope &&
    (receipt.phase === "rejected" || receipt.phase === "retired") &&
    absence?.reason === "no_start" &&
    absence.policyDigest === intent.policyDigest &&
    canonicalCommandJson(absence.owner) ===
      canonicalCommandJson(intent.owner) &&
    canonicalCommandJson(absence.target) === canonicalCommandJson(intent.target)
  )
    return receipt;

  const ownerMatches =
    ((ownerKind === "project_setup" &&
      intent.owner.kind === "project_setup" &&
      intent.owner.scope.projectId === projectId) ||
      (ownerKind === "mcp_probe" &&
        intent.owner.kind === "mcp_probe" &&
        intent.owner.scope.kind === "project" &&
        intent.owner.scope.projectId === projectId)) &&
    intent.owner.operationId === operationId;

  if (
    !scope ||
    scope.owner_kind !== ownerKind ||
    !ownerMatches ||
    scope.request_digest !== requestDigest ||
    intent.target.workspace !== null ||
    intent.expiresAt !== deadline ||
    intent.authorityDigest !== authorityDigest ||
    scope.authority_digest !== intent.authorityDigest ||
    scope.policy_digest !== intent.policyDigest ||
    scope.capability_digest !== intent.target.capabilityDigest ||
    scope.host_key !== intent.target.hostKey ||
    scope.store_id !== intent.target.storeId ||
    scope.supervisor_boot_id !== intent.target.bootId ||
    (receipt.phase === "completed" &&
      (scope.phase !== "retired" || scope.retirement_kind !== "scope_empty")) ||
    (input.requireRetiredOnRejectedOrRetired &&
      (receipt.phase === "rejected" || receipt.phase === "retired") &&
      scope.phase !== "retired")
  )
    throw fail();

  if (
    input.onAcceptedUnretired &&
    receipt.phase === "accepted" &&
    scope.phase !== "retired"
  )
    return input.onAcceptedUnretired(scope);

  return receipt;
}
