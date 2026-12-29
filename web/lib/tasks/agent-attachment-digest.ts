import "server-only";

import type { Db } from "@/lib/execution-host/db";
import type { agentProjectLinks } from "@/lib/db/schema";

import { createHash } from "node:crypto";

import { asc, eq } from "drizzle-orm";

import { retryDigest } from "@/lib/agents/retry-digest";
import { agentProjectMcpAdditions } from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import { localDirectoryContentDigest } from "@/lib/flows";

export function taskAgentPackageChanged(cause: unknown): MaisterError {
  return new MaisterError(
    "PRECONDITION",
    "The selected agent package cannot be reproduced; inspect its installation and launch again",
    {
      details: { reason: "launch_agent_package_changed" },
      cause,
    },
  );
}

export async function taskAgentPackageContentDigest(
  directory: string,
): Promise<string> {
  try {
    return await localDirectoryContentDigest(directory);
  } catch (cause) {
    throw taskAgentPackageChanged(cause);
  }
}

export async function loadTaskAgentAttachmentAdditionalMcpRefs(
  db: Db,
  linkId: string,
): Promise<string[]> {
  const rows = await db
    .select({ refId: agentProjectMcpAdditions.refId })
    .from(agentProjectMcpAdditions)
    .where(eq(agentProjectMcpAdditions.linkId, linkId))
    .orderBy(asc(agentProjectMcpAdditions.refId));

  return rows.map((row) => row.refId);
}

export type TaskAgentAttachmentDigestExtras = Readonly<{
  additionalMcpRefs?: readonly string[];
}>;

/**
 * Version 2 attachment digest (ADR-255, T06): freezes all execution-relevant
 * attachment fields including task participation, prompt origin/hash, sorted
 * additional MCP identities, and memory write policy, without timestamps or
 * credentials.
 */
export function taskAgentAttachmentDigest(
  link: typeof agentProjectLinks.$inferSelect,
  extras?: TaskAgentAttachmentDigestExtras,
): string {
  const promptOverride = link.promptOverride ?? null;
  const promptOrigin = promptOverride === null ? "package" : "project";
  const promptOverrideSha256 =
    promptOverride === null
      ? null
      : createHash("sha256").update(promptOverride).digest("hex");
  const additionalMcpRefs = [...new Set(extras?.additionalMcpRefs ?? [])].sort(
    (left, right) => left.localeCompare(right),
  );

  return retryDigest({
    version: 2,
    id: link.id,
    enabled: link.enabled,
    taskParticipation: link.taskParticipation ?? "off",
    runnerOverrideId: link.runnerOverrideId,
    branchBase: link.branchBase,
    executionPolicyOverride: link.executionPolicyOverride,
    config: link.config,
    canReadBrain: link.canReadBrain,
    canWriteBrain: link.canWriteBrain,
    memoryEnabled: link.memoryEnabled,
    memoryWritePolicy: link.memoryWritePolicy ?? "auto",
    promptOrigin,
    promptOverrideSha256,
    additionalMcpRefs,
    crossProjectReach: link.crossProjectReach,
    contextRepos: link.contextRepos,
  });
}
