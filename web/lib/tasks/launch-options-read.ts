import "server-only";

import type { PackageDeliveryCapture } from "@/lib/capabilities/capture-package-delivery";
import type { Db } from "@/lib/execution-host/db";
import type {
  ProjectDeliveryPolicyRestrictions,
  StoredDeliveryPolicy,
} from "@/lib/runs/delivery-policy";
import type { ExecutionPolicy } from "@/lib/runs/execution-policy";
import type {
  LaunchSelection,
  LaunchViewer,
} from "@/lib/tasks/launch-options-flows";

import { and, eq, getTableColumns, isNull } from "drizzle-orm";
import pino from "pino";

import { supportsAssignedSessionResume } from "@/lib/acp-runners/adapter-support";
import {
  projectRolesForActions,
  requireProjectActionForUser,
} from "@/lib/authz";
import { preparePackageDeliveryCapture } from "@/lib/capabilities/capture-package-delivery";
import { getDb } from "@/lib/db/client";
import { platformRuntimeSettings, projects, tasks } from "@/lib/db/schema";
import { isMaisterError, MaisterError } from "@/lib/errors";
import { flowPlacement } from "@/lib/execution-host/project-placement";
import {
  previewDirectHostIds,
  previewDirectLaunchChoices,
  resolveTaskLaunchPlacement,
} from "@/lib/execution-host/project-preference";
import { resolveProjectApprovedHttpMcps } from "@/lib/execution-isolation/flow-authority";
import { activeTaskLaunches } from "@/lib/queries/task-launch-status";
import {
  resolveDeliveryPolicy,
  supportsDirectAgentAutomaticDelivery,
} from "@/lib/runs/delivery-policy";
import { resolveExecutionPolicy } from "@/lib/runs/execution-policy";
import {
  classifyForceRelaunchLaunchability,
  classifyManualTaskLaunchability,
  getLatestPrimaryRun,
} from "@/lib/runs/launchability";
import {
  getOpenRelationBlockers,
  visibleRelationProject,
} from "@/lib/social/relations";
import { countOpenBlockingClarifications } from "@/lib/tasks/clarification-gate";
import { isNonCodeReportRunEvidence } from "@/lib/tasks/completion-evidence";
import {
  evaluateAttachmentTaskEligibility,
  evaluateProjectAttachmentsTaskEligibility,
} from "@/lib/tasks/execution-target";
import { resolveAgentTaskLaunchSettings } from "@/lib/tasks/launch-agent-resolution";
import { requiresVersionedTaskLaunchPlacement } from "@/lib/tasks/launch-intent";
import {
  flowIsolationPreviewSlots,
  previewTaskIsolation,
} from "@/lib/tasks/launch-isolation";
import { finalizeLaunchOptions } from "@/lib/tasks/launch-options-finalize";
import {
  assignedPreviewRefusal,
  inspectLaunchFlowsAndRunners,
} from "@/lib/tasks/launch-options-flows";
import {
  explicitLaunchPlacement,
  resolvePolicy,
} from "@/lib/tasks/launch-placement-policy";
import { taskLaunchPreviewState } from "@/lib/tasks/launch-preview";
import {
  draftLaunchSettingsMetadataToken,
  launchRefusal,
  prepareTaskLaunchPreviewPackageDelivery,
  taskLaunchPolicyRawMetadataToken,
  taskLaunchSettingsMetadataToken,
} from "@/lib/tasks/launch-resolution";
import { resolveAssignedTaskLaunchSelection } from "@/lib/tasks/launch-target-assignment";
import { projectEnrolledLaunchChoices } from "@/lib/tasks/launch-v2";
import { automaticArmStateSql } from "@/lib/tasks/qualification-predicates";
import { resolveAllowAgentAutoLaunch } from "@/lib/tasks/queue-settings";
import { classifyTaskLaunchStatus } from "@/lib/tasks/task-next-action";

const log = pino({
  name: "api-runs-launch-options",
  level: process.env.LOG_LEVEL ?? "info",
});

export async function requirePreviewAuthority(
  db: Db,
  userId: string,
  projectId: string,
  selection: LaunchSelection,
) {
  try {
    return await requireProjectActionForUser(
      userId,
      projectId,
      selection.flowRunnerDraft?.slots ? "editSettings" : "launchRun",
      db,
    );
  } catch (error) {
    if (isMaisterError(error) && error.code === "UNAUTHORIZED") {
      throw launchRefusal("launch_not_found", "PRECONDITION");
    }
    throw error;
  }
}

export async function loadLaunchOptions(
  user: LaunchViewer,
  selection: LaunchSelection,
) {
  const db = getDb();
  const [target] = await db
    .select({ projectId: tasks.projectId })
    .from(tasks)
    .innerJoin(projects, eq(tasks.projectId, projects.id))
    .where(and(eq(tasks.id, selection.taskId), isNull(projects.archivedAt)));

  if (!target) throw launchRefusal("launch_not_found", "PRECONDITION");
  await requirePreviewAuthority(db, user.id, target.projectId, selection);

  // Bound agent pins require FOR SHARE. Capture them before the read-only
  // snapshot, then recheck the project grant and SQL fingerprint inside it.
  const packageDelivery = preparePackageDeliveryCapture();

  if (!selection.editorTarget) {
    await prepareTaskLaunchPreviewPackageDelivery(
      db,
      target.projectId,
      selection,
      packageDelivery.prepare,
    );
  }
  const snapshot = await db.transaction(
    (tx) =>
      readLaunchOptions(tx, user, selection, packageDelivery.recheckPreview),
    { isolationLevel: "repeatable read", accessMode: "read only" },
  );

  return finalizeLaunchOptions(db, snapshot, {
    userId: user.id,
    taskId: selection.taskId,
  });
}

export async function readLaunchOptions(
  client: Db,
  user: LaunchViewer,
  selection: LaunchSelection,
  previewPackageDelivery: PackageDeliveryCapture,
) {
  const db = client;
  const taskRows = await db
    .select({
      ...getTableColumns(tasks),
      automaticArmState: automaticArmStateSql(),
    })
    .from(tasks)
    .where(eq(tasks.id, selection.taskId));
  const savedTask = taskRows[0];

  if (!savedTask) {
    throw launchRefusal("launch_not_found", "PRECONDITION");
  }

  // The editor owns explicit task values. Resolve what an empty field would
  // inherit from the draft target, without issuing an admission token for it.
  const { editorTarget } = selection;
  const task = editorTarget
    ? {
        ...savedTask,
        flowId: editorTarget.startsWith("flow:") ? editorTarget.slice(5) : null,
        assignedAgentLinkId: editorTarget.startsWith("agent:")
          ? editorTarget.slice(6)
          : null,
        runnerId: null,
        baseBranch: null,
        targetBranch: null,
        promotionMode: null,
        executionPolicy: null,
      }
    : savedTask;

  const projectRows = await db
    .select()
    .from(projects)
    .where(eq(projects.id, task.projectId));
  const project = projectRows[0];

  if (!project || project.archivedAt) {
    throw launchRefusal("launch_not_found", "PRECONDITION");
  }

  const authorization = await requirePreviewAuthority(
    client,
    user.id,
    project.id,
    selection,
  );
  const { hosts: enrolledChoices, nextCursor: enrolledChoicesCursor } =
    await projectEnrolledLaunchChoices(client, project, user.id);
  const [platformRuntime] = await client
    .select()
    .from(platformRuntimeSettings)
    .where(eq(platformRuntimeSettings.id, "singleton"));
  const requiresPlacement =
    selection.placement !== undefined ||
    (await requiresVersionedTaskLaunchPlacement(
      client,
      project,
      selection.executionHostId,
    ));
  const direct = requiresPlacement
    ? null
    : await resolveTaskLaunchPlacement(
        client,
        project,
        selection.executionHostId,
      );
  const executionHostOptions = requiresPlacement
    ? await previewDirectLaunchChoices(client, project)
    : direct?.hostOptions;
  // A local project without an addressed supervisor can still admit optional
  // work via V1. Its token must include the same capture as the V1 writer.
  const captureEnabled =
    platformRuntime !== undefined &&
    platformRuntime.isolationAdmissionState !== "prepare";
  const versioned = requiresPlacement || (captureEnabled && direct !== null);
  const placement = versioned ? null : direct;
  const localCapture = captureEnabled && !versioned && !editorTarget;

  if (selection.branchCursor !== undefined && !placement && !versioned) {
    throw new MaisterError(
      "CONFIG",
      "A branch cursor requires an addressed supervisor",
    );
  }
  const canConfigureRunnerBindings = projectRolesForActions([
    "editSettings",
  ]).includes(authorization.role);
  const canManagePackages = projectRolesForActions([
    "manageLocalPackages",
  ]).includes(authorization.role);
  const canCutPackages =
    canManagePackages && (user.role === "member" || user.role === "admin");

  // M34 (ADR-089): a flowless simple-intent task still gets options — the
  // popover doubles as the "set up & launch" dialog (the flow pick PATCHes
  // the task before the run POST). The same response shape is useful for an
  // already-selected flow that cannot launch anymore: users can still change
  // the saved Flow/runner defaults instead of getting a dead dialog.
  const selectedFlowId =
    selection.flowId ?? (task.assignedAgentLinkId ? null : task.flowId);
  const assignedAgentActive = Boolean(
    task.assignedAgentLinkId && !selection.flowId,
  );
  const selectedRunnerId =
    selection.flowRunnerDraft?.primaryRunnerId ??
    selection.runnerId ??
    (assignedAgentActive ? null : task.runnerId);
  // Advisory reads share the repeatable-read snapshot, including the nested
  // single-target and isolation checks. Admission keeps its locking resolver.
  const placementPreview = {
    placementPolicy: explicitLaunchPlacement(selection),
    directHostIds: previewDirectHostIds,
  };
  const attachmentEligibilityMap =
    await evaluateProjectAttachmentsTaskEligibility(
      project.id,
      client,
      placementPreview,
    );

  if (
    editorTarget &&
    task.assignedAgentLinkId &&
    task.assignedAgentLinkId !== savedTask.assignedAgentLinkId
  ) {
    const candidate = attachmentEligibilityMap.get(task.assignedAgentLinkId);

    if (!candidate || candidate.taskParticipation === "off") {
      throw launchRefusal("launch_not_found", "PRECONDITION");
    }
  }
  const taskAgents = [...attachmentEligibilityMap.values()]
    .filter((entry) => entry.taskParticipation !== "off")
    .map((entry) => ({
      linkId: entry.linkId,
      agentId: entry.agentId,
      name: entry.name,
      description: entry.description,
      packageName: entry.packageName,
      packageVersionLabel: entry.packageVersionLabel,
      routeWhen: entry.routeWhen,
      routeWhenSource: entry.routeWhenSource,
      taskParticipation: entry.taskParticipation,
      linkRevision: entry.linkRevision,
      eligible: entry.eligible,
      blockers: entry.blockers,
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
  const assignedAgentEval =
    assignedAgentActive && task.assignedAgentLinkId
      ? selection.runnerId
        ? await evaluateAttachmentTaskEligibility(client, {
            projectId: project.id,
            linkId: task.assignedAgentLinkId,
            requireOptIn: true,
            ...placementPreview,
            runnerOverrideId: selection.runnerId,
          })
        : (attachmentEligibilityMap.get(task.assignedAgentLinkId) ??
          (await evaluateAttachmentTaskEligibility(client, {
            projectId: project.id,
            linkId: task.assignedAgentLinkId,
            requireOptIn: true,
            ...placementPreview,
          })))
      : null;
  const assignedAgent = assignedAgentEval
    ? {
        linkId: assignedAgentEval.linkId,
        agentId: assignedAgentEval.agentId,
        name: assignedAgentEval.name || assignedAgentEval.agentId,
        description: assignedAgentEval.description,
        packageName: assignedAgentEval.packageName,
        packageVersionLabel: assignedAgentEval.packageVersionLabel,
        routeWhen: assignedAgentEval.routeWhen,
        routeWhenSource: assignedAgentEval.routeWhenSource,
        taskParticipation: assignedAgentEval.taskParticipation,
        linkRevision: assignedAgentEval.linkRevision,
        eligible: assignedAgentEval.eligible,
        blockers: assignedAgentEval.blockers,
        runnerId: assignedAgentEval.runnerId,
        workspace: assignedAgentEval.workspace ?? "worktree",
        deliveryObligation: assignedAgentEval.deliveryObligation ?? null,
        continuationSupport: "supported" as const,
      }
    : null;

  const {
    flow,
    revision,
    flowIssue,
    flowIssueReason,
    compatibleManifest,
    draft,
    runnerCatalog,
    runnerInspection,
    sessionResolutions,
    defaultResolution,
    runnerSlots,
    consensusRunnerSlots,
    runnerIssue,
    enforcementRefusal,
    enforcementIssue,
    safeRunners,
    projectFlows,
  } = await inspectLaunchFlowsAndRunners({
    client,
    project,
    task,
    savedTaskFlowId: savedTask.flowId,
    selection,
    selectedFlowId,
    selectedRunnerId,
    assignedAgent,
    platformRuntime,
    versioned,
  });

  const latestFlowRun = await getLatestPrimaryRun(task.id, db);
  const blockers = await getOpenRelationBlockers(
    [task.id],
    client,
    visibleRelationProject(project.id, user.id),
  );
  const relationGate = { relationBlocked: blockers.has(task.id) };
  const openBlocking = await countOpenBlockingClarifications(task.id, db);
  const launchabilityTask = {
    status: task.status ?? "Backlog",
    triageStatus: (task.triageStatus as "triaged" | "flagged" | null) ?? null,
    triageFlagOrigin: task.triageFlagOrigin,
    queuePaused: task.queuePaused,
  };
  const manualLaunchability = classifyManualTaskLaunchability(
    launchabilityTask,
    latestFlowRun,
    relationGate,
    { openBlocking },
  );
  // ADR-119: the FORCE-relaunch verdict over the same in-memory data — feeds
  // the runs-history "Run again" button. Run status is not consulted; only the
  // task gates flagged/blocked refuse. Additive — existing callers ignore it.
  const relaunchLaunchability = classifyForceRelaunchLaunchability(
    launchabilityTask,
    latestFlowRun,
    relationGate,
    { openBlocking },
  );
  // M34 (ADR-089): flow setup issues layer over an otherwise-launchable task.
  // Run-state/relation blockers keep their precedence; users can still load
  // the options response and edit away from a stale/broken flow.
  const launchability =
    manualLaunchability === "launchable"
      ? (flowIssue ?? runnerIssue ?? enforcementIssue ?? "launchable")
      : manualLaunchability;
  // ADR-119: the force verdict layers the SAME flow-setup issues as the manual
  // launchability (a flow disabled/dropped after the task's first run), so the
  // runs-history button disables up-front with the flow reason instead of
  // failing the launch after submit. Task gates (flagged/blocked) keep
  // precedence; run status is still never consulted.
  const relaunchReason =
    relaunchLaunchability === "launchable"
      ? (flowIssue ?? runnerIssue ?? enforcementIssue ?? "launchable")
      : relaunchLaunchability;
  const projectPolicy = resolveDeliveryPolicy({
    projectDefault:
      project.deliveryPolicyDefault as StoredDeliveryPolicy | null,
    projectPromotionMode: project.promotionMode,
    projectMainBranch: project.mainBranch ?? "main",
  });
  // M34 (ADR-089): the triage verdict pre-fills the dialog — runner rides
  // the launchOverride tier, target branch + promotion mode shape the
  // delivery-policy default. Nothing applies without the user's confirm.
  // Use admission's resolved attachment defaults. A disabled target stays
  // editable, but cannot mint a launch token until eligibility is restored.
  const assignedPreview = assignedAgent?.eligible
    ? await resolveAgentTaskLaunchSettings(
        client,
        task,
        project,
        (
          await resolveAssignedTaskLaunchSelection(
            client,
            task,
            selection,
            placementPreview,
          )
        ).effectiveSelection,
        { assignedPrimary: true },
      ).then(
        (settings) => ({ settings, refusal: null }),
        (error: unknown) => ({
          settings: null,
          refusal: assignedPreviewRefusal(error, task),
        }),
      )
    : null;
  const assignedSettings = assignedPreview?.settings ?? null;
  const targetUnavailable = assignedAgent !== null && assignedSettings === null;

  if (assignedAgent?.eligible === false) {
    log.warn(
      {
        projectId: project.id,
        taskId: task.id,
        blockers: assignedAgent?.blockers,
      },
      "returning edit options for an ineligible attachment",
    );
  }
  const defaultBaseBranch =
    assignedSettings?.baseBranch ??
    (task.baseBranch as string | null) ??
    project.mainBranch ??
    "main";
  const defaultTargetBranch =
    assignedSettings?.targetBranch ??
    (task.targetBranch as string | null) ??
    defaultBaseBranch;
  const baseDeliveryPolicyDefault = {
    ...projectPolicy,
    ...(task.promotionMode
      ? {
          strategy:
            task.promotionMode === "pull_request"
              ? ("pull_request" as const)
              : ("merge" as const),
        }
      : {}),
    targetBranch: defaultTargetBranch,
  };
  const deliveryPolicyDefault = assignedSettings
    ? {
        strategy: assignedSettings.deliveryPolicy.strategy,
        push: assignedSettings.deliveryPolicy.push,
        trigger: assignedSettings.deliveryPolicy.trigger,
        targetBranch: assignedSettings.targetBranch,
      }
    : baseDeliveryPolicyDefault;
  // Resolved execution-control default for the dialog (no launch override at
  // options time). Preset + per-axis option enums are client-side constants
  // the launch UI imports directly from @/lib/runs/execution-policy.
  const executionPolicyDefault =
    assignedSettings?.executionPolicy ??
    resolveExecutionPolicy({
      taskDefault: (task.executionPolicy as ExecutionPolicy | null) ?? null,
      projectDefault:
        (project.executionPolicyDefault as ExecutionPolicy | null) ?? null,
    });

  // M39 Stream B (ADR-107): the project's attached centralized packages that
  // have a newer cut and/or uncut Studio edits — the launch dialog's
  // keep/adopt/cut_and_adopt choices. Empty for projects with no such packages
  // (no git calls), so this is free for the common case.
  const metadataToken =
    editorTarget || targetUnavailable
      ? null
      : (assignedSettings?.resolutionToken ??
        (await taskLaunchSettingsMetadataToken(
          client,
          task.id,
          selection,
          previewPackageDelivery,
        )));
  const previewFence = {
    metadataToken:
      metadataToken && draft && runnerInspection
        ? draftLaunchSettingsMetadataToken(
            metadataToken,
            draft,
            runnerInspection,
          )
        : metadataToken,
    revision: revision
      ? {
          id: revision.id,
          manifestDigest: revision.manifestDigest,
          installedPath: revision.installedPath,
        }
      : null,
  };
  const launchPreview = await taskLaunchPreviewState(
    client,
    task.id,
    "primary",
  );
  const activeIntent = (await activeTaskLaunches(client, [task.id])).get(
    task.id,
  );
  const approvedHttpMcpRefs =
    !versioned && !captureEnabled && compatibleManifest
      ? await (async () => {
          const check = await resolveProjectApprovedHttpMcps(
            client,
            project.id,
            compatibleManifest,
            null,
          );

          return check.ok
            ? new Set(check.httpMcps.map((entry) => entry.refId))
            : undefined;
        })()
      : undefined;
  const isolation =
    !targetUnavailable && !versioned && !captureEnabled
      ? await previewTaskIsolation(client, {
          directHostIds: previewDirectHostIds,
          projectId: project.id,
          flowRevisionId: revision?.id,
          slots:
            compatibleManifest && runnerInspection
              ? flowIsolationPreviewSlots(
                  compatibleManifest,
                  runnerInspection,
                  {
                    ...(approvedHttpMcpRefs ? { approvedHttpMcpRefs } : {}),
                  },
                )
              : [
                  {
                    slotKey: "default",
                    runner:
                      runnerCatalog.find(
                        ({ id }) => id === defaultResolution.runnerId,
                      ) ?? null,
                    workspace: assignedSettings?.workspace ?? "worktree",
                  },
                ],
          placement: placement
            ? {
                kind: "pinned",
                executionHostId: placement.selection.effectiveExecutionHostId,
              }
            : null,
        })
      : undefined;
  const assignedAgentContinuationSupport: "supported" | "resume_unsupported" =
    supportsAssignedSessionResume(
      assignedSettings?.sessions[0]?.runnerSnapshot.adapter,
    )
      ? "supported"
      : "resume_unsupported";
  const options = {
    ...launchPreview,
    ...(executionHostOptions ? { executionHostOptions } : {}),
    // A different approved host can make an ineligible default launchable.
    // Keep the first page with its cursor even when there is no settings token.
    ...(versioned || enrolledChoices.length ? { enrolledChoices } : {}),
    ...(isolation ? { isolation } : {}),
    ...(enrolledChoicesCursor ? { enrolledChoicesCursor } : {}),
    enforcementRefusal,
    runnerSlots,
    consensusRunnerSlots,
    selectedFlowRevisionId: revision?.id ?? null,
    flowPublicationRequired:
      compatibleManifest?.nodes.some((node) => node.type === "publish") ??
      false,
    autonomousCompletionAvailable: Boolean(
      compatibleManifest?.autonomous_completion &&
      project.autonomousCompletion?.enabled === true &&
      platformRuntime?.autonomousCompletionEnabled === true &&
      revision?.id === flow?.enabledRevisionId,
    ),
    enabledFlowRevisionId: flow?.enabledRevisionId ?? null,
    primarySessionName: runnerInspection?.primarySessionName ?? "default",
    canConfigureRunnerBindings,
    canManagePackages,
    canCutPackages,
    runners: flowIssue === "incompatible" ? [] : safeRunners,
    selectedProjectRunnerIds: versioned
      ? [
          ...new Set(
            [
              defaultResolution.runnerId,
              ...sessionResolutions.map(({ runnerId }) => runnerId),
              ...(runnerInspection?.consensus.flatMap((slot) =>
                slot.status === "resolved" ? [slot.resolution.runnerId] : [],
              ) ?? []),
            ].filter((value): value is string => typeof value === "string"),
          ),
        ]
      : [],
    // M42 (ADR-114): one entry per logical session of the selected flow, each
    // with its resolved runner; empty for a single-session flow (the single
    // `selectedRunnerId` selector covers it). `overridable` advertises the
    // ephemeral per-run override offered at the Launch dialog.
    sessions:
      sessionResolutions.length > 1
        ? sessionResolutions.map((session) => ({
            sessionName: session.sessionName,
            runnerId: session.runnerId,
            label: session.sessionName,
            overridable: true,
            warning: session.warning,
          }))
        : [],
    task: {
      id: task.id,
      projectId: project.id,
      projectSlug: project.slug,
      number: task.number,
      status: task.status ?? "Backlog",
      flowId: savedTask.flowId,
      assignedAgentLinkId: savedTask.assignedAgentLinkId ?? null,
      targetRevision: task.targetRevision ?? 1,
      revision: task.revision,
    },
    ...(assignedAgent
      ? {
          assignedAgent: {
            ...assignedAgent,
            automaticDeliverySupported:
              assignedAgent.workspace === "worktree" &&
              supportsDirectAgentAutomaticDelivery(project.sourceKind),
            targetBranchOrigin:
              assignedSettings?.deliveryPolicy.targetBranchOrigin,
            baseBranchFixed: Boolean(assignedSettings?.agentSnapshot.workspaceRef),
            baseOverrideOrigin: assignedSettings
              ? assignedAgentEval?.baseOverrideOrigin
              : undefined,
            continuationSupport: assignedAgentContinuationSupport,
          },
        }
      : {}),
    taskAgents,
    launchability: {
      launchable:
        launchability === "launchable" &&
        flowIssue === null &&
        !targetUnavailable,
      reason:
        launchability === "launchable"
          ? (assignedPreview?.refusal ?? launchability)
          : launchability,
      incompatibilityReason: flowIssueReason,
      blockers: (blockers.get(task.id) ?? []).map(
        (blocker: { key: string; number: number }) => ({
          kind: "relation",
          label: `${blocker.key}-${blocker.number}`,
        }),
      ),
    },
    // ADR-119: additive force-relaunch verdict. Run status is never consulted
    // (a busy run stays launchable); the TASK gates flagged/blocked AND the
    // flow-setup issues (layered like `launchability`) are the only refusals.
    // The runs-history button reads this; the header button keeps
    // `launchability`.
    relaunch: assignedAgent
      ? {
          launchable: false,
          reason: "concurrent_primary_agent_forbidden",
          incompatibilityReason: null,
        }
      : {
          launchable: relaunchReason === "launchable" && flowIssue === null,
          reason: relaunchReason,
          incompatibilityReason: flowIssueReason,
        },
    flows: projectFlows,
    selectedFlowId: flow?.id ?? "",
    selectedRunnerId:
      flowIssue === "incompatible"
        ? ""
        : ((selectedRunnerId as string | null) ?? defaultResolution.runnerId),
    selectedRunnerWarning: selectedRunnerId ? null : defaultResolution.warning,
    defaultBaseBranch,
    defaultTargetBranch,
    deliveryPolicyDefault,
    deliveryPolicyRestrictions:
      (project.deliveryPolicyRestrictions as ProjectDeliveryPolicyRestrictions | null) ??
      null,
    executionPolicyDefault,
    launchStatus: classifyTaskLaunchStatus({
      taskStatus: (task.status ?? "Backlog") as
        | "Backlog"
        | "InFlight"
        | "Done"
        | "Abandoned",
      awaitingReportAcceptance:
        task.status === "InFlight" &&
        latestFlowRun?.status === "Done" &&
        latestFlowRun.runKind === "agent" &&
        isNonCodeReportRunEvidence(latestFlowRun),
      hasActiveRun:
        latestFlowRun !== null &&
        !["Done", "Failed", "Abandoned", "Crashed"].includes(
          latestFlowRun.status,
        ),
      queuePaused: Boolean(task.queuePaused),
      assignedAgentLinkId: savedTask.assignedAgentLinkId ?? null,
      launchMode:
        task.launchMode === "auto" || task.launchMode === "manual"
          ? task.launchMode
          : null,
      launchArmedAt: task.launchArmedAt ?? null,
      automaticArmState: task.automaticArmState,
      routingStatus: launchPreview.qualification?.routingStatus,
      allowAgentAutoLaunch: resolveAllowAgentAutoLaunch({
        taskQueueSettings: project.taskQueueSettings ?? null,
      }),
      linkTaskParticipation: savedTask.assignedAgentLinkId
        ? (attachmentEligibilityMap.get(savedTask.assignedAgentLinkId)
            ?.taskParticipation ?? null)
        : null,
      qualificationFreshness: launchPreview.qualification?.freshness ?? null,
      activeIntentReason: activeIntent?.blockerReason ?? null,
      activeIntentState: activeIntent?.state ?? null,
      activeIntentBasis: activeIntent?.basisKind ?? null,
    }),
  };

  const localRawMetadata =
    localCapture && !targetUnavailable
      ? (assignedSettings?.agentSnapshot.metadataDigest ??
        (await taskLaunchPolicyRawMetadataToken(client, task.id, selection)))
      : null;

  return {
    options,
    editor: editorTarget
      ? {
          placement: versioned
            ? await resolvePolicy(client, project, selection)
            : null,
        }
      : null,
    placementFlow:
      versioned && revision
        ? flowPlacement(revision.id, [
            ...sessionResolutions,
            ...consensusRunnerSlots.map((slot) => ({
              sessionName: slot.slotKey,
              runnerId: slot.runnerId,
            })),
          ])
        : undefined,
    previewFence,
    placement,
    localCapture: localRawMetadata
      ? { selection, rawMetadata: localRawMetadata }
      : null,
    versioned:
      versioned && !targetUnavailable
        ? { selection, mainBranch: project.mainBranch as string }
        : null,
    enrolledChoices,
    branchCursor: selection.branchCursor,
    projectId: project.id,
    repoPath: project.repoPath,
  };
}
