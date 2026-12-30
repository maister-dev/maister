import "server-only";

import type { Db } from "@/lib/execution-host/db";
import type {
  AgentSelectedSkillPin,
  AgentToolAuthorityOverride,
  NativeSubagentPolicy,
} from "@/lib/agents/capability-controls-schema";
import type { DeliveryPolicyOverride } from "@/lib/runs/delivery-policy";
import type { agentProjectLinks } from "@/lib/db/schema";

import { createHash } from "node:crypto";

import { asc, eq, inArray } from "drizzle-orm";

import { retryDigest } from "@/lib/agents/retry-digest";
import { agentProjectMcpAdditions } from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import { localDirectoryContentDigest } from "@/lib/flows";

export function canonicalSelectedSkillPins(
  pins: readonly AgentSelectedSkillPin[] | null | undefined,
): AgentSelectedSkillPin[] | null {
  if (pins === null || pins === undefined) return null;

  return [...pins]
    .map((pin) => ({
      packageName: pin.packageName,
      attachmentId: pin.attachmentId,
      packageInstallId: pin.packageInstallId,
      resolvedRevision: pin.resolvedRevision,
      bundleId: pin.bundleId,
      slug: pin.slug,
      treeDigest: pin.treeDigest,
    }))
    .sort((left, right) => {
      const byPkg = left.packageName.localeCompare(right.packageName);

      if (byPkg !== 0) return byPkg;
      const byBundle = left.bundleId.localeCompare(right.bundleId);

      if (byBundle !== 0) return byBundle;
      const bySlug = left.slug.localeCompare(right.slug);

      if (bySlug !== 0) return bySlug;

      return left.resolvedRevision.localeCompare(right.resolvedRevision);
    });
}

export function canonicalToolAuthorityOverride(
  override: AgentToolAuthorityOverride | null | undefined,
): AgentToolAuthorityOverride | null {
  if (override === null || override === undefined) return null;
  const normalized: AgentToolAuthorityOverride = {};

  if (override.withheldOptionalMcps !== undefined) {
    normalized.withheldOptionalMcps = [
      ...new Set(override.withheldOptionalMcps),
    ].sort((left, right) => left.localeCompare(right));
  }
  if (override.allowedTools !== undefined) {
    normalized.allowedTools = [...new Set(override.allowedTools)].sort(
      (left, right) => left.localeCompare(right),
    );
  }
  if (override.allowedMcpServers !== undefined) {
    normalized.allowedMcpServers = [...new Set(override.allowedMcpServers)].sort(
      (left, right) => left.localeCompare(right),
    );
  }
  if (override.strictEnforcement !== undefined) {
    normalized.strictEnforcement = override.strictEnforcement;
  }

  return Object.keys(normalized).length > 0 ? normalized : null;
}

export function canonicalDeliveryPolicyOverride(
  override: DeliveryPolicyOverride | null | undefined,
): DeliveryPolicyOverride | null {
  if (override === null || override === undefined) return null;
  const normalized: DeliveryPolicyOverride = {};

  if (override.strategy !== undefined) normalized.strategy = override.strategy;
  if (override.push !== undefined) normalized.push = override.push;
  if (override.trigger !== undefined) normalized.trigger = override.trigger;
  if (override.targetBranch !== undefined)
    normalized.targetBranch = override.targetBranch;

  return Object.keys(normalized).length > 0 ? normalized : null;
}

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

export async function loadTaskAgentAttachmentsAdditionalMcpRefs(
  db: Db,
  linkIds: readonly string[],
): Promise<Map<string, string[]>> {
  const byLinkId = new Map<string, string[]>();

  if (linkIds.length === 0) return byLinkId;
  const rows = await db
    .select({
      linkId: agentProjectMcpAdditions.linkId,
      refId: agentProjectMcpAdditions.refId,
    })
    .from(agentProjectMcpAdditions)
    .where(inArray(agentProjectMcpAdditions.linkId, [...new Set(linkIds)]))
    .orderBy(asc(agentProjectMcpAdditions.refId));

  for (const row of rows) {
    const existing = byLinkId.get(row.linkId);

    if (existing) existing.push(row.refId);
    else byLinkId.set(row.linkId, [row.refId]);
  }

  return byLinkId;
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

/** Fields frozen by the 0552 helper admission contract, shared by both versions. */
function helperAttachmentFields(link: typeof agentProjectLinks.$inferSelect) {
  return {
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
  };
}

/** A v1 receipt cannot prove any non-default grant added to the v2 digest. */
export function inheritedHelperAttachmentDigest(
  link: typeof agentProjectLinks.$inferSelect,
  additionalMcpRefs: readonly string[],
): string | null {
  if (
    link.taskParticipation !== "off" ||
    link.memoryWritePolicy !== "auto" ||
    link.promptOverride !== null ||
    additionalMcpRefs.length > 0 ||
    link.selectedSkillPins !== null ||
    link.toolAuthorityOverride !== null ||
    link.nativeSubagentPolicy !== "inherited" ||
    link.deliveryPolicyOverride !== null
  ) return null;

  return retryDigest(helperAttachmentFields(link));
}

/**
 * Version 2 attachment digest (ADR-255, T06 + P6/T31): freezes all
 * execution-relevant attachment fields including task participation, prompt
 * origin/hash, sorted additional MCP identities, memory write policy, and
 * sparse P6 capability controls (selectedSkillPins, toolAuthorityOverride,
 * nativeSubagentPolicy). Non-execution fields (schedulesRevision, linkRevision,
 * updatedAt, routeWhenOverride) are excluded. Sparse P6 keys are omitted when
 * at inherited defaults so pre-0562 stored intents preserve exact digest parity.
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
  const selectedSkillPins = canonicalSelectedSkillPins(link.selectedSkillPins);
  const toolAuthorityOverride = canonicalToolAuthorityOverride(
    link.toolAuthorityOverride,
  );
  const nativeSubagentPolicy: NativeSubagentPolicy =
    link.nativeSubagentPolicy ?? "inherited";
  const deliveryPolicyOverride = canonicalDeliveryPolicyOverride(
    link.deliveryPolicyOverride,
  );

  return retryDigest({
    version: 2,
    ...helperAttachmentFields(link),
    taskParticipation: link.taskParticipation ?? "off",
    memoryWritePolicy: link.memoryWritePolicy ?? "auto",
    promptOrigin,
    promptOverrideSha256,
    additionalMcpRefs,
    ...(selectedSkillPins !== null ? { selectedSkillPins } : {}),
    ...(toolAuthorityOverride !== null ? { toolAuthorityOverride } : {}),
    ...(nativeSubagentPolicy !== "inherited" ? { nativeSubagentPolicy } : {}),
    ...(deliveryPolicyOverride !== null ? { deliveryPolicyOverride } : {}),
  });
}
