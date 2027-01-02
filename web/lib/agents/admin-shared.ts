import "server-only";

import { NextResponse } from "next/server";
import pino from "pino";

import { isMaisterError } from "@/lib/errors";
import { isAllowlistedOperationalReason } from "@/lib/agents/operational-reason-presenter";
import { pgErrorOf } from "@/lib/db/pg-error";
import { agentDefinitionArtifactPath } from "@/lib/agents/definition";

const log = pino({
  name: "api-admin-agents",
  level: process.env.LOG_LEVEL ?? "info",
});

function statusForCode(code: string, reason?: unknown): number {
  if (code === "CONFIG" && reason === "json_body_too_large") {
    return 413;
  }

  if (
    code === "PRECONDITION" &&
    (reason === "target_ineligible" || reason === "continuation_unsupported")
  ) {
    return 422;
  }

  switch (code) {
    case "UNAUTHENTICATED":
      return 401;
    case "UNAUTHORIZED":
    case "PASSWORD_CHANGE_REQUIRED":
    case "ACCOUNT_INACTIVE":
      return 403;
    case "CONFIG":
      return 422;
    case "CONFLICT":
    case "PRECONDITION":
      return 409;
    case "EXECUTOR_UNAVAILABLE":
      return 503;
    default:
      return 500;
  }
}

export function agentsErrorResponse(err: unknown): NextResponse {
  if (isMaisterError(err)) {
    const rawReason = err.details?.reason;
    const safeReason =
      isAllowlistedOperationalReason(rawReason) ||
      (typeof rawReason === "string" &&
        (rawReason === "json_body_too_large" ||
          rawReason === "host_ineligible" ||
          rawReason === "host_unavailable" ||
          rawReason === "invalid_placement" ||
          rawReason === "capacity_exhausted" ||
          rawReason === "runner_unqualified" ||
          rawReason === "evidence_stale_or_missing" ||
          rawReason === "outbound_lease_inactive" ||
          rawReason === "launch_authority_revoked" ||
          rawReason === "target_ineligible" ||
          rawReason === "continuation_unsupported" ||
          rawReason === "agent_detach_assigned_tasks_exist" ||
          rawReason === "agent_detach_active_owner" ||
          rawReason === "agent_binding_changed" ||
          rawReason === "automatic_participation_unavailable" ||
          rawReason === "invalid_task_participation" ||
          rawReason === "invalid_max_concurrent_runs" ||
          rawReason === "invalid_selected_skill_pins" ||
          rawReason === "selected_skill_collision" ||
          rawReason === "selected_skill_missing" ||
          rawReason === "selected_skill_setup_incomplete" ||
          rawReason === "selected_skill_pin_drift" ||
          rawReason === "selected_skill_untrusted" ||
          rawReason === "selected_skill_unsafe_content" ||
          rawReason === "flow_agent_capability_override_unsupported" ||
          rawReason === "cannot_withhold_required_mcp" ||
          rawReason === "required_mcp_binding_missing" ||
          rawReason === "tool_authority_exceeds_ceiling" ||
          rawReason === "empty_tools_allowlist" ||
          rawReason === "missing_authority_allowlist" ||
          rawReason === "strict_enforcement_conflict" ||
          rawReason === "native_subagent_prohibition_unsupported" ||
          rawReason === "native_subagent_prohibition_unproven" ||
          rawReason === "delivery_policy_inconsistent" ||
          rawReason === "delivery_policy_restricted" ||
          rawReason === "invalid_route_when"))
        ? rawReason
        : undefined;

    return NextResponse.json(
      {
        code: err.code,
        message: err.message,
        ...(safeReason ? { details: { reason: safeReason } } : {}),
      },
      { status: statusForCode(err.code, rawReason) },
    );
  }

  log.error(
    {
      errorType: err instanceof Error ? err.name : typeof err,
      sqlState: pgErrorOf(err)?.code,
      constraint: pgErrorOf(err)?.constraint,
    },
    "agents admin API error",
  );

  return NextResponse.json(
    { code: "CRASH", message: "internal error" },
    { status: 500 },
  );
}

// Project the stored `recommended` jsonb to the wire shape (AgentSummary
// schema, additionalProperties:false): the stored object is faithful to the
// .md frontmatter (snake `branch_base`); the wire DTO is camelCase
// (`branchBase`). Only known keys are emitted.
function projectRecommended(rec: unknown): Record<string, unknown> | null {
  if (!rec || typeof rec !== "object") return null;
  const r = rec as {
    runner?: string;
    branch_base?: string;
    cron?: { expr: string; timezone: string };
    events?: string[];
    eventFilters?: Record<string, unknown>;
    mention?: boolean;
    executionPolicy?: { autoApply?: string; onBudgetBreach?: string };
  };

  return {
    ...(r.runner !== undefined ? { runner: r.runner } : {}),
    ...(r.branch_base !== undefined ? { branchBase: r.branch_base } : {}),
    ...(r.cron !== undefined ? { cron: r.cron } : {}),
    ...(r.events !== undefined ? { events: r.events } : {}),
    ...(r.eventFilters !== undefined ? { eventFilters: r.eventFilters } : {}),
    ...(r.mention !== undefined ? { mention: r.mention } : {}),
    ...(r.executionPolicy !== undefined
      ? { executionPolicy: r.executionPolicy }
      : {}),
  };
}

export function agentIdentity<
  T extends { id?: unknown; name?: unknown; triggers?: unknown },
>(row: T) {
  return { id: row.id, name: row.name, triggers: row.triggers };
}

// Explicit DTO projection — never serialize the raw row (repo rule).
export function projectAgentSummary(
  row: Record<string, unknown>,
): Record<string, unknown> {
  return {
    ...agentIdentity(row),
    packageName: row.packageName,
    versionLabel: row.versionLabel,
    origin: row.origin,
    description: row.description,
    kind: row.kind ?? "code_delivery",
    completion: row.completionContract ?? null,
    taskQualification: row.taskQualification ?? null,
    ...(row.activity === undefined ? {} : { activity: row.activity }),
    runnerId: row.runnerId ?? null,
    workspace: row.workspace,
    workspaceRef: row.workspaceRef ?? null,
    mode: row.mode,
    riskTier: row.riskTier,
    recommended: projectRecommended(row.recommended),
    flowRef: row.flowRef ?? null,
    branchBase: row.branchBase ?? null,
    definitionPath: agentDefinitionArtifactPath(String(row.id)),
    enabled: row.enabled,
    quarantinedAt: row.quarantinedAt ?? null,
    quarantineReason: row.quarantineReason ?? null,
  };
}
