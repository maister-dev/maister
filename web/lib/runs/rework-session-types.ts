import type { SessionPolicy, WorkspacePolicy } from "@/lib/config.schema";
import type { SessionPolicySource } from "@/lib/flows/graph/session-policy";

import { OUTPUT_REPAIR_ENGINE_MIN } from "@/lib/flows/graph/output-repair";
import { semverGte } from "@/lib/flows/semver";

export type ReworkEligibilityReason =
  | "ok"
  | "no_prior_session"
  | "context_exhausted"
  | "adapter_unsupported"
  | "session_unavailable"
  | "runner_incompatible";

export type ReworkSessionEligibility = {
  eligible: boolean;
  reason: ReworkEligibilityReason;
  hint?: "previous_turn_hit_output_token_limit";
  sourceNodeId?: string;
  sourceSessionName?: string;
};

export type ReworkTargetPreview = {
  targetNodeId: string;
  allowedWorkspacePolicies: WorkspacePolicy[];
  resolvedSessionPolicy: SessionPolicy;
  policySource: SessionPolicySource;
  sessionLocked: boolean;
  allowSessionOverride: boolean;
  defaultSessionPolicyByWorkspace: Record<WorkspacePolicy, SessionPolicy>;
  eligibility: ReworkSessionEligibility;
  hasVerifiedCheckpoint: boolean;
};

export type EffectiveReworkSessionSource =
  | SessionPolicySource
  | "operator-override"
  | "rewind-default"
  | "fresh-attempt";

/**
 * Interactive UI default session policy per workspace policy (ADR-252, RWS-01/04/05).
 * `rewind-to-node-checkpoint` and `fresh-attempt` always pre-select `new_session`
 * so an interactive reviewer never accidentally retains stale context after a rollback.
 */
export function resolveReworkSessionDefaults(input: {
  resolvedSessionPolicy: SessionPolicy;
  eligible: boolean;
}): Record<WorkspacePolicy, SessionPolicy> {
  return {
    keep:
      input.resolvedSessionPolicy === "resume" && input.eligible
        ? "resume"
        : "new_session",
    "rewind-to-node-checkpoint": "new_session",
    "fresh-attempt": "new_session",
  };
}

/**
 * Whether the operator is prevented from choosing `resume` for a given workspace
 * policy and target-session eligibility (ADR-252, RWS-01/04).
 */
export function isSessionPolicyLocked(input: {
  workspacePolicy: WorkspacePolicy;
  resolvedSessionPolicy: SessionPolicy;
  allowSessionOverride: boolean;
  eligible: boolean;
}): boolean {
  if (input.workspacePolicy === "fresh-attempt") return true;
  if (!input.eligible) return true;
  if (input.resolvedSessionPolicy === "new_session" && !input.allowSessionOverride) {
    return true;
  }

  return false;
}

/**
 * Runner-side rework session policy resolution (ADR-252, RWS-04/05).
 * Non-interactive API/MCP callers omitting `sessionPolicy` on
 * `rewind-to-node-checkpoint` keep legacy 4-level resolution when
 * `compat.engine_min < "3.18.0"` and default to `new_session` at `>= "3.18.0"`.
 */
export function resolveRunnerReworkSessionPolicy(input: {
  persistedSessionPolicy?: SessionPolicy | null;
  workspacePolicy: WorkspacePolicy;
  resolved: { policy: SessionPolicy; source: SessionPolicySource };
  engineMin?: string | null;
}): { policy: SessionPolicy; source: EffectiveReworkSessionSource } {
  if (input.workspacePolicy === "fresh-attempt") {
    return { policy: "new_session", source: "fresh-attempt" };
  }
  if (
    input.persistedSessionPolicy === "resume" ||
    input.persistedSessionPolicy === "new_session"
  ) {
    return {
      policy: input.persistedSessionPolicy,
      source: "operator-override",
    };
  }
  if (
    input.workspacePolicy === "rewind-to-node-checkpoint" &&
    typeof input.engineMin === "string" &&
    semverGte(input.engineMin, OUTPUT_REPAIR_ENGINE_MIN)
  ) {
    return { policy: "new_session", source: "rewind-default" };
  }

  return { policy: input.resolved.policy, source: input.resolved.source };
}
