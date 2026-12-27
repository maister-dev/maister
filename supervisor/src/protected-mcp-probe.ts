import type {
  IsolationCapability,
  IsolationIntent,
} from "../../runtime/execution-isolation";
import type {
  ProjectMcpProbe,
  ProjectReceipt,
} from "../../runtime/execution-host-project-operation";
import type { HostState } from "./host-state";
import type { IsolationRegistration } from "./isolation-store";
import type { ApprovedRunner } from "./runner-smoke-engine";

import { createHash } from "node:crypto";

import { canonicalCommandJson } from "../../runtime/command-json";
import { parseIsolationIntent } from "../../runtime/execution-isolation";
import { readProjectMcpProbe } from "../../runtime/execution-host-project-operation";

import { readProjectInput } from "./managed-project-input";
import {
  operatorApprovedMcpEnvAllowlist,
  resolveProtectedMcpEnv,
  validateProtectedMcpEnv,
} from "./mcp-values";
import { workloadMcpServer } from "./mcp-workload";
import {
  createDarwinIsolationReservation,
  createProtectedOperationQualification,
  hasEmptyOfflinePolicyGrants,
  isolationUnavailable,
  verifyProtectedOperationReplay,
} from "./protected-isolation-pipeline";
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
  onJoinInFlight?: (operationId: string) => void;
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

function unavailable(
  message = "Protected project MCP probe is unavailable",
): never {
  return isolationUnavailable(message);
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
    !hasEmptyOfflinePolicyGrants(policy)
  )
    unavailable();

  const reservation = createDarwinIsolationReservation({
    owner: { kind: "mcp_probe", operationId: claim.operationId },
    capabilityDigest: target.capabilityDigest,
    policyDigest: intent.policyDigest,
    authorityDigest: intent.authorityDigest,
    requestDigest: claim.requestDigest,
  });

  const pipeline = createProtectedOperationQualification({
    state,
    intent,
    reservation,
    maxTimeoutMs: 8_000,
    noStartProtocol: "mcp-probe-no-start.v1",
    readCurrentCapability: driver.readCurrentCapability,
    workloadClass: "mcp_probe",
    assertOperationAuthority() {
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
        unavailable();
    },
    fail: unavailable,
  });

  return Object.freeze({
    reservation: pipeline.reservation,
    assertCapability: pipeline.assertCapability,
    assertAuthority: pipeline.assertAuthority,
    assertCompletionAuthority: pipeline.assertCompletionAuthority,
    async run(spec: ProtectedMcpProbeSpec, enteringNative: () => void) {
      const outcome = await pipeline.execute(
        (ctx) => driver.run({ spec, ...ctx }),
        enteringNative,
      );
      const ok =
        !outcome.timedOut && outcome.result.ok && outcome.result.exitCode === 0;

      return {
        ok,
        exitCode: outcome.result.exitCode,
        timedOut: outcome.timedOut,
        reason: outcome.result.reason,
        completion: outcome.completion,
      };
    },
    noStart: pipeline.noStart,
    hold: pipeline.hold,
  });
}

function protectedMcpProbeReplay(
  state: HostState,
  claim: ProjectMcpProbe,
  value: IsolationIntent,
  receipt: ProjectReceipt,
): ProjectReceipt {
  return verifyProtectedOperationReplay({
    state,
    ownerKind: "mcp_probe",
    operationId: claim.operationId,
    projectId: claim.projectId,
    requestDigest: claim.requestDigest,
    authorityDigest: claim.authorityDigest,
    deadline: claim.deadline,
    intent: value,
    receipt,
    requireRetiredOnRejectedOrRetired: true,
    onAcceptedUnretired(scope) {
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
    },
    fail: (message) =>
      unavailable(
        message ??
          "Retained MCP probe lacks this operation's isolation evidence",
      ),
  });
}

type ActiveProtectedMcpProbe = Readonly<{
  projectId: string;
  requestDigest: string;
  authorityDigest: string;
  intentJson: string;
  promise: Promise<ProjectReceipt>;
}>;

const inFlightProtectedMcpProbes = new WeakMap<
  HostState,
  Map<string, ActiveProtectedMcpProbe>
>();

function activeProtectedMcpProbes(
  state: HostState,
): Map<string, ActiveProtectedMcpProbe> {
  let map = inFlightProtectedMcpProbes.get(state);

  if (!map) {
    map = new Map();
    inFlightProtectedMcpProbes.set(state, map);
  }

  return map;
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
  const intentJson = canonicalCommandJson(intent);
  const inFlight = activeProtectedMcpProbes(state);
  const existingInFlight = inFlight.get(claim.operationId);

  if (existingInFlight) {
    if (
      existingInFlight.projectId !== claim.projectId ||
      existingInFlight.requestDigest !== claim.requestDigest ||
      existingInFlight.authorityDigest !== claim.authorityDigest ||
      existingInFlight.intentJson !== intentJson
    )
      unavailable(
        "Protected MCP probe replay differs from the live in-flight operation",
      );

    driver?.onJoinInFlight?.(claim.operationId);

    return await existingInFlight.promise;
  }

  const ledger = state.projectOperations;
  const prior = ledger.lookup(claim);

  if (prior) return protectedMcpProbeReplay(state, claim, intent, prior);
  if (!driver) unavailable("Protected MCP probe driver is unavailable");

  const runPromise = (async (): Promise<ProjectReceipt> => {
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
      throw new SupervisorError(
        "PRECONDITION",
        "Invalid MCP probe configuration",
      );
    }
    if (target.transport !== claim.transport || target.transport !== "stdio")
      unavailable("Protected project MCP probe requires stdio transport");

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
        ...(effectiveRequiredTools
          ? { requiredTools: effectiveRequiredTools }
          : {}),
      };
      let verifiedRetirement:
        | Awaited<ReturnType<typeof qualification.run>>["completion"]["retirement"]
        | undefined;
      try {
        const result = await qualification.run(spec, () => {
          executed = true;
        });

        verifiedRetirement = result.completion.retirement;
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
      } catch (postRunError) {
        if (verifiedRetirement) {
          // Preserve verified scope_empty retirement even if post-run completion
          // authority or storage threw, rather than holding an empty scope.
          if (state.isolation.getOperation(claim.operationId)?.phase !== "retired") {
            state.isolation.retire(verifiedRetirement);
          }
          if (ledger.lookup(claim)?.phase === "accepted") {
            ledger.markIndeterminate(claim);
          }
          throw postRunError;
        }
        throw postRunError;
      }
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
      if (state.isolation.getOperation(claim.operationId)?.phase !== "retired") {
        qualification.hold();
      }
      if (ledger.lookup(claim)?.phase === "accepted")
        ledger.markIndeterminate(claim);
      throw error;
    }
  })();

  const entry: ActiveProtectedMcpProbe = {
    projectId: claim.projectId,
    requestDigest: claim.requestDigest,
    authorityDigest: claim.authorityDigest,
    intentJson,
    promise: runPromise,
  };

  inFlight.set(claim.operationId, entry);
  try {
    return await runPromise;
  } finally {
    if (inFlight.get(claim.operationId) === entry)
      inFlight.delete(claim.operationId);
  }
}
