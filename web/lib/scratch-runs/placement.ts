import "server-only";

import type { Db } from "@/lib/execution-host/db";
import type { TaskLaunchPlacementPolicy } from "@/lib/tasks/launch-schema";
import type { projects } from "@/lib/db/schema";

import { and, eq, inArray, isNotNull, or, sql } from "drizzle-orm";

import { executionHosts, runs, scratchRuns, workspaces } from "@/lib/db/schema";
import { isMaisterError } from "@/lib/errors";
import { readActiveDeliveryLease } from "@/lib/execution-host/enrollment/session-lease";
import { interactiveProjectPlacementPolicy } from "@/lib/execution-host/project-placement";
import { usesHostWorkspacePreparation } from "@/lib/execution-host/workspace-preparation";
import { PRIVATE_SCRATCH_BRANCH_PREFIX } from "@/lib/scratch-runs/project-git-visibility";
import { runIdVisibleToViewerSql } from "@/lib/scratch-runs/visibility";
import {
  launchSourceHostIds,
  readLaunchSourceHost,
} from "@/lib/tasks/launch-source-authority";
import { projectEnrolledLaunchChoices } from "@/lib/tasks/launch-v2";

const ARCHIVE_BRANCH_PREFIX = "maister/archive/";

export type ScratchPlacementProject = Pick<
  typeof projects.$inferSelect,
  | "id"
  | "defaultExecutionHostId"
  | "executionHostAutoPlacement"
  | "executionHostPreferenceRevision"
  | "executionHostSourceRevision"
>;

export type ResolvedScratchPlacementPolicy = Readonly<{
  policy: TaskLaunchPlacementPolicy | null;
  inherited: boolean;
  pinnedLocalHostId?: string;
}>;

/**
 * Resolve the effective Scratch launch placement policy from an optional caller
 * override and the project's default preference.
 *
 * - Omitted `requestedPlacement`: inherits project default (including outbound
 *   pins and auto-placement).
 * - Explicit `{ kind: "anyEligible" }`: delegates to auto placement across
 *   authorized project hosts.
 * - Explicit `{ kind: "pinned", executionHostId }`: pins to the chosen host;
 *   if it is an outbound or host-prepared supervisor it flows through
 *   `selectInteractiveProjectHost`, while a local non-host-prepared pin stays
 *   on the local path.
 */
export async function resolveScratchPlacementPolicy(
  db: Db,
  project: ScratchPlacementProject,
  requestedPlacement?: TaskLaunchPlacementPolicy,
): Promise<ResolvedScratchPlacementPolicy> {
  if (!requestedPlacement) {
    const inheritedPolicy = await interactiveProjectPlacementPolicy(db, project);
    return { policy: inheritedPolicy, inherited: true };
  }

  if (requestedPlacement.kind === "anyEligible") {
    return { policy: requestedPlacement, inherited: false };
  }

  const [host] = await db
    .select()
    .from(executionHosts)
    .where(eq(executionHosts.id, requestedPlacement.executionHostId))
    .limit(1);

  if (host && host.kind !== "outbound" && !usesHostWorkspacePreparation(host)) {
    return {
      policy: null,
      inherited: false,
      pinnedLocalHostId: host.id,
    };
  }

  return { policy: requestedPlacement, inherited: false };
}

/**
 * Filter addressed supervisor refs (`refs/heads/...`) using the exact same
 * managed/private Scratch branch visibility rules as local Git listings.
 */
export async function filterAddressedScratchBranches(
  db: Db,
  projectId: string,
  refs: readonly string[],
  viewerUserId: string | null = null,
): Promise<string[]> {
  const rows = await db
    .select({
      runKind: runs.runKind,
      branch: workspaces.branch,
      archivedBranch: workspaces.archivedBranch,
      visible: sql<boolean>`${runIdVisibleToViewerSql(runs.id, viewerUserId)}`,
    })
    .from(runs)
    .innerJoin(workspaces, eq(workspaces.runId, runs.id))
    .leftJoin(scratchRuns, eq(scratchRuns.runId, runs.id))
    .where(
      and(
        eq(runs.projectId, projectId),
        or(eq(runs.runKind, "scratch"), isNotNull(workspaces.archivedBranch)),
      ),
    );

  const access = new Map<string, boolean>();
  for (const row of rows) {
    const owned =
      row.runKind === "scratch"
        ? [row.branch, row.archivedBranch]
        : [row.archivedBranch];
    for (const branch of owned) {
      if (branch !== null) {
        access.set(branch, (access.get(branch) ?? true) && row.visible);
      }
    }
  }

  return refs
    .map((ref) =>
      ref.startsWith("refs/heads/") ? ref.slice("refs/heads/".length) : ref,
    )
    .filter((branch) => {
      const explicit = access.get(branch);
      if (explicit !== undefined) return explicit;
      return (
        !branch.startsWith(PRIVATE_SCRATCH_BRANCH_PREFIX) &&
        !branch.startsWith(ARCHIVE_BRANCH_PREFIX)
      );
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
    resolveScratchPlacementPolicy(db, project, requestedPlacement),
    projectEnrolledLaunchChoices(db, project, actorId),
  ]);

  let branchHostId: string | null = null;
  let usesAddressedCatalog = false;

  if (resolved.policy) {
    usesAddressedCatalog = true;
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
  } else {
    const selectedHostId =
      resolved.pinnedLocalHostId ?? project.defaultExecutionHostId;
    if (selectedHostId) {
      const [host] = await db
        .select()
        .from(executionHosts)
        .where(eq(executionHosts.id, selectedHostId))
        .limit(1);
      if (host && usesHostWorkspacePreparation(host)) {
        usesAddressedCatalog = true;
        branchHostId = await authorizeScratchSourceHostId(
          db,
          project.id,
          host.id,
        );
      }
    }
  }

  const choiceIds = enrolled.hosts.map((h) => h.id);
  const hostRows =
    choiceIds.length > 0
      ? await db
          .select()
          .from(executionHosts)
          .where(inArray(executionHosts.id, choiceIds))
      : [];
  const hostById = new Map(hostRows.map((h) => [h.id, h]));

  const candidates: ScratchPlacementCandidateOption[] = await Promise.all(
    enrolled.hosts.map(async (choice) => {
      const host = hostById.get(choice.id);
      if (!host) {
        return {
          id: choice.id,
          label: choice.displayName,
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
        const supportsUploads =
          ready &&
          Boolean(
            lease?.effectiveOperations.includes("reserveRuntimeObject") &&
              lease?.effectiveOperations.includes("uploadRuntimeObject"),
          );
        return {
          id: choice.id,
          label: choice.displayName,
          transport,
          ready,
          supportsUploads,
          supportsWorkspaceFileRef: ready,
        };
      }
      const ready = host.retiredAt === null && host.readiness === "ready";
      const transport = usesHostWorkspacePreparation(host)
        ? ("addressed_direct" as const)
        : ("local_direct" as const);
      return {
        id: choice.id,
        label: choice.displayName,
        transport,
        ready,
        supportsUploads: ready,
        supportsWorkspaceFileRef: ready,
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
