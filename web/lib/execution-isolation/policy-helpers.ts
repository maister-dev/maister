import type { LoadedRunnerIsolationSettings } from "@/lib/acp-runners/isolation-settings";
import type { StoredIsolationCapture } from "@/lib/db/isolation-storage-types";
import type { EffectiveIsolationPolicy } from "../../../runtime/isolation-access-policy";

import { resolveIsolationPolicy } from "../../../runtime/isolation-access-policy";

export function requiresIsolation(
  capture: StoredIsolationCapture | null | undefined,
): boolean {
  return (
    capture === null ||
    Boolean(
      capture &&
      (capture.workspace?.required ||
        capture.slots.some(({ required }) => required)),
    )
  );
}

export function settingsRequireIsolation(
  settings: Pick<
    LoadedRunnerIsolationSettings,
    "platform" | "project" | "runners"
  >,
  runnerIds?: readonly string[],
): boolean {
  if (settings.platform.policy?.required || settings.project?.policy?.required)
    return true;
  if (runnerIds) {
    return runnerIds.some(
      (runnerId) => settings.runners.get(runnerId)?.policy?.required === true,
    );
  }

  return [...settings.runners.values()].some(({ policy }) =>
    Boolean(policy?.required),
  );
}

export function isMaisterFacadePolicy(
  policy: Pick<EffectiveIsolationPolicy, "mcpIds">,
): boolean {
  return policy.mcpIds.length === 1 && policy.mcpIds[0] === "maister";
}

export function hasOnlyOfflineAllowedGrants(
  policy: Pick<
    EffectiveIsolationPolicy,
    "toolIds" | "readOnlyRootIds" | "writableRootIds" | "hardLimits"
  >,
): boolean {
  return [
    policy.toolIds,
    policy.readOnlyRootIds,
    policy.writableRootIds,
    policy.hardLimits,
  ].every((ids) => ids.length === 0);
}

export function isApprovedOfflineNetworkPolicy(
  policy: Pick<
    EffectiveIsolationPolicy,
    "network" | "serviceIds" | "destinationIds"
  >,
): boolean {
  return (
    (policy.network === "none" &&
      policy.serviceIds.length === 0 &&
      policy.destinationIds.length === 0) ||
    (policy.network === "allowlist" &&
      (policy.serviceIds.length > 0 || policy.destinationIds.length > 0))
  );
}

export type ApprovedSettingsEgress = Readonly<{
  serviceIds: readonly string[];
  destinationIds: readonly string[];
}>;

/**
 * Derive approved egress grants from explicit owner isolation settings.
 * Platform settings define an upper ceiling only and never synthesize workload
 * grants on their own: project workloads require explicit approval on the
 * project policy, and projectless company workloads require explicit approval
 * on the assigned runner policy. `resolveIsolationPolicy` then intersects every
 * applicable layer (`platform`, `runner`, `project`) so no lower layer can
 * widen an upper ceiling.
 */
export function approvedEgressFromSettings(
  settings: Pick<
    LoadedRunnerIsolationSettings,
    "platform" | "project" | "runners"
  >,
  runnerId: string,
): ApprovedSettingsEgress | undefined {
  const runner = settings.runners.get(runnerId);
  const ownerApproval = settings.project
    ? settings.project.policy
    : runner?.policy;
  const serviceIds = [...new Set(ownerApproval?.serviceIds ?? [])].sort();
  const destinationIds = [
    ...new Set(ownerApproval?.destinationIds ?? []),
  ].sort();

  if (serviceIds.length === 0 && destinationIds.length === 0) return undefined;

  const probe = resolveIsolationPolicy({
    platform: settings.platform.policy,
    restrictions: [
      { layer: "runner", restriction: runner?.policy ?? null },
      ...(settings.project
        ? [{ layer: "project" as const, restriction: settings.project.policy }]
        : []),
    ],
    assignedGrants: { serviceIds, destinationIds },
    demand: { workspace: "none" },
  });

  if (!probe.allowed || probe.policy.network !== "allowlist") return undefined;
  if (
    probe.policy.serviceIds.length === 0 &&
    probe.policy.destinationIds.length === 0
  )
    return undefined;

  return {
    serviceIds: probe.policy.serviceIds,
    destinationIds: probe.policy.destinationIds,
  };
}
