import "server-only";

import type { TaskLaunchRequest } from "@/lib/tasks/launch-schema";
import type { Db } from "@/lib/execution-host/db";
import type { Run } from "@/lib/db/schema";
import type {
  ProjectAgentRetryRecipe,
  ProjectSpecialistReplacement,
  AgentRetryStrategy,
  HostPreparationSource,
} from "@/lib/agents/retry-types";
import type { LoadedAgentContext } from "./launch-types";
import type { AgentTriggerSource } from "./trigger-source";

import { z } from "zod";
import { and, eq, isNull } from "drizzle-orm";
import pino from "pino";

import {
  interactiveProjectPlacementPolicy,
  readyInteractiveProjectRunnerIds,
} from "@/lib/execution-host/project-placement";
import { loadAddressedRunnerCatalog } from "@/lib/acp-runners/catalog";
import { launchSourceHostIds } from "@/lib/tasks/launch-source-authority";
import { prepareProjectSpecialistReplacement } from "./project-specialist-retry";
import { buildOperationalContract } from "./launch-contract";
import { assertRetainedAgentSkillPins, retainedProjectAgentProfile } from "./project-instance-profile";

import {
  executionHostProjectGrants,
  runs,
  runSessions,
  platformAcpRunners,
  tasks,
} from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import { assertRetryAuthority, retryRefusal, retryStrategySafetyReason, deliveryRetryEvidence, qualificationTaskRetryReason, assertQualificationRetryAuthority, retryGrantsCurrent } from "@/lib/agents/retry-guards";
import { sharedRunById } from "@/lib/agent-conversations/shared-run";
import { retryDigest } from "@/lib/agents/retry-digest";
export {
  assertRetryAuthority,
  retrySafetyReason,
  retryRefusal,
  retryDigest,
} from "@/lib/agents/retry-guards";
import {
  loadAgentContext,
  resolveRunnerForAgent,
  resolveAgentContextExecutionPolicy,
} from "./launch-runtime";
import { runnerCatalogEntry } from "./runner-catalog";
import {
  resolveAgentRunner,
  type RunnerResolution,
} from "@/lib/acp-runners/resolve";
import { resolveAgentConfig } from "@/lib/agents/config";
import { parseScheduledRequestSnapshot } from "@/lib/agents/scheduled-request";
import { buildAgentActivitySnapshot } from "@/lib/agents/activity-snapshot";
import { loadTaskQualificationInput } from "@/lib/tasks/qualification";
import { qualificationSource } from "@/lib/tasks/qualification-source";
import { operationalWorkspaceRequiresRepositorySource } from "@/lib/agents/operational-remote-launch";
import {
  authorizeProjectScratchRun,
  isRunUnavailableError,
} from "@/lib/scratch-runs/visibility";
import { resolveBaseCommit, statusPorcelain } from "@/lib/worktree";

export const RETRY_PREVIEW_WINDOW_MS = 5 * 60_000;
const log = pino({
  name: "agent-retry-preview",
  level: process.env.LOG_LEVEL ?? "info",
});

export type RetryRunnerOption = {
  id: string;
  label: string;
  ready: boolean;
  reason: string | null;
};
export type AgentRetryOptions = {
  launchRequest?: TaskLaunchRequest;
  launchPreview?: { title: string; prompt: string };
  eligible: boolean;
  reason: string | null;
  expiresAt: string;
  previewFingerprint: string;
  sourceRunnerId: string | null;
  selectedRunnerId: string | null;
  strategy: AgentRetryStrategy;
  qualificationOptIn: boolean;
  existingIntentId: string | null;
  runners: RetryRunnerOption[];
  differences: Array<{
    field: string;
    source: string | null;
    current: string | null;
  }>;
};
export type RetrySource = Run & {
  projectId: string;
  triggerSource: AgentTriggerSource;
};
export type RetryPreparation = {
  source: RetrySource;
  context: LoadedAgentContext;
  options: AgentRetryOptions;
  resolutions: ReadonlyMap<string, RunnerResolution>;
  taskRevision: number | null;
  contextDigest: string;
  legacyContextDigest: string;
  qualificationSha: string | null;
  replacement?: ProjectSpecialistReplacement;
  deliveryPreparation?: HostPreparationSource;
};

export async function prepareAgentRetry(
  db: Db,
  runId: string,
  userId: string,
  now: Date = new Date(),
  excludeIntentId?: string,
): Promise<RetryPreparation> {
  const [source] = await db.select().from(runs).where(sharedRunById(runId));

  if (!source)
    throw new MaisterError(
      "PRECONDITION",
      "Agent retry source is unavailable",
      { details: { reason: "retry_source_unavailable" } },
    );
  if (source.runKind === "scratch") {
    try {
      await authorizeProjectScratchRun(db, runId, userId, "launchRun");
    } catch (error) {
      if (isRunUnavailableError(error)) {
        throw new MaisterError(
          "PRECONDITION",
          "Agent retry source is unavailable",
          { details: { reason: "retry_source_unavailable" } },
        );
      }
      throw error;
    }
  }
  if (!source.projectId) throw retryRefusal("retry_source_unsupported");
  if (!isRetryTrigger(source.triggerSource))
    throw retryRefusal("retry_trigger_unsupported");
  const qualifiedSource: RetrySource = {
    ...source,
    projectId: source.projectId,
    triggerSource: source.triggerSource,
  };

  await assertRetryAuthority(db, source.projectId, userId);
  const agentId = source.sourceAgentId ?? source.agentId;

  if (!agentId) throw retryRefusal("retry_agent_unknown");
  const context = await loadAgentContext(db, {
    agentId,
    projectId: source.projectId,
    taskId: source.taskId,
    trigger: {
      source: qualifiedSource.triggerSource,
      payload: source.triggerPayload,
    },
  });
  const strategy: AgentRetryStrategy =
    context.effective.parsed.kind === "operational" &&
    context.effective.parsed.taskQualification?.role === "qualifier" &&
    context.effective.parsed.mode === "session" &&
    context.effective.parsed.workspace === "repo_read" &&
    context.effective.parsed.workspaceRef === "task_target"
      ? "fresh_qualification"
      : "pre_work_retry";
  let reason = await retryStrategySafetyReason(db, source, strategy);
  const replacement =
    reason === "retry_source_unsupported" &&
    strategy === "pre_work_retry" &&
    source.knowledgeAccess?.restrictions.some(
      (entry) => entry.kind === "assignment_input",
    )
      ? await db
          .transaction(async (tx) => {
            const [current] = await tx
              .select()
              .from(runs)
              .where(sharedRunById(source.id))
              .for("share");

            if (!current) throw retryRefusal("retry_source_unavailable");

            return prepareProjectSpecialistReplacement(tx, current, userId);
          })
          .catch((error: unknown) => {
            if (
              !(error instanceof MaisterError) ||
              error.code !== "CONFLICT" ||
              typeof error.details?.reason !== "string" ||
              error.details.reason === "retry_assignment_busy"
            )
              throw error;
            reason = error.details.reason;

            return undefined;
          })
      : undefined;

  if (replacement) reason = null;
  if (
    source.projectAgentProfile &&
    source.projectAgentProfile.packageInstallId !==
      context.effective.packageInstallId
  )
    reason = "retry_context_changed";

  if (context.effective.parsed.flow) reason = "retry_source_unsupported";
  if (!reason && !(await retryGrantsCurrent(db, context.link, source.projectAgentProfile)))
    reason = "retry_context_changed";
  // Validate package bytes before preparation, outside the source and allocation locks.
  if (!reason && source.projectAgentProfile?.selectedSkillPins?.length) {
    try {
      await assertRetainedAgentSkillPins(db, source.projectAgentProfile);
    } catch (error) {
      if (!(error instanceof MaisterError) || !["CONFIG", "PRECONDITION"].includes(error.code))
        throw error;
      log.warn(
        { runId, projectId: source.projectId, reason: error.details?.reason },
        "Agent retry refused because the selected skills changed",
      );
      reason = "retry_context_changed";
    }
  }
  const evidence =
    reason || replacement || strategy === "fresh_qualification"
      ? {}
      : await deliveryRetryEvidence(db, source);
  if (evidence.reason) reason = evidence.reason;
  const delivery = evidence.preparation
    ? { deliveryPreparation: evidence.preparation }
    : {};
  const [task] = source.taskId
    ? await db
        .select()
        .from(tasks)
        .where(
          and(
            eq(tasks.id, source.taskId),
            eq(tasks.projectId, source.projectId),
          ),
        )
    : [];

  if (
    source.taskId &&
    (!task ||
      task.status !== "Backlog" ||
      (strategy === "pre_work_retry" && task.triageStatus === "triaged") ||
      task.qualificationMode === "execution_child")
  )
    reason = "retry_task_changed";
  let qualificationSha: string | null = null;

  if (strategy === "fresh_qualification" && task) {
    await assertQualificationRetryAuthority(db, source.projectId, userId);
    const qualificationInput = await loadTaskQualificationInput(
      db,
      source.projectId,
      task.id,
    );

    const proof = await qualificationSource(
      db,
      {
        projectId: source.projectId,
        repoPath: context.project.repoPath,
        branch: qualificationInput.target,
      },
      userId,
    );
    qualificationSha = proof.commit;
    const qualificationReason = await qualificationTaskRetryReason(db, {
      projectId: source.projectId,
      taskId: task.id,
      qualificationSha,
      excludeIntentId,
    });

    if (!reason) reason = qualificationReason;
  }
  const catalog = await db
    .select()
    .from(platformAcpRunners)
    .orderBy(platformAcpRunners.id)
    .limit(101);

  if (catalog.length > 100)
    throw new MaisterError(
      "PRECONDITION",
      "Retry runner catalog exceeds the supported 100 candidates",
      { details: { reason: "retry_runner_catalog_limit" } },
    );
  const previewWorkspace =
    source.taskId &&
    source.agentKind === "code_delivery" &&
    source.agentWorkspace
      ? source.agentWorkspace
      : context.effective.parsed.workspace;
  const allowAutoPlacement =
    !source.parentRunId &&
    Boolean(context.project.executionHostAutoPlacement) &&
    (Boolean(source.taskId) || source.triggerSource === "manual");
  const placement =
    source.agentKind === "code_delivery" || source.agentKind === "operational"
      ? await interactiveProjectPlacementPolicy(db, {
          ...context.project,
          executionHostAutoPlacement: allowAutoPlacement,
        })
      : null;
  let candidateHostIds: readonly string[] = [];
  const requiresRepositorySource = previewWorkspace !== "none" || strategy === "fresh_qualification";
  if (placement) {
    if (
      source.agentKind === "operational" &&
      !operationalWorkspaceRequiresRepositorySource(previewWorkspace)
    ) {
      if (placement.kind === "pinned") {
        candidateHostIds = [placement.executionHostId];
      } else {
        const grantRows = await db
          .select({ hostId: executionHostProjectGrants.hostId })
          .from(executionHostProjectGrants)
          .where(
            and(
              eq(executionHostProjectGrants.projectId, source.projectId),
              isNull(executionHostProjectGrants.revokedAt),
            ),
          );
        candidateHostIds = grantRows.map((row) => row.hostId);
      }
    } else {
      candidateHostIds = await launchSourceHostIds(
        db,
        source.projectId,
        placement,
        { requiresRepositorySource },
      );
    }
  }
  const ready = placement
    ? await readyInteractiveProjectRunnerIds(
        db,
        source.projectId,
        candidateHostIds,
        catalog.map((runner) => runner.id),
        placement,
        { requiresRepositorySource },
      )
    : (source.agentKind === "code_delivery" ||
        source.agentKind === "operational") &&
        context.project.sourceKind === "remote"
      ? new Set<string>()
      : null;
  const candidates = catalog
    .map(runnerCatalogEntry)
    .map((runner) =>
      ready ? { ...runner, ready: ready.has(runner.id) } : runner,
    );
  const resolutions = new Map<string, RunnerResolution>();
  const runners: RetryRunnerOption[] = catalog.map((runner) => {
    try {
      const resolution = resolveAgentRunner({
        launchOverrideRunnerId: runner.id,
        link: {},
        agent: {
          mode: context.effective.parsed.mode,
          workspace: previewWorkspace,
        },
        project: {},
        platform: { defaultRunnerId: runner.id },
        runners: candidates,
      });

      if (
        replacement &&
        (runner.id !== replacement.runnerId ||
          retryDigest(resolution.runnerSnapshot) !==
            retryDigest(replacement.runner))
      )
        throw retryRefusal("retry_runner_unavailable");

      resolutions.set(runner.id, resolution);

      return {
        id: runner.id,
        label: `${runner.capabilityAgent} · ${runner.model}`.slice(0, 256),
        ready: true,
        reason: null,
      };
    } catch (error) {
      if (!(error instanceof MaisterError)) throw error;

      return {
        id: runner.id,
        label: `${runner.capabilityAgent} · ${runner.model}`.slice(0, 256),
        ready: false,
        reason: "runner_unavailable_or_incompatible",
      };
    }
  });

  if (!resolutions.size && reason === null) reason = "retry_runner_unavailable";
  let selectedRunnerId = replacement
    ? (resolutions.get(replacement.runnerId)?.runnerId ?? null)
    : null;

  try {
    if (!replacement) {
      const currentRunner = await resolveRunnerForAgent(
        db,
        context,
        undefined,
        previewWorkspace,
        candidates,
      );

      selectedRunnerId = currentRunner.runnerId;
    }
  } catch (error) {
    if (!(error instanceof MaisterError)) throw error;
    log.warn(
      {
        runId,
        projectId: source.projectId,
        code: error.code,
        reason: error.details?.reason ?? null,
      },
      "[FIX:agent-retry] configured runner unavailable for retry preview",
    );
  }
  const [sourceSession] = await db
    .select({ runnerId: runSessions.runnerId })
    .from(runSessions)
    .where(
      and(eq(runSessions.runId, runId), eq(runSessions.sessionName, "default")),
    );
  const definition = buildAgentActivitySnapshot(agentId, context.effective);
  const configuration = resolveAgentConfig(
    context.effective.parsed.config,
    context.link.config ?? null,
  );

  if (
    replacement &&
    !reason &&
    (source.agentActivitySnapshot?.definitionSha256 !==
      definition.definitionSha256 ||
      source.agentActivitySnapshot.packageInstallId !==
        definition.packageInstallId ||
      context.effective.parsed.kind !== "operational" ||
      retryDigest(source.resultContract) !==
        retryDigest(buildOperationalContract(context.effective)) ||
      retryDigest(source.agentConfig ?? {}) !== retryDigest(configuration) ||
      retryDigest(source.executionPolicy) !==
        retryDigest(resolveAgentContextExecutionPolicy(context)))
  )
    reason = "retry_context_changed";
  const replacementPreparation =
    replacement?.witness.readOnly?.preparation ??
    replacement?.witness.worktree?.preparation;
  if (replacementPreparation && !reason) {
    const expectedSourceDigest =
      context.project.sourceLocatorDigest ??
      (context.project.repoPath ? retryDigest(context.project.repoPath) : null);
    if (
      replacementPreparation.projectId !== source.projectId ||
      replacementPreparation.sourceRevision !==
        context.project.executionHostSourceRevision.toString() ||
      replacementPreparation.sourceDigest !== expectedSourceDigest
    ) {
      reason = "retry_context_changed";
    }
  }
  if (
    replacement?.witness.readOnly &&
    !replacement.witness.readOnly.preparation &&
    !reason
  ) {
    const { repoPath } = context.project;
    const { commit, repositorySha256 } = replacement.witness.readOnly;

    if (
      !repoPath ||
      retryDigest(repoPath) !== repositorySha256 ||
      (context.effective.parsed.workspaceRef === null &&
        ((await resolveBaseCommit({
          projectRepoPath: repoPath,
          baseRef: "HEAD",
        })) !== commit ||
          (await statusPorcelain({ worktreePath: repoPath })).trim()))
    )
      reason = "retry_context_changed";
  }
  const taskRevision = task?.qualificationInputRevision ?? null;
  const contextValues = {
    definition,
    configuration,
    ...(source.scheduledRequestSnapshot
      ? {
          scheduledRequestSnapshot: parseScheduledRequestSnapshot(
            source.scheduledRequestSnapshot,
          ),
        }
      : {}),
    taskRevision,
    taskId: source.taskId,
    triggerSource: source.triggerSource,
    triggerPayload: source.triggerPayload,
    project: {
      mainBranch: context.project.mainBranch,
      branchPrefix: context.project.branchPrefix,
      branchBase: context.link.branchBase,
    },
    policy: resolveAgentContextExecutionPolicy(context),
    runners: [...resolutions.values()].map((value) => value.runnerSnapshot),
  };
  const legacyContextDigest = retryDigest(contextValues);
  const contextDigest = retryDigest({
    ...contextValues,
    ...delivery,
    ...(source.projectAgentProfile
      ? { projectAgentProfile: source.projectAgentProfile }
      : {}),
    strategy,
    qualificationSha,
    ...(replacement ? { replacement: replacement.witness } : {}),
  });
  const bucket = Math.floor(now.getTime() / RETRY_PREVIEW_WINDOW_MS);
  const differences: AgentRetryOptions["differences"] = [];

  if (
    source.agentActivitySnapshot?.definitionSha256 !==
    definition.definitionSha256
  )
    differences.push({
      field: "definition",
      source: source.agentActivitySnapshot?.definitionSha256 ?? null,
      current: definition.definitionSha256,
    });
  if (source.agentKind !== context.effective.parsed.kind)
    differences.push({
      field: "kind",
      source: source.agentKind ?? "code_delivery",
      current: context.effective.parsed.kind,
    });

  const currentPolicy = resolveAgentContextExecutionPolicy(context);

  for (const [field, previous, current] of [
    ["configuration", source.agentConfig, configuration],
    ["executionPolicy", source.executionPolicy, currentPolicy],
    [
      "taskRevision",
      source.taskAdmissionSnapshot?.inputRevision ?? null,
      taskRevision,
    ],
  ] as const) {
    const sourceValue =
      previous === null
        ? null
        : field === "taskRevision"
          ? String(previous)
          : retryDigest(previous);
    const currentValue =
      current === null
        ? null
        : field === "taskRevision"
          ? String(current)
          : retryDigest(current);

    if (sourceValue !== currentValue)
      differences.push({ field, source: sourceValue, current: currentValue });
  }

  return {
    source: qualifiedSource,
    context,
    resolutions,
    taskRevision,
    contextDigest,
    legacyContextDigest,
    qualificationSha,
    ...(replacement ? { replacement: replacement.witness } : {}),
    ...delivery,
    options: {
      eligible: reason === null,
      reason,
      expiresAt: new Date((bucket + 1) * RETRY_PREVIEW_WINDOW_MS).toISOString(),
      previewFingerprint: retryDigest({ runId, userId, contextDigest, bucket }),
      sourceRunnerId: sourceSession?.runnerId ?? null,
      selectedRunnerId,
      strategy,
      qualificationOptIn:
        strategy === "fresh_qualification" &&
        task?.qualificationMode === "legacy",
      existingIntentId: null,
      runners,
      differences,
    },
  };
}

export async function retryRecipeFor(
  db: Db,
  preparation: RetryPreparation,
  runnerId: string,
): Promise<ProjectAgentRetryRecipe> {
  const { source, context } = preparation;
  const preview = preparation.resolutions.get(runnerId);
  const allowAutoPlacement =
    !source.parentRunId &&
    Boolean(context.project.executionHostAutoPlacement) &&
    (source.agentKind === "operational" ||
      Boolean(source.taskId) ||
      source.triggerSource === "manual");
  const addressed =
    (source.agentKind === "code_delivery" ||
      source.agentKind === "operational") &&
    (await interactiveProjectPlacementPolicy(db, {
      ...context.project,
      executionHostAutoPlacement: allowAutoPlacement,
    }));
  const resolution = await resolveRunnerForAgent(
    db,
    context,
    runnerId,
    context.effective.parsed.workspace,
    addressed ? await loadAddressedRunnerCatalog(db) : undefined,
  );

  if (
    !preview ||
    retryDigest(preview.runnerSnapshot) !==
      retryDigest(resolution.runnerSnapshot)
  )
    throw retryRefusal("retry_runner_unavailable");

  return {
    version: 2,
    ...(source.projectAgentProfile
      ? {
          projectAgentProfile: retainedProjectAgentProfile(
            source.projectAgentProfile,
            {
              projectId: source.projectId,
              agentId: source.sourceAgentId ?? source.agentId!,
              packageInstallId: context.effective.packageInstallId,
            },
          )!,
        }
      : {}),
    strategy: preparation.options.strategy,
    qualificationSha: preparation.qualificationSha,
    ...(preparation.deliveryPreparation
      ? { deliveryPreparation: preparation.deliveryPreparation }
      : {}),
    ...(preparation.replacement
      ? { replacement: preparation.replacement }
      : {}),
    ...(source.scheduledRequestSnapshot
      ? {
          scheduledRequestSnapshot: parseScheduledRequestSnapshot(
            source.scheduledRequestSnapshot,
          )!,
        }
      : {}),
    agentId: source.sourceAgentId ?? source.agentId!,
    projectId: source.projectId,
    taskId: source.taskId,
    taskRevision: preparation.taskRevision,
    definition: context.effective,
    configuration: retryConfiguration(context),
    trigger: {
      source: source.triggerSource,
      eventId: source.triggerEventId,
      payload: source.triggerPayload,
    },
    runner: resolution.runnerSnapshot,
    policy: resolveAgentContextExecutionPolicy(context),
    contextDigest: preparation.contextDigest,
    project: {
      mainBranch: context.project.mainBranch,
      branchPrefix: context.project.branchPrefix,
      branchBase: context.link.branchBase ?? null,
    },
  };
}

function isRetryTrigger(
  value: string | null,
): value is Exclude<AgentTriggerSource, "flow"> {
  return (
    value === "manual" ||
    value === "cron" ||
    value === "domain_event" ||
    value === "webhook"
  );
}

function retryConfiguration(
  context: LoadedAgentContext,
): Record<string, string | number | boolean> {
  const parsed = z
    .record(z.string(), z.union([z.string(), z.number(), z.boolean()]))
    .safeParse(
      resolveAgentConfig(
        context.effective.parsed.config,
        context.link.config ?? null,
      ),
    );

  if (!parsed.success) throw retryRefusal("retry_configuration_invalid");

  return parsed.data;
}
