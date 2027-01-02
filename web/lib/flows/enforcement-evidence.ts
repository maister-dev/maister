import "server-only";

import type {
  AiCodingSettings,
  CapabilityAgent,
  JudgeSettings,
} from "@/lib/config.schema";
import type { SupervisorDiagnosticsStatus } from "@/lib/execution-host";
import type { RunnerSnapshot } from "@/lib/acp-runners/resolve";

import { runnerSupervisorInput } from "@/lib/acp-runners/spawn-intent";
import { assertConversationPolicySupported } from "@/lib/agents/execution-policy";
import { MaisterError } from "@/lib/errors";

import { runnerSmokeProfileDigest } from "../../../runtime/runner-smoke-profile";
import { conversationPolicyDigest } from "../../../runtime/conversation-smoke";

import {
  ENFORCEABILITY_BY_AGENT,
  evaluateNodeEnforcement,
  type EnforceabilityTable,
} from "./enforcement";

export function isConversationRunner(runner: RunnerSnapshot): boolean {
  return (
    runner.adapter === "claude" &&
    runner.capabilityAgent === "claude" &&
    runner.permissionPolicy === "default" &&
    runner.provider?.kind === "anthropic" &&
    Object.keys(runner.provider).length === 1 &&
    !Object.keys(runner.env ?? {}).length
  );
}

export function assertConversationEnforcementEvidence(
  input: Readonly<{
    runner: RunnerSnapshot;
    diagnostics: SupervisorDiagnosticsStatus;
    hostKey: string;
    policyDigest: string;
  }>,
): void {
  const { runner, hostKey, diagnostics, policyDigest } = input;

  // The smoke digest deliberately normalizes permissions. Check the actual
  // runner before computing it so a bypass profile cannot reuse that proof.
  if (!isConversationRunner(runner))
    throw new MaisterError(
      "EXECUTOR_UNAVAILABLE",
      "Conversation runner is unavailable",
      {
        details: { reason: "native_subagent_prohibition_unproven" },
      },
    );
  assertConversationPolicySupported({
    hostKey,
    diagnostics,
    runnerProfileDigest: runnerSmokeProfileDigest(
      runnerSupervisorInput({ snapshot: runner }),
    ),
    policyDigest: conversationPolicyDigest(policyDigest),
  });
}

// ADR-130 (DES-6): the async launch evidence gate for strict tools/mcps. Mirrors
// `assertReadOnlySessionEvidence`. It admits a strict-enforced launch only when the
// resolved adapter's `capabilityEnforcement` smoke is cached `ok`, the runner is not
// `dangerously_skip_permissions` (the seam is structurally inert under skip-perms,
// DES-4), and diagnostics are reachable — otherwise it refuses with
// `EXECUTOR_UNAVAILABLE` naming the missing evidence (never a false-enforce, ADR-032).
export async function assertEnforcementEvidence(args: {
  settings: AiCodingSettings | JudgeSettings | undefined;
  agent: CapabilityAgent;
  // REQUIRED (not optional): the resolved runner's permission policy. The
  // skip-perms refusal is dead if a caller forgets to pass it (the seam is inert
  // under skip-perms → silent false-enforce, ADR-032). Required-ness makes a
  // dropped caller a compile error, not a runtime hole.
  permissionPolicy: string;
  table?: EnforceabilityTable;
  checkDiagnostics: () => Promise<SupervisorDiagnosticsStatus>;
}): Promise<void> {
  const table = args.table ?? ENFORCEABILITY_BY_AGENT;
  const strictEnforced = evaluateNodeEnforcement(
    args.settings,
    args.agent,
    table,
  ).some(
    (e) =>
      (e.class === "tools" || e.class === "mcps") && e.verdict === "enforced",
  );

  if (!strictEnforced) return;

  await assertCapabilityGuardEvidence(args);
}

/** Shared evidence gate for server-owned policies, including a deny-all native profile. */
export async function assertCapabilityGuardEvidence(args: {
  agent: CapabilityAgent;
  permissionPolicy: string;
  checkDiagnostics: () => Promise<SupervisorDiagnosticsStatus>;
}): Promise<void> {
  if (args.permissionPolicy === "dangerously_skip_permissions") {
    throw new MaisterError(
      "EXECUTOR_UNAVAILABLE",
      `agent "${args.agent}" uses dangerously_skip_permissions — incompatible with strict tools/mcps enforcement (capability_guard requires permissionPolicy=default; ADR-130)`,
    );
  }

  const diagnostics = await args.checkDiagnostics();

  if (diagnostics.kind !== "ready") {
    throw new MaisterError(
      "EXECUTOR_UNAVAILABLE",
      `strict capability enforcement for agent "${args.agent}" cannot launch — supervisor diagnostics unavailable: ${diagnostics.message}`,
      { details: { reason: "capability_enforcement_unproven" } },
    );
  }

  const adapter = diagnostics.diagnostics.adapters.find(
    (item) => item.id === args.agent,
  );
  const evidence = adapter?.smoke.capabilityEnforcement;

  if (!evidence || evidence.status !== "ok") {
    throw new MaisterError(
      "EXECUTOR_UNAVAILABLE",
      `strict capability enforcement for agent "${args.agent}" cannot launch — capabilityEnforcement smoke is ${evidence?.status ?? "missing"}: ${evidence?.reason ?? "run the smoke ritual (pnpm -C supervisor smoke:acp --capability-enforcement)"}`,
      { details: { reason: "capability_enforcement_unproven" } },
    );
  }
}
