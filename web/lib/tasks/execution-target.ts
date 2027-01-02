import "server-only";

import type { AgentInstallPin } from "@/lib/agents/effective";
import type { tasks } from "@/lib/db/schema";
import type { Db } from "@/lib/execution-host/db";
import type {
  AssignmentSettings,
  AttachmentTaskEligibility,
} from "./execution-target-evaluate";
import type { TaskAgentFiles } from "./launch-agent-files";
import type { TaskLaunchPlacementPolicy } from "./launch-schema";
import type { DirectHostResolver } from "./launch-source-authority";

import { and, eq } from "drizzle-orm";

import { loadProjectRunnerCatalog } from "@/lib/acp-runners/catalog";
import { readRunnerIsolationSettings } from "@/lib/acp-runners/isolation-settings";
import {
  projectAgentInstalls,
  splitQualifiedAgentId,
} from "@/lib/agents/effective";
import { getDb } from "@/lib/db/client";
import {
  agentProjectLinks,
  agents,
  platformRuntimeSettings,
  projects,
} from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import { interactiveProjectPlacementPolicy } from "@/lib/execution-host/project-placement";
import { projectNeedsDependencySetup } from "@/lib/execution-host/project-setup-demand";
import { loadTaskAgentAttachmentsAdditionalMcpRefs } from "./agent-attachment-digest";
import {
  evaluateAttachmentCandidate,
  evaluateOneAttachment,
} from "./execution-target-evaluate";
import { launchSourceHostIds } from "./launch-source-authority";

export * from "./execution-target-schema";
export * from "./execution-witness-types";
export {
  classifyAgentDefinitionForTaskAssignment,
  evaluateAssignmentPin,
  proposedAssignmentSettings,
  type AttachmentTaskEligibility,
} from "./execution-target-evaluate";

/** Explicit reassignment invalidates the previous automatic arm, but leaves independent holds intact. */
export function explicitTaskTargetChange(
  task: Pick<typeof tasks.$inferSelect, "triageStatus">,
  targetRevision: number,
) {
  return {
    targetRevision,
    targetSource: "explicit",
    launchMode: null,
    launchArmedAt: null,
    queueClaimedAt: null,
    ...(task.triageStatus === "triaged" ? { triageStatus: null } : {}),
  } as const;
}

/**
 * Shared batch eligibility evaluator for all attached agents in a project.
 * Reused identically by picker, project catalog, settings panel, and review.
 */
export async function evaluateProjectAttachmentsTaskEligibility(
  projectId: string,
  db: Db = getDb(),
  options?: Readonly<{
    requireOptIn?: boolean;
    placementPolicy?: TaskLaunchPlacementPolicy;
    directHostIds?: DirectHostResolver;
  }>,
): Promise<Map<string, AttachmentTaskEligibility>> {
  const requireOptIn = options?.requireOptIn ?? true;
  const [project] = await db
    .select()
    .from(projects)
    .where(eq(projects.id, projectId));

  if (!project) return new Map();

  const linkRows = await db
    .select({ link: agentProjectLinks, agent: agents })
    .from(agentProjectLinks)
    .innerJoin(agents, eq(agentProjectLinks.agentId, agents.id))
    .where(eq(agentProjectLinks.projectId, projectId));

  if (linkRows.length === 0) return new Map();

  const pinRows = await projectAgentInstalls(db, projectId);
  const [platformRuntimeRow] = await db
    .select({ defaultRunnerId: platformRuntimeSettings.defaultRunnerId })
    .from(platformRuntimeSettings)
    .where(eq(platformRuntimeSettings.id, "singleton"));
  const preloadedPlatformDefaultRunnerId =
    (platformRuntimeRow?.defaultRunnerId as string | undefined) ?? null;
  const packageDigestCache = new Map<string, Promise<string>>();
  const placementPolicy =
    options?.placementPolicy ??
    (await interactiveProjectPlacementPolicy(db, project));
  const rawRunners = await loadProjectRunnerCatalog(db, project, {
    placement: placementPolicy ?? undefined,
  });
  const needsDependencySetup = await projectNeedsDependencySetup(db, projectId);

  const pinsByPackage = new Map<string, AgentInstallPin>(
    pinRows.map((row) => [row.packageName, row]),
  );
  const runnerIds = rawRunners.map((r) => r.id);
  const effectivePlacement = placementPolicy ?? { kind: "anyEligible" as const };
  const needsHostCheck =
    placementPolicy !== null || project.sourceKind === "remote";
  const [
    isolationSettings,
    additionalMcpRefsByLinkId,
    hostIdsWithRepo,
    hostIdsWithoutRepo,
  ] = await Promise.all([
    readRunnerIsolationSettings({ projectId, runnerIds }, db),
    loadTaskAgentAttachmentsAdditionalMcpRefs(
      db,
      linkRows.map(({ link }) => link.id),
    ),
    needsHostCheck
      ? launchSourceHostIds(db, project.id, effectivePlacement, {
          requiresRepositorySource: true,
          directHostIds: options?.directHostIds,
        })
      : Promise.resolve(null),
    needsHostCheck
      ? launchSourceHostIds(db, project.id, effectivePlacement, {
          requiresRepositorySource: false,
          directHostIds: options?.directHostIds,
        })
      : Promise.resolve(null),
  ]);
  const preloadedHostIds = {
    withRepo: hostIdsWithRepo,
    withoutRepo: hostIdsWithoutRepo,
  };

  const evaluations = await Promise.all(
    linkRows.map(async ({ link, agent }) => {
      const { packageName } = splitQualifiedAgentId(agent.id);
      const evaluation = await evaluateOneAttachment(db, {
        project,
        link,
        agent,
        pin: pinsByPackage.get(packageName),
        runnerCatalog: rawRunners,
        placementPolicy,
        isolationSettings,
        needsDependencySetup,
        requireOptIn,
        preloadedPlatformDefaultRunnerId,
        packageDigestCache,
        preloadedHostIds,
        directHostIds: options?.directHostIds,
        preloadedAdditionalMcpRefs:
          additionalMcpRefsByLinkId.get(link.id) ?? [],
      });

      return [link.id, evaluation] as const;
    }),
  );

  return new Map<string, AttachmentTaskEligibility>(evaluations);
}

/**
 * Evaluate a single project attachment (by `linkId` or `agentId`) with optional
 * candidate settings overrides (used by settings opt-in, preview, write, and dispatch).
 */
export async function evaluateAttachmentTaskEligibility(
  db: Db,
  input: Readonly<{
    projectId: string;
    linkId?: string;
    agentId?: string;
    requireOptIn?: boolean;
    placementPolicy?: TaskLaunchPlacementPolicy;
    directHostIds?: DirectHostResolver;
    runnerOverrideId?: string | null;
    candidate?: Partial<AssignmentSettings>;
    preloadedAdditionalMcpRefs?: readonly string[];
    agentFiles?: TaskAgentFiles;
    /** Acquire `FOR SHARE` on `agent_project_links` inside a write tx (strictly after `projects`/`tasks` locks). */
    lockLinkShare?: boolean;
  }>,
): Promise<AttachmentTaskEligibility> {
  const requireOptIn = input.requireOptIn ?? true;
  const [project] = await db
    .select()
    .from(projects)
    .where(eq(projects.id, input.projectId));

  if (!project || project.archivedAt !== null) {
    return {
      linkId: input.linkId ?? "",
      agentId: input.agentId ?? "",
      name: "",
      description: "",
      packageName: "",
      packageVersionLabel: null,
      routeWhen: null,
      routeWhenSource: "none",
      linkRevision: 0,
      taskParticipation: "off",
      workspace: null,
      deliveryObligation: null,
      runnerId: null,
      runnerOverrideId: null,
      packageInstallId: null,
      canParticipate: false,
      eligible: false,
      blockers: [project ? "project_archived" : "link_not_found"],
    };
  }

  const linkWhere = input.linkId
    ? and(
        eq(agentProjectLinks.projectId, input.projectId),
        eq(agentProjectLinks.id, input.linkId),
      )
    : input.agentId
      ? and(
          eq(agentProjectLinks.projectId, input.projectId),
          eq(agentProjectLinks.agentId, input.agentId),
        )
      : null;

  if (!linkWhere) {
    throw new MaisterError(
      "CONFIG",
      "evaluateAttachmentTaskEligibility requires linkId or agentId",
    );
  }

  const linkQuery = db
    .select({ link: agentProjectLinks, agent: agents })
    .from(agentProjectLinks)
    .innerJoin(agents, eq(agentProjectLinks.agentId, agents.id))
    .where(linkWhere);
  const [row] = input.lockLinkShare
    ? await linkQuery.for("share", { of: agentProjectLinks })
    : await linkQuery;

  if (!row) {
    return {
      linkId: input.linkId ?? "",
      agentId: input.agentId ?? "",
      name: "",
      description: "",
      packageName: "",
      packageVersionLabel: null,
      routeWhen: null,
      routeWhenSource: "none",
      linkRevision: 0,
      taskParticipation: "off",
      workspace: null,
      deliveryObligation: null,
      runnerId: null,
      runnerOverrideId: null,
      packageInstallId: null,
      canParticipate: false,
      eligible: false,
      blockers: ["link_not_found"],
    };
  }

  return evaluateAttachmentCandidate(db, {
    ...input,
    project,
    link: { ...row.link, ...input.candidate },
    agent: row.agent,
    requireOptIn,
  });
}

/** A prospective attachment has no persisted identity or additional MCP grants. */
export async function previewNewAttachmentTaskEligibility(
  db: Db,
  candidate: Pick<
    typeof agentProjectLinks.$inferSelect,
    | "agentId"
    | "projectId"
    | "taskParticipation"
    | "runnerOverrideId"
    | "config"
    | "selectedSkillPins"
    | "toolAuthorityOverride"
    | "nativeSubagentPolicy"
    | "deliveryPolicyOverride"
  >,
): Promise<AttachmentTaskEligibility> {
  const [project] = await db
    .select()
    .from(projects)
    .where(eq(projects.id, candidate.projectId));
  const [agent] = await db
    .select()
    .from(agents)
    .where(eq(agents.id, candidate.agentId));

  if (!project || !agent) {
    throw new MaisterError(
      "CONFLICT",
      "Attachment target changed during preview",
    );
  }
  const now = new Date();

  return evaluateAttachmentCandidate(db, {
    project,
    agent,
    requireOptIn: false,
    preloadedAdditionalMcpRefs: [],
    link: {
      ...candidate,
      id: "",
      linkRevision: 0,
      schedulesRevision: 0,
      createdAt: now,
      updatedAt: now,
      enabled: true,
      branchBase: null,
      executionPolicyOverride: null,
      canReadBrain: false,
      canWriteBrain: false,
      memoryEnabled: false,
      memoryWritePolicy: "auto",
      crossProjectReach: false,
      contextRepos: null,
      promptOverride: null,
      routeWhenOverride: null,
      maxConcurrentRuns: null,
    },
  });
}

export async function assertAttachmentEligibleForTaskAssignment(
  db: Db,
  input: Parameters<typeof evaluateAttachmentTaskEligibility>[1],
): Promise<AttachmentTaskEligibility> {
  const result = await evaluateAttachmentTaskEligibility(db, input);
  const ok =
    input.requireOptIn === false ? result.canParticipate : result.eligible;

  if (!ok) {
    throw new MaisterError(
      "PRECONDITION",
      "The selected project agent attachment is not eligible for direct task assignment",
      {
        details: {
          reason: "target_ineligible",
          blockers: [...result.blockers],
        },
      },
    );
  }

  return result;
}
