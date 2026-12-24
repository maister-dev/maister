import type { IsolationCapability } from "../../runtime/execution-isolation";
import type {
  WorkspaceIntegrityRequest,
  WorkspaceIntegrityResult,
  WorkspaceRetainedIntegrityOwner,
} from "../../runtime/operational-workspace";
import type {
  MaterializedWorkspaceInputs,
  PreparedWorkspace,
  WorkspaceCancelWorkloadResult,
  WorkspaceCommandBinding,
  WorkspaceCommandRequest,
  WorkspaceGitCheckpointResult,
  WorkspaceIntegrityBinding,
  WorkspaceOperationOwner,
  WorkspacePrepareRequest,
  WorkspacePreserveResult,
  WorkspacePublishResult,
  WorkspaceReleaseResult,
  WorkspaceRetainedBinding,
  WorkspaceRetainedRequest,
  WorkspaceSyncResult,
  WorkspaceWorkloadResult,
} from "../../runtime/workspace-prepare";
import type { FastifyInstance, FastifyReply } from "fastify";
import type { Logger } from "pino";
import type { CommandReceiptRow, HostState } from "./host-state";
import type { SessionRegistry } from "./registry";
import type { RuntimeEventPublisher } from "./runtime-event-publisher";
import type { RuntimeObjectRegistry } from "./runtime-objects";
import type { WorkspaceRegistry } from "./workspace-registry";
import type { WorkspaceSources } from "./workspace-source";
import type {
  OfflineWorkspaceCommandDriver,
  PreparedOfflineWorkspaceCommand,
} from "./workspace-workload-isolation";

import { isAbsolute } from "node:path";

import { z } from "zod";

import { EXECUTION_HOST_KEY_PATTERN } from "../../runtime/execution-host-address";
import { isWorkspaceRetainedIntegrityOwner } from "../../runtime/operational-workspace";
import { GIT_OBJECT_ID } from "../../runtime/wait-head";
import { isLiteralRepositoryPath } from "../../runtime/workspace-change-preview";
import {
  isWorkspaceCancelTarget,
  isWorkspaceGenerationTarget,
  isWorkspaceOperationOwner,
  isWorkspaceRetainedRequest,
  isWorkspaceSourceRef,
  WORKSPACE_ANSWER_ALIAS,
  WORKSPACE_CANCEL_OPERATION,
  WORKSPACE_CHECKPOINT_OPERATION,
  WORKSPACE_INTEGRITY_ADVANCE_OPERATION,
  WORKSPACE_INTEGRITY_CAPTURE_OPERATION,
  WORKSPACE_INTEGRITY_VERIFY_OPERATION,
  WORKSPACE_LOG_MAX_PAGE_SIZE,
  WORKSPACE_MATERIALIZE_OPERATION,
  WORKSPACE_MAX_ANSWER_FILES,
  WORKSPACE_MAX_ARTIFACTS,
  WORKSPACE_PREPARE_OPERATION,
  WORKSPACE_PREPARE_TARGET,
  WORKSPACE_PRESERVE_OPERATION,
  WORKSPACE_PUBLISH_OPERATION,
  WORKSPACE_RELEASE_OPERATION,
  WORKSPACE_RESTORE_OPERATION,
  WORKSPACE_RUN_OPERATION,
  WORKSPACE_SYNC_OPERATION,
  WORKSPACE_WORKLOAD_KINDS,
} from "../../runtime/workspace-prepare";
import {
  checkpointPayloadSchema,
  restorePayloadSchema,
} from "../../runtime/workspace-recovery";

import type { CommandFence } from "./types";
import { isSupervisorError, SupervisorError } from "./types";

export const opaqueId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/);
export const sha256 = z.string().regex(/^[a-f0-9]{64}$/);
export const generation = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER);
export const ownerSchema = z
  .object({
    kind: z.literal("assignment"),
    hostKey: z.string().regex(EXECUTION_HOST_KEY_PATTERN),
    runId: opaqueId,
    assignmentId: z.string().uuid(),
    assignmentEpoch: z.number().int().min(1).max(2_147_483_647),
  })
  .strict();
export const operationalBranchSchema = z
  .object({
    ref: z.string().regex(/^refs\/heads\/maister-op\/[A-Za-z0-9._-]{1,128}$/u),
    exclusive: z.literal(true),
  })
  .strict();

export const requestSchema = z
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

export const workspaceHandle = z.string().regex(/^ws_[a-f0-9]{32}$/);
export const workspaceQuery = z
  .object({
    generation: z
      .string()
      .regex(/^[1-9][0-9]{0,15}$/)
      .transform(Number)
      .pipe(generation),
  })
  .strict();
export const diffQuery = workspaceQuery
  .extend({
    base: z.string().regex(GIT_OBJECT_ID).optional(),
    head: z.string().regex(GIT_OBJECT_ID).optional(),
    checkpointId: z.string().uuid().optional(),
    format: z.literal("review").optional(),
  })
  .refine(
    ({ checkpointId, base, head, format }) =>
      (!checkpointId || (!base && !head)) &&
      (format !== "review" || (!head && Boolean(base || checkpointId))),
  );
export const logQuery = workspaceQuery
  .extend({
    cursor: z.string().min(1).max(512).optional(),
    limit: z
      .string()
      .regex(/^[1-9][0-9]{0,2}$/)
      .transform(Number)
      .pipe(z.number().max(WORKSPACE_LOG_MAX_PAGE_SIZE))
      .optional(),
    base: z.string().regex(GIT_OBJECT_ID).optional(),
    head: z.string().regex(GIT_OBJECT_ID).optional(),
  })
  .refine(
    ({ base, head, cursor, limit }) =>
      (!base && !head) ||
      Boolean(base && head && cursor === undefined && limit === undefined),
  );
export const summaryQuery = workspaceQuery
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
export const reviewFingerprintQuery = workspaceQuery.extend({
  base: z.string().regex(GIT_OBJECT_ID),
});
export const workspaceFileMediaQuery = reviewFingerprintQuery.extend({
  path: z.string().refine(isLiteralRepositoryPath),
  sourceWitness: sha256,
  side: z.enum(["base", "worktree"]),
});
export const changePreviewQuery = workspaceQuery
  .extend({
    base: z.string().regex(GIT_OBJECT_ID),
    mode: z.enum(["changes", "diff", "file", "literal"]),
    includeIndexWitness: z
      .literal("1")
      .transform(() => true)
      .optional(),
    path: z.string().refine(isLiteralRepositoryPath).optional(),
    sourceWitness: sha256.optional(),
    cursor: z.string().min(1).max(2048).optional(),
    limit: z.coerce.number().int().min(1).max(50).optional(),
  })
  .refine(
    ({ mode, path, sourceWitness, cursor, limit, includeIndexWitness }) =>
      (mode === "changes"
        ? !path || (!includeIndexWitness && !cursor && limit === undefined)
        : !includeIndexWitness && !cursor && limit === undefined) &&
      ((mode !== "file" && mode !== "literal") ||
        Boolean(path && sourceWitness)),
  );
export const publicationTargetQuery = workspaceQuery.extend({
  remoteId: opaqueId,
  targetRef: z.string().refine(isWorkspaceSourceRef),
});
export const pullRequestQuery = workspaceQuery.extend({
  remoteId: opaqueId,
  number: z
    .string()
    .regex(/^[1-9]\d{0,15}$/)
    .transform(Number)
    .pipe(z.int().positive()),
  url: z.url({ protocol: /^https$/ }).max(2048),
  baseRef: z.string().refine(isWorkspaceSourceRef),
});
export const materializeSchema = z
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

export const workloadSchema = z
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
        templateContext: z
          .object({ objectId: z.string().uuid(), sha256 })
          .strict()
          .optional(),
        artifactKeys: z
          .array(sha256)
          .min(1)
          .max(WORKSPACE_MAX_ARTIFACTS)
          .optional(),
        answerFiles: z
          .array(
            z.strictObject({
              alias: z.string().regex(WORKSPACE_ANSWER_ALIAS),
              objectId: z.string().uuid(),
              sha256,
            }),
          )
          .min(1)
          .max(WORKSPACE_MAX_ANSWER_FILES)
          .optional(),
      })
      .strict(),
  })
  .strict();
export const cancelSchema = workloadSchema.extend({
  command: workloadSchema.shape.command.extend({
    kind: z.literal("workspace.cancel"),
  }),
  payload: z.object({ generation }).strict(),
});
export const checkpointSchema = workloadSchema.extend({
  command: workloadSchema.shape.command.extend({
    kind: z.literal("workspace.checkpoint"),
  }),
  payload: checkpointPayloadSchema,
});
export const restoreSchema = workloadSchema.extend({
  command: workloadSchema.shape.command.extend({
    kind: z.literal("workspace.restore"),
  }),
  payload: restorePayloadSchema,
});

/** The local API and both outbound transports validate the same operation envelope. */
function retainedRequestSchema<
  K extends WorkspaceRetainedRequest["command"]["kind"],
>(kind: K) {
  return z.custom<Extract<WorkspaceRetainedRequest, { command: { kind: K } }>>(
    (value) => isWorkspaceRetainedRequest(value) && value.command.kind === kind,
  );
}

export const publishSchema = retainedRequestSchema("workspace.publish");
export const archiveSchema = retainedRequestSchema("workspace.preserve");
export const syncSchema = retainedRequestSchema("workspace.sync");
export const releaseSchema = retainedRequestSchema("workspace.release");

export type WorkspacePrepareOptions = {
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
  requirePriorEpochRetirement?: (fence: CommandFence) => Promise<void>;
  onWorkspaceReleased?: (info: {
    runId: string;
    workspaceId: string;
    generation: number;
  }) => Promise<void>;
  logger: Logger;
};

export type WorkspaceEffect = (
  | { request: WorkspaceCommandRequest; binding: WorkspaceCommandBinding }
  | { request: WorkspaceRetainedRequest; binding: WorkspaceRetainedBinding }
  | { request: WorkspaceIntegrityRequest; binding: WorkspaceIntegrityBinding }
) &
  Readonly<{
    sourceDigest: string | null;
    projectBindingDigest?: string;
    preparationStop?: true;
    revalidateBeforeAdmit?: () =>
      | { status: number; body: ReturnType<typeof refusal> }
      | null;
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

export function receiptBinding(
  row: CommandReceiptRow,
): WorkspaceCommandBinding | WorkspaceRetainedBinding {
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
  if (
    row.kind === "workspace.checkpoint" &&
    isWorkspaceGenerationTarget(stored.workspaceTarget)
  )
    return {
      operationId: WORKSPACE_CHECKPOINT_OPERATION,
      target: stored.workspaceTarget,
    };
  if (
    row.kind === "workspace.restore" &&
    isWorkspaceGenerationTarget(stored.workspaceTarget)
  )
    return {
      operationId: WORKSPACE_RESTORE_OPERATION,
      target: stored.workspaceTarget,
    };
  if (
    row.kind === "workspace.publish" &&
    isWorkspaceGenerationTarget(stored.workspaceTarget)
  )
    return {
      operationId: WORKSPACE_PUBLISH_OPERATION,
      target: stored.workspaceTarget,
    };
  if (
    row.kind === "workspace.sync" &&
    isWorkspaceGenerationTarget(stored.workspaceTarget)
  )
    return {
      operationId: WORKSPACE_SYNC_OPERATION,
      target: stored.workspaceTarget,
    };
  if (
    row.kind === "workspace.preserve" &&
    isWorkspaceGenerationTarget(stored.workspaceTarget)
  )
    return {
      operationId: WORKSPACE_PRESERVE_OPERATION,
      target: stored.workspaceTarget,
    };
  if (
    row.kind === "workspace.release" &&
    isWorkspaceGenerationTarget(stored.workspaceTarget)
  )
    return {
      operationId: WORKSPACE_RELEASE_OPERATION,
      target: stored.workspaceTarget,
    };
  if (
    row.kind === "workspace.integrity.capture" &&
    isWorkspaceGenerationTarget(stored.workspaceTarget)
  )
    return {
      operationId: WORKSPACE_INTEGRITY_CAPTURE_OPERATION,
      target: stored.workspaceTarget,
    };
  if (
    row.kind === "workspace.integrity.advance" &&
    isWorkspaceGenerationTarget(stored.workspaceTarget)
  )
    return {
      operationId: WORKSPACE_INTEGRITY_ADVANCE_OPERATION,
      target: stored.workspaceTarget,
    };
  if (
    row.kind === "workspace.integrity.verify" &&
    isWorkspaceGenerationTarget(stored.workspaceTarget)
  )
    return {
      operationId: WORKSPACE_INTEGRITY_VERIFY_OPERATION,
      target: stored.workspaceTarget,
    };

  throw new SupervisorError(
    "ACP_PROTOCOL",
    "Stored workspace command target is invalid",
  );
}

export function storedRetainedIntegrityOwner(
  row: CommandReceiptRow,
): WorkspaceRetainedIntegrityOwner | null {
  const { integrityRetainedOwner } = row.body as {
    integrityRetainedOwner?: unknown;
  };

  return isWorkspaceRetainedIntegrityOwner(integrityRetainedOwner)
    ? integrityRetainedOwner
    : null;
}

export function storedPublicationOwner(
  row: CommandReceiptRow,
): WorkspaceOperationOwner {
  const { workspaceOwner } = row.body as { workspaceOwner?: unknown };

  if (!isWorkspaceOperationOwner(workspaceOwner))
    throw new SupervisorError(
      "ACP_PROTOCOL",
      "Stored publication owner is invalid",
    );

  return workspaceOwner;
}

export function acceptance(commandId: string): {
  commandId: string;
  state: "accepted";
} {
  return { commandId, state: "accepted" };
}

export function refuseWorkspaceMedia(
  reply: FastifyReply,
  error: unknown,
): FastifyReply {
  if (!isSupervisorError(error)) throw error;
  const reason = String(error.details?.reason ?? "resource_unavailable");
  const status =
    reason === "unsupported_representation"
      ? 415
      : reason.startsWith("stale_")
        ? 409
        : 404;

  return reply
    .status(status)
    .send(
      refusal(error.code, reason, "Workspace representation is unavailable"),
    );
}

export function refusal(code: string, reason: string, message: string) {
  return { code, message, details: { reason } };
}

export function getSource(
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

export function readDirectoryProfiles(): ReadonlyMap<string, string> {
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
