import "server-only";

import type { agentProjectLinks } from "@/lib/db/schema";

import { retryDigest } from "@/lib/agents/retry-digest";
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

/** Freeze execution-relevant attachment fields without timestamps or credentials. */
export function taskAgentAttachmentDigest(
  link: typeof agentProjectLinks.$inferSelect,
): string {
  return retryDigest({
    id: link.id,
    enabled: link.enabled,
    runnerOverrideId: link.runnerOverrideId,
    branchBase: link.branchBase,
    executionPolicyOverride: link.executionPolicyOverride,
    config: link.config,
    canReadBrain: link.canReadBrain,
    canWriteBrain: link.canWriteBrain,
    memoryEnabled: link.memoryEnabled,
    crossProjectReach: link.crossProjectReach,
    contextRepos: link.contextRepos,
  });
}
