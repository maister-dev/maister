// Pure, client-safe execution target schemas, parsers, and eligibility enums
// (ADR-255). Intentionally omits "server-only" so both UI components and server
// modules can share exact wire validation without circular dependencies.

import type {
  AgentTaskParticipation,
  ExecutionTarget,
} from "./execution-witness-types";

import { z } from "zod";

import { MaisterError } from "@/lib/errors-core";

/** A failed primary appears in Backlog while its task remains InFlight. */
export function isRetryBacklogTask(
  taskStatus: string,
  primaryStatus: string | null,
): boolean {
  return taskStatus === "InFlight" &&
    (primaryStatus === "Failed" || primaryStatus === "Abandoned");
}

export const executionTargetSchema: z.ZodType<ExecutionTarget> =
  z.discriminatedUnion("kind", [
    z.strictObject({
      kind: z.literal("unassigned"),
    }),
    z.strictObject({
      kind: z.literal("flow"),
      flowId: z.string().min(1).max(128),
    }),
    z.strictObject({
      kind: z.literal("agent"),
      attachmentId: z.string().min(1).max(128),
    }),
  ]);

/** ADR-255 (P5): direct task assignment participation modes. */
export const agentTaskParticipationSchema = z.enum([
  "off",
  "manual",
  "automatic",
]);

/** Postgres signed 32-bit integer upper bound for attachment concurrency caps. */
export const AGENT_MAX_CONCURRENT_RUNS_MAX = 2_147_483_647;

export const agentMaxConcurrentRunsSchema = z
  .number()
  .int()
  .min(1)
  .max(AGENT_MAX_CONCURRENT_RUNS_MAX)
  .nullable();

export function assertValidMaxConcurrentRuns(
  value: number | null,
): number | null {
  if (value === null) return null;
  const parsed = agentMaxConcurrentRunsSchema.safeParse(value);

  if (!parsed.success) {
    throw new MaisterError(
      "CONFIG",
      "Attachment concurrency limit must be a positive integer or null",
      { details: { reason: "invalid_max_concurrent_runs" } },
    );
  }

  return parsed.data;
}

export const ATTACHMENT_ELIGIBILITY_BLOCKERS = [
  "link_not_found",
  "link_disabled",
  "agent_disabled",
  "agent_quarantined",
  "project_archived",
  "package_unattached",
  "package_not_installed",
  "package_untrusted",
  "definition_unavailable",
  "task_participation_off",
  "mode_not_session",
  "kind_not_code_delivery",
  "flow_bound",
  "manual_trigger_required",
  "workspace_ref_requires_event",
  "risk_tier_destructive",
  "qualifier_excluded",
  "specialist_excluded",
  "workspace_not_worktree",
  "runner_unavailable",
  "host_unavailable",
  "isolation_unsupported",
  "config_invalid",
] as const;

export type AttachmentEligibilityBlocker =
  (typeof ATTACHMENT_ELIGIBILITY_BLOCKERS)[number];

export type AttachmentTaskEligibilitySummary = Readonly<{
  eligible: boolean;
  canParticipate: boolean;
  blockers: readonly AttachmentEligibilityBlocker[];
}>;

export function assertValidTaskParticipation(
  value: AgentTaskParticipation,
): AgentTaskParticipation {
  const parsed = agentTaskParticipationSchema.safeParse(value);

  if (!parsed.success) {
    throw new MaisterError("CONFIG", "Invalid task participation setting", {
      details: { reason: "invalid_task_participation" },
    });
  }

  return parsed.data;
}

export function taskExecutionTargetFromColumns(row: {
  flowId: string | null;
  assignedAgentLinkId: string | null;
}): ExecutionTarget {
  if (row.flowId !== null && row.assignedAgentLinkId !== null) {
    throw new MaisterError(
      "CONFLICT",
      "Task cannot simultaneously target a Flow and a project agent",
      { details: { reason: "execution_target_invariant_violation" } },
    );
  }
  if (row.flowId !== null) {
    return { kind: "flow", flowId: row.flowId };
  }
  if (row.assignedAgentLinkId !== null) {
    return { kind: "agent", attachmentId: row.assignedAgentLinkId };
  }

  return { kind: "unassigned" };
}

export type ParsedTaskExecutionTargetInput =
  | Readonly<{ kind: "omitted" }>
  | Readonly<{
      kind: "set";
      target: ExecutionTarget;
      viaLegacyFlowId: boolean;
    }>;

/**
 * Normalize `executionTarget` vs legacy `flowId` on create/patch/put payloads.
 * Rejects mixed aliases and Flow runner fields on an agent execution target.
 */
export function parseTaskExecutionTargetInput(input: {
  executionTarget?: unknown;
  flowId?: string | null;
  runnerId?: string | null;
  runnerOverrides?: Record<string, string> | null;
}): ParsedTaskExecutionTargetInput {
  const hasExecutionTarget = input.executionTarget !== undefined;
  const hasLegacyFlowId = input.flowId !== undefined;

  if (hasExecutionTarget && hasLegacyFlowId) {
    throw new MaisterError(
      "CONFIG",
      "Provide either executionTarget or legacy flowId, not both",
      { details: { reason: "execution_target_alias_conflict" } },
    );
  }

  let resolved: ParsedTaskExecutionTargetInput;

  if (hasExecutionTarget) {
    const parsed = executionTargetSchema.safeParse(input.executionTarget);

    if (!parsed.success) {
      throw new MaisterError(
        "CONFIG",
        `Invalid executionTarget: ${parsed.error.issues.map((i) => i.message).join("; ")}`,
        { details: { reason: "execution_target_invalid" } },
      );
    }
    resolved = {
      kind: "set",
      target: parsed.data,
      viaLegacyFlowId: false,
    };
  } else if (hasLegacyFlowId) {
    resolved = {
      kind: "set",
      target:
        typeof input.flowId === "string"
          ? { kind: "flow", flowId: input.flowId }
          : { kind: "unassigned" },
      viaLegacyFlowId: true,
    };
  } else {
    resolved = { kind: "omitted" };
  }

  const hasFlowRunnerFields =
    input.runnerId != null ||
    (input.runnerOverrides != null &&
      Object.keys(input.runnerOverrides).length > 0);

  if (
    resolved.kind === "set" &&
    resolved.target.kind === "agent" &&
    hasFlowRunnerFields
  ) {
    throw new MaisterError(
      "CONFIG",
      "Flow runner fields cannot be set when targeting a project agent",
      { details: { reason: "execution_target_runner_forbidden" } },
    );
  }

  return resolved;
}
