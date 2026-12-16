import "server-only";

import type { Db } from "@/lib/execution-host/db";
import type { TaskLaunchPlacementPolicy } from "@/lib/tasks/launch-schema";
import type { projects } from "@/lib/db/schema";

import { eq, inArray } from "drizzle-orm";

import { executionHosts } from "@/lib/db/schema";
import { isMaisterError } from "@/lib/errors";
import { evaluateHostCapability } from "@/lib/execution-host/capability-decision";
import { readActiveDeliveryLease } from "@/lib/execution-host/enrollment/session-lease";
import { getHostByKey } from "@/lib/execution-host/hosts";
import {
  configuredSelectedExecutionEndpoint,
  selectedEndpointAllowsProject,
} from "@/lib/execution-host/selected-endpoint";
import { usesHostWorkspacePreparation } from "@/lib/execution-host/workspace-preparation";
import { filterVisibleProjectBranchNames } from "@/lib/scratch-runs/project-git-visibility";
import {
  launchSourceHostIds,
  readLaunchSourceHost,
} from "@/lib/tasks/launch-source-authority";
import { projectEnrolledLaunchChoices } from "@/lib/tasks/launch-v2";

export type ScratchPlacementProject = Pick<
  typeof projects.$inferSelect,
  | "id"
  | "defaultExecutionHostId"
  | "executionHostAutoPlacement"
  | "executionHostPreferenceRevision"
  | "executionHostSourceRevision"
>;

export type ScratchEffectivePlacementMode =
  | "local_direct"
  | "implicit_configured_direct"
  | "project_default_direct"
  | "project_default_outbound"
  | "explicit_pinned_direct"
  | "explicit_pinned_outbound"
  | "auto_any_eligible";

export type ResolvedScratchEffectivePlacement = Readonly<{
  mode: ScratchEffectivePlacementMode;
  policy: TaskLaunchPlacementPolicy | null;
  inherited: boolean;
  /** Deterministic target host ID when known (null for auto or unregistered implicit direct host). */
  targetHostId: string | null;
  /** True whenever effective placement uses host-owned workspace preparation & addressed catalog. */
  addressed: boolean;
  pinnedLocalHostId?: string;
}>;

export type ResolvedScratchPlacementPolicy = Readonly<{
  policy: TaskLaunchPlacementPolicy | null;
  inherited: boolean;
  pinnedLocalHostId?: string;
}>;

/**
 * Single effective Scratch placement resolver shared by launch-options
 * discovery and launch admission.
 *
 * Covers:
 * - Implicit configured direct supervisor (`MAISTER_SELECTED_EXECUTION_HOST_KEY`)
 * - Project default direct supervisor
 * - Project default enrolled outbound supervisor
 * - Explicit pinned supervisor (direct, outbound, or non-host-prepared local)
 * - Automatic placement (`anyEligible`)
 * - Local Web-managed worktree mode (`local_direct`)
 */
export async function resolveScratchEffectivePlacement(
  db: Db,
  project: ScratchPlacementProject,
  requestedPlacement?: TaskLaunchPlacementPolicy,
): Promise<ResolvedScratchEffectivePlacement> {
  if (requestedPlacement) {
    if (requestedPlacement.kind === "anyEligible") {
      return {
        mode: "auto_any_eligible",
        policy: requestedPlacement,
        inherited: false,
        targetHostId: null,
        addressed: true,
      };
    }

    const [host] = await db
      .select()
      .from(executionHosts)
      .where(eq(executionHosts.id, requestedPlacement.executionHostId))
      .limit(1);

    if (host && host.kind === "outbound") {
      return {
        mode: "explicit_pinned_outbound",
        policy: requestedPlacement,
        inherited: false,
        targetHostId: host.id,
        addressed: true,
      };
    }
    if (host && usesHostWorkspacePreparation(host)) {
      return {
        mode: "explicit_pinned_direct",
        policy: requestedPlacement,
        inherited: false,
        targetHostId: host.id,
        addressed: true,
      };
    }
    if (host) {
      return {
        mode: "local_direct",
        policy: null,
        inherited: false,
        targetHostId: host.id,
        addressed: false,
        pinnedLocalHostId: host.id,
      };
    }

    // Unknown or retired host ID: stay addressed so downstream source/admission checks fail closed.
    return {
      mode: "explicit_pinned_outbound",
      policy: requestedPlacement,
      inherited: false,
      targetHostId: requestedPlacement.executionHostId,
      addressed: true,
    };
  }

  if (project.executionHostAutoPlacement) {
    return {
      mode: "auto_any_eligible",
      policy: { kind: "anyEligible" },
      inherited: true,
      targetHostId: null,
      addressed: true,
    };
  }

  if (project.defaultExecutionHostId) {
    const [host] = await db
      .select()
      .from(executionHosts)
      .where(eq(executionHosts.id, project.defaultExecutionHostId))
      .limit(1);

    if (host?.kind === "outbound") {
      return {
        mode: "project_default_outbound",
        policy: { kind: "pinned", executionHostId: host.id },
        inherited: true,
        targetHostId: host.id,
        addressed: true,
      };
    }
    if (host && usesHostWorkspacePreparation(host)) {
      return {
        mode: "project_default_direct",
        policy: null,
        inherited: true,
        targetHostId: host.id,
        addressed: true,
      };
    }
    if (host) {
      return {
        mode: "local_direct",
        policy: null,
        inherited: true,
        targetHostId: host.id,
        addressed: false,
      };
    }

    // Project names a missing defaultExecutionHostId: keep addressed so options do not hit local Git.
    return {
      mode: "project_default_direct",
      policy: null,
      inherited: true,
      targetHostId: project.defaultExecutionHostId,
      addressed: true,
    };
  }

  const selectedEndpoint = configuredSelectedExecutionEndpoint();
  if (
    selectedEndpoint &&
    selectedEndpointAllowsProject(project.id, selectedEndpoint.hostKey)
  ) {
    const host = await getHostByKey(db, selectedEndpoint.hostKey);
    return {
      mode: "implicit_configured_direct",
      policy: null,
      inherited: true,
      targetHostId:
        host && usesHostWorkspacePreparation(host) ? host.id : null,
      addressed: true,
    };
  }

  return {
    mode: "local_direct",
    policy: null,
    inherited: true,
    targetHostId: null,
    addressed: false,
  };
}

/**
 * Resolve the effective Scratch launch placement policy from an optional caller
 * override and the project's default preference.
 */
export async function resolveScratchPlacementPolicy(
  db: Db,
  project: ScratchPlacementProject,
  requestedPlacement?: TaskLaunchPlacementPolicy,
): Promise<ResolvedScratchPlacementPolicy> {
  const effective = await resolveScratchEffectivePlacement(
    db,
    project,
    requestedPlacement,
  );
  return {
    policy: effective.policy,
    inherited: effective.inherited,
    ...(effective.pinnedLocalHostId
      ? { pinnedLocalHostId: effective.pinnedLocalHostId }
      : {}),
  };
}

/**
 * Filter addressed supervisor refs (`refs/heads/...`) using the shared
 * managed/private Scratch branch visibility policy.
 */
export async function filterAddressedScratchBranches(
  db: Db,
  projectId: string,
  refs: readonly string[],
  viewerUserId: string | null = null,
): Promise<string[]> {
  return filterVisibleProjectBranchNames({
    db,
    projectId,
    viewerUserId,
    refs,
  });
}

export type ScratchPlacementCandidateOption = Readonly<{
  id: string;
  label: string;
  transport: "local_direct" | "addressed_direct" | "outbound_wss" | "outbound_https";
  ready: boolean;
  supportsUploads: boolean;
  supportsWorkspaceFileRef: boolean;
}>;

export type ScratchPlacementOptions = Readonly<{
  effectivePolicy: TaskLaunchPlacementPolicy | null;
  inherited: boolean;
  choices: ReadonlyArray<{ id: string; displayName: string }>;
  candidates: readonly ScratchPlacementCandidateOption[];
  projectDefault: "inherit" | "anyEligible" | "pinned";
  branchHostId: string | null;
  usesAddressedCatalog: boolean;
}>;

async function authorizeScratchSourceHostId(
  db: Db,
  projectId: string,
  hostId: string,
): Promise<string | null> {
  try {
    const source = await readLaunchSourceHost(db, projectId, hostId);
    return source.hostId;
  } catch (error) {
    if (
      isMaisterError(error) &&
      (error.code === "EXECUTOR_UNAVAILABLE" ||
        error.code === "UNAUTHORIZED" ||
        error.code === "PRECONDITION")
    ) {
      return null;
    }
    throw error;
  }
}

/**
 * Shared candidate-resolution helper for `GET /api/scratch-runs/launch-options`
 * and Scratch placement previews.
 */
export async function resolveScratchLaunchPlacementOptions(
  db: Db,
  project: ScratchPlacementProject,
  actorId: string,
  requestedPlacement?: TaskLaunchPlacementPolicy,
): Promise<ScratchPlacementOptions> {
  const [resolved, enrolled] = await Promise.all([
    resolveScratchEffectivePlacement(db, project, requestedPlacement),
    projectEnrolledLaunchChoices(db, project, actorId),
  ]);

  let branchHostId: string | null = null;
  const usesAddressedCatalog = resolved.addressed;

  if (resolved.policy) {
    if (resolved.policy.kind === "pinned") {
      // Never probe an unverified or revoked caller-supplied executionHostId.
      branchHostId = await authorizeScratchSourceHostId(
        db,
        project.id,
        resolved.policy.executionHostId,
      );
    } else {
      const candidateIds = await launchSourceHostIds(
        db,
        project.id,
        resolved.policy,
      ).catch(() => [] as string[]);
      branchHostId = candidateIds[0] ?? null;
    }
  } else if (resolved.addressed && resolved.targetHostId) {
    branchHostId = await authorizeScratchSourceHostId(
      db,
      project.id,
      resolved.targetHostId,
    );
  }

  const candidateDescriptors: Array<{ id: string; displayName?: string }> = [
    ...enrolled.hosts,
  ];
  if (
    resolved.addressed &&
    resolved.targetHostId &&
    !candidateDescriptors.some((choice) => choice.id === resolved.targetHostId)
  ) {
    candidateDescriptors.push({ id: resolved.targetHostId });
  }

  const candidateIds = candidateDescriptors.map((choice) => choice.id);
  const hostRows =
    candidateIds.length > 0
      ? await db
          .select()
          .from(executionHosts)
          .where(inArray(executionHosts.id, candidateIds))
      : [];
  const hostById = new Map(hostRows.map((h) => [h.id, h]));

  const candidates: ScratchPlacementCandidateOption[] = await Promise.all(
    candidateDescriptors.map(async (choice) => {
      const host = hostById.get(choice.id);
      if (!host) {
        return {
          id: choice.id,
          label: choice.displayName ?? choice.id,
          transport: "addressed_direct" as const,
          ready: false,
          supportsUploads: false,
          supportsWorkspaceFileRef: false,
        };
      }
      if (host.kind === "outbound") {
        const lease = await readActiveDeliveryLease(db, host.id);
        const mode = lease?.mode;
        const transport =
          mode === "httpsPoll"
            ? ("outbound_https" as const)
            : ("outbound_wss" as const);
        const ready = host.retiredAt === null && lease !== null;
        const supportsUploads = evaluateHostCapability(host, lease, {
          kind: "data_plane_media",
        }).allowed;
        const supportsWorkspaceFileRef = evaluateHostCapability(host, lease, {
          kind: "data_plane_media",
          requireWorkspaceFileRef: true,
        }).allowed;
        return {
          id: choice.id,
          label: choice.displayName ?? host.displayName,
          transport,
          ready,
          supportsUploads,
          supportsWorkspaceFileRef,
        };
      }
      const ready = host.retiredAt === null && host.readiness === "ready";
      const transport = usesHostWorkspacePreparation(host)
        ? ("addressed_direct" as const)
        : ("local_direct" as const);
      const supportsUploads = evaluateHostCapability(host, null, {
        kind: "data_plane_media",
      }).allowed;
      const supportsWorkspaceFileRef = evaluateHostCapability(host, null, {
        kind: "data_plane_media",
        requireWorkspaceFileRef: true,
      }).allowed;
      return {
        id: choice.id,
        label: choice.displayName ?? host.displayName,
        transport,
        ready,
        supportsUploads,
        supportsWorkspaceFileRef,
      };
    }),
  );

  const projectDefault: "inherit" | "anyEligible" | "pinned" =
    project.executionHostAutoPlacement
      ? "anyEligible"
      : project.defaultExecutionHostId
        ? "pinned"
        : "inherit";

  return {
    effectivePolicy: resolved.policy,
    inherited: resolved.inherited,
    choices: enrolled.hosts,
    candidates,
    projectDefault,
    branchHostId,
    usesAddressedCatalog,
  };
}
