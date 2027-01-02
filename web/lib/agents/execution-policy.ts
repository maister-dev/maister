// Agent runner-policy resolution (ADR-106, M39 Phase 5). The agent definition
// ships a SIMPLIFIED policy projection (`recommended.executionPolicy =
// { autoApply, onBudgetBreach }`); the per-project instance
// (`agent_project_links.execution_policy_override`) overrides it PER FIELD. This
// module folds that simplified projection onto the rich ExecutionPolicy
// (lib/runs/execution-policy.ts) so a single resolved policy can be snapshotted
// onto runs.execution_policy at launch — the same column the flow runner +
// budget watchdog already read back.
//
// Mapping (owner-confirmed, ADR-106):
//  - autoApply 'off'         → B1 permissions=ask,          B2 humanGate=stop
//  - autoApply 'permissions' → B1 permissions=auto_approve, B2 humanGate=stop   ("с чел")
//  - autoApply 'full'        → B1 permissions=auto_approve, B2 humanGate=auto_pass ("без чел")
//  - autoApply unset         → inherit the base preset/overrides (no change)
//  - onBudgetBreach          → the ADR-106 onBudgetBreach axis (unset = inherit)
//
// Precedence (Q3, per field): instance override → agent recommended → base.

import type {
  AgentToolAuthorityOverride,
  NativeSubagentPolicy,
} from "@/lib/agents/capability-controls-schema";
import type { AgentExecutionPolicyRecommendation } from "@/lib/db/schema";
import type { SupervisorDiagnosticsStatus } from "@/lib/execution-host";

import pino from "pino";

import { retryDigest } from "./retry-digest";

import {
  ConversationSmokeV1Schema,
  freshConversationSmoke,
} from "../../../runtime/conversation-smoke";
import { getAdapterSupportById } from "@/lib/acp-runners/adapter-support";
import { MaisterError } from "@/lib/errors";
import {
  type ExecutionPolicy,
  type ExecutionPolicyOverrides,
  defaultExecutionPolicy,
  resolveExecutionPolicy,
} from "@/lib/runs/execution-policy";
import { applyDefaultBudgetForUnattended } from "@/lib/runs/budget-default";

const log = pino({
  name: "agent-execution-policy",
  level: process.env.LOG_LEVEL ?? "info",
});

const NATIVE_SUBAGENT_PROHIBITION_PROBE_VERSION = 1;
const NATIVE_SUBAGENT_PROHIBITION_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1_000;

export function nativeSubagentPolicyDigest(
  toolAuthorityOverride: AgentToolAuthorityOverride | null,
  nativeSubagentPolicy: NativeSubagentPolicy,
): string {
  return retryDigest({ toolAuthorityOverride, nativeSubagentPolicy });
}

/** Recheck the exact isolated purpose independently of task or named-runner smoke. */
export function assertConversationPolicySupported(input: Readonly<{
  hostKey: string;
  runnerProfileDigest: string;
  policyDigest: string;
  diagnostics: SupervisorDiagnosticsStatus;
  evaluatedAt?: Date;
}>): void {
  const { diagnostics } = input;
  const adapters = diagnostics.kind === "ready"
    ? diagnostics.diagnostics.adapters.filter((item) => item.id === "claude")
    : [];
  const adapter = adapters.length === 1 ? adapters[0] : undefined;
  const evidence = ConversationSmokeV1Schema.safeParse(adapter?.smoke.conversationV1);

  if (!adapter?.available || !evidence.success || evidence.data.status !== "ok" ||
      evidence.data.hostKey !== input.hostKey ||
      evidence.data.adapterVersion !== adapter.version ||
      evidence.data.runnerProfileDigest !== input.runnerProfileDigest ||
      evidence.data.policyDigest !== input.policyDigest ||
      !freshConversationSmoke(evidence.data, input.evaluatedAt ?? new Date())) {
    log.warn(
      { purpose: "project_agent_conversation", diagnosticsKind: diagnostics.kind },
      "Conversation smoke unavailable or out of date",
    );
    throw new MaisterError(
      "EXECUTOR_UNAVAILABLE",
      "A matching conversation probe is required",
      { details: { reason: "native_subagent_prohibition_unproven" } },
    );
  }
  log.debug(
    { purpose: evidence.data.purpose, probeVersion: evidence.data.probeVersion },
    "Conversation capability verified",
  );
}

export type NativeSubagentPolicyAvailability = Readonly<{
  available: boolean;
  status: "enforced" | "unavailable";
  reason:
    | "ok"
    | "native_subagent_prohibition_unsupported"
    | "native_subagent_prohibition_unproven";
  liveGap: string | null;
}>;

export type NativeSubagentPolicyCheckInput = Readonly<{
  hostId: string;
  adapter: string;
  permissionPolicy: string;
  mode: "native" | "isolated";
  policyDigest: string;
  isResume: boolean;
  checkDiagnostics: () => Promise<SupervisorDiagnosticsStatus>;
  evaluatedAt?: Date;
}>;

/**
 * ADR-255 (P6/EDGE-DAD-01): inspects live host diagnostics and adapter catalog
 * capabilities to determine whether strict native-subagent prohibition has fresh,
 * verified evidence for the exact `(hostId, adapter, adapterVersion,
 * permissionPolicy, mode, policyDigest, resume)` tuple. Never fabricates proof
 * or relaxes offline Codex isolation.
 */
export async function evaluateNativeSubagentPolicyAvailability(
  input: NativeSubagentPolicyCheckInput,
): Promise<NativeSubagentPolicyAvailability> {
  const support = getAdapterSupportById(input.adapter);

  log.debug(
    {
      hostId: input.hostId,
      adapter: input.adapter,
      permissionPolicy: input.permissionPolicy,
      mode: input.mode,
      policyDigest: input.policyDigest,
      isResume: input.isResume,
      resumeStrategy: support?.resumeStrategy ?? "unknown",
    },
    "native-subagent-policy-tuple-checked",
  );

  if (input.permissionPolicy === "dangerously_skip_permissions") {
    return {
      available: false,
      status: "unavailable",
      reason: "native_subagent_prohibition_unsupported",
      liveGap: `Adapter "${input.adapter}" uses dangerously_skip_permissions, which bypasses the capability_guard seam required for native subagent prohibition.`,
    };
  }

  if (!support || support.resumeStrategy !== "session_resume") {
    return {
      available: false,
      status: "unavailable",
      reason: "native_subagent_prohibition_unsupported",
      liveGap: `Adapter "${input.adapter}" (${support?.resumeStrategy ?? "unknown"}) does not have verified session resume and native subagent control evidence.`,
    };
  }

  const diagnostics = await input.checkDiagnostics();

  if (diagnostics.kind !== "ready") {
    log.warn(
      {
        hostId: input.hostId,
        adapter: input.adapter,
        diagnosticsKind: diagnostics.kind,
      },
      "native-subagent-prohibition-evidence-unavailable",
    );

    return {
      available: false,
      status: "unavailable",
      reason: "native_subagent_prohibition_unproven",
      liveGap: `Host diagnostics unavailable (${diagnostics.message}); native subagent prohibition remains unproven.`,
    };
  }

  const adapterDiag = diagnostics.diagnostics.adapters.find(
    (entry) => entry.id === input.adapter,
  );

  if (!adapterDiag || !adapterDiag.available) {
    log.warn(
      {
        hostId: input.hostId,
        adapter: input.adapter,
        available: adapterDiag?.available ?? false,
      },
      "native-subagent-prohibition-evidence-unavailable",
    );

    return {
      available: false,
      status: "unavailable",
      reason: "native_subagent_prohibition_unproven",
      liveGap: `Adapter "${input.adapter}" is unavailable on host ${input.hostId}.`,
    };
  }

  if (adapterDiag.smoke.capabilityEnforcement.status !== "ok") {
    log.warn(
      {
        hostId: input.hostId,
        adapter: input.adapter,
        capabilityEnforcementStatus:
          adapterDiag.smoke.capabilityEnforcement.status,
      },
      "native-subagent-prohibition-evidence-unavailable",
    );

    return {
      available: false,
      status: "unavailable",
      reason: "native_subagent_prohibition_unproven",
      liveGap: `Capability enforcement smoke is ${adapterDiag.smoke.capabilityEnforcement.status} on host ${input.hostId}.`,
    };
  }

  const evidence = adapterDiag.smoke.nativeSubagentProhibition;

  if (!evidence || evidence.status !== "ok" || evidence.staleReason !== null) {
    log.warn(
      {
        hostId: input.hostId,
        adapter: input.adapter,
        adapterVersion: adapterDiag.version,
        evidenceStatus: evidence?.status ?? "missing",
        staleReason: evidence?.staleReason ?? null,
      },
      "native-subagent-prohibition-evidence-unavailable",
    );

    return {
      available: false,
      status: "unavailable",
      reason: "native_subagent_prohibition_unproven",
      liveGap:
        evidence?.reason ??
        `Native subagent prohibition is unproven on host ${input.hostId} for ${input.adapter} (${input.mode}).`,
    };
  }

  const evaluatedAt = input.evaluatedAt ?? new Date();
  const checkedAtMs = evidence.checkedAt
    ? new Date(evidence.checkedAt).getTime()
    : Number.NaN;
  const ageMs = evaluatedAt.getTime() - checkedAtMs;

  if (
    evidence.probeVersion !== NATIVE_SUBAGENT_PROHIBITION_PROBE_VERSION ||
    !Number.isFinite(ageMs) ||
    ageMs < 0 ||
    ageMs > NATIVE_SUBAGENT_PROHIBITION_MAX_AGE_MS ||
    evidence.hostId !== input.hostId ||
    !adapterDiag.version ||
    evidence.adapterVersion !== adapterDiag.version ||
    evidence.mode !== input.mode ||
    evidence.policyDigest !== input.policyDigest ||
    (input.isResume && evidence.resumeVerified !== true)
  ) {
    log.warn(
      {
        hostId: input.hostId,
        adapter: input.adapter,
        adapterVersion: adapterDiag.version,
        evidenceProbeVersion: evidence.probeVersion,
        evidenceHostId: evidence.hostId,
        evidenceAdapterVersion: evidence.adapterVersion,
        evidenceMode: evidence.mode,
        evidencePolicyDigest: evidence.policyDigest,
        expectedPolicyDigest: input.policyDigest,
        resumeVerified: evidence.resumeVerified,
        isResume: input.isResume,
      },
      "native-subagent-prohibition-evidence-unavailable",
    );

    return {
      available: false,
      status: "unavailable",
      reason: "native_subagent_prohibition_unproven",
      liveGap: `Cached native subagent prohibition evidence is stale or does not match the current host, adapter version, mode, policy digest, or resume requirement.`,
    };
  }

  return {
    available: true,
    status: "enforced",
    reason: "ok",
    liveGap: null,
  };
}

/**
 * ADR-255 (P6/EDGE-DAD-01): runtime gate executed before session creation AND
 * before session resume. `"inherited"` and `"allowed"` confer no new privilege;
 * `"forbidden"` refuses launch/resume with `EXECUTOR_UNAVAILABLE` unless fresh
 * verified evidence matches the exact execution tuple.
 */
export async function assertNativeSubagentPolicySupported(
  input: NativeSubagentPolicyCheckInput &
    Readonly<{ policy: NativeSubagentPolicy }>,
): Promise<Readonly<{ allowed: true; forbidNativeSubagents: boolean }>> {
  if (input.policy === "inherited" || input.policy === "allowed") {
    log.debug(
      {
        hostId: input.hostId,
        adapter: input.adapter,
        policy: input.policy,
      },
      "native-subagent-policy-tuple-checked",
    );

    return { allowed: true, forbidNativeSubagents: false };
  }

  const availability = await evaluateNativeSubagentPolicyAvailability(input);

  if (!availability.available) {
    throw new MaisterError(
      "EXECUTOR_UNAVAILABLE",
      availability.liveGap ??
        `Native subagent prohibition is unavailable for adapter "${input.adapter}"`,
      {
        details: {
          reason: availability.reason,
          adapter: input.adapter,
          hostId: input.hostId,
          liveGap: availability.liveGap,
        },
      },
    );
  }

  return { allowed: true, forbidNativeSubagents: true };
}

export function resolveAgentExecutionPolicy(args: {
  instanceOverride?: AgentExecutionPolicyRecommendation | null;
  recommended?: AgentExecutionPolicyRecommendation | null;
  base?: ExecutionPolicy | null;
}): ExecutionPolicy {
  const autoApply =
    args.instanceOverride?.autoApply ?? args.recommended?.autoApply;
  const onBudgetBreach =
    args.instanceOverride?.onBudgetBreach ?? args.recommended?.onBudgetBreach;

  const base = args.base ?? defaultExecutionPolicy();
  const overrides: ExecutionPolicyOverrides = { ...(base.overrides ?? {}) };

  // autoApply → B1 permissions + B2 humanGate. An explicit value (incl. 'off')
  // overrides the base so an agent can force normal HITL on an auto preset.
  if (autoApply === "off") {
    overrides.permissions = "ask";
    overrides.humanGate = "stop";
  } else if (autoApply === "permissions") {
    overrides.permissions = "auto_approve";
    overrides.humanGate = "stop";
  } else if (autoApply === "full") {
    overrides.permissions = "auto_approve";
    overrides.humanGate = "auto_pass";
  }
  // autoApply unset → inherit base permissions/humanGate.

  if (onBudgetBreach) overrides.onBudgetBreach = onBudgetBreach;

  // Omit an empty overrides object so the no-policy case snapshots identically to
  // the runs.execution_policy column default (`{ preset: "supervised" }`).
  return Object.keys(overrides).length > 0
    ? { preset: base.preset, overrides }
    : { preset: base.preset };
}

export function resolveAgentLaunchExecutionPolicy(args: {
  instanceOverride?: AgentExecutionPolicyRecommendation | null;
  recommended?: AgentExecutionPolicyRecommendation | null;
  projectDefault?: ExecutionPolicy | null;
}): ExecutionPolicy {
  return applyDefaultBudgetForUnattended(
    resolveAgentExecutionPolicy({
      instanceOverride: args.instanceOverride,
      recommended: args.recommended,
      base: resolveExecutionPolicy({ projectDefault: args.projectDefault }),
    }),
  );
}
