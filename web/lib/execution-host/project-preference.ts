import "server-only";

import type { Db } from "./db";
import type { ExecutionHost } from "@/lib/db/schema";

import { and, asc, eq, inArray, isNull } from "drizzle-orm";
import pino from "pino";

import { workspaceEvidenceDigest } from "../../../runtime/workspace-prepare";
import {
  configuredSelectedExecutionEndpoint,
  configuredAdditionalExecutionEndpoints,
  selectedEndpointAllowsProject,
} from "./selected-endpoint";
import { usesHostWorkspacePreparation } from "./workspace-preparation";

import { executionHostProjectGrants, executionHosts, projects } from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import { assertTaskLaunchUserAuthority } from "@/lib/tasks/launch-authority";

const log = pino({
  name: "project-execution-host",
  level: process.env.LOG_LEVEL ?? "info",
});

type ProjectPreference = Pick<
  typeof projects.$inferSelect,
  "defaultExecutionHostId" | "executionHostPreferenceRevision"
>;

export type ProjectHostSettings = Readonly<{
  defaultExecutionHostId: string | null;
  preferenceRevision: number;
  eligibilityRevision: string;
}>;

export type TaskLaunchHostSelection = Readonly<{
  requestedExecutionHostId: string | null;
  effectiveExecutionHostId: string;
  provenance: "explicit" | "projectDefault" | "instanceDefault" | "sharedRoot";
  eligibilityRevision: string;
}>;

export type TaskLaunchPlacement = Readonly<{
  selection: TaskLaunchHostSelection;
  preferenceRevision: number;
  hostOptions: TaskLaunchHostOptions;
}>;

export type TaskLaunchHostOptions = Readonly<{
  defaultExecutionHostId: string | null;
  hosts: readonly Pick<ExecutionHost, "id" | "displayName">[];
}>;

function eligibleForProject(projectId: string, host: ExecutionHost): boolean {
  return (
    host.retiredAt === null &&
    host.readinessReason !== "identity_changed" &&
    usesHostWorkspacePreparation(host) &&
    selectedEndpointAllowsProject(projectId, host.hostKey)
  );
}

function selectedEndpointHosts(db: Db) {
  const endpoint = configuredSelectedExecutionEndpoint();
  if (!endpoint) return null;
  const keys = [endpoint.hostKey, ...configuredAdditionalExecutionEndpoints().map((peer) => peer.hostKey)];

  return db
    .select()
    .from(executionHosts)
    .where(
      and(
        inArray(executionHosts.hostKey, keys),
        eq(executionHosts.kind, "local_direct"),
        isNull(executionHosts.retiredAt),
      ),
    )
    .orderBy(asc(executionHosts.hostKey));
}

export async function eligibleDirectHostIds(db: Db, projectId: string): Promise<readonly string[]> {
  const candidates = (await selectedEndpointHosts(db)?.for("share")) ?? [];

  return candidates.filter((host) => eligibleForProject(projectId, host)).map(({ id }) => id);
}

function assertLegacyHostPreference(project: typeof projects.$inferSelect): void {
  if (project.executionHostAutoPlacement)
    throw new MaisterError("CONFLICT", "Automatic host placement requires project settings v2", {
      details: { reason: "project_policy_requires_v2" },
    });
}

function projectHostSettings(
  project: ProjectPreference,
  eligibleIds: readonly string[],
): ProjectHostSettings {
  return {
    defaultExecutionHostId: project.defaultExecutionHostId,
    preferenceRevision: project.executionHostPreferenceRevision,
    eligibilityRevision: workspaceEvidenceDigest(eligibleIds),
  };
}

export function projectHostSettingsEtag(settings: ProjectHostSettings): string {
  return `"${settings.preferenceRevision}:${settings.eligibilityRevision}"`;
}

function settingsChanged(): MaisterError {
  return new MaisterError(
    "CONFLICT",
    "Project host settings changed. Refresh the settings before saving.",
    {
      details: { reason: "settings_revision_mismatch" },
    },
  );
}

function ineligibleHost(): MaisterError {
  return new MaisterError(
    "PRECONDITION",
    "The selected execution host is not eligible for this project",
    {
      details: { reason: "host_ineligible" },
    },
  );
}

/** Resolve the authorized project's configured identity without a readiness probe. */
export async function resolveTaskLaunchPlacement(
  db: Db,
  project: ProjectPreference & { id: string; executionHostAutoPlacement?: boolean },
  requested: string | undefined,
  sharedRootHostId?: string,
): Promise<TaskLaunchPlacement | null> {
  if (project.executionHostAutoPlacement && !requested && !sharedRootHostId)
    throw new MaisterError("CONFLICT", "This project requires versioned automatic host placement", {
      details: { reason: "launch_policy_requires_v2" },
    });
  if (sharedRootHostId && requested && requested !== sharedRootHostId)
    throw new MaisterError("PRECONDITION", "A shared child must use its root workspace's supervisor", {
      details: { reason: "shared_root_host_conflict" },
    });
  if (
    !configuredSelectedExecutionEndpoint() &&
    !project.defaultExecutionHostId &&
    !requested && !sharedRootHostId
  )
    return null;
  const candidates = (await selectedEndpointHosts(db)) ?? [];
  const eligible = candidates.filter((host) => eligibleForProject(project.id, host));
  const eligibleIds = eligible.map(({ id }) => id);
  const instanceDefault = eligible.find((host) => host.transport.role !== "secondary");
  const defaultExecutionHostId = sharedRootHostId ?? project.defaultExecutionHostId ?? instanceDefault?.id ?? null;
  const effective = requested ?? defaultExecutionHostId;
  if (!effective || !eligibleIds.includes(effective)) throw ineligibleHost();

  return {
    preferenceRevision: project.executionHostPreferenceRevision,
    hostOptions: {
      defaultExecutionHostId,
      hosts: eligible.filter(({ id }) => !sharedRootHostId || id === sharedRootHostId)
        .map(({ id, displayName }) => ({ id, displayName })),
    },
    selection: {
      requestedExecutionHostId: requested ?? null,
      effectiveExecutionHostId: effective,
      provenance: sharedRootHostId
        ? "sharedRoot"
        : requested
        ? "explicit"
        : project.defaultExecutionHostId
          ? "projectDefault"
          : "instanceDefault",
      eligibilityRevision: workspaceEvidenceDigest(eligibleIds),
    },
  };
}

export function bindTaskLaunchPlacementToken(
  settingsToken: string,
  placement: TaskLaunchPlacement | null,
): string {
  return placement
    ? workspaceEvidenceDigest({
        settingsToken,
        placement: {
          selection: placement.selection,
          preferenceRevision: placement.preferenceRevision,
        },
      })
    : settingsToken;
}

/** An accepted launch checks the original identity against current operator eligibility. */
export async function assertAcceptedTaskLaunchHost(
  db: Db,
  projectId: string,
  executionHostId: string | null,
): Promise<void> {
  if (executionHostId === null) return;
  const [host] = await db.select({ kind: executionHosts.kind, retiredAt: executionHosts.retiredAt }).from(executionHosts)
    .where(eq(executionHosts.id, executionHostId));
  if (host?.kind === "outbound" && !host.retiredAt) {
    const [grant] = await db.select({ hostId: executionHostProjectGrants.hostId }).from(executionHostProjectGrants)
      .where(and(eq(executionHostProjectGrants.hostId, executionHostId),
        eq(executionHostProjectGrants.projectId, projectId), isNull(executionHostProjectGrants.revokedAt)));
    if (grant) return;
  } else if ((await eligibleDirectHostIds(db, projectId)).includes(executionHostId)) return;
  throw ineligibleHost();
}

export function assertBoundTaskLaunchHost(
  expectedHostId: string | null | undefined,
  host: ExecutionHost,
): void {
  if (expectedHostId && expectedHostId !== host.id)
    throw new MaisterError(
      "EXECUTOR_UNAVAILABLE",
      "Accepted launch is waiting for its selected supervisor",
      { details: { reason: "host_ineligible" } },
    );
}

export function assertProjectExecutionHost(
  project: Pick<typeof projects.$inferSelect, "id" | "defaultExecutionHostId">,
  host: ExecutionHost,
): void {
  if (project.defaultExecutionHostId != null) {
    if (
      project.defaultExecutionHostId !== host.id ||
      !eligibleForProject(project.id, host)
    )
      throw ineligibleHost();
  } else if (
    usesHostWorkspacePreparation(host) &&
    !eligibleForProject(project.id, host)
  ) {
    throw ineligibleHost();
  }
}

export async function readProjectHostSettings(
  db: Db,
  projectId: string,
  userId: string,
): Promise<ProjectHostSettings> {
  return db.transaction(async (tx) => {
    await assertTaskLaunchUserAuthority(tx, projectId, userId, [
      "editSettings",
    ]);
    const [project] = await tx
      .select()
      .from(projects)
      .where(eq(projects.id, projectId));
    if (!project) throw settingsChanged();
    assertLegacyHostPreference(project);
    return projectHostSettings(project, await eligibleDirectHostIds(tx, projectId));
  });
}

export async function updateProjectHostSettings(
  db: Db,
  input: Readonly<{
    projectId: string;
    userId: string;
    ifMatch: string | null;
    defaultExecutionHostId: string | null;
  }>,
): Promise<ProjectHostSettings> {
  const { projectId, userId, defaultExecutionHostId } = input;
  const updated = await db.transaction(async (tx) => {
    const [project] = await tx
      .select()
      .from(projects)
      .where(eq(projects.id, projectId))
      .for("update");
    await assertTaskLaunchUserAuthority(tx, projectId, userId, [
      "editSettings",
    ]);
    if (!project) throw settingsChanged();
    assertLegacyHostPreference(project);
    const eligibleIds = await eligibleDirectHostIds(tx, projectId);
    const current = projectHostSettings(project, eligibleIds);
    if (input.ifMatch !== projectHostSettingsEtag(current))
      throw settingsChanged();
    if (
      defaultExecutionHostId !== null &&
      !eligibleIds.includes(defaultExecutionHostId)
    )
      throw ineligibleHost();
    if (current.preferenceRevision === Number.MAX_SAFE_INTEGER)
      throw settingsChanged();

    const [saved] = await tx
      .update(projects)
      .set({
        defaultExecutionHostId,
        executionHostPreferenceRevision: current.preferenceRevision + 1,
      })
      .where(eq(projects.id, projectId))
      .returning();

    return projectHostSettings(saved, eligibleIds);
  });
  log.info(
    {
      projectId,
      userId,
      defaultExecutionHostId,
      preferenceRevision: updated.preferenceRevision,
    },
    "project-execution-host-preference-updated",
  );

  return updated;
}
