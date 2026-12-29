import { requiresIsolation, taskIsolationCapture } from "@/lib/execution-host/operation-demand";
import {
  assertLaunchIsolationBeforePreparation,
  flowCompanionRefusal,
  refuseUnqualifiedCompanion,
  requireProtectedRunnerReadiness,
} from "@/lib/execution-isolation/preflight";
import {
  BOUND_PACKAGE_SLOT_PATTERN,
  effectiveOfflineFlowSessionName,
} from "@/lib/execution-isolation/flow-authority";

import "server-only";

import type { TasklessAgentFlowCarrierAdmission } from "@/lib/agents/carrier-launch-authority";
import type { AcceptedTaskLaunchExecution } from "@/lib/tasks/launch-execution";
import type { CapabilityAgent } from "@/lib/config.schema";
import type { ExecutionPolicy } from "@/lib/runs/execution-policy";
import type { ExecutionHost, Flow, FlowRevision, Project, Task } from "@/lib/db/schema";
import type {
  LaunchRunContext,
  LaunchRunInput,
  RunnerResolutionWarningRecord,
  RunsDb,
} from "./types";

import { and, eq, isNull } from "drizzle-orm";
import pino from "pino";

import { requireLocalProjectPath } from "@/lib/project-source";
import { requireReadyDeclaredFlowRunner } from "@/lib/acp-runners/declared-flow-runner";
import { runnerAdmissionError } from "@/lib/flows/runner-admission-error";
import { assertProjectAssignmentTaskInput } from "@/lib/specialist-assignments/project-admission";
import { loadFlowScheduledRequestSource } from "@/lib/agents/scheduled-request-lineage";
import {
  assertScheduledRequestMatches,
  loadCronLaunchEvidence,
} from "@/lib/agents/scheduled-request-store";
import { assertScheduledRequestConsumer } from "@/lib/agents/scheduled-request-flow";
import { parseScheduledRequestSnapshot } from "@/lib/agents/scheduled-request";
import { prepareTaskDeliveryAdmission } from "@/lib/tasks/qualification-admission";
import { retryDigest } from "@/lib/agents/retry-digest";
import {
  capabilityRefIdSetsFromRecords,
  firstUnknownCapabilityRef,
  firstUnknownPackageMcpRef,
  type CapabilityRefRecord,
} from "@/lib/config";
import { buildAgentActivitySnapshot } from "@/lib/agents/activity-snapshot";
import { resolveEffectiveAgentDefinition } from "@/lib/agents/effective";
import {
  loadAddressedRunnerCatalog,
  loadFlowRunnerBindings,
  loadRunnerCatalog,
  runnerCatalogEntry,
} from "@/lib/acp-runners/catalog";
import { inspectFlowRunners } from "@/lib/acp-runners/flow-preflight";
import {
  evaluationFlowInstall,
  resolvePinnedFlowRevisionForRefId,
} from "@/lib/packages/pin";
import {
  capabilityRecords,
  flowRevisions,
  flows,
  platformAcpRunners,
  platformRuntimeSettings,
  projectFlowRoles,
  projects,
  tasks,
} from "@/lib/db/schema";
import { isMaisterError, MaisterError } from "@/lib/errors";
import {
  formatFlowRefError,
  resolveFlowRef,
} from "@/lib/flows/resolve-flow-ref";
import {
  deriveEvaluationParticipationFromSource,
  type InheritedEvaluationParticipation,
} from "@/lib/evaluations/membership";
import {
  assertNodeLaunchable,
  capabilityBearingSettings,
} from "@/lib/flows/enforcement";
import { assertEnforcementEvidence } from "@/lib/flows/enforcement-evidence";
import { checkFlowRequirements } from "@/lib/flows/requirements-check";
import { firstAgentUnsupportedRequiredMcp } from "@/lib/capabilities/resolver";
import { normalizeNodeMcps } from "@/lib/config.schema";
import { loadProjectMcpBindings } from "@/lib/mcp/binding-service";
import { compileManifest } from "@/lib/flows/graph/compile";
import { resolveFlowExportContract } from "@/lib/run-results/flow-export";
import { resolveConsensusAgentSlots } from "@/lib/flows/graph/consensus/agent-slots";
import { parseExecutableStoredFlowManifest } from "@/lib/flows/manifest-parser";
import { assertFlowLaunchable } from "@/lib/flows/launchability-gate";
import { assertNativeFlowInputBinding } from "@/lib/orchestrator/native-input";
import { resolveEffectiveFlowRevision } from "@/lib/flows/lifecycle";
import { countOpenBlockingClarifications } from "@/lib/tasks/clarification-gate";
import {
  classifyForceRelaunchLaunchability,
  classifyManualTaskLaunchability,
  getLatestPrimaryRun,
} from "@/lib/runs/launchability";
import {
  assertNoBlindShip,
  requiresLaunchUnattended,
  resolveExecutionPolicy,
} from "@/lib/runs/execution-policy";
import { applyDefaultBudgetForUnattended } from "@/lib/runs/budget-default";
import { appendManagerRunStreamEvent } from "@/lib/runs/run-stream-event";
import { resolveAgentExecutionPolicy } from "@/lib/agents/execution-policy";
import { getOpenRelationBlockers } from "@/lib/social/relations";
import { localHost } from "@/lib/execution-host";
import { hostForSelection } from "@/lib/execution-host/resolver";
import {
  effectiveTaskLaunchHostId,
  interactiveProjectPlacementPolicy,
  prepareInteractiveProjectPlacement,
} from "@/lib/execution-host/project-placement";
import { transportForExecutionHost } from "@/lib/execution-host/default-transport";
import { executionDataPlaneModeForHost } from "@/lib/execution-host/data-plane-capabilities";
import { configuredSelectedExecutionEndpoint } from "@/lib/execution-host/selected-endpoint";
import {
  assertBoundTaskLaunchHost,
  assertProjectExecutionHost,
} from "@/lib/execution-host/project-preference";
import { assertLocalContextSources } from "@/lib/context-mounts/service";
import { usesHostWorkspacePreparation } from "@/lib/execution-host/workspace-prep-predicates";

import { membershipSourceForLaunch } from "./types";

const log = pino({
  name: "service-runs",
  level: process.env.LOG_LEVEL ?? "info",
});

export async function appendRunnerResolutionWarningEvents(args: {
  readonly db: RunsDb;
  readonly runId: string;
  readonly projectSlug: string;
  readonly taskId: string;
  readonly warnings: readonly RunnerResolutionWarningRecord[];
}): Promise<void> {
  if (args.warnings.length === 0) return;

  for (const { sessionName, warning } of args.warnings) {
    try {
      await appendManagerRunStreamEvent(args.db, {
        runId: args.runId,
        sourceKey: `runner-resolution-warning:${sessionName}:${warning.slotKey}`,
        event: {
          type: "run.runner_resolution_warning",
          data: { sessionName, warning },
        },
      });
    } catch (err) {
      log.error(
        {
          runId: args.runId,
          taskId: args.taskId,
          sessionName,
          slotKey: warning.slotKey,
          err: (err as Error).message,
        },
        "failed to append runner resolution warning event",
      );
    }
  }
}

// M13: a launch is refused (CONFIG → 400) when any compiled node's
// finish.human.role or settings.roles references a Flow role not in the
// project's active (non-archived) project_flow_roles registry. An empty
// registry skips the check (no roles configured yet).
function assertCompiledFlowRolesLaunchable(args: {
  compiled: ReturnType<typeof compileManifest>;
  activeRoleRefs: ReadonlySet<string>;
  flowRefId: string;
  projectSlug: string;
}): void {
  if (args.activeRoleRefs.size === 0) return;

  for (const node of args.compiled.nodes.values()) {
    const finishRole = node.finishHuman?.role;

    if (finishRole !== undefined && !args.activeRoleRefs.has(finishRole)) {
      throw new MaisterError(
        "CONFIG",
        `flow "${args.flowRefId}" node "${node.id}" finish.human.role references unknown active Flow role "${finishRole}" for project ${args.projectSlug}`,
      );
    }

    if (node.source.node.type !== "human" && node.source.node.type !== "form") {
      continue;
    }

    for (const role of node.source.node.settings?.roles ?? []) {
      if (args.activeRoleRefs.has(role)) continue;

      throw new MaisterError(
        "CONFIG",
        `flow "${args.flowRefId}" node "${node.id}" settings.roles references unknown active Flow role "${role}" for project ${args.projectSlug}`,
      );
    }
  }
}

// ADR-132 §a: the ephemeral-pin matrix lives in the neutral
// `@/lib/packages/pin` module (shared with the evaluation controlled-launch
// batch validation). This wrapper adapts it to the launch path's flow row.
async function resolvePinnedFlowRevision(
  db: RunsDb,
  flow: Pick<Flow, "id" | "flowRefId">,
  packageInstallId: string,
): Promise<FlowRevision> {
  return (await resolvePinnedFlowRevisionForRefId(db, {
    flowRowId: flow.id,
    flowRefId: flow.flowRefId,
    packageInstallId,
  })) as FlowRevision;
}

export async function resolvePreAdoptFlowLaunch(args: {
  db: RunsDb;
  input: LaunchRunInput;
  ctx: LaunchRunContext;
  accepted: AcceptedTaskLaunchExecution | null;
  carrier: TasklessAgentFlowCarrierAdmission | null;
}) {
  const { db, input, ctx, accepted, carrier } = args;

  const taskRows = await db
    .select()
    .from(tasks)
    .where(eq(tasks.id, input.taskId));
  const task = taskRows[0];

  if (!task) {
    throw new MaisterError("PRECONDITION", `task not found: ${input.taskId}`);
  }
  const projectRows = await db
    .select()
    .from(projects)
    .where(eq(projects.id, task.projectId));
  const project = projectRows[0];

  if (!project) {
    throw new MaisterError("PRECONDITION", "project not found for task");
  }

  // Authorize before any archived/launchability/blocker evaluation —
  // classification detail (incl. blocker KEY-N refs) must not leak to
  // callers without project access. AuthzError propagates untouched.
  await ctx.authorize(project.id);
  await assertProjectAssignmentTaskInput(
    db,
    project.id,
    task.id,
    input.specialistAssignment,
  );
  const nativeInput = assertNativeFlowInputBinding({
    taskId: task.id,
    taskInput: task.delegationSpec?.nativeInput,
    launchInput: input.delegationSnapshot?.nativeInput,
    parentRunId: input.parentRunId,
    carrierTaskId: input.delegationSnapshot?.carrierTaskId,
    target: input.agentId
      ? { kind: "agent", id: input.agentId }
      : input.delegationSnapshot
        ? { kind: "flow", id: input.delegationSnapshot.flowId }
        : undefined,
  });
  const inheritanceSource = membershipSourceForLaunch(input);
  const acceptedRelaunch = accepted?.settings.relaunchSource;
  const inheritedRequest = accepted
    ? acceptedRelaunch?.scheduledRequestSnapshot && acceptedRelaunch.agentId
      ? {
          agentId: acceptedRelaunch.agentId,
          snapshot: acceptedRelaunch.scheduledRequestSnapshot,
        }
      : null
    : inheritanceSource &&
        (input.relaunchOfRunId ||
          (input.triggerSource ?? "manual") === "manual")
      ? await loadFlowScheduledRequestSource(db, {
          sourceRunId: inheritanceSource.sourceRunId,
          projectId: project.id,
          taskId: task.id,
        })
      : null;

  if (
    inheritedRequest &&
    input.agentId &&
    input.agentId !== inheritedRequest.agentId
  ) {
    throw new MaisterError(
      "CONFLICT",
      "Driving agent differs from the scheduled request source",
    );
  }
  const agentId = inheritedRequest?.agentId ?? input.agentId;

  const agentActivity = agentId
    ? (input.agentActivity ??
      buildAgentActivitySnapshot(
        agentId,
        await resolveEffectiveAgentDefinition(
          { agentId, projectId: project.id },
          db,
        ),
      ))
    : null;

  // Execution-control policy: resolve (launch override → task → project →
  // supervised), reject blind-ship combos, then gate non-supervised launches
  // behind the privileged action. Snapshotted onto runs.execution_policy below;
  // resume/recover read the snapshot, never re-resolve.
  const basePolicy = resolveExecutionPolicy({
    launchOverride: input.executionPolicy ?? null,
    taskDefault: (task.executionPolicy as ExecutionPolicy | null) ?? null,
    projectDefault:
      (project.executionPolicyDefault as ExecutionPolicy | null) ?? null,
  });
  // M39 (ADR-106): a flow-driving agent OVERLAYS its {autoApply, onBudgetBreach}
  // axes onto the resolved task/project base — it does not replace it, so
  // inherited axes (budget limits) survive. Absent overlay ⇒ base is used as-is.
  const executionPolicy = accepted
    ? accepted.settings.executionPolicy
    : applyDefaultBudgetForUnattended(
        input.agentPolicyOverlay
          ? resolveAgentExecutionPolicy({
              instanceOverride: input.agentPolicyOverlay,
              recommended: null,
              base: basePolicy,
            })
          : basePolicy,
      );

  assertNoBlindShip(executionPolicy);

  if (requiresLaunchUnattended(executionPolicy)) {
    await ctx.authorize(project.id, "launchUnattended");
  }

  if (project.archivedAt) {
    throw new MaisterError("PRECONDITION", "project is archived");
  }

  const scheduledReservation = input.scheduledReservation;

  if (scheduledReservation && input.agentTriggerReservation) {
    throw new MaisterError(
      "CONFLICT",
      "Task and agent trigger reservations cannot share a launch",
    );
  }
  if (!accepted && input.agentTriggerReservation && !agentId) {
    throw new MaisterError(
      "PRECONDITION",
      "Agent trigger reservation requires an agentId",
    );
  }
  const cronEvidence =
    !accepted && input.agentTriggerReservation && agentId
      ? await loadCronLaunchEvidence(db, {
          agentId,
          projectId: project.id,
          reservation: input.agentTriggerReservation,
        })
      : null;

  if (cronEvidence && input.scheduledRequestSnapshot !== undefined) {
    assertScheduledRequestMatches(
      cronEvidence.snapshot,
      parseScheduledRequestSnapshot(input.scheduledRequestSnapshot),
    );
  }
  if (cronEvidence?.receipt) {
    return {
      kind: "early_receipt" as const,
      receipt: cronEvidence.receipt,
    };
  }
  if (inheritedRequest && input.scheduledRequestSnapshot !== undefined)
    assertScheduledRequestMatches(
      inheritedRequest.snapshot,
      parseScheduledRequestSnapshot(input.scheduledRequestSnapshot),
    );
  const scheduledRequestSnapshot = cronEvidence
    ? cronEvidence.snapshot
    : (inheritedRequest?.snapshot ??
      parseScheduledRequestSnapshot(input.scheduledRequestSnapshot));

  if (
    scheduledRequestSnapshot &&
    !cronEvidence &&
    !inheritedRequest &&
    !(input.triggerSource === "cron" && agentId)
  )
    throw new MaisterError(
      "CONFIG",
      "Scheduled request requires an authorized invocation source",
    );

  const acceptedIsolation = accepted
    ? taskIsolationCapture(
        accepted.intent.isolationCaptureVersion,
        accepted.intent.settingsSnapshot,
      )
    : undefined;
  const protectedLaunch = requiresIsolation(acceptedIsolation);
  const hostObservation = protectedLaunch ? { refreshDirectRunners: false } : {};

  // guard_isolation_settings forbids required runner policies in prepare and
  // forbids returning to prepare. Check the writer floor before any effects,
  // then check the resolved slots after selecting the effective package version.
  await assertLaunchIsolationBeforePreparation(db, {
    projectId: project.id,
    capture: acceptedIsolation,
    allowOptionalCapture: !accepted,
  });
  const taskAdmission =
    accepted?.admission ??
    carrier?.admission ??
    (await prepareTaskDeliveryAdmission(db, {
      projectId: project.id,
      taskId: task.id,
      baseBranch: input.baseBranch,
      baseCommit: input.baseCommit,
      targetBranch:
        input.targetBranch ?? input.deliveryPolicy?.targetBranch ?? undefined,
    }));

  // ADR-146 D15: a relaunch/budget-restart of a LAUNCHED evaluation participant
  // mints a SUCCESSOR participant row in the run-insert tx below.
  const inheritedEvaluationParticipation: InheritedEvaluationParticipation | null =
    inheritanceSource === null
      ? null
      : await deriveEvaluationParticipationFromSource(db, {
          sourceRunId: inheritanceSource.sourceRunId,
          taskId: task.id,
        });
  const forceByBudgetEvaluationParticipation =
    inheritedEvaluationParticipation !== null &&
    inheritanceSource?.launchReason === "budget_restart";
  const allowConcurrentForLaunch = input.scheduledReservation
    ? false
    : Boolean(input.allowConcurrent || forceByBudgetEvaluationParticipation);
  const evaluationHoldStudyId =
    input.evaluationStudyId ??
    inheritedEvaluationParticipation?.studyId ??
    null;

  if (inheritedEvaluationParticipation) {
    log.info(
      {
        sourceRunId: inheritanceSource?.sourceRunId,
        studyId: inheritedEvaluationParticipation.studyId,
        recipeId: inheritedEvaluationParticipation.recipeId,
        replicateOrdinal: inheritedEvaluationParticipation.replicateOrdinal,
        launchReason: inheritanceSource?.launchReason,
        forceByBudgetEvaluationParticipation,
      },
      "POST /api/runs inherited evaluation participation",
    );
  }

  const latestPrimaryRun = await getLatestPrimaryRun(input.taskId, db);
  const openBlockers =
    (await getOpenRelationBlockers([input.taskId], db)).get(input.taskId) ?? [];
  const openBlocking = await countOpenBlockingClarifications(input.taskId, db);
  const classifyLaunchability = allowConcurrentForLaunch
    ? classifyForceRelaunchLaunchability
    : classifyManualTaskLaunchability;
  const launchability = classifyLaunchability(
    task,
    latestPrimaryRun,
    { openBlockers },
    { openBlocking },
  );

  log.debug(
    {
      taskId: input.taskId,
      mode: allowConcurrentForLaunch ? "force" : "manual",
      allowConcurrent: allowConcurrentForLaunch,
      forceByBudgetEvaluationParticipation,
      verdict: launchability,
    },
    "[launchability.force] launch gate classifier selected",
  );

  if (launchability !== "launchable") {
    if (launchability === "blocked") {
      log.warn(
        {
          taskId: input.taskId,
          blockers: openBlockers.map((b) => `${b.key}-${b.number}`),
        },
        "launch refused: blocked",
      );
    }

    const blockerSuffix =
      launchability === "blocked"
        ? ` — blocked by ${openBlockers.map((b) => `${b.key}-${b.number}`).join(", ")}`
        : "";

    throw new MaisterError(
      "PRECONDITION",
      `task is not launchable (classification: ${launchability})${blockerSuffix}`,
    );
  }
  log.debug(
    { taskId: input.taskId, classification: launchability },
    "launch gate",
  );

  let overrideFlowId = input.flowId ?? null;

  if (overrideFlowId !== null) {
    const resolution = await resolveFlowRef(
      project.id,
      overrideFlowId,
      db,
      null,
      input.evaluationFlowRevisionId,
    );

    if (!resolution.ok) {
      throw new MaisterError(
        "PRECONDITION",
        formatFlowRefError(resolution.detail),
      );
    }

    overrideFlowId = resolution.flowId;
  }

  const targetFlowId = overrideFlowId ?? task.flowId;

  if (!targetFlowId) {
    throw new MaisterError("PRECONDITION", "flow not found for task");
  }
  const flowRows = await db
    .select()
    .from(flows)
    .where(eq(flows.id, targetFlowId));
  const flow = flowRows[0];

  if (!flow) {
    throw new MaisterError("PRECONDITION", "flow not found for task");
  }
  if (flow.projectId !== project.id) {
    throw new MaisterError(
      "PRECONDITION",
      `flow "${flow.id}" is not enabled for project ${project.slug}`,
    );
  }
  if (nativeInput && input.delegationSnapshot?.flowId !== flow.id) {
    throw new MaisterError(
      "PRECONDITION",
      "Native delegated input cannot be redirected to another Flow",
      {
        details: { reason: "native_delegation_input_binding_required" },
      },
    );
  }

  const placementHostId = accepted
    ? effectiveTaskLaunchHostId(accepted.intent)
    : project.defaultExecutionHostId;
  const placementPolicy =
    carrier && input.triggerSource === "manual" && !input.parentRunId
      ? await interactiveProjectPlacementPolicy(db, project)
      : null;
  const initialPlacementHost = placementPolicy
    ? null
    : placementHostId
      ? await hostForSelection(db, placementHostId, hostObservation)
      : await localHost({
          db,
          force: configuredSelectedExecutionEndpoint() !== null,
          ...hostObservation,
        });

  if (initialPlacementHost) {
    if (!accepted) assertProjectExecutionHost(project, initialPlacementHost);
    assertBoundTaskLaunchHost(
      accepted ? placementHostId : null,
      initialPlacementHost,
    );
  }
  const hostPreparesWorkspace =
    !initialPlacementHost || usesHostWorkspacePreparation(initialPlacementHost);
  if (protectedLaunch && !hostPreparesWorkspace) refuseUnqualifiedCompanion("git_preparation");

  let pinnedRevision: FlowRevision | null = null;

  if (input.packagePin) {
    pinnedRevision = await resolvePinnedFlowRevision(
      db,
      flow,
      input.packagePin.packageInstallId,
    );
  }

  if (input.evaluationFlowRevisionId) {
    if (pinnedRevision) {
      throw new MaisterError(
        "CONFLICT",
        "evaluationFlowRevisionId and packagePin cannot target the same launch",
      );
    }
    const evalRevisionRows = await db
      .select()
      .from(flowRevisions)
      .where(eq(flowRevisions.id, input.evaluationFlowRevisionId));
    const evalRevision = evalRevisionRows[0];

    if (
      !evalRevision ||
      (flow.packageInstallId
        ? !(await evaluationFlowInstall(db, flow, evalRevision))
        : evalRevision.flowRefId !== flow.flowRefId)
    ) {
      throw new MaisterError(
        "PRECONDITION",
        `pinned evaluation flow revision ${input.evaluationFlowRevisionId} does not exist for flow "${flow.flowRefId}"`,
      );
    }
    pinnedRevision = evalRevision;
  }

  const scheduledFlowRevisionId =
    input.agentTriggerReservation?.flowRevisionId ??
    input.scheduledFlowRevisionId;

  if (scheduledFlowRevisionId) {
    if (
      input.evaluationFlowRevisionId ||
      !agentId ||
      !scheduledRequestSnapshot?.requestAtLaunch
    ) {
      throw new MaisterError(
        "CONFLICT",
        "Scheduled Flow revision conflicts with launch provenance",
      );
    }
    const [revision] = await db
      .select()
      .from(flowRevisions)
      .where(eq(flowRevisions.id, scheduledFlowRevisionId));

    if (
      !revision ||
      revision.flowRefId !== flow.flowRefId ||
      revision.source !== flow.source
    ) {
      throw new MaisterError(
        "PRECONDITION",
        "Scheduled Flow revision does not belong to the selected Flow",
      );
    }
    if (pinnedRevision && pinnedRevision.id !== revision.id)
      throw new MaisterError(
        "CONFLICT",
        "Scheduled Flow revision and package pin identify different revisions",
        {
          details: { reason: "scheduled_flow_pin_mismatch" },
        },
      );
    pinnedRevision = revision;
  }

  return {
    kind: "ready" as const,
    task,
    project,
    flow,
    agentId,
    agentActivity,
    taskAdmission,
    executionPolicy,
    scheduledReservation,
    cronEvidence,
    scheduledRequestSnapshot,
    inheritedEvaluationParticipation,
    evaluationHoldStudyId,
    placementHostId,
    placementPolicy,
    initialPlacementHost,
    hostPreparesWorkspace,
    hostObservation,
    protectedLaunch,
    acceptedIsolation,
    pinnedRevision,
  };
}

export type PreAdoptFlowLaunch = Extract<
  Awaited<ReturnType<typeof resolvePreAdoptFlowLaunch>>,
  { kind: "ready" }
>;

export async function resolvePostAdoptFlowPlan(args: {
  db: RunsDb;
  runId: string;
  input: LaunchRunInput;
  accepted: AcceptedTaskLaunchExecution | null;
  carrier: TasklessAgentFlowCarrierAdmission | null;
  pre: PreAdoptFlowLaunch;
  hadAdoptReverts: boolean;
  tryOncePins: ReadonlyArray<{ packageInstallId: string }>;
}) {
  const { db, runId, input, accepted, carrier, pre, hadAdoptReverts, tryOncePins } = args;
  const {
    task,
    project,
    scheduledRequestSnapshot,
    placementHostId,
    placementPolicy,
    initialPlacementHost,
    hostPreparesWorkspace,
    hostObservation,
    protectedLaunch,
    acceptedIsolation,
  } = pre;
  const localRepoPath = () =>
    requireLocalProjectPath(project.repoPath, "services/runs");

  let flow: Flow = pre.flow;
  let pinnedRevision: FlowRevision | null = pre.pinnedRevision;

  if (hadAdoptReverts) {
    const reloadedFlow = await db
      .select()
      .from(flows)
      .where(eq(flows.id, flow.id));

    if (!reloadedFlow[0]) {
      throw new MaisterError(
        "PRECONDITION",
        `the adopted package version no longer ships flow "${flow.flowRefId}" — choose a different version or flow`,
      );
    }
    flow = reloadedFlow[0];
  }

  if (tryOncePins.length > 0) {
    if (pinnedRevision) {
      throw new MaisterError(
        "CONFLICT",
        "a pinned revision (packagePin / evaluation pin) and a try_once choice cannot target the same launch",
      );
    }
    for (const tryOnce of tryOncePins) {
      const revision = await resolvePinnedFlowRevision(
        db,
        flow,
        tryOnce.packageInstallId,
      );

      if (pinnedRevision) {
        throw new MaisterError(
          "CONFLICT",
          `ambiguous try_once: more than one package ships flow "${flow.flowRefId}"`,
        );
      }
      pinnedRevision = revision;
    }
  }

  const effectiveRevisionId = accepted
    ? accepted.settings.flowRevisionId
    : pinnedRevision
      ? pinnedRevision.id
      : flow.enabledRevisionId
        ? ((await resolveEffectiveFlowRevision(db, flow)) ??
          flow.enabledRevisionId)
        : null;

  const revisionRows = pinnedRevision
    ? [pinnedRevision]
    : effectiveRevisionId
      ? await db
          .select()
          .from(flowRevisions)
          .where(eq(flowRevisions.id, effectiveRevisionId))
      : [];
  const storedRevision = revisionRows[0];
  const revision =
    accepted && storedRevision
      ? { ...storedRevision, installedPath: accepted.flowAssetsPath }
      : storedRevision;

  assertFlowLaunchable(
    flow.flowRefId,
    flow,
    revision ?? null,
    hostPreparesWorkspace ? "selectedHost" : "manager",
  );
  if (!revision) {
    throw new MaisterError(
      "PRECONDITION",
      `flow "${flow.flowRefId}" has no launchable revision`,
    );
  }
  const projectFlowDefaultRunnerId = await requireReadyDeclaredFlowRunner(
    db,
    flow.id,
  );

  const manifest = parseExecutableStoredFlowManifest(revision.manifest, {
    code: "CONFIG",
    surface: "launch-service",
    manifestLabel: `flow revision ${revision.id}`,
    flowRefId: flow.flowRefId,
    revision: revision.resolvedRevision,
  });

  if (!hostPreparesWorkspace)
    await checkFlowRequirements(manifest.requirements, localRepoPath());

  const compiled = compileManifest(manifest);
  const contextDeclarations = Array.from(compiled.nodes.values(), (node) => ({
    stepId: node.id,
    repositories: capabilityBearingSettings(node.nodeType, node.settings)
      ?.context_repos,
  }));

  if (!hostPreparesWorkspace) {
    await assertLocalContextSources(
      db,
      contextDeclarations.flatMap(({ repositories }) => repositories ?? []),
    );
  }
  const flowPublicationGrant =
    accepted?.settings.version === 2
      ? accepted.settings.flowPublicationGrant
      : undefined;
  const autonomousCompletionGrant =
    accepted?.settings.version === 2
      ? accepted.settings.autonomousCompletionGrant
      : undefined;

  if (
    manifest.nodes.some((node) => node.type === "publish") &&
    (flowPublicationGrant?.flowRevisionId !== revision.id ||
      accepted?.intent.principalKind !== "session_user")
  ) {
    throw new MaisterError(
      "PRECONDITION",
      "Flow publication needs a reviewed revision and a session launch grant",
      {
        details: { reason: "flow_publication_grant_required" },
      },
    );
  }

  if (scheduledRequestSnapshot?.requestAtLaunch)
    assertScheduledRequestConsumer(compiled);

  const resultContract = await resolveFlowExportContract({
    flowRefId: flow.flowRefId,
    manifest,
    revision,
  });

  const runtimeRows = await db
    .select()
    .from(platformRuntimeSettings)
    .where(eq(platformRuntimeSettings.id, "singleton"));
  const platformRuntime = runtimeRows[0];

  if (!platformRuntime) {
    throw new MaisterError(
      "EXECUTOR_UNAVAILABLE",
      "platform default ACP runner is not configured",
    );
  }

  const runnerCatalog =
    placementPolicy || initialPlacementHost?.kind === "outbound"
      ? await loadAddressedRunnerCatalog(db)
      : accepted
        ? await loadRunnerCatalog(db)
        : (await db.select().from(platformAcpRunners)).map(runnerCatalogEntry);

  const bindings = await loadFlowRunnerBindings(db, project.id, revision.id);
  const acceptedBoundDefaultSlot =
    accepted &&
    accepted.settings.sessions.length === 1 &&
    BOUND_PACKAGE_SLOT_PATTERN.test(accepted.settings.sessions[0].sessionName) &&
    effectiveOfflineFlowSessionName(
      manifest,
      accepted.settings.resolvedCapabilitySet,
    ) === accepted.settings.sessions[0].sessionName
      ? accepted.settings.sessions[0].sessionName
      : null;
  const acceptedSlotName = (declared: string): string =>
    declared === "default" && acceptedBoundDefaultSlot
      ? acceptedBoundDefaultSlot
      : declared;
  const runnerInspection = inspectFlowRunners({
    manifest,
    bindings: accepted
      ? [
          ...bindings.filter(
            (binding) =>
              !accepted.settings.sessions.some(
                (slot) => slot.sessionName === binding.slotKey,
              ),
          ),
          ...accepted.settings.sessions
            .filter((slot) => slot.sessionName.startsWith("consensus:"))
            .map((slot) => ({
              slotKey: slot.sessionName,
              mappedRunnerId: slot.runnerId,
              status: "Mapped" as const,
            })),
        ]
      : bindings,
    taskRunnerId: task.runnerId,
    launchOverrideRunnerId: accepted ? undefined : input.runnerId,
    sessionRunnerOverrides: accepted
      ? Object.fromEntries([
          ...accepted.settings.sessions.map((slot) => [
            slot.sessionName,
            slot.runnerId,
          ]),
          ...(acceptedBoundDefaultSlot
            ? [["default", accepted.settings.sessions[0].runnerId]]
            : []),
        ])
      : input.sessionRunnerOverrides,
    projectFlow: { defaultRunnerId: projectFlowDefaultRunnerId },
    platformFlow: { defaultRunnerId: revision.defaultRunnerId },
    project: { defaultRunnerId: project.defaultRunnerId },
    platform: { defaultRunnerId: platformRuntime.defaultRunnerId },
    runners: runnerCatalog,
  });

  const hasAcceptedConsensusAgentSlots =
    accepted !== null &&
    accepted.settings.sessions.some(
      (slot) =>
        slot.sessionName.startsWith("consensus:") &&
        !runnerInspection.consensus.some(
          (candidate) => candidate.slotKey === slot.sessionName,
        ),
    );
  const agentRoles =
    hostPreparesWorkspace || hasAcceptedConsensusAgentSlots
      ? await resolveConsensusAgentSlots(
          db,
          manifest,
          project.id,
          carrier ? null : task.id,
          runnerCatalog,
        )
      : [];
  const consensusRoles = [...runnerInspection.consensus, ...agentRoles];

  if (accepted) {
    const actualSlots = [
      ...runnerInspection.sessions.map((slot) => ({
        name: acceptedSlotName(slot.sessionName),
        slot,
      })),
      ...consensusRoles.map((slot) => ({
        name: slot.slotKey,
        slot,
      })),
    ];

    if (
      actualSlots.length !== accepted.settings.sessions.length ||
      actualSlots.some(({ name, slot }) => {
        const expected = accepted.settings.sessions.find(
          (item) => item.sessionName === name,
        );

        return (
          slot.status !== "resolved" ||
          !expected ||
          !expected.runnerResolutionTier ||
          expected.runnerId !== slot.resolution.runnerId ||
          expected.runnerConfigDigest !==
            retryDigest(slot.resolution.runnerSnapshot)
        );
      })
    )
      throw new MaisterError(
        "CONFLICT",
        "The accepted runner resolution can no longer be honored",
        { details: { reason: "launch_runner_changed" } },
      );
  }
  const primarySessionName = runnerInspection.primarySessionName;
  const sessionResolutions = runnerInspection.sessions.map((session) => {
    if (session.status === "unresolved") {
      throw runnerAdmissionError({
        taskId: task.id,
        projectId: project.id,
        slotKey: session.slotKey,
        label: session.label,
        error: session.error,
      });
    }

    if (!accepted) return session.resolution;
    const frozen = accepted.settings.sessions.find(
      (slot) => slot.sessionName === acceptedSlotName(session.sessionName),
    );

    if (!frozen?.runnerResolutionTier)
      throw new MaisterError(
        "PRECONDITION",
        "Accepted runner provenance requires compatibility review",
        { details: { reason: "launch_runner_snapshot_incomplete" } },
      );

    return {
      ...session.resolution,
      runnerResolutionTier: frozen.runnerResolutionTier,
    };
  });

  const runnerResolutionWarnings: RunnerResolutionWarningRecord[] =
    sessionResolutions.flatMap((session) =>
      session.resolutionWarning
        ? [
            {
              sessionName: session.sessionName,
              warning: session.resolutionWarning,
            },
          ]
        : [],
    );

  for (const { sessionName, warning } of runnerResolutionWarnings) {
    log.warn(
      {
        runId,
        taskId: task.id,
        projectId: project.id,
        sessionName,
        slotKey: warning.slotKey,
        requested: warning.requested,
        launched: warning.launched,
      },
      "runner slot resolved with soft intent mismatch",
    );
  }

  const runnerResolution =
    sessionResolutions.find(
      (session) => session.sessionName === primarySessionName,
    ) ?? sessionResolutions[0];
  const capabilityAgent = runnerResolution.capabilityAgent as CapabilityAgent;

  for (const role of runnerInspection.consensus) {
    if (role.status === "unresolved") {
      throw runnerAdmissionError({
        taskId: task.id,
        projectId: project.id,
        slotKey: role.slotKey,
        label: role.label,
        error: role.error,
      });
    }

    log.debug(
      {
        taskId: task.id,
        slotKey: role.slotKey,
        runnerId: role.resolution.runnerId,
      },
      "consensus runner admitted",
    );
    if (role.resolution.resolutionWarning) {
      log.warn(
        { taskId: task.id, ...role.resolution.resolutionWarning },
        "consensus runner resolved with soft intent mismatch",
      );
    }
  }

  const roles = [
    ...sessionResolutions,
    ...consensusRoles.flatMap((slot) =>
      slot.status === "resolved"
        ? [{ ...slot.resolution, sessionName: slot.slotKey }]
        : [],
    ),
  ];
  const runnerIds = roles.map(({ runnerId }) => runnerId);
  if (!acceptedIsolation) {
    await assertLaunchIsolationBeforePreparation(db, {
      projectId: project.id,
      runnerIds,
      allowOptionalCapture: !accepted,
    });
  }
  if (protectedLaunch) {
    let approvedHttpMcpRefs: ReadonlySet<string> | undefined;

    const hasManifestMcps =
      Boolean(manifest.mcps?.length) ||
      manifest.nodes.some((node) => {
        const settings = node.settings;
        return (
          settings !== null &&
          settings !== undefined &&
          typeof settings === "object" &&
          "mcps" in settings &&
          (settings as { mcps?: unknown }).mcps !== undefined
        );
      });
    if (hasManifestMcps) {
      const { resolveProjectApprovedHttpMcps } = await import(
        "@/lib/execution-isolation/project-facade"
      );
      const httpMcpCheck = await resolveProjectApprovedHttpMcps(
        db,
        project.id,
        manifest,
        null,
      );

      if (httpMcpCheck.ok) {
        approvedHttpMcpRefs = new Set(
          httpMcpCheck.httpMcps.map((entry) => entry.refId),
        );
      }
    }
    const companion = flowCompanionRefusal(
      manifest,
      false,
      acceptedIsolation?.workspace,
      approvedHttpMcpRefs ? { approvedHttpMcpRefs } : undefined,
    );
    if (companion) refuseUnqualifiedCompanion(companion);
  }
  const workspaceDemand = {
    flowRevisionId: revision.id,
    ...(acceptedIsolation !== undefined ? { isolation: acceptedIsolation } : {}),
    sessionRunners: Object.fromEntries(
      roles.map(({ sessionName, runnerId }) => [sessionName, runnerId]),
    ),
    runnerConfigs: Object.fromEntries(
      roles.map(({ runnerId, runnerSnapshot }) => [
        runnerId,
        retryDigest(runnerSnapshot),
      ]),
    ),
  };
  const interactivePlacement = placementPolicy
    ? await prepareInteractiveProjectPlacement(
        db,
        project,
        runnerIds,
        placementPolicy,
        workspaceDemand,
      )
    : null;
  const selectedHostId = interactivePlacement?.hostId ?? placementHostId;
  const placementHost: ExecutionHost | null = selectedHostId
    ? await hostForSelection(db, selectedHostId, hostObservation)
    : initialPlacementHost;

  if (!placementHost)
    throw new MaisterError(
      "EXECUTOR_UNAVAILABLE",
      "No supervisor can start this project Flow",
    );
  const placementTransport = transportForExecutionHost(placementHost);
  const executionDataPlaneMode = executionDataPlaneModeForHost(placementHost);

  try {
    if (protectedLaunch) {
      await requireProtectedRunnerReadiness(db, placementHost, { runnerIds, isolation: acceptedIsolation });
    } else if (!selectedHostId) await localHost({ db });
  } catch (err) {
    log.warn(
      {
        taskId: task.id,
        projectId: project.id,
        runnerId: runnerResolution.runnerId,
        runnerResolutionTier: runnerResolution.runnerResolutionTier,
        reason: isMaisterError(err) ? err.details?.reason : undefined,
        message: err instanceof Error ? err.message : String(err),
      },
      "POST /api/runs supervisor readiness unavailable",
    );
    throw err;
  }

  await enforceFlowCapabilityAndMcpGates({
    db,
    project,
    task,
    flow,
    manifest,
    compiled,
    capabilityAgent,
    runnerResolution,
    placementHost,
    protectedLaunch,
    platformRunnerCount: runnerCatalog.length,
  });

  return {
    flow,
    revision,
    manifest,
    compiled,
    contextDeclarations,
    flowPublicationGrant,
    autonomousCompletionGrant,
    resultContract,
    sessionResolutions,
    runnerResolutionWarnings,
    runnerResolution,
    capabilityAgent,
    roles,
    runnerIds,
    workspaceDemand,
    interactivePlacement,
    placementHost,
    placementTransport,
    executionDataPlaneMode,
  };
}

async function enforceFlowCapabilityAndMcpGates(args: {
  db: RunsDb;
  project: Project;
  task: Task;
  flow: Flow;
  manifest: ReturnType<typeof parseExecutableStoredFlowManifest>;
  compiled: ReturnType<typeof compileManifest>;
  capabilityAgent: CapabilityAgent;
  runnerResolution: {
    runnerId: string;
    runnerResolutionTier: string;
    runnerSnapshot: { permissionPolicy: string };
  };
  placementHost: ExecutionHost;
  protectedLaunch: boolean;
  platformRunnerCount: number;
}): Promise<void> {
  const {
    db,
    project,
    task,
    flow,
    manifest,
    compiled,
    capabilityAgent,
    runnerResolution,
    placementHost,
    platformRunnerCount,
  } = args;

  const projectRoleRows = await db
    .select({ ref: projectFlowRoles.roleRef })
    .from(projectFlowRoles)
    .where(
      and(
        eq(projectFlowRoles.projectId, project.id),
        isNull(projectFlowRoles.archivedAt),
      ),
    );
  const activeFlowRoleRefs = new Set<string>(
    projectRoleRows.map((r) => r.ref),
  );
  const skippedFlowRoleValidation = activeFlowRoleRefs.size === 0;

  assertCompiledFlowRolesLaunchable({
    compiled,
    activeRoleRefs: activeFlowRoleRefs,
    flowRefId: flow.flowRefId,
    projectSlug: project.slug,
  });

  const capRecordRows: CapabilityRefRecord[] = await db
    .select({
      capabilityRefId: capabilityRecords.capabilityRefId,
      kind: capabilityRecords.kind,
      source: capabilityRecords.source,
    })
    .from(capabilityRecords)
    .where(
      and(
        eq(capabilityRecords.projectId, project.id),
        isNull(capabilityRecords.disabledAt),
      ),
    );
  const capabilityRefIds = capabilityRefIdSetsFromRecords(capRecordRows);

  let configuredNodes = 0;
  const requiredMcpRefs = new Set<string>();

  for (const node of compiled.nodes.values()) {
    if (
      node.nodeType !== "ai_coding" &&
      node.nodeType !== "judge" &&
      node.nodeType !== "orchestrator"
    ) {
      continue;
    }
    configuredNodes += 1;

    const settings = capabilityBearingSettings(node.nodeType, node.settings);

    for (const ref of normalizeNodeMcps(settings?.mcps).required) {
      requiredMcpRefs.add(ref);
    }

    const unknownCapability = firstUnknownCapabilityRef(
      node.nodeType,
      settings,
      capabilityRefIds,
    );

    if (unknownCapability !== null) {
      throw new MaisterError(
        "CONFIG",
        `node "${node.id}" unknown ${unknownCapability.kind} capability ref "${unknownCapability.ref}" not registered for project ${project.slug}`,
      );
    }

    assertNodeLaunchable(
      { id: node.id, nodeType: node.nodeType, settings },
      capabilityAgent,
    );
    await assertEnforcementEvidence({
      settings,
      agent: capabilityAgent,
      permissionPolicy: runnerResolution.runnerSnapshot.permissionPolicy,
      checkDiagnostics: () => {
        if (args.protectedLaunch) refuseUnqualifiedCompanion("runner_smoke");

        return transportForExecutionHost(placementHost).diagnostics({ refresh: true });
      },
    });
  }

  const unknownPackageMcp = firstUnknownPackageMcpRef(
    manifest.mcps,
    capabilityRefIds.mcp,
  );

  if (unknownPackageMcp !== null) {
    throw new MaisterError(
      "CONFIG",
      `flow "${flow.flowRefId}" declares unknown required mcp capability ref "${unknownPackageMcp}" not registered for project ${project.slug}`,
    );
  }

  for (const ref of manifest.mcps ?? []) {
    requiredMcpRefs.add(ref);
  }

  const mcpBindings = await loadProjectMcpBindings(project.id, db);

  if (requiredMcpRefs.size > 0) {
    const disconnectedRequired = [...requiredMcpRefs].find((ref) =>
      mcpBindings.some((b) => b.refId === ref && !b.enabled),
    );

    if (disconnectedRequired) {
      throw new MaisterError(
        "CONFIG",
        `required mcp "${disconnectedRequired}" is disconnected for project ${project.slug} — reconnect it in Project → MCPs`,
      );
    }

    const mcpAgentRows = await db
      .select({
        capabilityRefId: capabilityRecords.capabilityRefId,
        source: capabilityRecords.source,
        agents: capabilityRecords.agents,
        material: capabilityRecords.material,
      })
      .from(capabilityRecords)
      .where(
        and(
          eq(capabilityRecords.projectId, project.id),
          eq(capabilityRecords.kind, "mcp"),
          isNull(capabilityRecords.disabledAt),
        ),
      );

    const unsupportedMcp = firstAgentUnsupportedRequiredMcp(
      [...requiredMcpRefs],
      mcpAgentRows,
      capabilityAgent,
      mcpBindings,
    );

    if (unsupportedMcp !== null) {
      throw new MaisterError(
        "EXECUTOR_UNAVAILABLE",
        unsupportedMcp.reason === "unsupported-transport"
          ? `required mcp "${unsupportedMcp.refId}" uses transport ${unsupportedMcp.transport}, which executor agent ${capabilityAgent} cannot use, in project ${project.slug} — change its transport or bind another server in Project → MCPs`
          : `required mcp "${unsupportedMcp.refId}" cannot materialize for executor agent ${capabilityAgent} in project ${project.slug} — bind or configure it in Project → MCPs`,
      );
    }
  }

  log.info(
    {
      taskId: task.id,
      flowRefId: flow.flowRefId,
      runnerId: runnerResolution.runnerId,
      runnerResolutionTier: runnerResolution.runnerResolutionTier,
      capabilityAgent,
      capabilityNodes: configuredNodes,
      platformRunners: platformRunnerCount,
      projectFlowRoles: activeFlowRoleRefs.size,
      skippedFlowRoleValidation,
    },
    skippedFlowRoleValidation
      ? "[FIX:M13] POST /api/runs settings-enforcement gate passed with empty Flow role registry"
      : "POST /api/runs settings-enforcement gate passed",
  );
}

export type ResolvedFlowPlan = Awaited<
  ReturnType<typeof resolvePostAdoptFlowPlan>
>;
