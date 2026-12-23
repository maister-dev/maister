import type { IsolationCapability } from "../../runtime/execution-isolation";
import type { IsolationApplication, IsolationRetirement } from "./isolation-store";
import type { OfflineWorkspaceCommandDriver, PreparedOfflineWorkspaceCommand } from "./workspace-workload-isolation";
import type { WorkspaceSources } from "./workspace-source";
import type { FastifyInstance, FastifyReply } from "fastify";
import type { Logger } from "pino";
import type { AppendRuntimeEventInput, HostState, CommandReceiptRow, SettledReceiptRow } from "./host-state";
import type { SessionRegistry } from "./registry";
import type { CommandFence } from "./types";
import type { WorkspaceRegistry } from "./workspace-registry";
import type {
  MaterializedWorkspaceInputs,
  PreparedWorkspace,
  WorkspaceAssignmentOwner,
  WorkspaceCommandBinding,
  WorkspaceCommandRequest,
  WorkspaceIntegrityBinding,
  WorkspacePrepareRequest,
  WorkspaceWorkloadResult,
  WorkspaceCancelWorkloadResult,
  WorkspaceGitCheckpointResult,
  WorkspaceOperationOwner,
  WorkspaceRetainedBinding,
  WorkspaceRetainedRequest,
  WorkspacePublishResult,
  WorkspaceSyncResult,
  WorkspaceTerminalPayload,
  WorkspacePreserveResult,
  WorkspaceReleaseResult,
} from "../../runtime/workspace-prepare";
import type {
  WorkspaceIntegrityRequest,
  WorkspaceIntegrityResult,
  WorkspaceRetainedIntegrityOwner,
} from "../../runtime/operational-workspace";
import type { RuntimeObjectRegistry } from "./runtime-objects";
import type { RuntimeEventPublisher } from "./runtime-event-publisher";

import { createWorkspacePrepareContext } from "./workspace-prepare/admission-and-receipts";
import { registerWorkspaceLifecycleRoutes } from "./workspace-prepare/routes-lifecycle";
import { registerWorkspaceReadRoutes } from "./workspace-prepare/routes-reads";
import { registerWorkspaceWorkloadAndOutputRoutes } from "./workspace-prepare/routes-workloads-and-outputs";

export function registerWorkspacePreparation(args: WorkspacePrepareArgs): void {
  const ctx = createWorkspacePrepareContext(args);

import { readWorkspaceIsolationRetirement } from "./command-isolation-retirement";
import { workspaceIsolationKey } from "./isolation-store";
import { parseWorkspaceWorkloadControlRequest } from "../../runtime/execution-host-control";
import { prepareOfflineWorkspaceCommand, offlineWorkspaceUnavailable } from "./workspace-workload-isolation";
import { EXECUTION_HOST_KEY_PATTERN } from "../../runtime/execution-host-address";
import {
  checkpointPayloadSchema,
  restorePayloadSchema,
} from "../../runtime/workspace-recovery";
import { GIT_OBJECT_ID } from "../../runtime/wait-head";
import { objectDigest, objectEtag } from "../../runtime/object-integrity";
import {
  canReconcileWorkspaceCommand,
  isWorkspaceGenerationTarget,
  isWorkspaceCancelTarget,
  isWorkspaceOperationOwner,
  isWorkspaceRetainedOperation,
  isWorkspaceSourceRef,
  isWorkspaceRetainedRequest,
  WORKSPACE_CANCEL_OPERATION,
  WORKSPACE_CHECKPOINT_OPERATION,
  WORKSPACE_LOG_MAX_PAGE_SIZE,
  WORKSPACE_MATERIALIZE_OPERATION,
  WORKSPACE_PREPARE_OPERATION,
  WORKSPACE_COMMAND_SCHEMA,
  WORKSPACE_PREPARE_TARGET,
  WORKSPACE_RUN_OPERATION,
  WORKSPACE_RESTORE_OPERATION,
  WORKSPACE_PUBLISH_OPERATION,
  WORKSPACE_SYNC_OPERATION,
  WORKSPACE_PRESERVE_OPERATION,
  WORKSPACE_RELEASE_OPERATION,
  WORKSPACE_INTEGRITY_CAPTURE_OPERATION,
  WORKSPACE_INTEGRITY_ADVANCE_OPERATION,
  WORKSPACE_INTEGRITY_VERIFY_OPERATION,
  WORKSPACE_WORKLOAD_KINDS,
  WORKSPACE_ANSWER_ALIAS,
  WORKSPACE_MAX_ANSWER_FILES,
  WORKSPACE_MAX_ARTIFACTS,
  workspaceEvidenceDigest,
  workspaceCommandRequestDigest,
} from "../../runtime/workspace-prepare";


import {
  isWorkspaceRetainedIntegrityOwner,
  WorkspaceIntegrityAdvanceRequestSchema,
  WorkspaceIntegrityCaptureRequestSchema,
  WorkspaceIntegrityVerifyRequestSchema,
} from "../../runtime/operational-workspace";
import { isLiteralRepositoryPath } from "../../runtime/workspace-change-preview";
import {
  advanceOperationalWorkspaceIntegrity,
  assertIntegrityLimitsNotExpired,
  captureOperationalWorkspaceIntegrity,
  verifyOperationalWorkspaceIntegrity,
} from "./operational-integrity";
import {
  readOwnedWorkspaceChangePreview,
  readOwnedWorkspaceFileBytes,
  readOwnedWorkspaceRepositoryFiles,
  sealWorkspaceFilePreview,
} from "./workspace-change-preview";
import { isSupervisorError, SupervisorError } from "./types";
import { prepareOwnedWorkspace } from "./prepare-owned-workspace";
import { applyFence } from "./execution-fence";
import { REPLAYED_HEADER } from "./command-receipts";
import { isUnconfirmedWorkspaceReceipt, workspaceProjectBindingDigest } from "./host-state";
import { materializeWorkspaceInputs } from "./workspace-input-materialization";
import { inspectWorkspace, loadPreparedWorkspace } from "./workspace-status";
import {
  readWorkspaceChangeSummary,
  readWorkspaceReviewFingerprint,
  sealWorkspaceDiff,
} from "./workspace-diff";
import { sealWorkspaceLog } from "./workspace-log";
import { workspaceCaptureIdentity } from "../../runtime/workspace-change-preview";
import { sealWorkspaceAttachmentCapture, workspaceAttachmentCaptureSchema } from "./workspace-attachment-capture";
import { verifyWorkspaceOutputs } from "./workspace-output-verification";
import {
  readWorkspaceOutputVerificationRequest,
  workspaceOutputVerificationRequestDigest,
} from "../../runtime/workspace-output-verification";
import { checkpointOwnedWorkspace, restoreOwnedWorkspace, WorkspaceGitEffectUnconfirmed } from "./workspace-git-checkpoint";
import { openRetainedWorkspacePullRequest, publishOwnedWorkspace, readOwnedPublicationTarget, readOwnedWorkspacePullRequest } from "./workspace-publish";
import { syncOwnedWorkspace } from "./workspace-sync";
import { preserveOwnedWorkspace, releaseArchivedWorkspace, UnprovenWorkspaceRemoval } from "./workspace-archive";
import {
  recoverWorkspaceWorkload,
  runWorkspaceWorkload,
} from "./workspace-workload";

const opaqueId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/);
const sha256 = z.string().regex(/^[a-f0-9]{64}$/);
const generation = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER);
const ownerSchema = z
  .object({
    kind: z.literal("assignment"),
    hostKey: z.string().regex(EXECUTION_HOST_KEY_PATTERN),
    runId: opaqueId,
    assignmentId: z.string().uuid(),
    assignmentEpoch: z.number().int().min(1).max(2_147_483_647),
  })
  .strict();
const operationalBranchSchema = z
  .object({
    ref: z
      .string()
      .regex(/^refs\/heads\/maister-op\/[A-Za-z0-9._-]{1,128}$/u),
    exclusive: z.literal(true),
  })
  .strict();

const requestSchema = z
  .object({
    workspaceProtocol: z.literal(1),
    command: z
      .object({
        id: z.string().uuid(),
        kind: z.literal("workspace.prepare"),
        issuedAt: z.string().max(35).datetime({ offset: true }),
      })
      .strict(),
    owner: ownerSchema,
    payload: z.union([
      z
        .object({
          mode: z.literal("ownWorktree"),
          repositoryId: opaqueId,
          commit: z.string().regex(GIT_OBJECT_ID),
          inputDigest: sha256,
          branch: operationalBranchSchema.optional(),
        })
        .strict(),
      z
        .object({
          mode: z.literal("readOnlyCheckout"),
          repositoryId: opaqueId,
          commit: z.string().regex(GIT_OBJECT_ID),
          inputDigest: sha256,
        })
        .strict(),
      z
        .object({
          mode: z.literal("sharedWorktree"),
          parentHandle: z.string().regex(/^ws_[a-f0-9]{32}$/),
          parentGeneration: generation,
          inputDigest: sha256,
        })
        .strict(),
      z
        .object({
          mode: z.literal("directory"),
          directoryProfileId: opaqueId,
          inputDigest: sha256,
        })
        .strict(),
      z
        .object({
          mode: z.literal("emptyDirectory"),
          inputDigest: sha256,
          companyId: opaqueId.optional(),
        })
        .strict(),
    ]),
  })
  .strict();

const workspaceHandle = z.string().regex(/^ws_[a-f0-9]{32}$/);
const workspaceQuery = z.object({
  generation: z.string().regex(/^[1-9][0-9]{0,15}$/).transform(Number).pipe(generation),
}).strict();
const diffQuery = workspaceQuery.extend({
  base: z.string().regex(GIT_OBJECT_ID).optional(),
  head: z.string().regex(GIT_OBJECT_ID).optional(),
  checkpointId: z.string().uuid().optional(),
  format: z.literal("review").optional(),
}).refine(({ checkpointId, base, head, format }) =>
  (!checkpointId || (!base && !head)) && (format !== "review" || (!head && Boolean(base || checkpointId))),
);
const logQuery = workspaceQuery.extend({
  cursor: z.string().min(1).max(512).optional(),
  limit: z.string().regex(/^[1-9][0-9]{0,2}$/).transform(Number).pipe(z.number().max(WORKSPACE_LOG_MAX_PAGE_SIZE)).optional(),
  base: z.string().regex(GIT_OBJECT_ID).optional(),
  head: z.string().regex(GIT_OBJECT_ID).optional(),
}).refine(({ base, head, cursor, limit }) => (!base && !head) || Boolean(base && head && cursor === undefined && limit === undefined));
const summaryQuery = workspaceQuery
  .extend({
    base: z.string().regex(GIT_OBJECT_ID).optional(),
    checkpointId: z.uuid().optional(),
    fingerprint: z.enum(["review", "restart", "current"]).optional(),
  })
  .refine(
    ({ base, checkpointId, fingerprint }) =>
      !(base && checkpointId) &&
      (!fingerprint ||
        (fingerprint === "current"
          ? !base && !checkpointId
          : fingerprint === "restart"
            ? Boolean(checkpointId)
            : Boolean(base))),
  );
const reviewFingerprintQuery = workspaceQuery.extend({ base: z.string().regex(GIT_OBJECT_ID) });
const workspaceFileMediaQuery = reviewFingerprintQuery.extend({
  path: z.string().refine(isLiteralRepositoryPath),
  sourceWitness: sha256,
  side: z.enum(["base", "worktree"]),
});
const changePreviewQuery = workspaceQuery
  .extend({
    base: z.string().regex(GIT_OBJECT_ID),
    mode: z.enum(["changes", "diff", "file", "literal"]),
    includeIndexWitness: z.literal("1").transform(() => true).optional(),
    path: z.string().refine(isLiteralRepositoryPath).optional(),
    sourceWitness: sha256.optional(),
    cursor: z.string().min(1).max(2048).optional(),
    limit: z.coerce.number().int().min(1).max(50).optional(),
  })
  .refine(
    ({ mode, path, sourceWitness, cursor, limit, includeIndexWitness }) =>
      (mode === "changes" ? (!path || (!includeIndexWitness && !cursor && limit === undefined)) : !includeIndexWitness && !cursor && limit === undefined) &&
      ((mode !== "file" && mode !== "literal") || Boolean(path && sourceWitness)),
  );
const publicationTargetQuery = workspaceQuery.extend({
  remoteId: opaqueId,
  targetRef: z.string().refine(isWorkspaceSourceRef),
});
const pullRequestQuery = workspaceQuery.extend({
  remoteId: opaqueId,
  number: z.string().regex(/^[1-9]\d{0,15}$/).transform(Number).pipe(z.int().positive()),
  url: z.url({ protocol: /^https$/ }).max(2048),
  baseRef: z.string().refine(isWorkspaceSourceRef),
});
const materializeSchema = z
  .object({
    workspaceProtocol: z.literal(1),
    owner: ownerSchema,
    command: z
      .object({
        id: z.string().uuid(),
        kind: z.literal("workspace.materialize"),
        issuedAt: z.string().max(35).datetime({ offset: true }),
      })
      .strict(),
    payload: z
      .object({
        generation,
        manifestDigest: sha256,
        objects: z
          .array(z.object({ objectId: z.string().uuid(), sha256 }).strict())
          .min(1)
          .max(256),
      })
      .strict(),
  })
  .strict();

const workloadSchema = z
  .object({
    workspaceProtocol: z.literal(1),
    owner: ownerSchema,
    command: z
      .object({
        id: z.string().uuid(),
        kind: z.literal("workspace.run"),
        issuedAt: z.string().max(35).datetime({ offset: true }),
      })
      .strict(),
    payload: z
      .object({
        generation,
        workload: z.enum(WORKSPACE_WORKLOAD_KINDS),
        declarationId: opaqueId,
        inputGeneration: generation,
        inputDigest: sha256,
        templateContext: z.object({ objectId: z.string().uuid(), sha256 }).strict().optional(),
        artifactKeys: z.array(sha256).min(1).max(WORKSPACE_MAX_ARTIFACTS).optional(),
        answerFiles: z.array(z.strictObject({
          alias: z.string().regex(WORKSPACE_ANSWER_ALIAS),
          objectId: z.string().uuid(),
          sha256,
        })).min(1).max(WORKSPACE_MAX_ANSWER_FILES).optional(),
      })
      .strict(),
  })
  .strict();
const cancelSchema = workloadSchema.extend({
  command: workloadSchema.shape.command.extend({
    kind: z.literal("workspace.cancel"),
  }),
  payload: z.object({ generation }).strict(),
});
const checkpointSchema = workloadSchema.extend({
  command: workloadSchema.shape.command.extend({ kind: z.literal("workspace.checkpoint") }),
  payload: checkpointPayloadSchema,
});
const restoreSchema = workloadSchema.extend({
  command: workloadSchema.shape.command.extend({ kind: z.literal("workspace.restore") }),
  payload: restorePayloadSchema,
});
/** The local API and both outbound transports validate the same operation envelope. */
function retainedRequestSchema<K extends WorkspaceRetainedRequest["command"]["kind"]>(kind: K) {
  return z.custom<Extract<WorkspaceRetainedRequest, { command: { kind: K } }>>(
    (value) => isWorkspaceRetainedRequest(value) && value.command.kind === kind,
  );
}

const publishSchema = retainedRequestSchema("workspace.publish");
const archiveSchema = retainedRequestSchema("workspace.preserve");
const syncSchema = retainedRequestSchema("workspace.sync");
const releaseSchema = retainedRequestSchema("workspace.release");

type WorkspaceEffect = (
  | { request: WorkspaceCommandRequest; binding: WorkspaceCommandBinding }
  | { request: WorkspaceRetainedRequest; binding: WorkspaceRetainedBinding }
  | { request: WorkspaceIntegrityRequest; binding: WorkspaceIntegrityBinding }
) & Readonly<{
  sourceDigest: string | null;
  projectBindingDigest?: string;
  preparationStop?: true;
  run: (
    assertOwner: () => void,
    assertMayCreate: () => void,
    qualification?: PreparedOfflineWorkspaceCommand,
  ) => Promise<
    | PreparedWorkspace
    | MaterializedWorkspaceInputs
    | WorkspaceWorkloadResult
    | WorkspaceCancelWorkloadResult
    | WorkspaceGitCheckpointResult
    | WorkspacePublishResult
    | WorkspaceSyncResult
    | WorkspacePreserveResult
    | WorkspaceReleaseResult
    | WorkspaceIntegrityResult
    | null
  >;
}>;

function receiptBinding(row: CommandReceiptRow): WorkspaceCommandBinding | WorkspaceRetainedBinding {
  if (row.kind === "workspace.prepare")
    return {
      operationId: WORKSPACE_PREPARE_OPERATION,
      target: WORKSPACE_PREPARE_TARGET,
    };
  const stored = row.body as { workspaceTarget?: unknown };
  if (
    row.kind === "workspace.cancel" &&
    isWorkspaceCancelTarget(stored.workspaceTarget)
  )
    return {
      operationId: WORKSPACE_CANCEL_OPERATION,
      target: stored.workspaceTarget,
    };
  if (
    row.kind === "workspace.run" &&
    isWorkspaceGenerationTarget(stored.workspaceTarget)
  )
    return {
      operationId: WORKSPACE_RUN_OPERATION,
      target: stored.workspaceTarget,
    };
  if (
    row.kind === "workspace.materialize" &&
    isWorkspaceGenerationTarget(stored.workspaceTarget)
  )
    return {
      operationId: WORKSPACE_MATERIALIZE_OPERATION,
      target: stored.workspaceTarget,
    };
  if (row.kind === "workspace.checkpoint" && isWorkspaceGenerationTarget(stored.workspaceTarget))
    return { operationId: WORKSPACE_CHECKPOINT_OPERATION, target: stored.workspaceTarget };
  if (row.kind === "workspace.restore" && isWorkspaceGenerationTarget(stored.workspaceTarget))
    return { operationId: WORKSPACE_RESTORE_OPERATION, target: stored.workspaceTarget };
  if (row.kind === "workspace.publish" && isWorkspaceGenerationTarget(stored.workspaceTarget))
    return { operationId: WORKSPACE_PUBLISH_OPERATION, target: stored.workspaceTarget };
  if (row.kind === "workspace.sync" && isWorkspaceGenerationTarget(stored.workspaceTarget))
    return { operationId: WORKSPACE_SYNC_OPERATION, target: stored.workspaceTarget };
  if (row.kind === "workspace.preserve" && isWorkspaceGenerationTarget(stored.workspaceTarget))
    return { operationId: WORKSPACE_PRESERVE_OPERATION, target: stored.workspaceTarget };
  if (row.kind === "workspace.release" && isWorkspaceGenerationTarget(stored.workspaceTarget))
    return { operationId: WORKSPACE_RELEASE_OPERATION, target: stored.workspaceTarget };
  if (row.kind === "workspace.integrity.capture" && isWorkspaceGenerationTarget(stored.workspaceTarget))
    return { operationId: WORKSPACE_INTEGRITY_CAPTURE_OPERATION, target: stored.workspaceTarget };
  if (row.kind === "workspace.integrity.advance" && isWorkspaceGenerationTarget(stored.workspaceTarget))
    return { operationId: WORKSPACE_INTEGRITY_ADVANCE_OPERATION, target: stored.workspaceTarget };
  if (row.kind === "workspace.integrity.verify" && isWorkspaceGenerationTarget(stored.workspaceTarget))
    return { operationId: WORKSPACE_INTEGRITY_VERIFY_OPERATION, target: stored.workspaceTarget };

  throw new SupervisorError(
    "ACP_PROTOCOL",
    "Stored workspace command target is invalid",
  );
}

function storedRetainedIntegrityOwner(
  row: CommandReceiptRow,
): WorkspaceRetainedIntegrityOwner | null {
  const { integrityRetainedOwner } = row.body as {
    integrityRetainedOwner?: unknown;
  };
  return isWorkspaceRetainedIntegrityOwner(integrityRetainedOwner)
    ? integrityRetainedOwner
    : null;
}

function storedPublicationOwner(row: CommandReceiptRow): WorkspaceOperationOwner {
  const { workspaceOwner } = row.body as { workspaceOwner?: unknown };
  if (!isWorkspaceOperationOwner(workspaceOwner))
    throw new SupervisorError("ACP_PROTOCOL", "Stored publication owner is invalid");

  return workspaceOwner;
}

function acceptance(commandId: string): {
  commandId: string;
  state: "accepted";
} {
  return { commandId, state: "accepted" };
}

function refuseWorkspaceMedia(reply: FastifyReply, error: unknown): FastifyReply {
  if (!isSupervisorError(error)) throw error;
  const reason = String(error.details?.reason ?? "resource_unavailable");
  const status = reason === "unsupported_representation" ? 415 : reason.startsWith("stale_") ? 409 : 404;
  return reply.status(status).send(refusal(error.code, reason, "Workspace representation is unavailable"));
}

function refusal(code: string, reason: string, message: string) {
  return { code, message, details: { reason } };
}

function getSource(
  sources: Pick<ReadonlyMap<string, string>, "get">,
  directories: ReadonlyMap<string, string>,
  request: WorkspacePrepareRequest,
): string | null {
  const { payload } = request;
  if (payload.mode === "ownWorktree" || payload.mode === "readOnlyCheckout")
    return sources.get(payload.repositoryId) ?? null;
  if (payload.mode === "directory")
    return directories.get(payload.directoryProfileId) ?? null;

  return null;
}

function readDirectoryProfiles(): ReadonlyMap<string, string> {
  const raw = process.env.MAISTER_WORKSPACE_DIRECTORIES;
  if (!raw) return new Map();
  try {
    const parsed = z
      .record(opaqueId, z.string().max(4_096).refine(isAbsolute))
      .parse(JSON.parse(raw));

    return new Map(Object.entries(parsed));
  } catch {
    throw new SupervisorError(
      "PRECONDITION",
      "MAISTER_WORKSPACE_DIRECTORIES must map approved IDs to absolute paths",
    );
  }
}

export function registerWorkspacePreparation(args: {
  app: FastifyInstance;
  state: HostState;
  registry: WorkspaceRegistry;
  sessions?: SessionRegistry;
  objects: RuntimeObjectRegistry;
  events: RuntimeEventPublisher;
  runtimeRoot: string;
  sources: Pick<WorkspaceSources, "get" | "revision">;
  offlineWorkspaceCommand?: OfflineWorkspaceCommandDriver;
  readCurrentIsolationCapability?: () => IsolationCapability | undefined;
  onWorkspaceReleased?: (info: {
    runId: string;
    workspaceId: string;
    generation: number;
  }) => Promise<void>;
  logger: Logger;
}): void {
  const {
    app,
    state,
    registry,
    sessions,
    objects,
    events,
    runtimeRoot,
    sources,
    logger,
  } = args;
  const directories = readDirectoryProfiles();
  const inflight = new Map<string, Promise<void>>();
  const captures = new Map<string, { digest: string; work: ReturnType<typeof sealWorkspaceAttachmentCapture> }>();
  const verifications = new Map<string, { digest: string; work: ReturnType<typeof verifyWorkspaceOutputs> }>();
  const workloads = new Map<string, AbortController>();

  app.addHook("preClose", async () => {
    for (const controller of workloads.values()) controller.abort();
  });
  app.addHook("onClose", async () => {
    await Promise.allSettled(inflight.values());
    await Promise.allSettled(Array.from(captures.values(), ({ work }) => work));
    await Promise.allSettled(Array.from(verifications.values(), ({ work }) => work));
  });

  function assertCurrent(row: CommandReceiptRow): void {
    const current = state.getFence(row.runId);
    if (
      !current ||
      current.epoch !== row.epoch ||
      current.assignmentId !== row.assignmentId
    )
      throw new SupervisorError(
        "FENCED",
        "Workspace preparation lost its assignment",
        { details: { reason: "stale_assignment_epoch" } },
      );
  }

  function retainsReconciliationOwner(row: CommandReceiptRow, effect: WorkspaceEffect): boolean {
    // An interrupted materialization still owns its private staging directory.
    // The identical request verifies any published bytes under the generation
    // lock. Never reopen an indeterminate terminal receipt.
    if (
      row.kind === "workspace.materialize" &&
      row.phase === "accepted" &&
      effect.binding.target.kind === "workspace"
    ) {
      const { handle, generation } = effect.binding.target;
      const workspace = state.getWorkspace(handle);
      const execution = state.getWorkspaceExecutionState(handle);
      const stagingId = (row.body as { inputStagingId?: unknown })
        .inputStagingId;

      return (
        typeof stagingId === "string" &&
        workspace?.runId === row.runId &&
        workspace.releasedAt === null &&
        execution?.generation === generation
      );
    }
    if (!canReconcileWorkspaceCommand(row.kind)) return false;
    if (row.kind === "workspace.cancel")
      return isWorkspaceCancelTarget(effect.binding.target) && row.assignmentId !== null;
    if (effect.binding.target.kind !== "workspace")
      return false;
    if (row.kind === "workspace.run")
      return "workspaceProcess" in (row.body as Record<string, unknown>);
    if (
      row.kind === "workspace.integrity.capture" ||
      row.kind === "workspace.integrity.advance" ||
      row.kind === "workspace.integrity.verify"
    ) {
      const ws = state.getWorkspace(effect.binding.target.handle);
      const stateRow = state.getWorkspaceExecutionState(effect.binding.target.handle);
      return (
        ws?.releasedAt === null &&
        stateRow?.generation === effect.binding.target.generation
      );
    }
    const dispositionId = "dispositionId" in effect.request.payload
      ? effect.request.payload.dispositionId : row.commandId;
    const stateRow = state.getWorkspaceExecutionState(effect.binding.target.handle);

    return stateRow?.generation === effect.binding.target.generation &&
      stateRow.operationClaimId === dispositionId;
  }

  function persistTerminal(
    row: SettledReceiptRow,
    payload: WorkspaceTerminalPayload,
    completedAt: string,
    application?: IsolationApplication,
    retirement?: IsolationRetirement,
    workspaceOutputs?: readonly AppendRuntimeEventInput[],
  ): void {
    if (row.assignmentId === null)
      throw new SupervisorError("ACP_PROTOCOL", "Workspace receipt has no retained assignment provenance");
    state.putReceiptWithRuntimeEvent({ ...row, completedAt }, {
      terminal: true,
      ...(workspaceOutputs?.length && { workspaceOutputs }),
      draft: {
        runId: row.runId,
        assignmentId: row.assignmentId,
        assignmentEpoch: row.epoch,
        hostSessionId: null,
        eventType: "workspace.command.terminal",
        occurredAt: completedAt,
        payload,
      },
    }, undefined, application, retirement);
  }

  function settleStoppedWorkload(
    receipt: CommandReceiptRow,
    owner: WorkspaceAssignmentOwner,
    result: WorkspaceWorkloadResult,
  ): void {
    const scope = state.isolation.getCommand(receipt.commandId);
    if (scope) {
      if (
        scope.phase === "retired" &&
        (receipt.phase === "accepted" || isUnconfirmedWorkspaceReceipt(receipt))
      ) {
        state.recoverIsolatedWorkspaceCommand(receipt.commandId);
      }
      return;
    }
    if (
      receipt.phase !== "completed" || !receipt.eventId || !receipt.requestDigest ||
      !isUnconfirmedWorkspaceReceipt(receipt) || result.quiescence !== "proved" ||
      state.getReceipt(receipt.commandId)?.eventId !== receipt.eventId) return;
    const binding = receiptBinding(receipt);
    if (binding.operationId !== WORKSPACE_RUN_OPERATION) return;

    assertCurrent(receipt);
    const outcomeSha256 = workspaceEvidenceDigest({ result });
    persistTerminal({
      ...receipt,
      phase: "completed",
      body: { ...(receipt.body as object), result, outcomeSha256,
        workspaceProcessRetired: true, priorWorkspaceReceipt: receipt },
    }, {
      ...binding, owner, commandId: receipt.commandId, requestSha256: receipt.requestDigest,
      phase: "completed", outcomeSha256,
    }, new Date().toISOString());
  }

  async function finish(
    row: CommandReceiptRow,
    effect: WorkspaceEffect,
    qualification?: PreparedOfflineWorkspaceCommand,
  ): Promise<void> {
    const { request, binding } = effect;
    const reconciling = isUnconfirmedWorkspaceReceipt(row);
    if (row.assignmentId === null)
      throw new SupervisorError("ACP_PROTOCOL", "Workspace receipt has no retained assignment provenance");
    let outcome: Record<string, unknown>;
    let phase: "completed" | "rejected" | "indeterminate";
    try {
      // The original owner is reserved before a launch refusal can settle.
      qualification?.assertCapability();
      const assertMayCreate = (): void => {
        assertCurrent(row);
        const witness = state.getReceipt(row.commandId);
        if (!witness || witness.phase !== "accepted" ||
          (witness.body as { preparationStopped?: unknown }).preparationStopped === true)
          throw new SupervisorError("FENCED", "The owner stopped workspace preparation", {
            details: { reason: "addressed_stop_before_workspace_delivery" },
          });
      };
      const result = await effect.run(() => assertCurrent(row), assertMayCreate, qualification);
      if (result === null) return;
      if (reconciling && request.command.kind === "workspace.cancel" &&
        (result as { quiescence?: unknown }).quiescence !== "proved") return;
      if (qualification) {
        const applied = qualification.applied();
        if (!applied || !qualification.scopeEmpty()) throw offlineWorkspaceUnavailable();
        outcome = { result: { ...result, isolationApplied: applied } };
      } else outcome = { result };
      phase = "completed";
    } catch (error) {
      const confirmedRefusal = isSupervisorError(error) &&
        error.details?.reason === "publication_refused";
      const unconfirmed = error instanceof WorkspaceGitEffectUnconfirmed || !isSupervisorError(error);
      if (!confirmedRefusal && (reconciling ||
        (unconfirmed && !(error instanceof UnprovenWorkspaceRemoval) &&
          request.command.kind !== "workspace.run" && retainsReconciliationOwner(row, effect)))) {
        logger.warn(
          {
            commandId: row.commandId,
            runId: row.runId,
            kind: row.kind,
            errorType: error instanceof Error ? error.name : typeof error,
            code:
              error instanceof Error &&
              "code" in error &&
              typeof error.code === "string"
                ? error.code
                : undefined,
          },
          "workspace operation awaiting same-command reconciliation",
        );

        return;
      }
      const processReceipt = state.getReceipt(row.commandId)?.body as
        { workspaceProcessRetired?: unknown } | undefined;
      const workloadStopped = request.command.kind === "workspace.run" &&
        processReceipt?.workspaceProcessRetired === true;
      const noStart = qualification?.provedNoStart();
      if ((!qualification || qualification.hasTerminalProof()) &&
        (noStart || isSupervisorError(error) || workloadStopped)) {
        const failure = isSupervisorError(error)
          ? error
          : noStart
            ? offlineWorkspaceUnavailable()
            : new SupervisorError(
                "EXECUTOR_UNAVAILABLE",
                "The workload ended, but its output could not be recorded",
                { cause: error, details: { reason: "required_output_incomplete" } },
              );
        const reason = failure.details?.reason;
        outcome = {
          refusal: refusal(
            failure.code,
            typeof reason === "string" ? reason : "workspace_rejected",
            "Workspace preparation was refused",
          ),
        };
        phase = "rejected";
      } else {
        outcome = { condition: "effect_unconfirmed" };
        phase = "indeterminate";
      }
      logger.warn(
        {
          commandId: row.commandId,
          runId: row.runId,
          phase,
          errorType: error instanceof Error ? error.name : typeof error,
        },
        "workspace-preparation-unsettled",
      );
    }
    const completedAt = new Date().toISOString();
    const outcomeSha256 = workspaceEvidenceDigest(outcome);
    const identity = {
      commandId: row.commandId,
      requestSha256: workspaceCommandRequestDigest(request, binding),
      phase,
      outcomeSha256,
    };
    let payload: WorkspaceTerminalPayload;
    const retained =
      binding.operationId === WORKSPACE_PUBLISH_OPERATION ||
      binding.operationId === WORKSPACE_SYNC_OPERATION ||
      binding.operationId === WORKSPACE_PRESERVE_OPERATION ||
      binding.operationId === WORKSPACE_RELEASE_OPERATION;
    if (
      binding.operationId === WORKSPACE_INTEGRITY_VERIFY_OPERATION &&
      request.owner.kind === "retained"
    ) {
      payload = { ...identity, ...binding, owner: request.owner };
    } else if (retained && request.owner.kind === "workspaceOperation") {
      payload = { ...identity, ...binding, owner: request.owner };
    } else if (!retained && request.owner.kind === "assignment") {
      payload = { ...identity, ...binding, owner: request.owner };
    } else {
      throw new SupervisorError("ACP_PROTOCOL", "Workspace command owner and target disagree");
    }
    const checkpoint =
      request.command.kind === "workspace.checkpoint" ||
      request.command.kind === "workspace.restore"
        ? (state.getReceipt(row.commandId)?.body as
            { checkpointCommit?: string } | undefined)
        : undefined;
    const processEvidence =
      request.command.kind === "workspace.run"
        ? (state.getReceipt(row.commandId)?.body as
            | { workspaceProcess?: unknown; workspaceProcessRetired?: unknown }
            | undefined)
        : undefined;
    const removalEvidence =
      request.command.kind === "workspace.release"
        ? (state.getReceipt(row.commandId)?.body as
            | { removalProof?: string }
            | undefined)
        : undefined;
    const projectBindingDigest = request.command.kind === "workspace.prepare"
      ? (row.body as { projectBindingDigest?: string }).projectBindingDigest
      : undefined;
    const retirement = qualification?.terminalRetirement();
    const applied = phase === "completed" ? qualification?.applied() : undefined;
    const application = applied && qualification ? {
      executionId: qualification.reservation.executionId,
      requestDigest: qualification.reservation.requestDigest,
      capabilityDigest: qualification.reservation.capabilityDigest,
      policyDigest: qualification.reservation.policyDigest,
      appliedDigest: workspaceEvidenceDigest(applied),
    } : undefined;
    persistTerminal(
      {
        ...row,
        phase: phase === "completed" ? "completed" : "rejected",
        body: {
          ...outcome,
          sourceDigest: effect.sourceDigest,
          ...(projectBindingDigest && { projectBindingDigest }),
          ...(checkpoint?.checkpointCommit
            ? { checkpointCommit: checkpoint.checkpointCommit }
            : {}),
          ...(removalEvidence?.removalProof
            ? { removalProof: removalEvidence.removalProof }
            : {}),
          ...("recovery" in request.payload &&
          request.payload.recovery?.action === "gate_chat_baseline"
            ? { gateChatPauseId: request.payload.recovery.claimId }
            : {}),
          ...(reconciling ? { priorWorkspaceReceipt: row } : {}),
          workspacePhase: phase,
          outcomeSha256,
          workspaceTarget: binding.target,
          ...(request.owner.kind === "workspaceOperation" ? { workspaceOwner: request.owner } : {}),
          ...(request.owner.kind === "retained" ? { integrityRetainedOwner: request.owner } : {}),
          ...("quiescenceId" in request.payload ? { archiveQuiescenceId: request.payload.quiescenceId } : {}),
          ...("dispositionId" in request.payload ? { archiveDispositionId: request.payload.dispositionId } : {}),
          ...(processEvidence
            ? {
                workspaceProcess: processEvidence.workspaceProcess,
                workspaceProcessRetired: qualification?.scopeEmpty() || processEvidence.workspaceProcessRetired,
              }
            : {}),
        },
      },
      payload,
      completedAt,
      application,
      retirement,
      phase === "completed" ? qualification?.outputEvents : undefined,
    );
    if (
      request.command.kind === "workspace.release" &&
      phase === "completed" &&
      request.owner.kind === "workspaceOperation"
    ) {
      const releasedHandle = request.owner.workspaceHandle;
      await args.onWorkspaceReleased
        ?.({
          runId: row.runId,
          workspaceId: releasedHandle,
          generation: request.owner.workspaceGeneration,
        })
        .catch((error) => {
          logger.warn(
            {
              workspaceHandle: releasedHandle,
              err: error instanceof Error ? error.message : String(error),
            },
            "failed to release workspace views after workspace release",
          );
        });
      void state.operationalIntegrity
        .reclaimReleasedWorkspaceSnapshots(releasedHandle)
        .catch((error) => {
          logger.warn(
            {
              workspaceHandle: releasedHandle,
              err: error instanceof Error ? error.message : String(error),
            },
            "failed to reclaim operational integrity snapshots after workspace release",
          );
        });
    }
    if (request.owner.kind === "workspaceOperation")
      logger.info({
        commandId: row.commandId,
        runId: row.runId,
        workspaceHandle: request.owner.workspaceHandle,
        generation: request.owner.workspaceGeneration,
        claimId: request.owner.claimId,
        fence: request.owner.fence,
        receiptKind: binding.operationId,
        ...("disposition" in request.payload && { disposition: request.payload.disposition }),
        ...("dispositionId" in request.payload && { dispositionId: request.payload.dispositionId }),
        phase,
        outcomeSha256,
        ...("expected" in request.payload && phase === "completed"
          ? { verifiedHead: request.payload.expected.head, targetRef: request.payload.expected.targetRef }
          : {}),
      }, "retained-workspace-operation-settled");
  }

  function admit(reply: FastifyReply, effect: WorkspaceEffect): FastifyReply {
    const { request, binding, sourceDigest } = effect;
    if (request.owner.hostKey !== state.hostKey)
      return reply
        .status(409)
        .send(
          refusal(
            "EXECUTOR_UNAVAILABLE",
            "host_identity_mismatch",
            "Workspace preparation belongs to another host",
          ),
        );
    const { command, owner } = request;
    const requestDigest = workspaceCommandRequestDigest(request, binding);
    const existing = state.getReceipt(command.id);
    const historical = existing?.body as {
      workspacePhase?: string;
      sourceDigest?: string | null;
      projectBindingDigest?: string;
    } | undefined;
    const reconcile = existing && isUnconfirmedWorkspaceReceipt(existing) &&
      retainsReconciliationOwner(existing, effect);
    if (
      existing &&
      (existing.requestSchema !== WORKSPACE_COMMAND_SCHEMA ||
        existing.requestDigest !== requestDigest)
    )
      return reply
        .status(409)
        .send(
          refusal(
            "CONFLICT",
            "command_digest_mismatch",
            "Command ID already binds a different workspace request",
          ),
        );
    const accept = () =>
      reply
        .header("location", `/v1/commands/${command.id}`)
        .status(202)
        .send(acceptance(command.id));
    if (existing) reply.header(REPLAYED_HEADER, "true");
    if (effect.preparationStop && existing?.phase === "accepted") {
      assertCurrent(existing);
      state.recordWorkspacePreparationStop(command.id, requestDigest);
      logger.info({ commandId: command.id, runId: existing.runId, assignmentId: existing.assignmentId,
        active: inflight.has(command.id) }, "workspace preparation Stop retained");
    }
    if (
      existing &&
      request.command.kind === "workspace.run" &&
      !inflight.has(command.id) &&
      (existing.phase === "accepted" || isUnconfirmedWorkspaceReceipt(existing)) &&
      state.isolation.getCommand(command.id)?.phase === "retired"
    ) {
      state.recoverIsolatedWorkspaceCommand(command.id);
      return accept();
    }
    if (existing && (
      (existing.phase !== "accepted" && !reconcile) ||
      inflight.has(command.id) ||
      (request.command.kind === "workspace.run" && state.isolation.getCommand(command.id))
    ))
      return accept();

    if (
      existing &&
      !effect.preparationStop &&
      (!reconcile || historical?.sourceDigest !== undefined) &&
      (historical?.sourceDigest !== sourceDigest ||
        (historical?.projectBindingDigest !== undefined &&
          historical.projectBindingDigest !== effect.projectBindingDigest))
    )
      return reply
        .status(409)
        .send(
          refusal(
            "PRECONDITION",
            "source_ref_unapproved",
            "Workspace source approval changed since acceptance",
          ),
        );
    if (!existing && owner.kind === "assignment" && binding.operationId === WORKSPACE_RUN_OPERATION) {
      const workspace = state.getWorkspace(binding.target.handle);
      if (workspace?.runId === owner.runId &&
        state.isolation.hasWorkspaceHold(workspaceIsolationKey(workspace.realPath)))
        return reply.status(409).send(
          refusal("CONFLICT", "workspace_in_use", "An isolated scope still owns the workspace"),
        );
    }
    let qualification: PreparedOfflineWorkspaceCommand | undefined;
    if (
      !existing && request.command.kind === "workspace.run" &&
      binding.operationId === WORKSPACE_RUN_OPERATION &&
      "isolationIntent" in request.payload
    ) {
      const workload = parseWorkspaceWorkloadControlRequest(request, binding.target.handle);
      try {
        qualification = prepareOfflineWorkspaceCommand({
          request: workload,
          handle: binding.target.handle,
          requestDigest,
          state,
          driver: args.offlineWorkspaceCommand,
          readCurrentCapability: args.readCurrentIsolationCapability ?? (() => undefined),
        });
      } catch (error) {
        if (!isSupervisorError(error)) throw error;
        return reply.status(409).send(refusal(error.code, "isolation_unavailable", error.message));
      }
    }
    let provenance: { runId: string; assignmentId: string; assignmentEpoch: number };
    if (owner.kind === "assignment") {
      const { hostKey, runId, assignmentId, assignmentEpoch }: CommandFence = owner;
      applyFence({ state, fence: { hostKey, runId, assignmentId, assignmentEpoch }, logger });
      provenance = owner;
    } else if (owner.kind === "retained") {
      const workspace = state.getWorkspace(owner.workspaceHandle);
      const fence = workspace && state.getFence(workspace.runId);
      if (!workspace || !fence || workspace.runId !== owner.runId)
        return reply
          .status(409)
          .send(
            refusal(
              "FENCED",
              "stale_workspace_generation",
              "Retained integrity ownership is unavailable",
            ),
          );
      if (owner.releasedEpoch < fence.epoch)
        return reply
          .status(409)
          .send(
            refusal(
              "FENCED",
              "assignment_fenced",
              "Retained integrity epoch is below the host high-water epoch",
            ),
          );
      const execution = state.getWorkspaceExecutionState(owner.workspaceHandle);
      if (
        owner.releasedEpoch !== fence.epoch ||
        owner.releasedAssignmentId !== fence.assignmentId ||
        !execution ||
        owner.fence < execution.publicationFence ||
        (existing &&
          (existing.runId !== workspace.runId ||
            existing.assignmentId !== fence.assignmentId ||
            existing.epoch !== fence.epoch))
      )
        return reply
          .status(409)
          .send(
            refusal(
              "FENCED",
              "stale_workspace_generation",
              "Retained integrity assignment provenance disagrees with host state",
            ),
          );
      provenance = {
        runId: workspace.runId,
        assignmentId: fence.assignmentId,
        assignmentEpoch: fence.epoch,
      };
    } else {
      const workspace = state.getWorkspace(owner.workspaceHandle);
      const fence = workspace && state.getFence(workspace.runId);
      if (!workspace || !fence || (existing && (
        existing.runId !== workspace.runId || existing.assignmentId !== fence.assignmentId || existing.epoch !== fence.epoch
      )))
        return reply.status(409).send(refusal("FENCED", "stale_workspace_generation", "Retained workspace ownership is unavailable"));
      provenance = { runId: workspace.runId, assignmentId: fence.assignmentId, assignmentEpoch: fence.epoch };
    }
    const row: CommandReceiptRow = existing ?? {
      commandId: command.id,
      runId: provenance.runId,
      kind: command.kind,
      assignmentId: provenance.assignmentId,
      epoch: provenance.assignmentEpoch,
      hostSessionId: null,
      hostKey: owner.hostKey,
      requestVersion: 1,
      requestSchema: WORKSPACE_COMMAND_SCHEMA,
      requestDigest,
      eventId: null,
      phase: "accepted",
      httpStatus: 202,
      body: {
        sourceDigest,
        ...(effect.projectBindingDigest && { projectBindingDigest: effect.projectBindingDigest }),
        ...(effect.preparationStop && { preparationStopped: true }),
        ...(command.kind === "workspace.materialize" && { inputStagingId: randomUUID() }),
        workspaceTarget: binding.target,
        ...(owner.kind === "workspaceOperation" ? { workspaceOwner: owner } : {}),
        ...(owner.kind === "retained" ? { integrityRetainedOwner: owner } : {}),
        ...("dispositionId" in request.payload ? { archiveDispositionId: request.payload.dispositionId } : {}),
      },
      receivedAt: new Date().toISOString(),
      completedAt: null,
    };
    if (!existing)
      state.putReceipt(row, {
        kind:
          effect.preparationStop ||
          command.kind === "workspace.cancel" ||
          command.kind === "workspace.release"
            ? "teardown"
            : command.kind === "workspace.integrity.verify"
              ? "resolve"
              : "new_work",
      }, qualification?.reservation);

    const execution = finish(
      row,
      existing &&
        request.command.kind === "workspace.run" &&
        binding.operationId === WORKSPACE_RUN_OPERATION
        ? {
            ...effect,
            async run() {
              const result = await recoverWorkspaceWorkload(existing, binding.target.generation, state.isolation);

              return reconcile && result?.quiescence !== "proved" ? null : result;
            },
          }
        : effect,
      qualification,
    )
      .catch((error: unknown) => {
        qualification?.holdIfUnretired();
        state.reportRuntimeStorageFailure(error);
        logger.error(
          {
            commandId: row.commandId,
            runId: row.runId,
            errorType: error instanceof Error ? error.name : typeof error,
          },
          "workspace-preparation-terminal-write-failed",
        );
      })
      .finally(() => inflight.delete(command.id));
    inflight.set(command.id, execution);

    return accept();
  }

  type StatusRequest = { Params: { id: string }; Querystring: unknown };
  async function readWorkspaceStatus(id: string, query: unknown) {
    const handle = workspaceHandle.safeParse(id);
    const parsed = workspaceQuery.safeParse(query);
    if (!handle.success || !parsed.success)
      throw new SupervisorError("PRECONDITION", "Workspace handle and generation are required", {
        details: { reason: "invalid_request" },
      });

    return inspectWorkspace(state, handle.data, parsed.data.generation);
  }

  const missingWorkspace = refusal("NOT_FOUND", "resource_not_found", "Workspace is unavailable");

  app.get<StatusRequest>("/v1/workspaces/:id", async (req, reply) => {
    const result = await readWorkspaceStatus(req.params.id, req.query);

    return result?.workspace ?? reply.status(404).send(missingWorkspace);
  });
  app.get<StatusRequest>("/v1/workspaces/:id/status", async (req, reply) => {
    const result = await readWorkspaceStatus(req.params.id, req.query);

    return result ?? reply.status(404).send(missingWorkspace);
  });
  app.get<StatusRequest>("/v1/workspaces/:id/diff", async (req, reply) => {
    const handle = workspaceHandle.safeParse(req.params.id);
    const parsed = diffQuery.safeParse(req.query);
    if (!handle.success || !parsed.success)
      throw new SupervisorError("PRECONDITION", "Workspace diff requires a handle, generation and exact commit IDs", {
        details: { reason: "invalid_request" },
      });
    const result = await sealWorkspaceDiff({ state, objects, events }, { ...parsed.data, handle: handle.data });

    return result ?? reply.status(404).send(missingWorkspace);
  });
  app.get<StatusRequest>(
    "/v1/workspaces/:id/change-summary",
    async (req, reply) => {
      const handle = workspaceHandle.safeParse(req.params.id);
      const parsed = summaryQuery.safeParse(req.query);
      if (!handle.success || !parsed.success)
        return reply
          .status(400)
          .send(
            refusal(
              "PRECONDITION",
              "invalid_request",
              "Invalid workspace summary range",
            ),
          );
      const result = await readWorkspaceChangeSummary(state, {
        ...parsed.data,
        handle: handle.data,
      });
      return result ?? reply.status(404).send(missingWorkspace);
    },
  );
  app.get<StatusRequest>("/v1/workspaces/:id/review-fingerprint", async (req, reply) => {
    const handle = workspaceHandle.safeParse(req.params.id);
    const parsed = reviewFingerprintQuery.safeParse(req.query);
    if (!handle.success || !parsed.success)
      return reply.status(400).send(refusal("PRECONDITION", "invalid_request", "Review fingerprint requires a handle, generation and pinned base"));
    const result = await readWorkspaceReviewFingerprint(state, { ...parsed.data, handle: handle.data });

    return result ?? reply.status(404).send(missingWorkspace);
  });
  app.post<StatusRequest>("/v1/workspaces/:id/attachment-captures", async (req, reply) => {
    const handle = workspaceHandle.safeParse(req.params.id);
    const parsed = workspaceAttachmentCaptureSchema.safeParse(req.body);
    if (!handle.success || !parsed.success)
      return reply.status(400).send(refusal("PRECONDITION", "invalid_request", "Invalid workspace capture selector"));

    const input = parsed.data;
    const digest = workspaceEvidenceDigest({ handle: handle.data, ...workspaceCaptureIdentity(input) });
    const active = captures.get(input.commandId);
    const replayed = Boolean(active || state.getReceipt(input.commandId));
    if (active && active.digest !== digest)
      return reply.status(409).send(refusal("CONFLICT", "command_digest_mismatch", "Capture command already binds a different request"));
    const work = active?.work ?? sealWorkspaceAttachmentCapture({ state, objects, events }, handle.data, input)
      .finally(() => captures.delete(input.commandId));
    if (!active) captures.set(input.commandId, { digest, work });

    try {
      const receipt = await work;
      if (replayed) reply.header(REPLAYED_HEADER, "true");
      logger.info({ commandId: input.commandId, side: input.payload.side, generation: receipt.generation,
        replayed }, "workspace-attachment-capture-sealed");
      return receipt;
    } catch (error) {
      if (!isSupervisorError(error)) throw error;
      const reason = String(error.details?.reason ?? "capture_unavailable");
      const status = reason === "resource_unavailable" ? 404 : reason === "workspace_released" ? 410 : 409;
      logger.warn({ commandId: input.commandId, side: input.payload.side, reason }, "workspace-attachment-capture-refused");
      const receipt = state.getReceipt(input.commandId);
      const problem = refusal(error.code, reason, error.message);
      if (input.retained && receipt?.kind === "workspace.attachment-capture" &&
          receipt.phase === "rejected" && receipt.requestDigest === digest)
        return reply.status(status).send({ ...problem, details: {
          reason, rejectedCaptureId: input.commandId, rejectedCaptureDigest: digest,
        } });
      return reply.status(status).send(problem);
    }
  });

  app.post<StatusRequest>("/v1/workspaces/:id/output-verifications", async (req, reply) => {
    const handle = workspaceHandle.safeParse(req.params.id);
    const input = readWorkspaceOutputVerificationRequest(req.body);
    if (!handle.success || !input) {
      return reply
        .status(400)
        .send(
          refusal(
            "PRECONDITION",
            "invalid_request",
            "Invalid workspace output verification request",
          ),
        );
    }

    const digest = workspaceOutputVerificationRequestDigest(handle.data, input);
    const active = verifications.get(input.commandId);
    const alreadyCompleted = state.getReceipt(input.commandId)?.phase === "completed";
    if (active && active.digest !== digest) {
      return reply
        .status(409)
        .send(
          refusal(
            "CONFLICT",
            "command_digest_mismatch",
            "Output verification command already binds a different request",
          ),
        );
    }
    const work =
      active?.work ??
      verifyWorkspaceOutputs(
        { state, objects, events, logger },
        handle.data,
        input,
      ).finally(() => verifications.delete(input.commandId));
    if (!active) verifications.set(input.commandId, { digest, work });

    try {
      const result = await work;
      const replayed = result.replayed || Boolean(active) || alreadyCompleted;
      if (replayed) reply.header(REPLAYED_HEADER, "true");
      return reply.status(200).send(replayed ? { ...result, replayed: true } : result);
    } catch (error) {
      if (!isSupervisorError(error)) throw error;
      const reason = String(error.details?.reason ?? "invalid_request");
      const status =
        error.code === "EXECUTOR_UNAVAILABLE"
          ? 503
          : reason === "workspace_released"
            ? 404
            : reason === "invalid_request"
              ? 400
              : 409;
      logger.warn(
        { commandId: input.commandId, runId: input.runId, reason, status },
        "supervisor.output_verification.refused",
      );
      return reply.status(status).send(refusal(error.code, reason, error.message));
    }
  });

  app.get<StatusRequest>(
    "/v1/workspaces/:id/repository-files",
    async (req, reply) => {
      const handle = workspaceHandle.safeParse(req.params.id);
      const parsed = reviewFingerprintQuery.safeParse(req.query);

      if (!handle.success || !parsed.success)
        return reply
          .status(400)
          .send(
            refusal(
              "PRECONDITION",
              "invalid_request",
              "Invalid workspace repository selector",
            ),
          );

      const result = await readOwnedWorkspaceRepositoryFiles(
        state,
        handle.data,
        parsed.data,
      );

      return result ?? reply.status(404).send(missingWorkspace);
    },
  );
  app.get<StatusRequest>("/v1/workspaces/:id/media-object", async (req, reply) => {
    const handle = workspaceHandle.safeParse(req.params.id);
    const parsed = workspaceFileMediaQuery.safeParse(req.query);
    if (!handle.success || !parsed.success)
      return reply.status(400).send(refusal("PRECONDITION", "invalid_request", "Invalid workspace media selector"));
    try {
      const sealed = await sealWorkspaceFilePreview({ state, objects, events }, handle.data, parsed.data);
      return sealed ?? reply.status(410).send(refusal("PRECONDITION", "workspace_released", "Workspace is no longer retained"));
    } catch (error) {
      return refuseWorkspaceMedia(reply, error);
    }
  });
  app.get<StatusRequest>(
    "/v1/workspaces/:id/file-content",
    async (req, reply) => {
      const handle = workspaceHandle.safeParse(req.params.id);
      const parsed = workspaceFileMediaQuery.safeParse(req.query);
      if (!handle.success || !parsed.success)
        return reply.status(400).send(refusal("PRECONDITION", "invalid_request", "Invalid workspace media selector"));
      try {
        const bytes = await readOwnedWorkspaceFileBytes(state, handle.data, parsed.data);
        if (!bytes)
          return reply.status(410).send(refusal("PRECONDITION", "workspace_released", "Workspace is no longer retained"));
        const digest = createHash("sha256").update(bytes).digest("hex");
        return reply.type("application/octet-stream")
          .header("Cache-Control", "private, no-store")
          .header("Content-Digest", objectDigest(digest))
          .header("Repr-Digest", objectDigest(digest))
          .header("ETag", objectEtag(1, digest))
          .send(bytes);
      } catch (error) {
        return refuseWorkspaceMedia(reply, error);
      }
    },
  );
  app.get<StatusRequest>(
    "/v1/workspaces/:id/change-preview",
    async (req, reply) => {
      const handle = workspaceHandle.safeParse(req.params.id);
      const parsed = changePreviewQuery.safeParse(req.query);

      if (!handle.success || !parsed.success)
        return reply
          .status(400)
          .send(
            refusal(
              "PRECONDITION",
              "invalid_request",
              "Invalid workspace preview selector",
            ),
          );
      try {
        const result = await readOwnedWorkspaceChangePreview(
          state,
          handle.data,
          parsed.data,
        );

        return (
          result ??
          reply
            .status(410)
            .send(
              refusal(
                "PRECONDITION",
                "workspace_released",
                "Workspace is no longer retained",
              ),
            )
        );
      } catch (error) {
        if (!isSupervisorError(error)) throw error;
        const reason = error.details?.reason;
        const statuses: Record<string, number> = {
          invalid_request: 400,
          resource_unavailable: 404,
          workspace_released: 410,
          changed_file_deleted: 410,
          unsupported_representation: 415,
          stale_source: 409,
          stale_workspace_generation: 409,
          change_inventory_too_large: 409,
        };

        if (typeof reason !== "string" || !Object.hasOwn(statuses, reason))
          throw error;

        return reply
          .status(statuses[reason])
          .send(
            refusal(error.code, reason, "Workspace preview is unavailable"),
          );
      }
    },
  );
  app.get<StatusRequest>("/v1/workspaces/:id/publication-target", async (req, reply) => {
    const handle = workspaceHandle.safeParse(req.params.id);
    const parsed = publicationTargetQuery.safeParse(req.query);
    if (!handle.success || !parsed.success)
      return reply.status(400).send(refusal("PRECONDITION", "invalid_request", "Publication target requires a handle, generation, repository and branch"));
    const { generation, remoteId, targetRef } = parsed.data;
    const owned = loadPreparedWorkspace(state, handle.data, generation);
    if (!owned) return reply.status(404).send(missingWorkspace);
    const source = sources.get(remoteId);
    if (owned.mode !== "ownWorktree" || owned.workspace.projectSlug !== remoteId || !source)
      return reply.status(409).send(refusal("PRECONDITION", "source_ref_unapproved", "The workspace has no approved publication source"));

      const revision = sources.revision?.(remoteId);
      const result = await readOwnedPublicationTarget({
        state,
        runtimeRoot,
        source,
        handle: handle.data,
        generation,
        remoteId,
        targetRef,
      });
      if (
        sources.get(remoteId) !== source ||
        sources.revision?.(remoteId) !== revision
      )
        return reply
          .status(409)
          .send(
            refusal(
              "PRECONDITION",
              "source_ref_unapproved",
              "The publication binding changed",
            ),
          );
      logger.debug(
        { generation, remoteId, targetPresent: result.priorTarget !== null },
        "workspace publication target verified",
      );
      return result;
    },
  );
  app.get<StatusRequest>(
    "/v1/workspaces/:id/pull-request",
    async (req, reply) => {
      const handle = workspaceHandle.safeParse(req.params.id);
      const parsed = pullRequestQuery.safeParse(req.query);
      if (!handle.success || !parsed.success)
        return reply
          .status(400)
          .send(
            refusal(
              "PRECONDITION",
              "invalid_request",
              "PR read requires the recorded repository, number and base",
            ),
          );
      const { generation, remoteId } = parsed.data;
      const owned = loadPreparedWorkspace(state, handle.data, generation);
      if (!owned) return reply.status(404).send(missingWorkspace);
      const source = sources.get(remoteId);
      if (
        !source ||
        owned.mode !== "ownWorktree" ||
        owned.workspace.projectSlug !== remoteId
      )
        return reply
          .status(409)
          .send(
            refusal(
              "PRECONDITION",
              "source_ref_unapproved",
              "The workspace has no approved PR repository",
            ),
          );

      const revision = sources.revision?.(remoteId);
      const result = await readOwnedWorkspacePullRequest(
        {
          state,
          runtimeRoot,
          source,
          handle: handle.data,
          generation,
          remoteId,
        },
        parsed.data,
        logger,
      );
      if (
        sources.get(remoteId) !== source ||
        sources.revision?.(remoteId) !== revision
      )
        return reply
          .status(409)
          .send(
            refusal(
              "PRECONDITION",
              "source_ref_unapproved",
              "The PR binding changed",
            ),
          );
      return result;
    },
  );
  app.get<StatusRequest>("/v1/workspaces/:id/log", async (req, reply) => {
    const handle = workspaceHandle.safeParse(req.params.id);
    const parsed = logQuery.safeParse(req.query);
    if (!handle.success || !parsed.success)
      return reply.status(400).send(refusal("PRECONDITION", "invalid_request", "Git log requires a handle, generation and valid page options"));
    const result = await sealWorkspaceLog({ state, objects, events }, { ...parsed.data, handle: handle.data });

    return result ?? reply.status(404).send(missingWorkspace);
  });

  for (const route of ["/v1/workspaces/prepare", "/v1/workspaces/prepare/stop"])
  app.post(route, async (req, reply) => {
    if (
      req.body &&
      typeof req.body === "object" &&
      "workspaceProtocol" in req.body &&
      req.body.workspaceProtocol !== 1
    )
      return reply
        .status(503)
        .send(
          refusal(
            "EXECUTOR_UNAVAILABLE",
            "workspace_protocol_unsupported",
            "Workspace protocol 1 is required",
          ),
        );
    const parsed = requestSchema.safeParse(req.body);
    if (!parsed.success)
      return reply
        .status(400)
        .send(
          refusal(
            "PRECONDITION",
            "invalid_request",
            "Invalid workspace preparation request",
          ),
        );
    const request = parsed.data;
    const source = getSource(sources, directories, request);
    const repositoryId = request.payload.mode === "ownWorktree" || request.payload.mode === "readOnlyCheckout"
      ? request.payload.repositoryId : undefined;
    const projectBinding = repositoryId === undefined ? undefined : state.getActiveProjectBinding(repositoryId);
    const projectBindingDigest = repositoryId && projectBinding && projectBinding.locator === source
      ? workspaceProjectBindingDigest(repositoryId, projectBinding) : undefined;
    return admit(reply, {
      request,
      binding: {
        operationId: WORKSPACE_PREPARE_OPERATION,
        target: WORKSPACE_PREPARE_TARGET,
      },
      sourceDigest: source === null ? null : workspaceEvidenceDigest(source),
      ...(projectBindingDigest && { projectBindingDigest }),
      ...(route.endsWith("/stop") && { preparationStop: true as const }),
      run: (assertOwner, assertMayCreate) =>
        prepareOwnedWorkspace({
          assertMayCreate,
          request,
          source,
          state,
          registry,
          runtimeRoot,
          assertOwner,
          logger,
        }),
    });
  });

  for (const route of ["/v1/workspaces/:id/materialization", "/v1/workspaces/:id/materialization/stop"])
  app.post<{ Params: { id: string } }>(
    route,
    async (req, reply) => {
      const parsed = materializeSchema.safeParse(req.body);
      const handle = workspaceHandle.safeParse(req.params.id);
      if (!parsed.success || !handle.success)
        return reply
          .status(400)
          .send(
            refusal(
              "PRECONDITION",
              "invalid_request",
              "Invalid workspace input request",
            ),
          );
      const request = parsed.data;
      return admit(reply, {
        request,
        binding: {
          operationId: WORKSPACE_MATERIALIZE_OPERATION,
          target: {
            kind: "workspace",
            handle: handle.data,
            generation: request.payload.generation,
          },
        },
        sourceDigest: null,
        ...(route.endsWith("/stop") && { preparationStop: true as const }),
        run: (_assertOwner, assertMayCreate) =>
          materializeWorkspaceInputs({
            handle: handle.data,
            request,
            state,
            objects,
            runtimeRoot,
            sources,
            assertOwner: assertMayCreate,
          }),
      });
    },
  );

  app.post<{ Params: { id: string } }>(
    "/v1/workspaces/:id/commands",
    async (req, reply) => {
      const handle = workspaceHandle.safeParse(req.params.id);
      let request: ReturnType<typeof parseWorkspaceWorkloadControlRequest> | undefined;
      try {
        if (handle.success) {
          const payload = (req.body as { payload?: unknown } | null)?.payload;
          if (payload && typeof payload === "object" && Object.hasOwn(payload, "isolationIntent"))
            request = parseWorkspaceWorkloadControlRequest(req.body, handle.data);
          else request = workloadSchema.parse(req.body);
        }
      } catch {
        return reply.status(400).send(
          refusal("PRECONDITION", "invalid_request", "Invalid workspace workload request"),
        );
      }
      if (!request || !handle.success)
        return reply
          .status(400)
          .send(
            refusal(
              "PRECONDITION",
              "invalid_request",
              "Invalid workspace workload request",
            ),
          );

      if (request.owner.hostKey === state.hostKey && !state.getReceipt(request.command.id) && state.isWorkspaceWorkloadCancelled({
        ...request.owner,
        commandId: request.command.id,
        handle: handle.data,
        generation: request.payload.generation,
      })) return reply.status(409).send(refusal("CONFLICT", "workspace_workload_cancelled", "The retained cancellation forbids admitting this workload"));

      return admit(reply, {
        request,
        binding: {
          operationId: WORKSPACE_RUN_OPERATION,
          target: {
            kind: "workspace",
            handle: handle.data,
            generation: request.payload.generation,
          },
        },
        sourceDigest: null,
        async run(assertOwner, _assertMayCreate, qualification) {
          const controller = new AbortController();
          workloads.set(request.command.id, controller);
          try {
            return await runWorkspaceWorkload({
              request,
              handle: handle.data,
              state,
              events,
              objects,
              runtimeRoot,
              signal: controller.signal,
              ...(qualification && {
                qualifiedCommand: qualification.command,
                hasVerifiedScopeRetirement: qualification.scopeEmpty,
                recordQualifiedOutput: qualification.recordOutput,
              }),
              assertOwner,
              logger,
            });
          } finally {
            workloads.delete(request.command.id);
          }
        },
      });
    },
  );

  app.post<{ Params: { id: string; commandId: string } }>(
    "/v1/workspaces/:id/commands/:commandId/cancel",
    async (req, reply) => {
      const parsed = cancelSchema.safeParse(req.body);
      const handle = workspaceHandle.safeParse(req.params.id);
      const targetId = z.string().uuid().safeParse(req.params.commandId);
      if (
        !parsed.success ||
        !handle.success ||
        !targetId.success ||
        parsed.data.command.id === targetId.data
      )
        return reply
          .status(400)
          .send(
            refusal(
              "PRECONDITION",
              "invalid_request",
              "Invalid workload cancellation",
            ),
          );
      const request = parsed.data;
      const original = state.getReceipt(targetId.data);
      const originalTarget = (
        original?.body as { workspaceTarget?: unknown } | undefined
      )?.workspaceTarget;
      const workspace = state.getWorkspace(handle.data);
      const matchingOriginal = original &&
        original.kind === "workspace.run" &&
        original.runId === request.owner.runId &&
        original.assignmentId === request.owner.assignmentId &&
        original.epoch === request.owner.assignmentEpoch &&
        isWorkspaceGenerationTarget(originalTarget) &&
        originalTarget.handle === handle.data &&
        originalTarget.generation === request.payload.generation;
      const pendingTarget = !original && workspace?.runId === request.owner.runId &&
        workspace.releasedAt === null &&
        state.getWorkspaceExecutionState(handle.data)?.generation === request.payload.generation;
      if (!state.getReceipt(request.command.id) && !matchingOriginal && !pendingTarget)
        return reply
          .status(409)
          .send(
            refusal(
              "FENCED",
              "stale_workspace_generation",
              "The cancellation owner differs from the retained workload",
            ),
          );

      return admit(reply, {
        request,
        binding: {
          operationId: WORKSPACE_CANCEL_OPERATION,
          target: {
            kind: "cancelWorkload",
            handle: handle.data,
            generation: request.payload.generation,
            commandId: targetId.data,
          },
        },
        sourceDigest: null,
        async run(assertOwner) {
          assertOwner();
          const targetCommandId = targetId.data;
          if (!original) {
            if (!state.isWorkspaceWorkloadCancelled({
              ...request.owner,
              commandId: targetCommandId,
              handle: handle.data,
              generation: request.payload.generation,
            })) throw new SupervisorError("FENCED", "Cancellation no longer owns the missing workload", {
              details: { reason: "stale_workspace_generation" },
            });

            return { targetCommandId, quiescence: "proved", objects: [] };
          }
          if (!matchingOriginal)
            throw new SupervisorError("FENCED", "Cancellation no longer owns its workload", {
              details: { reason: "stale_workspace_generation" },
            });
          workloads.get(targetCommandId)?.abort();
          await inflight.get(targetCommandId);
          const receipt = state.getReceipt(targetCommandId);
          if (
            receipt &&
            (receipt.phase === "accepted" || isUnconfirmedWorkspaceReceipt(receipt)) &&
            state.isolation.getCommand(targetCommandId)?.phase === "retired"
          ) {
            state.recoverIsolatedWorkspaceCommand(targetCommandId);
            return {
              targetCommandId,
              quiescence: "proved",
              objects: [],
            };
          }
          const completed = receipt?.phase === "completed"
            ? (receipt.body as { result?: WorkspaceWorkloadResult }).result : undefined;
          const retained =
            completed?.quiescence === "proved" && !state.isolation.hasCommandHold(targetCommandId)
              ? completed
              : receipt
                ? await recoverWorkspaceWorkload(
                    receipt,
                    request.payload.generation,
                    state.isolation,
                  )
                : undefined;
          if (receipt && retained)
            settleStoppedWorkload(receipt, request.owner, retained);

          return {
            targetCommandId,
            quiescence: retained?.quiescence ?? "uncertain",
            objects: retained?.objects ?? [],
          };
        },
      });
    },
  );

  app.post<{ Params: { id: string } }>("/v1/workspaces/:id/checkpoint", async (req, reply) => {
    const parsed = checkpointSchema.safeParse(req.body);
    const handle = workspaceHandle.safeParse(req.params.id);
    if (!parsed.success || !handle.success)
      return reply.status(400).send(refusal("PRECONDITION", "invalid_request", "Invalid workspace checkpoint request"));
    return admit(reply, {
      request: parsed.data,
      binding: { operationId: WORKSPACE_CHECKPOINT_OPERATION, target: { kind: "workspace", handle: handle.data, generation: parsed.data.payload.generation } },
      sourceDigest: null,
      async run(assertOwner) {
        const dirtyResolution = parsed.data.payload.recovery?.action === "dirty_resolution";
        const replayingClaim =
          dirtyResolution &&
          state.getWorkspaceExecutionState(handle.data)?.operationClaimId === parsed.data.command.id;
        try {
          return await checkpointOwnedWorkspace({ state, handle: handle.data, assertOwner }, parsed.data);
        } catch (cause) {
          if (!replayingClaim || cause instanceof WorkspaceGitEffectUnconfirmed) throw cause;
          // Once a dirty_resolution may have reached Git, refusal cannot release its writer fence.
          throw new WorkspaceGitEffectUnconfirmed("Retained dirty resolution could not prove its exact resulting tree", { cause });
        }
      },
    });
  });

  app.post<{ Params: { id: string } }>("/v1/workspaces/:id/restore", async (req, reply) => {
    const parsed = restoreSchema.safeParse(req.body);
    const handle = workspaceHandle.safeParse(req.params.id);
    if (!parsed.success || !handle.success)
      return reply.status(400).send(refusal("PRECONDITION", "invalid_request", "Invalid workspace restore request"));
    return admit(reply, {
      request: parsed.data,
      binding: { operationId: WORKSPACE_RESTORE_OPERATION, target: { kind: "workspace", handle: handle.data, generation: parsed.data.payload.generation } },
      sourceDigest: null,
      async run(assertOwner) {
        const replayingClaim = state.getWorkspaceExecutionState(handle.data)?.operationClaimId === parsed.data.command.id;
        try {
          return await restoreOwnedWorkspace({ state, handle: handle.data, assertOwner }, parsed.data);
        } catch (cause) {
          if (!replayingClaim || cause instanceof WorkspaceGitEffectUnconfirmed) throw cause;
          // Once a restore may have reached Git, refusal cannot release its writer fence.
          throw new WorkspaceGitEffectUnconfirmed("Retained restore could not prove its exact resulting tree", { cause });
        }
      },
    });
  });

  app.post<{ Params: { id: string } }>("/v1/workspaces/:id/publication", async (req, reply) => {
    const parsed = publishSchema.safeParse(req.body);
    if (!parsed.success || parsed.data.owner.workspaceHandle !== req.params.id)
      return reply.status(400).send(refusal("PRECONDITION", "invalid_request", "Publication owner and workspace must match"));

    const request = parsed.data;
    const { workspaceHandle: handle, workspaceGeneration: generation } = request.owner;
    const source = sources.get(request.payload.expected.remoteId);
    return admit(reply, {
      request,
      binding: { operationId: WORKSPACE_PUBLISH_OPERATION, target: { kind: "workspace", handle, generation } },
      sourceDigest: source === undefined ? null : workspaceEvidenceDigest(source),
      async run(assertOwner) {
        const replaying = state.getWorkspaceExecutionState(handle)?.operationClaimId === request.command.id;
        try {
          const workspace = state.getWorkspace(handle);
          const fence = workspace && state.getFence(workspace.runId);
          if (!workspace || !fence || source === undefined)
            throw new SupervisorError("PRECONDITION", "The publication source or checkout is unavailable", {
              details: { reason: "source_ref_unapproved" },
            });
          const verifyBinding = () => {
            assertOwner();
            const { remoteId } = request.payload.expected;
            if (sources.get(remoteId) !== source ||
                sources.revision?.(remoteId) !== request.payload.grantRevision ||
                (sources.revision && (!request.payload.grantRevision || !request.payload.reviewDigest)))
              throw new SupervisorError("FENCED", "The reviewed publication binding changed", {
                details: { reason: "source_ref_unapproved" },
              });
          };
          verifyBinding();
          const input = {
            state, runtimeRoot, source, runId: workspace.runId, verifyBinding,
            assignmentId: fence.assignmentId, assignmentEpoch: fence.epoch,
          };
          return request.payload.publication === "openPullRequest"
            ? await openRetainedWorkspacePullRequest(input, request, assertOwner, logger)
            : await publishOwnedWorkspace(input, request);
        } catch (cause) {
          if (isSupervisorError(cause) && cause.details?.reason === "publication_refused")
            throw cause;
          if (!replaying || cause instanceof WorkspaceGitEffectUnconfirmed) throw cause;
          throw new WorkspaceGitEffectUnconfirmed("Retained publication verification could not finish", { cause });
        }
      },
    });
  });

  app.post<{ Params: { id: string } }>("/v1/workspaces/:id/sync", async (req, reply) => {
    const parsed = syncSchema.safeParse(req.body);
    if (!parsed.success || parsed.data.owner.workspaceHandle !== req.params.id)
      return reply.status(400).send(refusal("PRECONDITION", "invalid_request", "Sync owner and workspace must match"));
    const request = parsed.data;
    const { workspaceHandle: handle, workspaceGeneration: generation } = request.owner;
    const source = sources.get(request.payload.expected.remoteId);
    const sourceRevision = sources.revision?.(request.payload.expected.remoteId);
    return admit(reply, {
      request,
      binding: { operationId: WORKSPACE_SYNC_OPERATION, target: { kind: "workspace", handle, generation } },
      sourceDigest: source === undefined ? null : workspaceEvidenceDigest(source),
      async run(assertOwner) {
        const workspace = state.getWorkspace(handle);
        const fence = workspace && state.getFence(workspace.runId);
        if (!workspace || !fence || source === undefined)
          throw new SupervisorError("PRECONDITION", "The sync source or checkout is unavailable", {
            details: { reason: "source_ref_unapproved" },
          });
        const verifyBinding = () => {
          assertOwner();
          const { remoteId } = request.payload.expected;
          if (
            sources.get(remoteId) !== source ||
            sources.revision?.(remoteId) !== sourceRevision
          )
            throw new SupervisorError("FENCED", "The reviewed sync binding changed", {
              details: { reason: "source_ref_unapproved" },
            });
        };
        verifyBinding();
        return syncOwnedWorkspace({
          state, runtimeRoot, source, runId: workspace.runId,
          assignmentId: fence.assignmentId, assignmentEpoch: fence.epoch, assertOwner, verifyBinding,
        }, request);
      },
    });
  });

  app.post<{ Params: { id: string } }>("/v1/workspaces/:id/preserve", async (req, reply) => {
    const parsed = archiveSchema.safeParse(req.body);
    if (!parsed.success || parsed.data.owner.workspaceHandle !== req.params.id)
      return reply.status(400).send(refusal("PRECONDITION", "invalid_request", "Archive owner and workspace must match"));
    const request = parsed.data;
    const { workspaceHandle: handle, workspaceGeneration: generation } = request.owner;

    return admit(reply, {
      request, sourceDigest: null,
      binding: { operationId: WORKSPACE_PRESERVE_OPERATION, target: { kind: "workspace", handle, generation } },
      run: (assertOwner) =>
        preserveOwnedWorkspace(
          { state, runtimeRoot, assertOwner, objects, events, logger },
          request,
        ),
    });
  });

  app.delete<{ Params: { id: string } }>("/v1/workspaces/:id", async (req, reply) => {
    const parsed = releaseSchema.safeParse(req.body);
    if (!parsed.success || parsed.data.owner.workspaceHandle !== req.params.id ||
        parsed.data.owner.workspaceGeneration !== parsed.data.payload.generation)
      return reply.status(400).send(refusal("PRECONDITION", "invalid_request", "Release owner and workspace must match"));
    const request = parsed.data;
    const { workspaceHandle: handle, workspaceGeneration: generation } = request.owner;

    return admit(reply, {
      request, sourceDigest: null,
      binding: { operationId: WORKSPACE_RELEASE_OPERATION, target: { kind: "workspace", handle, generation } },
      run: (assertOwner) =>
        releaseArchivedWorkspace(
          { state, runtimeRoot, assertOwner, objects, events, logger },
          request,
        ),
    });
  });

  app.post<{ Params: { id: string } }>(
    "/v1/workspaces/:id/integrity/capture",
    async (req, reply) => {
      if (
        req.body &&
        typeof req.body === "object" &&
        "workspaceProtocol" in req.body &&
        req.body.workspaceProtocol !== 1
      )
        return reply
          .status(503)
          .send(
            refusal(
              "EXECUTOR_UNAVAILABLE",
              "workspace_protocol_unsupported",
              "Workspace protocol 1 is required",
            ),
          );
      const handle = workspaceHandle.safeParse(req.params.id);
      const parsed = WorkspaceIntegrityCaptureRequestSchema.safeParse(req.body);
      if (!handle.success || !parsed.success)
        return reply
          .status(400)
          .send(
            refusal(
              "PRECONDITION",
              "invalid_request",
              "Invalid workspace integrity capture request",
            ),
          );
      const request = parsed.data;
      if (!state.getReceipt(request.command.id)) {
        try {
          assertIntegrityLimitsNotExpired(request.payload.limits, Date.now());
        } catch (error) {
          if (isSupervisorError(error)) {
            return reply
              .status(409)
              .send(
                refusal(
                  error.code,
                  String(error.details?.reason ?? "operational_integrity_limits_expired"),
                  error.message,
                ),
              );
          }
          throw error;
        }
      }
      const binding: WorkspaceIntegrityBinding = {
        operationId: WORKSPACE_INTEGRITY_CAPTURE_OPERATION,
        target: {
          kind: "workspace",
          handle: handle.data,
          generation: request.payload.workspaceGeneration,
        },
      };
      const requestSha256 = workspaceCommandRequestDigest(request, binding);
      return admit(reply, {
        request,
        binding,
        sourceDigest: null,
        run: (assertOwner) =>
          captureOperationalWorkspaceIntegrity({
            state,
            sessions,
            runtimeRoot,
            handle: handle.data,
            request,
            requestSha256,
            assertOwner,
            logger,
          }),
      });
    },
  );

  app.post<{ Params: { id: string } }>(
    "/v1/workspaces/:id/integrity/advance",
    async (req, reply) => {
      if (
        req.body &&
        typeof req.body === "object" &&
        "workspaceProtocol" in req.body &&
        req.body.workspaceProtocol !== 1
      )
        return reply
          .status(503)
          .send(
            refusal(
              "EXECUTOR_UNAVAILABLE",
              "workspace_protocol_unsupported",
              "Workspace protocol 1 is required",
            ),
          );
      const handle = workspaceHandle.safeParse(req.params.id);
      const parsed = WorkspaceIntegrityAdvanceRequestSchema.safeParse(req.body);
      if (!handle.success || !parsed.success)
        return reply
          .status(400)
          .send(
            refusal(
              "PRECONDITION",
              "invalid_request",
              "Invalid workspace integrity advance request",
            ),
          );
      const request = parsed.data;
      if (!state.getReceipt(request.command.id)) {
        try {
          assertIntegrityLimitsNotExpired(request.payload.limits, Date.now());
        } catch (error) {
          if (isSupervisorError(error)) {
            return reply
              .status(409)
              .send(
                refusal(
                  error.code,
                  String(error.details?.reason ?? "operational_integrity_limits_expired"),
                  error.message,
                ),
              );
          }
          throw error;
        }
      }
      const binding: WorkspaceIntegrityBinding = {
        operationId: WORKSPACE_INTEGRITY_ADVANCE_OPERATION,
        target: {
          kind: "workspace",
          handle: handle.data,
          generation: request.payload.workspaceGeneration,
        },
      };
      const requestSha256 = workspaceCommandRequestDigest(request, binding);
      return admit(reply, {
        request,
        binding,
        sourceDigest: null,
        run: (assertOwner) =>
          advanceOperationalWorkspaceIntegrity({
            state,
            sessions,
            runtimeRoot,
            handle: handle.data,
            request,
            requestSha256,
            assertOwner,
            logger,
          }),
      });
    },
  );

  app.post<{ Params: { id: string } }>(
    "/v1/workspaces/:id/integrity/verify",
    async (req, reply) => {
      if (
        req.body &&
        typeof req.body === "object" &&
        "workspaceProtocol" in req.body &&
        req.body.workspaceProtocol !== 1
      )
        return reply
          .status(503)
          .send(
            refusal(
              "EXECUTOR_UNAVAILABLE",
              "workspace_protocol_unsupported",
              "Workspace protocol 1 is required",
            ),
          );
      const handle = workspaceHandle.safeParse(req.params.id);
      const parsed = WorkspaceIntegrityVerifyRequestSchema.safeParse(req.body);
      if (
        !handle.success ||
        !parsed.success ||
        (parsed.data.owner.kind === "retained" &&
          parsed.data.owner.workspaceHandle !== handle.data)
      )
        return reply
          .status(400)
          .send(
            refusal(
              "PRECONDITION",
              "invalid_request",
              "Invalid workspace integrity verify request",
            ),
          );
      const request = parsed.data;
      if (!state.getReceipt(request.command.id)) {
        try {
          assertIntegrityLimitsNotExpired(request.payload.limits, Date.now());
        } catch (error) {
          if (isSupervisorError(error)) {
            return reply
              .status(409)
              .send(
                refusal(
                  error.code,
                  String(error.details?.reason ?? "operational_integrity_limits_expired"),
                  error.message,
                ),
              );
          }
          throw error;
        }
      }
      const binding: WorkspaceIntegrityBinding = {
        operationId: WORKSPACE_INTEGRITY_VERIFY_OPERATION,
        target: {
          kind: "workspace",
          handle: handle.data,
          generation: request.payload.workspaceGeneration,
        },
      };
      const requestSha256 = workspaceCommandRequestDigest(request, binding);
      return admit(reply, {
        request,
        binding,
        sourceDigest: null,
        run: (assertOwner) =>
          verifyOperationalWorkspaceIntegrity({
            state,
            sessions,
            runtimeRoot,
            handle: handle.data,
            request,
            requestSha256,
            assertOwner,
            logger,
          }),
      });
    },
  );

  app.get<{ Params: { commandId: string }; Querystring: { eventId?: string } }>(
    "/v1/commands/:commandId",
    async (req, reply) => {
      const candidate = state.getReceipt(req.params.commandId);
      if (
        candidate &&
        candidate.kind === "workspace.run" &&
        !inflight.has(req.params.commandId) &&
        (candidate.phase === "accepted" || isUnconfirmedWorkspaceReceipt(candidate))
      ) {
        state.recoverIsolatedWorkspaceCommand(req.params.commandId);
      }
      const latest = state.getReceipt(req.params.commandId);
      const eventId = z.string().uuid().optional().safeParse(req.query.eventId);
      if (!eventId.success)
        return reply.status(400).send(refusal("PRECONDITION", "invalid_request", "Invalid workspace receipt event"));
      const prior = (latest?.body as { priorWorkspaceReceipt?: CommandReceiptRow } | undefined)?.priorWorkspaceReceipt;
      const row = !eventId.data || latest?.eventId === eventId.data ? latest :
        prior?.eventId === eventId.data ? prior : null;
      if (
        !row ||
        (row.body as { retired?: unknown }).retired === true ||
        row.requestSchema !== WORKSPACE_COMMAND_SCHEMA ||
        row.hostKey !== state.hostKey
      )
        return reply
          .status(404)
          .send(
            refusal(
              "NOT_FOUND",
              "resource_not_found",
              "Workspace receipt not found",
            ),
          );
      const binding = receiptBinding(row);
      const retainedIntegrityOwner =
        binding.operationId === WORKSPACE_INTEGRITY_VERIFY_OPERATION
          ? storedRetainedIntegrityOwner(row)
          : null;
      const record = {
        commandId: row.commandId,
        requestSha256: row.requestDigest,
        ...binding,
        owner: isWorkspaceRetainedOperation(binding.operationId)
          ? storedPublicationOwner(row)
          : (retainedIntegrityOwner ?? {
              kind: "assignment",
              hostKey: row.hostKey,
              runId: row.runId,
              assignmentId: row.assignmentId,
              assignmentEpoch: row.epoch,
            }),
      };
      if (row.phase === "accepted")
        return reply.status(200).send({
          ...record,
          phase: "accepted",
          status: 202,
          acceptance: acceptance(row.commandId),
        });

      const {
        workspacePhase,
        checkpointCommit: _checkpointCommit,
        removalProof: _removalProof,
        gateChatPauseId: _gateChatPauseId,
        workspaceTarget: _workspaceTarget,
        workspaceProcess: _workspaceProcess,
        workspaceProcessRetired: _workspaceProcessRetired,
        sourceDigest: _sourceDigest,
        projectBindingDigest: _projectBindingDigest,
        priorWorkspaceReceipt: _priorWorkspaceReceipt,
        workspaceOwner: _workspaceOwner,
        integrityRetainedOwner: _integrityRetainedOwner,
        archiveDispositionId: _archiveDispositionId,
        archiveQuiescenceId: _archiveQuiescenceId,
        ...outcome
      } = row.body as Record<string, unknown>;

      const isolationRetirement = binding.operationId === WORKSPACE_RUN_OPERATION
        ? readWorkspaceIsolationRetirement(state, row)
        : undefined;
      return reply.status(200).send({
        ...record,
        ...(isolationRetirement && { isolationRetirement }),
        phase: workspacePhase,
        streamId: row.terminalStreamId,
        eventId: row.eventId,
        ...outcome,
      });
    },
  );
}
