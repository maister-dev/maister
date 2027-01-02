import "server-only";

import type { TokenActor } from "@/lib/tokens/verify";
import type { Db } from "@/lib/execution-host/db";
import type { AgentToolAuthorityOverride } from "./capability-controls-schema";
import type { SupervisorDiagnosticsStatus } from "@/lib/execution-host";
import type {
  AgentActivitySummary,
  DetachedProjectAgent,
} from "@/lib/agents/activity-queries";
import type { SQL } from "drizzle-orm";

import { and, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import { NextResponse } from "next/server";

import { hasConversationDefinition } from "./discussion-eligibility";
import { readBindingImpact, type BindingReview } from "./binding-review";

import {
  agentProjectLinks,
  agents,
  platformAcpRunners,
  projects,
  runs,
  agentTriggerAttempts,
  agentIncidentEpisodes,
} from "@/lib/db/schema";
import { getDb } from "@/lib/db/client";
import {
  requireActiveSession,
  requireProjectActionForUser,
  requireProjectRoleForUser,
  projectRolesForActions,
  type SessionUser,
} from "@/lib/authz";
import { decodeRouteParam } from "@/lib/route-params";
import { agentsErrorResponse } from "@/lib/agents/admin-shared";
import { isMaisterError, MaisterError } from "@/lib/errors";
import {
  getAgentActivitySummaries,
  readDetachedProjectAgents,
  sessionActivityRunIds,
} from "@/lib/agents/activity-queries";
import { resolveEffectiveAgentDefinition } from "@/lib/agents/effective";
import { readPackageMcpScopes } from "@/lib/packages/mcp-scope";
import {
  connectedAgentMcpRefs,
  readProjectAgentProfile,
  resolveEffectiveProjectAgentProfile,
} from "@/lib/agents/project-instance-profile";
import {
  evaluateNativeSubagentPolicyAvailability,
  nativeSubagentPolicyDigest,
} from "@/lib/agents/execution-policy";
import { resolveAgentMcpAuthorityView } from "@/lib/agents/tool-authority";
import { resolveAgentConfig } from "@/lib/agents/config";
import { buildAgentActivitySnapshot } from "@/lib/agents/activity-snapshot";
import { transportForExecutionHost } from "@/lib/execution-host/default-transport";
import { findActiveLocalHost, getHostById } from "@/lib/execution-host/hosts";
import { readRunnerIsolationSettings } from "@/lib/acp-runners/isolation-settings";
import { lockProjectReadGrant } from "@/lib/project-action-authority";

export type AgentActivityAccess = {
  permittedRunIds?: SQL;
  db: Db;
  actor: SessionUser;
  projectId: string;
  agentId: string;
  displayName: string;
  attachmentState: "attached" | "detached" | "deleted";
  canReadDefinition: boolean;
  canEditSettings: boolean;
  canRetry: boolean;
  canDiscuss: boolean;
};

/** Check the proposed prohibition, even for an attachment currently inheriting its policy. */
export async function inspectNativeProhibition(
  db: Db,
  projectId: string,
  defaultHostId: string | null,
  candidates: readonly {
    key: string;
    runnerId: string | null;
    toolAuthorityOverride: AgentToolAuthorityOverride | null;
  }[],
): Promise<Map<string, Awaited<ReturnType<typeof evaluateNativeSubagentPolicyAvailability>>>> {
  const ids = [...new Set(candidates.flatMap(({ runnerId }) => runnerId ? [runnerId] : []))];
  if (!ids.length) return new Map();
  const [host, runners, isolation] = await Promise.all([
    defaultHostId ? getHostById(db, defaultHostId) : findActiveLocalHost(db),
    db.select({
      id: platformAcpRunners.id,
      adapter: platformAcpRunners.adapter,
      permissionPolicy: platformAcpRunners.permissionPolicy,
    }).from(platformAcpRunners).where(inArray(platformAcpRunners.id, ids)),
    readRunnerIsolationSettings({ projectId, runnerIds: ids }, db),
  ]);
  if (!host || host.retiredAt) return new Map();
  const byId = new Map(runners.map((runner) => [runner.id, runner]));
  let diagnostics: Promise<SupervisorDiagnosticsStatus> | undefined;
  const readDiagnostics = async (): Promise<SupervisorDiagnosticsStatus> => {
    try {
      return await transportForExecutionHost(host).diagnostics({ refresh: false });
    } catch (error) {
      if (!isMaisterError(error) || error.code !== "EXECUTOR_UNAVAILABLE") throw error;
      return { kind: "unavailable", reason: "network", message: "The configured execution host is unavailable" };
    }
  };
  const checkDiagnostics = () => diagnostics ??= readDiagnostics();
  const checks = await Promise.all(candidates.map(async (candidate) => {
    const runner = candidate.runnerId ? byId.get(candidate.runnerId) : null;
    if (!runner) return null;
    const availability = await evaluateNativeSubagentPolicyAvailability({
      hostId: host.id,
      adapter: runner.adapter,
      permissionPolicy: runner.permissionPolicy ?? "default",
      mode: isolation.platform.policy?.required || isolation.project?.policy?.required ||
        isolation.runners.get(runner.id)?.policy?.required ? "isolated" : "native",
      policyDigest: nativeSubagentPolicyDigest(
        candidate.toolAuthorityOverride,
        "forbidden",
      ),
      isResume: false,
      checkDiagnostics,
    });

    return [candidate.key, availability] as const;
  }));

  return new Map(checks.filter((item) => item !== null));
}

type SessionAgentActivityAccess = AgentActivityAccess & { taskKey: string };

/** Keep authority, the historical name and the selected page in the same snapshot. */
export async function withSessionAgentHistory<T>(
  slug: string,
  rawAgentId: string,
  read: (access: SessionAgentActivityAccess) => Promise<T>,
): Promise<T> {
  const actor = await requireActiveSession();

  return getDb().transaction(
    async (tx) =>
      read(await resolveSessionActivity(tx, actor, slug, rawAgentId)),
    { isolationLevel: "repeatable read" },
  );
}

/** Membership is checked before consulting any agent association or retained evidence. */
export async function resolveAgentActivityAccess(
  slug: string,
  rawAgentId: string,
): Promise<SessionAgentActivityAccess> {
  const actor = await requireActiveSession();

  return resolveSessionActivity(getDb(), actor, slug, rawAgentId);
}

async function resolveSessionActivity(
  db: Db,
  actor: SessionUser,
  slug: string,
  rawAgentId: string,
): Promise<SessionAgentActivityAccess> {
  const agentId = decodeRouteParam(rawAgentId, "agentId");
  const [project] = await db
    .select({
      id: projects.id,
      archivedAt: projects.archivedAt,
      taskKey: projects.taskKey,
    })
    .from(projects)
    .where(eq(projects.slug, slug));

  if (!project || project.archivedAt)
    throw new MaisterError("PRECONDITION", "Project is unavailable", {
      details: { reason: "activity_not_found" },
    });
  const access = await requireProjectRoleForUser(
    actor.id,
    project.id,
    "viewer",
    db,
  );

  if (!(await lockProjectReadGrant(db, project.id, actor.id)))
    throw new MaisterError("UNAUTHORIZED", "Agent history is unavailable");
  const permittedRunIds = await sessionActivityRunIds(db, project.id, agentId, {
    userId: actor.id,
    canReadRepoFiles: projectRolesForActions(["readRepoFiles"]).includes(
      access.role,
    ),
  });

  return {
    actor: access.user,
    taskKey: project.taskKey,
    permittedRunIds,
    ...(await resolveAgentEvidenceAccess(
      db,
      project.id,
      agentId,
      access.role,
      permittedRunIds,
      actor.id,
    )),
  };
}

function hiddenWorkResource(): MaisterError {
  return new MaisterError("PRECONDITION", "Resource unavailable", {
    details: { reason: "conversation_resource_not_found" },
  });
}

async function requireWorkProject(db: Db, userId: string, projectId: string) {
  const access = await requireProjectActionForUser(
    userId,
    projectId,
    "readBoard",
    db,
  ).catch((error: unknown) => {
    if (isMaisterError(error) && error.code === "UNAUTHORIZED")
      throw hiddenWorkResource();
    throw error;
  });
  const [project] = await db
    .select({ taskKey: projects.taskKey, archivedAt: projects.archivedAt })
    .from(projects)
    .where(eq(projects.id, projectId));

  if (
    !project ||
    project.archivedAt ||
    !(await lockProjectReadGrant(db, projectId, userId))
  )
    throw hiddenWorkResource();
  return { role: access.role, taskKey: project.taskKey };
}

export async function listDetachedProjectAgents(
  projectId: string,
): Promise<readonly DetachedProjectAgent[]> {
  const actor = await requireActiveSession();

  return getDb().transaction(
    async (tx) => {
      const { role } = await requireWorkProject(tx, actor.id, projectId);

      return readDetachedProjectAgents(tx, projectId, {
        userId: actor.id,
        canReadRepoFiles: projectRolesForActions(["readRepoFiles"]).includes(
          role,
        ),
      });
    },
    { isolationLevel: "repeatable read" },
  );
}

export async function requireAgentWorkAccess(
  db: Db,
  input: { projectId: string; userId: string; agentId: string },
): Promise<{ canReadRepoFiles: boolean; taskKey: string }> {
  const { projectId, userId, agentId } = input;
  const { role, taskKey } = await requireWorkProject(db, userId, projectId);

  const canReadRepoFiles = projectRolesForActions(["readRepoFiles"]).includes(
    role,
  );
  const [link] = await db
    .select({ id: agentProjectLinks.id })
    .from(agentProjectLinks)
    .where(
      and(
        eq(agentProjectLinks.projectId, projectId),
        eq(agentProjectLinks.agentId, agentId),
      ),
    )
    .limit(1);

  if (
    !link &&
    !(
      await readDetachedProjectAgents(
        db,
        projectId,
        { userId, canReadRepoFiles },
        agentId,
      )
    ).length
  )
    throw hiddenWorkResource();

  return { canReadRepoFiles, taskKey };
}

export async function resolveTokenAgentAccess(
  db: Db,
  projectId: string,
  actor: TokenActor,
) {
  if (
    !actor.publicCredential ||
    (actor.projectId && actor.projectId !== projectId)
  )
    throw new MaisterError("UNAUTHORIZED", "Project token required");
  const [project] = await db
    .select({ archivedAt: projects.archivedAt })
    .from(projects)
    .where(eq(projects.id, projectId));

  if (!project || project.archivedAt)
    throw new MaisterError("PRECONDITION", "Project unavailable", {
      details: { reason: "activity_not_found" },
    });
  const role = actor.ownerUserId
    ? (await requireProjectRoleForUser(actor.ownerUserId, projectId, "member"))
        .role
    : null;

  if (!role && actor.publicCredential !== "S")
    throw new MaisterError("UNAUTHORIZED", "Current membership required");

  return {
    role,
    recipient: { kind: "token" as const, tokenId: actor.tokenId },
  };
}

export async function resolveTokenAgentActivityAccess(
  db: Db,
  projectId: string,
  agentId: string,
  actor: TokenActor,
) {
  const { role, recipient } = await resolveTokenAgentAccess(
    db,
    projectId,
    actor,
  );

  return {
    ...(await resolveAgentEvidenceAccess(db, projectId, agentId, role)),
    recipient,
  };
}

async function resolveAgentEvidenceAccess(
  db: Db,
  projectId: string,
  agentId: string,
  role: Awaited<ReturnType<typeof requireProjectRoleForUser>>["role"] | null,
  permittedRunIds?: SQL,
  userId?: string,
) {
  const project = { id: projectId };
  const link = await db
    .select({ id: agentProjectLinks.id, enabled: agentProjectLinks.enabled })
    .from(agentProjectLinks)
    .where(
      and(
        eq(agentProjectLinks.projectId, project.id),
        eq(agentProjectLinks.agentId, agentId),
      ),
    )
    .limit(1);
  const catalog = await db
    .select({
      name: agents.name,
      enabled: agents.enabled,
      quarantinedAt: agents.quarantinedAt,
      kind: agents.kind,
    })
    .from(agents)
    .where(eq(agents.id, agentId))
    .limit(1);
  const history = await db
    .select({
      name: sql<string | null>`${runs.agentActivitySnapshot}->>'displayName'`,
    })
    .from(runs)
    .where(
      and(
        eq(runs.projectId, project.id),
        eq(runs.sourceAgentId, agentId),
        isNull(runs.agentConversationId),
        permittedRunIds ? sql`${runs.id} IN (${permittedRunIds})` : undefined,
      ),
    )
    .orderBy(desc(runs.activitySortAt), desc(runs.id))
    .limit(1);
  const attempts = permittedRunIds
    ? []
    : await db
        .select({ id: agentTriggerAttempts.id })
        .from(agentTriggerAttempts)
        .where(
          and(
            eq(agentTriggerAttempts.projectId, project.id),
            eq(agentTriggerAttempts.sourceAgentId, agentId),
          ),
        )
        .limit(1);
  const incidents = permittedRunIds
    ? []
    : await db
        .select({ id: agentIncidentEpisodes.id })
        .from(agentIncidentEpisodes)
        .where(
          and(
            eq(agentIncidentEpisodes.projectId, project.id),
            eq(agentIncidentEpisodes.sourceAgentId, agentId),
          ),
        )
        .limit(1);

  if (
    !link.length &&
    !history.length &&
    !attempts.length &&
    !incidents.length &&
    (!permittedRunIds ||
      !userId ||
      !(
        await readDetachedProjectAgents(
          db,
          projectId,
          {
            userId,
            canReadRepoFiles:
              role !== null &&
              projectRolesForActions(["readRepoFiles"]).includes(role),
          },
          agentId,
        )
      ).length)
  )
    throw new MaisterError(
      "PRECONDITION",
      "Agent history is unavailable in this project",
      { details: { reason: "activity_not_found" } },
    );

  return {
    db,
    projectId: project.id,
    agentId,
    displayName: history[0]?.name ?? catalog[0]?.name ?? agentId,
    attachmentState: link.length
      ? "attached"
      : catalog.length
        ? "detached"
        : "deleted",
    canReadDefinition:
      role !== null && projectRolesForActions(["readRepoFiles"]).includes(role),
    canEditSettings:
      role !== null &&
      link.length > 0 &&
      projectRolesForActions(["editSettings"]).includes(role),
    canRetry:
      role !== null &&
      link[0]?.enabled === true &&
      projectRolesForActions(["launchRun"]).includes(role),
    canDiscuss:
      role !== null &&
      link[0]?.enabled === true &&
      catalog[0]?.enabled === true &&
      catalog[0]?.quarantinedAt === null &&
      catalog[0]?.kind === "code_delivery" &&
      projectRolesForActions(["launchRun", "readRepoFiles"]).includes(role),
  } satisfies Omit<AgentActivityAccess, "actor">;
}

export type AgentActivityDetail = Omit<
  AgentActivityAccess,
  "db" | "actor" | "projectId" | "permittedRunIds"
> & { activity: AgentActivitySummary };

export async function getAgentActivityDetail(
  access: AgentActivityAccess,
): Promise<AgentActivityDetail> {
  const summaries = await getAgentActivitySummaries(
    access.db,
    access.projectId,
    [access.agentId],
    access.permittedRunIds,
  );
  const activity = summaries.get(access.agentId);

  if (!activity)
    throw new MaisterError("CONFIG", "Agent activity summary is unavailable");

  return {
    agentId: access.agentId,
    displayName: access.displayName,
    attachmentState: access.attachmentState,
    canReadDefinition: access.canReadDefinition,
    canEditSettings: access.canEditSettings,
    canRetry: access.canRetry,
    canDiscuss: access.canDiscuss &&
      (await hasConversationDefinition(access.db, access.projectId, access.agentId)),
    activity,
  };
}

export type AgentDefinitionView = {
  state: "available" | "unavailable";
  reason: string | null;
  agentId: string;
  packageVersion: string | null;
  definitionDigest: string | null;
  prompt: string | null;
  configuration: Record<string, unknown> | null;
  instance?: {
    review?: BindingReview;
    expectedInstallId: string;
    revision: number;
    packagePrompt: string;
    promptOverridden: boolean;
    diverged: boolean;
    inheritedMcpRefs: string[];
    additionalMcpRefs: string[];
    inactiveAdditionalMcpRefs: string[];
    connectedMcpRefs: string[];
    nativeSubagentPolicy?: "inherited" | "allowed" | "forbidden";
    nativeSubagentProhibitionAvailable?: boolean;
    nativeSubagentLiveGap?: string | null;
  };
};

async function standaloneNativeControls(
  access: AgentActivityAccess,
  link: Pick<typeof agentProjectLinks.$inferSelect, "toolAuthorityOverride" | "nativeSubagentPolicy">,
) {
  const nativeSubagentPolicy = link.nativeSubagentPolicy ?? "inherited";

  try {
    const [[project], profile] = await Promise.all([
      access.db
        .select({ defaultExecutionHostId: projects.defaultExecutionHostId })
        .from(projects)
        .where(eq(projects.id, access.projectId))
        .limit(1),
      resolveEffectiveProjectAgentProfile(
        access.db,
        { projectId: access.projectId, agentId: access.agentId },
      ),
    ]);
    const checks = await inspectNativeProhibition(
      access.db,
      access.projectId,
      project?.defaultExecutionHostId ?? null,
      [{
        key: access.agentId,
        runnerId: profile.runner.resolvedRunnerId,
        toolAuthorityOverride: link.toolAuthorityOverride,
      }],
    );
    const availability = checks.get(access.agentId);

    return {
      nativeSubagentPolicy,
      nativeSubagentProhibitionAvailable: availability?.available === true,
      nativeSubagentLiveGap: availability
        ? availability.liveGap
        : "Strict native subagent prohibition requires fresh host/adapter smoke evidence.",
    };
  } catch (error) {
    if (!isMaisterError(error) ||
        !["EXECUTOR_UNAVAILABLE", "PRECONDITION", "CONFIG"].includes(error.code)) throw error;

    return {
      nativeSubagentPolicy,
      nativeSubagentProhibitionAvailable: false,
      nativeSubagentLiveGap: "The current runner or attachment cannot establish enforcement.",
    };
  }
}

/** Only the pinned effective definition can populate prompt/configuration; history never depends on its availability. */
export async function getAgentDefinitionView(
  access: AgentActivityAccess,
): Promise<AgentDefinitionView> {
  if (!access.canReadDefinition)
    throw new MaisterError(
      "UNAUTHORIZED",
      "Repository-file permission is required to view agent definitions",
    );
  const unavailable: AgentDefinitionView = {
    state: "unavailable",
    reason: "agent_detached",
    agentId: access.agentId,
    packageVersion: null,
    definitionDigest: null,
    prompt: null,
    configuration: null,
  };

  if (access.attachmentState !== "attached") return unavailable;
  try {
    const { guard: review } = await readBindingImpact(access.db, access);
    const effective = await resolveEffectiveAgentDefinition(
      { projectId: access.projectId, agentId: access.agentId },
      access.db,
    );
    const [link] = await access.db
      .select({
        config: agentProjectLinks.config,
        toolAuthorityOverride: agentProjectLinks.toolAuthorityOverride,
        nativeSubagentPolicy: agentProjectLinks.nativeSubagentPolicy,
      })
      .from(agentProjectLinks)
      .where(
        and(
          eq(agentProjectLinks.projectId, access.projectId),
          eq(agentProjectLinks.agentId, access.agentId),
        ),
      );

    if (!link) return unavailable;
    const profile = await readProjectAgentProfile(
      access.db,
      access.projectId,
      access.agentId,
    );

    if (!profile) return unavailable;
    const packagePrompt = effective.parsed.prompt.replace(/\r\n?/g, "\n");
    const prompt = profile.promptOverride ?? packagePrompt;
    const [connectedMcpRefs, scopes, nativeControls] = await Promise.all([
      connectedAgentMcpRefs(access.db, access.projectId),
      readPackageMcpScopes(access.db, access.projectId),
      effective.parsed.flow === null
        ? standaloneNativeControls(access, link)
        : undefined,
    ]);

    const connectedRefs = new Set<string>(connectedMcpRefs);
    const mcpAuthority = resolveAgentMcpAuthorityView({
      declaredRequired: effective.parsed.capabilityProfile?.mcps ?? [],
      sharedWithAgents: scopes
        .filter((entry) => entry.sharedWithAgents)
        .map((entry) => entry.refId),
      additionalRefs: profile.additionalMcpRefs,
      toolAuthorityOverride: link.toolAuthorityOverride,
      platformFacade: {
        enabled: Boolean(effective.parsed.platformMcp),
        scopes: [],
      },
      connectedRefs,
      mode: "inspect",
    });
    const effectiveSet = new Set(mcpAuthority.effectiveExternalMcps);

    return {
      state: "available",
      reason: null,
      agentId: access.agentId,
      packageVersion: effective.versionLabel,
      definitionDigest: buildAgentActivitySnapshot(access.agentId, effective)
        .definitionSha256,
      prompt,
      instance: {
        review,
        expectedInstallId: effective.packageInstallId,
        revision: profile.revision,
        packagePrompt,
        promptOverridden: profile.promptOverride !== null,
        diverged: prompt !== packagePrompt,
        inheritedMcpRefs: [
          ...new Set([
            ...(effective.parsed.capabilityProfile?.mcps ?? []),
            ...scopes
              .filter((entry) => entry.sharedWithAgents)
              .map((entry) => entry.refId),
          ]),
        ]
          .filter((refId) => effectiveSet.has(refId))
          .sort(),
        // Editors replace the entire configured set. Withholding a server
        // must not turn a later unrelated edit into a permanent removal.
        additionalMcpRefs: access.canEditSettings
          ? profile.additionalMcpRefs
          : profile.additionalMcpRefs.filter((refId) =>
              effectiveSet.has(refId),
            ),
        inactiveAdditionalMcpRefs: access.canEditSettings
          ? profile.additionalMcpRefs.filter(
              (refId) =>
                !effectiveSet.has(refId) || !connectedRefs.has(refId),
            )
          : [],
        connectedMcpRefs: access.canEditSettings ? connectedMcpRefs : [],
        ...nativeControls,
      },
      configuration: resolveAgentConfig(effective.parsed.config, link.config),
    };
  } catch (error) {
    if (
      !isMaisterError(error) ||
      !["PRECONDITION", "CONFIG"].includes(error.code)
    )
      throw error;

    return { ...unavailable, reason: "definition_unavailable" };
  }
}

export function agentActivityErrorResponse(error: unknown): NextResponse {
  if (isMaisterError(error) && error.details?.reason === "activity_not_found")
    return NextResponse.json(
      { code: error.code, message: error.message },
      { status: 404 },
    );
  if (isMaisterError(error) && error.code === "CONFIG")
    return NextResponse.json(
      { code: error.code, message: error.message },
      { status: 400 },
    );

  return agentsErrorResponse(error);
}
