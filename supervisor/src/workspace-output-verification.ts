import type { Logger } from "pino";
import type { CommandReceiptRow, HostState } from "./host-state";
import type { RuntimeEventPublisher } from "./runtime-event-publisher";
import type { RuntimeObjectRegistry } from "./runtime-objects";
import type {
  WorkspaceOutputVerificationEntry,
  WorkspaceOutputVerificationFileRequest,
  WorkspaceOutputVerificationRequest,
  WorkspaceOutputVerificationResponse,
  WorkspaceOutputVerificationStatus,
} from "../../runtime/workspace-output-verification";

import { posix } from "node:path";

import { STRUCTURED_ASK_UPLOAD_OBJECT_NAME } from "../../runtime/object-integrity";
import {
  WORKSPACE_CAPTURE_OBJECT_NAME,
  WORKSPACE_MEDIA_OBJECT_NAME,
} from "../../runtime/workspace-change-preview";
import {
  findMissingMarkdownSections,
  WORKSPACE_OUTPUT_VERIFICATION_SCHEMA,
  workspaceOutputVerificationRequestDigest,
} from "../../runtime/workspace-output-verification";

import {
  readConfinedWorkspaceFile,
  type ConfinedReadFailureReason,
} from "./prompt-confinement";
import { MAX_RUNTIME_OBJECT_BYTES } from "./runtime-objects";
import { isSupervisorError, SupervisorError } from "./types";
import { sealWorkspaceOutput } from "./workspace-output-object";

export const WORKSPACE_OUTPUT_VERIFICATION_RECEIPT_KIND =
  "workspace.output-verification" as const;

type Services = Readonly<{
  state: HostState;
  objects: RuntimeObjectRegistry;
  events: RuntimeEventPublisher;
  logger: Logger;
  maxBytes?: number;
}>;

const CONFINED_REASON_SYMBOL = Symbol("confinedReadReason");

type TaggedConfinedError = SupervisorError & {
  [CONFINED_REASON_SYMBOL]?: ConfinedReadFailureReason;
};

function throwTypedConfinedFailure(reason: ConfinedReadFailureReason): never {
  const err: TaggedConfinedError = new SupervisorError(
    "PRECONDITION",
    "Workspace output verification read failed",
    { details: { reason: "invalid_file_reference" } },
  );
  err[CONFINED_REASON_SYMBOL] = reason;
  throw err;
}

function readTaggedConfinedReason(
  error: unknown,
): ConfinedReadFailureReason | null {
  if (
    error instanceof SupervisorError &&
    CONFINED_REASON_SYMBOL in (error as TaggedConfinedError)
  ) {
    return (error as TaggedConfinedError)[CONFINED_REASON_SYMBOL] ?? null;
  }
  return null;
}

function mapConfinedReasonToStatus(
  reason: ConfinedReadFailureReason,
): WorkspaceOutputVerificationStatus {
  switch (reason) {
    case "invalid_args":
      throw new SupervisorError(
        "PRECONDITION",
        "Invalid workspace output verification path or bounds",
        { details: { reason: "invalid_request" } },
      );
    case "not_found":
      return "missing";
    case "symlink":
      return "symlink_or_escape";
    case "not_regular":
      return "not_regular_file";
    case "hardlink":
      return "hardlink_anomaly";
    case "too_large":
      return "too_large";
    case "root_changed":
      return "workspace_root_unverified";
    case "file_changed":
      return "changed_during_read";
    case "access":
    case "io":
      return "unreadable";
  }
}

function inferMimeType(logicalPath: string): string {
  const lower = logicalPath.toLowerCase();
  if (lower.endsWith(".md") || lower.endsWith(".markdown")) return "text/markdown";
  if (lower.endsWith(".json")) return "application/json";
  if (lower.endsWith(".yaml") || lower.endsWith(".yml")) return "text/yaml";
  if (lower.endsWith(".html") || lower.endsWith(".htm")) return "text/html";
  if (lower.endsWith(".xml")) return "application/xml";
  if (lower.endsWith(".csv")) return "text/csv";
  if (
    lower.endsWith(".txt") ||
    lower.endsWith(".log") ||
    lower.endsWith(".tsv") ||
    lower.endsWith(".diff") ||
    lower.endsWith(".patch")
  ) {
    return "text/plain";
  }
  return "application/octet-stream";
}

const RESERVED_LOGICAL_NAMES = new Set<string>([
  WORKSPACE_MEDIA_OBJECT_NAME,
  WORKSPACE_CAPTURE_OBJECT_NAME,
  STRUCTURED_ASK_UPLOAD_OBJECT_NAME,
]);

function safeLogicalName(logicalPath: string): string {
  const base = posix.basename(logicalPath) || "output";
  const prefixed =
    base.startsWith("scratch-upload-") || RESERVED_LOGICAL_NAMES.has(base)
      ? `output-${base}`
      : base;
  return prefixed.slice(0, 128);
}

function assertFenceAndStore(
  state: HostState,
  input: WorkspaceOutputVerificationRequest,
): void {
  const fence = state.getFence(input.runId);
  if (
    fence?.assignmentId !== input.assignmentId ||
    fence.epoch !== input.assignmentEpoch
  ) {
    throw new SupervisorError(
      "FENCED",
      "Workspace output verification lost its assignment fence",
      { details: { reason: "stale_assignment_epoch" } },
    );
  }
  if (input.storeId !== state.storeId) {
    throw new SupervisorError(
      "FENCED",
      "Workspace output verification targets another supervisor store",
      { details: { reason: "stale_workspace_claim" } },
    );
  }
}

function isStorageUnavailableError(error: unknown): boolean {
  return (
    isSupervisorError(error) &&
    (error.code === "EXECUTOR_UNAVAILABLE" ||
      error.details?.reason === "runtime_storage_unavailable")
  );
}

async function verifySingleFile(
  services: Services,
  handle: string,
  root: NonNullable<NonNullable<ReturnType<HostState["getWorkspace"]>>["fileRoots"]>["workspace"],
  input: WorkspaceOutputVerificationRequest,
  file: WorkspaceOutputVerificationFileRequest,
): Promise<WorkspaceOutputVerificationEntry> {
  const { state, objects, events, logger } = services;
  const maxBytes = services.maxBytes ?? MAX_RUNTIME_OBJECT_BYTES;
  const { mode, workspaceGeneration, nodeAttemptId, promptOrdinal } =
    input.payload;

  let readResult;
  try {
    readResult = await readConfinedWorkspaceFile({
      root,
      relativePath: file.path,
      maxBytes,
      computeSha256: true,
      discardBytes: mode === "baseline",
      onTypedFailure: throwTypedConfinedFailure,
    });
  } catch (error) {
    const reason = readTaggedConfinedReason(error);
    if (reason !== null) {
      const status = mapConfinedReasonToStatus(reason);
      if (status !== "missing") {
        logger.warn(
          {
            runId: input.runId,
            assignmentId: input.assignmentId,
            commandId: input.commandId,
            artifactId: file.id,
            status,
          },
          "supervisor.output_verification.file_rejected",
        );
      }
      return { id: file.id, path: file.path, status };
    }
    if (isStorageUnavailableError(error)) {
      logger.error(
        {
          runId: input.runId,
          assignmentId: input.assignmentId,
          commandId: input.commandId,
          errorCode: "runtime_storage_unavailable",
        },
        "supervisor.output_verification.storage_unavailable",
      );
      throw new SupervisorError(
        "EXECUTOR_UNAVAILABLE",
        "Supervisor file or runtime storage is unavailable",
        { details: { reason: "runtime_storage_unavailable" } },
      );
    }
    throw error;
  }

  if (mode === "baseline") {
    return {
      id: file.id,
      path: file.path,
      status: "baseline",
      sizeBytes: readResult.byteSize,
      sha256: readResult.sha256,
    };
  }

  // Freshness check: reuse matching prior candidate if still available, else
  // reject byte-identical matches against the pre-turn-0 baseline.
  let reusableCandidate: { objectId: string; mimeType: string } | null = null;
  if (file.priorCandidate && file.priorCandidate.sha256 === readResult.sha256) {
    const existingObj = state.getRuntimeObject(file.priorCandidate.objectId);
    if (
      existingObj &&
      existingObj.state === "available" &&
      existingObj.runId === input.runId &&
      existingObj.assignmentId === input.assignmentId &&
      existingObj.sha256 === readResult.sha256
    ) {
      reusableCandidate = {
        objectId: existingObj.id,
        mimeType: existingObj.mimeType,
      };
    }
  }

  if (
    !reusableCandidate &&
    file.baselineSha256 !== undefined &&
    file.baselineSha256 !== null &&
    readResult.sha256 === file.baselineSha256
  ) {
    return {
      id: file.id,
      path: file.path,
      status: "stale_unchanged",
      sizeBytes: readResult.byteSize,
      sha256: readResult.sha256,
    };
  }

  if (!file.allowEmpty && readResult.byteSize === 0) {
    return {
      id: file.id,
      path: file.path,
      status: "empty_file",
      sizeBytes: 0,
      sha256: readResult.sha256,
    };
  }

  if (file.requiredSections && file.requiredSections.length > 0) {
    let decoded: string;
    try {
      decoded = new TextDecoder("utf-8", {
        fatal: true,
        ignoreBOM: true,
      }).decode(readResult.bytes);
    } catch {
      return {
        id: file.id,
        path: file.path,
        status: "invalid_encoding",
        sizeBytes: readResult.byteSize,
        sha256: readResult.sha256,
      };
    }
    if (decoded.includes("\u0000")) {
      return {
        id: file.id,
        path: file.path,
        status: "invalid_encoding",
        sizeBytes: readResult.byteSize,
        sha256: readResult.sha256,
      };
    }
    const missingSections = findMissingMarkdownSections(
      decoded,
      file.requiredSections,
    );
    if (missingSections.length > 0) {
      return {
        id: file.id,
        path: file.path,
        status: "missing_sections",
        sizeBytes: readResult.byteSize,
        sha256: readResult.sha256,
        missingSections,
      };
    }
  }

  if (reusableCandidate) {
    return {
      id: file.id,
      path: file.path,
      status: "sealed",
      sizeBytes: readResult.byteSize,
      sha256: readResult.sha256,
      mimeType: reusableCandidate.mimeType,
      objectId: reusableCandidate.objectId,
      reusedCandidate: true,
    };
  }

  assertFenceAndStore(state, input);
  const mimeType = inferMimeType(file.path);
  try {
    const sealed = await sealWorkspaceOutput(
      { state, objects, events },
      {
        runId: input.runId,
        assignmentId: input.assignmentId,
        assignmentEpoch: input.assignmentEpoch,
      },
      {
        logicalName: safeLogicalName(file.path),
        mimeType,
        bytes: readResult.bytes,
        source: {
          workspaceDeclaredOutput: {
            handle,
            generation: workspaceGeneration,
            attemptId: nodeAttemptId,
            promptOrdinal,
            artifactId: file.id,
          },
        },
      },
    );
    return {
      id: file.id,
      path: file.path,
      status: "sealed",
      sizeBytes: readResult.byteSize,
      sha256: sealed.sha256,
      mimeType,
      objectId: sealed.objectId,
      reusedCandidate: false,
    };
  } catch (error) {
    if (isStorageUnavailableError(error)) {
      logger.error(
        {
          runId: input.runId,
          assignmentId: input.assignmentId,
          commandId: input.commandId,
          errorCode: "runtime_storage_unavailable",
        },
        "supervisor.output_verification.seal_storage_unavailable",
      );
      throw new SupervisorError(
        "EXECUTOR_UNAVAILABLE",
        "Runtime object storage is unavailable",
        { details: { reason: "runtime_storage_unavailable" } },
      );
    }
    throw error;
  }
}

export async function verifyWorkspaceOutputs(
  services: Services,
  handle: string,
  input: WorkspaceOutputVerificationRequest,
): Promise<WorkspaceOutputVerificationResponse> {
  const startedAt = Date.now();
  const { state, logger } = services;
  const { commandId, runId, assignmentId, assignmentEpoch, payload } = input;
  const { mode, workspaceGeneration, files } = payload;

  assertFenceAndStore(state, input);
  const requestDigest = workspaceOutputVerificationRequestDigest(handle, input);
  const existing = state.getReceipt(commandId);
  if (
    existing &&
    (existing.requestSchema !== WORKSPACE_OUTPUT_VERIFICATION_SCHEMA ||
      existing.requestDigest !== requestDigest)
  ) {
    throw new SupervisorError(
      "CONFLICT",
      "Output verification command already binds a different request",
      { details: { reason: "command_digest_mismatch" } },
    );
  }
  if (existing?.phase === "completed") {
    const cached = existing.body as WorkspaceOutputVerificationResponse;
    const statusCounts: Record<string, number> = {};
    let sealedCount = 0;
    for (const entry of cached.entries) {
      statusCounts[entry.status] = (statusCounts[entry.status] ?? 0) + 1;
      if (entry.status === "sealed") sealedCount += 1;
    }
    logger.info(
      {
        runId,
        assignmentId,
        assignmentEpoch,
        mode: cached.mode,
        fileCount: cached.entries.length,
        sealedCount,
        statusCounts,
        durationMs: Date.now() - startedAt,
        replayed: true,
      },
      "supervisor.output_verification.completed",
    );
    return { ...cached, replayed: true };
  }
  if (existing?.phase === "rejected") {
    const rejected = existing.body as {
      code?: string;
      reason?: import("./types").SupervisorError["details"] extends { reason?: infer R } | undefined ? R : never;
      message?: string;
    };
    throw new SupervisorError(
      rejected.code === "FENCED" ? "FENCED" : "PRECONDITION",
      rejected.message ?? "Workspace output verification was previously rejected",
      { details: { reason: rejected.reason ?? "invalid_request" } },
    );
  }

  const workspace = state.getWorkspace(handle);
  if (!workspace || workspace.releasedAt || workspace.runId !== runId) {
    throw new SupervisorError(
      "PRECONDITION",
      "Workspace is absent or has been released",
      { details: { reason: "workspace_released" } },
    );
  }
  const execState = state.getWorkspaceExecutionState(handle);
  const currentGeneration = execState?.generation ?? 1;
  if (currentGeneration !== workspaceGeneration) {
    throw new SupervisorError(
      "FENCED",
      "Workspace generation does not match verification request",
      { details: { reason: "workspace_generation_mismatch" } },
    );
  }

  if (!state.runtimeStorageAvailable()) {
    throw new SupervisorError(
      "EXECUTOR_UNAVAILABLE",
      "Supervisor runtime storage is unavailable",
      { details: { reason: "runtime_storage_unavailable" } },
    );
  }

  const row: CommandReceiptRow = existing ?? {
    commandId,
    runId,
    assignmentId,
    epoch: assignmentEpoch,
    kind: WORKSPACE_OUTPUT_VERIFICATION_RECEIPT_KIND,
    hostSessionId: null,
    requestDigest,
    requestVersion: 1,
    requestSchema: WORKSPACE_OUTPUT_VERIFICATION_SCHEMA,
    hostKey: state.hostKey,
    eventId: null,
    phase: "accepted",
    httpStatus: 202,
    body: { commandId },
    receivedAt: new Date().toISOString(),
    completedAt: null,
  };
  if (!existing) {
    state.putReceipt(row, { kind: "new_work" });
  }

  const root = workspace.fileRoots?.workspace;
  const entries: WorkspaceOutputVerificationEntry[] = [];

  if (!root) {
    // EDGE-AOV-03: pre-v29 workspaces without file_roots fail closed without backfill.
    logger.warn(
      {
        runId,
        assignmentId,
        commandId,
        reason: "workspace_root_unverified",
      },
      "supervisor.output_verification.root_witness_missing",
    );
    for (const file of files) {
      entries.push({
        id: file.id,
        path: file.path,
        status: "workspace_root_unverified",
      });
    }
  } else {
    for (const file of files) {
      const entry = await verifySingleFile(services, handle, root, input, file);
      logger.debug(
        {
          runId,
          commandId,
          artifactId: entry.id,
          status: entry.status,
          sizeBytes: entry.sizeBytes,
          objectId: entry.objectId,
          reusedCandidate: entry.reusedCandidate,
        },
        "supervisor.output_verification.file_checked",
      );
      entries.push(entry);
    }
  }

  assertFenceAndStore(state, input);
  const response: WorkspaceOutputVerificationResponse = {
    commandId,
    mode,
    workspaceGeneration,
    replayed: false,
    entries,
  };

  state.putReceipt({
    ...row,
    phase: "completed",
    httpStatus: 200,
    body: response,
    completedAt: new Date().toISOString(),
  });

  const statusCounts: Record<string, number> = {};
  let sealedCount = 0;
  for (const entry of entries) {
    statusCounts[entry.status] = (statusCounts[entry.status] ?? 0) + 1;
    if (entry.status === "sealed") sealedCount += 1;
  }
  logger.info(
    {
      runId,
      assignmentId,
      assignmentEpoch,
      mode,
      fileCount: entries.length,
      sealedCount,
      statusCounts,
      durationMs: Date.now() - startedAt,
      replayed: false,
    },
    "supervisor.output_verification.completed",
  );

  return response;
}
