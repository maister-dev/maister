import "server-only";

import type { Db } from "@/lib/execution-host/db";
import type { tasks } from "@/lib/db/schema";
import type { TaskLaunchPlacementPolicy } from "./launch-schema";

import { sql, eq } from "drizzle-orm";
import { projects } from "@/lib/db/schema";

import { readActiveDeliveryLease } from "@/lib/execution-host/enrollment/session-lease";
import { requireAppliedProjectBinding } from "@/lib/execution-host/project-binding-delivery";
import { eligibleDirectHostIds } from "@/lib/execution-host/project-preference";
import { MaisterError, isMaisterError } from "@/lib/errors";

export type LaunchSourceHost = Readonly<{
  hostId: string;
  binding: null | Readonly<{ grantRevision: string; digest: string; sessionId: string; generation: string }>;
}>;

export type DirectHostResolver = typeof eligibleDirectHostIds;

type SourceHostOptions = Readonly<{
  requiresRepositorySource?: boolean;
  directHostIds?: DirectHostResolver;
}>;

/** A manual NONE launch still needs a current host binding. Only an automatic
 * root additionally needs a repository revision for qualification evidence. */
export function launchRequiresRepositorySource(
  workspace: "none" | "repo_read" | "worktree",
  basis: "manual" | "automatic" | "execution_child",
  qualificationMode?: typeof tasks.$inferSelect.qualificationMode,
): boolean {
  return workspace !== "none" ||
    (basis === "automatic" && qualificationMode !== "execution_child");
}

export async function launchSourceHostIds(
  db: Db,
  projectId: string,
  placement: TaskLaunchPlacementPolicy,
  options?: SourceHostOptions,
): Promise<readonly string[]> {
  if (placement.kind === "pinned") return [placement.executionHostId];
  const requiresGitOp =
    options?.requiresRepositorySource === false
      ? sql``
      : sql`AND delivery.effective_operations ? 'resolveWorkspaceRevision'`;
  const { rows } = await db.execute<{ host_id: string }>(sql`
    SELECT grant_row.host_id FROM execution_host_project_grants grant_row
    JOIN execution_hosts host ON host.id = grant_row.host_id AND host.retired_at IS NULL
    JOIN execution_host_delivery delivery ON delivery.host_id = grant_row.host_id
      AND delivery.generation = grant_row.binding_ack_generation AND delivery.closed_at IS NULL
      AND delivery.expires_at > statement_timestamp()
    WHERE grant_row.project_id = ${projectId} AND grant_row.revoked_at IS NULL
      AND grant_row.binding_ack_action = 'install'
      ${requiresGitOp}
    ORDER BY grant_row.host_id
  `);
  const directHostIds = options?.directHostIds ?? eligibleDirectHostIds;
  return [...rows.map((row) => row.host_id), ...await directHostIds(db, projectId)];
}

export async function readLaunchSourceHost(
  db: Db,
  projectId: string,
  hostId: string,
  options?: SourceHostOptions,
): Promise<LaunchSourceHost> {
  const directHostIds = options?.directHostIds ?? eligibleDirectHostIds;
  if ((await directHostIds(db, projectId)).includes(hostId)) {
    const [project] = await db
      .select({ sourceKind: projects.sourceKind })
      .from(projects)
      .where(eq(projects.id, projectId));
    if (project?.sourceKind === "remote") throw sourceUnavailable();
    return { hostId, binding: null };
  }
  const lease = await readActiveDeliveryLease(db, hostId);
  if (
    !lease ||
    (options?.requiresRepositorySource !== false &&
      !lease.effectiveOperations.includes("resolveWorkspaceRevision"))
  )
    throw sourceUnavailable();
  try {
    const grant = await requireAppliedProjectBinding(db, hostId, projectId);
    return { hostId, binding: {
      grantRevision: grant.revision, digest: grant.digest, sessionId: lease.sessionId,
      generation: lease.generation.toString(),
    } };
  } catch (error) {
    if (!isMaisterError(error) || error.details?.reason !== "project_binding_required") throw error;
    throw sourceUnavailable(error);
  }
}

export async function assertLaunchSourceHostCurrent(
  db: Db, projectId: string, source: LaunchSourceHost,
  options?: Pick<SourceHostOptions, "requiresRepositorySource">,
): Promise<void> {
  const { binding } = await readLaunchSourceHost(db, projectId, source.hostId, options);
  if (binding?.grantRevision !== source.binding?.grantRevision ||
    binding?.digest !== source.binding?.digest || binding?.generation !== source.binding?.generation ||
    binding?.sessionId !== source.binding?.sessionId) throw sourceUnavailable();
}

function sourceUnavailable(cause?: unknown): MaisterError {
  return new MaisterError("EXECUTOR_UNAVAILABLE", "No current host grant can verify this repository revision", {
    cause,
    details: { reason: "launch_source_host_unavailable" },
  });
}
