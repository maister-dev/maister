import type {
  ImmutableObjectReference,
  CommandOutputManifestV2,
} from "../../runtime/command-evidence";
import type { RuntimeFileFunding } from "./runtime-file-budget";
import type { HostRuntimeObjectRow, HostState } from "./host-state";
import type {
  ReserveRuntimeObjectPayload,
  RuntimeObjectOutputBinding,
} from "./types";
import type { Logger } from "pino";

import { once } from "node:events";
import { SCRATCH_UPLOAD_PREFIX } from "../../runtime/passive-media-profile";
import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  fsyncSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  realpathSync,
  rmSync,
  writeSync,
  unlinkSync,
} from "node:fs";
import { lstat, mkdir, open, realpath, rm, stat } from "node:fs/promises";
import { basename, dirname, resolve } from "node:path";

import {
  MAX_ACTIVE_OBJECT_READS,
  RuntimeObjectIntegrityError,
  objectByteRange,
  objectIntegrityError,
  sealObjectFile,
  sealedFileIdentity,
  publishObject,
  publishObjectSync,
  verifyObjectResponse,
  type VerifiedObjectResponse,
} from "./runtime-object-files";
import { HostRuntimeEventError } from "./host-runtime-errors";
import { SupervisorError } from "./types";
import {
  RetryableUploadInterruptedError,
  isStreamAbortError,
} from "./upload-failure-classification";
import type { RuntimeObjectSealOutcome } from "../../runtime/workspace-output-verification";
import { encodeSessionContent } from "./session-content-json";
import { readStableRegularFile, type ConfinedReadFailureReason } from "./prompt-confinement";

export const MAX_RUNTIME_OBJECT_BYTES = 26_214_400;

/** Deterministic RFC-4122-shaped UUIDv5 derived from base objectId and prompt commandId. */
export function deterministicRevisionObjectId(
  objectId: string,
  commandId: string,
): string {
  const hash = createHash("sha256")
    .update("maister.runtime-object-revision.v1\0")
    .update(objectId)
    .update("\0")
    .update(commandId)
    .digest();
  hash[6] = (hash[6] & 0x0f) | 0x50;
  hash[8] = (hash[8] & 0x3f) | 0x80;
  const hex = hash.subarray(0, 16).toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

export type RuntimeObjectPublicMetadata = {
  objectId: string;
  kind: string;
  logicalName: string;
  mimeType: string;
  sizeBytes: number | null;
  sha256: string | null;
  generation: number;
  retentionClass: string;
  state: HostRuntimeObjectRow["state"];
  createdAt: string;
  sealedAt: string | null;
  expiresAt: string | null;
  deletedAt: string | null;
};

function publicMetadata(
  row: HostRuntimeObjectRow,
): RuntimeObjectPublicMetadata {
  return {
    objectId: row.id,
    kind: row.kind,
    logicalName: row.logicalName,
    mimeType: row.mimeType,
    sizeBytes: row.sizeBytes,
    sha256: row.sha256,
    generation: row.generation,
    retentionClass: row.retentionClass,
    state: row.state,
    createdAt: row.createdAt,
    sealedAt: row.sealedAt,
    expiresAt: row.expiresAt,
    deletedAt: row.deletedAt,
  };
}

function objectPath(
  root: string,
  objectId: string,
  generation: number,
): string {
  const path = resolve(root, `${objectId}.${generation}`);

  if (
    dirname(path) !== resolve(root) ||
    basename(path) !== `${objectId}.${generation}`
  ) {
    throw new SupervisorError(
      "PRECONDITION",
      "runtime object identifier is invalid",
      {
        details: { reason: "runtime_object_missing" },
      },
    );
  }

  return path;
}

function requireObject(
  state: HostState,
  objectId: string,
): HostRuntimeObjectRow {
  const object = state.getRuntimeObject(objectId);

  if (!object) {
    throw new SupervisorError("PRECONDITION", "runtime object is missing", {
      details: { reason: "runtime_object_missing" },
    });
  }

  return object;
}

export class RuntimeObjectRegistry {
  private activeReads = 0;
  private readonly upgrading = new Set<string>();
  constructor(
    private readonly state: HostState,
    private readonly root: string,
    private readonly now: () => Date = () => new Date(),
    private readonly logger?: Logger,
  ) {}

  /** Finish tombstoned deletions and discard interrupted upload spools before
   * the host accepts traffic. A crash between a durable intent and its file
   * effect must neither strand charged bytes nor block the retried command;
   * producer paths stay untouched because their owners are prompt receipts. */
  recoverAfterRestart(): {
    deletionsFinished: number;
    partialsDiscarded: number;
  } {
    let deletionsFinished = 0;
    let partialsDiscarded = 0;

    for (const object of this.objectsInState("deleting")) {
      const file = this.state.getRuntimeFile(`object:${object.id}`);

      rmSync(object.privatePath, { force: true });
      if (file?.temporaryPath) rmSync(file.temporaryPath, { force: true });
      this.state.updateRuntimeObject(object.id, {
        state: "deleted",
        sizeBytes: object.sizeBytes,
        sha256: object.sha256,
        sealedAt: object.sealedAt,
        deletedAt: this.now().toISOString(),
        lastError: null,
      });
      this.state.releaseRuntimeFile(`object:${object.id}`);
      deletionsFinished += 1;
    }
    for (const object of this.objectsInState("pending")) {
      const partial = `${object.privatePath}.${object.generation}.partial`;

      if (object.producerPath !== null) continue;
      if (entryExists(partial)) {
        rmSync(partial, { force: true });
        this.state.recordRuntimeFileBytes(`object:${object.id}`, 0);
        partialsDiscarded += 1;
      }
      // ADR-245: If the process crashed after atomic rename (`publishObject`)
      // before SQLite marked the row `available`, verify the published file's
      // size + SHA-256 and reconcile it cleanly so receipt recovery completes.
      if (
        entryExists(object.privatePath) &&
        object.sizeBytes !== null &&
        object.sha256 !== null
      ) {
        const verified = this.verifyPublishedFileSync(
          object.privatePath,
          object.sizeBytes,
          object.sha256,
        );

        if (verified) {
          this.state.sealRuntimeObject(
            object.id,
            {
              ...verified,
              state: "available",
              sizeBytes: object.sizeBytes,
              sha256: object.sha256,
              sealedAt: this.now().toISOString(),
              deletedAt: null,
              lastError: null,
            },
            `object:${object.id}`,
            object.sizeBytes,
          );
        } else {
          rmSync(object.privatePath, { force: true });
          this.state.recordRuntimeFileBytes(`object:${object.id}`, 0);
        }
      }
    }

    return { deletionsFinished, partialsDiscarded };
  }

  private verifyPublishedFileSync(
    filePath: string,
    expectedSize: number,
    expectedSha256: string,
  ): ReturnType<typeof sealedFileIdentity> | null {
    let fd: number | undefined;
    const openFlags =
      constants.O_RDONLY |
      (process.platform === "win32"
        ? 0
        : constants.O_NOFOLLOW | constants.O_NONBLOCK);

    try {
      const expectedRoot = realpathSync(this.root);
      const expectedReal = resolve(expectedRoot, basename(filePath));
      const link = lstatSync(filePath, { bigint: true });

      if (link.isSymbolicLink() || !link.isFile() || link.nlink !== 1n) {
        return null;
      }
      if (realpathSync(filePath) !== expectedReal) return null;
      fd = openSync(filePath, openFlags);
      const stats = fstatSync(fd, { bigint: true });

      if (
        !stats.isFile() ||
        stats.nlink !== 1n ||
        stats.dev !== link.dev ||
        stats.ino !== link.ino ||
        stats.size !== BigInt(expectedSize)
      ) {
        return null;
      }
      const hash = createHash("sha256");
      const buf = Buffer.allocUnsafe(64 * 1024);
      let total = 0;

      for (;;) {
        const n = readSync(fd, buf, 0, buf.length, null);

        if (n === 0) break;
        total += n;
        if (total > expectedSize) return null;
        hash.update(buf.subarray(0, n));
      }
      const after = fstatSync(fd, { bigint: true });
      const current = lstatSync(filePath, { bigint: true });

      if (
        total !== expectedSize ||
        hash.digest("hex") !== expectedSha256 ||
        !after.isFile() ||
        after.nlink !== 1n ||
        after.dev !== stats.dev ||
        after.ino !== stats.ino ||
        after.size !== stats.size ||
        after.mtimeNs !== stats.mtimeNs ||
        after.ctimeNs !== stats.ctimeNs ||
        current.isSymbolicLink() ||
        !current.isFile() ||
        current.nlink !== 1n ||
        current.dev !== stats.dev ||
        current.ino !== stats.ino ||
        realpathSync(filePath) !== expectedReal
      ) {
        return null;
      }

      return sealedFileIdentity(after);
    } catch {
      return null;
    } finally {
      if (fd !== undefined) {
        try {
          closeSync(fd);
        } catch {
          // ignore close error on recovery check
        }
      }
    }
  }

  private *objectsInState(
    state: HostRuntimeObjectRow["state"],
  ): Generator<HostRuntimeObjectRow> {
    let afterId = "";

    for (;;) {
      const page = this.state.runtimeObjectsByState(state, afterId, 100);

      if (page.length === 0) return;
      yield* page;
      afterId = page[page.length - 1].id;
    }
  }

  /** Publishes a bounded producer segment before its synchronous SQLite event. */
  captureSessionContent(input: {
    runId: string;
    assignmentId: string;
    assignmentEpoch: number;
    hostSessionId: string;
    funding: RuntimeFileFunding;
    payload: Record<string, unknown>;
  }): RuntimeObjectPublicMetadata {
    let sizeBytes = 0;

    for (const chunk of encodeSessionContent(input.payload))
      sizeBytes += chunk.byteLength;

    return this.captureProducerBytes({
      ...input,
      logicalName: "session-content.json",
      mimeType: "application/json",
      sizeBytes,
      chunks: () => encodeSessionContent(input.payload),
    });
  }

  captureCommandResponse(input: {
    runId: string;
    assignmentId: string;
    assignmentEpoch: number;
    hostSessionId: string;
    commandId: string;
    requestSha256: string;
    response: unknown;
    funding: RuntimeFileFunding;
  }): ImmutableObjectReference {
    return this.captureCommandJson({
      ...input,
      logicalName: "command-response.v2.json",
      payload: {
        schema: "maister.command-response.v2",
        commandId: input.commandId,
        hostSessionId: input.hostSessionId,
        requestSha256: input.requestSha256,
        response: input.response,
      },
    });
  }

  captureCommandOutput(input: {
    manifest: CommandOutputManifestV2;
    funding: RuntimeFileFunding;
  }): ImmutableObjectReference {
    return this.captureCommandJson({
      ...input.manifest,
      funding: input.funding,
      logicalName: "command-output.v2.json",
      payload: input.manifest,
    });
  }

  private captureCommandJson(input: {
    runId: string;
    assignmentId: string;
    assignmentEpoch: number;
    hostSessionId: string;
    funding: RuntimeFileFunding;
    logicalName: string;
    payload: Record<string, unknown>;
  }): ImmutableObjectReference {
    let sizeBytes = 0;

    for (const chunk of encodeSessionContent(input.payload))
      sizeBytes += chunk.byteLength;
    const object = this.captureProducerBytes({
      ...input,
      mimeType: "application/json",
      sizeBytes,
      chunks: () => encodeSessionContent(input.payload),
    });

    if (object.sizeBytes === null || object.sha256 === null) {
      throw new SupervisorError(
        "ACP_PROTOCOL",
        "command output object was not sealed",
        {
          details: { reason: "required_output_incomplete" },
        },
      );
    }

    return {
      objectId: object.objectId,
      generation: object.generation,
      sizeBytes: object.sizeBytes,
      sha256: object.sha256,
    };
  }

  captureStdoutSegment(input: {
    runId: string;
    assignmentId: string;
    assignmentEpoch: number;
    hostSessionId: string;
    funding: RuntimeFileFunding;
    descriptor: number;
    sizeBytes: number;
  }): RuntimeObjectPublicMetadata {
    return this.captureProducerBytes({
      ...input,
      logicalName: "stdout-overflow.ndjson",
      mimeType: "application/x-ndjson",
      chunks: () => readCapturedBytes(input.descriptor, input.sizeBytes),
    });
  }

  private captureProducerBytes(input: {
    runId: string;
    assignmentId: string;
    assignmentEpoch: number;
    hostSessionId: string;
    logicalName: string;
    mimeType: string;
    chunks: () => Iterable<Uint8Array>;
    sizeBytes: number;
    funding: RuntimeFileFunding;
  }): RuntimeObjectPublicMetadata {
    const objectId = randomUUID();
    const privatePath = objectPath(this.root, objectId, 1);
    const temporary = `${privatePath}.tmp`;
    const timestamp = this.now().toISOString();
    const hash = createHash("sha256");
    let sizeBytes = 0;
    let identity: ReturnType<typeof sealedFileIdentity>;

    mkdirSync(this.root, { recursive: true, mode: 0o700 });
    this.state.reserveRuntimeFile(
      {
        fileId: `object:${objectId}`,
        privatePath,
        temporaryPath: temporary,
        kind: "object",
        walletId:
          input.funding.kind === "regular" ? null : input.funding.walletId,
        capacityBytes: input.sizeBytes,
        writtenBytes: 0,
        sealed: false,
      },
      input.funding,
    );
    const descriptor = openSync(temporary, "wx", 0o600);

    try {
      for (const chunk of input.chunks()) {
        if (sizeBytes + chunk.byteLength > 2_097_152) {
          throw new SupervisorError(
            "ACP_PROTOCOL",
            "session output segment exceeds its byte limit",
            {
              details: { reason: "required_output_incomplete" },
            },
          );
        }
        let written = 0;

        while (written < chunk.byteLength) {
          const count = writeSync(
            descriptor,
            chunk,
            written,
            chunk.byteLength - written,
          );

          if (count === 0)
            throw new SupervisorError(
              "EXECUTOR_UNAVAILABLE",
              "session content storage made no progress",
              { details: { reason: "required_output_incomplete" } },
            );
          written += count;
        }
        hash.update(chunk);
        sizeBytes += chunk.byteLength;
      }
      fsyncSync(descriptor);
      identity = sealedFileIdentity(fstatSync(descriptor, { bigint: true }));
    } catch (error) {
      this.state.reportRuntimeStorageFailure(error);
      if (this.state.runtimeStorageAvailable()) {
        unlinkSync(temporary);
        this.state.releaseRuntimeFile(`object:${objectId}`);
      }
      throw error;
    } finally {
      closeSync(descriptor);
    }
    try {
      publishObjectSync(temporary, privatePath);
    } catch (error) {
      this.state.reportRuntimeStorageFailure(error);
      throw error;
    }
    this.state.sealCapturedRuntimeObject(
      {
        id: objectId,
        runId: input.runId,
        assignmentId: input.assignmentId,
        assignmentEpoch: input.assignmentEpoch,
        hostSessionId: input.hostSessionId,
        kind: "raw_transcript",
        logicalName: input.logicalName,
        mimeType: input.mimeType,
        sizeBytes,
        sha256: hash.digest("hex"),
        generation: 1,
        retentionClass: "run",
        state: "available",
        privatePath,
        ...identity,
        producerPath: null,
        createdAt: timestamp,
        sealedAt: timestamp,
        expiresAt: null,
        deletedAt: null,
        lastError: null,
      },
      `object:${objectId}`,
      sizeBytes,
    );

    return publicMetadata(requireObject(this.state, objectId));
  }

  async reserve(input: {
    runId: string;
    assignmentId: string;
    assignmentEpoch: number;
    payload: ReserveRuntimeObjectPayload;
  }): Promise<RuntimeObjectPublicMetadata> {
    const existing = this.state.getRuntimeObject(input.payload.objectId);

    if (existing) {
      if (
        existing.runId !== input.runId ||
        existing.assignmentId !== input.assignmentId ||
        existing.assignmentEpoch !== input.assignmentEpoch ||
        existing.kind !== input.payload.kind ||
        existing.logicalName !== input.payload.logicalName ||
        existing.mimeType !== input.payload.mimeType ||
        existing.sizeBytes !== input.payload.sizeBytes ||
        existing.sha256 !== input.payload.sha256 ||
        existing.generation !== input.payload.generation ||
        existing.retentionClass !== input.payload.retentionClass ||
        existing.expiresAt !== (input.payload.expiresAt ?? null)
      ) {
        throw new SupervisorError(
          "PRECONDITION",
          "runtime object id is already bound to different metadata",
          { details: { reason: "command_invariant_conflict" } },
        );
      }

      return publicMetadata(existing);
    }
    await mkdir(this.root, { recursive: true });
    const createdAt = this.now().toISOString();

    this.state.reserveRuntimeObject(
      {
        id: input.payload.objectId,
        runId: input.runId,
        assignmentId: input.assignmentId,
        assignmentEpoch: input.assignmentEpoch,
        hostSessionId: null,
        kind: input.payload.kind,
        logicalName: input.payload.logicalName,
        mimeType: input.payload.mimeType,
        sizeBytes: input.payload.sizeBytes,
        sha256: input.payload.sha256,
        generation: input.payload.generation,
        retentionClass: input.payload.retentionClass,
        state: "pending",
        privatePath: objectPath(
          this.root,
          input.payload.objectId,
          input.payload.generation,
        ),
        producerPath: null,
        sealedDevice: null,
        sealedInode: null,
        createdAt,
        sealedAt: null,
        expiresAt: input.payload.expiresAt ?? null,
        deletedAt: null,
        lastError: null,
      },
      2 * input.payload.sizeBytes,
      { kind: "regular" },
    );

    return publicMetadata(requireObject(this.state, input.payload.objectId));
  }

  async allocateOutput(input: {
    runId: string;
    assignmentId: string;
    assignmentEpoch: number;
    hostSessionId: string;
    walletId: string;
    binding: RuntimeObjectOutputBinding;
  }): Promise<{ metadata: RuntimeObjectPublicMetadata; path: string }> {
    const existing = this.state.getRuntimeObject(input.binding.objectId);

    if (existing) {
      if (
        existing.runId !== input.runId ||
        existing.assignmentId !== input.assignmentId ||
        existing.assignmentEpoch !== input.assignmentEpoch ||
        existing.hostSessionId !== input.hostSessionId ||
        existing.kind !== input.binding.kind ||
        existing.logicalName !== input.binding.logicalName ||
        existing.mimeType !== input.binding.mimeType ||
        existing.generation !== input.binding.generation ||
        existing.retentionClass !== input.binding.retentionClass ||
        existing.expiresAt !== (input.binding.expiresAt ?? null)
      ) {
        throw new SupervisorError(
          "PRECONDITION",
          "runtime output object id is already bound to different metadata",
          { details: { reason: "command_invariant_conflict" } },
        );
      }

      return {
        metadata: publicMetadata(existing),
        path: existing.producerPath ?? existing.privatePath,
      };
    }

    await mkdir(this.root, { recursive: true });
    const createdAt = this.now().toISOString();
    const privatePath = objectPath(
      this.root,
      input.binding.objectId,
      input.binding.generation,
    );

    this.state.reserveRuntimeObject(
      {
        id: input.binding.objectId,
        runId: input.runId,
        assignmentId: input.assignmentId,
        assignmentEpoch: input.assignmentEpoch,
        hostSessionId: input.hostSessionId,
        kind: input.binding.kind,
        logicalName: input.binding.logicalName,
        mimeType: input.binding.mimeType,
        sizeBytes: null,
        sha256: null,
        generation: input.binding.generation,
        retentionClass: input.binding.retentionClass,
        state: "pending",
        privatePath,
        producerPath: `${privatePath}.producer`,
        sealedDevice: null,
        sealedInode: null,
        createdAt,
        sealedAt: null,
        expiresAt: input.binding.expiresAt ?? null,
        deletedAt: null,
        lastError: null,
      },
      2 * MAX_RUNTIME_OBJECT_BYTES,
      { kind: "wallet", walletId: input.walletId },
    );

    return {
      metadata: publicMetadata(
        requireObject(this.state, input.binding.objectId),
      ),
      path: `${privatePath}.producer`,
    };
  }

  async sealOutput(input: {
    objectId: string;
    hostSessionId: string;
  }): Promise<RuntimeObjectPublicMetadata> {
    const object = requireObject(this.state, input.objectId);

    if (object.hostSessionId !== input.hostSessionId) {
      throw new SupervisorError(
        "FENCED",
        "runtime output object belongs to a different host session",
        { details: { reason: "assignment_fenced" } },
      );
    }
    if (object.state === "available") return publicMetadata(object);
    if (object.state !== "pending") {
      throw new SupervisorError(
        "PRECONDITION",
        `runtime output object cannot be sealed from state ${object.state}`,
        { details: { reason: "runtime_object_missing" } },
      );
    }

    const writerToken = randomUUID();

    this.state.claimRuntimeFileWriter(`object:${object.id}`, writerToken);
    try {
      const seal = await sealObjectFile({
        path: object.producerPath ?? object.privatePath,
        destinationPath: object.privatePath,
        temporaryPath: `${object.privatePath}.${object.generation}.partial`,
        maxBytes: MAX_RUNTIME_OBJECT_BYTES,
      });
      const sealed = this.state.updateRuntimeObject(object.id, {
        ...seal,
        state: "available",
        sealedAt: this.now().toISOString(),
        deletedAt: null,
        lastError: null,
      });

      this.state.sealRuntimeFile(
        `object:${object.id}`,
        object.producerPath ? 2 * seal.sizeBytes : seal.sizeBytes,
      );
      this.logger?.debug(
        {
          objectId: object.id,
          generation: object.generation,
          sizeBytes: seal.sizeBytes,
        },
        "runtime-output-sealed",
      );

      return publicMetadata(sealed);
    } catch (error) {
      this.logger?.warn(
        {
          objectId: object.id,
          generation: object.generation,
          reason:
            error instanceof SupervisorError
              ? error.details?.reason
              : "runtime_storage_unavailable",
        },
        "runtime-output-seal-failed",
      );
      this.state.reportRuntimeStorageFailure(error);
      throw error;
    } finally {
      if (this.state.runtimeStorageAvailable())
        this.state.releaseRuntimeFileWriter(`object:${object.id}`, writerToken);
    }
  }

  async sealOutputRevision(input: {
    objectId: string;
    hostSessionId: string;
    commandId: string;
    previousObjectId?: string;
    previousSha256?: string;
  }): Promise<Omit<RuntimeObjectSealOutcome, "metadata"> & { metadata?: RuntimeObjectPublicMetadata }> {
    const object = requireObject(this.state, input.objectId);
    if (object.hostSessionId !== input.hostSessionId) {
      throw new SupervisorError(
        "FENCED",
        "runtime output object belongs to a different host session",
        { details: { reason: "assignment_fenced" } },
      );
    }

    const classifyError = (
      error: unknown,
    ): Omit<RuntimeObjectSealOutcome, "metadata"> => {
      if (
        error instanceof HostRuntimeEventError ||
        (error instanceof SupervisorError &&
          (error.code === "EXECUTOR_UNAVAILABLE" ||
            error.details?.reason === "runtime_storage_unavailable"))
      ) {
        const reason =
          error instanceof SupervisorError && typeof error.details?.reason === "string"
            ? error.details.reason
            : "runtime_storage_unavailable";
        this.logger?.error(
          { objectId: object.id, commandId: input.commandId, errorCode: reason },
          "runtime-output-revision-storage-unavailable",
        );
        return { objectId: object.id, status: "storage_unavailable", reason };
      }
      if (error instanceof SupervisorError) {
        const reason =
          typeof error.details?.reason === "string"
            ? error.details.reason
            : "runtime_object_invalid";
        const status = reason === "runtime_object_missing" ? "missing" : "invalid";
        this.logger?.warn(
          { objectId: object.id, commandId: input.commandId, status, reason },
          "runtime-output-revision-failed",
        );
        return { objectId: object.id, status, reason };
      }
      this.state.reportRuntimeStorageFailure(error);
      return {
        objectId: object.id,
        status: "storage_unavailable",
        reason: "runtime_storage_unavailable",
      };
    };

    if (object.state === "pending") {
      try {
        const metadata = await this.sealOutput({
          objectId: object.id,
          hostSessionId: input.hostSessionId,
        });
        this.logger?.debug(
          { objectId: object.id, status: "sealed", sizeBytes: metadata.sizeBytes },
          "runtime-output-revision-outcome",
        );
        return { objectId: object.id, status: "sealed", metadata };
      } catch (error) {
        return classifyError(error);
      }
    }

    if (object.state !== "available") {
      return {
        objectId: object.id,
        status: "invalid",
        reason: `invalid_state_${object.state}`,
      };
    }

    const revisionObjectId = deterministicRevisionObjectId(
      object.id,
      input.commandId,
    );
    const existingRevision = this.state.getRuntimeObject(revisionObjectId);
    if (existingRevision?.state === "available") {
      const metadata = publicMetadata(existingRevision);
      return {
        objectId: object.id,
        status: "revision_sealed",
        revisionObjectId,
        metadata,
      };
    }

    const producerPath = object.producerPath ?? object.privatePath;
    let detailedReason: ConfinedReadFailureReason | null = null;
    let readResult;
    try {
      readResult = await readStableRegularFile({
        filePath: producerPath,
        maxBytes: MAX_RUNTIME_OBJECT_BYTES,
        requireSingleLink: true,
        computeSha256: true,
        onFailure: (reason) => {
          throw new SupervisorError("PRECONDITION", `producer read failed: ${reason}`, {
            details: {
              reason:
                reason === "unsupported_representation"
                  ? "runtime_object_too_large"
                  : "runtime_object_integrity_mismatch",
            },
          });
        },
        onDetailedFailure: (reason) => {
          detailedReason = reason;
          throw new SupervisorError(
            "PRECONDITION",
            `producer read failed: ${reason}`,
            {
              details: {
                reason:
                  reason === "not_found"
                    ? "runtime_object_missing"
                    : reason === "too_large"
                      ? "runtime_object_too_large"
                      : "runtime_object_integrity_mismatch",
              },
            },
          );
        },
      });
    } catch (error) {
      if (detailedReason === "not_found") {
        return {
          objectId: object.id,
          status: "missing",
          reason: "runtime_object_missing",
        };
      }
      return classifyError(error);
    }

    const baselineSha = input.previousSha256 ?? object.sha256;
    if (baselineSha !== null && readResult.sha256 === baselineSha) {
      const priorObj = input.previousObjectId
        ? this.state.getRuntimeObject(input.previousObjectId) ?? object
        : object;
      const metadata = publicMetadata(priorObj);
      this.logger?.debug(
        {
          objectId: object.id,
          revisionObjectId: priorObj.id === object.id ? undefined : priorObj.id,
          status: "already_sealed",
          sizeBytes: metadata.sizeBytes,
        },
        "runtime-output-revision-outcome",
      );
      return {
        objectId: object.id,
        status: "already_sealed",
        ...(priorObj.id !== object.id ? { revisionObjectId: priorObj.id } : {}),
        metadata,
      };
    }

    try {
      await this.reserve({
        runId: object.runId,
        assignmentId: object.assignmentId,
        assignmentEpoch: object.assignmentEpoch,
        payload: {
          objectId: revisionObjectId,
          kind: object.kind as ReserveRuntimeObjectPayload["kind"],
          logicalName: object.logicalName,
          mimeType: object.mimeType,
          retentionClass: object.retentionClass as ReserveRuntimeObjectPayload["retentionClass"],
          ...(object.expiresAt ? { expiresAt: object.expiresAt } : {}),
          generation: 1,
          sizeBytes: readResult.byteSize,
          sha256: readResult.sha256,
        },
      });
      const sealed = await this.upload({
        objectId: revisionObjectId,
        assignmentId: object.assignmentId,
        assignmentEpoch: object.assignmentEpoch,
        generation: 1,
        sha256: readResult.sha256,
        sizeBytes: readResult.byteSize,
        chunks: (async function* () {
          yield readResult.bytes;
        })(),
      });
      this.logger?.debug(
        {
          objectId: object.id,
          revisionObjectId,
          status: "revision_sealed",
          sizeBytes: sealed.sizeBytes,
        },
        "runtime-output-revision-outcome",
      );
      return {
        objectId: object.id,
        status: "revision_sealed",
        revisionObjectId,
        metadata: sealed,
      };
    } catch (error) {
      return classifyError(error);
    }
  }

  async discardPendingOutputs(input: {
    objectIds: readonly string[];
    hostSessionId: string;
  }): Promise<void> {
    for (const objectId of input.objectIds) {
      const object = this.state.getRuntimeObject(objectId);

      if (
        !object ||
        object.hostSessionId !== input.hostSessionId ||
        object.state !== "pending"
      ) {
        continue;
      }
      await rm(object.privatePath, { force: true });
      if (object.producerPath) await rm(object.producerPath, { force: true });
      this.state.releaseRuntimeFile(`object:${objectId}`);
      this.state.deleteRuntimeObject(objectId);
    }
  }

  metadata(objectId: string): RuntimeObjectPublicMetadata {
    return publicMetadata(requireObject(this.state, objectId));
  }

  async upload(input: {
    objectId: string;
    assignmentId: string;
    assignmentEpoch: number;
    generation: number;
    sizeBytes: number;
    sha256: string;
    chunks: AsyncIterable<Uint8Array>;
  }): Promise<RuntimeObjectPublicMetadata> {
    const object = requireObject(this.state, input.objectId);

    if (
      object.assignmentId !== input.assignmentId ||
      object.assignmentEpoch !== input.assignmentEpoch ||
      object.generation !== input.generation ||
      object.sizeBytes !== input.sizeBytes ||
      object.sha256 !== input.sha256
    ) {
      throw new SupervisorError(
        "FENCED",
        "runtime object upload fence is stale",
        {
          details: { reason: "assignment_fenced" },
        },
      );
    }
    if (object.state === "available") {
      if (
        object.sizeBytes === input.sizeBytes &&
        object.sha256 === input.sha256
      ) {
        return publicMetadata(object);
      }
      throw new SupervisorError(
        "PRECONDITION",
        "runtime object upload differs from sealed metadata",
        { details: { reason: "command_invariant_conflict" } },
      );
    }
    if (object.state !== "pending") {
      throw new SupervisorError(
        "PRECONDITION",
        "runtime object cannot accept content",
        {
          details: { reason: "runtime_object_missing" },
        },
      );
    }
    if (input.sizeBytes > MAX_RUNTIME_OBJECT_BYTES) {
      throw new SupervisorError(
        "PRECONDITION",
        "runtime object content size is invalid",
        {
          details: { reason: "runtime_object_integrity_mismatch" },
        },
      );
    }
    await mkdir(this.root, { recursive: true });
    const temporary = `${object.privatePath}.${input.generation}.partial`;
    let identity: ReturnType<typeof sealedFileIdentity>;
    const digest = createHash("sha256");
    let receivedBytes = 0;

    const writerToken = randomUUID();

    this.state.claimRuntimeFileWriter(`object:${object.id}`, writerToken);
    try {
      try {
        // Under the fenced writer lock, clear any stale partial from an aborted prior attempt.
        await rm(temporary, { force: true });
        this.state.recordRuntimeFileBytes(`object:${object.id}`, 0);
        const handle = await open(temporary, "wx", 0o600);

        try {
          const iterator = input.chunks[Symbol.asyncIterator]();
          let iteratorDone = false;

          try {
            for (;;) {
              let next: IteratorResult<Uint8Array>;

              try {
                next = await iterator.next();
              } catch (streamError) {
                if (isStreamAbortError(streamError)) {
                  throw new RetryableUploadInterruptedError(
                    "runtime object upload stream aborted before completion",
                  );
                }
                throw streamError;
              }
              if (next.done) {
                iteratorDone = true;
                break;
              }
              const bytes = Buffer.from(next.value);

              receivedBytes += bytes.byteLength;
              if (
                receivedBytes > input.sizeBytes ||
                receivedBytes > MAX_RUNTIME_OBJECT_BYTES
              ) {
                throw new SupervisorError(
                  "PRECONDITION",
                  "runtime object content exceeds its declared size",
                  { details: { reason: "runtime_object_integrity_mismatch" } },
                );
              }
              digest.update(bytes);
              let offset = 0;

              while (offset < bytes.byteLength) {
                const written = await handle.write(
                  bytes,
                  offset,
                  bytes.byteLength - offset,
                );

                if (written.bytesWritten === 0)
                  throw new HostRuntimeEventError(
                    "runtime_storage_unavailable",
                    "runtime object upload storage made no progress",
                  );
                offset += written.bytesWritten;
              }
              this.state.recordRuntimeFileBytes(
                `object:${object.id}`,
                receivedBytes,
              );
            }
          } finally {
            if (!iteratorDone && typeof iterator.return === "function") {
              await iterator.return().catch(() => {});
            }
          }
          if (receivedBytes < input.sizeBytes) {
            throw new RetryableUploadInterruptedError(
              "runtime object upload stream ended before its declared length",
            );
          }
          await handle.sync();
          identity = sealedFileIdentity(await handle.stat({ bigint: true }));
        } finally {
          await handle.close();
        }
        const actualDigest = digest.digest("hex");

        if (actualDigest !== input.sha256) {
          throw new SupervisorError(
            "PRECONDITION",
            "runtime object content does not match its declared checksum",
            { details: { reason: "runtime_object_integrity_mismatch" } },
          );
        }
        await publishObject(temporary, object.privatePath);
        const written = await stat(object.privatePath);

        if (written.size !== input.sizeBytes) {
          throw objectIntegrityError();
        }
      } catch (error) {
        if (!(error instanceof RetryableUploadInterruptedError)) {
          this.state.reportRuntimeStorageFailure(error);
        }
        if (this.state.runtimeStorageAvailable()) {
          await rm(temporary, { force: true });
          this.state.recordRuntimeFileBytes(`object:${object.id}`, 0);
        }
        throw error;
      }
      const sealed = this.state.updateRuntimeObject(object.id, {
        ...identity,
        state: "available",
        sizeBytes: input.sizeBytes,
        sha256: input.sha256,
        sealedAt: this.now().toISOString(),
        deletedAt: null,
        lastError: null,
      });

      this.state.sealRuntimeFile(`object:${object.id}`, input.sizeBytes);

      return publicMetadata(sealed);
    } finally {
      if (this.state.runtimeStorageAvailable())
        this.state.releaseRuntimeFileWriter(`object:${object.id}`, writerToken);
    }
  }

  async read(
    objectId: string,
    rangeHeader?: string,
    signal?: AbortSignal,
  ): Promise<
    VerifiedObjectResponse & { metadata: RuntimeObjectPublicMetadata }
  > {
    let object = requireObject(this.state, objectId);

    this.requireAvailable(object);
    if (object.sizeBytes === null || object.sha256 === null)
      throw objectIntegrityError();
    const range = objectByteRange(object.sizeBytes, rangeHeader);

    if (
      this.activeReads >= MAX_ACTIVE_OBJECT_READS ||
      this.upgrading.has(objectId)
    )
      throw new HostRuntimeEventError(
        "command_in_progress",
        "runtime object verification is busy; retry the read",
      );
    this.activeReads += 1;
    const fileId = `spool:${randomUUID()}`;
    const spoolPath = resolve(this.root, `${randomUUID()}.response`);
    let reserved = false;
    const release = (): void => {
      this.activeReads -= 1;
      if (reserved) this.state.releaseRuntimeSpool(fileId);
    };

    try {
      this.state.reserveRuntimeFile(
        {
          fileId,
          privatePath: spoolPath,
          temporaryPath: null,
          kind: "spool",
          walletId: null,
          capacityBytes: range.length,
          writtenBytes: 0,
          sealed: false,
        },
        { kind: "regular" },
      );
      reserved = true;
      // Version 12 had no durable inode identity. Establish it only from a
      // verified copy of the existing sealed representation, never from stat alone.
      if (object.sealedDevice === null || object.sealedInode === null) {
        this.upgrading.add(objectId);
        const upgradeId = `spool:${randomUUID()}`;
        const temporaryPath = resolve(this.root, `${randomUUID()}.upgrade`);
        let upgradeReserved = false;

        try {
          this.state.reserveRuntimeFile(
            {
              fileId: upgradeId,
              privatePath: temporaryPath,
              temporaryPath: null,
              kind: "spool",
              walletId: null,
              capacityBytes: object.sizeBytes,
              writtenBytes: 0,
              sealed: false,
            },
            { kind: "regular" },
          );
          upgradeReserved = true;
          const seal = await sealObjectFile({
            path: object.privatePath,
            destinationPath: object.privatePath,
            temporaryPath,
            maxBytes: MAX_RUNTIME_OBJECT_BYTES,
            expected: { sizeBytes: object.sizeBytes, sha256: object.sha256 },
          });

          object = this.state.updateRuntimeObject(objectId, {
            ...object,
            ...seal,
          });
        } finally {
          this.upgrading.delete(objectId);
          if (upgradeReserved) this.state.releaseRuntimeSpool(upgradeId);
        }
      }
      if (
        object.sealedDevice === null ||
        object.sealedInode === null ||
        object.sizeBytes === null ||
        object.sha256 === null
      )
        throw objectIntegrityError();
      const response = await verifyObjectResponse({
        path: object.privatePath,
        spoolPath,
        identity: {
          sealedDevice: object.sealedDevice,
          sealedInode: object.sealedInode,
        },
        sizeBytes: object.sizeBytes,
        sha256: object.sha256,
        range,
        signal,
      });

      try {
        this.state.recordRuntimeFileBytes(fileId, range.length);
      } catch (error) {
        const closed = once(response.stream, "close");

        response.stream.destroy();
        await closed;
        throw error;
      }
      response.stream.once("close", () => {
        try {
          release();
        } catch (error) {
          this.state.reportRuntimeStorageFailure(
            new HostRuntimeEventError(
              "runtime_storage_unavailable",
              "runtime response spool cleanup failed",
              { cause: error },
            ),
          );
        }
      });
      this.logger?.debug(
        {
          objectId,
          generation: object.generation,
          expectedBytes: object.sizeBytes,
          observedBytes: object.sizeBytes,
          responseBytes: range.length,
          hashAgreement: true,
        },
        "runtime-object-read-verified",
      );

      return { ...response, metadata: publicMetadata(object) };
    } catch (error) {
      release();
      if (
        error instanceof SupervisorError &&
        (error.details?.reason === "runtime_object_missing" ||
          error.details?.reason === "runtime_object_integrity_mismatch")
      ) {
        this.logger?.warn(
          {
            objectId,
            generation: object.generation,
            expectedBytes: object.sizeBytes,
            observedBytes:
              error instanceof RuntimeObjectIntegrityError
                ? error.observedBytes
                : null,
            hashAgreement:
              error instanceof RuntimeObjectIntegrityError
                ? error.hashAgreement
                : null,
            reason: error.details.reason,
          },
          "runtime-object-verification-failed",
        );
        this.state.failRuntimeObject(
          objectId,
          error.details.reason === "runtime_object_missing"
            ? "missing"
            : "corrupt",
        );
      }
      this.state.reportRuntimeStorageFailure(error);
      throw error;
    }
  }

  private requireAvailable(object: HostRuntimeObjectRow): void {
    if (object.state === "corrupt") throw objectIntegrityError();
    if (object.state !== "available")
      throw new SupervisorError(
        "PRECONDITION",
        "runtime object content is unavailable",
        {
          details: { reason: "runtime_object_missing" },
        },
      );
  }

  // Prompt references never disclose this path to a caller. The execution host
  // resolves the opaque object only after proving that it belongs to the live
  // run and the exact assignment epoch that owns the session.
  async resolvePromptReference(input: {
    objectId: string;
    runId: string;
    assignmentId: string;
    assignmentEpoch: number;
    expectedKind: ReserveRuntimeObjectPayload["kind"];
    expectedGeneration?: number;
    imageByteBudget?: number;
  }): Promise<{
    metadata: RuntimeObjectPublicMetadata;
    path: string;
    imageBytes?: Buffer;
  }> {
    const object = requireObject(this.state, input.objectId);

    if (
      object.runId !== input.runId ||
      object.assignmentId !== input.assignmentId ||
      object.assignmentEpoch !== input.assignmentEpoch ||
      (input.expectedGeneration !== undefined &&
        object.generation !== input.expectedGeneration)
    ) {
      throw new SupervisorError(
        "FENCED",
        "runtime object does not belong to the prompt assignment",
        { details: { reason: "assignment_fenced" } },
      );
    }
    if (object.kind !== input.expectedKind) {
      throw new SupervisorError(
        "PRECONDITION",
        "runtime object kind does not match the requested session input",
        { details: { reason: "command_invariant_conflict" } },
      );
    }
    if (object.state !== "available") {
      throw new SupervisorError(
        "PRECONDITION",
        "runtime object content is unavailable for the prompt",
        { details: { reason: "runtime_object_missing" } },
      );
    }
    const [resolvedRoot, resolvedObject, metadata] = await Promise.all([
      realpath(this.root),
      realpath(object.privatePath).catch(() => {
        throw new SupervisorError(
          "PRECONDITION",
          "runtime object content is unavailable for the prompt",
          { details: { reason: "runtime_object_missing" } },
        );
      }),
      Promise.resolve(publicMetadata(object)),
    ]);

    if (
      resolvedObject !== objectPath(resolvedRoot, object.id, object.generation)
    ) {
      throw new SupervisorError(
        "PRECONDITION",
        "runtime object path escapes the host object root",
        { details: { reason: "runtime_object_missing" } },
      );
    }

    const expectedSizeBytes = object.sizeBytes;
    const expectedSha256 = object.sha256;

    if (expectedSizeBytes === null || expectedSha256 === null) {
      throw objectIntegrityError();
    }

    // Reuse the verified descriptor. No second path lookup or unbounded
    // read is allowed between seal verification and the ACP image block.
    const imageBytes =
      expectedSizeBytes > 0 &&
      expectedSizeBytes <= (input.imageByteBudget ?? 0) &&
      object.kind === "attachment" &&
      object.logicalName.startsWith(SCRATCH_UPLOAD_PREFIX) &&
      (object.mimeType === "image/png" || object.mimeType === "image/jpeg")
        ? Buffer.alloc(expectedSizeBytes)
        : undefined;
    const openFlags =
      constants.O_RDONLY |
      (process.platform === "win32"
        ? 0
        : constants.O_NOFOLLOW | constants.O_NONBLOCK);
    let fh;

    try {
      const linkStat = await lstat(resolvedObject, { bigint: true });

      if (linkStat.isSymbolicLink() || !linkStat.isFile()) {
        throw new SupervisorError(
          "PRECONDITION",
          "runtime object content is not a regular file",
          { details: { reason: "runtime_object_missing" } },
        );
      }
      if (linkStat.nlink !== 1n) {
        throw objectIntegrityError();
      }
      fh = await open(resolvedObject, openFlags);
      const before = await fh.stat({ bigint: true });

      if (
        !before.isFile() ||
        before.nlink !== 1n ||
        before.dev !== linkStat.dev ||
        before.ino !== linkStat.ino ||
        before.size !== BigInt(expectedSizeBytes)
      ) {
        throw objectIntegrityError();
      }
      if (
        object.sealedDevice !== null &&
        object.sealedInode !== null &&
        (before.dev.toString() !== object.sealedDevice ||
          before.ino.toString() !== object.sealedInode)
      ) {
        throw objectIntegrityError();
      }
      const hash = createHash("sha256");
      const chunkBuf = Buffer.allocUnsafe(64 * 1024);
      let total = 0;

      for (;;) {
        const { bytesRead } = await fh.read(
          chunkBuf,
          0,
          chunkBuf.length,
          total,
        );

        if (bytesRead === 0) break;
        if (total + bytesRead > expectedSizeBytes) {
          throw objectIntegrityError();
        }
        hash.update(chunkBuf.subarray(0, bytesRead));
        if (imageBytes) chunkBuf.copy(imageBytes, total, 0, bytesRead);
        total += bytesRead;
      }
      const after = await fh.stat({ bigint: true });
      const current = await lstat(resolvedObject, { bigint: true });

      if (
        total !== expectedSizeBytes ||
        hash.digest("hex") !== expectedSha256 ||
        !after.isFile() ||
        after.nlink !== 1n ||
        after.dev !== before.dev ||
        after.ino !== before.ino ||
        after.size !== before.size ||
        after.mtimeNs !== before.mtimeNs ||
        after.ctimeNs !== before.ctimeNs ||
        current.isSymbolicLink() ||
        !current.isFile() ||
        current.nlink !== 1n ||
        current.dev !== before.dev ||
        current.ino !== before.ino ||
        current.size !== before.size ||
        current.mtimeNs !== before.mtimeNs ||
        current.ctimeNs !== before.ctimeNs ||
        (await realpath(resolvedObject)) !== resolvedObject
      ) {
        throw objectIntegrityError();
      }
    } catch (error) {
      if (error instanceof SupervisorError) throw error;
      const code = (error as NodeJS.ErrnoException)?.code;

      if (code === "ENOENT") {
        throw new SupervisorError(
          "PRECONDITION",
          "runtime object content is unavailable for the prompt",
          { details: { reason: "runtime_object_missing" } },
        );
      }
      if (code === "ELOOP") {
        throw objectIntegrityError();
      }
      this.state.reportRuntimeStorageFailure(error);
      throw new SupervisorError(
        "EXECUTOR_UNAVAILABLE",
        "runtime object storage is temporarily unavailable",
        { details: { reason: "runtime_storage_unavailable" }, cause: error },
      );
    } finally {
      await fh?.close().catch(() => {});
    }

    return { metadata, path: resolvedObject, imageBytes };
  }

  async remove(input: {
    objectId: string;
    assignmentId: string;
    assignmentEpoch: number;
    generation: number;
  }): Promise<RuntimeObjectPublicMetadata> {
    const object = requireObject(this.state, input.objectId);

    if (
      object.assignmentId !== input.assignmentId ||
      object.assignmentEpoch !== input.assignmentEpoch ||
      object.generation !== input.generation
    ) {
      throw new SupervisorError(
        "FENCED",
        "runtime object deletion fence is stale",
        {
          details: { reason: "assignment_fenced" },
        },
      );
    }
    if (object.state === "deleted") return publicMetadata(object);
    const writerToken = randomUUID();
    const file = this.state.getRuntimeFile(`object:${object.id}`);

    if (file && !file.sealed)
      this.state.claimRuntimeFileWriter(`object:${object.id}`, writerToken);
    try {
      this.state.updateRuntimeObject(object.id, {
        state: "deleting",
        sizeBytes: object.sizeBytes,
        sha256: object.sha256,
        sealedAt: object.sealedAt,
        deletedAt: null,
        lastError: null,
      });
      try {
        await rm(object.privatePath, { force: true });
        if (file?.temporaryPath) await rm(file.temporaryPath, { force: true });
      } catch (error) {
        this.state.updateRuntimeObject(object.id, {
          state: "deleting",
          sizeBytes: object.sizeBytes,
          sha256: object.sha256,
          sealedAt: object.sealedAt,
          deletedAt: null,
          lastError: {
            message: error instanceof Error ? error.message : String(error),
          },
        });
        throw new SupervisorError(
          "EXECUTOR_UNAVAILABLE",
          `runtime object ${object.id} could not be deleted`,
          {
            cause: error,
            details: { reason: "runtime_object_delete_failed" },
          },
        );
      }
      const deleted = this.state.updateRuntimeObject(object.id, {
        state: "deleted",
        sizeBytes: object.sizeBytes,
        sha256: object.sha256,
        sealedAt: object.sealedAt,
        deletedAt: this.now().toISOString(),
        lastError: null,
      });

      this.state.releaseRuntimeFile(`object:${object.id}`);

      return publicMetadata(deleted);
    } finally {
      if (file && !file.sealed && this.state.runtimeStorageAvailable())
        this.state.releaseRuntimeFileWriter(`object:${object.id}`, writerToken);
    }
  }
}

function entryExists(path: string): boolean {
  try {
    lstatSync(path);

    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

function* readCapturedBytes(
  descriptor: number,
  sizeBytes: number,
): Generator<Uint8Array> {
  if (
    !Number.isSafeInteger(sizeBytes) ||
    sizeBytes < 1 ||
    sizeBytes > 2_097_152
  ) {
    throw new SupervisorError(
      "ACP_PROTOCOL",
      "captured stdout segment size is invalid",
      {
        details: { reason: "required_output_incomplete" },
      },
    );
  }
  const buffer = Buffer.allocUnsafe(65_536);
  let offset = 0;

  while (offset < sizeBytes) {
    const count = readSync(
      descriptor,
      buffer,
      0,
      Math.min(buffer.byteLength, sizeBytes - offset),
      offset,
    );

    if (count === 0)
      throw new SupervisorError(
        "ACP_PROTOCOL",
        "captured stdout segment is incomplete",
        {
          details: { reason: "required_output_incomplete" },
        },
      );
    yield buffer.subarray(0, count);
    offset += count;
  }
}
