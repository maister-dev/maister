import { createHash } from "node:crypto";
import path from "node:path";

import { worktreesRoot } from "@/lib/instance-config";

export function agentWorkdirPath(projectSlug: string, runId: string): string {
  return path.join(/* turbopackIgnore: true */ worktreesRoot(), projectSlug, runId);
}

/** Project-owned directory for shared checkouts and their allocation mutex. */
export function sharedAgentWorktreesDirectory(projectSlug: string): string {
  return path.join(/* turbopackIgnore: true */ worktreesRoot(), projectSlug, "agents");
}

/** Shared writable checkout for the existing orchestrator tree root. */
export function sharedAgentWorktreePath(
  projectSlug: string,
  rootRunId: string,
): string {
  return path.join(
    /* turbopackIgnore: true */ sharedAgentWorktreesDirectory(projectSlug),
    rootRunId,
  );
}

/** Ephemeral read-only checkout pinned to the trigger-derived reference. */
export function agentReadOnlyWorkdirPath(
  projectSlug: string,
  runId: string,
): string {
  return path.join(
    /* turbopackIgnore: true */ worktreesRoot(),
    projectSlug,
    `${runId}-ro`,
  );
}

/** Mutable native adapter homes are outside the operational source checkout. */
export function operationalAgentRuntimePath(
  projectSlug: string,
  runId: string,
): string {
  return path.join(
    /* turbopackIgnore: true */ worktreesRoot(),
    projectSlug,
    `${runId}-runtime`,
  );
}

/** Opaque company/run identities cannot escape or alias a project run directory. */
export function companyAgentWorkdirPath(
  companyId: string,
  runId: string,
): string {
  const owner = createHash("sha256")
    .update(JSON.stringify([companyId, runId]))
    .digest("hex");

  return path.join(/* turbopackIgnore: true */ worktreesRoot(), ".company", owner);
}

/** Mutable adapter state remains separate from the company's source witness. */
export function companyAgentRuntimePath(
  companyId: string,
  runId: string,
): string {
  return `${companyAgentWorkdirPath(companyId, runId)}-runtime`;
}

function branchSafeSegment(value: string): string {
  return value.replace(/[^A-Za-z0-9_.-]+/g, "-").replace(/^-+|-+$/g, "");
}

export function agentWorktreeBranchName(input: {
  prefix: string;
  agentId: string;
  runId: string;
}): string {
  const safeAgentId = branchSafeSegment(input.agentId);

  return `${input.prefix}agent-${safeAgentId}-${input.runId.slice(0, 8)}`;
}

export function sharedAgentWorktreeBranchName(input: {
  prefix?: string | null;
  rootRunId: string;
}): string {
  return `${input.prefix ?? "maister/"}agents/${input.rootRunId}`;
}
