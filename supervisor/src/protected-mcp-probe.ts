import type {
  IsolationApplied,
  IsolationCapability,
  IsolationIntent,
} from "../../runtime/execution-isolation";
import type {
  ProjectMcpProbe,
  ProjectReceipt,
} from "../../runtime/execution-host-project-operation";
import type { HostState } from "./host-state";
import type {
  IsolationRegistration,
  IsolationReservation,
} from "./isolation-store";
import type { ApprovedRunner } from "./runner-smoke-engine";

import { createHash, randomUUID } from "node:crypto";

import { canonicalCommandJson } from "../../runtime/command-json";
import {
  isolationCapabilityDigest,
  parseIsolationIntent,
} from "../../runtime/execution-isolation";
import { readProjectMcpProbe } from "../../runtime/execution-host-project-operation";
import { workspaceEvidenceDigest } from "../../runtime/workspace-prepare";

import { readProjectInput } from "./managed-project-input";
import {
  operatorApprovedMcpEnvAllowlist,
  resolveProtectedMcpEnv,
  validateProtectedMcpEnv,
} from "./mcp-values";
import { workloadMcpServer } from "./mcp-workload";
import { McpProbeRequestSchema, SupervisorError } from "./types";

export type McpProbeWitness = Extract<
  IsolationRegistration["witness"],
  { driver: "darwin_seatbelt" }
>;

export type ProtectedMcpProbeSpec = Readonly<{
  command: string;
  args: readonly string[];
  env?: Readonly<Record<string, string>>;
  requiredTools?: readonly string[];
}>;

/** Trusted local driver composition for bounded stdio MCP probes under Seatbelt. */
export type ProtectedMcpProbeDriver = Readonly<{
  readCurrentCapability: () => IsolationCapability | null;
  run: (
    input: Readonly<{
      spec: ProtectedMcpProbeSpec;
      timeoutMs: number;
      signal: AbortSignal;
      register: (witness: McpProbeWitness) => void;
      assertReleaseAuthority: () => void;
    }>,
  ) => Promise<
    Readonly<{
      /** The native driver must prove empty scope before returning. */
      scopeKey: string;
      ok: boolean;
      exitCode: number;
      retirementDigest: string;
      reason?: string;
    }>
  >;
}>;

function unavailable(message = "Protected project MCP probe is unavailable"): SupervisorError {
  return new SupervisorError("PRECONDITION", message, {
    details: { reason: "isolation_unavailable" },
  });
}

function emptyProbeResult(operationId: string) {
  return {
    objectId: operationId,
    byteLength: 0,
    sha256: createHash("sha256").digest("hex"),
  };
}

/** Bind a project MCP probe claim to a current native capability and durable receipt. */
export function qualifyProtectedMcpProbe(
  input: Readonly<{
    state: HostState;
    claim: ProjectMcpProbe;
    intent: IsolationIntent;
    driver: ProtectedMcpProbeDriver;
  }>,
) {
  const { state, claim, driver } = input;
  const intent = parseIsolationIntent(input.intent);
  const { owner, target, policy } = intent;
  const deadline = Date.parse(intent.expiresAt);

  if (
    owner.kind !== "mcp_probe" ||
    owner.operationId !== claim.operationId ||
    owner.scope.kind !== "project" ||
    owner.scope.projectId !== claim.projectId ||
    claim.transport !== "stdio" ||
    target.hostKey !== state.hostKey ||
    target.storeId !== claim.storeId ||
    target.storeId !== state.storeId ||
    target.bootId !== state.bootId ||
    target.workspace !== null ||
    intent.authorityDigest !== claim.authorityDigest ||
    intent.expiresAt !== claim.deadline ||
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
          profile.workloadClass === "mcp_probe" &&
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
      kind: "mcp_probe",
      operationId: claim.operationId,
    }),
    driver: "darwin_seatbelt",
    capabilityDigest: target.capabilityDigest,
    policyDigest: intent.policyDigest,
    authorityDigest: intent.authorityDigest,
    requestDigest: claim.requestDigest,
    nextRetryAt: new Date().toISOString(),
  });
  const proof = {
    executionId: reservation.executionId,
    requestDigest: reservation.requestDigest,
    policyDigest: reservation.policyDigest,
    capabilityDigest: reservation.capabilityDigest,
  };
  let witness: McpProbeWitness | undefined;
  let applied: IsolationApplied | undefined;

  function assertAuthority(): void {
    assertCapability();
    state.projectOperations.requireSetup(claim);
    const scope = state.isolation.get(reservation.executionId);

    if (
      !scope ||
      scope.owner_kind !== "mcp_probe" ||
      scope.operation_id !== claim.operationId ||
      scope.request_digest !== claim.requestDigest ||
      scope.authority_digest !== claim.authorityDigest ||
      scope.policy_digest !== reservation.policyDigest ||
      scope.capability_digest !== reservation.capabilityDigest ||
      (scope.phase !== "pending" && scope.phase !== "registered") ||
      state.projectOperations.lookup(claim)?.phase !== "accepted"
    )
      throw unavailable();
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
    assertAuthority,
    assertCompletionAuthority(): void {
      assertAuthority();
      assertRegistered();
    },
    async run(spec: ProtectedMcpProbeSpec, enteringNative: () => void) {
      assertAuthority();
      const launchStartedAt = performance.now();
      const timeoutMs = Math.min(
        8_000,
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
        spec,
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

      const timedOut = launchExpired();
      const ok = !timedOut && result.ok && result.exitCode === 0;

      return {
        ok,
        exitCode: result.exitCode,
        timedOut,
        reason: result.reason,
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
          protocol: "mcp-probe-no-start.v1",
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

function protectedMcpProbeReplay(
  state: HostState,
  claim: ProjectMcpProbe,
  value: IsolationIntent,
  receipt: ProjectReceipt,
): ProjectReceipt {
  const intent = parseIsolationIntent(value);
  const scope = state.isolation.getOperation(claim.operationId);

  const absence = receipt.isolationRetirement;

  if (
    !scope &&
    (receipt.phase === "rejected" || receipt.phase === "retired") &&
    absence?.reason === "no_start" &&
    absence.policyDigest === intent.policyDigest &&
    canonicalCommandJson(absence.owner) === canonicalCommandJson(intent.owner) &&
    canonicalCommandJson(absence.target) === canonicalCommandJson(intent.target)
  )
    return receipt;

  if (
    !scope ||
    scope.owner_kind !== "mcp_probe" ||
    intent.owner.kind !== "mcp_probe" ||
    intent.owner.operationId !== claim.operationId ||
    intent.owner.scope.kind !== "project" ||
    intent.owner.scope.projectId !== claim.projectId ||
    scope.request_digest !== claim.requestDigest ||
    intent.target.workspace !== null ||
    intent.expiresAt !== claim.deadline ||
    intent.authorityDigest !== claim.authorityDigest ||
    scope.authority_digest !== intent.authorityDigest ||
    scope.policy_digest !== intent.policyDigest ||
    scope.capability_digest !== intent.target.capabilityDigest ||
    scope.host_key !== intent.target.hostKey ||
    scope.store_id !== intent.target.storeId ||
    scope.supervisor_boot_id !== intent.target.bootId ||
    (receipt.phase === "completed" &&
      (scope.phase !== "retired" || scope.retirement_kind !== "scope_empty")) ||
    ((receipt.phase === "rejected" || receipt.phase === "retired") &&
      scope.phase !== "retired")
  )
    throw unavailable("Retained MCP probe lacks this operation's isolation evidence");

  if (receipt.phase === "accepted" && scope.phase !== "retired") {
    if (scope.phase !== "held") {
      state.isolation.hold({
        executionId: scope.execution_id,
        requestDigest: scope.request_digest,
        policyDigest: scope.policy_digest,
        capabilityDigest: scope.capability_digest,
        reason: "scope_unverified",
        nextRetryAt: new Date().toISOString(),
      });
    }
    return state.projectOperations.markIndeterminate(claim);
  }

  return receipt;
}

export async function applyProtectedMcpProbe(
  input: Readonly<{
    state: HostState;
    claim: ProjectMcpProbe;
    intent: IsolationIntent;
    approved: ApprovedRunner;
    runtimeRoot: string;
    driver: ProtectedMcpProbeDriver | undefined;
    allowedEnvNames?: ReadonlySet<string>;
  }>,
): Promise<ProjectReceipt> {
  const { state, approved, runtimeRoot, driver } = input;
  const allowedEnvNames =
    input.allowedEnvNames ?? operatorApprovedMcpEnvAllowlist();
  const claim = readProjectMcpProbe(input.claim);
  const intent = parseIsolationIntent(input.intent);
  const ledger = state.projectOperations;
  const prior = ledger.lookup(claim);

  if (prior) return protectedMcpProbeReplay(state, claim, intent, prior);
  if (!driver) throw unavailable("Protected MCP probe driver is unavailable");

  const qualification = qualifyProtectedMcpProbe({
    state,
    claim,
    intent,
    driver,
  });

  const assertCurrent = (): void => {
    ledger.requireSetup(claim);
    const profile = approved(claim);

    if (!profile || (profile.adapter === "codex" && claim.transport === "sse"))
      throw new SupervisorError(
        "PRECONDITION",
        "MCP probe requires the approved runner and transport",
      );
  };

  assertCurrent();
  if (!state.stateDirReal)
    throw new SupervisorError(
      "PRECONDITION",
      "MCP probe requires a persistent host store",
    );

  const bytes = await readProjectInput(state.stateDirReal, claim.projection);
  let target;

  try {
    target = McpProbeRequestSchema.parse(JSON.parse(bytes.toString("utf8")));
  } catch {
    throw new SupervisorError("PRECONDITION", "Invalid MCP probe configuration");
  }
  if (target.transport !== claim.transport || target.transport !== "stdio")
    throw unavailable("Protected project MCP probe requires stdio transport");

  const normalizedClaimTools = claim.requiredTools
    ? [...new Set(claim.requiredTools)].sort()
    : undefined;
  const normalizedTargetTools = target.requiredTools
    ? [...new Set(target.requiredTools)].sort()
    : undefined;

  if (
    normalizedClaimTools !== undefined &&
    (normalizedTargetTools === undefined ||
      normalizedClaimTools.length !== normalizedTargetTools.length ||
      normalizedClaimTools.some((tool, i) => tool !== normalizedTargetTools[i]))
  ) {
    throw new SupervisorError(
      "PRECONDITION",
      "MCP probe required tools changed",
    );
  }

  validateProtectedMcpEnv(target.env, allowedEnvNames);

  assertCurrent();
  qualification.assertCapability();
  const replay = ledger.acceptMcpProbe(claim, qualification.reservation);

  if (replay) return protectedMcpProbeReplay(state, claim, intent, replay);

  const reject = () =>
    ledger.reject(claim, {
      status: 409,
      code: "PRECONDITION",
      reason: "mcp_probe_failed",
    });

  let executed = false;

  try {
    const { requiredTools, ...serverSpec } = target;
    const effectiveRequiredTools = normalizedClaimTools ?? requiredTools;
    const server = serverSpec.distribution
      ? await workloadMcpServer(
          { ...serverSpec, name: "probe" },
          runtimeRoot,
          assertCurrent,
        )
      : serverSpec;

    if (!server.command)
      throw new SupervisorError(
        "PRECONDITION",
        "Protected stdio MCP probe requires a resolved command",
      );

    qualification.assertAuthority();
    assertCurrent();
    const spec: ProtectedMcpProbeSpec = {
      command: server.command,
      args: server.args ?? [],
      ...(server.env
        ? { env: resolveProtectedMcpEnv(server.env, allowedEnvNames) }
        : {}),
      ...(effectiveRequiredTools ? { requiredTools: effectiveRequiredTools } : {}),
    };
    const result = await qualification.run(spec, () => {
      executed = true;
    });

    if (!result.ok) {
      state.isolation.retire(result.completion.retirement);
      return reject();
    }
    qualification.assertCompletionAuthority();
    assertCurrent();
    return ledger.complete(
      claim,
      emptyProbeResult(claim.operationId),
      undefined,
      result.completion,
    );
  } catch (error) {
    if (!executed) {
      if (
        error instanceof SupervisorError &&
        error.code === "EXECUTOR_UNAVAILABLE"
      ) {
        qualification.noStart();
        return ledger.reject(claim, {
          status: 503,
          code: "EXECUTOR_UNAVAILABLE",
          reason: "source_unavailable",
        });
      }
      if (error instanceof SupervisorError && error.code === "PRECONDITION") {
        qualification.noStart();
        return reject();
      }
    }
    qualification.hold();
    if (ledger.lookup(claim)?.phase === "accepted")
      ledger.markIndeterminate(claim);
    throw error;
  }
}
