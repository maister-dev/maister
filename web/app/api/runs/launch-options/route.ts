import "server-only";

import type { Db } from "@/lib/execution-host/db";
import { transportForSelectedHostId } from "@/lib/execution-host/default-transport";
import type { TaskLaunchRequest } from "@/lib/tasks/launch-schema";
import type { NodeEnforcementRefusal } from "@/lib/flows/enforcement-refusal";
import type { CapabilityRefIdSets } from "@/lib/config";
import type { PackageDeliveryCapture } from "@/lib/capabilities/capture-package-delivery";

import { and, eq, inArray, isNull } from "drizzle-orm";
import { NextRequest, NextResponse } from "next/server";
import pino from "pino";
import { z } from "zod";
import { bindTaskLaunchPlacementToken, resolveTaskLaunchPlacement } from "@/lib/execution-host/project-preference";
import { configuredExecutionEndpointForHost } from "@/lib/execution-host/selected-endpoint";
import { executionHosts } from "@/lib/db/schema";
import { listAddressedWorkspaceRefs } from "@/lib/execution-host/workspace-preparation";

import {
  declaredFlowRunnerUnavailable,
  readFlowRunnerBinding,
} from "@/lib/acp-runners/declared-flow-runner";
import {
  missingFlowCapability,
  readProjectCapabilityRefs,
  emptyCapabilityRefs,
} from "@/lib/flows/project-capability-refs";
import { LAUNCHABLE_FLOW_ENABLEMENT_STATES } from "@/lib/flows/enablement-states";
import {
  projectRolesForActions,
  requireActiveSession,
  requireProjectAction,
  requireProjectActionForUser,
} from "@/lib/authz";
import {
  loadFlowRunnerBindings,
  loadRunnerCatalog,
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
import { getDb } from "@/lib/db/client";
import { countOpenBlockingClarifications } from "@/lib/tasks/clarification-gate";
import { preparePackageDeliveryCapture } from "@/lib/capabilities/capture-package-delivery";
import * as schemaModule from "@/lib/db/schema";
import { isMaisterError, MaisterError } from "@/lib/errors";
import {
  isEngineCompatible,
  isSchemaVersionSupported,
} from "@/lib/flows/engine-version";
import { classifyStoredFlowManifest } from "@/lib/flows/manifest-parser";
import {
  classifyForceRelaunchLaunchability,
  classifyManualTaskLaunchability,
  getLatestFlowRun,
} from "@/lib/runs/launchability";
import {
  resolveDeliveryPolicy,
  type StoredDeliveryPolicy,
} from "@/lib/runs/delivery-policy";
import {
  resolveExecutionPolicy,
  type ExecutionPolicy,
} from "@/lib/runs/execution-policy";
import { detectAvailablePackageVersions } from "@/lib/local-packages/versions";
import { getOpenRelationBlockers } from "@/lib/social/relations";
import { listVisibleProjectBranches } from "@/lib/scratch-runs/project-git-visibility";
import {
  taskLaunchPreview,
  taskLaunchPreviewState,
} from "@/lib/tasks/launch-preview";
import {
  interactiveRunLaunchPreviewSchema,
  taskLaunchBodySchema,
  taskLaunchPlacementSchema,
} from "@/lib/tasks/launch-schema";
import { requiresVersionedTaskLaunchPlacement } from "@/lib/tasks/launch-intent";
import { enrolledLaunchRunnerPreview } from "@/lib/execution-host/project-placement";
import { activeVersionedTaskLaunch, projectEnrolledLaunchChoices, taskLaunchV2Preview } from "@/lib/tasks/launch-v2";
import { assertTaskLaunchUserAuthority } from "@/lib/tasks/launch-authority";
import { launchSourceHostIds } from "@/lib/tasks/launch-source-authority";
import { selectedTaskLaunchRevision } from "@/lib/tasks/launch-package-selection";
import { captureTaskLaunchFlowAssetsFromRevision } from "@/lib/tasks/launch-flow-assets";
import {
  composeTaskLaunchSettingsToken,
  draftLaunchSettingsMetadataToken,
  launchRefusal,
  prepareTaskLaunchPreviewPackageDelivery,
  taskLaunchSettingsMetadataToken,
} from "@/lib/tasks/launch-resolution";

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

const querySchema = z
  .object({
    taskId: z.string().min(1).max(256),
    flowId: z.string().min(1).max(256).optional(),
    executionHostId: z.string().min(1).max(256).optional(),
    placement: z.enum(["anyEligible", "pinned"]).optional(),
    branchCursor: z.string().min(1).max(512).optional(),
    runnerId: z.string().min(1).max(256).optional(),
    relaunchOfRunId: z.string().min(1).max(256).optional(),
    packageVersions: z.string().max(32768).optional(),
  })
  .strict();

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
  | "untrusted";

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
      { status: httpStatusForCode(err.code) },
    );
  }

  log.error(
    { err: err instanceof Error ? err.message : String(err) },
    "GET /api/runs/launch-options unhandled error",
  );

  return NextResponse.json(
    { code: "CRASH", message: "internal error" },
    { status: 500 },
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

function runnerCatalogEntry(row: typeof platformAcpRunners.$inferSelect): RunnerCatalogEntry {
  return {
    id: row.id,
    adapter: row.adapter,
    capabilityAgent: row.capabilityAgent,
    model: row.model,
    env: row.env,
    providerKind: runnerProviderKind(row.provider),
    permissionPolicy: row.permissionPolicy,
    enabled: row.enabled,
    ready: row.readinessStatus === "Ready",
  };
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
      throw new MaisterError(
        "CONFIG",
        `invalid query: ${parsed.error.message}`,
      );
    }

    const { placement, executionHostId, ...values } = parsed.data;
    if ((placement === "anyEligible" && executionHostId) || (placement === "pinned" && !executionHostId))
      throw launchRefusal("launch_options_invalid", "CONFIG");
    const selection = {
      ...values,
      ...(placement === "anyEligible" ? { placement: { kind: "anyEligible" as const } }
        : placement === "pinned" && executionHostId ? { placement: { kind: "pinned" as const, executionHostId } }
        : { executionHostId }),
      packageVersions: packagePreviewSelection(parsed.data.packageVersions),
    };
    const db = getDb() as Db;
    const snapshot = await readLaunchOptions(db, user, selection);
    const result = await finalizeLaunchOptions(db, snapshot, { userId: user.id, taskId: selection.taskId });

    return NextResponse.json(result.options);
  } catch (err) {
    if (
      isMaisterError(err) &&
      ["flow_settings_enforcement_refused", "host_ineligible"].includes(
        String(err.details?.reason),
      )
    )
      return taskLaunchErrorResponse(err);

    return errorResponse(err);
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
    const db = getDb() as Db;
    const [target] = await db
      .select({ projectId: tasks.projectId })
      .from(tasks)
      .innerJoin(projects, eq(tasks.projectId, projects.id))
      .where(
        and(eq(tasks.id, parsed.data.taskId), isNull(projects.archivedAt)),
      );

    if (!target) throw launchRefusal("launch_task_missing", "PRECONDITION");
    await requireProjectActionForUser(
      user.id,
      target.projectId,
      parsed.data.flowRunnerDraft?.slots ? "editSettings" : "launchRun",
    );
    const packageDelivery = preparePackageDeliveryCapture();

    await prepareTaskLaunchPreviewPackageDelivery(
      db,
      target.projectId,
      parsed.data,
      packageDelivery.prepare,
    );
    const snapshot = await db.transaction(
      (tx) =>
        readLaunchOptions(
          tx,
          user,
          parsed.data,
          packageDelivery.recheckPreview,
        ),
      { isolationLevel: "repeatable read", accessMode: "read only" },
    );

    const result = await finalizeLaunchOptions(db, snapshot, { userId: user.id, taskId: parsed.data.taskId });

    return NextResponse.json(result, {
      headers: { "Cache-Control": "no-store" },
    });
  } catch (error) {
    const response = taskLaunchErrorResponse(error);

    response.headers.set("Cache-Control", "no-store");

    return response;
  }
}

async function readLaunchOptions(
  client: Db,
  user: Awaited<ReturnType<typeof requireActiveSession>>,
  selection: Partial<TaskLaunchRequest> & { taskId: string; branchCursor?: string; placement?: z.infer<typeof taskLaunchPlacementSchema> },
  previewPackageDelivery?: PackageDeliveryCapture,
) {
  const db = client as any;
  const taskRows = await db
    .select()
    .from(tasks)
    .where(eq(tasks.id, selection.taskId));
  const task = taskRows[0];

  if (!task) {
    throw new MaisterError(
      "PRECONDITION",
      `task not found: ${selection.taskId}`,
    );
  }

  const projectRows = await db
    .select()
    .from(projects)
    .where(eq(projects.id, task.projectId));
  const project = projectRows[0];

  if (!project || project.archivedAt) {
    throw new MaisterError("PRECONDITION", "project not found for task");
  }

  const authorization =
    previewPackageDelivery
      ? await requireProjectActionForUser(
          user.id,
          project.id,
          selection.flowRunnerDraft?.slots ? "editSettings" : "launchRun",
        )
      : await requireProjectAction(project.id, "launchRun");
  const { hosts: enrolledChoices, nextCursor: enrolledChoicesCursor } = await projectEnrolledLaunchChoices(client, project, user.id);
  const versioned = selection.placement !== undefined || await requiresVersionedTaskLaunchPlacement(client, project, selection.executionHostId);
  const placement = versioned ? null : await resolveTaskLaunchPlacement(client, project, selection.executionHostId);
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
  const selectedFlowId = selection.flowId ?? task.flowId;
  const selectedRunnerId =
    selection.flowRunnerDraft?.primaryRunnerId ??
    selection.runnerId ??
    task.runnerId;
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

  const refs =
    (await readProjectCapabilityRefs(client, [project.id])).get(project.id) ??
    emptyCapabilityRefs;
  let revision: Record<string, any> | null = null;
  let flowIssue: FlowLaunchIssue | null = selectedFlowId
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

  const [runtimeRows, runnerRows, runnerBinding, bindings, flowRowsForProject] =
    await Promise.all([
      db
        .select()
        .from(platformRuntimeSettings)
        .where(eq(platformRuntimeSettings.id, "singleton")),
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
  const platformRuntime = runtimeRows[0];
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
  const catalog: RunnerCatalogEntry[] = previewPackageDelivery ? await loadRunnerCatalog(client) : runnerRows.map(runnerCatalogEntry);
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
  const defaultResolution = defaultSession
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
  const latestFlowRun = await getLatestFlowRun(task.id, db);
  const openBlockers =
    (await getOpenRelationBlockers([task.id], db)).get(task.id) ?? [];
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
    { openBlockers },
    { openBlocking },
  );
  // ADR-119: the FORCE-relaunch verdict over the same in-memory data — feeds
  // the runs-history "Run again" button. Run status is not consulted; only the
  // task gates flagged/blocked refuse. Additive — existing callers ignore it.
  const relaunchLaunchability = classifyForceRelaunchLaunchability(
    launchabilityTask,
    latestFlowRun,
    { openBlockers },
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
  const defaultBaseBranch =
    (task.baseBranch as string | null) ?? project.mainBranch ?? "main";
  const verdictTargetBranch = (task.targetBranch as string | null) ?? null;
  const defaultTargetBranch = verdictTargetBranch ?? defaultBaseBranch;
  const deliveryPolicyDefault = {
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
  // Resolved execution-control default for the dialog (no launch override at
  // options time). Preset + per-axis option enums are client-side constants
  // the launch UI imports directly from @/lib/runs/execution-policy.
  const executionPolicyDefault = resolveExecutionPolicy({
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
  const previewFence = previewPackageDelivery
    ? {
        metadataToken: await taskLaunchSettingsMetadataToken(
          client,
          task.id,
          selection,
          previewPackageDelivery,
        ),
        revision: revision
          ? {
              id: revision.id,
              manifestDigest: revision.manifestDigest,
              installedPath: revision.installedPath,
            }
          : null,
      }
    : null;

  if (previewFence && draft && runnerInspection) {
    previewFence.metadataToken = draftLaunchSettingsMetadataToken(
      previewFence.metadataToken,
      draft,
      runnerInspection,
    );
  }

  const launchPreview = previewFence || versioned
    ? await taskLaunchPreviewState(client, task.id)
    : await taskLaunchPreview(db, task.id, selection);
  const options = {
    ...launchPreview,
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
      flowId: task.flowId,
      revision: task.revision,
    },
    launchability: {
      launchable: launchability === "launchable" && flowIssue === null,
      reason: launchability,
      incompatibilityReason: flowIssueReason,
      blockers: openBlockers.map(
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
    relaunch: {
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
        isTaskDefault: projectFlow.id === task.flowId,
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
    executionPolicyDefault,
  };

  return {
    options,
    previewFence,
    placement,
    versioned: versioned ? { selection, mainBranch: project.mainBranch as string } : null,
    enrolledChoices,
    branchCursor: selection.branchCursor,
    projectId: project.id,
    repoPath: project.repoPath,
  };
}

async function executionHostSlotLimitMissing(db: Db, hostId: string | undefined) {
  if (!hostId) return false;

  const [host] = await db.select({ hostKey: executionHosts.hostKey })
    .from(executionHosts)
    .where(and(eq(executionHosts.id, hostId), eq(executionHosts.kind, "local_direct")));
  const direct = host && configuredExecutionEndpointForHost(host.hostKey);
  return Boolean(direct && direct.maxConcurrentRuns === undefined);
}

async function finalizeLaunchOptions(
  db: Db,
  {
    options,
    previewFence,
    placement,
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
  const versionedPreview = versioned
    ? await taskLaunchV2Preview(db, versioned.selection.taskId, versioned.selection) : null;
  const selectedHostRunner = options.selectedFlowId && versionedPreview?.placement.kind === "pinned" && options.selectedProjectRunnerIds.length > 0
    ? await enrolledLaunchRunnerPreview(db, projectId, versionedPreview.placement.executionHostId,
      options.selectedProjectRunnerIds, options.selectedFlowRevisionId ?? undefined)
    : null;
  const verifiedSource = versionedPreview && (await launchSourceHostIds(db, projectId, versionedPreview.placement))[0];
  const branchHostId = verifiedSource || placement?.selection.effectiveExecutionHostId;
  const pinnedHostId = versionedPreview?.placement.kind === "pinned"
    ? versionedPreview.placement.executionHostId
    : placement?.selection.effectiveExecutionHostId;
  const [branchPage, availablePackageVersions, assets, slotLimitMissing] = await Promise.all([
    branchHostId
      ? transportForSelectedHostId(db, branchHostId)
        .then((transport) => listAddressedWorkspaceRefs(projectId, branchCursor, transport))
        .then((page) => ({
          branches: page.refs.map((ref) => ref.slice("refs/heads/".length)),
          branchesNextCursor: page.nextCursor,
        })).catch((error: unknown) => {
          if (
            !versioned ||
            branchCursor ||
            !isMaisterError(error) ||
            !["EXECUTOR_UNAVAILABLE", "UNAUTHORIZED", "NOT_FOUND", "ACP_PROTOCOL"].includes(error.code)
          )
            throw error;
          return { branches: [versioned.mainBranch] };
        })
      : versioned ? Promise.resolve({ branches: [versioned.mainBranch] })
        : listVisibleProjectBranches({ db, projectId, repoPath, viewerUserId: null }).then((branches) => ({ branches })),
    detectAvailablePackageVersions({ projectId, db: db as never }),
    previewFence?.revision
      ? captureTaskLaunchFlowAssetsFromRevision(previewFence.revision)
      : null,
    executionHostSlotLimitMissing(db, pinnedHostId),
  ]);
  const { activeVersionedLaunch, assignedHost } = await db.transaction(async (tx) => {
    await assertTaskLaunchUserAuthority(tx, projectId, viewer.userId, ["launchRun"]);
    const activeVersionedLaunch = await activeVersionedTaskLaunch(tx, projectId, viewer.taskId);
    const receipt = activeVersionedLaunch?.receipt;
    const host = schemaModule.executionHosts;
    const [assignedHost] = receipt?.kind === "bound"
      ? await tx.select({ id: host.id, displayName: host.displayName }).from(host).where(eq(host.id, receipt.actualExecutionHostId))
      : [];
    return { activeVersionedLaunch, assignedHost };
  });

  return {
    options: {
      ...options,
      ...(activeVersionedLaunch ? { activeVersionedLaunch } : {}),
      ...(assignedHost ? { assignedHost } : {}),
      ...(slotLimitMissing ? { executionHostSlotLimitMissing: true } : {}),
      ...(previewFence && !versioned
        ? {
            settingsToken: bindTaskLaunchPlacementToken(
              composeTaskLaunchSettingsToken(previewFence.metadataToken, assets),
              placement,
            ),
          }
        : {}),
      ...(placement
        ? {
            executionHostSelection: placement.selection,
            executionHostOptions: placement.hostOptions,
          }
        : {}),
      ...(versionedPreview ? {
        settingsToken: versionedPreview.settingsToken, placementV2: versionedPreview.placement,
      } : {}),
      ...(versioned || enrolledChoices.length ? { enrolledChoices, selectedHostRunner } : {}),
      ...branchPage,
      availablePackageVersions,
    },
    selectedFlowRevisionId: options.selectedFlowRevisionId,
    enabledFlowRevisionId: options.enabledFlowRevisionId,
  };
}
