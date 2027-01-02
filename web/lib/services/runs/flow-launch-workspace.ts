import "server-only";

import type { TasklessAgentFlowCarrierAdmission } from "@/lib/agents/carrier-launch-authority";
import type { AcceptedTaskLaunchExecution } from "@/lib/tasks/launch-execution";
import type { ExecutionHostTransport } from "@/lib/execution-host/contracts";
import type { Flow, FlowRevision, Project, Task } from "@/lib/db/schema";
import type { compileManifest } from "@/lib/flows/graph/compile";
import type { ResolvedFlowPlan } from "./flow-launch-resolve";
import type { LaunchRunContext, LaunchRunInput, PromotionMode, RunsDb } from "./types";

import { mkdir } from "node:fs/promises";
import path from "node:path";

import { and, eq, isNull, sql } from "drizzle-orm";
import pino from "pino";

import { WORKSPACE_FLOW_ASSET_DIRECTORY } from "../../../../runtime/workspace-input-policy";

import { requireLocalProjectPath } from "@/lib/project-source";
import { capturePackageDelivery } from "@/lib/capabilities/capture-package-delivery";
import { includeCapturedPlatformMcpTargets } from "@/lib/capabilities/package-delivery";
import { hasRecoverableCarrierCheckout } from "@/lib/agents/carrier-launch-authority";
import { listVisibleProjectBranches } from "@/lib/scratch-runs/project-git-visibility";
import { readAndValidateFormSchemaDoc } from "@/lib/config";
import { atomicWriteJson } from "@/lib/atomic";
import {
  materializeCapabilityBundlesIntoWorktree,
  materializeProjectBundlesIntoWorktree,
} from "@/lib/capabilities/materialize-bundle";
import { capabilityRecords, runs, tasks } from "@/lib/db/schema";
import { isMaisterError, MaisterError } from "@/lib/errors";
import { buildResolvedCapabilitySet } from "@/lib/capabilities/resolver";
import { loadProjectMcpBindings } from "@/lib/mcp/binding-service";
import { runDirPath } from "@/lib/flows/graph/mutation-check";
import { worktreesRoot } from "@/lib/instance-config";
import { runtimeRoot } from "@/lib/runtime-root";
import {
  assertDeliveryPolicyRestrictions,
  legacyPromotionModeFromStrategy,
  resolveFlowDeliveryPolicy,
} from "@/lib/runs/delivery-policy";
import {
  captureWorkspaceBundles,
  captureWorkspaceFlowAssets,
} from "@/lib/execution-host/workspace-input-capture";
import { captureAddressedFlowPersonas } from "@/lib/agents/addressed-flow-persona";
import { usesStructuredKnowledgeContext } from "@/lib/run-results/contract";
import { captureAddressedFlowContexts } from "@/lib/context-mounts/addressed-capture";
import {
  addressedFlowUsesPackageAssets,
  captureAddressedFlowWorkloads,
} from "@/lib/flows/addressed-workload-input";
import { observeSelectedWorkspaceRevision } from "@/lib/execution-host/workspace-preparation";
import { fetchProjectRemote, listProjectRemotes } from "@/lib/git-remotes";
import {
  addWorktree,
  assertBaseCommitReachable,
  removeWorktree,
  resolveBaseCommit,
} from "@/lib/worktree";

const log = pino({
  name: "service-runs",
  level: process.env.LOG_LEVEL ?? "info",
});

async function assertPinnedBaseCommitReachable(args: {
  projectId: string;
  taskId: string;
  projectRepoPath: string;
  baseRef: string;
  baseCommit: string;
}): Promise<string> {
  try {
    return await assertBaseCommitReachable({
      projectRepoPath: args.projectRepoPath,
      baseRef: args.baseRef,
      baseCommit: args.baseCommit,
      preferRemote: "origin",
    });
  } catch (err) {
    const cause = err instanceof Error ? err.cause : undefined;

    log.warn(
      {
        projectId: args.projectId,
        taskId: args.taskId,
        baseRef: args.baseRef,
        baseCommit: args.baseCommit,
        code: isMaisterError(err) ? err.code : undefined,
        err: err instanceof Error ? err.message : String(err),
        gitExitCode: (cause as { code?: unknown } | undefined)?.code,
        gitSignal: (cause as { signal?: unknown } | undefined)?.signal,
      },
      "POST /api/runs pinned base commit rejected",
    );

    throw err;
  }
}

// Codex-1 (ADR-150 · C): pre-write a controlled recipe's frozen form inputs as
// the run's per-node input artifacts.
async function writeEvaluationFormInputs(args: {
  compiled: ReturnType<typeof compileManifest>;
  flowInstallPath: string;
  projectSlug: string;
  runId: string;
  formValues: Record<string, unknown>;
}): Promise<void> {
  if (Object.keys(args.formValues).length === 0) return;

  const dir = runDirPath(runtimeRoot(), args.projectSlug, args.runId);
  let dirCreated = false;

  for (const node of args.compiled.nodes.values()) {
    if (node.nodeType !== "form") continue;
    const schemaRef = (node.settings as { form_schema?: string } | undefined)
      ?.form_schema;

    if (typeof schemaRef !== "string" || schemaRef.length === 0) continue;

    const doc = await readAndValidateFormSchemaDoc(
      args.flowInstallPath,
      schemaRef,
    );
    const subset: Record<string, unknown> = {};

    for (const field of doc.fields) {
      if (field.name in args.formValues) {
        subset[field.name] = args.formValues[field.name];
      }
    }

    if (Object.keys(subset).length === 0) continue;

    if (!dirCreated) {
      await mkdir(dir, { recursive: true });
      dirCreated = true;
    }
    await atomicWriteJson(path.join(dir, `input-${node.id}.json`), subset);
  }
}

export async function resolveBranchAndAllocateAttempt(args: {
  db: RunsDb;
  runId: string;
  input: LaunchRunInput;
  project: Project;
  task: Task;
  taskAdmissionBaseCommit: string | null | undefined;
  accepted: AcceptedTaskLaunchExecution | null;
  carrier: TasklessAgentFlowCarrierAdmission | null;
  hostPreparesWorkspace: boolean;
  placementTransport: ExecutionHostTransport;
}) {
  const {
    db,
    runId,
    input,
    project,
    task,
    taskAdmissionBaseCommit,
    accepted,
    carrier,
    hostPreparesWorkspace,
    placementTransport,
  } = args;
  const scheduledReservation = input.scheduledReservation;
  const localRepoPath = () =>
    requireLocalProjectPath(project.repoPath, "services/runs");

  const worktreePath = hostPreparesWorkspace
    ? null
    : (accepted?.claim.identity.worktreePath ??
      scheduledReservation?.worktreePath ??
      path.join(worktreesRoot(), project.slug, runId));

  if (
    scheduledReservation &&
    scheduledReservation.worktreePath !==
      path.join(worktreesRoot(), project.slug, scheduledReservation.runId)
  ) {
    throw new MaisterError(
      "PRECONDITION",
      "scheduled launch reservation has an invalid worktree identity",
    );
  }

  const base =
    input.baseBranch ?? task.baseBranch ?? project.mainBranch;
  // A previously accepted task already owns the resolved destination and origin.
  const deliveryPolicy = accepted
    ? { ...accepted.settings.deliveryPolicy, targetBranch: accepted.settings.targetBranch }
    : resolveFlowDeliveryPolicy({
        project,
        baseBranch: base,
        agentDeliveryPolicyOverride: input.agentDeliveryPolicyOverride,
        launchOverride: {
          ...input.deliveryPolicy,
          targetBranch: input.targetBranch ?? input.deliveryPolicy?.targetBranch ?? task.targetBranch,
        },
      });
  const { targetBranch: target } = deliveryPolicy;

  assertDeliveryPolicyRestrictions({
    policy: deliveryPolicy,
    projectMainBranch: project.mainBranch,
    projectRestrictions: project.deliveryPolicyRestrictions ?? null,
  });

  const requestedBaseCommit =
    input.baseCommit ?? taskAdmissionBaseCommit ?? undefined;
  let baseCommit: string;

  if (hostPreparesWorkspace) {
    baseCommit =
      requestedBaseCommit ??
      (await observeSelectedWorkspaceRevision(
        project.id,
        base,
        placementTransport,
      ));
  } else {
    try {
      const remotes = await listProjectRemotes(localRepoPath());

      if (remotes.some((r) => r.name === "origin")) {
        await fetchProjectRemote({
          project: { id: project.id, repoPath: localRepoPath() },
          name: "origin",
        });
      }
    } catch (err) {
      log.warn(
        { taskId: task.id, err: (err as Error).message },
        "pre-launch origin fetch failed (advisory)",
      );
    }

    const knownBranches = new Set(
      await listVisibleProjectBranches({
        db,
        repoPath: localRepoPath(),
        projectId: project.id,
        viewerUserId: null,
      }),
    );

    if (!knownBranches.has(base)) {
      throw new MaisterError(
        "PRECONDITION",
        `base branch "${base}" does not exist in ${project.slug}`,
      );
    }
    if (!knownBranches.has(target)) {
      throw new MaisterError(
        "PRECONDITION",
        `target branch "${target}" does not exist in ${project.slug}`,
      );
    }

    baseCommit =
      requestedBaseCommit === undefined
        ? await resolveBaseCommit({
            projectRepoPath: localRepoPath(),
            baseRef: base,
            preferRemote: "origin",
          })
        : await assertPinnedBaseCommitReachable({
            projectId: project.id,
            taskId: task.id,
            projectRepoPath: localRepoPath(),
            baseRef: base,
            baseCommit: requestedBaseCommit,
          });
  }

  const promotionMode: PromotionMode = legacyPromotionModeFromStrategy(
    deliveryPolicy.strategy,
  );
  const keyedCarrier = carrier?.scope.triggerEventId != null;
  const allocatedAttempt =
    accepted || scheduledReservation || keyedCarrier
      ? null
      : await db
          .update(tasks)
          .set({ attemptNumber: sql`${tasks.attemptNumber} + 1` })
          .where(eq(tasks.id, task.id))
          .returning({ attemptNumber: tasks.attemptNumber });
  const newAttempt = accepted
    ? accepted.claim.identity.taskAttemptNumber
    : scheduledReservation
      ? scheduledReservation.taskAttemptNumber
      : keyedCarrier
        ? 1
        : allocatedAttempt?.[0]?.attemptNumber;

  if (newAttempt === undefined || newAttempt < 1) {
    throw new MaisterError("PRECONDITION", "run attempt allocation failed");
  }
  if (scheduledReservation && scheduledReservation.taskId !== task.id) {
    throw new MaisterError(
      "PRECONDITION",
      "scheduled launch reservation belongs to a different task",
    );
  }

  const branch =
    accepted?.claim.identity.branch ??
    scheduledReservation?.branch ??
    `${project.branchPrefix}task-${task.id}/attempt-${newAttempt}`;

  if (
    scheduledReservation &&
    !accepted &&
    branch !== `${project.branchPrefix}task-${task.id}/attempt-${newAttempt}`
  ) {
    throw new MaisterError(
      "PRECONDITION",
      "scheduled launch reservation has an invalid branch identity",
    );
  }

  log.debug(
    { runId, taskId: task.id, attempt: newAttempt, branch },
    "[runs.launch] allocated attempt",
  );

  return {
    worktreePath,
    base,
    target,
    baseCommit,
    deliveryPolicy,
    promotionMode,
    keyedCarrier,
    newAttempt,
    branch,
  };
}

export async function createLocalFlowWorktree(args: {
  runId: string;
  project: Project;
  task: Task;
  flow: Flow;
  revision: FlowRevision;
  branch: string;
  baseCommit: string;
  worktreePath: string | null;
  accepted: AcceptedTaskLaunchExecution | null;
  keyedCarrier: boolean;
}): Promise<void> {
  const {
    runId,
    project,
    task,
    flow,
    revision,
    branch,
    baseCommit,
    worktreePath,
    accepted,
    keyedCarrier,
  } = args;
  const localRepoPath = () =>
    requireLocalProjectPath(project.repoPath, "services/runs");
  const localWorkspace = () =>
    requireLocalProjectPath(worktreePath, "services/runs-worktree");

  const createWorkspace = async (): Promise<void> => {
    await addWorktree({
      projectRepoPath: localRepoPath(),
      branch,
      worktreePath: localWorkspace(),
      startPoint: baseCommit,
      provenance: {
        version: 2,
        runId,
        parentRepoPath: localRepoPath(),
        projectId: project.id,
        branch,
        workspaceKind: "flow",
        createdAt: new Date().toISOString(),
        task: `${project.taskKey}-${task.number}`,
        flow: `${flow.flowRefId}@${revision.resolvedRevision}`,
      },
    });
  };

  if (accepted) await accepted.prepareWorkspace(createWorkspace);
  else if (
    !keyedCarrier ||
    !(await hasRecoverableCarrierCheckout({
      projectId: project.id,
      projectRepoPath: localRepoPath(),
      worktreePath: localWorkspace(),
      runId,
      branch,
      baseCommit,
    }))
  )
    await createWorkspace();
}

export async function buildFrozenCapabilitySet(args: {
  db: RunsDb;
  runId: string;
  project: Project;
  flow: Flow;
  revision: FlowRevision;
  manifest: ResolvedFlowPlan["manifest"];
  input: LaunchRunInput;
  accepted: AcceptedTaskLaunchExecution | null;
}) {
  const { db, runId, project, flow, revision, manifest, input, accepted } =
    args;
  const snapshotRecords = await db
    .select({
      capabilityRefId: capabilityRecords.capabilityRefId,
      kind: capabilityRecords.kind,
      source: capabilityRecords.source,
      selectedByDefault: capabilityRecords.selectedByDefault,
      revision: capabilityRecords.revision,
    })
    .from(capabilityRecords)
    .where(
      and(
        eq(capabilityRecords.projectId, project.id),
        isNull(capabilityRecords.disabledAt),
      ),
    );
  const snapshotMcpBindings = await loadProjectMcpBindings(project.id, db);
  const delivery = accepted
    ? undefined
    : await capturePackageDelivery(db, {
        projectId: project.id,
        flowPackageInstallId:
          input.packagePin?.packageInstallId ?? flow.packageInstallId ?? null,
        flowManifest: manifest,
        nonPackageMcpRefs: snapshotRecords
          .filter(
            (r) =>
              r.kind === "mcp" &&
              r.selectedByDefault &&
              r.source !== "flow-package",
          )
          .map((r) => r.capabilityRefId),
      });
  const resolvedCapabilitySet = accepted?.settings.resolvedCapabilitySet ?? {
    ...buildResolvedCapabilitySet({
      records: includeCapturedPlatformMcpTargets(snapshotRecords, delivery),
      flowRevisionId: revision.id,
      flowOrigin: revision.source?.startsWith("/") ? "authored" : "git",
      mcpBindings: snapshotMcpBindings,
    }),
    ...(delivery ? { delivery } : {}),
  };

  log.debug(
    {
      runId,
      flowRevisionId: revision.id,
      flowOrigin: resolvedCapabilitySet.flowOrigin,
      capabilityCount: resolvedCapabilitySet.capabilities.length,
      mcpCount: resolvedCapabilitySet.mcps.length,
    },
    "[service.runs] resolved capability set snapshot built",
  );

  return resolvedCapabilitySet;
}

export async function materializeFlowWorkspaceAndCaptureInputs(args: {
  db: RunsDb;
  runId: string;
  project: Project;
  input: LaunchRunInput;
  ctx: LaunchRunContext;
  agentId: string | null | undefined;
  plan: ResolvedFlowPlan;
  resolvedCapabilitySet: Awaited<ReturnType<typeof buildFrozenCapabilitySet>>;
  worktreePath: string | null;
  base: string;
  hostPreparesWorkspace: boolean;
  accepted: AcceptedTaskLaunchExecution | null;
}) {
  const {
    db,
    runId,
    project,
    input,
    ctx,
    agentId,
    plan,
    resolvedCapabilitySet,
    worktreePath,
    base,
    hostPreparesWorkspace,
    accepted,
  } = args;
  const { revision, manifest, compiled, contextDeclarations, resultContract, placementTransport } =
    plan;
  const localWorkspace = () =>
    requireLocalProjectPath(worktreePath, "services/runs-worktree");

  const materializeWorkspace = async (
    materializeBundles: () => Promise<{ bundles: number }>,
  ): Promise<void> => {
    const { bundles } = await materializeBundles();

    if (bundles > 0) {
      log.info(
        { runId, worktreePath, bundles, baseBranch: base },
        "[capabilities] materialized capability bundles + AIF config override into worktree",
      );
    }

    if (input.evaluationFormInputs) {
      await writeEvaluationFormInputs({
        compiled,
        flowInstallPath: revision.installedPath,
        projectSlug: project.slug,
        runId,
        formValues: input.evaluationFormInputs,
      });
      log.info(
        { runId, fields: Object.keys(input.evaluationFormInputs).length },
        "[FIX:codex-1] controlled-recipe form inputs pre-written",
      );
    }
  };

  if (!hostPreparesWorkspace && accepted)
    await accepted.materialize((bundles) =>
      materializeWorkspace(() =>
        materializeCapabilityBundlesIntoWorktree({
          bundles,
          db,
          delivery: resolvedCapabilitySet.delivery,
          runId,
          worktreePath: localWorkspace(),
          baseBranch: base,
        }),
      ),
    );
  else if (!hostPreparesWorkspace)
    await materializeWorkspace(() =>
      materializeProjectBundlesIntoWorktree({
        runId,
        projectId: project.id,
        delivery: resolvedCapabilitySet.delivery,
        worktreePath: localWorkspace(),
        baseBranch: base,
        db,
      }),
    );

  const setupRevisionId =
    hostPreparesWorkspace &&
    (revision.setupStatus === "done" || revision.setupStatus === "pending")
      ? revision.id
      : undefined;
  const flowAssets =
    hostPreparesWorkspace &&
    (setupRevisionId || addressedFlowUsesPackageAssets(compiled))
      ? await captureWorkspaceFlowAssets(revision.installedPath)
      : [];

  if (
    setupRevisionId &&
    (revision.execTrust !== "trusted" ||
      !flowAssets.some(
        ({ path: assetPath }) =>
          assetPath === WORKSPACE_FLOW_ASSET_DIRECTORY + "/setup.sh",
      ))
  )
    throw new MaisterError(
      "PRECONDITION",
      "Selected supervisor setup requires a trusted, frozen Flow setup.sh",
      { details: { reason: "workspace_setup_unavailable" } },
    );

  const [parentCapture] =
    hostPreparesWorkspace && input.parentRunId
      ? await db
          .select({ knowledgeAccess: runs.knowledgeAccess })
          .from(runs)
          .where(eq(runs.id, input.parentRunId))
      : [];
  const personaScope =
    input.specialistAssignment ||
    usesStructuredKnowledgeContext({
      resultContract,
      knowledgeAccess: parentCapture?.knowledgeAccess,
    })
      ? "structured"
      : "ordinary";
  const workspaceInputs = hostPreparesWorkspace
    ? [
        ...captureAddressedFlowWorkloads(
          compiled,
          manifest.requirements,
          setupRevisionId,
        ),
        ...flowAssets,
        ...(await captureAddressedFlowPersonas(
          db,
          project.id,
          compiled,
          agentId ?? null,
          personaScope,
        )),
        ...(await captureAddressedFlowContexts(
          db,
          contextDeclarations,
          agentId ? null : ctx.actorUserId,
          placementTransport,
        )),
        ...(await captureWorkspaceBundles(db, {
          projectId: project.id,
          runId,
          intentId: accepted?.intent.id,
          acceptedBundles: accepted?.settings.capabilityBundles,
          delivery: resolvedCapabilitySet.delivery,
        })),
      ]
    : [];

  return { setupRevisionId, workspaceInputs };
}

export async function compensateLocalFlowWorktree(args: {
  projectRepoPath: string | null;
  worktreePath: string | null;
  logMessage: string;
}): Promise<void> {
  if (!args.worktreePath) return;
  const repoPath = requireLocalProjectPath(
    args.projectRepoPath,
    "services/runs",
  );
  const wsPath = requireLocalProjectPath(
    args.worktreePath,
    "services/runs-worktree",
  );

  await removeWorktree({
    projectRepoPath: repoPath,
    worktreePath: wsPath,
    force: true,
  }).catch((rmErr) =>
    log.error(
      { rmErr: (rmErr as Error).message, worktreePath: args.worktreePath },
      args.logMessage,
    ),
  );
}
