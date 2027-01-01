import "server-only";

import type { Db } from "./db";
import type { ExecutionHost } from "@/lib/db/schema";

import { and, asc, eq, inArray, isNull, ne, sql } from "drizzle-orm";
import pino from "pino";

import { workspaceEvidenceDigest } from "../../../runtime/workspace-prepare";

import {
  configuredSelectedExecutionEndpoint,
  configuredAdditionalExecutionEndpoints,
  selectedEndpointAllowsProject,
} from "./selected-endpoint";
import { usesConversationWorkspace, usesHostWorkspacePreparation } from "@/lib/execution-host/workspace-prep-predicates";

import { executionHosts, projects } from "@/lib/db/schema";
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

function eligibleForProject(
  projectId: string,
  host: ExecutionHost,
  supports = usesHostWorkspacePreparation,
): boolean {
  return (
    host.retiredAt === null &&
    host.readinessReason !== "identity_changed" &&
    supports(host) &&
    selectedEndpointAllowsProject(projectId, host.hostKey)
  );
}

function selectedEndpointHosts(db: Db) {
  const endpoint = configuredSelectedExecutionEndpoint();

  if (!endpoint) return null;
  const keys = [
    endpoint.hostKey,
    ...configuredAdditionalExecutionEndpoints().map((peer) => peer.hostKey),
  ];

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

async function projectDirectHostIds(
  db: Db,
  projectId: string,
  loadHosts: () => PromiseLike<readonly ExecutionHost[]> | null | undefined,
  supports = usesHostWorkspacePreparation,
): Promise<readonly string[]> {
  const [project] = await db
    .select({ sourceKind: projects.sourceKind })
    .from(projects)
    .where(eq(projects.id, projectId))
    .limit(1);

  if (project?.sourceKind === "remote") return [];
  const candidates = (await loadHosts()) ?? [];

  return candidates
    .filter((host) => eligibleForProject(projectId, host, supports))
    .map(({ id }) => id);
}

/** Hold the configured host identities through admission or a settings edit. */
export function eligibleDirectHostIds(
  db: Db,
  projectId: string,
  rowLock?: { noWait: true },
): Promise<readonly string[]> {
  return projectDirectHostIds(db, projectId, () =>
    selectedEndpointHosts(db)?.for("share", rowLock),
  );
}

/** Advisory reads in a read-only snapshot cannot acquire row locks. */
export function previewDirectHostIds(
  db: Db,
  projectId: string,
): Promise<readonly string[]> {
  return projectDirectHostIds(db, projectId, () => selectedEndpointHosts(db));
}

export function previewConversationHostIds(
  db: Db,
  projectId: string,
): Promise<readonly string[]> {
  return projectDirectHostIds(db, projectId, () => selectedEndpointHosts(db), usesConversationWorkspace);
}

function assertLegacyHostPreference(
  project: typeof projects.$inferSelect,
): void {
  if (project.executionHostAutoPlacement)
    throw new MaisterError(
      "CONFLICT",
      "Automatic host placement requires project settings v2",
      {
        details: { reason: "project_policy_requires_v2" },
      },
    );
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

/** Choosing automatic or outbound placement must not hide alternative direct pins. */
export async function previewDirectLaunchChoices(
  db: Db,
  project: Pick<typeof projects.$inferSelect, "id" | "sourceKind" | "defaultExecutionHostId"> & {
    executionHostAutoPlacement?: boolean;
  },
): Promise<TaskLaunchHostOptions | undefined> {
  if (project.sourceKind === "remote") return;
  const candidates = (await selectedEndpointHosts(db)) ?? [];
  const eligible = candidates.filter((host) =>
    eligibleForProject(project.id, host),
  );

  if (!eligible.length) return;
  const primary = eligible.find((host) => host.transport.role !== "secondary");
  const preferredId = project.defaultExecutionHostId ??
    (project.executionHostAutoPlacement ? null : primary?.id);

  return {
    defaultExecutionHostId: eligible.find(({ id }) => id === preferredId)?.id ?? null,
    hosts: eligible.map(({ id, displayName }) => ({ id, displayName })),
  };
}

/** Resolve the authorized project's configured identity without a readiness probe. */
export async function resolveTaskLaunchPlacement(
  db: Db,
  project: ProjectPreference & {
    id: string;
    executionHostAutoPlacement?: boolean;
    sourceKind?: typeof projects.$inferSelect.sourceKind;
  },
  requested: string | undefined,
  sharedRootHostId?: string,
): Promise<TaskLaunchPlacement | null> {
  if (project.executionHostAutoPlacement && !requested && !sharedRootHostId)
    throw new MaisterError(
      "CONFLICT",
      "This project requires versioned automatic host placement",
      {
        details: { reason: "launch_policy_requires_v2" },
      },
    );
  if (sharedRootHostId && requested && requested !== sharedRootHostId)
    throw new MaisterError(
      "PRECONDITION",
      "A shared child must use its root workspace's supervisor",
      {
        details: { reason: "shared_root_host_conflict" },
      },
    );
  const sourceKind =
    project.sourceKind ??
    (
      await db
        .select({ sourceKind: projects.sourceKind })
        .from(projects)
        .where(eq(projects.id, project.id))
    )[0]?.sourceKind;

  if (sourceKind === "remote") throw ineligibleHost();
  if (
    !configuredSelectedExecutionEndpoint() &&
    !project.defaultExecutionHostId &&
    !requested &&
    !sharedRootHostId
  )
    return null;
  const options = await previewDirectLaunchChoices(db, { ...project, sourceKind });

  if (!options) throw ineligibleHost();
  const eligibleIds = options.hosts.map(({ id }) => id);
  const defaultExecutionHostId = sharedRootHostId ?? options.defaultExecutionHostId;
  const effective = requested ?? defaultExecutionHostId;

  if (!effective || !eligibleIds.includes(effective)) throw ineligibleHost();

  return {
    preferenceRevision: project.executionHostPreferenceRevision,
    hostOptions: {
      defaultExecutionHostId,
      hosts: options.hosts.filter(({ id }) => !sharedRootHostId || id === sharedRootHostId),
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

/**
 * Single authority check for whether an execution host is currently eligible
 * to be pinned for an active (unarchived) project, covering both configured
 * direct endpoints and active outbound enrollment grants at the project's
 * current source revision.
 */
export async function isPinnedHostInProjectScope(
  db: Db,
  projectId: string,
  hostId: string,
  directHostIds = eligibleDirectHostIds,
): Promise<boolean> {
  if ((await directHostIds(db, projectId)).includes(hostId)) {
    const [activeProject] = await db
      .select({ id: projects.id })
      .from(projects)
      .where(
        and(
          eq(projects.id, projectId),
          isNull(projects.archivedAt),
          ne(projects.sourceKind, "remote"),
        ),
      )
      .limit(1);

    return activeProject !== undefined;
  }

  const { rows } = await db.execute<{ allowed: boolean }>(sql`
    SELECT true AS allowed
    FROM projects project
    JOIN execution_host_project_grants scope ON scope.project_id = project.id
    JOIN execution_host_enrollments enrollment ON enrollment.host_id = scope.host_id
    JOIN execution_hosts host ON host.id = scope.host_id
    LEFT JOIN users owner ON owner.id = enrollment.owner_user_id
    LEFT JOIN execution_host_project_offers offer ON offer.host_id = scope.host_id
      AND offer.project_id = scope.project_id AND offer.revision = scope.offer_revision
    WHERE project.id = ${projectId}
      AND project.archived_at IS NULL
      AND scope.host_id = ${hostId}
      AND scope.source_revision = project.execution_host_source_revision::text
      AND scope.revoked_at IS NULL
      AND host.kind = 'outbound'
      AND host.retired_at IS NULL
      AND enrollment.credential_revoked_at IS NULL
      AND (enrollment.owner_user_id IS NULL OR (owner.account_status = 'active'
        AND offer.revision IS NOT NULL AND offer.withdrawn_at IS NULL))
    LIMIT 1
  `);

  return rows[0]?.allowed === true;
}

/** Reject any unknown, foreign, revoked, retired, wrong-kind or archived-project pin uniformly. */
export async function assertPinnedHostInProjectScope(
  db: Db,
  projectId: string,
  hostId: string,
  directHostIds = eligibleDirectHostIds,
): Promise<void> {
  if (!(await isPinnedHostInProjectScope(db, projectId, hostId, directHostIds))) {
    throw ineligibleHost();
  }
}

/** An accepted launch checks the original identity against current operator eligibility. */
export async function assertAcceptedTaskLaunchHost(
  db: Db,
  projectId: string,
  executionHostId: string | null,
): Promise<void> {
  if (executionHostId === null) return;
  await assertPinnedHostInProjectScope(db, projectId, executionHostId);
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
  project: Pick<
    typeof projects.$inferSelect,
    "id" | "defaultExecutionHostId"
  > & { sourceKind?: typeof projects.$inferSelect.sourceKind },
  host: ExecutionHost,
): void {
  if (project.sourceKind === "remote" && host.kind === "local_direct") {
    throw ineligibleHost();
  }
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

    return projectHostSettings(
      project,
      await eligibleDirectHostIds(tx, projectId),
    );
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
