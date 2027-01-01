import "server-only";

import type { Db } from "@/lib/execution-host/db";
import type { TaskLaunchRequest } from "@/lib/tasks/launch-schema";
import type { NodeEnforcementRefusal } from "@/lib/flows/enforcement-refusal";
import type { CapabilityRefIdSets } from "@/lib/config";
import type { PackageDeliveryCapture } from "@/lib/capabilities/capture-package-delivery";

import { and, eq, getTableColumns, inArray, isNull } from "drizzle-orm";
import { NextRequest, NextResponse } from "next/server";
import pino from "pino";
import { z } from "zod";

import { safeErrorCauseChain } from "../../../../../runtime/safe-error-cause";

import {
  bindTaskLaunchPlacementToken,
  previewDirectHostIds,
  previewDirectLaunchChoices,
  resolveTaskLaunchPlacement,
} from "@/lib/execution-host/project-preference";

import {
  declaredFlowRunnerUnavailable,
  readFlowRunnerBinding,
} from "@/lib/acp-runners/declared-flow-runner";
import { supportsAssignedSessionResume } from "@/lib/acp-runners/adapter-support";
import {
  missingFlowCapability,
  readProjectCapabilityRefs,
  emptyCapabilityRefs,
} from "@/lib/flows/project-capability-refs";
import { LAUNCHABLE_FLOW_ENABLEMENT_STATES } from "@/lib/flows/enablement-states";
import {
  projectRolesForActions,
  requireActiveSession,
  requireProjectActionForUser,
} from "@/lib/authz";
import {
  loadFlowRunnerBindings,
  runnerCatalogEntry,
} from "@/lib/acp-runners/catalog";
import { assertFlowStaticEnforcement } from "@/lib/acp-runners/enforcement-preflight";
import { nodeEnforcementRefusalSchema } from "@/lib/flows/enforcement-refusal";
import {
  assertInteractiveLaunchOrigin,
  readInteractiveLaunchPreview,
  taskLaunchErrorResponse,
} from "@/lib/tasks/launch-http";
import { toConsensusRunnerSlotPreview } from "@/lib/acp-runners/consensus-preflight";
import {
  inspectFlowRunners,
  toFlowRunnerSlotPreviews,
} from "@/lib/acp-runners/flow-preflight";
import {
  resolveRunner,
  type RunnerCatalogEntry,
  type RunnerResolutionTier,
  type RunnerResolutionWarning,
} from "@/lib/acp-runners/resolve";
import { launchBranches } from "@/lib/execution-host/project-repository-view";
import { getDb } from "@/lib/db/client";
import { countOpenBlockingClarifications } from "@/lib/tasks/clarification-gate";
import { preparePackageDeliveryCapture } from "@/lib/capabilities/capture-package-delivery";
import * as schemaModule from "@/lib/db/schema";
import { queryErrorDiagnostics } from "@/lib/db/pg-error";
import { isMaisterError, MaisterError } from "@/lib/errors";
import { agentSettingsPreviewRefusal, type AssignedPreviewRefusal } from "@/lib/tasks/launch-preview-refusal";
import { resolveAllowAgentAutoLaunch } from "@/lib/tasks/queue-settings";
import { isNonCodeReportRunEvidence } from "@/lib/tasks/completion-evidence";
import { automaticArmStateSql } from "@/lib/tasks/qualification-predicates";
import { classifyTaskLaunchStatus } from "@/lib/tasks/task-next-action";
import { activeTaskLaunches } from "@/lib/queries/task-launch-status";
import {
  isEngineCompatible,
  isSchemaVersionSupported,
} from "@/lib/flows/engine-version";
import { classifyStoredFlowManifest } from "@/lib/flows/manifest-parser";
import {
  classifyForceRelaunchLaunchability,
  classifyManualTaskLaunchability,
  getLatestFlowRun,
  getLatestPrimaryRun,
} from "@/lib/runs/launchability";
import {
  resolveDeliveryPolicy,
  supportsDirectAgentAutomaticDelivery,
  type ProjectDeliveryPolicyRestrictions,
  type StoredDeliveryPolicy,
} from "@/lib/runs/delivery-policy";
import {
  resolveExecutionPolicy,
  type ExecutionPolicy,
} from "@/lib/runs/execution-policy";
import { detectAvailablePackageVersions } from "@/lib/local-packages/versions";
import { getOpenRelationBlockers, visibleRelationProject } from "@/lib/social/relations";
import { taskLaunchPreviewState } from "@/lib/tasks/launch-preview";
import { resolveAgentTaskLaunchSettings, taskLaunchBranchesVisible } from "@/lib/tasks/launch-agent-resolution";
import { resolveAssignedTaskLaunchSelection } from "@/lib/tasks/launch-target-assignment";
import { explicitLaunchPlacement, resolvePolicy } from "@/lib/tasks/launch-placement-policy";
import {
  interactiveRunLaunchPreviewSchema,
  taskLaunchBodySchema,
  taskLaunchPlacementSchema,
} from "@/lib/tasks/launch-schema";
import { requiresVersionedTaskLaunchPlacement } from "@/lib/tasks/launch-intent";
import { enrolledLaunchRunnerPreview, flowPlacement } from "@/lib/execution-host/project-placement";
import { activeVersionedTaskLaunch, projectEnrolledLaunchChoices, taskLaunchV2Preview } from "@/lib/tasks/launch-v2";
import { assertTaskLaunchUserAuthority } from "@/lib/tasks/launch-authority";
import { launchSourceHostIds } from "@/lib/tasks/launch-source-authority";
import { flowIsolationPreviewSlots, previewTaskIsolation } from "@/lib/tasks/launch-isolation";
import { resolveProjectApprovedHttpMcps } from "@/lib/execution-isolation/flow-authority";
import { isIsolationLaunchReason } from "@/lib/tasks/launch-reason";
import { selectedTaskLaunchRevision } from "@/lib/tasks/launch-package-selection";
import { captureTaskLaunchFlowAssetsFromRevision } from "@/lib/tasks/launch-flow-assets";
import {
  composeTaskLaunchSettingsToken,
  draftLaunchSettingsMetadataToken,
  launchRefusal,
  prepareTaskLaunchPreviewPackageDelivery,
  taskLaunchPolicyNeutralPreview,
  taskLaunchPolicyRawMetadataToken,
  taskLaunchSettingsMetadataToken,
} from "@/lib/tasks/launch-resolution";
import {
  evaluateAttachmentTaskEligibility,
  evaluateProjectAttachmentsTaskEligibility,
} from "@/lib/tasks/execution-target";

const {
  flowRevisions,
  flows,
  platformAcpRunners,
  platformRuntimeSettings,
  projects,
  tasks,
} = schemaModule as unknown as Record<string, any>;

const log = pino({
  name: "api-runs-launch-options",
  level: process.env.LOG_LEVEL ?? "info",
});

const uuidParam = z.string().uuid();

const querySchema = z
  .object({
    taskId: uuidParam,
    editorTarget: z.string().regex(/^(?:unassigned|(?:flow|agent):[A-Za-z0-9][A-Za-z0-9_.:@/-]{0,127})$/u).optional(),
    flowId: uuidParam.optional(),
    executionHostId: uuidParam.optional(),
    placement: z.literal("anyEligible").optional(),
    branchCursor: z.string().min(1).max(512).optional(),
    runnerId: z.string().min(1).max(256).optional(),
    relaunchOfRunId: uuidParam.optional(),
    packageVersions: z.string().max(32768).optional(),
  })
  .strict()
  .refine((query) => !query.editorTarget || Object.keys(query).length === 2);

type FlowLaunchIssue =
  | "unconfigured"
  | "flow_missing"
  | "no_revision"
  | "not_enabled"
  | "not_installed"
  | "setup_failed"
  | "setup_pending"
  | "unsupported_schema"
  | "incompatible"
  | "runner_unresolved"
  | "flow_capability_unavailable"
  | "untrusted"
  | "target_ineligible";

type SessionPreviewResolution = {
  readonly sessionName: string;
  readonly runnerId: string | null;
  readonly tier: RunnerResolutionTier | null;
  readonly warning: RunnerResolutionWarning | null;
  readonly declaresRunner: boolean;
};

function packagePreviewSelection(
  raw: string | undefined,
): TaskLaunchRequest["packageVersions"] {
  if (raw === undefined) return undefined;
  try {
    return taskLaunchBodySchema.shape.packageVersions.parse(JSON.parse(raw));
  } catch (error) {
    if (!(error instanceof SyntaxError || error instanceof z.ZodError))
      throw error;
    throw new MaisterError("CONFIG", "Choose valid existing package versions", {
      details: { reason: "launch_request_invalid", field: "packageVersions" },
    });
  }
}

function httpStatusForCode(code: string): number {
  switch (code) {
    case "UNAUTHENTICATED":
      return 401;
    case "UNAUTHORIZED":
    case "PASSWORD_CHANGE_REQUIRED":
    case "ACCOUNT_INACTIVE":
      return 403;
    case "CONFIG":
      return 422;
    case "PRECONDITION":
    case "CONFLICT":
      return 409;
    case "EXECUTOR_UNAVAILABLE":
      return 503;
    default:
      return 500;
  }
}

function errorResponse(err: unknown): NextResponse {
  if (isMaisterError(err)) {
    return NextResponse.json(
      { code: err.code, message: err.message },
      {
        status: httpStatusForCode(err.code),
        headers: { "Cache-Control": "private, no-store" },
      },
    );
  }

  log.error(
    { ...queryErrorDiagnostics(err), causeChain: safeErrorCauseChain(err) },
    "GET /api/runs/launch-options unhandled error",
  );

  return NextResponse.json(
    { code: "CRASH", message: "internal error" },
    { status: 500, headers: { "Cache-Control": "private, no-store" } },
  );
}

function runnerPreviewErrorFields(err: unknown): {
  readonly code: string;
  readonly message: string;
} {
  if (isMaisterError(err)) return { code: err.code, message: err.message };
  if (err instanceof Error) return { code: "CRASH", message: err.message };

  return { code: "CRASH", message: String(err) };
}

function runnerProviderKind(provider: unknown): string {
  if (
    provider &&
    typeof provider === "object" &&
    "kind" in provider &&
    typeof provider.kind === "string"
  ) {
    return provider.kind;
  }

  throw new MaisterError(
    "CONFIG",
    `platform ACP runner has invalid provider payload: ${JSON.stringify(provider)}`,
  );
}

function revisionLaunchIssue(
  revision: Record<string, any>,
  refs: CapabilityRefIdSets,
): FlowLaunchIssue | null {
  if (revision.packageStatus !== "Installed") {
    return "not_installed";
  }
  if (revision.setupStatus === "pending") {
    return "setup_pending";
  }
  if (revision.setupStatus === "failed") {
    return "setup_failed";
  }
  if (!isSchemaVersionSupported(revision.schemaVersion)) {
    return "unsupported_schema";
  }

  const compat = isEngineCompatible(
    revision.engineMin ?? undefined,
    revision.engineMax ?? undefined,
  );

  if (!compat.compatible) {
    return "incompatible";
  }

  const stored = classifyStoredFlowManifest(revision.manifest);

  if (!stored.compatible) {
    return "incompatible";
  }

  return missingFlowCapability(stored.manifest, refs)
    ? "flow_capability_unavailable"
    : null;
}

function projectFlowLaunchIssue(args: {
  projectFlow: Record<string, any>;
  refs: CapabilityRefIdSets;
  revisionById: Map<string, Record<string, any>>;
}): FlowLaunchIssue | null {
  const enabledRevisionId = args.projectFlow.enabledRevisionId as
    string | null | undefined;

  if (!enabledRevisionId) {
    return "no_revision";
  }
  if (
    !LAUNCHABLE_FLOW_ENABLEMENT_STATES.has(
      args.projectFlow.enablementState as string,
    )
  ) {
    return "not_enabled";
  }

  if (args.projectFlow.trustStatus === "untrusted") return "untrusted";
  const projectRevision = args.revisionById.get(enabledRevisionId);

  if (!projectRevision) {
    return "no_revision";
  }

  return (
    revisionLaunchIssue(projectRevision, args.refs) ??
    (args.projectFlow.runnerUnavailable ? "runner_unresolved" : null)
  );
}

export async function GET(req: NextRequest): Promise<NextResponse> {
  try {
    const user = await requireActiveSession();
    const query = req.nextUrl.searchParams;

    if ([...query.keys()].some((key) => query.getAll(key).length !== 1))
      throw new MaisterError(
        "CONFIG",
        "Launch options must not repeat query parameters",
      );
    const parsed = querySchema.safeParse(Object.fromEntries(query));

    if (!parsed.success) {
      return NextResponse.json(
        {
          code: "CONFIG",
          message: "Invalid launch options query",
          details: { reason: "launch_options_invalid" },
        },
        { status: 400, headers: { "Cache-Control": "private, no-store" } },
      );
    }

    const { placement, ...values } = parsed.data;
    if (placement && values.executionHostId) throw launchRefusal("launch_options_invalid", "CONFIG");
    const selection = {
      ...values,
      ...(placement ? { placement: { kind: placement } } : {}),
      packageVersions: packagePreviewSelection(parsed.data.packageVersions),
    };
    const result = await loadLaunchOptions(user, selection);

    return NextResponse.json(result.options, {
      headers: { "Cache-Control": "private, no-store" },
    });
  } catch (err) {
    const response =
      isMaisterError(err) &&
      (err.details?.reason === "launch_not_found" ||
        isIsolationLaunchReason(err.details?.reason) ||
        ["flow_settings_enforcement_refused", "host_ineligible"].includes(
          String(err.details?.reason),
        ))
        ? taskLaunchErrorResponse(err)
        : errorResponse(err);

    response.headers.set("Cache-Control", "private, no-store");

    return response;
  }
}

export async function POST(req: NextRequest): Promise<NextResponse> {
  try {
    const user = await requireActiveSession();

    assertInteractiveLaunchOrigin(req);
    const parsed = interactiveRunLaunchPreviewSchema.safeParse(
      await readInteractiveLaunchPreview(req),
    );

    if (!parsed.success)
      throw launchRefusal("launch_request_invalid", "CONFIG");
    const result = await loadLaunchOptions(user, parsed.data);

    return NextResponse.json(result, {
      headers: { "Cache-Control": "private, no-store" },
    });
  } catch (error) {
    const response = taskLaunchErrorResponse(error);

    response.headers.set("Cache-Control", "private, no-store");

    return response;
  }
}

type LaunchSelection = Partial<TaskLaunchRequest> & {
  taskId: string;
  editorTarget?: string;
  branchCursor?: string;
  placement?: z.infer<typeof taskLaunchPlacementSchema>;
};
type LaunchViewer = Awaited<ReturnType<typeof requireActiveSession>>;

async function requirePreviewAuthority(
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

async function loadLaunchOptions(user: LaunchViewer, selection: LaunchSelection) {
  const db = getDb() as Db;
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
    (tx) => readLaunchOptions(tx, user, selection, packageDelivery.recheckPreview),
    { isolationLevel: "repeatable read", accessMode: "read only" },
  );

  return finalizeLaunchOptions(db, snapshot, { userId: user.id, taskId: selection.taskId });
}

function assignedPreviewRefusal(
  error: unknown,
  task: Readonly<{ id: string; projectId: string }>,
): AssignedPreviewRefusal {
  const failure = agentSettingsPreviewRefusal(error);

  if (!failure) throw error;

  log.warn(
    { projectId: task.projectId, taskId: task.id, ...failure },
    "Assigned settings unavailable, returning editable options and authorized launch tracking",
  );
  return failure.refusal;
}

async function readLaunchOptions(
  client: Db,
  user: LaunchViewer,
  selection: LaunchSelection,
  previewPackageDelivery: PackageDeliveryCapture,
) {
  const db = client as any;
  const taskRows = await db
    .select({ ...getTableColumns(tasks), automaticArmState: automaticArmStateSql() })
    .from(tasks)
    .where(eq(tasks.id, selection.taskId));
  const savedTask = taskRows[0];

  if (!savedTask) {
    throw launchRefusal("launch_not_found", "PRECONDITION");
  }

  // The editor owns explicit task values. Resolve what an empty field would
  // inherit from the draft target, without issuing an admission token for it.
  const { editorTarget } = selection;
  const task = editorTarget ? {
    ...savedTask,
    flowId: editorTarget.startsWith("flow:") ? editorTarget.slice(5) : null,
    assignedAgentLinkId: editorTarget.startsWith("agent:") ? editorTarget.slice(6) : null,
    runnerId: null,
    baseBranch: null,
    targetBranch: null,
    promotionMode: null,
    executionPolicy: null,
  } : savedTask;

  const projectRows = await db
    .select()
    .from(projects)
    .where(eq(projects.id, task.projectId));
  const project = projectRows[0];

  if (!project || project.archivedAt) {
    throw launchRefusal("launch_not_found", "PRECONDITION");
  }

  const authorization = await requirePreviewAuthority(client, user.id, project.id, selection);
  const { hosts: enrolledChoices, nextCursor: enrolledChoicesCursor } = await projectEnrolledLaunchChoices(client, project, user.id);
  const [platformRuntime] = await client.select()
    .from(platformRuntimeSettings).where(eq(platformRuntimeSettings.id, "singleton"));
  const requiresPlacement = selection.placement !== undefined ||
    await requiresVersionedTaskLaunchPlacement(client, project, selection.executionHostId);
  const direct = requiresPlacement ? null : await resolveTaskLaunchPlacement(client, project, selection.executionHostId);
  const executionHostOptions = requiresPlacement
    ? await previewDirectLaunchChoices(client, project)
    : direct?.hostOptions;
  // A local project without an addressed supervisor can still admit optional
  // work via V1. Its token must include the same capture as the V1 writer.
  const captureEnabled = platformRuntime !== undefined && platformRuntime.isolationAdmissionState !== "prepare";
  const versioned = requiresPlacement || (captureEnabled && direct !== null);
  const placement = versioned ? null : direct;
  const localCapture = captureEnabled && !versioned && !editorTarget;
  if (selection.branchCursor !== undefined && !placement && !versioned)
    throw new MaisterError("CONFIG", "A branch cursor requires an addressed supervisor");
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
    await evaluateProjectAttachmentsTaskEligibility(project.id, client, placementPreview);
  if (editorTarget && task.assignedAgentLinkId && task.assignedAgentLinkId !== savedTask.assignedAgentLinkId) {
    const candidate = attachmentEligibilityMap.get(task.assignedAgentLinkId);

    if (!candidate || candidate.taskParticipation === "off")
      throw launchRefusal("launch_not_found", "PRECONDITION");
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
      ? (selection.runnerId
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
            }))))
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
  const flowRows = selectedFlowId
    ? await db
        .select()
        .from(flows)
        .where(
          and(eq(flows.id, selectedFlowId), eq(flows.projectId, project.id)),
        )
    : [];
  const flow =
    flowRows.find((row: { id: string }) => row.id === selectedFlowId) ?? null;
  if (editorTarget && selectedFlowId && selectedFlowId !== savedTask.flowId && !flow)
    throw launchRefusal("launch_not_found", "PRECONDITION");

  const refs =
    (await readProjectCapabilityRefs(client, [project.id])).get(project.id) ??
    emptyCapabilityRefs;
  let revision: Record<string, any> | null = null;
  let flowIssue: FlowLaunchIssue | null = assignedAgent
    ? assignedAgent.eligible
      ? null
      : "target_ineligible"
    : selectedFlowId
      ? flow
        ? null
        : "flow_missing"
      : "unconfigured";

  if (flow) {
    if (!flow.enabledRevisionId) {
      flowIssue = "no_revision";
    } else if (!LAUNCHABLE_FLOW_ENABLEMENT_STATES.has(flow.enablementState)) {
      flowIssue = "not_enabled";
    } else if (flow.trustStatus === "untrusted") {
      flowIssue = "untrusted";
    } else {
      revision = (
        await selectedTaskLaunchRevision(db, project.id, flow, selection)
      ).revision;

      if (!revision) {
        flowIssue = "no_revision";
      } else {
        flowIssue = revisionLaunchIssue(revision, refs);
      }
    }
  }

  const [runnerRows, runnerBinding, bindings, flowRowsForProject] =
    await Promise.all([
      db.select().from(platformAcpRunners),
      flow ? readFlowRunnerBinding(client, flow.id) : Promise.resolve(null),
      revision && flowIssue === null
        ? loadFlowRunnerBindings(db, project.id, revision.id)
        : Promise.resolve([]),
      db
        .select({
          id: flows.id,
          flowRefId: flows.flowRefId,
          enabledRevisionId: flows.enabledRevisionId,
          enablementState: flows.enablementState,
          version: flows.version,
          trustStatus: flows.trustStatus,
          runnerUnavailable: declaredFlowRunnerUnavailable(flows.id),
        })
        .from(flows)
        .where(eq(flows.projectId, project.id)),
    ]);
  const manifestCompatibility = revision
    ? classifyStoredFlowManifest(revision.manifest)
    : null;
  const compatibleManifest = manifestCompatibility?.compatible
    ? manifestCompatibility.manifest
    : null;
  const flowIssueReason =
    manifestCompatibility && !manifestCompatibility.compatible
      ? manifestCompatibility.reason.message
      : null;

  const projectEnabledRevisionIds = Array.from(
    new Set(
      flowRowsForProject
        .map(
          (projectFlow: Record<string, any>) => projectFlow.enabledRevisionId,
        )
        .filter(
          (enabledRevisionId: unknown): enabledRevisionId is string =>
            typeof enabledRevisionId === "string" &&
            enabledRevisionId.length > 0,
        ),
    ),
  );
  const projectRevisionRows =
    projectEnabledRevisionIds.length > 0
      ? await db
          .select()
          .from(flowRevisions)
          .where(inArray(flowRevisions.id, projectEnabledRevisionIds))
      : [];
  const projectRevisionById = new Map<string, Record<string, any>>(
    projectRevisionRows.map((projectRevision: Record<string, any>) => [
      projectRevision.id as string,
      projectRevision,
    ]),
  );

  if (!platformRuntime) {
    throw new MaisterError(
      "EXECUTOR_UNAVAILABLE",
      "platform default ACP runner is not configured",
    );
  }

  const draft = selection.flowRunnerDraft;

  if (draft && draft.flowRevisionId !== revision?.id)
    throw launchRefusal("launch_settings_changed");
  const catalog: RunnerCatalogEntry[] = runnerRows.map(runnerCatalogEntry);
  // A versioned launch resolves configured runners first and gates dispatch on the addressed host.
  const runnerCatalog: RunnerCatalogEntry[] = versioned ? catalog.map((runner) => ({ ...runner, ready: runner.enabled })) : catalog;
  const defaultChain = {
    projectFlow: {
      defaultRunnerId: runnerBinding?.defaultRunnerId ?? null,
    },
    platformFlow: { defaultRunnerId: revision?.defaultRunnerId ?? null },
    project: { defaultRunnerId: project.defaultRunnerId },
    platform: { defaultRunnerId: platformRuntime.defaultRunnerId },
  } as const;
  const runnerInspection =
    compatibleManifest && flow && revision && flowIssue === null
      ? inspectFlowRunners({
          manifest: compatibleManifest,
          draft,
          bindings,
          taskRunnerId: task.runnerId,
          launchOverrideRunnerId: selection.runnerId,
          ...defaultChain,
          runners: runnerCatalog,
        })
      : null;
  const sessionResolutions: SessionPreviewResolution[] =
    runnerInspection?.sessions.map((session) => {
      if (session.status === "unresolved") {
        log.warn(
          {
            err: runnerPreviewErrorFields(session.error),
            taskId: task.id,
            projectId: project.id,
            flowId: flow?.id ?? null,
            revisionId: revision?.id ?? null,
            sessionName: session.sessionName,
            declaresRunner: session.declaresRunner,
          },
          "runner session preview resolution failed",
        );
      }

      return {
        sessionName: session.sessionName,
        runnerId:
          session.status === "resolved" ? session.resolution.runnerId : null,
        tier:
          session.status === "resolved"
            ? session.resolution.runnerResolutionTier
            : null,
        warning:
          session.status === "resolved"
            ? (session.resolution.resolutionWarning ?? null)
            : null,
        declaresRunner: session.declaresRunner,
      };
    }) ?? [];
  const defaultSession = sessionResolutions.find(
    (session) => session.sessionName === runnerInspection?.primarySessionName,
  );
  const defaultResolution = assignedAgent
    ? {
        runnerId:
          assignedAgent.runnerId ?? (selectedRunnerId as string | null) ?? null,
        runnerResolutionTier: (selectedRunnerId
          ? "launchOverride"
          : "agentDefault") as RunnerResolutionTier,
        warning: null as RunnerResolutionWarning | null,
      }
    : defaultSession
      ? {
          runnerId: defaultSession.runnerId,
          runnerResolutionTier: defaultSession.tier,
          warning: defaultSession.warning,
        }
      : {
          ...resolveRunner({
            launchOverrideRunnerId: selectedRunnerId,
            step: { runnerId: null },
            ...defaultChain,
            runners: runnerCatalog,
          }),
          warning: null,
        };
  const runnerSlots = runnerInspection
    ? toFlowRunnerSlotPreviews(runnerInspection)
    : [];
  const consensusRunnerSlots =
    runnerInspection?.consensus.map(toConsensusRunnerSlotPreview) ?? [];
  const runnerIssue =
    runnerBinding?.unavailable ||
    (runnerInspection &&
      [...runnerInspection.sessions, ...runnerInspection.consensus].some(
        (slot) => slot.status === "unresolved",
      ))
      ? "runner_unresolved"
      : null;
  let enforcementRefusal: NodeEnforcementRefusal | null = null;

  if (compatibleManifest && runnerInspection && !runnerIssue) {
    try {
      assertFlowStaticEnforcement(compatibleManifest, runnerInspection);
    } catch (error) {
      const refusal = nodeEnforcementRefusalSchema.safeParse(
        isMaisterError(error) ? error.details : null,
      );

      if (!refusal.success) throw error;
      enforcementRefusal = refusal.data;
    }
  }
  const enforcementIssue = enforcementRefusal
    ? "flow_settings_enforcement_refused"
    : null;
  const latestFlowRun = task.assignedAgentLinkId
    ? await getLatestPrimaryRun(task.id, db)
    : await getLatestFlowRun(task.id, db);
  const blockers = await getOpenRelationBlockers(
    [task.id], client, visibleRelationProject(project.id, user.id),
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
        (await resolveAssignedTaskLaunchSelection(client, task, selection, placementPreview)).effectiveSelection,
        { assignedPrimary: true },
      ).then(
        (settings) => ({ settings, refusal: null }),
        (error: unknown) => ({ settings: null, refusal: assignedPreviewRefusal(error, task) }),
      )
    : null;
  const assignedSettings = assignedPreview?.settings ?? null;
  const targetUnavailable = assignedAgent !== null && assignedSettings === null;

  if (assignedAgent?.eligible === false) {
    log.warn(
      { projectId: project.id, taskId: task.id, blockers: assignedAgent?.blockers },
      "[FIX:assignment-preview] returning edit options for an ineligible attachment",
    );
  }
  const defaultBaseBranch =
    assignedSettings?.baseBranch ?? (task.baseBranch as string | null) ?? project.mainBranch ?? "main";
  const defaultTargetBranch =
    assignedSettings?.targetBranch ?? (task.targetBranch as string | null) ?? defaultBaseBranch;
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
  const executionPolicyDefault = assignedSettings?.executionPolicy ?? resolveExecutionPolicy({
    taskDefault: (task.executionPolicy as ExecutionPolicy | null) ?? null,
    projectDefault:
      (project.executionPolicyDefault as ExecutionPolicy | null) ?? null,
  });
  const safeRunners = runnerRows.map((runner: typeof platformAcpRunners.$inferSelect) => ({
    id: runner.id,
    label: runner.id,
    adapter: runner.adapter,
    capabilityAgent: runner.capabilityAgent,
    model: runner.model,
    providerKind: runnerProviderKind(runner.provider),
    permissionPolicy: runner.permissionPolicy,
    readinessStatus: versioned ? "Unknown" : runner.readinessStatus,
    readinessReasons: versioned ? [] : runner.readinessReasons,
    enabled: runner.enabled,
    pinnedModel: {
      model: runner.model,
      source:
        runner.id === defaultResolution.runnerId
          ? defaultResolution.runnerResolutionTier
          : "runner",
    },
  }));

  // M39 Stream B (ADR-107): the project's attached centralized packages that
  // have a newer cut and/or uncut Studio edits — the launch dialog's
  // keep/adopt/cut_and_adopt choices. Empty for projects with no such packages
  // (no git calls), so this is free for the common case.
  const metadataToken = editorTarget || targetUnavailable ? null : assignedSettings?.resolutionToken ?? await taskLaunchSettingsMetadataToken(
    client,
    task.id,
    selection,
    previewPackageDelivery,
  );
  const previewFence = {
    metadataToken: metadataToken && draft && runnerInspection
      ? draftLaunchSettingsMetadataToken(metadataToken, draft, runnerInspection)
      : metadataToken,
    revision: revision
      ? {
          id: revision.id,
          manifestDigest: revision.manifestDigest,
          installedPath: revision.installedPath,
        }
      : null,
  };
  const launchPreview = await taskLaunchPreviewState(client, task.id, "primary");
  const activeIntent = (await activeTaskLaunches(client, [task.id])).get(task.id);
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
  const isolation = !targetUnavailable && !versioned && !captureEnabled ? await previewTaskIsolation(client, {
    directHostIds: previewDirectHostIds,
    projectId: project.id,
    flowRevisionId: revision?.id,
    slots: compatibleManifest && runnerInspection
      ? flowIsolationPreviewSlots(compatibleManifest, runnerInspection, {
          ...(approvedHttpMcpRefs ? { approvedHttpMcpRefs } : {}),
        })
      : [{ slotKey: "default", runner: runnerCatalog.find(({ id }) => id === defaultResolution.runnerId) ?? null, workspace: assignedSettings?.workspace ?? "worktree" }],
    placement: placement ? { kind: "pinned", executionHostId: placement.selection.effectiveExecutionHostId } : null,
  }) : undefined;
  const assignedAgentContinuationSupport: "supported" | "resume_unsupported" =
    supportsAssignedSessionResume(assignedSettings?.sessions[0]?.runnerSnapshot.adapter)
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
    selectedProjectRunnerIds: versioned ? [...new Set([
      defaultResolution.runnerId, ...sessionResolutions.map(({ runnerId }) => runnerId),
      ...(runnerInspection?.consensus.flatMap((slot) => slot.status === "resolved" ? [slot.resolution.runnerId] : []) ?? []),
    ].filter((value): value is string => typeof value === "string"))] : [],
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
            automaticDeliverySupported: assignedAgent.workspace === "worktree" &&
              supportsDirectAgentAutomaticDelivery(project.sourceKind),
            targetBranchOrigin: assignedSettings?.deliveryPolicy.targetBranchOrigin,
            baseBranchFixed: Boolean(assignedSettings?.agentSnapshot.workspaceRef),
            baseOverrideOrigin: assignedSettings ? assignedAgentEval?.baseOverrideOrigin : undefined,
            continuationSupport: assignedAgentContinuationSupport,
          },
        }
      : {}),
    taskAgents,
    launchability: {
      launchable: launchability === "launchable" && flowIssue === null && !targetUnavailable,
      reason: launchability === "launchable" ? assignedPreview?.refusal ?? launchability : launchability,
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
    flows: flowRowsForProject.map((projectFlow: Record<string, any>) => {
      const disabledReason = projectFlowLaunchIssue({
        projectFlow,
        refs,
        revisionById: projectRevisionById,
      });

      return {
        id: projectFlow.id,
        refId: projectFlow.flowRefId,
        name: projectFlow.flowRefId,
        version: projectFlow.version ?? null,
        enabled: disabledReason === null,
        disabledReason,
        disabledReasonMessage:
          disabledReason === "incompatible"
            ? (() => {
                const projectRevision = projectFlow.enabledRevisionId
                  ? projectRevisionById.get(projectFlow.enabledRevisionId)
                  : null;
                const compatibility = projectRevision
                  ? classifyStoredFlowManifest(projectRevision.manifest)
                  : null;

                return compatibility && !compatibility.compatible
                  ? compatibility.reason.message
                  : null;
              })()
            : null,
        isTaskDefault: projectFlow.id === savedTask.flowId,
      };
    }),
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
      awaitingReportAcceptance: task.status === "InFlight" && latestFlowRun?.status === "Done" &&
        latestFlowRun.runKind === "agent" && isNonCodeReportRunEvidence(latestFlowRun),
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
      linkTaskParticipation: attachmentEligibilityMap.get(savedTask.assignedAgentLinkId)?.taskParticipation ?? null,
      qualificationFreshness: launchPreview.qualification?.freshness ?? null,
      activeIntentReason: activeIntent?.blockerReason ?? null,
      activeIntentState: activeIntent?.state ?? null,
      activeIntentBasis: activeIntent?.basisKind ?? null,
    }),
  };

  const localRawMetadata = localCapture && !targetUnavailable
    ? assignedSettings?.agentSnapshot.metadataDigest ?? await taskLaunchPolicyRawMetadataToken(client, task.id, selection)
    : null;

  return {
    options,
    editor: editorTarget ? { placement: versioned ? await resolvePolicy(client, project, selection) : null } : null,
    placementFlow: versioned && revision ? flowPlacement(revision.id, [...sessionResolutions,...consensusRunnerSlots.map(slot=>({sessionName:slot.slotKey,runnerId:slot.runnerId}))]) : undefined,
    previewFence,
    placement,
    localCapture: localRawMetadata ? { selection, rawMetadata: localRawMetadata } : null,
    versioned: versioned && !targetUnavailable ? { selection, mainBranch: project.mainBranch as string } : null,
    enrolledChoices,
    branchCursor: selection.branchCursor,
    projectId: project.id,
    repoPath: project.repoPath,
  };
}

/** Existing requests stay visible when a new launch cannot mint a settings token. */
async function readLaunchTracking(
  db: Db,
  projectId: string,
  viewer: Readonly<{ userId: string; taskId: string }>,
) {
  return db.transaction(async (tx) => {
    await assertTaskLaunchUserAuthority(tx, projectId, viewer.userId, ["launchRun"]);
    const discovery = await activeVersionedTaskLaunch(tx, projectId, viewer.taskId, "primary");

    if (discovery === "competing") return { competingLaunch: true as const };
    const activeVersionedLaunch = discovery?.lifecycle;
    const receipt = activeVersionedLaunch?.receipt;
    const host = schemaModule.executionHosts;
    const [assignedHost] = receipt?.kind === "bound"
      ? await tx.select({ id: host.id, displayName: host.displayName }).from(host).where(eq(host.id, receipt.actualExecutionHostId))
      : [];
    return {
      ...(activeVersionedLaunch ? { activeVersionedLaunch } : {}),
      ...(discovery ? { activeLaunchPlacement: discovery.placement } : {}),
      ...(assignedHost ? { assignedHost } : {}),
    };
  });
}

async function finalizeLaunchOptions(
  db: Db,
  {
    options,
    editor,
    placementFlow,
    previewFence,
    placement,
    localCapture,
    versioned,
    enrolledChoices,
    branchCursor,
    projectId,
    repoPath,
  }: Awaited<ReturnType<typeof readLaunchOptions>>,
  viewer: Readonly<{ userId: string; taskId: string }>,
) {
  // Only the trusted immutable reference leaves the transaction. Git/asset
  // reads cannot hold a database snapshot open.
  const trackingOnly = async (refusal?: AssignedPreviewRefusal) => {
    return {
      options: {
        ...options,
        ...(refusal && options.launchability.launchable
          ? { launchability: { ...options.launchability, launchable: false, reason: refusal } }
          : {}),
        ...await readLaunchTracking(db, projectId, viewer),
        settingsToken: null,
        branches: [],
        branchesUnavailable: true,
        availablePackageVersions: [],
      },
      selectedFlowRevisionId: options.selectedFlowRevisionId,
      enabledFlowRevisionId: options.enabledFlowRevisionId,
    };
  };
  if (editor) {
    const hostId = editor.placement
      ? (await launchSourceHostIds(db, projectId, editor.placement, { directHostIds: previewDirectHostIds }))[0]
      : placement?.selection.effectiveExecutionHostId;
    const result = await trackingOnly();
    const branchPage = await launchBranches(db, {
      projectId, actorId: viewer.userId, repoPath, hostId, addressed: !!editor.placement,
    });

    return {
      ...result,
      options: {
        ...result.options,
        ...branchPage,
        launchability: { ...options.launchability, launchable: false, reason: "editor_preview" },
        relaunch: { ...options.relaunch, launchable: false, reason: "editor_preview" },
      },
    };
  }
  if (previewFence.metadataToken === null) return trackingOnly();
  // Files may change between the snapshot and the final placement preview.
  let versionedPreview: Awaited<ReturnType<typeof taskLaunchV2Preview>> | null;
  let localPreview: Awaited<ReturnType<typeof taskLaunchPolicyNeutralPreview>> | null;
  try {
    versionedPreview = versioned
      ? await taskLaunchV2Preview(db, versioned.selection.taskId, versioned.selection) : null;
    localPreview = localCapture
      ? await taskLaunchPolicyNeutralPreview(db, viewer.taskId, localCapture.selection) : null;
  } catch (error) {
    if (!options.assignedAgent) throw error;
    return trackingOnly(assignedPreviewRefusal(error, options.task));
  }
  if (localPreview && (localPreview.project.id !== projectId || localPreview.rawMetadata !== localCapture?.rawMetadata))
    throw launchRefusal("launch_settings_changed");
  const localIsolation = localPreview ? await previewTaskIsolation(db, {
    projectId, slots: localPreview.isolationSlots, placement: null,
    flowRevisionId: localPreview.isolationFlowRevisionId,
  }) : undefined;
  const workspace = options.assignedAgent
    ? {
        agentId: options.assignedAgent.agentId,
        readOnlyCheckout: options.assignedAgent.workspace === "repo_read",
        requiresRepositorySource: options.assignedAgent.workspace !== "none",
      }
    : placementFlow;
  const selectedHostRunner = workspace && versionedPreview?.placement.kind === "pinned" && options.selectedProjectRunnerIds.length > 0
    ? await enrolledLaunchRunnerPreview(
        db,
        projectId,
        versionedPreview.placement.executionHostId,
        options.selectedProjectRunnerIds,
        workspace,
      )
    : null;
  const verifiedSource = versionedPreview && (await launchSourceHostIds(db, projectId, versionedPreview.placement, {
    directHostIds: previewDirectHostIds,
  }))[0];
  const branchHostId = verifiedSource || placement?.selection.effectiveExecutionHostId;
  const [branchPage, availablePackageVersions, assets] = await Promise.all([
    launchBranches(db, {
      projectId,
      actorId: viewer.userId,
      repoPath,
      hostId: branchHostId ?? undefined,
      addressed: !!versioned,
      cursor: branchCursor,
    }),
    options.assignedAgent ? [] : detectAvailablePackageVersions({ projectId, db: db as never }),
    !localPreview && previewFence.revision
      ? captureTaskLaunchFlowAssetsFromRevision(previewFence.revision)
      : null,
  ]);
  // An unavailable host can still accept deferred source verification. A
  // complete listing that excludes the immutable source cannot be launched.
  const missingFixedSource =
    options.assignedAgent?.workspace === "repo_read" &&
    options.assignedAgent.baseBranchFixed &&
    !branchPage.branchesUnavailable &&
    !taskLaunchBranchesVisible(branchPage.branches, options.defaultBaseBranch);

  if (missingFixedSource) {
    log.warn(
      { taskId: viewer.taskId, projectId, hostId: branchHostId, reason: "launch_target_unavailable" },
      "[FIX:AB27] fixed report source absent from visible branches",
    );
  }

  return {
    options: {
      ...options,
      ...await readLaunchTracking(db, projectId, viewer),
      launchability: missingFixedSource && options.launchability.launchable
        ? { ...options.launchability, launchable: false, reason: "launch_target_unavailable" }
        : options.launchability,
      settingsToken: missingFixedSource ? null :
        versionedPreview?.settingsToken ??
        localPreview?.metadataToken ??
        bindTaskLaunchPlacementToken(
          options.assignedAgent
            ? previewFence.metadataToken
            : composeTaskLaunchSettingsToken(previewFence.metadataToken, assets),
          placement,
        ),
      ...(localIsolation ? { isolation: localIsolation } : {}),
      ...(placement ? { executionHostSelection: placement.selection } : {}),
      ...(versionedPreview ? {
        placementV2: versionedPreview.placement,
        isolation: versionedPreview.isolation,
      } : {}),
      ...(versioned || enrolledChoices.length ? { selectedHostRunner } : {}),
      ...branchPage,
      availablePackageVersions,
    },
    selectedFlowRevisionId: options.selectedFlowRevisionId,
    enabledFlowRevisionId: options.enabledFlowRevisionId,
  };
}
