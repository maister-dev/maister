import "server-only";

import type { Db as ExecutionDb } from "@/lib/execution-host/db";
import type { LocalScratchLaunch } from "./launch-commit";
import type { ReserveMessage } from "@/lib/tokens/operator-admission";
import type { AmbientMemoryBundle } from "@/lib/brain/ambient-context";
import type {
  RunStatus,
  ScratchDialogStatus,
  ScratchPlanMode,
  ScratchReasoningEffort,
  ScratchWorkMode,
} from "@/lib/db/schema";
import type { SendPromptInput } from "@/lib/execution-host";
import type { ScratchPromptOwner } from "./prompt-owner";
import type { ScratchCreateOwner } from "@/lib/execution-host/create-owner-contract";
import type { ScratchPromptIntent } from "./prompt-intent";
import type { ScratchExecution } from "./events";
import type { CapabilityAgent } from "@/lib/config.schema";
import type {
  ScratchLaunchInput,
  ScratchMessageInput,
  ScratchUploadedFileInput,
} from "@/lib/scratch-runs/types";
import type { PromptStopReason } from "@/lib/execution-host";
import type { PreparedSteer } from "@/lib/execution-host/client";
import type { FlowAssistantFocus } from "@/lib/studio/flow-assistant/context";
import type {
  FlowActionResultPayload,
  FlowAssistantIntent,
} from "@/lib/studio/flow-assistant/protocol";
import type { ScratchVisibility } from "@/lib/scratch-runs/visibility-contract";

import { createHash, randomUUID } from "node:crypto";
import path from "node:path";

import { and, asc, desc, eq, inArray, isNull, or, sql } from "drizzle-orm";
import pino from "pino";

import { canonicalCommandJson } from "../../../runtime/command-json";
import { MAX_OBJECT_RESPONSE_BYTES } from "../../../runtime/object-transfer-windows";
import { PROJECT_DEFAULT_RUNNER_READINESS } from "../../../runtime/execution-host-project-binding";

import { captureOptionalRunIsolation } from "@/lib/execution-isolation/optional-capture";
import {
  assertScratchCreateContinuation,
  completeOwnedScratchCreate,
  ScratchCreateHandoffPending,
} from "./create-continuation";
import {
  assertScratchBranchFiles,
  loadScratchBranchHistory,
  materializeScratchBranchContext,
  persistScratchBranchHistory,
  readQueuedBranchLaunchPayload,
  readStagedBranchUploads,
  type ScratchCheckpointBranch,
} from "./branch-history";
import {
  findScratchLaunchReplay,
  scratchLaunchIdentity,
} from "./launch-replay";
import {
  assembleScratchTurnPrompt,
  resolveScratchWorkspaceSkillsPrompt,
  toScratchWorkspaceTarget,
  type ScratchWorkspaceTarget,
} from "./prompt-assembly";
import { assertScratchBranchAdmission } from "./branch-authorization";
import {
  applyScratchCheckpointTree,
  resolveScratchCheckpointParent,
} from "./checkpoint-worktree";
import {
  claimLocalScratchCreate,
  prepareOwnedScratchCreate,
} from "./owned-create-dispatch";
import { scratchQuestionFacade } from "./question-facade";
import { issueScratchKnowledgeFacade } from "./knowledge-credential";
import {
  requireScratchFileSupport,
  throwScratchFileCapabilityRefusal,
} from "./workspace-files";

import { readActiveDeliveryLease } from "@/lib/execution-host/enrollment/session-lease";
import { requireLocalProjectPath } from "@/lib/project-source";
import { pgErrorOf } from "@/lib/db/pg-error";
import { canSteerPrompt } from "@/lib/execution-host/steer-admission";
import { evaluateHostCapability } from "@/lib/execution-host/capability-decision";
import {
  resolveAmbientMemoryEnabled,
  resolveLaunchBrainContext,
} from "@/lib/brain/ambient-config";
import {
  assembleAmbientMemoryContext,
  assertAmbientDeliveryCanBeOmitted,
  type AssembleAmbientContextInput,
} from "@/lib/brain/ambient-context";
import { replayConflict } from "@/lib/brain/ambient-evidence";
import { unavailableKnowledgeReference } from "@/lib/brain/knowledge-restrictions";
import { HYBRID_RANKER_VERSION } from "@/lib/brain/hybrid-search";
import {
  authorizeScratchAmbientSources,
  scratchAmbientSources,
} from "@/lib/brain/scratch-ambient-sources";
import { authorizeRunsKnowledgeDisclosure } from "@/lib/brain/knowledge-run-disclosure";
import { readProductArtifactTarget } from "@/lib/product-workspace/artifact-target";
import { productScratchFacade } from "@/lib/product-workspace/scratch-publication-capability";
import {
  productScratchPrompt,
  readProductScratchInitialSource,
} from "@/lib/product-workspace/scratch-source";
import { eligibleProjectImport } from "@/lib/project-dependencies/eligible-imports";
import { currentBudgetTermination } from "@/lib/runs/budget-termination";
import { assertRuntimeObjectsReferenceable } from "@/lib/execution-host/runtime-object-holds";
import { configuredSelectedExecutionEndpoint } from "@/lib/execution-host/selected-endpoint";
import { hostForSelection } from "@/lib/execution-host/resolver";
import { reserveRunHostCapacity } from "@/lib/execution-host/host-capacity";
import {
  assertDirectHostScratchAdmission,
  assertInteractiveProjectPlacement,
  prepareInteractiveProjectPlacement,
  selectInteractiveProjectHost,
} from "@/lib/execution-host/project-placement";
import { runEventWakeBus } from "@/lib/execution-host/events/run-wake";
import {
  buildScratchPreCreateIntent,
  computeScratchSetupDigest,
  SCRATCH_PRE_CREATE_LEASE_MS,
  persistScratchTurnInputCaptureInTx,
  prepareHostOwnedScratchSetup,
  SCRATCH_PRE_CREATE_DEADLINE_MS,
} from "@/lib/scratch-runs/launch-commit";
import {
  abandonScratchTurnInputCapture,
  assertScratchPublicationOwner,
  publishScratchTurnInputCaptureById,
} from "@/lib/scratch-runs/input-publication";
import {
  assertScratchMessageIdempotencyKeys,
  compareScratchMessageReplay,
  computeScratchMessageRequestDigest,
  computeScratchTurnManifestDigest,
  normalizeScratchTurnInputs,
} from "@/lib/scratch-runs/canonical-input";
import { resolveScratchEffectivePlacement } from "@/lib/scratch-runs/placement";
import { transportForExecutionHost } from "@/lib/execution-host/default-transport";
import {
  assertPinnedHostInProjectScope,
  assertProjectExecutionHost,
} from "@/lib/execution-host/project-preference";
import {
  observeSelectedWorkspaceRevision,
  reserveHostWorkspace,
  usesHostWorkspacePreparation,
} from "@/lib/execution-host/workspace-preparation";
import { contentDigest } from "@/lib/evaluations/digest";
import { SessionCreatePending } from "@/lib/execution-host/owned-session-create";
import { PromptIncarnationPending } from "@/lib/execution-host/prompt-incarnation";
import {
  requireActiveSession,
  requireGlobalRole,
  requireProjectAction,
  requireProjectActionForUser,
} from "@/lib/authz";
import { ensureLocalPackageGitExclude } from "@/lib/local-packages/git";
import {
  assertEditorHoldsLock,
  assertHoldsLock,
} from "@/lib/local-packages/lock";
import { assertLocalPackageAssistantActor } from "@/lib/scratch-runs/authorization";
import {
  authorizeProjectScratchRun,
  unavailableScratchRun,
} from "@/lib/scratch-runs/visibility";
import {
  assertAddressedScratchBaseVisible,
  PRIVATE_SCRATCH_BRANCH_PREFIX,
  resolveVisibleProjectBase,
} from "@/lib/scratch-runs/project-git-visibility";
import { projectRunnerRevision } from "@/lib/acp-runners/readiness";
import {
  defaultRunSessionValues,
  resolveRunner,
  type RunnerCatalogEntry,
} from "@/lib/acp-runners/resolve";
import {
  loadAddressedRunnerCatalog,
  loadRunnerCatalog,
} from "@/lib/acp-runners/catalog";
import { lockProjectWriteGrant } from "@/lib/project-action-authority";
import { loadActiveRunSession } from "@/lib/runs/active-run-session";
import {
  mergeRunnerAdapterLaunch,
  runnerExecutorInput,
  runnerSupervisorInput,
} from "@/lib/acp-runners/spawn-intent";
import {
  materializeAdapterCapabilityHome,
  materializeFlowAuthoringSkill,
} from "@/lib/capabilities/adapter-home";
import {
  materializeCapabilityProfile,
  prepareAddressedCapabilityProfile,
} from "@/lib/capabilities/materialize";
import {
  appendPackageSkillsPrompt,
  workspacePackageSkillsPrompt,
} from "@/lib/capabilities/package-skills";
import { gateAndOverlayMcpServers } from "@/lib/mcp/materialization-gate";
import { resolveCapabilityProfile } from "@/lib/capabilities/resolver";
import { loadScratchCapabilityCatalog } from "@/lib/capabilities/scratch-catalog";
import { getDb } from "@/lib/db/client";
import * as schemaModule from "@/lib/db/schema";
import { isMaisterError, MaisterError } from "@/lib/errors";
import { isHostPressureFailure } from "@/lib/execution-host/host-pressure";
import {
  buildFlowAssistantContext,
  buildFlowAssistantFollowUpContext,
} from "@/lib/studio/flow-assistant/context";
import { normalizeFlowAssistantIntent } from "@/lib/studio/flow-assistant/protocol";
import {
  applyJournalledFlowAssistantTurnAction,
  postProcessFlowAssistantTurn,
} from "@/lib/studio/flow-assistant/turn";
import { worktreesRoot } from "@/lib/instance-config";
import {
  assertAssistantCapacityAvailable,
  assertAssistantCapacityAvailableInTransaction,
  assertScratchCapacityAvailable,
  assertScratchCapacityAvailableInTransaction,
} from "@/lib/scheduler";
import {
  metadataAttachmentRow,
  safeUploadFileName,
  scratchUploadLogicalName,
  promptAttachmentOrder,
  scratchPromptContentBlocks,
  uploadedFileMetadata,
  validateScratchAttachments,
} from "@/lib/scratch-runs/attachments";
import {
  abandonScratchQuestionRebind,
  commitScratchQuestionRebind,
  isTransientRebindFailure,
  rebindScratchQuestionMediaForEpoch,
  type ScratchQuestionRebind,
  rebindScratchTurnUploadsForEpoch,
} from "@/lib/scratch-runs/epoch-rebind";
import {
  claimAddressedRunStop,
  hasPendingStopBlockingCommands,
  settleAddressedWorkloadStops,
  STOP_BLOCKING_COMMAND_KINDS,
} from "@/lib/execution-host/workspace-stop";
import {
  cleanupAbandonedProvisionalObjects,
  retireScratchCapturesInTx,
  settleScratchTerminalInTx,
  type AbandonedProvisionalObjectBatch,
} from "@/lib/scratch-runs/pending-settlement";
import {
  deterministicRuntimeObjectId,
  publishRuntimeObject,
} from "@/lib/execution-host/runtime-objects";
import {
  normalizeScratchPrompt,
  sendScratchPromptAndProjectEvents,
} from "@/lib/scratch-runs/events";
import {
  lockScratchRunRows,
  readScratchDialogStatus,
} from "@/lib/scratch-runs/turn-completion";
import {
  decoratePromptForPlanMode,
  deriveScratchBranchName,
  planModeToWorkMode,
  scratchNameFallback,
  scratchStepId,
  workModeToPlanMode,
} from "@/lib/scratch-runs/launch";
import {
  launchProgress,
  type LaunchProgressEvent,
} from "@/lib/runs/launch-progress";
import {
  appendScratchMessage,
  userScratchMessageDraft,
} from "@/lib/scratch-runs/messages";
import { cleanupLocalPackageAssistantMaterialization } from "@/lib/scratch-runs/local-package-materialization";
import {
  closeOpenScratchPermissions,
  closeTerminalScratchPermissions,
} from "@/lib/scratch-runs/open-permissions";
import {
  isYieldedScratchTurn,
  ScratchPromptContinuationPending,
  ScratchPromptQuarantined,
} from "@/lib/scratch-runs/prompt-owner";
import {
  freezeScratchPromptIntent,
  prepareScratchPromptAuthoring,
  scratchOwnerFromIntent,
} from "@/lib/scratch-runs/prompt-intent";
import {
  assertScratchCanAcceptUserMessage,
  dialogStatusAfterSupervisorStop,
  isTerminalScratchDialogStatus,
  runStatusForDialogStatus,
} from "@/lib/scratch-runs/state";
import {
  createExecutionHosts,
  isFencedError,
  localHost,
  mintPlacement,
  publishCapabilityBundle,
  type BoundClient,
  type ExecutionHosts,
  type HostAdminClient,
} from "@/lib/execution-host";
import { executionDataPlaneModeForHost } from "@/lib/execution-host/data-plane-capabilities";
import {
  settleSteerCommand,
  steerRefusalReason,
} from "@/lib/execution-host/steer-settlement";
import { emitDomainEvent } from "@/lib/domain-events/outbox";
import { causeReason } from "@/lib/domain-events/taxonomy";
import { emitWebhookEvent } from "@/lib/webhooks/outbox";
import {
  addWorktree,
  branchExists,
  currentBranchName,
  headCommit,
  removeBranch,
  removeWorktree,
} from "@/lib/worktree";

// FIXME(any): dual drizzle-orm peer-dep variants.
const {
  capabilityImports,
  executionAssignments,
  executionCommands,
  localPackages,
  platformAcpRunners,
  platformRuntimeSettings,
  projects,
  runs,
  runMessages,
  runSessionIncarnations,
  runSessions,
  scratchAttachments,
  scratchCapabilityProfiles,
  scratchRuns,
  scratchTurnInputBytes,
  scratchTurnInputCaptures,
  scratchTurnInputItems,
  tasks,
  workspaces,
} = schemaModule as unknown as Record<string, any>;

// FIXME(any): dual drizzle-orm peer-dep variants.
type Db = any;

type ScratchResolvedRunner = {
  resolution: ReturnType<typeof resolveRunner>;
  executor: {
    id: string;
    agent: CapabilityAgent;
    model: string;
    executorRefId: string;
    env: null;
  };
};

const log = pino({
  name: "scratch-service",
  level: process.env.LOG_LEVEL ?? "info",
});

const scratchPlacementRefusals = new Set<string>([
  "launch_execution_host_capacity",
  "launch_execution_host_unavailable",
  "launch_execution_host_draining",
  "host_pressured",
  "launch_runner_readiness_required",
  "project_binding_required",
  ...PROJECT_DEFAULT_RUNNER_READINESS.filter((reason) => reason !== "ready"),
]);

async function resolveScratchCompanyId(
  db: Db,
  userId: string | null,
): Promise<string | null> {
  if (!userId) return null;
  if (typeof (db as { execute?: unknown }).execute !== "function") return null;

  const rows = await db.execute(sql`
    SELECT company_id
    FROM company_grants
    WHERE principal_type = 'user'
      AND principal_id = ${userId}
      AND action = 'knowledge:read'
      AND revoked_at IS NULL
    LIMIT 1
  `);

  return rows &&
    Array.isArray(rows.rows) &&
    typeof rows.rows[0]?.company_id === "string"
    ? rows.rows[0].company_id
    : null;
}

export async function assembleScratchAmbientContext(args: {
  db: Db;
  runId: string;
  projectId: string | null;
  projectSlug?: string | null;
  brainContext: boolean | null;
  userId: string | null;
  queryText: string;
  scratchMessageId: string;
  scratchTurnSeq: number;
  persistSnapshot: boolean;
}): Promise<AmbientMemoryBundle | null> {
  const trimmed = args.queryText.trim();
  const anchor = {
    surface: "scratch" as const,
    projectId: args.projectId,
    runId: args.runId,
    scratchMessageId: args.scratchMessageId,
    scratchTurnSeq: args.scratchTurnSeq,
  };

  if (typeof (args.db as { execute?: unknown }).execute !== "function")
    return null;
  if (!trimmed || !args.userId) {
    await assertAmbientDeliveryCanBeOmitted(args.db, anchor, trimmed);

    return null;
  }

  const policy = await resolveAmbientMemoryEnabled(args.db, {
    projectId: args.projectId,
    runOverride: args.brainContext,
  });

  if (!policy.effective) {
    log.debug(
      {
        runId: args.runId,
        scratchMessageId: args.scratchMessageId,
        projectId: args.projectId,
        skippedReason: "ambient_disabled",
      },
      "[ScratchService.ambient] skipped scratch ambient context",
    );

    await assertAmbientDeliveryCanBeOmitted(args.db, anchor, trimmed);

    return null;
  }

  const companyId = await resolveScratchCompanyId(args.db, args.userId);

  if (!args.projectId && !companyId) {
    log.debug(
      {
        runId: args.runId,
        scratchMessageId: args.scratchMessageId,
        skippedReason: "no_authorized_scope",
      },
      "[ScratchService.ambient] skipped scratch ambient context",
    );

    await assertAmbientDeliveryCanBeOmitted(args.db, anchor, trimmed);

    return null;
  }

  const input: AssembleAmbientContextInput = {
    db: args.db,
    anchor,
    actor: { type: "user", id: args.userId, userId: args.userId },
    queryText: trimmed,
    ...(args.projectId
      ? {
          projectScopes: [
            {
              projectId: args.projectId,
              ...(args.projectSlug ? { slug: args.projectSlug } : {}),
            },
          ],
        }
      : {}),
    ...(companyId ? { companyScope: { companyId } } : {}),
    persistSnapshot: false,
  };
  const bundle = await assembleAmbientMemoryContext(input);

  if (args.persistSnapshot && bundle.facts.length > 0) {
    const snapshotId = await args.db.transaction((tx: Db) =>
      persistScratchAmbientSnapshotInTx(tx, { ...args, bundle }),
    );

    return snapshotId ? { ...bundle, snapshotId } : null;
  }

  log.info(
    {
      runId: args.runId,
      scratchMessageId: args.scratchMessageId,
      scratchTurnSeq: args.scratchTurnSeq,
      projectId: args.projectId,
      companyId,
      snapshotId: bundle.snapshotId,
      factCount: bundle.facts.length,
      retrievalMode: bundle.retrievalMode,
      skippedReason: bundle.skippedReason ?? null,
    },
    "[ScratchService.ambient] scratch ambient context prepared",
  );

  return bundle;
}

export async function persistScratchAmbientSnapshotInTx(
  tx: Db,
  args: {
    runId: string;
    projectId: string | null;
    userId: string | null;
    scratchMessageId: string;
    scratchTurnSeq: number;
    bundle: AmbientMemoryBundle | null;
  },
): Promise<string | null> {
  const { bundle } = args;

  if (
    !bundle ||
    bundle.facts.length === 0 ||
    typeof (tx as { execute?: unknown }).execute !== "function"
  ) {
    return null;
  }

  if (!args.userId)
    throw new MaisterError(
      "UNAUTHORIZED",
      "Scratch memory needs a current sender",
    );
  const sources = scratchAmbientSources(bundle.returnedItems);
  const current = await tx.execute(sql`
    SELECT ambient_sources FROM scratch_runs WHERE run_id=${args.runId} FOR UPDATE
  `);
  const existing: unknown = current.rows[0]?.ambient_sources ?? [];

  if (!Array.isArray(existing)) throw unavailableKnowledgeReference();
  const merged = [...existing, ...sources];

  if (
    !bundle.snapshotId &&
    merged.length > 256 &&
    new Set(merged.map((source) => canonicalCommandJson(source))).size > 256
  ) {
    log.info(
      { runId: args.runId, reason: "knowledge_reference_budget_exceeded" },
      "Scratch omitted new ambient memory at the source limit",
    );

    return null;
  }
  try {
    const checked = await authorizeScratchAmbientSources(
      tx,
      { kind: "user", userId: args.userId },
      merged,
    );

    if (!bundle.snapshotId && checked.visited.length > 256) {
      log.info(
        { runId: args.runId, reason: "knowledge_reference_budget_exceeded" },
        "Scratch omitted new ambient memory at the source limit",
      );

      return null;
    }
  } catch (error) {
    if (
      isMaisterError(error) &&
      error.details?.reason === "knowledge_reference_budget_exceeded"
    ) {
      if (bundle.snapshotId) throw replayConflict();
      log.info(
        { runId: args.runId, reason: error.details.reason },
        "Scratch omitted new ambient memory at the source limit",
      );

      return null;
    }
    throw error;
  }
  const effectiveEmbeddingModel =
    bundle.retrievalMode === "hybrid" ? bundle.embeddingModel : null;
  const effectiveRetrievalMode =
    effectiveEmbeddingModel !== null ? "hybrid" : "lexical-only";

  const inserted = await tx.execute(sql`
    INSERT INTO brain_snapshots (
      id, project_id, company_id, run_id, node_attempt_id,
      surface, librarian_turn_id, space_discussion_turn_id,
      scratch_message_id, scratch_turn_seq,
      actor_type, actor_id, trigger,
      query, query_hash, retrieval_mode, embedding_model,
      returned_items, rendered_chars, scope_counts, ranker_version
    )
    VALUES (
      ${randomUUID()}, ${args.projectId}, ${null}, ${args.runId}, ${null},
      'scratch', ${null}, ${null},
      ${args.scratchMessageId}, ${args.scratchTurnSeq},
      'user', ${args.userId}, 'ambient',
      ${bundle.query}, ${bundle.queryHash}, ${effectiveRetrievalMode}, ${effectiveEmbeddingModel},
      ${JSON.stringify(bundle.returnedItems)}::jsonb, ${bundle.renderedChars},
      ${JSON.stringify(bundle.scopeCounts)}::jsonb, ${HYBRID_RANKER_VERSION}
    )
    ON CONFLICT DO NOTHING
    RETURNING id
  `);

  const insertedId: unknown = inserted.rows[0]?.id;
  const snapshotId =
    typeof insertedId === "string"
      ? insertedId
      : (
          await tx.execute(sql`
    SELECT id FROM brain_snapshots WHERE run_id=${args.runId} AND scratch_message_id=${args.scratchMessageId}
      AND trigger='ambient' AND surface='scratch' AND actor_type='user' AND actor_id=${args.userId}
      AND project_id IS NOT DISTINCT FROM ${args.projectId} AND query_hash=${bundle.queryHash}
      AND returned_items=${JSON.stringify(bundle.returnedItems)}::jsonb
  `)
        ).rows[0]?.id;

  if (typeof snapshotId !== "string") {
    throw replayConflict();
  }
  await tx.execute(sql`
    UPDATE scratch_runs SET ambient_sources = (
      SELECT jsonb_agg(DISTINCT source ORDER BY source) FROM jsonb_array_elements(
        COALESCE(scratch_runs.ambient_sources, '[]'::jsonb) || ${JSON.stringify(sources)}::jsonb
      ) source
    ) WHERE run_id=${args.runId}
  `);

  return snapshotId;
}

export type ScratchRunResponse = {
  runId: string;
  dialogUrl: string;
  actionResult?: FlowActionResultPayload | null;
  status: {
    runId: string;
    projectId: string;
    name: string | null;
    runStatus: RunStatus;
    dialogStatus: ScratchDialogStatus;
    branchName: string;
    baseBranch: string;
    baseCommit: string;
    targetBranch: string | null;
    workMode: ScratchWorkMode;
    reasoningEffort: ScratchReasoningEffort;
    planMode: ScratchPlanMode;
    visibility: ScratchVisibility;
  };
};

export type ScratchMessageResponse = {
  ok: true;
  messageId: string;
  sequence: number;
  dialogStatus: ScratchDialogStatus;
  // ADR-182: present on the prompt arm only; a steered or queued message
  // answers at acceptance, before any turn ends.
  stopReason?: PromptStopReason;
  delivery?: ScratchMessageDelivery;
  actionResult?: FlowActionResultPayload | null;
};

export type ScratchMessageDelivery = "prompted" | "steered" | "queued";

function launchResponse(args: {
  runId: string;
  projectId: string;
  name: string | null;
  runStatus: RunStatus;
  dialogStatus: ScratchDialogStatus;
  branchName: string;
  baseBranch: string;
  baseCommit: string;
  targetBranch: string | null;
  workMode: ScratchWorkMode;
  reasoningEffort: ScratchReasoningEffort;
  planMode: ScratchPlanMode;
  visibility: ScratchVisibility;
}): ScratchRunResponse {
  return {
    runId: args.runId,
    dialogUrl: `/scratch-runs/${args.runId}`,
    status: {
      runId: args.runId,
      projectId: args.projectId,
      name: args.name,
      runStatus: args.runStatus,
      dialogStatus: args.dialogStatus,
      branchName: args.branchName,
      baseBranch: args.baseBranch,
      baseCommit: args.baseCommit,
      targetBranch: args.targetBranch,
      workMode: args.workMode,
      reasoningEffort: args.reasoningEffort,
      planMode: args.planMode,
      visibility: args.visibility,
    },
  };
}

function messageResponse(args: {
  messageId: string;
  sequence: number;
  dialogStatus: ScratchDialogStatus;
  stopReason?: PromptStopReason;
  delivery?: ScratchMessageDelivery;
  actionResult?: FlowActionResultPayload | null;
}): ScratchMessageResponse {
  const response: ScratchMessageResponse = {
    ok: true,
    messageId: args.messageId,
    sequence: args.sequence,
    dialogStatus: args.dialogStatus,
  };

  if (args.stopReason !== undefined) response.stopReason = args.stopReason;
  if (args.delivery !== undefined) response.delivery = args.delivery;

  if (args.actionResult !== undefined) {
    response.actionResult = args.actionResult;
  }

  return response;
}

async function loadProject(db: Db, projectId: string) {
  const rows = await db
    .select()
    .from(projects)
    .where(eq(projects.id, projectId));
  const project = rows[0];

  if (!project || project.archivedAt) {
    throw new MaisterError("PRECONDITION", `project not found: ${projectId}`);
  }

  return project;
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

function runnerCatalogEntry(row: Record<string, any>): RunnerCatalogEntry {
  return {
    id: row.id,
    adapter: row.adapter,
    capabilityAgent: row.capabilityAgent,
    model: row.model,
    env: row.env,
    provider: row.provider,
    providerKind: runnerProviderKind(row.provider),
    permissionPolicy: row.permissionPolicy,
    enabled: row.enabled,
    ready: row.readinessStatus === "Ready",
  };
}

async function resolveScratchRunner(
  db: Db,
  body: ScratchLaunchInput,
  project: typeof projects.$inferSelect,
  runners: readonly RunnerCatalogEntry[],
): Promise<ScratchResolvedRunner> {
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

  const resolution = resolveRunner({
    launchOverrideRunnerId: body.runnerId,
    step: { runnerId: null },
    projectFlow: { defaultRunnerId: null },
    platformFlow: { defaultRunnerId: null },
    project: { defaultRunnerId: project.defaultRunnerId },
    platform: { defaultRunnerId: platformRuntime.defaultRunnerId },
    runners,
  });

  return {
    resolution,
    executor: {
      id: resolution.runnerId,
      agent: resolution.capabilityAgent as CapabilityAgent,
      model: resolution.runnerSnapshot.model,
      executorRefId: resolution.runnerId,
      env: null,
    },
  };
}

async function validateLinkedTask(
  db: Db,
  linkedTaskId: string | undefined,
  projectId: string,
): Promise<void> {
  if (!linkedTaskId) return;

  const rows = await db
    .select()
    .from(tasks)
    .where(and(eq(tasks.id, linkedTaskId), eq(tasks.projectId, projectId)));

  if (rows.length === 0) {
    throw new MaisterError(
      "PRECONDITION",
      `linked task ${linkedTaskId} is not in project ${projectId}`,
    );
  }
}

function resolveScratchBranch(args: {
  body: ScratchLaunchInput;
  project: Readonly<{ branchPrefix: string; slug: string }>;
  runId: string;
  visibility: ScratchVisibility;
}): string {
  const requested = args.body.branchName?.trim() ?? "";

  if (args.visibility === "private") {
    if (requested) {
      throw new MaisterError(
        "PRECONDITION",
        "Private Scratch uses a managed branch",
        { details: { reason: "private_scratch_managed_branch" } },
      );
    }

    return `${PRIVATE_SCRATCH_BRANCH_PREFIX}${args.runId}`;
  }
  if (requested.length > 0) return requested;

  return deriveScratchBranchName({
    branchPrefix: args.project.branchPrefix,
    projectSlug: args.project.slug,
    requestedName: args.body.name,
    runId: args.runId,
  });
}

function scratchPolicy(body: {
  workMode?: ScratchWorkMode;
  planMode?: ScratchPlanMode;
  reasoningEffort?: ScratchReasoningEffort;
}): {
  workMode: ScratchWorkMode;
  reasoningEffort: ScratchReasoningEffort;
  planMode: ScratchPlanMode;
} {
  const workMode = body.workMode ?? planModeToWorkMode(body.planMode ?? "off");
  const reasoningEffort = body.reasoningEffort ?? "high";

  return {
    workMode,
    reasoningEffort,
    planMode: workModeToPlanMode(workMode),
  };
}

function storedAttachmentValues(args: {
  metadataAttachments: ReturnType<typeof metadataAttachmentRow>[];
  uploadedAttachments: ReturnType<typeof uploadedFileMetadata>[];
  runId: string;
  messageId: string | null;
  ordinalOffset?: number;
}) {
  const offset = args.ordinalOffset ?? 0;

  return [...args.metadataAttachments, ...args.uploadedAttachments].map(
    (attachment, index) => ({
      id: randomUUID(),
      runId: args.runId,
      messageId: args.messageId,
      ordinal: attachment.ordinal ?? offset + index,
      runtimeObjectId:
        attachment.kind === "uploaded_file"
          ? (attachment.runtimeObjectId ?? attachment.value)
          : null,
      kind: attachment.kind,
      label: attachment.label,
      value: attachment.value,
      fileName: attachment.fileName,
      mimeType: attachment.mimeType,
      byteSize: attachment.byteSize,
      sha256: attachment.sha256,
      storagePath: attachment.storagePath,
      sourceProvenance: attachment.sourceProvenance ?? null,
    }),
  );
}

function uploadedObjectIds(
  attachments: ReturnType<typeof storedAttachmentValues>,
): string[] {
  return attachments
    .filter((attachment) => attachment.kind === "uploaded_file")
    .map((attachment) => attachment.value);
}

async function storeUploadedFiles(args: {
  client: BoundClient;
  runId: string;
  messageId: string | null;
  scope: string;
  files: readonly ScratchUploadedFileInput[];
}): Promise<ReturnType<typeof uploadedFileMetadata>[]> {
  if (args.files.length === 0) return [];

  const safeNames = new Set<string>();

  for (const file of args.files) {
    const fileName = safeUploadFileName(file.fileName);

    if (safeNames.has(fileName)) {
      throw new MaisterError(
        "PRECONDITION",
        "Duplicate upload filename in turn",
        { details: { reason: "invalid_file_reference" } },
      );
    }
    if (file.byteSize !== file.bytes.byteLength) {
      throw new MaisterError(
        "PRECONDITION",
        "Uploaded file byte size does not match content",
        { details: { reason: "file_limit_exceeded" } },
      );
    }
    safeNames.add(fileName);
  }

  const attachments: ReturnType<typeof uploadedFileMetadata>[] = [];

  for (let index = 0; index < args.files.length; index++) {
    const source = args.files[index]!;
    const fileName = safeUploadFileName(source.fileName);
    const sha256 = createHash("sha256").update(source.bytes).digest("hex");

    try {
      const published = await publishRuntimeObject({
        client: args.client,
        objectId: deterministicRuntimeObjectId({
          runId: args.runId,
          sourceKey: `scratch-upload:${args.scope}:${fileName}`,
          sha256,
        }),
        kind: "attachment",
        logicalName: scratchUploadLogicalName({
          scope: args.scope,
          fileName,
        }),
        mimeType: source.mimeType || "application/octet-stream",
        retentionClass: "run",
        bytes: source.bytes,
        allowScratchUploadPrefix: true,
      });
      const attachment = uploadedFileMetadata({
        file: source,
        objectId: published.objectId,
      });

      attachments.push(attachment);
      log.info(
        {
          runId: args.runId,
          messageId: args.messageId,
          ordinal: index,
          byteSize: attachment.byteSize,
          objectId: published.objectId,
        },
        "scratch upload published",
      );
    } catch (err) {
      await Promise.all(
        attachments.map(async (attachment) => {
          try {
            await args.client.deleteRuntimeObject({
              objectId: attachment.value,
              generation: 1,
            });
          } catch (cleanupError) {
            log.warn(
              {
                runId: args.runId,
                messageId: args.messageId,
                objectId: attachment.value,
                code: isMaisterError(cleanupError)
                  ? cleanupError.code
                  : "CRASH",
              },
              "scratch upload compensation failed",
            );
          }
        }),
      );
      log.error(
        {
          runId: args.runId,
          messageId: args.messageId,
          ordinal: index,
          code: isMaisterError(err) ? err.code : "EXECUTOR_UNAVAILABLE",
        },
        "scratch upload publish failed",
      );
      if (isMaisterError(err)) throw err;
      throw new MaisterError(
        "EXECUTOR_UNAVAILABLE",
        "Failed to publish uploaded attachment",
        { details: { reason: "transfer_interrupted" } },
      );
    }
  }

  return attachments;
}

function downgradeNotes(
  profile: ReturnType<typeof resolveCapabilityProfile>,
): Record<string, unknown> | null {
  if (profile.downgraded.length === 0) return null;

  return {
    downgraded: profile.downgraded.map((entry) => ({
      kind: entry.kind,
      capabilityRefId: entry.capabilityRefId,
      reason: entry.reason,
    })),
  };
}

export async function markScratchCrashed(args: {
  db?: Db;
  runId: string;
  err: unknown;
  expectedAssignmentId?: string;
  budgetTerminationId?: string;
  executionHosts?: ExecutionHosts;
  // Cost-budget governance: a budget-kill is a DELIBERATE terminal, not a crash,
  // so it must be NON-recoverable (Recover gates on runs.status='Crashed'). With
  // `terminal:"failed"` the run goes terminal `Failed` (+ emits `run.failed`),
  // matching the flow/agent budget-terminate; the scratch dialog FSM has no
  // `Failed` state, so `dialog_status` stays `Crashed` (the scratch-UI terminal).
  terminal?: "crashed" | "failed";
  // Pre-create lease fencing for host-owned Scratch Runs: checked atomically
  // inside this transaction AFTER locking `runs ... FOR UPDATE` (canonical
  // `runs -> scratch_runs` lock order) so a stale lease holder or racing
  // deadline sweep can never kill a live/reclaimed Run or split its blocked
  // transition across transactions.
  preCreateFence?:
    | {
        mode: "claimed_for_create" | "pending_inputs" | "ready_for_create";
        leaseToken?: string | null;
      }
    | {
        mode: "create_failed";
        leaseToken?: string | null;
      };
}): Promise<{ applied: boolean }> {
  const db = args.db ?? getDb();
  const errorCode = isMaisterError(args.err) ? args.err.code : "CRASH";
  const runStatus = args.terminal === "failed" ? "Failed" : "Crashed";
  const eventKind = args.terminal === "failed" ? "run.failed" : "run.crashed";
  const errorMessage =
    args.terminal === "failed"
      ? "Scratch run failed"
      : "Scratch run terminated unexpectedly";
  const rawErrReason =
    isMaisterError(args.err) && typeof args.err.details?.reason === "string"
      ? args.err.details.reason
      : null;
  const safePreCreateReason =
    rawErrReason && /^[a-z0-9_]{1,128}$/i.test(rawErrReason)
      ? rawErrReason
      : null;
  const endedAt = new Date();
  const scratchUpdate: Record<string, unknown> = {
    dialogStatus: "Crashed",
    errorCode,
    errorMessage,
    updatedAt: endedAt,
    ...(args.preCreateFence
      ? {
          preCreateStage: "blocked",
          preCreateLeaseToken: null,
          preCreateLeaseExpiresAt: null,
          ...(safePreCreateReason
            ? {
                errorMetadata: {
                  reason: safePreCreateReason,
                  stage: args.preCreateFence.mode,
                },
              }
            : {}),
        }
      : {
          preCreateStage: sql`CASE WHEN ${scratchRuns.preCreateStage} IN ('pending_workspace','pending_inputs','ready_for_create','claimed_for_create') THEN 'blocked' ELSE ${scratchRuns.preCreateStage} END`,
          preCreateLeaseToken: null,
          preCreateLeaseExpiresAt: null,
        }),
  };

  let abandonedBatches: AbandonedProvisionalObjectBatch[] = [];

  const result = await db.transaction(async (tx: Db) => {
    const [run] = await tx
      .select()
      .from(runs)
      .where(eq(runs.id, args.runId))
      .for("update");

    if (run?.executionAssignmentId) {
      const [assignment] = await tx
        .select({
          state: executionAssignments.state,
          addressedStopRequestedAt:
            executionAssignments.addressedStopRequestedAt,
        })
        .from(executionAssignments)
        .where(eq(executionAssignments.id, run.executionAssignmentId))
        .for("share");

      if (
        assignment?.state === "active" &&
        assignment.addressedStopRequestedAt !== null
      ) {
        log.warn(
          { runId: args.runId, errorCode },
          "markScratchCrashed: active addressed stop pending — skipped",
        );

        return { applied: false };
      }
    }
    const budgetTermination = run
      ? await currentBudgetTermination(tx, run)
      : null;

    if (budgetTermination && budgetTermination.id !== args.budgetTerminationId)
      return { applied: false };
    if (
      args.budgetTerminationId &&
      budgetTermination?.id !== args.budgetTerminationId
    )
      return { applied: false };
    if (args.preCreateFence) {
      const [scratch] = await tx
        .select({
          preCreateStage: scratchRuns.preCreateStage,
          preCreateLeaseToken: scratchRuns.preCreateLeaseToken,
          dialogStatus: scratchRuns.dialogStatus,
        })
        .from(scratchRuns)
        .where(eq(scratchRuns.runId, args.runId))
        .for("update");

      if (!scratch) return { applied: false };
      const leaseMatches =
        args.preCreateFence.leaseToken === undefined ||
        scratch.preCreateLeaseToken === args.preCreateFence.leaseToken;
      const fenceMatches =
        args.preCreateFence.mode !== "create_failed"
          ? scratch.preCreateStage === args.preCreateFence.mode && leaseMatches
          : (scratch.preCreateStage === "claimed_for_create" && leaseMatches) ||
            (scratch.preCreateStage === "create_issued" &&
              scratch.dialogStatus === "Starting");

      if (!fenceMatches) {
        log.warn(
          {
            runId: args.runId,
            fenceMode: args.preCreateFence.mode,
            actualStage: scratch.preCreateStage,
            actualDialogStatus: scratch.dialogStatus,
          },
          "markScratchCrashed: pre-create lease fence mismatch — skipped",
        );

        return { applied: false };
      }

      // B3: Never terminate a Run from pre-create lease/deadline recovery once a
      // session.create command has already been durably admitted for this assignment.
      if (args.preCreateFence.mode !== "create_failed") {
        const assignmentId =
          args.expectedAssignmentId ?? run?.executionAssignmentId ?? null;
        const [existingCreate] = await tx
          .select({ id: executionCommands.id })
          .from(executionCommands)
          .where(
            and(
              eq(executionCommands.runId, args.runId),
              assignmentId
                ? eq(executionCommands.executionAssignmentId, assignmentId)
                : undefined,
              eq(executionCommands.kind, "session.create"),
            ),
          )
          .limit(1);

        if (existingCreate) {
          log.warn(
            {
              runId: args.runId,
              commandId: existingCreate.id,
            },
            "markScratchCrashed: session.create already admitted — refusing pre-create termination",
          );

          return { applied: false };
        }
      }
    }
    // CAS-before-write: only flip a still-live scratch run to Crashed. The
    // allow-list (never `!terminal`) lets the reconcile sweep crash a Running
    // scratch run, while a duplicate call on an already-terminal row is a
    // safe no-op that leaves the run record untouched. Only the CAS winner
    // stamps the scratch metadata.
    const rows = await tx
      .update(runs)
      .set({
        status: runStatus,
        endedAt,
        currentStepId: null,
        resumeStartedAt: null,
      })
      .where(
        and(
          eq(runs.id, args.runId),
          args.expectedAssignmentId
            ? eq(runs.executionAssignmentId, args.expectedAssignmentId)
            : undefined,
          inArray(runs.status, [
            "Pending",
            "Running",
            "NeedsInput",
            "NeedsInputIdle",
            "HumanWorking",
          ]),
        ),
      )
      .returning({ id: runs.id, projectId: runs.projectId });

    if (rows.length === 0) {
      log.warn(
        { runId: args.runId, errorCode },
        "markScratchCrashed: status-guard mismatch — already terminal or gone",
      );

      return { applied: false };
    }

    await tx
      .update(scratchRuns)
      .set(scratchUpdate)
      .where(eq(scratchRuns.runId, args.runId));
    abandonedBatches = await settleScratchTerminalInTx(tx, {
      runId: args.runId,
      releaseReason: args.terminal === "failed" ? "failed" : "crashed",
      captureReason: errorCode,
      now: endedAt,
    });

    // ADR-097: a project-less local-package assistant run has no project to
    // attribute domain/webhook events to (both require a non-null projectId,
    // and the consumers are project-scoped). Skip the emits for it; the run's
    // own scratch_runs/runs terminal rows are the record.
    if (rows[0].projectId) {
      const projectId = rows[0].projectId;

      await emitWebhookEvent({
        db: tx,
        type: eventKind,
        projectId,
        runId: args.runId,
        data: { errorCode },
      });

      await emitDomainEvent({
        db: tx,
        kind: eventKind,
        projectId,
        runId: args.runId,
        actor: { type: "system", id: null },
        // scratch runs are never delegated children
        parentRunId: null,
        payload: {
          runId: args.runId,
          taskId: null,
          flowId: null,
          runKind: "scratch",
          reason: errorCode ?? null,
        },
        cause: {
          code: errorCode,
          ...(isMaisterError(args.err) &&
          typeof args.err.details?.reason === "string"
            ? { reason: causeReason(args.err.details.reason) }
            : {}),
          source: "scratch",
        },
      });
    }

    return { applied: true };
  });

  if (result.applied && abandonedBatches.length > 0) {
    await cleanupAbandonedProvisionalObjects(db, abandonedBatches, {
      executionHosts: args.executionHosts,
    });
  }

  return result;
}

/** A prompt-admission fence timeout is a yield: the message stays persisted
 * and the dialog retryable. Logged once per yield at every scratch caller. */
export function noteScratchAdmissionYield(runId: string, err: unknown): void {
  if (err instanceof PromptIncarnationPending)
    log.warn(
      { runId, hostSessionId: err.details?.hostSessionId },
      "scratch-prompt-admission-yielded",
    );
}

export async function markScratchPromptRetryable(args: {
  db?: Db;
  runId: string;
  err: unknown;
  // The failed turn's `run_messages` row. It goes back to the queue at its own
  // `sequence` (ADR-182 A4) when the failure is the admission yield, so the
  // continuation worker's scratch arm sends it again oldest-first instead of
  // the operator having to resend it.
  messageId?: string | null;
  // The failure came before any prompt command existed (the queued dispatch
  // could not bind its host), so the row goes back like an admission yield.
  nothingIssued?: boolean;
}): Promise<{ requeued: boolean }> {
  const db = args.db ?? getDb();
  const errorCode = isMaisterError(args.err)
    ? args.err.code
    : "EXECUTOR_UNAVAILABLE";
  const errorMessage =
    args.err instanceof Error ? args.err.message : String(args.err);
  const hostPressured = isHostPressureFailure(args.err);
  const now = new Date();

  const outcome = await db.transaction(async (tx: Db) => {
    await lockScratchRunRows(tx, args.runId);

    const rows = await tx
      .select({
        dialogStatus: scratchRuns.dialogStatus,
        projectId: scratchRuns.projectId,
      })
      .from(scratchRuns)
      .where(eq(scratchRuns.runId, args.runId));
    const current = rows[0]?.dialogStatus as ScratchDialogStatus | undefined;

    // Fence: only an IN-FLIGHT prompt (dialogStatus Starting/Running) is
    // retryable. `session_ready` is emitted BEFORE the prompt is posted, so a
    // concurrent discard/stop/recover or a live supervisor event may already
    // have moved the run to a terminal / NeedsInput / WaitingForUser state while
    // the prompt was in flight — a late EXECUTOR_UNAVAILABLE must NOT resurrect
    // or clobber that newer state. The run lock serializes those writers;
    // the guard is re-read under it (sibling pattern:
    // applyScratchPromptCompletion / markScratchCrashed).
    // ADR-183: the host's park exits the session, and that event may idle the
    // dialog to WaitingForUser before this failure arrives. That is the same
    // retryable state, so the cause is still recorded — no status is touched.
    if (current === "WaitingForUser" && hostPressured) {
      await tx
        .update(scratchRuns)
        .set({
          errorCode,
          errorMessage,
          errorMetadata: { cause: "host_pressure" },
          updatedAt: now,
        })
        .where(eq(scratchRuns.runId, args.runId));

      return { requeued: false };
    }
    if (current !== "Starting" && current !== "Running") {
      log.warn(
        { runId: args.runId, dialogStatus: current ?? "(missing)", errorCode },
        "scratch prompt failed but dialog already moved; retryable marking skipped",
      );

      return null;
    }

    await tx
      .update(scratchRuns)
      .set({
        dialogStatus: "WaitingForUser",
        errorCode,
        errorMessage,
        // ADR-183 D-M3s: the host's outbox pressure ended this turn — the
        // dialog says so instead of showing a bare failure. ADR-184 amendment
        // 2026-09-28: so does a quarantine no feed will ever settle.
        errorMetadata: hostPressured
          ? { cause: "host_pressure" }
          : args.err instanceof ScratchPromptQuarantined
            ? {
                reason: "prompt_terminal_conflict",
                causeCode: args.err.causeCode,
              }
            : null,
        updatedAt: now,
      })
      .where(eq(scratchRuns.runId, args.runId));
    await tx
      .update(runs)
      .set({ status: "Running", currentStepId: scratchStepId() })
      .where(eq(runs.id, args.runId));

    // Only a turn that issued nothing returns its row — the admission yield,
    // or a queued dispatch that could not bind its host — so a re-drive mints
    // a fresh prompt command. After an issued command's unknown
    // or exhausted outcome, a re-send under the same logical key would only
    // re-attach to that command, which its own recovery settles. And only a
    // project dialog re-drives its queue: a local-package assistant turn is a
    // `package_*` owner bound to the operator's edit-lock generation, which no
    // background dispatcher holds (ADR-097, ADR-182 D-D5).
    if (
      !args.messageId ||
      !(args.err instanceof PromptIncarnationPending || args.nothingIssued) ||
      !rows[0]?.projectId
    )
      return { requeued: false };
    const moved = await tx
      .update(runMessages)
      .set({ delivery: "queued" })
      .where(
        and(
          eq(runMessages.id, args.messageId),
          eq(runMessages.runId, args.runId),
          eq(runMessages.role, "user"),
          or(
            eq(runMessages.delivery, "prompted"),
            isNull(runMessages.delivery),
          ),
        ),
      )
      .returning({ id: runMessages.id, sequence: runMessages.sequence });

    return { requeued: moved.length > 0, sequence: moved[0]?.sequence };
  });

  if (outcome) {
    log.warn(
      {
        runId: args.runId,
        errorCode,
        errorMessage,
        messageId: args.messageId ?? null,
        requeued: outcome.requeued,
        hostPressured,
      },
      "scratch prompt failed after message persistence; dialog left retryable",
    );
    if (outcome.requeued)
      log.info(
        {
          runId: args.runId,
          messageId: args.messageId,
          sequence: outcome.sequence,
          errorCode,
        },
        "scratch-message-returned-to-queue",
      );
  }

  return { requeued: outcome?.requeued ?? false };
}

const DEFINITIVE_LOCAL_PRE_CREATE_REASONS = new Set<string>([
  "run_unavailable",
  "knowledge_reference_unavailable",
  "workspace_preparation_changed",
  "workspace_preparation_refused",
  "workspace_input_changed",
  "workspace_input_unavailable",
  "workspace_protocol_unsupported",
  "runtime_object_missing",
  "runtime_object_integrity_mismatch",
  "invalid_file_reference",
  "file_limit_exceeded",
  "host_ineligible",
  "unsafe_to_retry",
  "project_git_source_unavailable",
]);

function isDefinitiveLocalPreCreateError(err: unknown): boolean {
  if (!isMaisterError(err)) return false;
  if (
    err.code === "CONFIG" ||
    err.code === "UNAUTHORIZED" ||
    err.code === "ACCOUNT_INACTIVE" ||
    err.code === "PASSWORD_CHANGE_REQUIRED"
  ) {
    return true;
  }
  const reason =
    typeof err.details?.reason === "string" ? err.details.reason : null;

  if (err.code === "CONFLICT") {
    return reason !== "transfer_interrupted" && reason !== "pending_recovery";
  }

  return (
    err.code === "PRECONDITION" &&
    reason !== null &&
    DEFINITIVE_LOCAL_PRE_CREATE_REASONS.has(reason)
  );
}

type LocalLaunchPreCreateReleaseOutcome =
  "retained" | "terminated" | "create_issued" | "unowned";

export const SCRATCH_LAUNCH_REQUEST_LOCK_SEED = 297312;

async function releaseLocalLaunchPreCreate(args: {
  db: Db;
  hosts: ExecutionHosts;
  runId: string;
  assignmentId: string | null;
  captureId: string | null;
  captureLeaseToken: string | null;
  localLeaseToken: string;
  createLeaseToken: string | null;
  err: unknown;
}): Promise<LocalLaunchPreCreateReleaseOutcome> {
  const { db, runId, err } = args;

  if (isDefinitiveLocalPreCreateError(err)) {
    const reason =
      isMaisterError(err) && typeof err.details?.reason === "string"
        ? err.details.reason
        : "unsafe_to_retry";

    if (args.captureId && args.captureLeaseToken) {
      await abandonScratchTurnInputCapture(
        db,
        args.captureId,
        "blocked",
        reason,
        {
          executionHosts: args.hosts,
          expectedLeaseToken: args.captureLeaseToken,
        },
      ).catch((cleanupErr: unknown) => {
        log.warn(
          {
            runId,
            captureId: args.captureId,
            code: isMaisterError(cleanupErr) ? cleanupErr.code : "CRASH",
          },
          "local scratch launch capture block cleanup failed",
        );
      });
    }
    const activeToken = args.createLeaseToken ?? args.localLeaseToken;
    const [cur] = await db
      .select({
        stage: scratchRuns.preCreateStage,
        token: scratchRuns.preCreateLeaseToken,
      })
      .from(scratchRuns)
      .where(eq(scratchRuns.runId, runId));

    if (cur?.stage === "create_issued") {
      return "create_issued";
    }
    if (
      cur?.token === activeToken &&
      (cur.stage === "pending_inputs" ||
        cur.stage === "ready_for_create" ||
        cur.stage === "claimed_for_create")
    ) {
      await markScratchCrashed({
        db,
        runId,
        expectedAssignmentId: args.assignmentId ?? undefined,
        executionHosts: args.hosts,
        terminal: "failed",
        preCreateFence: { mode: cur.stage, leaseToken: activeToken },
        err,
      });

      return "terminated";
    }

    return "unowned";
  }

  const releaseOutcome = await db.transaction(async (tx: Db) => {
    await lockScratchRunRows(tx, runId);
    const [currentStage] = await tx
      .select({ stage: scratchRuns.preCreateStage })
      .from(scratchRuns)
      .where(eq(scratchRuns.runId, runId));

    if (currentStage?.stage === "create_issued") {
      return "create_issued" as const;
    }

    const now = new Date();
    let changed = false;

    if (args.captureId && args.captureLeaseToken) {
      const [cap] = await tx
        .update(scratchTurnInputCaptures)
        .set({
          state: "staged",
          leaseToken: null,
          leaseExpiresAt: null,
          nextAttemptAt: sql`clock_timestamp()`,
          lastErrorCode: isMaisterError(err)
            ? err.code
            : "EXECUTOR_UNAVAILABLE",
          updatedAt: now,
        })
        .where(
          and(
            eq(scratchTurnInputCaptures.id, args.captureId),
            eq(scratchTurnInputCaptures.state, "publishing"),
            eq(scratchTurnInputCaptures.leaseToken, args.captureLeaseToken),
          ),
        )
        .returning({ id: scratchTurnInputCaptures.id });

      if (cap) changed = true;
    }
    const [row] = args.createLeaseToken
      ? await tx
          .update(scratchRuns)
          .set({
            preCreateStage: "ready_for_create",
            preCreateLeaseToken: null,
            preCreateLeaseExpiresAt: null,
            preCreateNextAttemptAt: sql`clock_timestamp()`,
            updatedAt: now,
          })
          .where(
            and(
              eq(scratchRuns.runId, runId),
              eq(scratchRuns.preCreateStage, "claimed_for_create"),
              eq(scratchRuns.preCreateLeaseToken, args.createLeaseToken),
              sql`NOT EXISTS (SELECT 1 FROM ${executionCommands} c WHERE c.run_id = ${runId} AND c.kind = 'session.create')`,
            ),
          )
          .returning({ runId: scratchRuns.runId })
      : await tx
          .update(scratchRuns)
          .set({
            preCreateLeaseToken: null,
            preCreateLeaseExpiresAt: null,
            preCreateNextAttemptAt: sql`clock_timestamp()`,
            updatedAt: now,
          })
          .where(
            and(
              eq(scratchRuns.runId, runId),
              inArray(scratchRuns.preCreateStage, [
                "pending_inputs",
                "ready_for_create",
              ]),
              eq(scratchRuns.preCreateLeaseToken, args.localLeaseToken),
            ),
          )
          .returning({ runId: scratchRuns.runId });

    return changed || Boolean(row)
      ? ("retained" as const)
      : ("unowned" as const);
  });

  if (releaseOutcome === "retained") runEventWakeBus.wakeProjection();

  return releaseOutcome;
}

// Phase 6 (FR-F1/F2): the staged launch. Runs every precondition up to the
// first `yield "precondition"`, so the route can drive ONE `.next()` and turn
// a head-check failure into a JSON error (status preserved) BEFORE committing
// to a `text/event-stream` response. Once past `precondition`, each side-effect
// boundary yields a progress event and the final `return` is the result frame.
// A pre-commit cancel rolls back and compensates local work. Once accepted,
// the durable Run owns dispatch independently of the request connection.
export async function* launchScratchRunStaged(
  args: {
    onAllocation?: (tx: ExecutionDb, runId: string) => Promise<void>;
    body: ScratchLaunchInput;
    uploadedFiles?: readonly ScratchUploadedFileInput[];
    checkpointBranch?: ScratchCheckpointBranch;
    userId: string;
  },
  opts: { signal?: AbortSignal; executionHosts?: ExecutionHosts } = {},
): AsyncGenerator<LaunchProgressEvent, ScratchRunResponse, void> {
  const db = getDb() as Db;
  const project = await loadProject(db, args.body.projectId);
  const localRepoPath = () =>
    requireLocalProjectPath(project.repoPath, "scratch-runs/service");

  if (args.checkpointBranch || args.onAllocation)
    await requireProjectActionForUser(args.userId, project.id, "launchRun");
  else await requireProjectAction(project.id, "launchRun");

  if (args.body.visibility === "private" && args.body.linkedTaskId) {
    log.warn(
      {
        projectId: project.id,
        userId: args.userId,
        code: "PRECONDITION",
        reason: "linked_task_requires_project_visibility",
        linkedTaskId: args.body.linkedTaskId,
      },
      "scratch_run.launch.rejected",
    );
    throw new MaisterError(
      "PRECONDITION",
      "Scratch runs linked to a task must use project visibility",
      { details: { reason: "linked_task_requires_project_visibility" } },
    );
  }

  const effectiveVisibility: ScratchVisibility =
    args.body.visibility ?? (args.body.linkedTaskId ? "project" : "private");

  const branchSource = args.checkpointBranch;
  const uploadedFiles = args.uploadedFiles ?? [];
  const identity = scratchLaunchIdentity(
    args.body,
    effectiveVisibility,
    uploadedFiles,
    branchSource,
  );
  const { launchKey, launchRequestId, launchDigest, launchRequestDigest } =
    identity;

  async function replay(tx: Db): Promise<ScratchRunResponse | null> {
    const match = await findScratchLaunchReplay(
      tx,
      project.id,
      args.userId,
      identity,
    );

    if (!match) return null;
    const { receipt, keyKind, matchKind } = match;

    log.debug(
      {
        runId: receipt.runId,
        projectId: project.id,
        actorId: args.userId,
        visibility: receipt.visibility,
        keyKind,
        legacyReceipt: matchKind === "legacy_match",
      },
      "scratch launch replay",
    );

    return launchResponse({
      ...receipt,
      projectId: project.id,
      branchName: receipt.branch ?? receipt.baseBranch,
      visibility: receipt.visibility as ScratchVisibility,
    });
  }

  const retained = await replay(db);

  if (retained) return retained;

  const productSource = args.body.productSource
    ? await readProductArtifactTarget({
        ...args.body.productSource,
        actorId: args.userId,
        projectId: project.id,
      })
    : null;

  const effectivePlacement = await resolveScratchEffectivePlacement(
    db,
    project,
    args.body.placement,
  );
  const { policy: placementPolicy, pinnedLocalHostId } = effectivePlacement;
  const { executor, resolution: runnerResolution } = await resolveScratchRunner(
    db,
    args.body,
    project,
    await (effectivePlacement.addressed
      ? loadAddressedRunnerCatalog(db)
      : loadRunnerCatalog(db)),
  );
  const [selectedRunnerRow] = await db
    .select()
    .from(platformAcpRunners)
    .where(eq(platformAcpRunners.id, runnerResolution.runnerId))
    .limit(1);
  const expectedRunnerRevisions: Readonly<Record<string, string>> | undefined =
    selectedRunnerRow
      ? { [selectedRunnerRow.id]: projectRunnerRevision(selectedRunnerRow) }
      : undefined;

  await validateLinkedTask(db, args.body.linkedTaskId, project.id);

  const { catalog, mcpBindings } = await loadScratchCapabilityCatalog(
    project.id,
    db,
  );
  const policy = scratchPolicy(args.body);
  // FR-C3: scratch materializes a BROAD skill set (all project skills; the
  // resolver filters to runner-supported). MCP stays selected/defaults.
  const broadSkillIds = catalog
    .filter((record) => record.kind === "skill")
    .map((record) => record.capabilityRefId);
  const profile = resolveCapabilityProfile({
    projectId: project.id,
    executorAgent: executor.agent,
    mcpBindings,
    selectedMcpIds: args.body.capabilities?.mcpIds,
    selectedSkillIds: broadSkillIds,
    selectedRuleIds: args.body.capabilities?.ruleIds,
    selectedAgentDefinitionIds: args.body.capabilities?.agentDefinitionIds,
    selectedRestrictionIds: args.body.capabilities?.restrictionIds,
    planMode: policy.planMode,
    workMode: policy.workMode,
    reasoningEffort: policy.reasoningEffort,
    catalog,
  });
  const rawPrompt = branchSource ? args.body.prompt : args.body.prompt.trim();
  const hasInitialPrompt =
    rawPrompt.length > 0 || Boolean(branchSource?.attachmentIds.length);

  if (uploadedFiles.length > 0 && !hasInitialPrompt) {
    throw new MaisterError(
      "CONFIG",
      "An initial prompt is required when attaching files at launch",
      { details: { reason: "validation_error" } },
    );
  }
  const maxUploadBytes =
    uploadedFiles.length > 0
      ? Math.max(...uploadedFiles.map((file) => file.bytes.byteLength))
      : undefined;
  const hasFilePathAttachment = args.body.attachments.some(
    (attachment) => attachment.kind === "file_path",
  );
  const workspaceDemand = {
    readOnlyCheckout: false as const,
    ...(maxUploadBytes !== undefined ? { maxUploadBytes } : {}),
    ...(hasFilePathAttachment ? { requireWorkspaceFileRef: true } : {}),
  };

  const hosts = opts.executionHosts ?? createExecutionHosts({ db });
  const runnerIds = [runnerResolution.runnerId];
  let candidate = placementPolicy
    ? await prepareInteractiveProjectPlacement(
        db,
        project,
        runnerIds,
        placementPolicy,
        workspaceDemand,
      )
    : null;
  const selectedHostId =
    candidate?.hostId ?? pinnedLocalHostId ?? project.defaultExecutionHostId;
  let placementHost = selectedHostId
    ? await hostForSelection(db, selectedHostId, { transport: hosts.transport })
    : await localHost({
        db,
        transport: hosts.transport,
        force: configuredSelectedExecutionEndpoint() !== null,
      }).catch((err: unknown) => {
        if (
          isMaisterError(err) &&
          err.details?.reason === "workspace_protocol_unsupported"
        ) {
          throw new MaisterError(
            "PRECONDITION",
            "The selected execution host does not support workspace preparation",
            {
              cause: err,
              details: { reason: "workspace_protocol_unsupported" },
            },
          );
        }
        throw err;
      });

  if (!candidate) assertProjectExecutionHost(project, placementHost);
  const hostPreparesWorkspace = usesHostWorkspacePreparation(placementHost);

  if (hostPreparesWorkspace && !candidate) {
    await assertDirectHostScratchAdmission(
      db,
      project,
      placementHost.id,
      runnerIds,
      workspaceDemand,
      expectedRunnerRevisions,
    );
  }

  if (branchSource && hostPreparesWorkspace)
    throw new MaisterError(
      "PRECONDITION",
      "This supervisor cannot start a checkpoint branch",
      {
        details: { reason: "scratch_checkpoint_unavailable" },
      },
    );
  await assertScratchCapacityAvailable({ db });
  const branchAdmission = branchSource && {
    projectId: project.id,
    sourceRunId: branchSource.sourceRunId,
    userId: args.userId,
  };

  if (branchAdmission)
    await db.transaction((tx: Db) =>
      assertScratchBranchAdmission(tx, branchAdmission),
    );
  const checkpoint = branchSource
    ? await loadScratchBranchHistory(db, branchSource, project.id)
    : null;

  const runId = randomUUID();
  // The managed namespace also hides a new shared branch until its workspace ownership row commits.
  const branch = checkpoint
    ? `${PRIVATE_SCRATCH_BRANCH_PREFIX}${runId}`
    : resolveScratchBranch({
        body: args.body,
        project,
        runId,
        visibility: effectiveVisibility,
      });
  const sourceViewerUserId =
    effectiveVisibility === "private" ? args.userId : null;
  const observeBase = async (host: typeof placementHost) => {
    const authorizedBranch = await assertAddressedScratchBaseVisible({
      db,
      projectId: project.id,
      baseBranch: args.body.baseBranch,
      viewerUserId: sourceViewerUserId,
    });

    return observeSelectedWorkspaceRevision(
      project.id,
      authorizedBranch,
      transportForExecutionHost(host, hosts.transport),
    );
  };
  const baseCommit = checkpoint
    ? await resolveScratchCheckpointParent(localRepoPath(), checkpoint.commit)
    : hostPreparesWorkspace
      ? await observeBase(placementHost)
      : await resolveVisibleProjectBase(
          {
            db,
            projectId: project.id,
            repoPath: localRepoPath(),
            viewerUserId: sourceViewerUserId,
          },
          args.body.baseBranch,
        );

  if (
    !hostPreparesWorkspace &&
    (await branchExists({ projectRepoPath: localRepoPath(), branch }))
  ) {
    throw new MaisterError(
      "PRECONDITION",
      `scratch branch already exists: ${branch}`,
    );
  }

  const worktreePath = path.join(worktreesRoot(), project.slug, runId);

  if (productSource && !hasInitialPrompt)
    throw new MaisterError(
      "CONFIG",
      "Describe what to change in the pinned preview",
    );
  if (productSource && hostPreparesWorkspace)
    throw new MaisterError(
      "PRECONDITION",
      "The selected supervisor cannot start a conversation from a pinned preview",
      { details: { reason: "workspace_protocol_unsupported" } },
    );
  const prompt = hasInitialPrompt
    ? decoratePromptForPlanMode({
        planMode: policy.planMode,
        workMode: policy.workMode,
        reasoningEffort: policy.reasoningEffort,
        prompt: rawPrompt,
      })
    : "";
  const now = new Date();
  const name = args.body.name?.trim() || scratchNameFallback(args.body.prompt);
  const messageId = hasInitialPrompt ? randomUUID() : null;
  const initialMessage = hasInitialPrompt
    ? userScratchMessageDraft({ content: rawPrompt })
    : null;
  const useRelativeFiles =
    hostPreparesWorkspace ||
    (hasInitialPrompt &&
      hasFilePathAttachment &&
      args.body.attachments.every(
        (attachment) =>
          attachment.kind !== "file_path" || !path.isAbsolute(attachment.value),
      ) &&
      evaluateHostCapability(placementHost, null, {
        kind: "data_plane_media",
        requireWorkspaceFileRef: true,
      }).allowed);
  const validatedAttachments = validateScratchAttachments(
    args.body.attachments,
    {
      projectRepoPath: hostPreparesWorkspace ? null : localRepoPath(),
      worktreePath: hostPreparesWorkspace ? null : worktreePath,
    },
    { allowWorkspaceFileRef: useRelativeFiles },
  );

  if (useRelativeFiles)
    await requireScratchFileSupport(db, placementHost.id, validatedAttachments);
  const canonicalTurnItems = normalizeScratchTurnInputs({
    attachments: validatedAttachments,
    uploadedFiles,
  });
  const turnInputManifestDigest =
    canonicalTurnItems.length > 0
      ? computeScratchTurnManifestDigest(canonicalTurnItems)
      : null;
  let worktreeCreated = false;
  const localLeaseToken =
    !hostPreparesWorkspace && uploadedFiles.length > 0 ? randomUUID() : null;

  const hostOwnedSetup = hostPreparesWorkspace
    ? await prepareHostOwnedScratchSetup(db, {
        projectId: project.id,
        runId,
        executor: {
          agent: executor.agent,
          model: executor.model,
          executorRefId: executor.executorRefId,
        },
        workMode: policy.workMode,
        reasoningEffort: policy.reasoningEffort,
        planMode: policy.planMode,
        profile,
      })
    : null;
  const defaultSession = defaultRunSessionValues(runId, runnerResolution);
  const launchSource = {
    branchSourceRunId: branchSource?.sourceRunId ?? null,
    branchSourceMessageId: branchSource?.sourceMessageId ?? null,
    productSource: productSource
      ? {
          runId: productSource.revision.runId,
          revisionId: productSource.revision.id,
          digest: productSource.revision.contentDigest,
          targetId: productSource.target.id,
          targetLabel: productSource.target.label,
        }
      : null,
  };
  const intentInput = {
    runId,
    projectId: project.id,
    createdByUserId: args.userId,
    hasInitialPrompt,
    messageId,
    rawPrompt,
    prompt,
    policy,
    runnerId: runnerResolution.runnerId,
    runnerSnapshot: defaultSession.runnerSnapshot,
    baseCommit,
    profileDigest: profile.profileDigest,
    ...(turnInputManifestDigest !== null ? { turnInputManifestDigest } : {}),
  };
  let preCreateIntent = hostOwnedSetup
    ? buildScratchPreCreateIntent({ ...intentInput, setup: hostOwnedSetup })
    : null;

  let resolvedBrainContext = true;
  let launchCaptureId: string | null = null;
  const persistScratchRunTx = (
    localMaterialization: Pick<
      typeof scratchCapabilityProfiles.$inferInsert,
      "materializedPath" | "adapterLaunch"
    > | null,
  ): Promise<string | ScratchRunResponse> =>
    db.transaction(async (tx: Db) => {
      if (launchKey) {
        const key = JSON.stringify([
          project.id,
          args.userId,
          launchKey.toLowerCase(),
        ]);

        await tx.execute(
          sql`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 297311))`,
        );
        const existing = await replay(tx);

        if (existing) return existing;
      } else if (launchRequestId) {
        const key = JSON.stringify([
          project.id,
          args.userId,
          launchRequestId.toLowerCase(),
        ]);

        await tx.execute(
          sql`SELECT pg_advisory_xact_lock(hashtextextended(${key}, ${SCRATCH_LAUNCH_REQUEST_LOCK_SEED}))`,
        );
        const existing = await replay(tx);

        if (existing) return existing;
      }
      opts.signal?.throwIfAborted();
      await args.onAllocation?.(tx, runId);
      if (branchAdmission)
        await assertScratchBranchAdmission(tx, branchAdmission);
      if (productSource) {
        if (
          !(await lockProjectWriteGrant(tx, project.id, args.userId, [
            "launchRun",
            "readRepoFiles",
          ]))
        )
          throw new MaisterError(
            "UNAUTHORIZED",
            "Follow-up source access changed",
          );
      } else if (
        !(await lockProjectWriteGrant(tx, project.id, args.userId, [
          "launchRun",
        ]))
      ) {
        throw new MaisterError(
          "UNAUTHORIZED",
          "Project launch authority changed",
        );
      }
      await assertScratchCapacityAvailableInTransaction(tx);
      if (!localMaterialization) {
        await assertAddressedScratchBaseVisible({
          db: tx,
          projectId: project.id,
          baseBranch: args.body.baseBranch,
          viewerUserId: sourceViewerUserId,
        });
        const pinnedHostId =
          placementPolicy?.kind === "pinned"
            ? placementPolicy.executionHostId
            : (pinnedLocalHostId ??
              (args.body.placement?.kind === "pinned"
                ? args.body.placement.executionHostId
                : null));

        if (pinnedHostId) {
          await assertPinnedHostInProjectScope(tx, project.id, pinnedHostId);
        }
        if (candidate && placementPolicy) {
          await assertInteractiveProjectPlacement(
            tx,
            project,
            runnerIds,
            candidate,
            placementPolicy,
            workspaceDemand,
          );
        } else {
          await assertDirectHostScratchAdmission(
            tx,
            project,
            placementHost.id,
            runnerIds,
            workspaceDemand,
            expectedRunnerRevisions,
            { lockRows: true },
          );
        }
      }

      resolvedBrainContext = await resolveLaunchBrainContext(tx, {
        projectId: project.id,
      });

      const localHasPendingUploads =
        Boolean(localMaterialization) && uploadedFiles.length > 0;
      const initialPreCreateStage = !localMaterialization
        ? "pending_workspace"
        : localHasPendingUploads
          ? "pending_inputs"
          : null;

      const isolationCapture = await captureOptionalRunIsolation(
        tx as unknown as ExecutionDb,
        {
          projectId: project.id,
          slots: [{ slotKey: "default", runnerId: defaultSession.runnerId }],
          authoritySource: ["scratch-project", project.id, args.userId, launchDigest],
        },
      );

      await tx.insert(runs).values({
        id: runId,
        runKind: "scratch",
        executionDataPlaneMode: executionDataPlaneModeForHost(placementHost),
        taskId: null,
        projectId: project.id,
        brainContext: resolvedBrainContext,
        flowId: null,
        // M42 (ADR-114): runner identity lives on `run_sessions` (inserted below).
        status: localMaterialization ? "Running" : "Pending",
        currentStepId: scratchStepId(),
        flowVersion: "scratch",
        flowRevision: "manual",
        flowRevisionId: null,
        createdByUserId: args.userId,
        startedAt: now,
        resumeStartedAt: localMaterialization ? now : null,
        ...isolationCapture,
      });
      // M42 (ADR-114): a scratch run is a single-`default`-session run.
      await tx.insert(runSessions).values({
        id: randomUUID(),
        ...defaultSession,
      });
      await tx.insert(scratchRuns).values({
        runId,
        lessonSourcesFromLaunch: true,
        projectId: project.id,
        name,
        initialPrompt: args.body.prompt,
        launchKey: launchKey ?? null,
        launchDigest,
        launchRequestId: launchRequestId ?? null,
        launchRequestDigest,
        preCreateStage: initialPreCreateStage,
        preCreateNextAttemptAt: initialPreCreateStage ? now : null,
        preCreateDeadlineAt: initialPreCreateStage
          ? new Date(now.getTime() + SCRATCH_PRE_CREATE_DEADLINE_MS)
          : null,
        preCreateLeaseToken: localLeaseToken,
        preCreateLeaseExpiresAt: localLeaseToken
          ? sql`clock_timestamp() + ${SCRATCH_PRE_CREATE_LEASE_MS} * interval '1 millisecond'`
          : null,
        preCreateIntent,
        ...launchSource,
        workMode: policy.workMode,
        reasoningEffort: policy.reasoningEffort,
        planMode: policy.planMode,
        linkedTaskId: args.body.linkedTaskId ?? null,
        linkedIssueUrl: args.body.linkedIssueUrl ?? null,
        baseBranch: args.body.baseBranch,
        baseCommit,
        targetBranch: args.body.baseBranch,
        dialogStatus: "Starting",
        createdByUserId: args.userId,
        visibility: effectiveVisibility,
        lastUserMessageAt: hasInitialPrompt ? now : null,
        updatedAt: now,
      });
      if (productSource || branchSource)
        await authorizeRunsKnowledgeDisclosure(
          tx,
          { kind: "user", userId: args.userId },
          [runId],
        );
      const placement = await mintPlacement(tx, {
        runId,
        reason: "launch",
        host: placementHost,
      });

      if (candidate || !localMaterialization) {
        const reason = await reserveRunHostCapacity(tx, runId);

        if (reason)
          throw new MaisterError(
            "EXECUTOR_UNAVAILABLE",
            "A supervisor slot is unavailable for this scratch Run",
            { details: { reason } },
          );
      }

      let workspaceRowId: string;

      if (localMaterialization) {
        workspaceRowId = randomUUID();
        await tx.insert(workspaces).values({
          id: workspaceRowId,
          runId,
          projectId: project.id,
          branch,
          worktreePath,
          parentRepoPath: localRepoPath(),
          baseCommit,
        });
      } else {
        workspaceRowId = await reserveHostWorkspace(
          tx,
          { host: placementHost, assignment: placement },
          {
            projectId: project.id,
            branch,
            baseBranch: args.body.baseBranch,
            baseCommit,
            targetBranch: args.body.baseBranch,
          },
          {
            mode: "ownWorktree",
            repositoryId: project.id,
            commit: baseCommit,
            inputDigest:
              preCreateIntent?.workspaceInputDigest ??
              contentDigest({
                runId,
                baseCommit,
                profileDigest: profile.profileDigest,
                setupDigest: hostOwnedSetup?.setupDigest ?? null,
                prompt: rawPrompt,
                runnerId: runnerResolution.runnerId,
              }),
          },
          hostOwnedSetup?.bundleFiles ?? [],
        );
      }

      if (checkpoint)
        await persistScratchBranchHistory(tx, runId, checkpoint.history);
      if (initialMessage && messageId) {
        await appendScratchMessage(tx, {
          id: messageId,
          senderUserId: args.userId,
          runId,
          role: "user",
          content: initialMessage.content,
        });
      }
      const persistedCapture = await persistScratchTurnInputCaptureInTx(tx, {
        runId,
        messageId,
        turnScopeKey: "launch",
        actorUserId: args.userId,
        executionAssignmentId: placement.id,
        assignmentEpoch: placement.epoch,
        workspaceId: workspaceRowId,
        workspaceGeneration: localMaterialization ? null : 1,
        items: canonicalTurnItems,
        now,
      });

      launchCaptureId = persistedCapture.captureId;

      const metadataAttachments = validatedAttachments.map(
        metadataAttachmentRow,
      );
      const storedAttachments = storedAttachmentValues({
        metadataAttachments,
        uploadedAttachments: [],
        runId,
        messageId,
        ordinalOffset: 0,
      });

      if (storedAttachments.length > 0) {
        await tx.insert(scratchAttachments).values(storedAttachments);
      }
      await tx.insert(scratchCapabilityProfiles).values({
        id: randomUUID(),
        runId,
        profileDigest: profile.profileDigest,
        materializedPath: localMaterialization?.materializedPath ?? null,
        selectedMcpIds: profile.selectedMcpIds,
        selectedSkillIds: profile.selectedSkillIds,
        selectedRuleIds: profile.selectedRuleIds,
        restrictions: {
          selectedRestrictionIds: profile.selectedRestrictionIds,
          selectedAgentDefinitionIds: profile.selectedAgentDefinitionIds,
        },
        adapterLaunch: localMaterialization?.adapterLaunch ?? {},
        downgradeNotes: downgradeNotes(profile),
      });

      opts.signal?.throwIfAborted();

      return placement.id;
    });
  const persistScratchRun: typeof persistScratchRunTx = async (
    localMaterialization,
  ) => {
    try {
      return await persistScratchRunTx(localMaterialization);
    } catch (err) {
      const pg = pgErrorOf(err);

      if (
        (launchKey || launchRequestId) &&
        pg?.code === "23505" &&
        (!pg.constraint ||
          pg.constraint === "scratch_runs_launch_request_id_uq" ||
          pg.constraint === "scratch_runs_launch_key_unique")
      ) {
        const existing = await replay(db);

        if (existing) return existing;
      }
      throw err;
    }
  };

  if (hostPreparesWorkspace) {
    const reserveAddressedScratch = async () => {
      for (let attempt = 1; ; attempt++) {
        opts.signal?.throwIfAborted();
        try {
          return await persistScratchRun(null);
        } catch (error) {
          if (
            placementPolicy?.kind !== "anyEligible" ||
            attempt === 3 ||
            !isMaisterError(error) ||
            error.code !== "EXECUTOR_UNAVAILABLE" ||
            !scratchPlacementRefusals.has(String(error.details?.reason))
          )
            throw error;
        }
        candidate = await selectInteractiveProjectHost(
          db,
          project.id,
          runnerIds,
          placementPolicy,
          workspaceDemand,
        );
        placementHost = await hostForSelection(db, candidate.hostId, {
          transport: hosts.transport,
        });
        if ((await observeBase(placementHost)) !== baseCommit)
          throw new MaisterError(
            "CONFLICT",
            "The other supervisor observed a different Scratch base commit",
            {
              details: { reason: "launch_workspace_changed" },
            },
          );
      }
    };
    const reservation = await reserveAddressedScratch();

    if (typeof reservation !== "string") return reservation;
    yield launchProgress("precondition");
    // Post-commit: durable ownership is committed; detach from client abort
    // signal and wake the durable launch worker to drive workspace preparation.
    yield launchProgress("workspace_preparing", undefined, {
      runId,
      dialogUrl: `/scratch-runs/${runId}`,
    });
    runEventWakeBus.wakeProjection();

    return launchResponse({
      runId,
      projectId: project.id,
      name,
      runStatus: "Pending",
      dialogStatus: "Starting",
      branchName: branch,
      baseBranch: args.body.baseBranch,
      baseCommit,
      targetBranch: args.body.baseBranch,
      workMode: policy.workMode,
      reasoningEffort: policy.reasoningEffort,
      planMode: policy.planMode,
      visibility: effectiveVisibility,
    });
  }

  opts.signal?.throwIfAborted();
  yield launchProgress("precondition");
  await addWorktree({
    projectRepoPath: localRepoPath(),
    branch,
    worktreePath,
    startPoint: baseCommit,
    provenance: {
      version: 2,
      runId,
      parentRepoPath: localRepoPath(),
      projectId: project.id,
      branch,
      workspaceKind: "scratch",
      createdAt: new Date().toISOString(),
    },
  });
  worktreeCreated = true;
  yield launchProgress("worktree_created");

  let materialized: Awaited<ReturnType<typeof materializeCapabilityProfile>>;
  // FR-C2/C3: per-adapter capability env (e.g. codex CODEX_HOME), merged into
  // the session adapterLaunch below. Empty for cwd adapters (claude/gemini).
  let adapterLaunch: typeof materialized.adapterLaunch;

  let branchContext: Awaited<
    ReturnType<typeof materializeScratchBranchContext>
  > | null = null;
  let initialPromptStarted = false;
  // ADR-166: the `launch` generation the run-insert tx mints; the session is
  // created through the client bound to it.
  let launchAssignmentId: string | null = null;
  let replayedAfterPreparation: ScratchRunResponse | null = null;

  try {
    // Cancel here (pre-commit) compensates the worktree+branch via this catch.
    opts.signal?.throwIfAborted();
    if (checkpoint) {
      await applyScratchCheckpointTree(worktreePath, checkpoint.commit);
      await assertScratchBranchFiles(worktreePath, validatedAttachments);
    }
    yield launchProgress("materializing", executor.agent);
    materialized = await materializeCapabilityProfile({
      runId,
      worktreePath,
      executor: {
        agent: executor.agent,
        model: executor.model,
        executorRefId: executor.executorRefId,
      },
      workMode: policy.workMode,
      reasoningEffort: policy.reasoningEffort,
      profile,
    });

    // FR-C2/C3: materialize the broad bundle skills (+ subagents for claude)
    // into the per-adapter target and capture any runner redirect env.
    const installedImports: Array<{ installedPath: string }> = await db
      .select({ installedPath: capabilityImports.installedPath })
      .from(capabilityImports)
      .where(eligibleProjectImport(project.id));
    const adapterHome = await materializeAdapterCapabilityHome({
      agent: executor.agent,
      worktreePath,
      runId,
      installedPaths: installedImports.map((imp) => imp.installedPath),
    });

    adapterLaunch = {
      ...materialized.adapterLaunch,
      env: { ...materialized.adapterLaunch.env, ...adapterHome.env },
    };
    if (checkpoint && branchSource) {
      branchContext = await materializeScratchBranchContext(db, {
        worktreePath,
        materializationRoot: materialized.rootPath,
        checkpoint,
        sourceRunId: branchSource.sourceRunId,
        userId: args.userId,
        repoPath: localRepoPath(),
      });
    }
    opts.signal?.throwIfAborted();
    if (localLeaseToken) {
      const { capabilityContent } = prepareAddressedCapabilityProfile({
        runId,
        executor: {
          agent: executor.agent,
          model: executor.model,
          executorRefId: executor.executorRefId,
        },
        workMode: policy.workMode,
        reasoningEffort: policy.reasoningEffort,
        profile,
      });
      const setup = {
        profileDigest: profile.profileDigest,
        bundleContentDigest: contentDigest([]),
        capabilityContent,
        mcpServers: materialized.mcpServers,
        supportedMcps: profile.supported
          .filter((entry) => entry.kind === "mcp")
          .map(({ capabilityRefId, source }) => ({ capabilityRefId, source })),
      };

      preCreateIntent = buildScratchPreCreateIntent({
        ...intentInput,
        setup: {
          ...setup,
          bundleFiles: [],
          setupDigest: computeScratchSetupDigest(setup),
        },
        local: {
          workspaceDigest: contentDigest({
            baseCommit,
            worktreePath,
            parentRepoPath: localRepoPath(),
            materializedPath: materialized.rootPath,
            adapterLaunch,
          }),
          sourceDigest: contentDigest(launchSource),
          turnSeq: (checkpoint?.history.length ?? 0) + 1,
          skillsPrompt: await resolveScratchWorkspaceSkillsPrompt(
            {
              ownershipKind: "local",
              worktreePath,
              parentRepoPath: localRepoPath(),
              removedAt: null,
            },
            runId,
          ),
          branchContext,
        },
      });
    }
    const reservation = await persistScratchRun({
      materializedPath: materialized.rootPath,
      adapterLaunch,
    });

    if (typeof reservation !== "string") {
      replayedAfterPreparation = reservation;
      throw new MaisterError(
        "CONFLICT",
        "Another request reserved this scratch launch",
      );
    }
    launchAssignmentId = reservation;
  } catch (err) {
    log.warn(
      { runId, err: err instanceof Error ? err.message : String(err) },
      "scratch launch artifact/DB step failed after addWorktree; removing worktree",
    );
    if (worktreeCreated) {
      await removeWorktree({
        projectRepoPath: localRepoPath(),
        worktreePath,
        force: true,
      }).catch((rmErr) =>
        log.error(
          {
            worktreePath,
            rmErr: rmErr instanceof Error ? rmErr.message : String(rmErr),
          },
          "scratch compensating removeWorktree failed",
        ),
      );
      await removeBranch({
        projectRepoPath: localRepoPath(),
        branch,
      }).catch((branchErr) =>
        log.error(
          {
            branch,
            branchErr:
              branchErr instanceof Error
                ? branchErr.message
                : String(branchErr),
          },
          "scratch compensating removeBranch failed",
        ),
      );
    }
    if (replayedAfterPreparation) return replayedAfterPreparation;
    throw err;
  }

  const captureLeaseToken = localLeaseToken ? randomUUID() : null;
  let localCreateLeaseToken: string | null = null;

  try {
    // Post-commit: `persistScratchRun` has durably committed ownership of the
    // Run and worktree, so client disconnect (`opts.signal`) is detached here
    // and must not crash an accepted Run.
    yield launchProgress("spawning", undefined, {
      runId,
      dialogUrl: `/scratch-runs/${runId}`,
    });
    const { client, admin } = await hosts.executionFor(runId, {
      assignmentId: launchAssignmentId,
    });

    const startLocalSession = async () => {
      if (localLeaseToken) {
        if (!launchCaptureId)
          throw new MaisterError(
            "CONFLICT",
            "Local Scratch launch capture is missing",
            {
              details: { reason: "unsafe_to_retry" },
            },
          );
        const published = await publishScratchTurnInputCaptureById(
          db,
          launchCaptureId,
          {
            client,
            leaseToken: captureLeaseToken ?? undefined,
            foregroundLeaseToken: localLeaseToken,
          },
        ).catch(async (error: unknown) => {
          // A lost reply after publication must not turn a durable launch into
          // a second request. Release only the foreground lease we still own.
          const [retained] = await db
            .update(scratchRuns)
            .set({ preCreateLeaseToken: null, preCreateLeaseExpiresAt: null })
            .where(
              and(
                eq(scratchRuns.runId, runId),
                eq(scratchRuns.preCreateLeaseToken, localLeaseToken),
                eq(scratchRuns.preCreateStage, "ready_for_create"),
                sql`EXISTS (SELECT 1 FROM ${scratchTurnInputCaptures} c
                WHERE c.id = ${launchCaptureId} AND c.run_id = ${runId}
                AND c.turn_scope_key = 'launch' AND c.state = 'published')`,
              ),
            )
            .returning({ runId: scratchRuns.runId });

          if (!retained) throw error;
          log.warn(
            { runId, code: isMaisterError(error) ? error.code : "CRASH" },
            "published scratch launch handed to recovery after a lost response",
          );

          return null;
        });

        if (published?.outcome !== "published") return null;

        const token = await claimLocalScratchCreate(db, runId, localLeaseToken);

        if (!token) return null;
        localCreateLeaseToken = token;

        const result = await prepareOwnedScratchCreate(runId, {
          db,
          executionHosts: hosts,
          leaseToken: token,
        });

        if (result.outcome === "blocked")
          throw new MaisterError(
            "CONFLICT",
            "Accepted Scratch launch inputs are no longer available",
            {
              details: { reason: "unsafe_to_retry" },
            },
          );
        if (result.outcome !== "prepared") return null;

        return {
          session: { sessionId: result.sessionId },
          completedCreate: result.continuation,
        };
      }

      if (branchContext)
        await publishScratchBranchHistory({
          db,
          client,
          runId,
          branchContext,
          worktreePath,
          projectRepoPath: localRepoPath(),
        });
      // ADR-179 (D17): scratch takes the SAME shared gate as the flow node and the
      // standalone agent. It did not before — `materializeCapabilityProfile`'s
      // output went straight to the create payload, so an untrusted platform
      // server was spawned, a project overlay was ignored, and a codex session
      // with an `sse` server died at `session/new`.
      //
      // `execTrust` is "trusted" for the same reason the agent path constants it
      // (`agents/effective.ts`): there is no flow revision behind a scratch
      // session, and the operator selected these servers in this session. The
      // PLATFORM trust gate still applies and is the meaningful one here.
      const gated = await gateAndOverlayMcpServers({
        db: db as never,
        projectId: project.id,
        runId,
        supported: profile.supported,
        mcpServers: materialized.mcpServers,
        execTrust: "trusted",
        adapter: executor.agent as never,
      });

      if (gated.withheld.length > 0) {
        log.warn(
          {
            runId,
            withheld: gated.withheld.map((w) => `${w.refId}:${w.reason}`),
          },
          "scratch MCP servers withheld (trust/transport) — persisted",
        );
      }

      const capabilityBundle = await publishCapabilityBundle({
        client,
        runId,
        sourceId: "scratch-session",
        profileLogicalName: "scratch-capability-profile.json",
        profilePath: materialized.profilePath,
        instructionsLogicalName: "scratch-capability-instructions.md",
        instructionsPath: materialized.instructionsPath,
      });
      const initialAmbient =
        hasInitialPrompt && messageId
          ? await assembleScratchAmbientContext({
              db,
              runId,
              projectId: project.id,
              projectSlug: project.slug,
              brainContext: resolvedBrainContext,
              userId: args.userId,
              queryText: rawPrompt,
              scratchMessageId: messageId,
              scratchTurnSeq: (checkpoint?.history.length ?? 0) + 1,
              persistSnapshot: true,
            })
          : null;
      const policyPrompt = assembleScratchTurnPrompt({
        rawPrompt: prompt,
        capabilityAgent: executor.agent,
        runId,
        skillsPrompt: await resolveScratchWorkspaceSkillsPrompt(
          {
            ownershipKind: "local",
            worktreePath,
            parentRepoPath: localRepoPath(),
            removedAt: null,
          },
          runId,
        ),
      });
      const branchNotes = checkpoint
        ? validatedAttachments
            .filter(({ kind }) => kind === "text_note" || kind === "issue_url")
            .map(({ kind, label, value }) =>
              JSON.stringify({ kind, label, value }),
            )
        : [];
      const baseLaunchPrompt = [
        policyPrompt,
        ...branchNotes,
        branchContext?.prompt,
      ]
        .filter(Boolean)
        .join("\n\n");
      const launchPrompt =
        initialAmbient && initialAmbient.promptBlock.length > 0
          ? `${baseLaunchPrompt}\n\n${initialAmbient.promptBlock}`
          : baseLaunchPrompt;
      const launchBlocks = scratchPromptContentBlocks(launchPrompt, [
        ...validatedAttachments.map(metadataAttachmentRow),
      ]);
      const launchPayload = {
        stepId: scratchStepId(),
        ...productScratchPrompt(launchPrompt, launchBlocks, productSource),
      };

      const createOwner: ScratchCreateOwner = {
        variant: "scratch",
        scratchRunId: runId,
        turnId: client.assignment.id,
        promptOrdinal: 0,
      };
      const createContinuation = {
        version: 1 as const,
        kind: "initial" as const,
        sourceMessageId: messageId,
        payload: hasInitialPrompt ? launchPayload : null,
      };
      const session = await client.createOwnedSession(
        createOwner,
        async () => {
          const facade = launchKey
            ? await productScratchFacade(db, client)
            : null;
          const questions = await scratchQuestionFacade(
            db,
            client,
            runnerResolution.runnerSnapshot,
          );
          const knowledge = await issueScratchKnowledgeFacade(db, client);

          return {
            stepId: scratchStepId(),
            executor: runnerExecutorInput(runnerResolution.runnerSnapshot),
            runner: runnerSupervisorInput({
              snapshot: runnerResolution.runnerSnapshot,
            }),
            capabilityProfileObjectId: capabilityBundle.profileObjectId,
            capabilityInstructionsObjectId:
              capabilityBundle.instructionsObjectId,
            adapterLaunch: mergeRunnerAdapterLaunch(
              runnerResolution.runnerSnapshot,
              adapterLaunch,
            ),
            ...(!hasInitialPrompt && hasFilePathAttachment
              ? {
                  validateWorkspaceFiles: validatedAttachments
                    .filter((attachment) => attachment.kind === "file_path")
                    .map((attachment) => {
                      const relativePath = path.relative(
                        worktreePath,
                        attachment.value,
                      );

                      return relativePath === ".." ||
                        relativePath.startsWith(`..${path.sep}`) ||
                        path.isAbsolute(relativePath)
                        ? {
                            root: "repo" as const,
                            relativePath: path
                              .relative(localRepoPath(), attachment.value)
                              .split(path.sep)
                              .join("/"),
                          }
                        : relativePath.split(path.sep).join("/");
                    }),
                }
              : {}),
            mcpServers: [
              ...gated.mcpServers,
              ...(facade ? [facade] : []),
              ...(questions ? [questions] : []),
              ...(knowledge ? [knowledge] : []),
            ],
          };
        },
        {
          prepareContinuation: async () => createContinuation,
          assertCommit: async (tx) => {
            if (useRelativeFiles)
              await requireScratchFileSupport(
                tx,
                client.host.id,
                validatedAttachments,
              );
            await assertScratchCreateContinuation(
              tx,
              client,
              createOwner,
              createContinuation,
            );
            if (productSource || branchSource)
              await authorizeRunsKnowledgeDisclosure(
                tx,
                { kind: "user", userId: args.userId },
                [runId],
              );
          },
        },
      );
      const completedCreate = await completeOwnedScratchCreate(
        db,
        { client, admin },
        createOwner,
        session,
      );

      return { session, completedCreate };
    };
    const started = await startLocalSession();

    if (!started) {
      log.info(
        { runId },
        "local scratch launch retained by durable dispatch owner",
      );
      const [current] = await db
        .select({
          runStatus: runs.status,
          dialogStatus: scratchRuns.dialogStatus,
        })
        .from(runs)
        .innerJoin(scratchRuns, eq(scratchRuns.runId, runs.id))
        .where(eq(runs.id, runId));

      if (!current) throw unavailableScratchRun();

      return launchResponse({
        runId,
        projectId: project.id,
        name,
        runStatus: current.runStatus,
        dialogStatus: current.dialogStatus,
        branchName: branch,
        baseBranch: args.body.baseBranch,
        baseCommit,
        targetBranch: args.body.baseBranch,
        workMode: policy.workMode,
        reasoningEffort: policy.reasoningEffort,
        planMode: policy.planMode,
        visibility: effectiveVisibility,
      });
    }
    const { session, completedCreate } = started;

    yield launchProgress("session_ready", undefined, {
      runId,
      dialogUrl: `/scratch-runs/${runId}`,
    });

    if (!hasInitialPrompt || !completedCreate?.payload) {
      log.info(
        {
          runId,
          projectId: project.id,
          visibility: effectiveVisibility,
          runnerId: runnerResolution.runnerId,
          runnerResolutionTier: runnerResolution.runnerResolutionTier,
          createdByUserId: args.userId,
          workMode: policy.workMode,
          reasoningEffort: policy.reasoningEffort,
          dialogStatus: "WaitingForUser",
          uploadCount: uploadedFiles.length,
          uploadBytes: uploadedFiles.reduce(
            (sum, file) => sum + file.byteSize,
            0,
          ),
        },
        "scratch_run.launch.requested",
      );

      return launchResponse({
        runId,
        projectId: project.id,
        name,
        runStatus: runStatusForDialogStatus("WaitingForUser"),
        dialogStatus: "WaitingForUser",
        branchName: branch,
        baseBranch: args.body.baseBranch,
        baseCommit,
        targetBranch: args.body.baseBranch,
        workMode: policy.workMode,
        reasoningEffort: policy.reasoningEffort,
        planMode: policy.planMode,
        visibility: effectiveVisibility,
      });
    }

    initialPromptStarted = true;
    const promptResult = await sendScratchPromptAndProjectEvents({
      runId,
      sessionId: session.sessionId,
      ...completedCreate.payload,
      execution: { client, admin },
      owner: { variant: "initial" },
    });
    const dialogStatus = await readScratchDialogStatus(db, runId);

    log.info(
      {
        runId,
        projectId: project.id,
        visibility: effectiveVisibility,
        runnerId: runnerResolution.runnerId,
        runnerResolutionTier: runnerResolution.runnerResolutionTier,
        createdByUserId: args.userId,
        workMode: policy.workMode,
        reasoningEffort: policy.reasoningEffort,
        dialogStatus,
        stopReason: promptResult.stopReason,
        uploadCount: uploadedFiles.length,
        uploadBytes: uploadedFiles.reduce(
          (sum, file) => sum + file.byteSize,
          0,
        ),
      },
      "scratch_run.launch.requested",
    );

    return launchResponse({
      runId,
      projectId: project.id,
      name,
      runStatus: runStatusForDialogStatus(dialogStatus),
      dialogStatus,
      branchName: branch,
      baseBranch: args.body.baseBranch,
      baseCommit,
      targetBranch: args.body.baseBranch,
      workMode: policy.workMode,
      reasoningEffort: policy.reasoningEffort,
      planMode: policy.planMode,
      visibility: effectiveVisibility,
    });
  } catch (err) {
    if (
      (isMaisterError(err) && err.details?.reason === "pending_recovery") ||
      err instanceof SessionCreatePending ||
      err instanceof ScratchCreateHandoffPending ||
      err instanceof ScratchPromptContinuationPending
    ) {
      const dialogStatus =
        err instanceof ScratchPromptContinuationPending
          ? await readScratchDialogStatus(db, runId)
          : "Starting";

      log.warn(
        {
          runId,
          commandId: err.details?.commandId,
          reason: err.details?.reason,
        },
        err instanceof ScratchPromptContinuationPending
          ? "scratch-prompt-continuation-retained"
          : "scratch-create-continuation-retained",
      );

      return launchResponse({
        runId,
        projectId: project.id,
        name,
        runStatus: runStatusForDialogStatus(dialogStatus),
        dialogStatus,
        branchName: branch,
        baseBranch: args.body.baseBranch,
        baseCommit,
        targetBranch: args.body.baseBranch,
        workMode: policy.workMode,
        reasoningEffort: policy.reasoningEffort,
        planMode: policy.planMode,
        visibility: effectiveVisibility,
      });
    }
    // ADR-166 E-EH-11: a fenced, superseded or owner-retained turn belongs to
    // another owner — the run and its dialog are that owner's to settle; write
    // nothing.
    if (isYieldedScratchTurn(err)) {
      if (
        localLeaseToken &&
        !initialPromptStarted &&
        launchCaptureId &&
        captureLeaseToken
      ) {
        await db
          .update(scratchTurnInputCaptures)
          .set({ leaseExpiresAt: sql`clock_timestamp()` })
          .where(
            and(
              eq(scratchTurnInputCaptures.id, launchCaptureId),
              eq(scratchTurnInputCaptures.state, "publishing"),
              eq(scratchTurnInputCaptures.leaseToken, captureLeaseToken),
            ),
          )
          .catch(() => undefined);
      }
      log.warn(
        {
          runId,
          reason: isMaisterError(err) ? err.details?.reason : undefined,
        },
        "driver-yielded",
      );
      throw err;
    }
    if (
      initialPromptStarted &&
      isMaisterError(err) &&
      (err.code === "EXECUTOR_UNAVAILABLE" || isHostPressureFailure(err))
    ) {
      noteScratchAdmissionYield(runId, err);
      const { requeued } = await markScratchPromptRetryable({
        db,
        runId,
        err,
        messageId,
      }).catch((markErr) => {
        log.error(
          {
            runId,
            markErr:
              markErr instanceof Error ? markErr.message : String(markErr),
          },
          "failed to mark scratch launch prompt retryable",
        );

        return { requeued: false };
      });

      // The run exists and its prompt waits in the queue for the continuation
      // worker's re-drive: a launch error here would invite a second launch of
      // the same work, as a send answers `202 queued` instead.
      if (requeued) {
        log.info({ runId }, "scratch launch prompt queued after a yield");

        return launchResponse({
          runId,
          projectId: project.id,
          name,
          runStatus: runStatusForDialogStatus("WaitingForUser"),
          dialogStatus: "WaitingForUser",
          branchName: branch,
          baseBranch: args.body.baseBranch,
          baseCommit,
          targetBranch: args.body.baseBranch,
          workMode: policy.workMode,
          reasoningEffort: policy.reasoningEffort,
          planMode: policy.planMode,
          visibility: effectiveVisibility,
        });
      }
      throw err;
    }

    // The leased owner fences pre-create failures. In particular, a stale
    // foreground publisher cannot terminate a successor after takeover.
    if (localLeaseToken && !initialPromptStarted) {
      const releaseOutcome = await releaseLocalLaunchPreCreate({
        db,
        hosts,
        runId,
        assignmentId: launchAssignmentId,
        captureId: launchCaptureId,
        captureLeaseToken,
        localLeaseToken,
        createLeaseToken: localCreateLeaseToken,
        err,
      }).catch((releaseErr: unknown) => {
        log.warn(
          {
            runId,
            code: isMaisterError(releaseErr) ? releaseErr.code : "CRASH",
          },
          "failed to release local scratch pre-create lease",
        );

        return "unowned" as const;
      });

      if (releaseOutcome === "retained") {
        log.warn(
          { runId, code: isMaisterError(err) ? err.code : "CRASH" },
          "local scratch launch retained for fenced recovery",
        );
        const [current] = await db
          .select({
            runStatus: runs.status,
            dialogStatus: scratchRuns.dialogStatus,
          })
          .from(runs)
          .innerJoin(scratchRuns, eq(scratchRuns.runId, runs.id))
          .where(eq(runs.id, runId))
          .limit(1);

        return launchResponse({
          runId,
          projectId: project.id,
          name,
          runStatus: current?.runStatus ?? "Running",
          dialogStatus: current?.dialogStatus ?? "Starting",
          branchName: branch,
          baseBranch: args.body.baseBranch,
          baseCommit,
          targetBranch: args.body.baseBranch,
          workMode: policy.workMode,
          reasoningEffort: policy.reasoningEffort,
          planMode: policy.planMode,
          visibility: effectiveVisibility,
        });
      }
      if (releaseOutcome === "create_issued") {
        log.warn(
          { runId, code: isMaisterError(err) ? err.code : "CRASH" },
          "local scratch launch failed after session.create admission",
        );
        await markScratchCrashed({
          db,
          runId,
          expectedAssignmentId: launchAssignmentId ?? undefined,
          executionHosts: hosts,
          preCreateFence: { mode: "create_failed", leaseToken: null },
          err,
        }).catch((markErr) =>
          log.error(
            {
              runId,
              markErr:
                markErr instanceof Error ? markErr.message : String(markErr),
            },
            "failed to mark post-admission local scratch run crashed",
          ),
        );
        throw err;
      }
      log.warn(
        {
          runId,
          code: isMaisterError(err) ? err.code : "CRASH",
          outcome: releaseOutcome,
        },
        releaseOutcome === "terminated"
          ? "local scratch launch refused before session creation"
          : "local scratch launch lost pre-create ownership",
      );
      throw err;
    }
    await markScratchCrashed({ db, runId, err }).catch((markErr) =>
      log.error(
        {
          runId,
          markErr: markErr instanceof Error ? markErr.message : String(markErr),
        },
        "failed to mark scratch run crashed",
      ),
    );
    throw err;
  }
}

/** The first prompt is frozen by session_ready; a process restart redrives it through the continuation worker. */
export async function launchScratchUntilReady(
  args: Parameters<typeof launchScratchRunStaged>[0],
  opts: { executionHosts?: ExecutionHosts } = {},
): Promise<{ runId: string }> {
  const launch = launchScratchRunStaged(args, opts);
  let step = await launch.next();

  while (!step.done) {
    const { stage, runId } = step.value;

    if (stage === "session_ready" && runId) {
      // Continue on the ordinary launch driver, including its retry, error state and compensation.
      // The durable intent and command owner serialize this wake with a worker redrive.
      void completeScratchLaunch(launch).catch((error: unknown) => {
        log.warn(
          { runId, code: isMaisterError(error) ? error.code : "CRASH" },
          "scratch-branch-dispatch-failed",
        );
      });

      return { runId };
    }
    step = await launch.next();
  }

  return { runId: step.value.runId };
}

export const launchCheckpointBranchUntilReady = launchScratchUntilReady;

async function completeScratchLaunch(
  launch: ReturnType<typeof launchScratchRunStaged>,
  onProgress?: (event: LaunchProgressEvent) => void,
): Promise<ScratchRunResponse> {
  let step = await launch.next();

  while (!step.done) {
    onProgress?.(step.value);
    step = await launch.next();
  }

  return step.value;
}

// Back-compat drain: non-route callers get a Promise<ScratchRunResponse>;
// `onProgress` observes stages without driving the generator directly.
export async function launchScratchRun(
  args: {
    body: ScratchLaunchInput;
    uploadedFiles?: readonly ScratchUploadedFileInput[];
    userId: string;
  },
  opts: {
    onProgress?: (ev: LaunchProgressEvent) => void;
    signal?: AbortSignal;
    executionHosts?: ExecutionHosts;
  } = {},
): Promise<ScratchRunResponse> {
  const gen = launchScratchRunStaged(args, {
    signal: opts.signal,
    executionHosts: opts.executionHosts,
  });

  return completeScratchLaunch(gen, opts.onProgress);
}

/** Branch history is copied per message. The final write rechecks the
 * create lease so a successor never duplicates an earlier committed copy. */
export async function publishScratchBranchHistory(args: {
  db: ExecutionDb;
  client: BoundClient;
  runId: string;
  branchContext: NonNullable<LocalScratchLaunch["branchContext"]>;
  worktreePath: string;
  projectRepoPath: string;
  assertOwner?: (tx: ExecutionDb) => Promise<void>;
}): Promise<void> {
  const { db, client, runId, branchContext, worktreePath, projectRepoPath } =
    args;

  for (const row of branchContext.messagesWithAttachments) {
    const copied = async (tx: ExecutionDb) => {
      const existing = await tx
        .select({ id: scratchAttachments.id })
        .from(scratchAttachments)
        .where(
          and(
            eq(scratchAttachments.runId, runId),
            eq(scratchAttachments.messageId, row.childMessageId),
          ),
        );

      if (!existing.length) return false;
      if (existing.length !== row.attachments.length + row.uploadedFiles.length)
        throw new MaisterError(
          "CONFLICT",
          "Scratch branch history is incomplete",
          {
            details: { reason: "unsafe_to_retry" },
          },
        );

      return true;
    };

    if (await copied(db)) continue;
    await args.assertOwner?.(db);
    const copies = await storeUploadedFiles({
      client,
      runId,
      messageId: row.childMessageId,
      scope: row.childMessageId,
      files: await readStagedBranchUploads(worktreePath, row.uploadedFiles),
    });
    const stored = storedAttachmentValues({
      runId,
      messageId: row.childMessageId,
      uploadedAttachments: copies,
      metadataAttachments: validateScratchAttachments(row.attachments, {
        projectRepoPath,
        worktreePath,
      }).map(metadataAttachmentRow),
    });

    await db.transaction(async (tx) => {
      await lockScratchRunRows(tx, runId);
      await args.assertOwner?.(tx);
      if (await copied(tx)) return;
      await assertRuntimeObjectsReferenceable(tx, uploadedObjectIds(stored));
      await tx.insert(scratchAttachments).values(stored);
    });
  }
}

// --- M36 Phase 5 (ADR-097): docked AI authoring assistant ------------------
// A scratch-run ACP session rooted at a NON-project local-package working dir.
// There is NO project, NO managed git worktree, NO `git worktree add`, NO
// workspace row. The session's cwd + sole confinement root is the local
// package's `working_dir` (already git-backed). The run is project-less:
// runs.project_id / scratch_runs.project_id stay NULL and scratch_runs.
// local_package_id carries the owner (DB XOR CHECK). runs.local_package_id is
// the launch-time snapshot every terminal/read path reads.

// ADR-097 access gate for a project-less local-package assistant run. The
// project-scoped action gate does not apply (there is no project), so the run is
// bound to its launching user (`runs.created_by_user_id`): only that user may
// READ it, and only that user WHILE holding a live working-dir lock may DRIVE it
// (send a message / recover). This closes the cross-user vector where any active
// user with a run id injects prompts into another editor's locked working dir.
export { assertLocalPackageAssistantActor };

export type LocalPackageAssistantLaunchInput = {
  localPackageId: string;
  sessionId: string;
  prompt: string;
  runnerId?: string;
  intent?: FlowAssistantIntent;
  focus?: FlowAssistantFocus;
  workMode?: ScratchWorkMode;
  reasoningEffort?: ScratchReasoningEffort;
  planMode?: ScratchPlanMode;
};

export type LocalPackageAssistantMessageInput = {
  localPackageId: string;
  sessionId: string;
  content: string;
  intent?: FlowAssistantIntent;
  focus?: FlowAssistantFocus;
};

export type LocalPackageAssistantRunnerOption = {
  id: string;
  label: string;
  adapter: CapabilityAgent;
  model: string | null;
  isDefault: boolean;
};

type ReadyLocalPackageAssistantRunnerOption =
  LocalPackageAssistantRunnerOption & {
    ready: boolean;
  };

function localPackageAssistantRunnerLabel(args: {
  id: string;
  model: string | null;
}): string {
  return args.model ? `${args.id} · ${args.model}` : args.id;
}

// Resolve the runner for a project-less assistant launch. There is no project
// (so no project default tier); the chain is launch-override → platform default.
async function resolveLocalPackageAssistantRunner(
  db: Db,
  body: LocalPackageAssistantLaunchInput,
): Promise<ScratchResolvedRunner> {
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

  const runnerRows = await db.select().from(platformAcpRunners);
  const resolution = resolveRunner({
    launchOverrideRunnerId: body.runnerId,
    step: { runnerId: null },
    projectFlow: { defaultRunnerId: null },
    platformFlow: { defaultRunnerId: null },
    project: { defaultRunnerId: null },
    platform: { defaultRunnerId: platformRuntime.defaultRunnerId },
    runners: runnerRows.map(runnerCatalogEntry),
  });

  return {
    resolution,
    executor: {
      id: resolution.runnerId,
      agent: resolution.capabilityAgent as CapabilityAgent,
      model: resolution.runnerSnapshot.model,
      executorRefId: resolution.runnerId,
      env: null,
    },
  };
}

export async function listLocalPackageAssistantRunners(
  db: Db = getDb() as Db,
): Promise<{
  runners: LocalPackageAssistantRunnerOption[];
  defaultRunnerId: string | null;
}> {
  const runtimeRows = await db
    .select()
    .from(platformRuntimeSettings)
    .where(eq(platformRuntimeSettings.id, "singleton"));
  const platformRuntime = runtimeRows[0] ?? null;
  const runnerRows = await db.select().from(platformAcpRunners);
  const runners = runnerRows
    .map((row: Record<string, any>): ReadyLocalPackageAssistantRunnerOption => {
      const ready = row.enabled === true && row.readinessStatus === "Ready";
      const model = typeof row.model === "string" ? row.model : null;

      return {
        id: row.id,
        label: localPackageAssistantRunnerLabel({ id: row.id, model }),
        adapter: row.capabilityAgent as CapabilityAgent,
        model,
        ready,
        isDefault: row.id === platformRuntime?.defaultRunnerId,
      };
    })
    .filter(
      (
        runner: ReadyLocalPackageAssistantRunnerOption,
      ): runner is ReadyLocalPackageAssistantRunnerOption & { ready: true } =>
        runner.ready,
    )
    .map(
      (
        runner: ReadyLocalPackageAssistantRunnerOption,
      ): LocalPackageAssistantRunnerOption => ({
        id: runner.id,
        label: runner.label,
        adapter: runner.adapter,
        model: runner.model,
        isDefault: runner.isDefault,
      }),
    )
    .sort(
      (
        a: LocalPackageAssistantRunnerOption,
        b: LocalPackageAssistantRunnerOption,
      ) =>
        Number(b.isDefault) - Number(a.isDefault) ||
        a.label.localeCompare(b.label),
    );

  log.debug(
    {
      runnerCount: runners.length,
      defaultRunnerId: platformRuntime?.defaultRunnerId ?? null,
    },
    "local-package assistant runners listed",
  );

  return {
    runners,
    defaultRunnerId: platformRuntime?.defaultRunnerId ?? null,
  };
}

async function loadActiveLocalPackage(db: Db, localPackageId: string) {
  const rows = await db
    .select()
    .from(localPackages)
    .where(eq(localPackages.id, localPackageId));
  const pkg = rows[0];

  if (!pkg || pkg.status !== "active") {
    throw new MaisterError(
      "PRECONDITION",
      `local package not found or not active: ${localPackageId}`,
    );
  }

  return pkg;
}

export async function postProcessRecoveredPackageTurn(
  db: Db,
  runId: string,
  owner: Readonly<{
    localPackageId: string;
    postprocessActionId: string;
    lockGeneration: string;
  }>,
): Promise<void> {
  const pkg = await loadActiveLocalPackage(db, owner.localPackageId);

  await postProcessFlowAssistantTurn({
    db,
    runId,
    localPackage: pkg,
    actionId: owner.postprocessActionId,
    lockGeneration: owner.lockGeneration,
    assertCanApply: () => assertHoldsLock(pkg.id, owner.lockGeneration, db),
  });
}

export async function applyRecordedPackageTurn(
  db: Db,
  runId: string,
  owner: Readonly<{
    localPackageId: string;
    postprocessActionId: string;
    lockGeneration: string;
  }>,
): Promise<void> {
  const pkg = await loadActiveLocalPackage(db, owner.localPackageId);

  await applyJournalledFlowAssistantTurnAction({
    db,
    runId,
    localPackage: pkg,
    actionId: owner.postprocessActionId,
    lockGeneration: owner.lockGeneration,
    assertCanApply: () => assertHoldsLock(pkg.id, owner.lockGeneration, db),
  });
}

// Launch a docked AI authoring assistant session against a local-package
// working dir. Project-less; runs IN the existing git-backed working dir (no
// worktree add, no workspace row); base branch/commit are read from it.
//
// ADR-110 staged-stream addendum (2026-06-29): mirrors launchScratchRunStaged —
// runs every precondition up to the first `yield "precondition"`, so the route
// can drive ONE `.next()` and turn a head-check failure into a JSON error
// (status preserved) BEFORE committing to a `text/event-stream` response.
// `session_ready` is yielded after the run row is persisted with the resume
// handle but BEFORE the first turn, so the editor attaches the live SSE
// (transcript + working badge) before turn 1 streams. `opts.signal` is checked
// at each side-effect boundary so a client cancel marks the run Crashed — no
// orphan supervisor session.
export async function* launchLocalPackageAssistantStaged(
  args: {
    body: LocalPackageAssistantLaunchInput;
    uploadedFiles?: readonly ScratchUploadedFileInput[];
    userId: string;
  },
  opts: { signal?: AbortSignal; executionHosts?: ExecutionHosts } = {},
): AsyncGenerator<LaunchProgressEvent, ScratchRunResponse, void> {
  const db = getDb() as Db;

  // Member-level RBAC (ADR-096): authoring a local package is any active user.
  await requireActiveSession();

  const pkg = await loadActiveLocalPackage(db, args.body.localPackageId);

  await assertHoldsLock(pkg.id, args.body.sessionId, db);

  const { executor, resolution: runnerResolution } =
    await resolveLocalPackageAssistantRunner(db, args.body);

  const policy = scratchPolicy(args.body);
  const intent = normalizeFlowAssistantIntent(args.body.intent);
  // The assistant carries no project capability catalog — an empty selectable
  // set. The flow-authoring skill is seeded by the Studio surface (separate
  // task); the backend foundation materializes a bare per-adapter profile.
  const profile = resolveCapabilityProfile({
    projectId: pkg.id,
    executorAgent: executor.agent,
    planMode: policy.planMode,
    workMode: policy.workMode,
    reasoningEffort: policy.reasoningEffort,
    catalog: [],
  });

  const hosts = opts.executionHosts ?? createExecutionHosts({ db });
  const placementHost = await localHost({ db, transport: hosts.transport });
  const executionDataPlaneMode = executionDataPlaneModeForHost(placementHost);

  const rawPrompt = args.body.prompt.trim();
  const hasInitialPrompt = rawPrompt.length > 0;

  if ((args.uploadedFiles?.length ?? 0) > 0 && !hasInitialPrompt) {
    throw new MaisterError(
      "CONFIG",
      "An initial prompt is required when attaching files at launch",
    );
  }

  await assertAssistantCapacityAvailable({ db });

  // Every precondition has passed; the route turns this first yield into the
  // signal to start streaming (a throw above here is still a JSON error).
  yield launchProgress("precondition");

  const workingDir = pkg.workingDir as string;

  await ensureLocalPackageGitExclude(workingDir);

  // Base branch/commit are read from the EXISTING working dir — no new branch.
  const baseBranch =
    (await currentBranchName(workingDir)) ?? pkg.branchName ?? "main";
  const baseCommit = await headCommit({ worktreePath: workingDir });

  const runId = randomUUID();
  const prompt = hasInitialPrompt
    ? decoratePromptForPlanMode({
        planMode: policy.planMode,
        workMode: policy.workMode,
        reasoningEffort: policy.reasoningEffort,
        prompt: rawPrompt,
      })
    : "";
  const flowContext = hasInitialPrompt
    ? await buildFlowAssistantContext({
        localPackage: pkg,
        intent,
        focus: args.body.focus,
        runnerLabel: `${runnerResolution.runnerId} (${executor.agent})`,
      })
    : null;
  const now = new Date();
  const name = pkg.name ? `${pkg.name} assistant` : scratchNameFallback(prompt);
  const messageId = hasInitialPrompt ? randomUUID() : null;
  const initialMessage = hasInitialPrompt
    ? userScratchMessageDraft({ content: rawPrompt })
    : null;

  // Before the run row commits, every materialization failure needs an explicit
  // compensator: there is no durable scratch record yet for a terminal sweep.
  opts.signal?.throwIfAborted();
  yield launchProgress("materializing", executor.agent);

  let materialized: Awaited<ReturnType<typeof materializeCapabilityProfile>>;
  let adapterLaunch: typeof materialized.adapterLaunch;
  // ADR-166: the `launch` generation the run-insert tx mints; the session is
  // created through the client bound to it.
  let launchAssignmentId: string | null = null;
  let resolvedBrainContext = true;

  try {
    materialized = await materializeCapabilityProfile({
      runId,
      worktreePath: workingDir,
      executor: {
        agent: executor.agent,
        model: executor.model,
        executorRefId: executor.executorRefId,
      },
      workMode: policy.workMode,
      reasoningEffort: policy.reasoningEffort,
      profile,
    });

    // T5.3: seed the flow-authoring skill into the session's per-adapter target
    // (the assistant has no project catalog, so this is its only skill). The
    // returned env (codex CODEX_HOME redirect; empty for cwd adapters) is merged
    // into the session adapterLaunch below.
    const authoringSkill = await materializeFlowAuthoringSkill({
      agent: executor.agent,
      worktreePath: workingDir,
      runId,
    });

    adapterLaunch = {
      ...materialized.adapterLaunch,
      env: { ...materialized.adapterLaunch.env, ...authoringSkill.env },
    };

    // Single launch insert: project-less runs + scratch_runs rows, snapshotting
    // local_package_id. NO workspace row (no managed worktree). The XOR CHECK on
    // scratch_runs enforces local_package_id-set / project_id-null.
    launchAssignmentId = await db.transaction(async (tx: Db) => {
      await assertAssistantCapacityAvailableInTransaction(tx);
      resolvedBrainContext = await resolveLaunchBrainContext(tx, {
        projectId: null,
      });

      const assistantSession = defaultRunSessionValues(runId, runnerResolution);
      const isolationCapture = await captureOptionalRunIsolation(
        tx as unknown as ExecutionDb,
        {
          projectId: null,
          slots: [{ slotKey: "default", runnerId: assistantSession.runnerId }],
          authoritySource: ["scratch-local-package", pkg.id, args.userId],
        },
      );

      await tx.insert(runs).values({
        id: runId,
        runKind: "scratch",
        executionDataPlaneMode,
        taskId: null,
        projectId: null,
        localPackageId: pkg.id,
        brainContext: resolvedBrainContext,
        flowId: null,
        // M42 (ADR-114): runner identity lives on `run_sessions` (inserted below).
        status: "Running",
        currentStepId: scratchStepId(),
        flowVersion: "scratch",
        flowRevision: "manual",
        flowRevisionId: null,
        createdByUserId: args.userId,
        startedAt: now,
        resumeStartedAt: now,
        ...isolationCapture,
      });
      // M42 (ADR-114): a local-package assistant run is single-`default`-session.
      await tx.insert(runSessions).values({
        id: randomUUID(),
        ...assistantSession,
      });
      await tx.insert(scratchRuns).values({
        runId,
        lessonSourcesFromLaunch: true,
        projectId: null,
        localPackageId: pkg.id,
        name,
        initialPrompt: args.body.prompt,
        workMode: policy.workMode,
        reasoningEffort: policy.reasoningEffort,
        planMode: policy.planMode,
        linkedTaskId: null,
        linkedIssueUrl: null,
        baseBranch,
        baseCommit,
        targetBranch: baseBranch,
        dialogStatus: "Starting",
        createdByUserId: args.userId,
        lastUserMessageAt: hasInitialPrompt ? now : null,
        updatedAt: now,
      });
      const placement = await mintPlacement(tx, {
        runId,
        reason: "launch",
        host: placementHost,
      });

      if (initialMessage && messageId) {
        await appendScratchMessage(tx, {
          id: messageId,
          senderUserId: args.userId,
          runId,
          role: "user",
          content: initialMessage.content,
        });
      }
      await tx.insert(scratchCapabilityProfiles).values({
        id: randomUUID(),
        runId,
        profileDigest: profile.profileDigest,
        materializedPath: materialized.rootPath,
        selectedMcpIds: profile.selectedMcpIds,
        selectedSkillIds: profile.selectedSkillIds,
        selectedRuleIds: profile.selectedRuleIds,
        restrictions: {
          selectedRestrictionIds: profile.selectedRestrictionIds,
          selectedAgentDefinitionIds: profile.selectedAgentDefinitionIds,
        },
        adapterLaunch,
        downgradeNotes: downgradeNotes(profile),
      });

      return placement.id;
    });
  } catch (err) {
    await cleanupLocalPackageAssistantMaterialization({
      workingDir,
      runId,
    });
    throw err;
  }

  // Tracked so a turn failure AFTER the session exists tears it down — the
  // supervisor's session-delete purges any open permission deferred (HARD RULE:
  // every failure path that created a deferred releases it).
  let createdSessionId: string | null = null;

  try {
    // Cancel here (post-commit) marks the run Crashed via this catch — the
    // run row is a tracked row, not an orphan.
    opts.signal?.throwIfAborted();
    yield launchProgress("spawning");

    const { client, admin } = await hosts.executionFor(runId, {
      assignmentId: launchAssignmentId,
    });
    const uploadedFiles = args.uploadedFiles ?? [];
    let uploadedAttachments: ReturnType<typeof uploadedFileMetadata>[] = [];

    if (uploadedFiles.length > 0) {
      log.debug(
        {
          localPackageId: pkg.id,
          runId,
          uploadedFileCount: uploadedFiles.length,
          totalBytes: uploadedFiles.reduce((sum, f) => sum + f.byteSize, 0),
        },
        "publishing studio assistant launch attachments",
      );
      uploadedAttachments = await storeUploadedFiles({
        client,
        runId,
        messageId,
        scope: "launch",
        files: uploadedFiles,
      });
      try {
        await db.transaction(async (tx: Db) => {
          await assertRuntimeObjectsReferenceable(
            tx,
            uploadedAttachments.map((a) => a.value),
          );
          await tx.insert(scratchAttachments).values(
            uploadedAttachments.map((attachment) => ({
              id: randomUUID(),
              runId,
              messageId,
              kind: attachment.kind,
              label: attachment.label,
              value: attachment.value,
              fileName: attachment.fileName,
              mimeType: attachment.mimeType,
              byteSize: attachment.byteSize,
              sha256: attachment.sha256,
              storagePath: attachment.storagePath,
            })),
          );
        });
        log.info(
          { runId, attachmentCount: uploadedAttachments.length },
          "studio assistant launch attachments committed",
        );
      } catch (err) {
        await Promise.allSettled(
          uploadedAttachments.map((attachment) =>
            client.deleteRuntimeObject({
              objectId: attachment.value,
              generation: 1,
            }),
          ),
        );
        log.error(
          {
            runId,
            attachmentCount: uploadedAttachments.length,
            err: err instanceof Error ? err.message : String(err),
          },
          "studio assistant launch attachment commit failed; compensated host objects",
        );
        throw err;
      }
    }
    const capabilityBundle = await publishCapabilityBundle({
      client,
      runId,
      sourceId: "scratch-session",
      profileLogicalName: "scratch-capability-profile.json",
      profilePath: materialized.profilePath,
      instructionsLogicalName: "scratch-capability-instructions.md",
      instructionsPath: materialized.instructionsPath,
    });
    const initialAmbient =
      hasInitialPrompt && messageId
        ? await assembleScratchAmbientContext({
            db,
            runId,
            projectId: null,
            brainContext: resolvedBrainContext,
            userId: args.userId,
            queryText: rawPrompt,
            scratchMessageId: messageId,
            scratchTurnSeq: 1,
            persistSnapshot: true,
          })
        : null;
    const baseLaunchPrompt = appendPackageSkillsPrompt(
      normalizeScratchPrompt(
        groundedFlowAssistantPrompt({
          context: flowContext?.prompt ?? "",
          prompt,
        }),
        executor.agent,
        { runId },
      ),
      await workspacePackageSkillsPrompt(workingDir, runId),
    );
    const launchPrompt =
      initialAmbient && initialAmbient.promptBlock.length > 0
        ? `${baseLaunchPrompt}\n\n${initialAmbient.promptBlock}`
        : baseLaunchPrompt;
    const postprocessActionId = randomUUID();
    const launchOwner = {
      variant: "package_initial" as const,
      localPackageId: pkg.id,
      postprocessActionId,
      lockGeneration: args.body.sessionId,
    };
    const launchContentBlocks = scratchPromptContentBlocks(
      launchPrompt,
      uploadedAttachments,
    );
    const launchPayload = {
      stepId: scratchStepId(),
      prompt: launchPrompt,
      ...(launchContentBlocks ? { contentBlocks: launchContentBlocks } : {}),
    };

    const createOwner: ScratchCreateOwner = {
      variant: "package_scratch",
      scratchRunId: runId,
      turnId: client.assignment.id,
      promptOrdinal: 0,
      localPackageId: pkg.id,
      postprocessActionId,
      lockGeneration: args.body.sessionId,
    };
    const createContinuation = {
      version: 1 as const,
      kind: "package_initial" as const,
      sourceMessageId: messageId,
      payload: hasInitialPrompt ? launchPayload : null,
    };
    const session = await client.createOwnedSession(
      createOwner,
      async () => {
        const knowledge = await issueScratchKnowledgeFacade(db, client);

        return {
          readOnlySession: true,
          stepId: scratchStepId(),
          executor: runnerExecutorInput(runnerResolution.runnerSnapshot),
          runner: runnerSupervisorInput({
            snapshot: runnerResolution.runnerSnapshot,
          }),
          capabilityProfileObjectId: capabilityBundle.profileObjectId,
          capabilityInstructionsObjectId: capabilityBundle.instructionsObjectId,
          adapterLaunch: mergeRunnerAdapterLaunch(
            runnerResolution.runnerSnapshot,
            adapterLaunch,
          ),
          mcpServers: [
            ...materialized.mcpServers,
            ...(knowledge ? [knowledge] : []),
          ],
        };
      },
      {
        prepareContinuation: async () => createContinuation,
        assertCommit: (tx) =>
          assertScratchCreateContinuation(
            tx,
            client,
            createOwner,
            createContinuation,
          ),
      },
    );

    createdSessionId = session.sessionId;
    const completedCreate = await completeOwnedScratchCreate(
      db,
      { client, admin },
      createOwner,
      session,
    );

    // Run row is persisted with the resume handle; surface `runId` so the
    // editor attaches the live run SSE BEFORE the first turn streams.
    yield launchProgress("session_ready", undefined, {
      runId,
      dialogUrl: `/scratch-runs/${runId}`,
    });

    if (!hasInitialPrompt || !completedCreate?.payload) {
      return localPackageAssistantResponse({
        runId,
        name,
        runStatus: runStatusForDialogStatus("WaitingForUser"),
        dialogStatus: "WaitingForUser",
        baseBranch,
        baseCommit,
        policy,
      });
    }

    const promptResult = await sendScratchPromptAndProjectEvents({
      runId,
      sessionId: session.sessionId,
      ...completedCreate.payload,
      execution: { client, admin },
      owner: launchOwner,
    });
    const dialogStatus = await readScratchDialogStatus(db, runId);
    const actionResult =
      promptResult.stopReason === "end_turn"
        ? await postProcessFlowAssistantTurn({
            db,
            localPackage: pkg,
            runId,
            actionId: postprocessActionId,
            lockGeneration: args.body.sessionId,
            assertCanApply: () =>
              assertHoldsLock(pkg.id, args.body.sessionId, db),
          })
        : undefined;

    log.info(
      {
        runId,
        localPackageId: pkg.id,
        runnerId: runnerResolution.runnerId,
        createdByUserId: args.userId,
        intent,
        readOnlySession: true,
        dialogStatus,
        stopReason: promptResult.stopReason,
        actionStatus: actionResult?.status ?? null,
      },
      "local-package assistant run launched",
    );

    return localPackageAssistantResponse({
      runId,
      name,
      runStatus: runStatusForDialogStatus(dialogStatus),
      dialogStatus,
      baseBranch,
      baseCommit,
      policy,
      actionResult,
    });
  } catch (err) {
    if (
      err instanceof SessionCreatePending ||
      err instanceof ScratchCreateHandoffPending ||
      err instanceof ScratchPromptContinuationPending
    ) {
      const dialogStatus =
        err instanceof ScratchPromptContinuationPending
          ? await readScratchDialogStatus(db, runId)
          : "Starting";

      log.warn(
        {
          runId,
          commandId: err.details?.commandId,
          reason: err.details?.reason,
        },
        err instanceof ScratchPromptContinuationPending
          ? "package-scratch-prompt-continuation-retained"
          : "package-scratch-create-continuation-retained",
      );

      return localPackageAssistantResponse({
        runId,
        name,
        runStatus: runStatusForDialogStatus(dialogStatus),
        dialogStatus,
        baseBranch,
        baseCommit,
        policy,
      });
    }
    // ADR-166 E-EH-11: a fenced, superseded or owner-retained turn belongs to
    // another owner — no teardown, no terminal write from this driver.
    if (isYieldedScratchTurn(err)) {
      log.warn(
        {
          runId,
          reason: isMaisterError(err) ? err.details?.reason : undefined,
        },
        "driver-yielded",
      );
      throw err;
    }
    // No prompt was admitted, so no deferred exists and the live session is
    // kept for the resend; the dialog stays retryable instead of crashing. The
    // same holds for a turn the host's outbox pressure refused or parked
    // (ADR-183).
    if (err instanceof PromptIncarnationPending || isHostPressureFailure(err)) {
      noteScratchAdmissionYield(runId, err);
      await markScratchPromptRetryable({ db, runId, err }).catch((markErr) =>
        log.error(
          {
            runId,
            markErr:
              markErr instanceof Error ? markErr.message : String(markErr),
          },
          "failed to mark local-package assistant prompt retryable",
        ),
      );
      throw err;
    }
    // Release any open permission deferred the turn created: deleting the
    // supervisor session purges all pending deferreds for it (purgeSession).
    if (createdSessionId) {
      await deleteScratchSupervisorSessionIfLive(
        createdSessionId,
        runId,
        undefined,
        db,
      ).catch((delErr) =>
        log.error(
          {
            runId,
            delErr: delErr instanceof Error ? delErr.message : String(delErr),
          },
          "failed to release supervisor session on assistant launch failure",
        ),
      );
    }
    await markScratchCrashed({
      db,
      runId,
      err,
    }).catch((markErr) =>
      log.error(
        {
          runId,
          markErr: markErr instanceof Error ? markErr.message : String(markErr),
        },
        "failed to mark local-package assistant run crashed",
      ),
    );
    throw err;
  }
}

// Back-compat drain: non-route callers get a Promise<ScratchRunResponse>,
// running the staged generator to completion. Mirrors how `launchScratchRun`
// wraps `launchScratchRunStaged` so existing direct callers/tests are unchanged.
export async function launchLocalPackageAssistant(args: {
  body: LocalPackageAssistantLaunchInput;
  userId: string;
}): Promise<ScratchRunResponse> {
  const gen = launchLocalPackageAssistantStaged(args);
  let step = await gen.next();

  while (!step.done) step = await gen.next();

  return step.value;
}

function localPackageAssistantResponse(args: {
  runId: string;
  name: string | null;
  runStatus: RunStatus;
  dialogStatus: ScratchDialogStatus;
  baseBranch: string;
  baseCommit: string;
  policy: ReturnType<typeof scratchPolicy>;
  actionResult?: FlowActionResultPayload | null;
}): ScratchRunResponse {
  const response: ScratchRunResponse = {
    runId: args.runId,
    dialogUrl: `/scratch-runs/${args.runId}`,
    status: {
      runId: args.runId,
      // Project-less: the DTO projectId field is empty for a local-package run.
      projectId: "",
      name: args.name,
      runStatus: args.runStatus,
      dialogStatus: args.dialogStatus,
      branchName: args.baseBranch,
      baseBranch: args.baseBranch,
      baseCommit: args.baseCommit,
      targetBranch: args.baseBranch,
      workMode: args.policy.workMode,
      reasoningEffort: args.policy.reasoningEffort,
      planMode: args.policy.planMode,
      visibility: "private",
    },
  };

  if (args.actionResult !== undefined) {
    response.actionResult = args.actionResult;
  }

  return response;
}

function groundedFlowAssistantPrompt(args: {
  context: string;
  prompt: string;
}): string {
  if (!args.context.trim()) return args.prompt;

  return `${args.context}\n\n# User request\n${args.prompt}`;
}

// Follow-up turns reuse the SAME live ACP session, but file hashes from earlier
// turns become stale after an action is applied. Send a compact fresh package
// state on every follow-up: current inventory hashes, active flow, validation
// issues, grammar, focus, and then the user's text. Duplicate replay of prior
// turns is prevented separately by the stream resume offset (events.ts).
function followUpFlowAssistantPrompt(args: {
  context: string;
  prompt: string;
}): string {
  if (!args.context.trim()) return args.prompt;

  return `${args.context}\n\n# User request\n${args.prompt}`;
}

// ADR-097 / ADR-245: discriminate Web-local workspaces (non-null local paths)
// from host-owned supervisor workspaces (`worktreePath: null`, `parentRepoPath: null`).
type ScratchWorkspaceLike = ScratchWorkspaceTarget;

async function loadScratchRows(db: Db, runId: string) {
  const runRows = await db.select().from(runs).where(eq(runs.id, runId));
  const run = runRows[0];

  if (!run) {
    throw new MaisterError("PRECONDITION", `run not found: ${runId}`);
  }
  if (run.runKind !== "scratch") {
    throw new MaisterError("PRECONDITION", `run is not scratch: ${runId}`);
  }

  const [scratchRows, workspaceRows] = await Promise.all([
    db.select().from(scratchRuns).where(eq(scratchRuns.runId, runId)),
    db.select().from(workspaces).where(eq(workspaces.runId, runId)),
  ]);
  const scratch = scratchRows[0];

  if (!scratch) {
    throw new MaisterError(
      "PRECONDITION",
      `scratch metadata not found: ${runId}`,
    );
  }

  let workspace: ScratchWorkspaceLike;

  if (workspaceRows[0]) {
    workspace = toScratchWorkspaceTarget(workspaceRows[0], runId);
  } else if (run.localPackageId) {
    const pkgRows = await db
      .select()
      .from(localPackages)
      .where(eq(localPackages.id, run.localPackageId));
    const pkg = pkgRows[0];

    if (!pkg) {
      throw new MaisterError(
        "PRECONDITION",
        `local package not found for assistant run: ${runId}`,
      );
    }

    workspace = {
      ownershipKind: "local",
      worktreePath: pkg.workingDir,
      parentRepoPath: pkg.workingDir,
      removedAt: null,
    };
  } else {
    throw new MaisterError("PRECONDITION", `workspace not found: ${runId}`);
  }

  return {
    run,
    scratch,
    workspace,
    workspaceId: workspaceRows[0]?.id ?? null,
  };
}

/** ADR-182 D-D1/D-D2: the running turn a busy message can be steered into —
 * the run's newest owned scratch prompt, accepted on the current assignment and
 * session, on an incarnation that advertised steering. Anything else queues. */
async function prepareBusyScratchSteer(
  tx: Db,
  input: {
    runId: string;
    assignmentId: string | null;
    hostSessionId: string;
    client: BoundClient;
    contentBlocks: NonNullable<ReturnType<typeof scratchPromptContentBlocks>>;
  },
): Promise<(PreparedSteer & { parentCommandId: string }) | null> {
  if (!input.assignmentId || input.client.assignment.id !== input.assignmentId)
    return null;
  const [parent] = await tx
    .select()
    .from(executionCommands)
    .where(
      and(
        eq(executionCommands.runId, input.runId),
        eq(executionCommands.kind, "session.prompt"),
        eq(executionCommands.ownerKind, "scratch_message"),
        eq(executionCommands.state, "accepted"),
        eq(executionCommands.executionAssignmentId, input.assignmentId),
        eq(executionCommands.targetSessionId, input.hostSessionId),
      ),
    )
    .orderBy(desc(executionCommands.createdAt))
    .limit(1);
  const incarnationId = (parent?.ownerRef as { incarnationId?: unknown } | null)
    ?.incarnationId;

  if (!parent || typeof incarnationId !== "string") return null;
  if (!(await canSteerPrompt(tx, input.client.host, parent, incarnationId)))
    return null;
  const prepared = await input.client.prepareSteer(tx, input.hostSessionId, {
    contentBlocks: input.contentBlocks,
    parentCommandId: parent.id,
  });

  return { ...prepared, parentCommandId: parent.id };
}

/** Deliver a busy-arm steer after its intent committed; the settlement runs in
 * the transaction that writes the ledger's terminal state. A refusal has
 * flipped the row back to `queued` — the turn may already have ended, so the
 * dispatcher is woken (D-D3 caller 2). An unsettled outcome is still an
 * accepted message: the row and its open command are durable and the receipt
 * fold settles them, so the caller is answered `steered` — an error here
 * would invite a resend, and scratch has no idempotency key. */
async function deliverBusyScratchSteer(
  db: Db,
  runId: string,
  messageId: string,
  steer: PreparedSteer,
  executionHosts?: ExecutionHosts,
): Promise<ScratchMessageDelivery> {
  const command = { id: steer.commandId, runId };
  let settled = false;

  try {
    await steer.deliver({
      onAck: async (tx) => {
        await settleSteerCommand(tx, command, { kind: "injected" });
        settled = true;
      },
      onReject: async (tx, error) => {
        await settleSteerCommand(tx, command, {
          kind: "refused",
          reason: steerRefusalReason(error),
        });
        settled = true;
      },
    });
  } catch (err) {
    if (!settled) {
      log.warn(
        {
          runId,
          messageId,
          commandId: steer.commandId,
          code: isMaisterError(err) ? err.code : "UNKNOWN",
          reason: isMaisterError(err) ? (err.details?.reason ?? null) : null,
        },
        "scratch-steer-outcome-pending",
      );

      return "steered";
    }
  }
  const [row] = await db
    .select({ delivery: runMessages.delivery })
    .from(runMessages)
    .where(eq(runMessages.id, messageId));

  if (row?.delivery !== "queued") return "steered";
  log.info(
    { runId, messageId, reason: "steer_refused" },
    "scratch-message-queued",
  );
  wakeQueuedScratchDispatch(db, runId, executionHosts);

  return "queued";
}

/** ADR-182: messages that were queued when the dialog crashed are sent before
 * the message that recovers it — the recover message joins the queue behind
 * them. Returns whether it did; the caller then leaves the dialog
 * `WaitingForUser` and wakes the dispatcher instead of prompting. */
export async function queueScratchRecoverMessageBehind(
  tx: Db,
  runId: string,
  content: string,
  senderUserId?: string,
): Promise<boolean> {
  await lockScratchRunRows(tx, runId);
  const [queuedAhead] = await tx
    .select({ id: runMessages.id })
    .from(runMessages)
    .where(
      and(eq(runMessages.runId, runId), eq(runMessages.delivery, "queued")),
    )
    .limit(1);

  if (!queuedAhead) return false;
  const { sequence } = await appendScratchMessage(tx, {
    runId,
    role: "user",
    content,
    delivery: "queued",
    senderUserId,
  });

  log.info({ runId, sequence }, "scratch-recover-message-queued-behind");

  return true;
}

function isSenderGrantRevokedError(err: unknown): err is MaisterError {
  if (!isMaisterError(err)) return false;
  if (
    err.code === "UNAUTHORIZED" ||
    err.code === "ACCOUNT_INACTIVE" ||
    err.code === "PASSWORD_CHANGE_REQUIRED"
  ) {
    return true;
  }

  return (
    err.code === "PRECONDITION" &&
    (err.details?.reason === "run_unavailable" ||
      err.details?.reason === "knowledge_reference_unavailable")
  );
}

function blockedSenderGrantFields(messageId: string, err: MaisterError) {
  const reason =
    typeof err.details?.reason === "string"
      ? err.details.reason
      : "sender_grant_revoked";

  return {
    reason,
    values: {
      errorCode: err.code,
      errorMessage: "Queued turn blocked because sender authorization changed",
      errorMetadata: { reason, blockedMessageId: messageId },
      updatedAt: new Date(),
    },
  };
}

type QueuedScratchClaim =
  | {
      skipped:
        "not_waiting" | "nothing_queued" | "candidate_changed" | "cas_lost";
    }
  | { skipped: "sender_unauthorized"; error: MaisterError }
  | {
      intent: ScratchPromptIntent;
      message: {
        id: string;
        sequence: number;
        content: string;
        createdAt: Date;
      };
      isLocalPackageAssistant: boolean;
      hostSessionId: string;
      capabilityAgent: string | null;
      remaining: number;
      attachments: ReturnType<typeof promptAttachmentOrder>;
    };

/** Detached: a dispatch awaits the whole next turn, and no caller of this
 * waits for it (ADR-182 C27). */
export function wakeQueuedScratchDispatch(
  db: Db,
  runId: string,
  executionHosts?: ExecutionHosts,
): void {
  void dispatchQueuedScratchMessages(db, runId, executionHosts).catch(
    (err: unknown) =>
      log.warn(
        {
          runId,
          code: isMaisterError(err) ? err.code : "UNKNOWN",
          err: err instanceof Error ? err.message : String(err),
        },
        "scratch-queued-dispatch-failed",
      ),
  );
}

/**
 * ADR-182 D-D3: send the oldest queued message as the next turn. ONE
 * transaction under the run and `scratch_runs` locks requires the dialog to be
 * waiting, CASes the row `queued → prompted` and flips the dialog to
 * `Running`; the turn then runs outside it and fails exactly like a directly
 * sent message — including the same window a direct send has between that
 * commit and the prompt's admission (A4). Callers: the previous turn's
 * `afterCommit`, a steer refusal (live or folded by recovery), a send that
 * found older rows queued, a Recover, and the agent continuation worker's
 * scratch arm (`source: "redrive"`, the owner of a row left behind by a
 * process death or a retryable failure). Concurrent callers serialize on the
 * locks; the loser answers `{dispatched: false}`.
 */
export async function dispatchQueuedScratchMessages(
  db: Db,
  runId: string,
  executionHosts?: ExecutionHosts,
  opts: { source?: "redrive"; signal?: AbortSignal } = {},
): Promise<{
  dispatched: boolean;
  skipped?: "not_waiting" | "nothing_queued" | "cas_lost";
}> {
  const [candidate] = await db
    .select({
      dialogStatus: scratchRuns.dialogStatus,
      errorMetadata: scratchRuns.errorMetadata,
      branchSourceRunId: scratchRuns.branchSourceRunId,
    })
    .from(scratchRuns)
    .where(eq(scratchRuns.runId, runId));

  if (
    candidate?.dialogStatus !== "WaitingForUser" ||
    candidate.errorMetadata?.reason === "context_exhausted"
  )
    return { dispatched: false, skipped: "not_waiting" };
  const [queued] = await db
    .select({
      id: runMessages.id,
      content: runMessages.content,
      sequence: runMessages.sequence,
      senderUserId: runMessages.senderUserId,
      viaOperationId: runMessages.viaOperationId,
    })
    .from(runMessages)
    .where(
      and(eq(runMessages.runId, runId), eq(runMessages.delivery, "queued")),
    )
    .orderBy(
      sql`CASE WHEN ${runMessages.viaOperationId} LIKE 'scratch-ask:%' THEN 0 ELSE 1 END`,
      asc(runMessages.sequence),
    )
    .limit(1);

  if (!queued) return { dispatched: false, skipped: "nothing_queued" };
  if (
    opts.source === "redrive" &&
    candidate.errorMetadata?.blockedMessageId === queued.id
  ) {
    return { dispatched: false, skipped: "not_waiting" };
  }
  const [queuedRunMeta] = await db
    .select({
      projectId: runs.projectId,
      localPackageId: runs.localPackageId,
      createdByUserId: runs.createdByUserId,
      brainContext: runs.brainContext,
    })
    .from(runs)
    .where(eq(runs.id, runId));

  // B6: Verify original sender & knowledge disclosure grants BEFORE performing
  // any host-side epoch rebinding or ambient retrieval so revoked members never
  // read/reupload bytes or mutate `scratch_attachments`.
  if (queued.senderUserId) {
    try {
      if (queuedRunMeta?.projectId) {
        await authorizeProjectScratchRun(
          db,
          runId,
          queued.senderUserId,
          "operateScratchRun",
        );
        let preDisclosureContended = false;

        try {
          await authorizeRunsKnowledgeDisclosure(
            db,
            { kind: "user", userId: queued.senderUserId },
            [runId],
            { noWait: true },
          );
        } catch (discErr) {
          if (pgErrorOf(discErr)?.code === "55P03") {
            preDisclosureContended = true;
          } else {
            throw discErr;
          }
        }
        if (preDisclosureContended) {
          const stillWaiting = await db.transaction(async (tx: Db) => {
            await lockScratchRunRows(tx, runId);
            const [s] = await tx
              .select({
                dialogStatus: scratchRuns.dialogStatus,
                errorMetadata: scratchRuns.errorMetadata,
              })
              .from(scratchRuns)
              .where(eq(scratchRuns.runId, runId));

            if (
              s?.dialogStatus !== "WaitingForUser" ||
              s.errorMetadata?.reason === "context_exhausted"
            ) {
              return false;
            }
            await authorizeRunsKnowledgeDisclosure(
              tx,
              { kind: "user", userId: queued.senderUserId! },
              [runId],
            );

            return true;
          });

          if (!stillWaiting) {
            log.info(
              { runId, reason: "not_waiting" },
              "scratch-queued-dispatch-skipped",
            );

            return { dispatched: false, skipped: "not_waiting" };
          }
        }
      } else if (queuedRunMeta?.localPackageId) {
        await assertLocalPackageAssistantActor(
          {
            createdByUserId: queuedRunMeta.createdByUserId,
            localPackageId: queuedRunMeta.localPackageId,
          },
          queued.senderUserId,
          { requireLock: true },
          db,
        );
      }
    } catch (grantErr) {
      if (!isSenderGrantRevokedError(grantErr)) throw grantErr;
      const blocked = blockedSenderGrantFields(queued.id, grantErr);

      await db.transaction(async (tx: Db) => {
        await lockScratchRunRows(tx, runId);
        const [waiting] = await tx
          .select({ dialogStatus: scratchRuns.dialogStatus })
          .from(scratchRuns)
          .where(eq(scratchRuns.runId, runId));

        if (waiting?.dialogStatus !== "WaitingForUser") return;
        const [head] = await tx
          .select({ id: runMessages.id })
          .from(runMessages)
          .where(
            and(
              eq(runMessages.runId, runId),
              eq(runMessages.delivery, "queued"),
            ),
          )
          .orderBy(
            sql`CASE WHEN ${runMessages.viaOperationId} LIKE 'scratch-ask:%' THEN 0 ELSE 1 END`,
            asc(runMessages.sequence),
          )
          .limit(1);

        if (head?.id !== queued.id) return;
        await tx
          .update(scratchRuns)
          .set(blocked.values)
          .where(eq(scratchRuns.runId, runId));
      });
      if (opts.source === "redrive") {
        log.warn(
          { runId, reason: blocked.reason },
          "scratch-queued-redrive-blocked-unauthorized-sender",
        );

        return { dispatched: false, skipped: "not_waiting" };
      }
      throw grantErr;
    }
  }

  let branchLaunchPayload: Awaited<
    ReturnType<typeof readQueuedBranchLaunchPayload>
  >;
  let initialSource: Awaited<
    ReturnType<typeof readProductScratchInitialSource>
  >;
  let execution: ScratchExecution;
  let reboundQuestion: ScratchQuestionRebind | null = null;

  const cleanupUncommittedQuestionRebinds = (
    reasonCode: string,
    preserveAvailable = false,
  ) =>
    abandonScratchQuestionRebind(
      db,
      reboundQuestion,
      reasonCode,
      preserveAvailable ? { preserveAvailable: true } : undefined,
    );

  try {
    execution = await scratchExecution(db, runId, executionHosts);
    await rebindScratchTurnUploadsForEpoch({
      db,
      runId,
      messageId: queued.id,
      client: execution.client,
      executionHosts,
      signal: opts.signal,
    });
    reboundQuestion = await rebindScratchQuestionMediaForEpoch({
      db,
      runId,
      messageId: queued.id,
      operationId: queued.viaOperationId,
      client: execution.client,
      executionHosts,
      signal: opts.signal,
    });

    initialSource = candidate.branchSourceRunId
      ? null
      : await readProductScratchInitialSource(db, runId, queued.id);
    branchLaunchPayload = candidate.branchSourceRunId
      ? await readQueuedBranchLaunchPayload(db, runId, queued.id)
      : null;
  } catch (err) {
    if (opts.signal?.aborted) {
      await cleanupUncommittedQuestionRebinds(
        "queued_bind_aborted",
        true,
      ).catch(() => undefined);

      return { dispatched: false };
    }
    if (isYieldedScratchTurn(err)) {
      await cleanupUncommittedQuestionRebinds(
        "queued_bind_yielded",
        true,
      ).catch(() => undefined);
      log.warn(
        {
          runId,
          reason: isMaisterError(err) ? err.details?.reason : undefined,
        },
        "driver-yielded",
      );
      throw err;
    }
    await cleanupUncommittedQuestionRebinds(
      "queued_bind_refused",
      isTransientRebindFailure(err),
    );
    // Binding precedes the claim: a refusal cannot strand a prompted row.
    // Preserve a sanitized retry diagnostic only while this queue still waits.
    const safeReason =
      isMaisterError(err) && typeof err.details?.reason === "string"
        ? err.details.reason
        : "queued_bind_refused";

    await db.transaction(async (tx: Db) => {
      await lockScratchRunRows(tx, runId);
      const [waiting] = await tx
        .select({ dialogStatus: scratchRuns.dialogStatus })
        .from(scratchRuns)
        .where(eq(scratchRuns.runId, runId));

      if (waiting?.dialogStatus !== "WaitingForUser") return;
      await tx
        .update(scratchRuns)
        .set({
          errorCode: isMaisterError(err) ? err.code : "CRASH",
          errorMessage: "Queued turn could not be prepared for dispatch",
          errorMetadata: { reason: safeReason },
          updatedAt: new Date(),
        })
        .where(eq(scratchRuns.runId, runId));
      log.warn(
        {
          runId,
          code: isMaisterError(err) ? err.code : "CRASH",
          reason: safeReason,
        },
        "scratch-queued-bind-refused",
      );
    });
    throw err;
  }
  const queuedProjectSlug = queuedRunMeta?.projectId
    ? ((
        await db
          .select({ slug: projects.slug })
          .from(projects)
          .where(eq(projects.id, queuedRunMeta.projectId))
      )[0]?.slug ?? null)
    : null;
  let queuedAmbient: Awaited<ReturnType<typeof assembleScratchAmbientContext>>;

  try {
    queuedAmbient = await assembleScratchAmbientContext({
      db,
      runId,
      projectId: queuedRunMeta?.projectId ?? null,
      projectSlug: queuedProjectSlug,
      brainContext: queuedRunMeta?.brainContext ?? null,
      userId: queued.senderUserId,
      queryText: queued.content,
      scratchMessageId: queued.id,
      scratchTurnSeq: queued.sequence,
      persistSnapshot: false,
    });

    await prepareScratchPromptAuthoring(db, runId);
  } catch (err) {
    await cleanupUncommittedQuestionRebinds(
      "queued_authoring_failed",
      isTransientRebindFailure(err),
    );
    throw err;
  }

  let claim: QueuedScratchClaim;

  try {
    const runClaim: (tx: Db) => Promise<QueuedScratchClaim> = async (tx) => {
      await lockScratchRunRows(tx, runId);
      const [scratch] = await tx
        .select({
          dialogStatus: scratchRuns.dialogStatus,
          errorMetadata: scratchRuns.errorMetadata,
        })
        .from(scratchRuns)
        .where(eq(scratchRuns.runId, runId));

      if (
        scratch?.dialogStatus !== "WaitingForUser" ||
        scratch.errorMetadata?.reason === "context_exhausted"
      )
        return { skipped: "not_waiting" as const };
      const [oldest] = await tx
        .select()
        .from(runMessages)
        .where(
          and(eq(runMessages.runId, runId), eq(runMessages.delivery, "queued")),
        )
        .orderBy(
          sql`CASE WHEN ${runMessages.viaOperationId} LIKE 'scratch-ask:%' THEN 0 ELSE 1 END`,
          asc(runMessages.sequence),
        )
        .limit(1);

      if (!oldest) return { skipped: "nothing_queued" as const };
      if (oldest.id !== queued.id)
        return { skipped: "candidate_changed" as const };
      const [owner] = await tx
        .select({
          runStatus: runs.status,
          runKind: runs.runKind,
          localPackageId: runs.localPackageId,
          createdByUserId: runs.createdByUserId,
          projectId: runs.projectId,
          ownershipKind: workspaces.ownershipKind,
          worktreePath: workspaces.worktreePath,
          parentRepoPath: workspaces.parentRepoPath,
          executionHostId: workspaces.executionHostId,
          executionWorkspaceId: workspaces.executionWorkspaceId,
          workspaceGeneration: workspaces.workspaceGeneration,
          removedAt: workspaces.removedAt,
        })
        .from(runs)
        .leftJoin(workspaces, eq(workspaces.runId, runs.id))
        .where(eq(runs.id, runId));

      // ADR-245 T26: recheck original sender and source grants on dequeue before
      // claiming `queued -> prompted` or touching ACP.
      if (oldest.senderUserId) {
        try {
          if (owner?.projectId) {
            await authorizeProjectScratchRun(
              tx,
              runId,
              oldest.senderUserId,
              "operateScratchRun",
            );
            await authorizeRunsKnowledgeDisclosure(
              tx,
              { kind: "user", userId: oldest.senderUserId },
              [runId],
            );
          } else if (owner?.localPackageId) {
            await assertLocalPackageAssistantActor(
              {
                createdByUserId: owner.createdByUserId,
                localPackageId: owner.localPackageId,
              },
              oldest.senderUserId,
              { requireLock: true },
              tx,
            );
          }
        } catch (grantErr) {
          if (!isSenderGrantRevokedError(grantErr)) throw grantErr;
          const blocked = blockedSenderGrantFields(oldest.id, grantErr);

          await tx
            .update(scratchRuns)
            .set(blocked.values)
            .where(eq(scratchRuns.runId, runId));

          return { skipped: "sender_unauthorized" as const, error: grantErr };
        }
      }

      const [moved] = await tx
        .update(runMessages)
        .set({ delivery: "prompted" })
        .where(
          and(
            eq(runMessages.id, oldest.id),
            eq(runMessages.delivery, "queued"),
          ),
        )
        .returning({ id: runMessages.id });

      if (!moved) return { skipped: "cas_lost" as const };
      const activeSession = await loadActiveRunSession(tx, runId);

      if (!activeSession?.hostSessionId)
        throw new MaisterError(
          "PRECONDITION",
          `scratch run ${runId} has no live supervisor session`,
        );
      const now = new Date();

      await tx
        .update(scratchRuns)
        .set({
          dialogStatus: "Running",
          updatedAt: now,
          errorCode: null,
          errorMessage: null,
          errorMetadata: null,
        })
        .where(eq(scratchRuns.runId, runId));
      await tx
        .update(runs)
        .set({
          status: "Running",
          currentStepId: scratchStepId(),
          resumeStartedAt: now,
        })
        .where(eq(runs.id, runId));
      const [remaining] = await tx
        .select({ count: sql<number>`count(*)::int` })
        .from(runMessages)
        .where(
          and(eq(runMessages.runId, runId), eq(runMessages.delivery, "queued")),
        );
      const stored = await tx
        .select()
        .from(scratchAttachments)
        .where(eq(scratchAttachments.messageId, oldest.id))
        .orderBy(
          sql`${scratchAttachments.ordinal} ASC NULLS LAST`,
          asc(scratchAttachments.createdAt),
          asc(scratchAttachments.id),
        );

      if (reboundQuestion)
        await commitScratchQuestionRebind(tx, reboundQuestion);
      const attachments = [...stored, ...(reboundQuestion?.attachments ?? [])];

      const queuedSkillsPrompt =
        owner?.ownershipKind === "host_owned" || !owner?.worktreePath
          ? ""
          : await resolveScratchWorkspaceSkillsPrompt(
              {
                ownershipKind: "local",
                worktreePath: owner.worktreePath,
                parentRepoPath: owner.parentRepoPath ?? owner.worktreePath,
                removedAt: owner.removedAt ?? null,
              },
              runId,
            );
      const ambientSnapshotId =
        queuedAmbient &&
        (await persistScratchAmbientSnapshotInTx(tx, {
          runId,
          projectId: owner?.projectId ?? null,
          userId: queued.senderUserId,
          scratchMessageId: oldest.id,
          scratchTurnSeq: oldest.sequence,
          bundle: queuedAmbient,
        }));
      const prompt = assembleScratchTurnPrompt({
        rawPrompt: oldest.content,
        capabilityAgent: activeSession.capabilityAgent,
        runId,
        skillsPrompt: queuedSkillsPrompt,
        ambientPromptBlock:
          ambientSnapshotId && queuedAmbient ? queuedAmbient.promptBlock : null,
      });
      const intent = await freezeScratchPromptIntent(tx, {
        client: execution.client,
        hostSessionId: activeSession.hostSessionId,
        owner: {
          variant: "message",
          messageId: oldest.id,
          sequence: oldest.sequence,
        },
        sourceMessageId: oldest.id,
        payload: branchLaunchPayload ?? {
          stepId: scratchStepId(),
          ...productScratchPrompt(
            prompt,
            scratchPromptContentBlocks(
              prompt,
              promptAttachmentOrder(attachments),
              { useWorkspaceFileRef: owner?.ownershipKind === "host_owned" },
            ),
            initialSource && initialSource.messageId === oldest.id
              ? initialSource.preview
              : null,
          ),
        },
      });

      return {
        intent,
        message: oldest as {
          id: string;
          sequence: number;
          content: string;
          createdAt: Date;
        },
        isLocalPackageAssistant: !owner?.projectId,
        hostSessionId: activeSession.hostSessionId as string,
        capabilityAgent: activeSession.capabilityAgent ?? null,
        remaining: remaining?.count ?? 0,
        attachments: promptAttachmentOrder(attachments),
      };
    };

    claim = await db.transaction(runClaim);
  } catch (err) {
    await cleanupUncommittedQuestionRebinds(
      "queued_claim_failed",
      isTransientRebindFailure(err),
    );
    throw err;
  }

  if ("skipped" in claim) {
    await cleanupUncommittedQuestionRebinds(
      `queued_claim_${claim.skipped}`,
      claim.skipped === "candidate_changed",
    );
    if (claim.skipped === "candidate_changed") {
      return dispatchQueuedScratchMessages(db, runId, executionHosts, opts);
    }
    if (claim.skipped === "sender_unauthorized") {
      if (opts.source === "redrive") {
        log.warn(
          { runId, reason: "sender_grant_revoked" },
          "scratch-queued-redrive-blocked-unauthorized-sender",
        );

        return { dispatched: false, skipped: "not_waiting" };
      }
      throw claim.error;
    }
    log.info(
      { runId, reason: claim.skipped },
      "scratch-queued-dispatch-skipped",
    );

    return { dispatched: false, skipped: claim.skipped };
  }
  const { message } = claim;

  log.info(
    {
      runId,
      messageId: message.id,
      sequence: message.sequence,
      remaining: claim.remaining,
      ...(opts.source === "redrive"
        ? { queuedForMs: Date.now() - new Date(message.createdAt).getTime() }
        : {}),
    },
    opts.source === "redrive"
      ? "scratch-queued-message-redriven"
      : "scratch-queued-message-dispatched",
  );
  try {
    await sendScratchPromptAndProjectEvents({
      runId,
      sessionId: claim.hostSessionId,
      ...claim.intent.payload,
      execution,
      owner: scratchOwnerFromIntent(claim.intent),
      signal: opts.signal,
    });
  } catch (err) {
    if (opts.signal?.aborted) return { dispatched: true };
    await failScratchMessageTurn({
      db,
      runId,
      messageId: message.id,
      hostSessionId: claim.hostSessionId,
      isLocalPackageAssistant: claim.isLocalPackageAssistant,
      err,
    });
    throw err;
  }

  return { dispatched: true };
}

/** The shared failure path of a scratch message turn (sent directly or
 * dispatched from the queue). `requeued` says the retryable failure returned
 * the message to the queue, where the continuation worker's scratch arm
 * re-drives it; otherwise the caller rethrows. */
export async function failScratchMessageTurn(args: {
  db: Db;
  runId: string;
  // The failed turn's row, when it may go back to the queue.
  messageId: string | null;
  hostSessionId: string;
  isLocalPackageAssistant: boolean;
  err: unknown;
  // No prompt command exists yet (see `markScratchPromptRetryable`).
  nothingIssued?: boolean;
}): Promise<{ requeued: boolean }> {
  const { db, runId, err } = args;

  // ADR-166 E-EH-11: a fenced, superseded or owner-retained turn belongs to
  // another owner — no teardown, no terminal write from this driver.
  if (isYieldedScratchTurn(err)) {
    log.warn(
      { runId, reason: isMaisterError(err) ? err.details?.reason : undefined },
      "driver-yielded",
    );

    return { requeued: false };
  }
  const unavailable =
    isMaisterError(err) &&
    (err.code === "EXECUTOR_UNAVAILABLE" || isHostPressureFailure(err));

  // Nothing was issued (the host could not be bound, whatever the code), so
  // nothing can have reached the agent: the row goes back to the queue rather
  // than read as sent under a dialog that nobody will pick up.
  if (unavailable || args.nothingIssued) {
    if (unavailable) noteScratchAdmissionYield(runId, err);

    return markScratchPromptRetryable({
      db,
      runId,
      err,
      messageId: args.messageId,
      nothingIssued: args.nothingIssued,
    }).catch((markErr) => {
      log.error(
        {
          runId,
          markErr: markErr instanceof Error ? markErr.message : String(markErr),
        },
        "failed to mark scratch message prompt retryable",
      );

      return { requeued: false };
    });
  }

  // ADR-097: a local-package assistant turn failure explicitly releases any
  // open permission deferred by tearing down the supervisor session
  // (purgeSession cancels all pending deferreds), THEN marks crashed —
  // idempotent on an already-gone session. Project scratch runs keep their
  // prior behavior (supervisor purge on the natural session exit).
  if (args.isLocalPackageAssistant) {
    await deleteScratchSupervisorSessionIfLive(
      args.hostSessionId,
      runId,
      undefined,
      db,
    ).catch((delErr) =>
      log.error(
        {
          runId,
          delErr: delErr instanceof Error ? delErr.message : String(delErr),
        },
        "failed to release supervisor session on assistant turn failure",
      ),
    );
  }
  await markScratchCrashed({ db, runId, err }).catch((markErr) =>
    log.error(
      {
        runId,
        markErr: markErr instanceof Error ? markErr.message : String(markErr),
      },
      "failed to mark scratch message prompt failure",
    ),
  );

  return { requeued: false };
}

async function appendScratchUserMessage(args: {
  db: Db;
  runId: string;
  messageId?: string;
  body: ScratchMessageInput;
  uploadedFiles: readonly ScratchUploadedFileInput[];
  executionHosts?: ExecutionHosts;
  ambientContext?: {
    userId: string | null;
    bundle: AmbientMemoryBundle | null;
  };
  loadAmbientContext?: (ctx: {
    actorUserId: string;
    projectId: string | null;
    brainContext: typeof runs.$inferSelect.brainContext;
    messageId: string;
  }) => Promise<{
    userId: string | null;
    bundle: AmbientMemoryBundle | null;
  }>;
  preparePrompt: (
    input: Readonly<{
      messageId: string;
      sequence: number;
      capabilityAgent: string | null;
      ambientPromptBlock: string | null;
      skillsPrompt: string;
      attachments: Parameters<typeof scratchPromptContentBlocks>[1];
      useWorkspaceFileRef: boolean;
    }>,
  ) => Readonly<{ owner: ScratchPromptOwner; payload: SendPromptInput }>;
  // ADR-182 D-D5: local-package assistant runs keep the `WaitingForUser`-only
  // gate (their actor/lock model and one-action-per-reply postprocessing).
  acceptWhileBusy?: boolean;
  expectedTurnId?: string;
  reserveMessage?: ReserveMessage;
  operatorUserId?: string;
  viaOperationId?: string;
  recordAccepted?: (
    tx: Db,
    messageId: string,
    delivery: ScratchMessageDelivery,
  ) => Promise<void>;
  /** Deterministic test barrier invoked after upload publication, before commit tx. */
  onBeforeCommitAfterUpload?: () => Promise<void>;
}) {
  assertScratchMessageIdempotencyKeys({
    requestId: args.body.requestId,
    viaOperationId: args.viaOperationId,
  });

  const runRows = await args.db
    .select()
    .from(runs)
    .where(eq(runs.id, args.runId));
  const run = runRows[0];

  if (!run || run.runKind !== "scratch") {
    throw unavailableScratchRun();
  }

  // ADR-097: a project scratch run keeps its project-scoped action gate; a
  // project-less local-package assistant run is bound to its launching user AND
  // requires a live working-dir lock to drive a turn — so no other active user
  // (and not the launcher after a lock takeover) can write into the locked dir.
  const operatorUserId = run.projectId ? args.operatorUserId : undefined;
  const actorUserId = operatorUserId ?? (await requireActiveSession()).id;
  const authorizeMessage = async (db: Db): Promise<void> => {
    if (!run.projectId) {
      return assertLocalPackageAssistantActor(
        run,
        actorUserId,
        { requireLock: true },
        db,
      );
    }

    const auth = await authorizeProjectScratchRun(
      db,
      args.runId,
      actorUserId,
      "operateScratchRun",
      operatorUserId ? undefined : { authMode: "session" },
    );

    if (operatorUserId && auth.createdByUserId !== operatorUserId) {
      throw unavailableScratchRun();
    }
  };

  await authorizeMessage(args.db);

  // Replay uses the same canonical path as acceptance without requiring a
  // live transport, a runnable session or current upload capabilities.
  const preRows = await loadScratchRows(args.db, args.runId);
  const preIsHostOwned = preRows.workspace.ownershipKind === "host_owned";
  const preValidatedAttachments = validateScratchAttachments(
    args.body.attachments,
    {
      projectRepoPath: preRows.workspace.parentRepoPath,
      worktreePath: preRows.workspace.worktreePath,
    },
    { allowWorkspaceFileRef: preIsHostOwned },
  );

  const canonicalTurnItems = normalizeScratchTurnInputs({
    attachments: preValidatedAttachments,
    uploadedFiles: args.uploadedFiles,
  });
  const manifestDigest = computeScratchTurnManifestDigest(canonicalTurnItems);
  const requestDigest = computeScratchMessageRequestDigest({
    body: {
      content: args.body.content,
      attachments: preValidatedAttachments,
    },
    uploadedFiles: args.uploadedFiles,
  });

  const lookupReplay = async (
    txOrDb: Db,
  ): Promise<{
    replayed: true;
    messageId: string;
    sequence: number;
    delivery: ScratchMessageDelivery;
  } | null> => {
    if (!args.body.requestId) return null;
    const [existing] = await txOrDb
      .select({
        messageId: runMessages.id,
        sequence: runMessages.sequence,
        delivery: runMessages.delivery,
        requestDigest: scratchTurnInputCaptures.requestDigest,
      })
      .from(scratchTurnInputCaptures)
      .innerJoin(
        runMessages,
        and(
          eq(runMessages.id, scratchTurnInputCaptures.messageId),
          eq(runMessages.runId, scratchTurnInputCaptures.runId),
        ),
      )
      .where(
        and(
          eq(scratchTurnInputCaptures.runId, args.runId),
          eq(scratchTurnInputCaptures.actorUserId, actorUserId),
          eq(scratchTurnInputCaptures.requestId, args.body.requestId),
          eq(scratchTurnInputCaptures.state, "published"),
        ),
      )
      .limit(1);

    if (!existing) return null;
    compareScratchMessageReplay({
      storedDigest: existing.requestDigest,
      incomingDigest: requestDigest,
    });
    log.info(
      { runId: args.runId, messageId: existing.messageId },
      "scratch-message-replay",
    );

    return {
      replayed: true as const,
      messageId: existing.messageId,
      sequence: existing.sequence,
      delivery: (existing.delivery ?? "prompted") as ScratchMessageDelivery,
    };
  };
  const preReplay = await lookupReplay(args.db);

  if (preReplay) return preReplay;

  const assertMessageAdmissible = (
    targetRun: { status: RunStatus; projectId: string | null },
    targetScratch: {
      dialogStatus: ScratchDialogStatus;
      errorMetadata?: { reason?: unknown } | null;
    },
    hostSessionId: string | null,
  ) => {
    if (targetScratch.errorMetadata?.reason === "context_exhausted") {
      throw new MaisterError(
        "ACP_PROTOCOL",
        "Scratch session context window exhausted",
        { details: { reason: "context_exhausted" } },
      );
    }
    const arm = assertScratchCanAcceptUserMessage({
      runId: args.runId,
      runStatus: targetRun.status,
      dialogStatus: targetScratch.dialogStatus,
      // Stage B: the logical-session pointer is the sole live delivery
      // authority. The deprecated scratch mirror must not select an ACP
      // session, including during the destructive-migration preflight.
      hostSessionId,
    });

    // ADR-182 D-D5: only a project scratch run takes a message while its
    // agent is busy. A local-package assistant keeps the idle-only gate on
    // every route that reaches here (ADR-097), not only in its own UI.
    if (arm === "busy" && (!args.acceptWhileBusy || !targetRun.projectId)) {
      throw new MaisterError(
        "CONFLICT",
        `scratch run ${args.runId} is ${targetScratch.dialogStatus}; user input is not accepted now`,
      );
    }

    return arm;
  };
  const preSession = await loadActiveRunSession(args.db, args.runId);

  const preArm = assertMessageAdmissible(
    preRows.run,
    preRows.scratch,
    preSession?.hostSessionId ?? null,
  );

  const execution = await scratchExecution(
    args.db,
    args.runId,
    args.executionHosts,
  );

  const hasFilePathAttachment = args.body.attachments.some(
    (attachment) => attachment.kind === "file_path",
  );
  const maxUploadBytes =
    args.uploadedFiles.length > 0
      ? Math.max(...args.uploadedFiles.map((f) => f.bytes.byteLength))
      : 0;

  if (preRows.workspace.ownershipKind === "host_owned") {
    const lease =
      execution.client.host.kind === "outbound"
        ? await readActiveDeliveryLease(args.db, execution.client.host.id)
        : null;

    if (args.uploadedFiles.length > 0) {
      const requireMultiWindowUpload =
        execution.client.host.kind === "outbound" &&
        maxUploadBytes > MAX_OBJECT_RESPONSE_BYTES;
      const mediaDecision = evaluateHostCapability(
        execution.client.host,
        lease,
        {
          kind: "data_plane_media",
          ...(requireMultiWindowUpload
            ? { requireMultiWindowUpload: true }
            : {}),
        },
      );

      if (!mediaDecision.allowed) {
        throw new MaisterError(
          "EXECUTOR_UNAVAILABLE",
          requireMultiWindowUpload &&
            mediaDecision.reason === "multi_window_upload_unsupported"
            ? "The execution host does not support uploads larger than 8 MiB"
            : "The execution host does not support uploaded file attachments",
          { details: { reason: mediaDecision.reason } },
        );
      }
    }
    if (hasFilePathAttachment) {
      const wfrDecision = evaluateHostCapability(execution.client.host, lease, {
        kind: "data_plane_media",
        requireWorkspaceFileRef: true,
      });

      if (!wfrDecision.allowed) {
        throwScratchFileCapabilityRefusal(wfrDecision.reason);
      }
    }
  }

  const messageId = args.messageId ?? randomUUID();
  let provisionalCaptureId: string | null = null;
  const publicationToken = randomUUID();
  const abandonProvisional = async (
    reason: string,
    allowUnleasedStaged = false,
  ): Promise<void> => {
    const captureId = provisionalCaptureId;

    if (!captureId) return;
    provisionalCaptureId = null;
    try {
      if (allowUnleasedStaged) {
        const batches = await args.db.transaction(async (tx: Db) => {
          await lockScratchRunRows(tx, args.runId);
          const [staged] = await tx
            .select({
              id: scratchTurnInputCaptures.id,
              executionAssignmentId:
                scratchTurnInputCaptures.executionAssignmentId,
            })
            .from(scratchTurnInputCaptures)
            .where(
              and(
                eq(scratchTurnInputCaptures.id, captureId),
                eq(scratchTurnInputCaptures.state, "staged"),
                isNull(scratchTurnInputCaptures.leaseToken),
              ),
            )
            .for("update");

          if (!staged) return [] as AbandonedProvisionalObjectBatch[];

          return retireScratchCapturesInTx(
            tx,
            args.runId,
            [staged],
            "abandoned",
            reason,
            new Date(),
          );
        });

        if (batches.length > 0) {
          await cleanupAbandonedProvisionalObjects(args.db, batches, {
            client: execution.client,
            executionHosts: args.executionHosts,
          });
        }

        return;
      }
      await abandonScratchTurnInputCapture(
        args.db,
        captureId,
        "abandoned",
        reason,
        {
          client: execution.client,
          executionHosts: args.executionHosts,
          expectedLeaseToken: publicationToken,
        },
      );
    } catch (error) {
      // Expiry owns any unfinished cleanup. Do not mask a replay or refusal.
      log.warn(
        {
          runId: args.runId,
          captureId,
          code: isMaisterError(error) ? error.code : "CRASH",
        },
        "scratch-message-upload-cleanup-deferred",
      );
    }
  };
  let uploadedAttachments: ReturnType<typeof uploadedFileMetadata>[] = [];

  try {
    if (args.uploadedFiles.length > 0) {
      // Stage provisional capture + bytes so provisional runtime_object_id is
      // protected from retention GC immediately after reserve and retired
      // atomically on commit or abandonment.
      const stagedNow = new Date();
      const persisted = await args.db.transaction(async (tx: Db) =>
        persistScratchTurnInputCaptureInTx(tx, {
          runId: args.runId,
          messageId: null,
          turnScopeKey: `message:${messageId}`,
          actorUserId,
          executionAssignmentId: execution.client.assignment.id,
          assignmentEpoch: execution.client.assignment.epoch,
          workspaceId: preRows.workspaceId,
          requestId: null,
          requestDigest: null,
          items: canonicalTurnItems,
          now: stagedNow,
        }),
      );
      const captureId = persisted.captureId;

      provisionalCaptureId = captureId;

      const pubResult = await publishScratchTurnInputCaptureById(
        args.db,
        captureId,
        {
          client: execution.client,
          executionHosts: args.executionHosts,
          finalize: "uploads_only",
          leaseToken: publicationToken,
        },
      );

      if (pubResult.outcome !== "published") {
        if (pubResult.reason === "not_claimable") {
          await abandonProvisional("not_claimable", true);
        }
        throw new MaisterError(
          "CONFLICT",
          "Upload publication was preempted before commit",
          { details: { reason: "transfer_interrupted" } },
        );
      }
      uploadedAttachments = pubResult.uploaded.map((item) => ({
        kind: "uploaded_file" as const,
        label: item.label ?? item.fileName,
        value: item.objectId,
        fileName: item.fileName,
        mimeType: item.mimeType,
        byteSize: item.byteSize,
        sha256: item.sha256,
        storagePath: null,
        ordinal: item.ordinal,
        runtimeObjectId: item.objectId,
        ...(item.sourceProvenance
          ? { sourceProvenance: item.sourceProvenance }
          : {}),
      }));
    }

    if (args.onBeforeCommitAfterUpload) {
      await args.onBeforeCommitAfterUpload();
    }

    const resolvedAmbient =
      args.ambientContext ??
      (preArm === "prompt" && args.loadAmbientContext
        ? await args.loadAmbientContext({
            actorUserId,
            projectId: run.projectId ?? null,
            brainContext: run.brainContext ?? null,
            messageId,
          })
        : undefined);

    await prepareScratchPromptAuthoring(args.db, args.runId);

    const committed = await args.db.transaction(async (tx: Db) => {
      const bind = await args.reserveMessage?.(tx);

      await lockScratchRunRows(tx, args.runId);

      if (resolvedAmbient?.userId) {
        await authorizeRunsKnowledgeDisclosure(
          tx,
          { kind: "user", userId: resolvedAmbient.userId },
          [args.runId],
        );
      }

      await authorizeMessage(tx);

      // Re-check requestId under lock to deduplicate concurrent or lost-commit retries.
      const lockedReplay = await lookupReplay(tx);

      if (lockedReplay) {
        return lockedReplay;
      }

      if (args.expectedTurnId !== undefined) {
        const {
          rows: [turn],
        } = await tx.execute(
          sql`SELECT id FROM run_messages WHERE run_id=${args.runId} AND role='user' ORDER BY sequence DESC LIMIT 1`,
        );

        if (turn?.id !== args.expectedTurnId)
          throw new MaisterError("CONFLICT", "Scratch turn changed", {
            details: { reason: "scratch_turn_changed" },
          });
      }

      if (provisionalCaptureId) {
        await assertScratchPublicationOwner(
          tx,
          provisionalCaptureId,
          publicationToken,
        );
      }

      const {
        run: lockedRun,
        scratch,
        workspace,
      } = await loadScratchRows(tx, args.runId);
      const activeSession = await loadActiveRunSession(tx, args.runId);

      if (lockedRun.executionAssignmentId !== execution.client.assignment.id) {
        throw new MaisterError(
          "CONFLICT",
          "Scratch execution assignment changed while preparing the message",
          { details: { reason: "pending_recovery" } },
        );
      }

      const arm = assertMessageAdmissible(
        lockedRun,
        scratch,
        activeSession?.hostSessionId ?? null,
      );
      const hostSessionId = activeSession?.hostSessionId as string;
      const capabilityAgent = activeSession?.capabilityAgent ?? null;
      const isHostOwned = workspace.ownershipKind === "host_owned";

      if (isHostOwned)
        await requireScratchFileSupport(
          tx,
          execution.client.host.id,
          args.body.attachments,
        );
      const attachments = validateScratchAttachments(
        args.body.attachments,
        {
          projectRepoPath: workspace.parentRepoPath,
          worktreePath: workspace.worktreePath,
        },
        { allowWorkspaceFileRef: isHostOwned },
      );
      const metadataAttachments = attachments.map((att, index) => ({
        ...metadataAttachmentRow(att),
        ordinal: index,
      }));
      // D-D3 caller 3: a message sent while older ones still wait joins the
      // queue behind them, so nobody jumps it after a reload.
      const [queuedAhead] =
        arm === "prompt"
          ? await tx
              .select({ id: runMessages.id })
              .from(runMessages)
              .where(
                and(
                  eq(runMessages.runId, args.runId),
                  eq(runMessages.delivery, "queued"),
                ),
              )
              .limit(1)
          : [];
      const orderedTurnAttachments = promptAttachmentOrder([
        ...metadataAttachments,
        ...uploadedAttachments,
      ]);
      const steer =
        arm === "busy"
          ? await prepareBusyScratchSteer(tx, {
              runId: args.runId,
              assignmentId: lockedRun.executionAssignmentId,
              hostSessionId,
              client: execution.client,
              contentBlocks: scratchPromptContentBlocks(
                normalizeScratchPrompt(args.body.content, capabilityAgent, {
                  runId: args.runId,
                }),
                orderedTurnAttachments,
                { useWorkspaceFileRef: isHostOwned },
              ) ?? [
                {
                  type: "text",
                  text: normalizeScratchPrompt(
                    args.body.content,
                    capabilityAgent,
                    { runId: args.runId },
                  ),
                },
              ],
            })
          : null;
      const delivery: ScratchMessageDelivery =
        arm === "prompt"
          ? queuedAhead
            ? "queued"
            : "prompted"
          : steer
            ? "steered"
            : "queued";
      const { sequence } = await appendScratchMessage(tx, {
        id: messageId,
        runId: args.runId,
        role: "user",
        content: args.body.content,
        delivery,
        ...(steer ? { steerCommandId: steer.commandId } : {}),
        viaOperationId: args.viaOperationId,
        senderUserId: resolvedAmbient?.userId ?? actorUserId,
      });
      const now = new Date();

      const storedAttachments = storedAttachmentValues({
        metadataAttachments,
        uploadedAttachments,
        runId: args.runId,
        messageId,
      });

      if (storedAttachments.length > 0) {
        await assertRuntimeObjectsReferenceable(
          tx as Db,
          uploadedObjectIds(storedAttachments),
        );
        await tx.insert(scratchAttachments).values(storedAttachments);
      }

      // Atomically finalize capture receipt and retire transient staging bytes.
      if (provisionalCaptureId) {
        await tx
          .update(scratchTurnInputItems)
          .set({ publicationState: "verified", updatedAt: now })
          .where(eq(scratchTurnInputItems.captureId, provisionalCaptureId));
        await tx
          .update(scratchTurnInputCaptures)
          .set({
            messageId,
            requestId: args.body.requestId ?? null,
            requestDigest: args.body.requestId ? requestDigest : null,
            state: "published",
            leaseToken: null,
            leaseExpiresAt: null,
            nextAttemptAt: null,
            lastErrorCode: null,
            updatedAt: now,
          })
          .where(eq(scratchTurnInputCaptures.id, provisionalCaptureId));
        await tx
          .delete(scratchTurnInputBytes)
          .where(
            sql`${scratchTurnInputBytes.itemId} IN (SELECT id FROM ${scratchTurnInputItems} WHERE capture_id = ${provisionalCaptureId})`,
          );
      } else if (args.body.requestId) {
        await tx.insert(scratchTurnInputCaptures).values({
          id: randomUUID(),
          runId: args.runId,
          messageId,
          turnScopeKey: `message:${messageId}`,
          requestId: args.body.requestId,
          requestDigest,
          actorUserId,
          executionAssignmentId: lockedRun.executionAssignmentId,
          assignmentEpoch: execution.client.assignment.epoch,
          manifestDigest,
          state: "published",
          deadlineAt: now,
          createdAt: now,
          updatedAt: now,
        });
      }

      let promptIntent: ScratchPromptIntent | null = null;

      if (delivery === "prompted") {
        await tx
          .update(scratchRuns)
          .set({
            dialogStatus: "Running",
            lastUserMessageAt: now,
            updatedAt: now,
            errorCode: null,
            errorMessage: null,
            errorMetadata: null,
          })
          .where(eq(scratchRuns.runId, args.runId));
        await tx
          .update(runs)
          .set({
            status: "Running",
            currentStepId: scratchStepId(),
            resumeStartedAt: now,
          })
          .where(eq(runs.id, args.runId));
        const ambient = resolvedAmbient;
        const ambientSnapshotId =
          ambient?.bundle &&
          (await persistScratchAmbientSnapshotInTx(tx, {
            runId: args.runId,
            projectId: lockedRun.projectId ?? null,
            userId: ambient.userId,
            scratchMessageId: messageId,
            scratchTurnSeq: sequence,
            bundle: ambient.bundle,
          }));

        const prepared = args.preparePrompt({
          messageId,
          sequence,
          capabilityAgent,
          ambientPromptBlock:
            ambientSnapshotId && ambient?.bundle
              ? ambient.bundle.promptBlock
              : null,
          skillsPrompt: await resolveScratchWorkspaceSkillsPrompt(
            workspace,
            args.runId,
          ),
          attachments: orderedTurnAttachments,
          useWorkspaceFileRef: isHostOwned,
        });

        promptIntent = await freezeScratchPromptIntent(tx, {
          client: execution.client,
          hostSessionId,
          ...prepared,
          sourceMessageId: messageId,
        });
      } else {
        // D-D2: the dialog status is not touched — the running turn (or the
        // dispatcher) owns it.
        await tx
          .update(scratchRuns)
          .set({ lastUserMessageAt: now, updatedAt: now })
          .where(eq(scratchRuns.runId, args.runId));
        log.info(
          steer
            ? {
                runId: args.runId,
                messageId,
                commandId: steer.commandId,
                parentCommandId: steer.parentCommandId,
              }
            : {
                runId: args.runId,
                messageId,
                reason: arm === "prompt" ? "queued_ahead" : "unsupported",
              },
          steer ? "scratch-steer-issued" : "scratch-message-queued",
        );
      }

      await bind?.(messageId);
      await args.recordAccepted?.(tx, messageId, delivery);

      return {
        replayed: false as const,
        messageId,
        sequence,
        delivery,
        steer,
        promptIntent,
        queuedBehind: arm === "prompt" && delivery === "queued",
        hostSessionId,
        capabilityAgent,
        // ADR-097: project-less ⇒ a local-package assistant run; its turn-failure
        // path explicitly releases the supervisor deferred (see caller).
        isLocalPackageAssistant: !run.projectId,
        uploadedAttachments,
        metadataAttachments,
        execution,
      };
    });

    // If a concurrent identical requestId won while we uploaded, retire our
    // unreferenced provisional capture & objects without disturbing the winner.
    if (committed.replayed) await abandonProvisional("replayed");

    return committed;
  } catch (error) {
    const reason =
      isMaisterError(error) && typeof error.details?.reason === "string"
        ? error.details.reason
        : isMaisterError(error)
          ? error.code
          : "abandoned";

    await abandonProvisional(reason);
    throw error;
  }
}

export async function sendScratchUserMessage(args: {
  onPromptCommitted?: () => void;
  expectedTurnId?: string;
  reserveMessage?: ReserveMessage;
  runId: string;
  body: ScratchMessageInput;
  uploadedFiles?: readonly ScratchUploadedFileInput[];
  executionHosts?: ExecutionHosts;
  operatorUserId?: string;
  viaOperationId?: string;
  recordAccepted?: (
    tx: Db,
    messageId: string,
    delivery: ScratchMessageDelivery,
  ) => Promise<void>;
  onBeforeCommitAfterUpload?: () => Promise<void>;
}): Promise<ScratchMessageResponse> {
  const db = getDb() as Db;
  const messageId = randomUUID();
  const appended = await appendScratchUserMessage({
    messageId,
    loadAmbientContext: async ({
      actorUserId,
      projectId,
      brainContext,
      messageId: resolvedMessageId,
    }) => {
      const projectSlug = projectId
        ? ((
            await db
              .select({ slug: projects.slug })
              .from(projects)
              .where(eq(projects.id, projectId))
          )[0]?.slug ?? null)
        : null;
      const ambientBundle = await assembleScratchAmbientContext({
        db,
        runId: args.runId,
        projectId,
        projectSlug,
        brainContext,
        userId: actorUserId,
        queryText: args.body.content,
        scratchMessageId: resolvedMessageId,
        scratchTurnSeq: 0,
        persistSnapshot: false,
      });

      return { userId: actorUserId, bundle: ambientBundle };
    },
    preparePrompt: ({
      messageId,
      sequence,
      capabilityAgent,
      ambientPromptBlock,
      attachments,
      skillsPrompt,
      useWorkspaceFileRef,
    }) => {
      const prompt = assembleScratchTurnPrompt({
        rawPrompt: args.body.content,
        capabilityAgent,
        runId: args.runId,
        skillsPrompt,
        ambientPromptBlock,
      });

      return {
        owner: { variant: "message", messageId, sequence },
        payload: {
          stepId: scratchStepId(),
          prompt,
          contentBlocks: scratchPromptContentBlocks(prompt, attachments, {
            useWorkspaceFileRef,
          }),
        },
      };
    },
    db,
    runId: args.runId,
    body: args.body,
    uploadedFiles: args.uploadedFiles ?? [],
    executionHosts: args.executionHosts,
    acceptWhileBusy: true,
    operatorUserId: args.operatorUserId,
    viaOperationId: args.viaOperationId,
    expectedTurnId: args.expectedTurnId,
    reserveMessage: args.reserveMessage,
    recordAccepted: args.recordAccepted,
    onBeforeCommitAfterUpload: args.onBeforeCommitAfterUpload,
  });

  if (appended.replayed) {
    return messageResponse({
      messageId: appended.messageId,
      sequence: appended.sequence,
      dialogStatus: await readScratchDialogStatus(db, args.runId),
      delivery: appended.delivery,
    });
  }

  if (appended.delivery === "prompted") args.onPromptCommitted?.();
  if (appended.delivery !== "prompted") {
    // ADR-182: answered at acceptance. A queued row behind older ones wakes
    // the dispatcher (D-D3 caller 3); a busy-arm queued row waits for the
    // running turn's own completion to dispatch it.
    const delivery = appended.steer
      ? await deliverBusyScratchSteer(
          db,
          args.runId,
          appended.messageId,
          appended.steer,
          args.executionHosts,
        )
      : appended.delivery;

    if (!appended.steer && appended.queuedBehind)
      wakeQueuedScratchDispatch(db, args.runId, args.executionHosts);

    return messageResponse({
      messageId: appended.messageId,
      sequence: appended.sequence,
      dialogStatus: await readScratchDialogStatus(db, args.runId),
      delivery,
    });
  }

  try {
    if (!appended.promptIntent)
      throw new MaisterError(
        "CONFLICT",
        "prompted scratch message has no frozen intent",
      );
    const promptResult = await sendScratchPromptAndProjectEvents({
      runId: args.runId,
      sessionId: appended.hostSessionId,
      ...appended.promptIntent.payload,
      execution: appended.execution,
      owner: scratchOwnerFromIntent(appended.promptIntent),
    });
    const dialogStatus = await readScratchDialogStatus(db, args.runId);

    return messageResponse({
      messageId: appended.messageId,
      sequence: appended.sequence,
      dialogStatus,
      stopReason: promptResult.stopReason,
      delivery: "prompted",
    });
  } catch (err) {
    const { requeued } = await failScratchMessageTurn({
      db,
      runId: args.runId,
      messageId: appended.messageId,
      hostSessionId: appended.hostSessionId,
      isLocalPackageAssistant: appended.isLocalPackageAssistant,
      err,
    });

    // The message is durable and back in the queue; answering a transport
    // error here would invite the operator to send it twice.
    if (requeued)
      return messageResponse({
        messageId: appended.messageId,
        sequence: appended.sequence,
        dialogStatus: await readScratchDialogStatus(db, args.runId),
        delivery: "queued",
      });
    throw err;
  }
}

export async function sendLocalPackageAssistantMessage(args: {
  runId: string;
  body: LocalPackageAssistantMessageInput;
  uploadedFiles?: readonly ScratchUploadedFileInput[];
  executionHosts?: ExecutionHosts;
}): Promise<ScratchMessageResponse> {
  const db = getDb() as Db;
  const pkg = await loadActiveLocalPackage(db, args.body.localPackageId);
  const runRows = await db.select().from(runs).where(eq(runs.id, args.runId));
  const run = runRows[0];

  if (!run || run.runKind !== "scratch") {
    throw new MaisterError("PRECONDITION", `run not found: ${args.runId}`);
  }
  if (run.localPackageId !== pkg.id) {
    throw new MaisterError(
      "PRECONDITION",
      "assistant run does not belong to this local package",
    );
  }
  await assertHoldsLock(pkg.id, args.body.sessionId, db);

  const intent = normalizeFlowAssistantIntent(args.body.intent);
  const flowContext = await buildFlowAssistantFollowUpContext({
    localPackage: pkg,
    intent,
    focus: args.body.focus,
  });
  const postprocessActionId = randomUUID();
  const messageId = randomUUID();
  const ambientUserId = (await requireActiveSession()).id;
  const ambientBundle = await assembleScratchAmbientContext({
    db,
    runId: args.runId,
    projectId: null,
    brainContext: run.brainContext ?? null,
    userId: ambientUserId,
    queryText: args.body.content,
    scratchMessageId: messageId,
    scratchTurnSeq: 0,
    persistSnapshot: false,
  });
  const appended = await appendScratchUserMessage({
    messageId,
    ambientContext: { userId: ambientUserId, bundle: ambientBundle },
    executionHosts: args.executionHosts,
    preparePrompt: ({
      messageId,
      sequence,
      capabilityAgent,
      skillsPrompt,
      ambientPromptBlock,
      attachments,
    }) => {
      const basePrompt = appendPackageSkillsPrompt(
        normalizeScratchPrompt(
          followUpFlowAssistantPrompt({
            context: flowContext.prompt,
            prompt: args.body.content,
          }),
          capabilityAgent,
          { runId: args.runId },
        ),
        skillsPrompt,
      );
      const prompt = ambientPromptBlock
        ? `${basePrompt}\n\n${ambientPromptBlock}`
        : basePrompt;
      const contentBlocks = scratchPromptContentBlocks(prompt, attachments);

      return {
        owner: {
          variant: "package_message",
          messageId,
          sequence,
          localPackageId: pkg.id,
          postprocessActionId,
          lockGeneration: args.body.sessionId,
        },
        payload: {
          stepId: scratchStepId(),
          prompt,
          ...(contentBlocks ? { contentBlocks } : {}),
        },
      };
    },
    db,
    runId: args.runId,
    body: { content: args.body.content, attachments: [] },
    uploadedFiles: args.uploadedFiles ?? [],
  });

  if (appended.replayed) {
    return messageResponse({
      messageId: appended.messageId,
      sequence: appended.sequence,
      dialogStatus: await readScratchDialogStatus(db, args.runId),
      delivery: appended.delivery,
    });
  }
  try {
    if (!appended.promptIntent)
      throw new MaisterError(
        "CONFLICT",
        "package message has no frozen intent",
      );
    const promptResult = await sendScratchPromptAndProjectEvents({
      runId: args.runId,
      sessionId: appended.hostSessionId,
      ...appended.promptIntent.payload,
      execution: appended.execution,
      owner: scratchOwnerFromIntent(appended.promptIntent),
    });
    const dialogStatus = await readScratchDialogStatus(db, args.runId);
    const actionResult =
      promptResult.stopReason === "end_turn"
        ? await postProcessFlowAssistantTurn({
            db,
            localPackage: pkg,
            runId: args.runId,
            actionId: postprocessActionId,
            lockGeneration: args.body.sessionId,
            assertCanApply: () =>
              assertHoldsLock(pkg.id, args.body.sessionId, db),
          })
        : undefined;

    log.info(
      {
        localPackageId: pkg.id,
        runId: args.runId,
        intent,
        focusPath: args.body.focus?.path ?? null,
        selectedNodeId: args.body.focus?.selectedNodeId ?? null,
        actionStatus: actionResult?.status ?? null,
      },
      "local-package assistant message sent",
    );

    return messageResponse({
      messageId: appended.messageId,
      sequence: appended.sequence,
      dialogStatus,
      stopReason: promptResult.stopReason,
      actionResult,
    });
  } catch (err) {
    // ADR-166 E-EH-11: a fenced, superseded or owner-retained turn belongs to
    // another owner — no teardown, no terminal write from this driver.
    if (isYieldedScratchTurn(err)) {
      log.warn(
        {
          runId: args.runId,
          reason: isMaisterError(err) ? err.details?.reason : undefined,
        },
        "driver-yielded",
      );
      throw err;
    }
    if (
      isMaisterError(err) &&
      (err.code === "EXECUTOR_UNAVAILABLE" || isHostPressureFailure(err))
    ) {
      noteScratchAdmissionYield(args.runId, err);
      await markScratchPromptRetryable({ db, runId: args.runId, err }).catch(
        (markErr) =>
          log.error(
            {
              runId: args.runId,
              markErr:
                markErr instanceof Error ? markErr.message : String(markErr),
            },
            "failed to mark assistant message prompt retryable",
          ),
      );
      throw err;
    }

    await deleteScratchSupervisorSessionIfLive(
      appended.hostSessionId,
      args.runId,
      undefined,
      db,
    ).catch((delErr) =>
      log.error(
        {
          runId: args.runId,
          delErr: delErr instanceof Error ? delErr.message : String(delErr),
        },
        "failed to release supervisor session on assistant turn failure",
      ),
    );
    await markScratchCrashed({
      db,
      runId: args.runId,
      err,
    }).catch((markErr) =>
      log.error(
        {
          runId: args.runId,
          markErr: markErr instanceof Error ? markErr.message : String(markErr),
        },
        "failed to mark assistant message prompt failure",
      ),
    );
    throw err;
  }
}

export type StopScratchWorkbenchResult = {
  runId: string;
  dialogStatus: ScratchDialogStatus;
  runStatus: RunStatus;
  supervisorStopped: boolean;
  workspaceActive: boolean;
  stopped: boolean;
};

async function deleteScratchSupervisorSessionIfLive(
  sessionId: string,
  runId: string,
  hosts?: ExecutionHosts,
  db: Db = getDb(),
  assertCommit?: ScratchAdmission,
  onIssued?: ScratchCommandIssued,
): Promise<boolean> {
  // A `session.delete` is a teardown kind: it binds the run's newest
  // assignment even when that incarnation is already released.
  const client = await (hosts ?? createExecutionHosts({ db })).forRun(runId, {
    teardown: true,
  });

  try {
    const { outcome } = await client.deleteSession(
      sessionId,
      assertCommit ? { assertCommit, onIssued } : undefined,
    );

    if (outcome === "gone") {
      log.info(
        { runId, sessionId },
        "scratch stop treated missing supervisor session as already stopped",
      );

      return false;
    }

    return true;
  } catch (err) {
    // ADR-166 E-EH-11: a newer driver generation owns the session — the run,
    // its dialog and its assignment are that driver's; the stop is refused.
    if (isFencedError(err)) {
      log.warn({ runId, sessionId }, "driver-yielded");
    }

    throw err;
  }
}

async function scratchExecution(
  db: Db,
  runId: string,
  hosts?: ExecutionHosts,
): Promise<{ client: BoundClient; admin: HostAdminClient }> {
  return (hosts ?? createExecutionHosts({ db })).executionFor(runId);
}

export type ScratchCommandIssued = (
  tx: ExecutionDb,
  commandId: string,
) => Promise<void>;
export type ScratchAdmission = (tx: ExecutionDb) => Promise<void>;

export type InterruptScratchRunResult = {
  runId: string;
  cancelled: boolean;
  dialogStatus: ScratchDialogStatus;
};

// Interrupt the in-flight prompt turn (session/cancel) while keeping the
// session live — the Stop control in the composer. It does NOT mutate the
// dialog status: the still-in-flight sendScratchUserMessage / launch turn owns
// the transition (the supervisor resolves the blocked prompt with the
// `cancelled` stop reason, which applyScratchPromptCompletion maps Running →
// WaitingForUser). A terminal run is a no-op; a session without a live turn
// acks cancelled:false from the supervisor. Works for both project scratch runs
// and project-less local-package assistant runs (both run_kind='scratch').
export async function interruptScratchRun(
  runId: string,
  actor: {
    userId: string;
    editor?: { packageId: string; sessionId: string };
  },
  opts: {
    db?: Db;
    executionHosts?: ExecutionHosts;
    onAdmission?: ScratchAdmission;
    onIssued?: ScratchCommandIssued;
  } = {},
): Promise<InterruptScratchRunResult> {
  const db = opts.db ?? getDb();

  const runRows = await db.select().from(runs).where(eq(runs.id, runId));
  const run = runRows[0];

  if (!run || run.runKind !== "scratch") throw unavailableScratchRun();
  const authorize = async (client: Db): Promise<void> => {
    if (actor.editor) {
      if (run.projectId || run.localPackageId !== actor.editor.packageId)
        throw unavailableScratchRun();
      await assertLocalPackageAssistantActor(run, actor.userId, {
        requireLock: false,
      });
      await assertEditorHoldsLock(
        actor.editor.packageId,
        actor.userId,
        actor.editor.sessionId,
        client,
      );
    } else if (run.projectId) {
      await authorizeProjectScratchRun(
        client,
        runId,
        actor.userId,
        "operateScratchRun",
      );
    } else {
      await assertLocalPackageAssistantActor(run, actor.userId, {
        requireLock: false,
      });
    }
  };

  await authorize(db);

  const scratchRows = await db
    .select()
    .from(scratchRuns)
    .where(eq(scratchRuns.runId, runId));
  const scratch = scratchRows[0];

  if (!scratch) throw unavailableScratchRun();

  const activeSession = await loadActiveRunSession(db, runId);
  const hostSessionId = activeSession?.hostSessionId ?? null;

  if (isTerminalScratchDialogStatus(scratch.dialogStatus) || !hostSessionId) {
    await authorize(db);

    return { runId, cancelled: false, dialogStatus: scratch.dialogStatus };
  }

  const hosts = opts.executionHosts ?? createExecutionHosts({ db });
  const client = activeSession?.executionAssignmentId
    ? await hosts.forAssignment({ id: activeSession.executionAssignmentId })
    : await hosts.forRun(runId);
  const { cancelled } = await client.cancelPrompt(hostSessionId, {
    onIssued: opts.onIssued,
    assertCommit: async (tx) => {
      await lockScratchRunRows(tx, runId);
      await authorize(tx);
      await opts.onAdmission?.(tx);
    },
  });

  log.info(
    { runId, userId: actor.userId, cancelled },
    "[FIX:scratch-interrupt] authorized cancellation settled",
  );

  return { runId, cancelled, dialogStatus: scratch.dialogStatus };
}

const PRE_CREATE_STAGES = new Set<string>([
  "pending_workspace",
  "pending_inputs",
  "ready_for_create",
  "claimed_for_create",
]);

function isPreCreateStage(stage: string | null | undefined): boolean {
  return typeof stage === "string" && PRE_CREATE_STAGES.has(stage);
}

function isScratchWorkspaceActive(
  workspace: {
    removedAt: Date | null;
    ownershipKind?: string | null;
    executionWorkspaceId?: string | null;
  } | null,
  runStatus: RunStatus,
  preCreateStage: string | null | undefined,
  dialogStatus?: ScratchDialogStatus,
): boolean {
  if (!workspace || workspace.removedAt) return false;
  if (isPreCreateStage(preCreateStage) || preCreateStage === "blocked") {
    return false;
  }
  if (
    workspace.ownershipKind === "host_owned" &&
    (workspace.executionWorkspaceId === null || runStatus === "Pending")
  ) {
    return false;
  }

  return !(preCreateStage === "create_issued" && dialogStatus === "Starting");
}

async function assertNoUnresolvedScratchCreateHandoff(
  txOrDb: Db,
  runId: string,
  assignmentId: string | null,
  scratch: {
    preCreateStage: string | null | undefined;
    dialogStatus: ScratchDialogStatus;
  },
): Promise<void> {
  if (
    scratch.preCreateStage !== "create_issued" ||
    scratch.dialogStatus !== "Starting"
  ) {
    return;
  }
  const [latestCreate] = await txOrDb
    .select({
      state: executionCommands.state,
      transportState: executionCommands.transportState,
    })
    .from(executionCommands)
    .where(
      and(
        eq(executionCommands.runId, runId),
        assignmentId
          ? eq(executionCommands.executionAssignmentId, assignmentId)
          : undefined,
        eq(executionCommands.kind, "session.create"),
      ),
    )
    .orderBy(desc(executionCommands.createdAt), desc(executionCommands.id))
    .limit(1);

  const terminalCreate =
    latestCreate !== undefined &&
    (latestCreate.state === "failed" || latestCreate.state === "fenced") &&
    latestCreate.transportState !== "unknown" &&
    latestCreate.transportState !== "reconciliation_required";

  if (!terminalCreate) {
    throw new MaisterError(
      "CONFLICT",
      "Stop is unavailable while session creation handoff is still resolving",
      { details: { reason: "addressed_stop_pending" } },
    );
  }
}

type StopOptions = {
  db?: Db;
  executionHosts?: ExecutionHosts;
  requestedBy?: string;
  settleTimeoutMs?: number;
  onAdmission?: ScratchAdmission;
  onIssued?: ScratchCommandIssued;
  onStopped?: (tx: ExecutionDb, applied: boolean) => Promise<void>;
};

export async function stopScratchWorkbench(
  runId: string,
  opts: StopOptions & { userId?: string } = {},
): Promise<StopScratchWorkbenchResult> {
  const userId =
    opts.userId ?? opts.requestedBy ?? (await requireActiveSession()).id;

  return stopAuthorizedScratch(
    runId,
    { ...opts, requestedBy: opts.requestedBy ?? userId },
    async (client, run) => {
      if (run.projectId) {
        await authorizeProjectScratchRun(
          client,
          runId,
          userId,
          "operateScratchRun",
          opts.userId || opts.requestedBy ? undefined : { authMode: "session" },
        );
      } else {
        await assertLocalPackageAssistantActor(
          run,
          userId,
          { requireLock: false },
          client,
        );
      }
    },
  );
}

// VIS-11 permits operational slot release without granting transcript access.
export async function stopScratchSlotAsAdmin(
  runId: string,
  db: ExecutionDb,
  requestedBy?: string,
) {
  return stopAuthorizedScratch(runId, { db, requestedBy }, async () => {
    await requireGlobalRole("admin");
  });
}

// Background recovery settles an already-recorded durable addressed stop without
// requiring an HTTP session or re-checking revoked interactive membership.
export async function stopCommittedAddressedScratchStop(
  runId: string,
  opts: Pick<
    StopOptions,
    "db" | "executionHosts" | "requestedBy" | "settleTimeoutMs"
  >,
): Promise<StopScratchWorkbenchResult> {
  return stopAuthorizedScratch(runId, opts, async (client, run) => {
    if (!run.executionAssignmentId) throw unavailableScratchRun();
    const [row] = await client
      .select({
        addressedStopRequestedAt: executionAssignments.addressedStopRequestedAt,
      })
      .from(executionAssignments)
      .where(eq(executionAssignments.id, run.executionAssignmentId));

    if (!row?.addressedStopRequestedAt) throw unavailableScratchRun();
  });
}

async function stopAuthorizedScratch(
  runId: string,
  opts: StopOptions,
  authorize: (
    tx: ExecutionDb,
    run: typeof schemaModule.runs.$inferSelect,
  ) => Promise<void>,
): Promise<StopScratchWorkbenchResult> {
  const db = opts.db ?? getDb();
  const [run] = await db.select().from(runs).where(eq(runs.id, runId));

  if (!run || run.runKind !== "scratch") throw unavailableScratchRun();
  await authorize(db, run);
  const admit: ScratchAdmission = async (tx) => {
    await authorize(tx, run);
    await opts.onAdmission?.(tx);
  };

  const [scratchRows, workspaceRows] = await Promise.all([
    db.select().from(scratchRuns).where(eq(scratchRuns.runId, runId)),
    db.select().from(workspaces).where(eq(workspaces.runId, runId)),
  ]);
  const scratch = scratchRows[0];

  if (!scratch) {
    throw new MaisterError(
      "PRECONDITION",
      `scratch metadata not found: ${runId}`,
    );
  }
  const workspace = workspaceRows[0] ?? null;

  if (isTerminalScratchDialogStatus(scratch.dialogStatus)) {
    const terminal = await closeTerminalScratchPermissions(db, runId, admit);

    log.info(
      { runId, dialogStatus: terminal.dialogStatus },
      "scratch stop replay preserved current run",
    );

    return {
      runId,
      dialogStatus: terminal.dialogStatus,
      runStatus: terminal.runStatus,
      supervisorStopped: false,
      workspaceActive: isScratchWorkspaceActive(
        workspace,
        terminal.runStatus,
        scratch.preCreateStage,
        terminal.dialogStatus,
      ),
      stopped: false,
    };
  }

  const hasAddressedStopRequested =
    workspace?.ownershipKind === "host_owned" && run.executionAssignmentId
      ? Boolean(
          (
            await db
              .select({
                addressedStopRequestedAt:
                  executionAssignments.addressedStopRequestedAt,
              })
              .from(executionAssignments)
              .where(
                and(
                  eq(executionAssignments.id, run.executionAssignmentId),
                  eq(executionAssignments.state, "active"),
                ),
              )
          )[0]?.addressedStopRequestedAt,
        )
      : false;

  if (!hasAddressedStopRequested) {
    await assertNoUnresolvedScratchCreateHandoff(
      db,
      runId,
      run.executionAssignmentId ?? null,
      scratch,
    );
  }

  // ADR-245 T28: for host-owned Scratch Runs (including `Pending` before
  // `executionWorkspaceId` exists), retain addressed stop intent first so
  // background upload/prepare/create workers fence immediately, stop any live
  // supervisor session, and PROVE host quiescence BEFORE releasing capacity.
  let addressedStopClaim:
    Awaited<ReturnType<typeof claimAddressedRunStop>> | undefined;

  if (workspace?.ownershipKind === "host_owned" && !workspace.removedAt) {
    if (!opts.requestedBy)
      throw new MaisterError(
        "UNAUTHORIZED",
        "Scratch Stop requires its requesting operator",
      );
    addressedStopClaim = await claimAddressedRunStop(
      db,
      runId,
      opts.requestedBy,
    );
  }

  // For local-upload (`legacy_path`) pre-create Runs, `guard_addressed_stop_owner`
  // restricts `addressed_stop_requested_at` to `host_owned`, so fence the
  // pre-create stage before awaiting workload quiescence.
  const legacyPreCreateAssignmentId: string | null =
    workspace?.ownershipKind === "legacy_path" &&
    (isPreCreateStage(scratch.preCreateStage) ||
      scratch.preCreateStage === "blocked")
      ? await db.transaction(async (tx: Db) => {
          await lockScratchRunRows(tx, runId);
          const [curRun] = await tx
            .select({ executionAssignmentId: runs.executionAssignmentId })
            .from(runs)
            .where(eq(runs.id, runId));
          const [curScratch] = await tx
            .select({
              dialogStatus: scratchRuns.dialogStatus,
              preCreateStage: scratchRuns.preCreateStage,
            })
            .from(scratchRuns)
            .where(eq(scratchRuns.runId, runId));

          if (
            !curRun ||
            !curScratch ||
            isTerminalScratchDialogStatus(curScratch.dialogStatus)
          ) {
            return null;
          }
          await assertNoUnresolvedScratchCreateHandoff(
            tx,
            runId,
            curRun.executionAssignmentId ?? null,
            curScratch,
          );
          if (isPreCreateStage(curScratch.preCreateStage)) {
            await tx
              .update(scratchRuns)
              .set({
                preCreateStage: "blocked" as const,
                preCreateLeaseToken: null,
                preCreateLeaseExpiresAt: null,
                preCreateNextAttemptAt: null,
                updatedAt: new Date(),
              })
              .where(
                and(
                  eq(scratchRuns.runId, runId),
                  sql`NOT EXISTS (SELECT 1 FROM ${executionCommands} c WHERE c.run_id = ${runId} AND c.kind = 'session.create')`,
                ),
              );
          }

          return curRun.executionAssignmentId ?? null;
        })
      : null;

  const now = new Date();
  let supervisorStopped = false;

  const activeSession = await loadActiveRunSession(db, runId);

  if (activeSession?.hostSessionId) {
    supervisorStopped = await deleteScratchSupervisorSessionIfLive(
      activeSession.hostSessionId,
      runId,
      opts.executionHosts,
      db,
      async (tx) => {
        await lockScratchRunRows(tx, runId);
        await admit(tx);
      },
      opts.onIssued,
    );
  }

  const settleClaim =
    addressedStopClaim && !addressedStopClaim.alreadyStopped
      ? addressedStopClaim
      : legacyPreCreateAssignmentId
        ? {
            runId,
            assignmentId: legacyPreCreateAssignmentId,
            commands: [] as readonly string[],
          }
        : null;

  if (settleClaim) {
    await settleAddressedWorkloadStops(db, settleClaim, {
      timeoutMs: opts.settleTimeoutMs,
    });

    // B2: If an in-flight `session.create` succeeded while we waited for
    // workload quiescence, delete the newly created live supervisor session
    // BEFORE releasing the assignment or host capacity slot.
    const postSettleSession = await loadActiveRunSession(db, runId);
    const liveSessionIds = new Set<string>();

    if (
      postSettleSession?.hostSessionId &&
      postSettleSession.hostSessionId !== activeSession?.hostSessionId
    ) {
      liveSessionIds.add(postSettleSession.hostSessionId);
    }
    const postSettleIncarnations = await db
      .select({ hostSessionId: runSessionIncarnations.hostSessionId })
      .from(runSessionIncarnations)
      .where(
        and(
          eq(
            runSessionIncarnations.executionAssignmentId,
            settleClaim.assignmentId,
          ),
          inArray(runSessionIncarnations.state, ["created", "active"]),
        ),
      );

    for (const inc of postSettleIncarnations) {
      if (
        inc.hostSessionId &&
        inc.hostSessionId !== activeSession?.hostSessionId
      ) {
        liveSessionIds.add(inc.hostSessionId);
      }
    }
    for (const hostSessionId of liveSessionIds) {
      const deleted = await deleteScratchSupervisorSessionIfLive(
        hostSessionId,
        runId,
        opts.executionHosts,
        db,
      );

      if (deleted) supervisorStopped = true;
    }
  }

  let abandonedBatches: AbandonedProvisionalObjectBatch[] = [];
  let workspaceActive = false;

  const outcome = await db.transaction(async (tx: Db) => {
    // Re-checked under the run's locks (`runs`, then the dialog): a concurrent
    // stop, discard or crash that ended the dialog first wins, and this one
    // writes — and emits — nothing.
    await lockScratchRunRows(tx, runId);
    if (!activeSession?.hostSessionId) await admit(tx);
    else await authorize(tx, run);
    const [lockedRun] = await tx
      .select({
        status: runs.status,
        projectId: runs.projectId,
        executionAssignmentId: runs.executionAssignmentId,
      })
      .from(runs)
      .where(eq(runs.id, runId));

    if (
      activeSession?.hostSessionId &&
      lockedRun?.executionAssignmentId &&
      lockedRun.executionAssignmentId !== run.executionAssignmentId
    )
      throw new MaisterError("CONFLICT", "Scratch assignment changed");
    const [locked] = await tx
      .select({
        dialogStatus: scratchRuns.dialogStatus,
        preCreateStage: scratchRuns.preCreateStage,
      })
      .from(scratchRuns)
      .where(eq(scratchRuns.runId, runId));
    const [lockedWorkspace] = await tx
      .select()
      .from(workspaces)
      .where(eq(workspaces.runId, runId));

    if (!locked || !lockedRun) throw unavailableScratchRun();
    if (isTerminalScratchDialogStatus(locked.dialogStatus)) {
      await closeOpenScratchPermissions(tx, runId, now);
      workspaceActive = isScratchWorkspaceActive(
        lockedWorkspace ?? null,
        lockedRun.status,
        locked.preCreateStage,
        locked.dialogStatus,
      );

      await opts.onStopped?.(tx, false);

      return {
        dialogStatus: locked.dialogStatus,
        runStatus: lockedRun.status,
        stopped: false,
      };
    }
    if (!addressedStopClaim && !hasAddressedStopRequested) {
      await assertNoUnresolvedScratchCreateHandoff(
        tx,
        runId,
        lockedRun.executionAssignmentId ?? null,
        locked,
      );
    }
    const inPreCreateStage = isPreCreateStage(locked.preCreateStage);
    const quiesceAssignmentId =
      addressedStopClaim && !addressedStopClaim.alreadyStopped
        ? addressedStopClaim.assignmentId
        : lockedWorkspace?.ownershipKind === "legacy_path" &&
            (inPreCreateStage || locked.preCreateStage === "blocked")
          ? (lockedRun.executionAssignmentId ?? null)
          : null;

    if (quiesceAssignmentId) {
      const assignmentCommands = await tx
        .select()
        .from(executionCommands)
        .where(
          and(
            eq(executionCommands.executionAssignmentId, quiesceAssignmentId),
            inArray(executionCommands.kind, [
              ...STOP_BLOCKING_COMMAND_KINDS,
              "workspace.cancel",
            ]),
          ),
        );

      if (hasPendingStopBlockingCommands(assignmentCommands)) {
        throw new MaisterError(
          "EXECUTOR_UNAVAILABLE",
          "Stop is waiting for the selected supervisor to prove workload retirement",
          { details: { reason: "addressed_stop_pending" } },
        );
      }
    }

    // ADR-245 T28: `Pending`, pre-materialization, and unstarted pre-create
    // (including `claimed_for_create` and `legacy_path` upload) Scratch Runs
    // MUST settle to `Abandoned` (NEVER `Review`).
    workspaceActive = isScratchWorkspaceActive(
      lockedWorkspace ?? null,
      lockedRun.status,
      locked.preCreateStage,
      locked.dialogStatus,
    );
    const nextDialogStatus = dialogStatusAfterSupervisorStop({
      hasWorkspace: workspaceActive,
    });
    const nextRunStatus = runStatusForDialogStatus(nextDialogStatus);

    await tx
      .update(scratchRuns)
      .set({
        dialogStatus: nextDialogStatus,
        ...(inPreCreateStage ? { preCreateStage: "blocked" as const } : {}),
        preCreateLeaseToken: null,
        preCreateLeaseExpiresAt: null,
        preCreateNextAttemptAt: null,
        updatedAt: now,
      })
      .where(eq(scratchRuns.runId, runId));
    await tx
      .update(runs)
      .set({
        status: nextRunStatus,
        currentStepId: null,
        endedAt: now,
      })
      .where(eq(runs.id, runId));
    abandonedBatches = await settleScratchTerminalInTx(tx, {
      runId,
      releaseReason: "stopped",
      captureReason: "stopped",
      now,
    });
    await opts.onStopped?.(tx, true);
    // B6: a stop that ends the run says so on the bus, like every other
    // terminal writer (C17 c). A project-less assistant run has no project.
    if (nextRunStatus === "Abandoned" && lockedRun.projectId)
      await emitDomainEvent({
        db: tx,
        kind: "run.abandoned",
        projectId: lockedRun.projectId,
        runId,
        actor: { type: "system", id: null },
        // scratch runs are never delegated children
        parentRunId: null,
        payload: {
          runId,
          taskId: null,
          flowId: null,
          runKind: "scratch",
          reason: "stop",
        },
        cause: { code: null, reason: "stop", source: "operator" },
      });

    return {
      dialogStatus: nextDialogStatus,
      runStatus: nextRunStatus,
      stopped: true,
    };
  });

  if (abandonedBatches.length > 0) {
    await cleanupAbandonedProvisionalObjects(db, abandonedBatches, {
      executionHosts: opts.executionHosts,
    });
  }

  if (!outcome.stopped) {
    log.info(
      {
        runId,
        dialogStatus: outcome.dialogStatus,
        runStatus: outcome.runStatus,
      },
      "scratch stop lost to a concurrent terminal transition",
    );

    return { runId, ...outcome, supervisorStopped, workspaceActive };
  }

  if (outcome.dialogStatus === "Abandoned" && run.localPackageId) {
    const packageRows = await db
      .select({ workingDir: localPackages.workingDir })
      .from(localPackages)
      .where(eq(localPackages.id, run.localPackageId));
    const localPackage = packageRows[0];

    if (!localPackage) {
      log.error(
        { runId, localPackageId: run.localPackageId },
        "local-package scratch stop could not resolve materialization root",
      );
    } else {
      const cleanup = await cleanupLocalPackageAssistantMaterialization({
        workingDir: localPackage.workingDir,
        runId,
      });

      if (!cleanup.released || !cleanup.capabilityRootRemoved) {
        log.error(
          {
            runId,
            workingDir: localPackage.workingDir,
            ...cleanup,
          },
          "local-package scratch stop left materialization for a later retry",
        );
      }
    }
  }

  return {
    runId,
    ...outcome,
    supervisorStopped,
    workspaceActive,
  };
}
