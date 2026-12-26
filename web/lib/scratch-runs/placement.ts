import "server-only";

import type { Db } from "@/lib/execution-host/db";
import type { TaskLaunchPlacementPolicy } from "@/lib/tasks/launch-schema";
import type { projects } from "@/lib/db/schema";

import { and, eq, inArray, isNotNull, isNull, or, sql } from "drizzle-orm";

import {
  executionHostCredentials,
  executionHostDelivery,
  executionHostEnrollments,
  executionHostObservations,
  executionHostPressure,
  executionHostProjectGrants,
  executionHosts,
  users,
} from "@/lib/db/schema";
import { isMaisterError, MaisterError } from "@/lib/errors";
import { evaluateHostCapability } from "@/lib/execution-host/capability-decision";
import type { ActiveDeliveryLease } from "@/lib/execution-host/enrollment/session-lease";
import { getHostByKey } from "@/lib/execution-host/hosts";
import {
  assertPinnedHostInProjectScope,
  eligibleDirectHostIds,
} from "@/lib/execution-host/project-preference";
import {
  configuredExecutionEndpointForHost,
  configuredSelectedExecutionEndpoint,
  selectedEndpointAllowsProject,
} from "@/lib/execution-host/selected-endpoint";
import { usesHostWorkspacePreparation } from "@/lib/execution-host/workspace-prep-predicates";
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
> & {
  sourceKind?: (typeof projects.$inferSelect)["sourceKind"];
};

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

const MAX_ENROLLED_CHOICE_PAGES = 50;

function ineligibleHostError(): MaisterError {
  return new MaisterError(
    "PRECONDITION",
    "The selected execution host is not eligible for this project",
    { details: { reason: "host_ineligible" } },
  );
}

function isDefaultDirectHost(
  project: ScratchPlacementProject,
  host: { id: string; hostKey: string; kind: string },
): boolean {
  if (host.kind !== "local_direct") return false;
  if (project.defaultExecutionHostId !== null) {
    return project.defaultExecutionHostId === host.id;
  }
  if (project.executionHostAutoPlacement) return false;
  if (project.sourceKind === "remote") return false;

  const selectedEndpoint = configuredSelectedExecutionEndpoint();

  return (
    selectedEndpoint !== null &&
    selectedEndpoint.hostKey === host.hostKey &&
    selectedEndpointAllowsProject(project.id, selectedEndpoint.hostKey)
  );
}

async function listAllEnrolledLaunchChoices(
  db: Db,
  project: ScratchPlacementProject,
  actorId: string,
): Promise<Array<{ id: string; displayName: string }>> {
  const hosts: Array<{ id: string; displayName: string }> = [];
  const seenCursors = new Set<string>();
  let cursor: string | undefined;

  for (
    let pageIndex = 0;
    pageIndex < MAX_ENROLLED_CHOICE_PAGES;
    pageIndex += 1
  ) {
    const url = cursor
      ? `http://localhost/enrolled-hosts?cursor=${encodeURIComponent(cursor)}`
      : undefined;
    const page = await projectEnrolledLaunchChoices(db, project, actorId, url);

    hosts.push(...page.hosts);
    if (!page.nextCursor || seenCursors.has(page.nextCursor)) {
      break;
    }
    seenCursors.add(page.nextCursor);
    cursor = page.nextCursor;
  }

  return hosts;
}

/**
 * Single effective Scratch placement resolver shared by launch-options
 * discovery and launch admission.
 *
 * Covers:
 * - Implicit configured direct supervisor (`MAISTER_SELECTED_EXECUTION_HOST_KEY`)
 * - Project default direct supervisor
 * - Project default enrolled outbound supervisor
 * - Explicit pinned supervisor (direct or outbound, strictly verified in scope)
 * - Automatic placement (`anyEligible`)
 * - Local Web-managed worktree mode (`local_direct`)
 */
export async function resolveScratchEffectivePlacement(
  db: Db,
  project: ScratchPlacementProject,
  requestedPlacement?: TaskLaunchPlacementPolicy,
  directHostIds = eligibleDirectHostIds,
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

    await assertPinnedHostInProjectScope(
      db,
      project.id,
      requestedPlacement.executionHostId,
      directHostIds,
    );

    const [host] = await db
      .select()
      .from(executionHosts)
      .where(eq(executionHosts.id, requestedPlacement.executionHostId))
      .limit(1);

    if (!host || host.retiredAt) {
      throw ineligibleHostError();
    }
    if (host.kind === "outbound") {
      return {
        mode: "explicit_pinned_outbound",
        policy: requestedPlacement,
        inherited: false,
        targetHostId: host.id,
        addressed: true,
      };
    }
    if (project.sourceKind === "remote") {
      throw ineligibleHostError();
    }
    if (usesHostWorkspacePreparation(host)) {
      const endpoint = configuredExecutionEndpointForHost(host.hostKey);
      const useDirectDefaultPolicy =
        isDefaultDirectHost(project, host) &&
        endpoint?.maxConcurrentRuns === undefined;

      return {
        mode: "explicit_pinned_direct",
        policy: useDirectDefaultPolicy ? null : requestedPlacement,
        inherited: false,
        targetHostId: host.id,
        addressed: true,
        ...(useDirectDefaultPolicy ? { pinnedLocalHostId: host.id } : {}),
      };
    }

    throw ineligibleHostError();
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
    if (project.sourceKind === "remote") {
      return {
        mode: "project_default_outbound",
        policy: null,
        inherited: true,
        targetHostId: null,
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
    if (host && !host.retiredAt) {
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

  if (project.sourceKind === "remote") {
    return {
      mode: "auto_any_eligible",
      policy: { kind: "anyEligible" },
      inherited: true,
      targetHostId: null,
      addressed: true,
    };
  }

  const selectedEndpoint = configuredSelectedExecutionEndpoint();

  if (
    selectedEndpoint &&
    selectedEndpointAllowsProject(project.id, selectedEndpoint.hostKey)
  ) {
    const host = await getHostByKey(db, selectedEndpoint.hostKey);

    if (host && !host.retiredAt && !usesHostWorkspacePreparation(host)) {
      return {
        mode: "local_direct",
        policy: null,
        inherited: true,
        targetHostId: host.id,
        addressed: false,
      };
    }

    return {
      mode: "implicit_configured_direct",
      policy: null,
      inherited: true,
      targetHostId:
        host && !host.retiredAt && usesHostWorkspacePreparation(host)
          ? host.id
          : null,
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

export type ScratchPlacementCandidateOption = Readonly<{
  id: string;
  label: string;
  transport:
    "local_direct" | "addressed_direct" | "outbound_wss" | "outbound_https";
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
  runnerHostIds: readonly string[];
  usesAddressedCatalog: boolean;
}>;

async function authorizeScratchSourceHostId(
  db: Db,
  projectId: string,
  hostId: string,
  directHostIds: typeof eligibleDirectHostIds,
): Promise<string | null> {
  try {
    const source = await readLaunchSourceHost(db, projectId, hostId, { directHostIds });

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
  directHostIds = eligibleDirectHostIds,
): Promise<ScratchPlacementOptions> {
  const resolved = await resolveScratchEffectivePlacement(
    db,
    project,
    requestedPlacement,
    directHostIds,
  );
  const isRemoteSource = project.sourceKind === "remote";
  const [enrolledHosts, directIds] = await Promise.all([
    listAllEnrolledLaunchChoices(db, project, actorId),
    isRemoteSource ? Promise.resolve([]) : directHostIds(db, project.id),
  ]);

  let branchHostId: string | null = null;
  let runnerHostIds: readonly string[] = [];
  const usesAddressedCatalog = resolved.addressed;

  if (resolved.policy?.kind === "anyEligible") {
    runnerHostIds = await launchSourceHostIds(db, project.id, resolved.policy, { directHostIds });
    for (const hostId of runnerHostIds) {
      branchHostId = await authorizeScratchSourceHostId(db, project.id, hostId, directHostIds);
      if (branchHostId) break;
    }
  } else if (resolved.addressed && resolved.targetHostId) {
    branchHostId = await authorizeScratchSourceHostId(
      db,
      project.id,
      resolved.targetHostId,
      directHostIds,
    );
    if (branchHostId) runnerHostIds = [branchHostId];
  }

  // The resolved target is caller input. Only project-scoped choices and a
  // verified source (possibly beyond the first picker page) can expose facts.
  const candidateIds = [
    ...new Set([
      ...enrolledHosts.map(({ id }) => id),
      ...directIds,
      ...(branchHostId ? [branchHostId] : []),
    ]),
  ];
  const [hostRows, pressuredRows, drainingRows] =
    candidateIds.length > 0
      ? await Promise.all([
          db
            .select()
            .from(executionHosts)
            .where(inArray(executionHosts.id, candidateIds)),
          db
            .select({ hostId: executionHostPressure.executionHostId })
            .from(executionHostPressure)
            .where(
              inArray(executionHostPressure.executionHostId, candidateIds),
            ),
          db
            .select({ hostId: executionHostEnrollments.hostId })
            .from(executionHostEnrollments)
            .where(
              and(
                inArray(executionHostEnrollments.hostId, candidateIds),
                isNotNull(executionHostEnrollments.drainRequestedAt),
              ),
            ),
        ])
      : [[], [], []];
  const hostById = new Map(hostRows.map((h) => [h.id, h]));
  const pressuredHostIds = new Set(pressuredRows.map(({ hostId }) => hostId));
  const drainingHostIds = new Set(drainingRows.map(({ hostId }) => hostId));
  const candidateHosts = candidateIds.flatMap((id) => {
    const host = hostById.get(id);

    if (!host || host.retiredAt) return [];
    if (isRemoteSource && host.kind !== "outbound") return [];

    return [host];
  });
  const outboundHostIds = candidateHosts
    .filter((host) => host.kind === "outbound")
    .map((host) => host.id);
  const [activeLeaseRows, appliedGrantRows] =
    outboundHostIds.length > 0
      ? await Promise.all([
          db
            .select({
              hostId: executionHostDelivery.hostId,
              sessionId: executionHostDelivery.sessionId,
              generation: executionHostDelivery.generation,
              credentialGeneration: executionHostDelivery.credentialGeneration,
              bootId: executionHostDelivery.bootId,
              attachmentId: executionHostDelivery.attachmentId,
              gatewayId: executionHostDelivery.gatewayId,
              mode: executionHostDelivery.mode,
              successorPublicKey: executionHostDelivery.successorPublicKey,
              effectiveOperations: executionHostDelivery.effectiveOperations,
              storeId: executionHostEnrollments.storeId,
              observationId: executionHostObservations.observationId,
            })
            .from(executionHostDelivery)
            .innerJoin(
              executionHostEnrollments,
              eq(executionHostEnrollments.hostId, executionHostDelivery.hostId),
            )
            .innerJoin(
              executionHostCredentials,
              and(
                eq(
                  executionHostCredentials.hostId,
                  executionHostDelivery.hostId,
                ),
                eq(
                  executionHostCredentials.generation,
                  executionHostDelivery.credentialGeneration,
                ),
              ),
            )
            .leftJoin(
              executionHostObservations,
              eq(
                executionHostObservations.hostId,
                executionHostDelivery.hostId,
              ),
            )
            .leftJoin(users, eq(users.id, executionHostEnrollments.ownerUserId))
            .where(
              and(
                inArray(executionHostDelivery.hostId, outboundHostIds),
                isNull(executionHostDelivery.closedAt),
                isNull(executionHostEnrollments.credentialRevokedAt),
                eq(executionHostCredentials.state, "active"),
                or(
                  isNull(executionHostEnrollments.ownerUserId),
                  eq(users.accountStatus, "active"),
                ),
                sql`${executionHostDelivery.expiresAt} > statement_timestamp()`,
              ),
            ),
          db
            .select({
              hostId: executionHostProjectGrants.hostId,
              bindingAckGeneration:
                executionHostProjectGrants.bindingAckGeneration,
            })
            .from(executionHostProjectGrants)
            .where(
              and(
                eq(executionHostProjectGrants.projectId, project.id),
                inArray(executionHostProjectGrants.hostId, outboundHostIds),
                isNull(executionHostProjectGrants.revokedAt),
                eq(executionHostProjectGrants.bindingAckAction, "install"),
              ),
            ),
        ])
      : [[], []];
  const activeLeaseByHostId = new Map<string, ActiveDeliveryLease>(
    activeLeaseRows.map((row) => [row.hostId, row]),
  );
  const appliedBindingGenByHostId = new Map<string, bigint | null>(
    appliedGrantRows.map((row) => [row.hostId, row.bindingAckGeneration]),
  );
  const choices = candidateHosts.map(({ id, displayName }) => ({
    id,
    displayName,
  }));

  const candidates: ScratchPlacementCandidateOption[] = candidateHosts.map(
    (host): ScratchPlacementCandidateOption => {
      const outbound = host.kind === "outbound";
      const lease = outbound ? (activeLeaseByHostId.get(host.id) ?? null) : null;
      const direct = outbound
        ? null
        : configuredExecutionEndpointForHost(host.hostKey);
      const directReady =
        !outbound &&
        !isRemoteSource &&
        direct !== null &&
        !direct.draining &&
        host.readiness === "ready" &&
        usesHostWorkspacePreparation(host) &&
        (direct.maxConcurrentRuns !== undefined ||
          isDefaultDirectHost(project, host));
      const appliedAckGen = appliedBindingGenByHostId.get(host.id);
      const outboundReady =
        outbound &&
        lease !== null &&
        !drainingHostIds.has(host.id) &&
        appliedAckGen !== undefined &&
        appliedAckGen !== null &&
        appliedAckGen === lease.generation &&
        lease.effectiveOperations.includes("resolveWorkspaceRevision");

      return {
        id: host.id,
        label: host.displayName,
        transport: outbound
          ? lease?.mode === "httpsPoll"
            ? "outbound_https"
            : "outbound_wss"
          : usesHostWorkspacePreparation(host)
            ? "addressed_direct"
            : "local_direct",
        ready:
          !pressuredHostIds.has(host.id) &&
          (outbound ? outboundReady : directReady),
        supportsUploads: evaluateHostCapability(host, lease, {
          kind: "data_plane_media",
        }).allowed,
        supportsWorkspaceFileRef: evaluateHostCapability(host, lease, {
          kind: "data_plane_media",
          requireWorkspaceFileRef: true,
        }).allowed,
      };
    },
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
    choices,
    candidates,
    projectDefault,
    branchHostId,
    runnerHostIds,
    usesAddressedCatalog,
  };
}
