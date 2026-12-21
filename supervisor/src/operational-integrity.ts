import type { Logger } from "pino";
import type {
  OperationalIntegrityBaselineCore,
  OperationalIntegrityEntry,
  OperationalIntegrityLimits,
  OperationalIntegrityRef,
  OperationalResourceKind,
  WorkspaceIntegrityLimit,
} from "../../runtime/operational-integrity";
import type {
  IntegrityContextMountTarget,
  IntegrityLimitsSnapshot,
  IntegrityVerifyPhase,
  WorkspaceIntegrityAdvanceRequest,
  WorkspaceIntegrityCaptureRequest,
  WorkspaceIntegrityResult,
  WorkspaceIntegrityResultBase,
  WorkspaceIntegrityVerifyRequest,
} from "../../runtime/operational-workspace";
import type {
  HostState,
  OperationalQuiescenceMode,
  WorkspaceRow,
} from "./host-state";
import type { SessionRegistry } from "./registry";

import { createHash } from "node:crypto";
import { constants as fsConstants, type Stats } from "node:fs";
import { lstat, open, readdir, realpath } from "node:fs/promises";
import { join } from "node:path";

import pino from "pino";
import { z } from "zod";

import { canonicalCommandJson } from "../../runtime/command-json";
import { isMaisterError } from "../../runtime/maister-error";
import {
  canonicalOperationalBaselineDigest,
  captureOperationalBaselineWithMetrics,
  captureOperationalGenerationWithMetrics,
  createNodeOperationalIntegrityFs,
  createNodeOperationalIntegrityGit,
  readWorkspaceIntegrityLimit,
  verifyOperationalIntegrityWithMetrics,
} from "../../runtime/operational-integrity";
import {
  computeIntegrityReceiptDigest,
  parseWorkspaceIntegrityResult,
} from "../../runtime/operational-workspace";
import {
  hasWorkspaceInputPathCollision,
  isWorkspaceInputPath,
  WORKSPACE_INPUT_MANIFEST_MAX_BYTES,
  WORKSPACE_INPUT_MANIFEST_NAME,
  WORKSPACE_INPUT_MAX_FILES,
} from "../../runtime/workspace-input-policy";
import { workspaceEvidenceDigest } from "../../runtime/workspace-prepare";

import { withOperationalResourceLocks } from "./prepare-owned-workspace";
import { SupervisorError } from "./types";
import { assertCanonicalDirectoryNoFollow } from "./workspace-file-root";
import { isUnderRoot } from "./workspace-roots";

const ZERO_DIGEST = "0".repeat(64);
const MAX_CHANGED_PATHS = 100;
const MAX_REASON_CODES = 32;
const SEALED_INPUT_STREAM_CHUNK_BYTES = 64 * 1024;
const HOST_IO_ERRNO_CODES = new Set([
  "EACCES",
  "EPERM",
  "EIO",
  "EMFILE",
  "ENFILE",
  "ENOMEM",
  "ESTALE",
  "EBUSY",
  "ENOSPC",
]);

function extractErrnoCode(error: unknown): string | null {
  if (!error || typeof error !== "object") return null;
  if ("details" in error) {
    const details = (error as { details?: Record<string, unknown> }).details;

    if (
      typeof details?.errnoCode === "string" &&
      details.errnoCode.length > 0
    ) {
      return details.errnoCode;
    }
  }
  if (
    "code" in error &&
    typeof (error as { code?: unknown }).code === "string"
  ) {
    const code = (error as { code: string }).code;

    if (/^E[A-Z0-9_]+$/.test(code)) return code;
  }
  if ("cause" in error) {
    return extractErrnoCode((error as { cause?: unknown }).cause);
  }

  return null;
}

function classifyDirectoryCheckError(
  error: unknown,
): "changed" | "indeterminate" {
  const errno = extractErrnoCode(error);

  if (errno && HOST_IO_ERRNO_CODES.has(errno)) {
    return "indeterminate";
  }
  if (errno === "ENOENT" || errno === "ENOTDIR" || errno === "ELOOP") {
    return "changed";
  }
  if (
    error instanceof SupervisorError &&
    error.details?.reason === "operational_preparation_path_unsafe"
  ) {
    return "changed";
  }

  return "indeterminate";
}

class IntegrityScanBudget {
  readonly maxEntries: number;
  readonly maxSizeBytes: number;
  readonly maxDurationMs: number;
  readonly startedAtMs: number;
  observedEntries = 0;
  observedBytes = 0;

  constructor(limits: OperationalIntegrityLimits, startedAtMs: number) {
    this.maxEntries = limits.maxEntries;
    this.maxSizeBytes = limits.maxSizeBytes;
    this.maxDurationMs = limits.maxDurationMs;
    this.startedAtMs = startedAtMs;
  }

  elapsedMs(): number {
    return Math.max(0, Date.now() - this.startedAtMs);
  }

  private makeLimit(
    limitAxis: "entries" | "bytes" | "time",
    observed: number,
    maximum: number,
    stage: WorkspaceIntegrityLimit["stage"],
    resource: WorkspaceIntegrityLimit["resource"],
  ): WorkspaceIntegrityLimit {
    return {
      reason: "operational_integrity_limit",
      stage,
      resource,
      limitAxis,
      observed,
      maximum,
      unit:
        limitAxis === "time" ? "ms" : limitAxis === "entries" ? "entries" : "B",
      observedEntries: this.observedEntries,
      observedBytes: this.observedBytes,
      elapsedMs: this.elapsedMs(),
    };
  }

  checkTime(
    stage: WorkspaceIntegrityLimit["stage"],
    resource: WorkspaceIntegrityLimit["resource"],
  ): WorkspaceIntegrityLimit | null {
    const elapsed = this.elapsedMs();

    if (elapsed >= this.maxDurationMs) {
      return this.makeLimit(
        "time",
        elapsed,
        this.maxDurationMs,
        stage,
        resource,
      );
    }

    return null;
  }

  checkBeforeSubScan(
    stage: WorkspaceIntegrityLimit["stage"],
    resource: WorkspaceIntegrityLimit["resource"],
  ): WorkspaceIntegrityLimit | null {
    const timeHit = this.checkTime(stage, resource);

    if (timeHit) return timeHit;
    if (this.observedBytes >= this.maxSizeBytes) {
      return this.makeLimit(
        "bytes",
        this.observedBytes,
        this.maxSizeBytes,
        stage,
        resource,
      );
    }
    if (this.observedEntries >= this.maxEntries) {
      return this.makeLimit(
        "entries",
        this.observedEntries + 1,
        this.maxEntries,
        stage,
        resource,
      );
    }

    return null;
  }

  consumeEntry(
    stage: WorkspaceIntegrityLimit["stage"],
    resource: WorkspaceIntegrityLimit["resource"],
  ): WorkspaceIntegrityLimit | null {
    const timeHit = this.checkTime(stage, resource);

    if (timeHit) return timeHit;
    if (this.observedEntries >= this.maxEntries) {
      return this.makeLimit(
        "entries",
        this.observedEntries + 1,
        this.maxEntries,
        stage,
        resource,
      );
    }
    this.observedEntries += 1;

    return null;
  }

  consumeBytes(
    delta: number,
    stage: WorkspaceIntegrityLimit["stage"],
    resource: WorkspaceIntegrityLimit["resource"],
  ): WorkspaceIntegrityLimit | null {
    const timeHit = this.checkTime(stage, resource);

    if (timeHit) return timeHit;
    const nextBytes = this.observedBytes + delta;

    if (nextBytes > this.maxSizeBytes) {
      this.observedBytes = nextBytes;

      return this.makeLimit(
        "bytes",
        this.observedBytes,
        this.maxSizeBytes,
        stage,
        resource,
      );
    }
    this.observedBytes = nextBytes;

    return null;
  }

  remainingLimits(): OperationalIntegrityLimits {
    return {
      maxEntries: Math.max(1, this.maxEntries - this.observedEntries),
      maxSizeBytes: Math.max(1, this.maxSizeBytes - this.observedBytes),
      maxDurationMs: Math.max(1, this.maxDurationMs - this.elapsedMs()),
    };
  }

  recordCoreMetrics(metrics?: {
    observedEntries: number;
    observedBytes: number;
  }): void {
    if (!metrics) return;
    this.observedEntries += metrics.observedEntries;
    this.observedBytes += metrics.observedBytes;
  }

  normalizeCoreLimit(
    limit: WorkspaceIntegrityLimit,
    beforeEntries: number,
    beforeBytes: number,
    beforeElapsedMs: number,
  ): WorkspaceIntegrityLimit {
    const observedEntries = beforeEntries + limit.observedEntries;
    const observedBytes = beforeBytes + limit.observedBytes;
    const elapsedMs = Math.max(
      this.elapsedMs(),
      beforeElapsedMs + limit.elapsedMs,
    );

    this.observedEntries = Math.max(this.observedEntries, observedEntries);
    this.observedBytes = Math.max(this.observedBytes, observedBytes);
    if (limit.limitAxis === "entries") {
      return {
        ...limit,
        observed: Math.max(beforeEntries + limit.observed, observedEntries),
        maximum: this.maxEntries,
        observedEntries,
        observedBytes,
        elapsedMs,
      };
    }
    if (limit.limitAxis === "bytes") {
      return {
        ...limit,
        observed: Math.max(beforeBytes + limit.observed, observedBytes),
        maximum: this.maxSizeBytes,
        observedEntries,
        observedBytes,
        elapsedMs,
      };
    }
    if (limit.limitAxis === "time") {
      return {
        ...limit,
        observed: elapsedMs,
        maximum: this.maxDurationMs,
        observedEntries,
        observedBytes,
        elapsedMs,
      };
    }

    return {
      ...limit,
      observedEntries,
      observedBytes,
      elapsedMs,
    };
  }
}

const sealedInputManifestSchema = z
  .object({
    version: z.literal(1),
    workspaceInputDigest: z.string().regex(/^[a-f0-9]{64}$/),
    files: z
      .array(
        z
          .object({
            path: z.string().refine(isWorkspaceInputPath),
            objectId: z.string().uuid(),
            sha256: z.string().regex(/^[a-f0-9]{64}$/),
            executable: z.literal(true).optional(),
          })
          .strict(),
      )
      .max(WORKSPACE_INPUT_MAX_FILES),
  })
  .strict();

export type OperationalIntegrityServiceArgs = Readonly<{
  state: HostState;
  sessions?: SessionRegistry;
  runtimeRoot: string;
  handle: string;
  requestSha256: string;
  assertOwner: () => void;
  now?: () => Date;
  logger?: Logger;
}>;

type IntegrityVerdict = "clean" | "changed" | "indeterminate";

function createIntegrityLogger(logger?: Logger): Logger {
  return (
    logger?.child({ component: "supervisor.operational-integrity" }) ??
    pino({
      name: "supervisor.operational-integrity",
      level: process.env.LOG_LEVEL ?? "info",
    })
  );
}

export function assertIntegrityLimitsNotExpired(
  limits: IntegrityLimitsSnapshot,
  nowMs: number,
): void {
  const expiresAtMs = Date.parse(limits.expiresAt);

  if (!Number.isFinite(expiresAtMs) || expiresAtMs <= nowMs) {
    throw new SupervisorError(
      "PRECONDITION",
      "Integrity limits snapshot has expired",
      {
        details: { reason: "operational_integrity_limits_expired" },
      },
    );
  }
}

function toCoreLimits(
  limits: IntegrityLimitsSnapshot,
): OperationalIntegrityLimits {
  return {
    maxEntries: limits.maxEntries,
    maxSizeBytes: limits.maxSizeMiB * 1024 * 1024,
    maxDurationMs: limits.maxDurationSeconds * 1000,
  };
}

function resourceKindForWorkspace(
  workspace: WorkspaceRow,
  preparationMode: string | null,
): OperationalResourceKind {
  if (preparationMode === "emptyDirectory" || workspace.kind === "directory") {
    return "plain_directory";
  }
  if (preparationMode === "readOnlyCheckout") {
    return "ephemeral_checkout";
  }

  return "worktree";
}

function computeSourceDigest(
  entries: readonly OperationalIntegrityEntry[],
): string {
  return createHash("sha256")
    .update(canonicalCommandJson(entries), "utf8")
    .digest("hex");
}

function refsArrayToRecord(
  refs: readonly OperationalIntegrityRef[],
): Record<string, string> {
  const sorted = [...refs].sort((a, b) => a.ref.localeCompare(b.ref));
  const record: Record<string, string> = {};

  for (const entry of sorted) {
    record[entry.ref] = entry.sha;
  }

  return record;
}

function sanitizeChangedPaths(paths: readonly string[]): string[] {
  const unique = new Set<string>();

  for (const candidate of paths) {
    const normalized = candidate.replaceAll("\\", "/");

    if (
      normalized.length < 1 ||
      normalized.length > 1024 ||
      normalized.startsWith("/") ||
      normalized.split("/").includes("..") ||
      /[\u0000-\u001f\u007f]/u.test(normalized)
    ) {
      continue;
    }
    unique.add(normalized);
  }

  return [...unique].sort().slice(0, MAX_CHANGED_PATHS);
}

function sanitizeReasonCodes(reasons: readonly string[]): string[] {
  const unique = new Set<string>();

  for (const reason of reasons) {
    if (reason.length >= 1 && reason.length <= 64) {
      unique.add(reason);
    }
  }

  return [...unique].slice(0, MAX_REASON_CODES);
}

function aggregateVerdict(
  verdicts: readonly IntegrityVerdict[],
): IntegrityVerdict {
  if (verdicts.includes("changed")) return "changed";
  if (verdicts.includes("indeterminate")) return "indeterminate";

  return "clean";
}

function buildSignedResult(
  base: WorkspaceIntegrityResultBase,
): WorkspaceIntegrityResult {
  const receiptDigest = computeIntegrityReceiptDigest(base);

  return parseWorkspaceIntegrityResult({
    ...base,
    receiptDigest,
  });
}

function commitIntegrityOutcome(args: {
  state: HostState;
  handle: string;
  attempt: number;
  base: WorkspaceIntegrityResultBase;
}): WorkspaceIntegrityResult {
  const result = buildSignedResult(args.base);

  args.state.operationalIntegrity.recordCommand({
    commandId: args.base.commandId,
    workspaceId: args.handle,
    stage: args.base.stage,
    verifyPhase:
      args.base.stage === "verify" ? (args.base.verifyPhase ?? null) : null,
    attempt: args.attempt,
    verdict: result.verdict,
    receiptDigest: result.receiptDigest,
    snapshotId: args.base.snapshotId ?? null,
  });

  return result;
}

function verifyPhaseToCoreStage(
  verifyPhase: IntegrityVerifyPhase,
): "dispatch" | "final_verification" | "cleanup" {
  switch (verifyPhase) {
    case "pre_create":
    case "pre_prompt":
    case "pre_resume":
      return "dispatch";
    case "post_checkpoint":
    case "terminal":
      return "final_verification";
    case "cleanup":
      return "cleanup";
  }
}

function checkQuiescence(args: {
  state: HostState;
  sessions?: SessionRegistry;
  workspace: WorkspaceRow;
  mode: OperationalQuiescenceMode;
}): Readonly<{ quiescent: true } | { quiescent: false; cause: string }> {
  const { state, sessions, workspace, mode } = args;
  const dbCheck = state.checkOperationalWorkspaceQuiescence(workspace.id, mode);

  if (!dbCheck.quiescent) {
    return { quiescent: false, cause: dbCheck.reason };
  }

  if (!sessions) {
    return { quiescent: true };
  }

  const activeRunIds = new Set(
    state.listActiveRunIdsForRealPath(workspace.realPath),
  );

  activeRunIds.add(workspace.runId);

  for (const record of sessions.list()) {
    if (!activeRunIds.has(record.runId)) continue;
    const isLive = record.status === "live" && !record.terminalPublished;

    if (mode === "strict") {
      if (isLive) {
        return { quiescent: false, cause: "live_session_in_registry" };
      }
      continue;
    }

    // idle_session (pre_prompt): forbid foreign live sessions or any active prompt command
    if (record.runId !== workspace.runId && isLive) {
      return { quiescent: false, cause: "foreign_live_session" };
    }
    if (
      Boolean(record.activePromptCommandId) ||
      (record.activePromptCommandIds?.size ?? 0) > 0
    ) {
      return { quiescent: false, cause: "active_prompt_in_registry" };
    }
  }

  return { quiescent: true };
}

function normalizeContextMounts(
  mounts: readonly IntegrityContextMountTarget[] | undefined,
): IntegrityContextMountTarget[] {
  if (!mounts || mounts.length === 0) return [];
  const sorted = [...mounts].sort((a, b) => a.ordinal - b.ordinal);
  const seenOrdinals = new Set<number>();
  const seenDigests = new Set<string>();

  for (const mount of sorted) {
    if (seenOrdinals.has(mount.ordinal) || seenDigests.has(mount.digest)) {
      throw new SupervisorError(
        "PRECONDITION",
        "Duplicate context mount ordinal or digest",
        { details: { reason: "invalid_request" } },
      );
    }
    seenOrdinals.add(mount.ordinal);
    seenDigests.add(mount.digest);
  }

  return sorted;
}

type BoundedBufferReadResult =
  | Readonly<{ ok: true; bytes: Buffer; mode: number }>
  | Readonly<{ ok: false; kind: "changed" | "indeterminate" }>;

async function readFileNoFollowBuffer(
  filePath: string,
  maxBytes: number,
): Promise<BoundedBufferReadResult> {
  const flags =
    fsConstants.O_RDONLY |
    (fsConstants.O_NOFOLLOW ?? 0) |
    (fsConstants.O_NONBLOCK ?? 0);
  let handle: Awaited<ReturnType<typeof open>> | null = null;

  try {
    handle = await open(filePath, flags);
    const stat = await handle.stat();

    if (!stat.isFile() || stat.size > maxBytes) {
      return { ok: false, kind: "changed" };
    }
    const buffer = Buffer.allocUnsafe(stat.size);
    let offset = 0;

    while (offset < stat.size) {
      const { bytesRead } = await handle.read(
        buffer,
        offset,
        stat.size - offset,
        offset,
      );

      if (bytesRead === 0) return { ok: false, kind: "changed" };
      offset += bytesRead;
    }

    return { ok: true, bytes: buffer, mode: stat.mode };
  } catch (error) {
    const errno = extractErrnoCode(error);

    if (errno && HOST_IO_ERRNO_CODES.has(errno)) {
      return { ok: false, kind: "indeterminate" };
    }
    if (errno === "ENOENT" || errno === "ENOTDIR" || errno === "ELOOP") {
      return { ok: false, kind: "changed" };
    }

    return { ok: false, kind: "indeterminate" };
  } finally {
    await handle?.close().catch(() => {});
  }
}

type StreamHashResult =
  | Readonly<{ ok: true; sha256: string; bytesRead: number }>
  | Readonly<{ ok: false; kind: "changed" }>
  | Readonly<{
      ok: false;
      kind: "indeterminate";
      reason: string;
      integrityLimit?: WorkspaceIntegrityLimit;
    }>;

async function hashFileNoFollowBounded(args: {
  filePath: string;
  lstatInfo: Stats;
  budget: IntegrityScanBudget;
  stage: WorkspaceIntegrityLimit["stage"];
  sharedBuffer: Buffer;
}): Promise<StreamHashResult> {
  const { filePath, lstatInfo, budget, stage, sharedBuffer } = args;
  const entryHit = budget.consumeEntry(stage, "primary");

  if (entryHit) {
    return {
      ok: false,
      kind: "indeterminate",
      reason: "operational_integrity_limit",
      integrityLimit: entryHit,
    };
  }
  const bytesHit = budget.consumeBytes(lstatInfo.size, stage, "primary");

  if (bytesHit) {
    return {
      ok: false,
      kind: "indeterminate",
      reason: "operational_integrity_limit",
      integrityLimit: bytesHit,
    };
  }

  const flags =
    fsConstants.O_RDONLY |
    (fsConstants.O_NOFOLLOW ?? 0) |
    (fsConstants.O_NONBLOCK ?? 0);
  let handle: Awaited<ReturnType<typeof open>> | null = null;

  try {
    handle = await open(filePath, flags);
    const opened = await handle.stat();

    if (
      !opened.isFile() ||
      opened.ino !== lstatInfo.ino ||
      opened.dev !== lstatInfo.dev ||
      opened.size !== lstatInfo.size
    ) {
      return { ok: false, kind: "changed" };
    }
    const hash = createHash("sha256");
    let count = 0;

    while (true) {
      const timeHit = budget.checkTime(stage, "primary");

      if (timeHit) {
        return {
          ok: false,
          kind: "indeterminate",
          reason: "operational_integrity_limit",
          integrityLimit: timeHit,
        };
      }
      const { bytesRead } = await handle.read(
        sharedBuffer,
        0,
        sharedBuffer.byteLength,
        null,
      );

      if (bytesRead === 0) break;
      count += bytesRead;
      if (count > lstatInfo.size) {
        return { ok: false, kind: "changed" };
      }
      hash.update(sharedBuffer.subarray(0, bytesRead));
    }
    const closed = await handle.stat();

    if (
      count !== lstatInfo.size ||
      closed.size !== lstatInfo.size ||
      closed.mtimeMs !== lstatInfo.mtimeMs
    ) {
      return { ok: false, kind: "changed" };
    }

    return { ok: true, sha256: hash.digest("hex"), bytesRead: count };
  } catch (error) {
    const errno = extractErrnoCode(error);

    if (errno && HOST_IO_ERRNO_CODES.has(errno)) {
      return {
        ok: false,
        kind: "indeterminate",
        reason: "operational_integrity_probe_failed",
      };
    }
    if (errno === "ENOENT" || errno === "ENOTDIR" || errno === "ELOOP") {
      return { ok: false, kind: "changed" };
    }

    return {
      ok: false,
      kind: "indeterminate",
      reason: "operational_integrity_probe_failed",
    };
  } finally {
    await handle?.close().catch(() => {});
  }
}

type InputsVerificationResult = Readonly<
  | { verdict: "clean" }
  | { verdict: "changed"; changedPaths: string[] }
  | {
      verdict: "indeterminate";
      reason: string;
      integrityLimit?: WorkspaceIntegrityLimit;
    }
>;

async function verifySealedInputsDirectory(args: {
  runDir: string;
  manifestDigest: string;
  expectedInputDigest: string | null;
  budget: IntegrityScanBudget;
  stage: WorkspaceIntegrityLimit["stage"];
}): Promise<InputsVerificationResult> {
  const { budget, stage } = args;
  const inputsDir = join(args.runDir, "inputs", args.manifestDigest);

  const preHit = budget.checkTime(stage, "primary");

  if (preHit) {
    return {
      verdict: "indeterminate",
      reason: "operational_integrity_limit",
      integrityLimit: preHit,
    };
  }

  try {
    await assertCanonicalDirectoryNoFollow(inputsDir);
  } catch (error) {
    const kind = classifyDirectoryCheckError(error);

    if (kind === "indeterminate") {
      return {
        verdict: "indeterminate",
        reason: "operational_integrity_probe_failed",
      };
    }

    return {
      verdict: "changed",
      changedPaths: [".inputs"],
    };
  }

  const manifestPath = join(inputsDir, WORKSPACE_INPUT_MANIFEST_NAME);
  let manifestStat: Awaited<ReturnType<typeof lstat>>;

  try {
    manifestStat = await lstat(manifestPath);
  } catch (error) {
    const kind = classifyDirectoryCheckError(error);

    if (kind === "indeterminate") {
      return {
        verdict: "indeterminate",
        reason: "operational_integrity_probe_failed",
      };
    }

    return {
      verdict: "changed",
      changedPaths: [`.inputs/${WORKSPACE_INPUT_MANIFEST_NAME}`],
    };
  }

  let manifestRealPath: string;

  try {
    manifestRealPath = await realpath(manifestPath);
  } catch (error) {
    const kind = classifyDirectoryCheckError(error);

    if (kind === "indeterminate") {
      return {
        verdict: "indeterminate",
        reason: "operational_integrity_probe_failed",
      };
    }

    return {
      verdict: "changed",
      changedPaths: [`.inputs/${WORKSPACE_INPUT_MANIFEST_NAME}`],
    };
  }

  if (
    !manifestStat.isFile() ||
    manifestStat.isSymbolicLink() ||
    (process.platform !== "win32" && (manifestStat.mode & 0o222) !== 0) ||
    manifestStat.size > WORKSPACE_INPUT_MANIFEST_MAX_BYTES ||
    manifestRealPath !== manifestPath
  ) {
    return {
      verdict: "changed",
      changedPaths: [`.inputs/${WORKSPACE_INPUT_MANIFEST_NAME}`],
    };
  }

  const manifestEntryHit = budget.consumeEntry(stage, "primary");

  if (manifestEntryHit) {
    return {
      verdict: "indeterminate",
      reason: "operational_integrity_limit",
      integrityLimit: manifestEntryHit,
    };
  }
  const manifestBytesHit = budget.consumeBytes(
    manifestStat.size,
    stage,
    "primary",
  );

  if (manifestBytesHit) {
    return {
      verdict: "indeterminate",
      reason: "operational_integrity_limit",
      integrityLimit: manifestBytesHit,
    };
  }

  const manifestRead = await readFileNoFollowBuffer(
    manifestPath,
    WORKSPACE_INPUT_MANIFEST_MAX_BYTES,
  );

  if (
    !manifestRead.ok ||
    (process.platform !== "win32" && (manifestRead.mode & 0o222) !== 0)
  ) {
    if (!manifestRead.ok && manifestRead.kind === "indeterminate") {
      return {
        verdict: "indeterminate",
        reason: "operational_integrity_probe_failed",
      };
    }

    return {
      verdict: "changed",
      changedPaths: [`.inputs/${WORKSPACE_INPUT_MANIFEST_NAME}`],
    };
  }

  const actualManifestDigest = createHash("sha256")
    .update(manifestRead.bytes)
    .digest("hex");

  if (actualManifestDigest !== args.manifestDigest) {
    return {
      verdict: "changed",
      changedPaths: [`.inputs/${WORKSPACE_INPUT_MANIFEST_NAME}`],
    };
  }

  let parsedManifest: z.infer<typeof sealedInputManifestSchema>;

  try {
    parsedManifest = sealedInputManifestSchema.parse(
      JSON.parse(manifestRead.bytes.toString("utf8")),
    );
  } catch {
    return {
      verdict: "changed",
      changedPaths: [`.inputs/${WORKSPACE_INPUT_MANIFEST_NAME}`],
    };
  }

  if (
    hasWorkspaceInputPathCollision(parsedManifest.files.map((f) => f.path)) ||
    (args.expectedInputDigest !== null &&
      parsedManifest.workspaceInputDigest !== args.expectedInputDigest)
  ) {
    return {
      verdict: "changed",
      changedPaths: [`.inputs/${WORKSPACE_INPUT_MANIFEST_NAME}`],
    };
  }

  const expectedFiles = new Map(parsedManifest.files.map((f) => [f.path, f]));
  const expectedDirs = new Set<string>();

  for (const filePath of expectedFiles.keys()) {
    const parts = filePath.split("/");

    for (let i = 1; i < parts.length; i += 1) {
      expectedDirs.add(parts.slice(0, i).join("/"));
    }
  }

  const changedPaths: string[] = [];
  const seenFiles = new Set<string>();
  const sharedBuffer = Buffer.alloc(SEALED_INPUT_STREAM_CHUNK_BYTES);
  let indeterminateResult: Extract<
    InputsVerificationResult,
    { verdict: "indeterminate" }
  > | null = null;

  const pushChangedPath = (relPath: string): void => {
    if (changedPaths.length < MAX_CHANGED_PATHS) {
      changedPaths.push(relPath);
    }
  };
  const chargeWalkEntry = (): boolean => {
    const entryHit = budget.consumeEntry(stage, "primary");

    if (entryHit) {
      indeterminateResult = {
        verdict: "indeterminate",
        reason: "operational_integrity_limit",
        integrityLimit: entryHit,
      };

      return false;
    }

    return true;
  };

  const walk = async (relPrefix: string): Promise<void> => {
    if (indeterminateResult) return;
    const timeHit = budget.checkTime(stage, "primary");

    if (timeHit) {
      indeterminateResult = {
        verdict: "indeterminate",
        reason: "operational_integrity_limit",
        integrityLimit: timeHit,
      };

      return;
    }
    const currentDir = relPrefix ? join(inputsDir, relPrefix) : inputsDir;
    const names = (await readdir(currentDir)).sort();

    for (const name of names) {
      if (indeterminateResult) return;
      const entryTimeHit = budget.checkTime(stage, "primary");

      if (entryTimeHit) {
        indeterminateResult = {
          verdict: "indeterminate",
          reason: "operational_integrity_limit",
          integrityLimit: entryTimeHit,
        };

        return;
      }
      const rel = relPrefix ? `${relPrefix}/${name}` : name;

      if (rel === WORKSPACE_INPUT_MANIFEST_NAME) continue;
      const abs = join(inputsDir, rel);
      const st = await lstat(abs);

      if (st.isSymbolicLink()) {
        if (!chargeWalkEntry()) return;
        pushChangedPath(`.inputs/${rel}`);
        continue;
      }
      if (st.isDirectory()) {
        if (!chargeWalkEntry()) return;
        if (!expectedDirs.has(rel) || (await realpath(abs)) !== abs) {
          pushChangedPath(`.inputs/${rel}`);
          continue;
        }
        await walk(rel);
        continue;
      }
      if (!st.isFile()) {
        if (!chargeWalkEntry()) return;
        pushChangedPath(`.inputs/${rel}`);
        continue;
      }
      const spec = expectedFiles.get(rel);

      if (!spec) {
        if (!chargeWalkEntry()) return;
        pushChangedPath(`.inputs/${rel}`);
        continue;
      }
      seenFiles.add(rel);
      const expectedMode =
        process.platform !== "win32" && spec.executable ? 0o555 : 0o444;
      const modeValid =
        process.platform === "win32" ||
        ((st.mode & 0o400) === 0o400 &&
          (st.mode & 0o333) === (expectedMode & 0o111));

      if (!modeValid || (await realpath(abs)) !== abs) {
        if (!chargeWalkEntry()) return;
        pushChangedPath(`.inputs/${rel}`);
        continue;
      }
      const hashed = await hashFileNoFollowBounded({
        filePath: abs,
        lstatInfo: st,
        budget,
        stage,
        sharedBuffer,
      });

      if (!hashed.ok) {
        if (hashed.kind === "indeterminate") {
          indeterminateResult = {
            verdict: "indeterminate",
            reason: hashed.reason,
            ...(hashed.integrityLimit
              ? { integrityLimit: hashed.integrityLimit }
              : {}),
          };

          return;
        }
        pushChangedPath(`.inputs/${rel}`);
        continue;
      }
      if (hashed.sha256 !== spec.sha256) {
        pushChangedPath(`.inputs/${rel}`);
      }
    }
  };

  try {
    await walk("");
  } catch (error) {
    const kind = classifyDirectoryCheckError(error);

    if (kind === "changed") {
      changedPaths.push(".inputs");
    } else {
      return {
        verdict: "indeterminate",
        reason: "operational_integrity_probe_failed",
      };
    }
  }

  if (indeterminateResult) {
    return indeterminateResult;
  }

  for (const expectedRel of expectedFiles.keys()) {
    if (!seenFiles.has(expectedRel)) {
      changedPaths.push(`.inputs/${expectedRel}`);
    }
  }

  if (changedPaths.length > 0) {
    return {
      verdict: "changed",
      changedPaths: sanitizeChangedPaths(changedPaths),
    };
  }

  return { verdict: "clean" };
}

function classifyProbeError(error: unknown): {
  verdict: "changed" | "indeterminate";
  reasonCodes: string[];
  integrityLimit?: WorkspaceIntegrityLimit;
} {
  const limit = readWorkspaceIntegrityLimit(error);

  if (limit) {
    return {
      verdict: "indeterminate",
      reasonCodes: ["operational_integrity_limit"],
      integrityLimit: limit,
    };
  }
  if (isMaisterError(error)) {
    const reason =
      typeof error.details?.reason === "string"
        ? error.details.reason
        : "operational_integrity_probe_failed";

    if (reason === "operational_materialization_conflict") {
      return { verdict: "changed", reasonCodes: [reason] };
    }

    return { verdict: "indeterminate", reasonCodes: [reason] };
  }

  return {
    verdict: "indeterminate",
    reasonCodes: ["operational_integrity_probe_failed"],
  };
}

function baselineMetadataFields(baseline: OperationalIntegrityBaselineCore) {
  return {
    baselineDigest: canonicalOperationalBaselineDigest(baseline),
    sourceDigest: computeSourceDigest(baseline.source),
    sourceEntryCount: baseline.source.length,
    head: baseline.head,
    branch: baseline.branch,
    gitIdentity: baseline.gitIdentity,
    indexDigest: baseline.indexDigest,
    indexContentDigest: baseline.indexContentDigest,
    historyDigest: baseline.historyDigest,
    gitConfigDigest: baseline.gitConfigDigest ?? null,
    worktreeConfigDigest: baseline.worktreeConfigDigest ?? null,
    refs: refsArrayToRecord(baseline.refs),
  };
}

function emptyMetadataFields(baselineDigest: string) {
  return {
    baselineDigest,
    sourceDigest: ZERO_DIGEST,
    sourceEntryCount: 0,
    head: null,
    branch: null,
    gitIdentity: null,
    indexDigest: null,
    indexContentDigest: null,
    historyDigest: null,
    gitConfigDigest: null,
    worktreeConfigDigest: null,
    refs: {} as Record<string, string>,
  };
}

function requireActiveWorkspace(
  state: HostState,
  handle: string,
  runId: string,
  workspaceGeneration: number,
): {
  workspace: WorkspaceRow;
  preparationMode: string | null;
  inputDigest: string | null;
  materializationDigest: string | null;
} {
  const workspace = state.getWorkspace(handle);
  const execution = state.getWorkspaceExecutionState(handle);

  if (
    !workspace ||
    workspace.releasedAt !== null ||
    workspace.runId !== runId ||
    !execution ||
    execution.generation !== workspaceGeneration
  ) {
    throw new SupervisorError(
      "FENCED",
      "Workspace integrity target lost its generation or ownership",
      { details: { reason: "stale_workspace_generation" } },
    );
  }

  return {
    workspace,
    preparationMode: execution.preparationMode,
    inputDigest: execution.inputDigest,
    materializationDigest: execution.materializationDigest,
  };
}

export async function captureOperationalWorkspaceIntegrity(
  args: OperationalIntegrityServiceArgs &
    Readonly<{ request: WorkspaceIntegrityCaptureRequest }>,
): Promise<WorkspaceIntegrityResult> {
  const logger = createIntegrityLogger(args.logger);
  const now = args.now ?? (() => new Date());
  const startedAtMs = Date.now();
  const { state, sessions, handle, request, requestSha256, assertOwner } = args;
  const { payload, command, owner } = request;

  assertOwner();
  assertIntegrityLimitsNotExpired(payload.limits, now().getTime());

  const { workspace, preparationMode } = requireActiveWorkspace(
    state,
    handle,
    owner.runId,
    payload.workspaceGeneration,
  );
  const canonicalRuntimeRoot = await realpath(args.runtimeRoot);
  const managedRoot = join(
    canonicalRuntimeRoot,
    ".maister",
    "managed-workspaces",
  );
  const runDir = join(
    canonicalRuntimeRoot,
    ".maister",
    workspace.projectSlug,
    "runs",
    workspace.runId,
  );

  return withOperationalResourceLocks(
    {
      managedRoot,
      storeId: state.storeId,
      primaryPath: workspace.realPath,
      runtimePath: runDir,
      logger,
    },
    async () => {
      assertOwner();
      assertIntegrityLimitsNotExpired(payload.limits, now().getTime());

      const commitCapture = (
        fields: Omit<
          WorkspaceIntegrityResultBase,
          | "commandId"
          | "runId"
          | "hostKey"
          | "storeId"
          | "bootId"
          | "workspaceHandle"
          | "workspaceGeneration"
          | "requestSha256"
          | "stage"
          | "verifyPhase"
          | "generation"
          | "materializationDigest"
          | "contextVectorDigest"
        >,
      ): WorkspaceIntegrityResult =>
        commitIntegrityOutcome({
          state,
          handle,
          attempt: payload.attempt,
          base: {
            commandId: command.id,
            runId: owner.runId,
            hostKey: state.hostKey,
            storeId: state.storeId,
            bootId: state.bootId,
            workspaceHandle: handle,
            workspaceGeneration: payload.workspaceGeneration,
            requestSha256,
            stage: "capture",
            generation: 0,
            materializationDigest: null,
            contextVectorDigest: null,
            ...fields,
          },
        });

      const quiescence = checkQuiescence({
        state,
        sessions,
        workspace,
        mode: "strict",
      });

      if (!quiescence.quiescent) {
        const result = commitCapture({
          verdict: "indeterminate",
          reasonCodes: ["operational_execution_not_quiescent"],
          ...emptyMetadataFields(ZERO_DIGEST),
          changedPaths: [],
          integrityLimit: null,
          counters: {
            entries: 0,
            bytes: 0,
            durationMs: Math.max(0, Date.now() - startedAtMs),
          },
          snapshotId: null,
        });

        logger.warn(
          {
            commandId: command.id,
            workspaceHandle: handle,
            stage: "capture",
            cause: quiescence.cause,
            verdict: result.verdict,
          },
          "operational integrity capture deferred: workspace not quiescent",
        );

        return result;
      }

      try {
        await assertCanonicalDirectoryNoFollow(workspace.realPath);
      } catch (error) {
        const kind = classifyDirectoryCheckError(error);
        const result = commitCapture({
          verdict: kind,
          reasonCodes:
            kind === "changed"
              ? ["operational_integrity_root_replaced"]
              : ["operational_integrity_probe_failed"],
          ...emptyMetadataFields(ZERO_DIGEST),
          changedPaths: [],
          integrityLimit: null,
          counters: {
            entries: 0,
            bytes: 0,
            durationMs: Math.max(0, Date.now() - startedAtMs),
          },
          snapshotId: null,
        });

        logger.warn(
          {
            commandId: command.id,
            workspaceHandle: handle,
            stage: "capture",
            verdict: result.verdict,
            reasonCodes: result.reasonCodes,
          },
          "operational integrity capture primary root verification failed",
        );

        return result;
      }
      const resourceKind = resourceKindForWorkspace(workspace, preparationMode);
      const coreLimits = toCoreLimits(payload.limits);

      let baseline: OperationalIntegrityBaselineCore;
      let entries = 0;
      let bytes = 0;
      let durationMs = 0;

      try {
        const captured = await captureOperationalBaselineWithMetrics({
          cwd: workspace.realPath,
          resourceKind,
          version: 3,
          ownedRefs: payload.ownedBranchRef ? [payload.ownedBranchRef] : [],
          limits: coreLimits,
          stage: "baseline",
          resource: "primary",
          fs: createNodeOperationalIntegrityFs(),
          git: createNodeOperationalIntegrityGit(),
          nowIso: () => command.issuedAt,
          context: {
            runId: owner.runId,
            assignmentId: owner.assignmentId,
            assignmentEpoch: owner.assignmentEpoch,
            stage: "capture",
          },
          logger,
        });

        baseline = captured.baseline;
        entries = captured.metrics.observedEntries;
        bytes = captured.metrics.observedBytes;
        durationMs = captured.metrics.elapsedMs;
      } catch (error) {
        const classified = classifyProbeError(error);

        return commitCapture({
          verdict: classified.verdict,
          reasonCodes: sanitizeReasonCodes(classified.reasonCodes),
          ...emptyMetadataFields(ZERO_DIGEST),
          changedPaths: [],
          integrityLimit: classified.integrityLimit ?? null,
          counters: {
            entries: classified.integrityLimit?.observedEntries ?? 0,
            bytes: classified.integrityLimit?.observedBytes ?? 0,
            durationMs:
              classified.integrityLimit?.elapsedMs ??
              Math.max(0, Date.now() - startedAtMs),
          },
          snapshotId: null,
        });
      }

      const violations: string[] = [];
      const changedPaths: string[] = [];

      if (resourceKind === "plain_directory") {
        if (payload.expectedHead !== null || payload.ownedBranchRef !== null) {
          violations.push("operational_history_changed");
        }
        if (baseline.source.length > 0) {
          violations.push("operational_source_changed");
          changedPaths.push(...baseline.source.map((entry) => entry.path));
        }
      } else {
        if (
          payload.expectedHead !== null &&
          baseline.head !== payload.expectedHead
        ) {
          violations.push("operational_history_changed");
        }
        if (payload.ownedBranchRef !== null) {
          const expectedBranchName = payload.ownedBranchRef.slice(
            "refs/heads/".length,
          );
          const hasOwnedRef = baseline.refs.some(
            (ref) => ref.ref === payload.ownedBranchRef,
          );

          if (!hasOwnedRef || baseline.branch !== expectedBranchName) {
            violations.push("operational_owned_refs_changed");
          }
        }
      }

      if (violations.length > 0) {
        const result = commitCapture({
          verdict: "changed",
          reasonCodes: sanitizeReasonCodes(violations),
          ...baselineMetadataFields(baseline),
          changedPaths: sanitizeChangedPaths(changedPaths),
          integrityLimit: null,
          counters: { entries, bytes, durationMs },
          snapshotId: null,
        });

        logger.error(
          {
            commandId: command.id,
            workspaceHandle: handle,
            stage: "capture",
            generation: 0,
            verdict: result.verdict,
            reasonCodes: result.reasonCodes,
            durationMs,
            entries,
            bytes,
          },
          "operational integrity capture detected pre-existing contract violation",
        );

        return result;
      }

      assertOwner();
      // Idempotent retry after a crash between snapshot save and receipt commit
      const existingGen0 = await state.operationalIntegrity.loadSnapshot({
        workspaceId: handle,
        workspaceGeneration: payload.workspaceGeneration,
        resourceRole: "primary",
        resourceOrdinal: 0,
        generation: 0,
      });
      const baselineDigest = canonicalOperationalBaselineDigest(baseline);
      let snapshotId: string;

      if (existingGen0.ok) {
        if (existingGen0.snapshot.baselineDigest !== baselineDigest) {
          throw new SupervisorError(
            "CONFLICT",
            "Existing generation 0 integrity baseline disagrees with workspace state",
            { details: { reason: "stale_workspace_generation" } },
          );
        }
        snapshotId = existingGen0.snapshot.id;
      } else if (existingGen0.cause === "snapshot_missing") {
        const saved = await state.operationalIntegrity.saveSnapshot({
          workspaceId: handle,
          workspaceGeneration: payload.workspaceGeneration,
          resourceRole: "primary",
          resourceOrdinal: 0,
          generation: 0,
          baseline,
          materializationDigest: null,
          contextVectorDigest: null,
        });

        snapshotId = saved.id;
      } else {
        return commitCapture({
          verdict: "indeterminate",
          reasonCodes: ["operational_integrity_probe_failed"],
          ...baselineMetadataFields(baseline),
          changedPaths: [],
          integrityLimit: null,
          counters: { entries, bytes, durationMs },
          snapshotId: null,
        });
      }

      const result = commitCapture({
        verdict: "clean",
        reasonCodes: [],
        ...baselineMetadataFields(baseline),
        changedPaths: [],
        integrityLimit: null,
        counters: { entries, bytes, durationMs },
        snapshotId,
      });

      logger.info(
        {
          commandId: command.id,
          workspaceHandle: handle,
          stage: "capture",
          generation: 0,
          verdict: result.verdict,
          durationMs,
          entries,
          bytes,
        },
        "operational integrity capture completed",
      );

      return result;
    },
  );
}

export async function advanceOperationalWorkspaceIntegrity(
  args: OperationalIntegrityServiceArgs &
    Readonly<{ request: WorkspaceIntegrityAdvanceRequest }>,
): Promise<WorkspaceIntegrityResult> {
  const logger = createIntegrityLogger(args.logger);
  const now = args.now ?? (() => new Date());
  const startedAtMs = Date.now();
  const { state, sessions, handle, request, requestSha256, assertOwner } = args;
  const { payload, command, owner } = request;

  assertOwner();
  assertIntegrityLimitsNotExpired(payload.limits, now().getTime());

  const { workspace, inputDigest } = requireActiveWorkspace(
    state,
    handle,
    owner.runId,
    payload.workspaceGeneration,
  );
  const sortedMounts = normalizeContextMounts(payload.contextMounts);
  const canonicalRuntimeRoot = await realpath(args.runtimeRoot);
  const managedRoot = join(
    canonicalRuntimeRoot,
    ".maister",
    "managed-workspaces",
  );
  const runDir = join(
    canonicalRuntimeRoot,
    ".maister",
    workspace.projectSlug,
    "runs",
    workspace.runId,
  );
  const contextRoot = join(runDir, "context");
  const contextPaths = sortedMounts.map((mount) =>
    join(contextRoot, mount.digest),
  );

  return withOperationalResourceLocks(
    {
      managedRoot,
      storeId: state.storeId,
      primaryPath: workspace.realPath,
      contextPaths,
      runtimePath: runDir,
      logger,
    },
    async () => {
      assertOwner();
      assertIntegrityLimitsNotExpired(payload.limits, now().getTime());

      const commitAdvance = (
        fields: Omit<
          WorkspaceIntegrityResultBase,
          | "commandId"
          | "runId"
          | "hostKey"
          | "storeId"
          | "bootId"
          | "workspaceHandle"
          | "workspaceGeneration"
          | "requestSha256"
          | "stage"
          | "verifyPhase"
          | "materializationDigest"
        >,
      ): WorkspaceIntegrityResult =>
        commitIntegrityOutcome({
          state,
          handle,
          attempt: payload.attempt,
          base: {
            commandId: command.id,
            runId: owner.runId,
            hostKey: state.hostKey,
            storeId: state.storeId,
            bootId: state.bootId,
            workspaceHandle: handle,
            workspaceGeneration: payload.workspaceGeneration,
            requestSha256,
            stage: "advance",
            materializationDigest: payload.materializationDigest,
            ...fields,
          },
        });

      const quiescence = checkQuiescence({
        state,
        sessions,
        workspace,
        mode: "strict",
      });

      if (!quiescence.quiescent) {
        return commitAdvance({
          generation: payload.expectedBaselineGeneration,
          verdict: "indeterminate",
          reasonCodes: ["operational_execution_not_quiescent"],
          ...emptyMetadataFields(payload.expectedBaselineDigest),
          contextVectorDigest: null,
          changedPaths: [],
          integrityLimit: null,
          counters: {
            entries: 0,
            bytes: 0,
            durationMs: Math.max(0, Date.now() - startedAtMs),
          },
          snapshotId: null,
        });
      }

      // CAS check on prior primary snapshot
      const priorLoaded = await state.operationalIntegrity.loadSnapshot({
        workspaceId: handle,
        workspaceGeneration: payload.workspaceGeneration,
        resourceRole: "primary",
        resourceOrdinal: 0,
        generation: payload.expectedBaselineGeneration,
      });

      if (!priorLoaded.ok) {
        if (priorLoaded.cause === "snapshot_missing") {
          throw new SupervisorError(
            "CONFLICT",
            "Prior baseline generation does not exist for CAS advance",
            { details: { reason: "stale_workspace_generation" } },
          );
        }

        return commitAdvance({
          generation: payload.expectedBaselineGeneration,
          verdict: "indeterminate",
          reasonCodes: ["operational_integrity_probe_failed"],
          ...emptyMetadataFields(payload.expectedBaselineDigest),
          contextVectorDigest: null,
          changedPaths: [],
          integrityLimit: null,
          counters: {
            entries: 0,
            bytes: 0,
            durationMs: Math.max(0, Date.now() - startedAtMs),
          },
          snapshotId: null,
        });
      }

      if (
        priorLoaded.snapshot.baselineDigest !== payload.expectedBaselineDigest
      ) {
        throw new SupervisorError(
          "CONFLICT",
          "Expected baseline digest does not match stored snapshot",
          { details: { reason: "stale_workspace_generation" } },
        );
      }

      try {
        await assertCanonicalDirectoryNoFollow(workspace.realPath);
      } catch (error) {
        const kind = classifyDirectoryCheckError(error);

        return commitAdvance({
          generation: payload.expectedBaselineGeneration,
          verdict: kind,
          reasonCodes:
            kind === "changed"
              ? ["operational_integrity_root_replaced"]
              : ["operational_integrity_probe_failed"],
          ...baselineMetadataFields(priorLoaded.baseline),
          contextVectorDigest: null,
          changedPaths: [],
          integrityLimit: null,
          counters: {
            entries: 0,
            bytes: 0,
            durationMs: Math.max(0, Date.now() - startedAtMs),
          },
          snapshotId: null,
        });
      }

      const budget = new IntegrityScanBudget(
        toCoreLimits(payload.limits),
        startedAtMs,
      );
      const fsAdapter = createNodeOperationalIntegrityFs();
      const gitAdapter = createNodeOperationalIntegrityGit();
      const nextGeneration = payload.expectedBaselineGeneration + 1;

      let nextPrimaryBaseline: OperationalIntegrityBaselineCore | null = null;
      const verdicts: IntegrityVerdict[] = [];
      const reasonCodes: string[] = [];
      const changedPaths: string[] = [];
      let integrityLimit: WorkspaceIntegrityLimit | null = null;

      // 1. Verify primary workspace.realPath matches prior baseline with empty ownedPaths delta
      const beforePrimaryEntries = budget.observedEntries;
      const beforePrimaryBytes = budget.observedBytes;
      const beforePrimaryElapsed = budget.elapsedMs();

      try {
        const advanced = await captureOperationalGenerationWithMetrics({
          cwd: workspace.realPath,
          baseline: priorLoaded.baseline,
          ownedPaths: [],
          limits: budget.remainingLimits(),
          stage: "materialization",
          resource: "primary",
          fs: fsAdapter,
          git: gitAdapter,
          context: {
            runId: owner.runId,
            assignmentId: owner.assignmentId,
            assignmentEpoch: owner.assignmentEpoch,
            stage: "advance",
          },
          logger,
        });

        nextPrimaryBaseline = advanced.baseline;
        budget.recordCoreMetrics(advanced.metrics);
        verdicts.push("clean");
      } catch (error) {
        const classified = classifyProbeError(error);

        verdicts.push(classified.verdict);
        reasonCodes.push(...classified.reasonCodes);
        if (classified.integrityLimit && !integrityLimit) {
          integrityLimit = budget.normalizeCoreLimit(
            classified.integrityLimit,
            beforePrimaryEntries,
            beforePrimaryBytes,
            beforePrimaryElapsed,
          );
        }
        if (classified.verdict === "changed") {
          const preDiffHit = budget.checkBeforeSubScan(
            "materialization",
            "primary",
          );

          if (!preDiffHit) {
            try {
              const diff = await verifyOperationalIntegrityWithMetrics({
                cwd: workspace.realPath,
                baseline: priorLoaded.baseline,
                limits: budget.remainingLimits(),
                stage: "materialization",
                resource: "primary",
                fs: fsAdapter,
                git: gitAdapter,
                logger,
              });

              changedPaths.push(...diff.result.changedPaths);
              reasonCodes.push(...diff.result.reasonCodes);
              budget.recordCoreMetrics(diff.metrics);
            } catch {
              // Keep operational_materialization_conflict already recorded
            }
          }
        }
      }

      // 2. Verify sealed inputs/{materializationDigest}/ directory under shared budget
      if (!integrityLimit) {
        const inputsCheck = await verifySealedInputsDirectory({
          runDir,
          manifestDigest: payload.materializationDigest,
          expectedInputDigest: inputDigest,
          budget,
          stage: "materialization",
        });

        if (inputsCheck.verdict === "changed") {
          verdicts.push("changed");
          reasonCodes.push(
            "operational_materialization_conflict",
            "workspace_input_changed",
          );
          changedPaths.push(...inputsCheck.changedPaths);
        } else if (inputsCheck.verdict === "indeterminate") {
          verdicts.push("indeterminate");
          reasonCodes.push(inputsCheck.reason);
          if (inputsCheck.integrityLimit && !integrityLimit) {
            integrityLimit = inputsCheck.integrityLimit;
          }
        }
      }

      // 3. Capture and verify every materialized context repository under shared budget
      const capturedContexts: Array<{
        mount: IntegrityContextMountTarget;
        baseline: OperationalIntegrityBaselineCore;
        baselineDigest: string;
      }> = [];

      for (const mount of sortedMounts) {
        const preMountHit = budget.checkBeforeSubScan(
          "materialization",
          "context",
        );

        if (preMountHit) {
          verdicts.push("indeterminate");
          reasonCodes.push("operational_integrity_limit");
          if (!integrityLimit) integrityLimit = preMountHit;
          break;
        }

        const ctxDir = join(contextRoot, mount.digest);

        try {
          const canonicalCtx = await assertCanonicalDirectoryNoFollow(ctxDir);

          if (!isUnderRoot(contextRoot, canonicalCtx.realPath)) {
            verdicts.push("changed");
            reasonCodes.push("operational_context_integrity_refused");
            changedPaths.push(`.context/${mount.ordinal}`);
            continue;
          }
        } catch (error) {
          const kind = classifyDirectoryCheckError(error);

          verdicts.push(kind);
          if (kind === "changed") {
            reasonCodes.push("operational_context_integrity_refused");
            changedPaths.push(`.context/${mount.ordinal}`);
          } else {
            reasonCodes.push("operational_integrity_probe_failed");
          }
          continue;
        }

        const beforeCtxEntries = budget.observedEntries;
        const beforeCtxBytes = budget.observedBytes;
        const beforeCtxElapsed = budget.elapsedMs();

        try {
          const ctxCaptured = await captureOperationalBaselineWithMetrics({
            cwd: ctxDir,
            resourceKind: "ephemeral_checkout",
            version: 3,
            ownedRefs: [],
            limits: budget.remainingLimits(),
            stage: "materialization",
            resource: "context",
            fs: fsAdapter,
            git: gitAdapter,
            nowIso: () => command.issuedAt,
            context: {
              runId: owner.runId,
              assignmentId: owner.assignmentId,
              assignmentEpoch: owner.assignmentEpoch,
              stage: "advance_context",
            },
            logger,
          });

          budget.recordCoreMetrics(ctxCaptured.metrics);
          if (ctxCaptured.baseline.head !== mount.expectedHead) {
            verdicts.push("changed");
            reasonCodes.push("operational_context_integrity_refused");
            changedPaths.push(`.context/${mount.ordinal}`);
            continue;
          }
          const ctxBaselineWithGen: OperationalIntegrityBaselineCore = {
            ...ctxCaptured.baseline,
            generation: nextGeneration,
          };

          capturedContexts.push({
            mount,
            baseline: ctxBaselineWithGen,
            baselineDigest:
              canonicalOperationalBaselineDigest(ctxBaselineWithGen),
          });
        } catch (error) {
          const classified = classifyProbeError(error);

          verdicts.push(classified.verdict);
          reasonCodes.push(
            ...(classified.verdict === "changed"
              ? [
                  "operational_context_integrity_refused",
                  ...classified.reasonCodes,
                ]
              : classified.reasonCodes),
          );
          if (classified.integrityLimit && !integrityLimit) {
            integrityLimit = budget.normalizeCoreLimit(
              classified.integrityLimit,
              beforeCtxEntries,
              beforeCtxBytes,
              beforeCtxElapsed,
            );
          }
        }
      }

      const overallVerdict = aggregateVerdict(verdicts);
      const durationMs = budget.elapsedMs();

      if (overallVerdict !== "clean" || !nextPrimaryBaseline) {
        const result = commitAdvance({
          generation: payload.expectedBaselineGeneration,
          verdict: overallVerdict,
          reasonCodes: sanitizeReasonCodes(reasonCodes),
          ...baselineMetadataFields(priorLoaded.baseline),
          contextVectorDigest: null,
          changedPaths: sanitizeChangedPaths(changedPaths),
          integrityLimit,
          counters: {
            entries: budget.observedEntries,
            bytes: budget.observedBytes,
            durationMs,
          },
          snapshotId: null,
        });

        logger.warn(
          {
            commandId: command.id,
            workspaceHandle: handle,
            stage: "advance",
            generation: payload.expectedBaselineGeneration,
            verdict: result.verdict,
            reasonCodes: result.reasonCodes,
            durationMs,
          },
          "operational integrity advance did not produce a clean baseline",
        );

        return result;
      }

      const contextVectorDigest =
        capturedContexts.length === 0
          ? null
          : workspaceEvidenceDigest(
              capturedContexts.map((c) => ({
                ordinal: c.mount.ordinal,
                digest: c.mount.digest,
                expectedHead: c.mount.expectedHead,
                baselineDigest: c.baselineDigest,
              })),
            );

      assertOwner();
      const nextPrimaryDigest =
        canonicalOperationalBaselineDigest(nextPrimaryBaseline);
      const existingNext = await state.operationalIntegrity.loadSnapshot({
        workspaceId: handle,
        workspaceGeneration: payload.workspaceGeneration,
        resourceRole: "primary",
        resourceOrdinal: 0,
        generation: nextGeneration,
      });

      let primarySnapshotId: string;

      if (existingNext.ok) {
        if (
          existingNext.snapshot.baselineDigest !== nextPrimaryDigest ||
          existingNext.snapshot.materializationDigest !==
            payload.materializationDigest ||
          existingNext.snapshot.contextVectorDigest !== contextVectorDigest
        ) {
          throw new SupervisorError(
            "CONFLICT",
            "Target generation baseline already exists with a different digest",
            { details: { reason: "stale_workspace_generation" } },
          );
        }
        primarySnapshotId = existingNext.snapshot.id;
      } else if (existingNext.cause === "snapshot_missing") {
        const savedPrimary = await state.operationalIntegrity.saveSnapshot({
          workspaceId: handle,
          workspaceGeneration: payload.workspaceGeneration,
          resourceRole: "primary",
          resourceOrdinal: 0,
          generation: nextGeneration,
          baseline: nextPrimaryBaseline,
          materializationDigest: payload.materializationDigest,
          contextVectorDigest,
        });

        primarySnapshotId = savedPrimary.id;
      } else {
        throw new SupervisorError(
          "PRECONDITION",
          "Existing target integrity snapshot store is corrupted",
          { details: { reason: "operational_integrity_probe_failed" } },
        );
      }

      for (const ctx of capturedContexts) {
        const existingCtx = await state.operationalIntegrity.loadSnapshot({
          workspaceId: handle,
          workspaceGeneration: payload.workspaceGeneration,
          resourceRole: "context",
          resourceOrdinal: ctx.mount.ordinal,
          generation: nextGeneration,
        });

        if (existingCtx.ok) {
          if (existingCtx.snapshot.baselineDigest !== ctx.baselineDigest) {
            throw new SupervisorError(
              "CONFLICT",
              "Existing context baseline disagrees with captured digest",
              { details: { reason: "stale_workspace_generation" } },
            );
          }
          continue;
        }
        if (existingCtx.cause !== "snapshot_missing") {
          throw new SupervisorError(
            "PRECONDITION",
            "Existing context integrity snapshot store is corrupted",
            { details: { reason: "operational_integrity_probe_failed" } },
          );
        }
        await state.operationalIntegrity.saveSnapshot({
          workspaceId: handle,
          workspaceGeneration: payload.workspaceGeneration,
          resourceRole: "context",
          resourceOrdinal: ctx.mount.ordinal,
          generation: nextGeneration,
          baseline: ctx.baseline,
          materializationDigest: payload.materializationDigest,
          contextVectorDigest,
        });
      }

      const result = commitAdvance({
        generation: nextGeneration,
        verdict: "clean",
        reasonCodes: [],
        ...baselineMetadataFields(nextPrimaryBaseline),
        contextVectorDigest,
        changedPaths: [],
        integrityLimit: null,
        counters: {
          entries: budget.observedEntries,
          bytes: budget.observedBytes,
          durationMs,
        },
        snapshotId: primarySnapshotId,
      });

      logger.info(
        {
          commandId: command.id,
          workspaceHandle: handle,
          stage: "advance",
          generation: nextGeneration,
          contextCount: capturedContexts.length,
          verdict: result.verdict,
          durationMs,
          entries: budget.observedEntries,
          bytes: budget.observedBytes,
        },
        "operational integrity advance completed",
      );

      return result;
    },
  );
}

export async function verifyOperationalWorkspaceIntegrity(
  args: OperationalIntegrityServiceArgs &
    Readonly<{ request: WorkspaceIntegrityVerifyRequest }>,
): Promise<WorkspaceIntegrityResult> {
  const logger = createIntegrityLogger(args.logger);
  const now = args.now ?? (() => new Date());
  const startedAtMs = Date.now();
  const { state, sessions, handle, request, requestSha256, assertOwner } = args;
  const { payload, command, owner } = request;

  assertOwner();
  assertIntegrityLimitsNotExpired(payload.limits, now().getTime());

  const { workspace, inputDigest } = requireActiveWorkspace(
    state,
    handle,
    owner.runId,
    payload.workspaceGeneration,
  );
  const sortedMounts = normalizeContextMounts(payload.contextMounts);
  const canonicalRuntimeRoot = await realpath(args.runtimeRoot);
  const managedRoot = join(
    canonicalRuntimeRoot,
    ".maister",
    "managed-workspaces",
  );
  const runDir = join(
    canonicalRuntimeRoot,
    ".maister",
    workspace.projectSlug,
    "runs",
    workspace.runId,
  );
  const contextRoot = join(runDir, "context");
  const contextPaths = sortedMounts.map((mount) =>
    join(contextRoot, mount.digest),
  );

  return withOperationalResourceLocks(
    {
      managedRoot,
      storeId: state.storeId,
      primaryPath: workspace.realPath,
      contextPaths,
      runtimePath: runDir,
      logger,
    },
    async () => {
      assertOwner();
      assertIntegrityLimitsNotExpired(payload.limits, now().getTime());

      const commitVerify = (
        fields: Omit<
          WorkspaceIntegrityResultBase,
          | "commandId"
          | "runId"
          | "hostKey"
          | "storeId"
          | "bootId"
          | "workspaceHandle"
          | "workspaceGeneration"
          | "requestSha256"
          | "stage"
          | "verifyPhase"
          | "generation"
        >,
      ): WorkspaceIntegrityResult =>
        commitIntegrityOutcome({
          state,
          handle,
          attempt: payload.attempt,
          base: {
            commandId: command.id,
            runId: owner.runId,
            hostKey: state.hostKey,
            storeId: state.storeId,
            bootId: state.bootId,
            workspaceHandle: handle,
            workspaceGeneration: payload.workspaceGeneration,
            requestSha256,
            stage: "verify",
            verifyPhase: payload.verifyPhase,
            generation: payload.expectedBaselineGeneration,
            ...fields,
          },
        });

      const quiescenceMode: OperationalQuiescenceMode =
        payload.verifyPhase === "pre_prompt" ? "idle_session" : "strict";
      const quiescence = checkQuiescence({
        state,
        sessions,
        workspace,
        mode: quiescenceMode,
      });

      if (!quiescence.quiescent) {
        const result = commitVerify({
          verdict: "indeterminate",
          reasonCodes: ["operational_execution_not_quiescent"],
          ...emptyMetadataFields(payload.expectedBaselineDigest),
          materializationDigest: payload.materializationDigest ?? null,
          contextVectorDigest: payload.contextVectorDigest ?? null,
          changedPaths: [],
          integrityLimit: null,
          counters: {
            entries: 0,
            bytes: 0,
            durationMs: Math.max(0, Date.now() - startedAtMs),
          },
          snapshotId: null,
        });

        logger.warn(
          {
            commandId: command.id,
            workspaceHandle: handle,
            stage: "verify",
            verifyPhase: payload.verifyPhase,
            quiescenceMode,
            cause: quiescence.cause,
            verdict: result.verdict,
          },
          "operational integrity verify deferred: workspace not quiescent",
        );

        return result;
      }

      const loaded = await state.operationalIntegrity.loadSnapshot({
        workspaceId: handle,
        workspaceGeneration: payload.workspaceGeneration,
        resourceRole: "primary",
        resourceOrdinal: 0,
        generation: payload.expectedBaselineGeneration,
      });

      if (!loaded.ok) {
        const result = commitVerify({
          verdict: "indeterminate",
          reasonCodes: ["operational_integrity_probe_failed"],
          ...emptyMetadataFields(payload.expectedBaselineDigest),
          materializationDigest: payload.materializationDigest ?? null,
          contextVectorDigest: payload.contextVectorDigest ?? null,
          changedPaths: [],
          integrityLimit: null,
          counters: {
            entries: 0,
            bytes: 0,
            durationMs: Math.max(0, Date.now() - startedAtMs),
          },
          snapshotId: null,
        });

        logger.error(
          {
            commandId: command.id,
            workspaceHandle: handle,
            stage: "verify",
            verifyPhase: payload.verifyPhase,
            cause: loaded.cause,
            verdict: result.verdict,
          },
          "operational integrity verify failed: stored private baseline unavailable or corrupt",
        );

        return result;
      }

      if (loaded.snapshot.baselineDigest !== payload.expectedBaselineDigest) {
        throw new SupervisorError(
          "CONFLICT",
          "Expected baseline digest does not match stored snapshot",
          { details: { reason: "stale_workspace_generation" } },
        );
      }

      const effectiveMaterializationDigest =
        payload.materializationDigest ?? loaded.snapshot.materializationDigest;
      const effectiveContextVectorDigest =
        payload.contextVectorDigest ?? loaded.snapshot.contextVectorDigest;

      try {
        await assertCanonicalDirectoryNoFollow(workspace.realPath);
      } catch (error) {
        const kind = classifyDirectoryCheckError(error);
        const result = commitVerify({
          verdict: kind,
          reasonCodes:
            kind === "changed"
              ? ["operational_integrity_root_replaced"]
              : ["operational_integrity_probe_failed"],
          ...baselineMetadataFields(loaded.baseline),
          materializationDigest: effectiveMaterializationDigest,
          contextVectorDigest: effectiveContextVectorDigest,
          changedPaths: [],
          integrityLimit: null,
          counters: {
            entries: 0,
            bytes: 0,
            durationMs: Math.max(0, Date.now() - startedAtMs),
          },
          snapshotId: loaded.snapshot.id,
        });

        logger.warn(
          {
            commandId: command.id,
            workspaceHandle: handle,
            stage: "verify",
            verifyPhase: payload.verifyPhase,
            verdict: result.verdict,
            reasonCodes: result.reasonCodes,
          },
          "operational integrity verify primary root verification failed",
        );

        return result;
      }

      const budget = new IntegrityScanBudget(
        toCoreLimits(payload.limits),
        startedAtMs,
      );
      const coreStage = verifyPhaseToCoreStage(payload.verifyPhase);
      const fsAdapter = createNodeOperationalIntegrityFs();
      const gitAdapter = createNodeOperationalIntegrityGit();

      const verdicts: IntegrityVerdict[] = [];
      const reasonCodes: string[] = [];
      const changedPaths: string[] = [];
      let integrityLimit: WorkspaceIntegrityLimit | null = null;

      // 1. Primary workspace verify under shared budget
      const beforePrimaryEntries = budget.observedEntries;
      const beforePrimaryBytes = budget.observedBytes;
      const beforePrimaryElapsed = budget.elapsedMs();
      const primaryVerify = await verifyOperationalIntegrityWithMetrics({
        cwd: workspace.realPath,
        baseline: loaded.baseline,
        limits: budget.remainingLimits(),
        stage: coreStage,
        resource: "primary",
        fs: fsAdapter,
        git: gitAdapter,
        context: {
          runId: owner.runId,
          assignmentId:
            owner.kind === "assignment"
              ? owner.assignmentId
              : owner.releasedAssignmentId,
          assignmentEpoch:
            owner.kind === "assignment"
              ? owner.assignmentEpoch
              : owner.releasedEpoch,
          stage: payload.verifyPhase,
        },
        logger,
      });

      verdicts.push(primaryVerify.result.verdict);
      reasonCodes.push(...primaryVerify.result.reasonCodes);
      changedPaths.push(...primaryVerify.result.changedPaths);
      if (primaryVerify.result.integrityLimit) {
        integrityLimit = budget.normalizeCoreLimit(
          primaryVerify.result.integrityLimit,
          beforePrimaryEntries,
          beforePrimaryBytes,
          beforePrimaryElapsed,
        );
      } else {
        budget.recordCoreMetrics(primaryVerify.metrics);
      }

      // Cross-check optional caller-pinned head/branch against loaded baseline
      if (
        payload.expectedHead !== undefined &&
        payload.expectedHead !== null &&
        loaded.baseline.head !== payload.expectedHead
      ) {
        verdicts.push("changed");
        reasonCodes.push("operational_history_changed");
      }
      if (
        payload.ownedBranchRef !== undefined &&
        payload.ownedBranchRef !== null &&
        !loaded.baseline.refs.some((r) => r.ref === payload.ownedBranchRef)
      ) {
        verdicts.push("changed");
        reasonCodes.push("operational_owned_refs_changed");
      }

      // 2. Sealed inputs verify under shared budget
      if (
        payload.materializationDigest !== undefined &&
        payload.materializationDigest !== null &&
        loaded.snapshot.materializationDigest !== null &&
        payload.materializationDigest !== loaded.snapshot.materializationDigest
      ) {
        verdicts.push("changed");
        reasonCodes.push(
          "workspace_input_changed",
          "operational_integrity_refused",
        );
      } else if (effectiveMaterializationDigest !== null && !integrityLimit) {
        const inputsCheck = await verifySealedInputsDirectory({
          runDir,
          manifestDigest: effectiveMaterializationDigest,
          expectedInputDigest: inputDigest,
          budget,
          stage: coreStage,
        });

        if (inputsCheck.verdict === "changed") {
          verdicts.push("changed");
          reasonCodes.push(
            "workspace_input_changed",
            "operational_integrity_refused",
          );
          changedPaths.push(...inputsCheck.changedPaths);
        } else if (inputsCheck.verdict === "indeterminate") {
          verdicts.push("indeterminate");
          reasonCodes.push(inputsCheck.reason);
          if (inputsCheck.integrityLimit && !integrityLimit) {
            integrityLimit = inputsCheck.integrityLimit;
          }
        }
      }

      // 3. Context repositories verify under shared budget
      if (
        payload.contextVectorDigest !== undefined &&
        payload.contextVectorDigest !== loaded.snapshot.contextVectorDigest
      ) {
        verdicts.push("changed");
        reasonCodes.push("operational_context_integrity_refused");
      }
      if (
        loaded.snapshot.contextVectorDigest !== null &&
        sortedMounts.length === 0
      ) {
        verdicts.push("indeterminate");
        reasonCodes.push("operational_integrity_probe_failed");
      }

      const verifiedContextVectorEntries: Array<{
        ordinal: number;
        digest: string;
        expectedHead: string;
        baselineDigest: string;
      }> = [];
      let allContextSnapshotsLoaded = true;

      for (const mount of sortedMounts) {
        if (integrityLimit) break;
        const preMountHit = budget.checkBeforeSubScan(coreStage, "context");

        if (preMountHit) {
          verdicts.push("indeterminate");
          reasonCodes.push("operational_integrity_limit");
          if (!integrityLimit) integrityLimit = preMountHit;
          allContextSnapshotsLoaded = false;
          break;
        }

        const ctxLoaded = await state.operationalIntegrity.loadSnapshot({
          workspaceId: handle,
          workspaceGeneration: payload.workspaceGeneration,
          resourceRole: "context",
          resourceOrdinal: mount.ordinal,
          generation: payload.expectedBaselineGeneration,
        });

        if (!ctxLoaded.ok) {
          verdicts.push("indeterminate");
          reasonCodes.push("operational_integrity_probe_failed");
          allContextSnapshotsLoaded = false;
          continue;
        }
        verifiedContextVectorEntries.push({
          ordinal: mount.ordinal,
          digest: mount.digest,
          expectedHead: mount.expectedHead,
          baselineDigest: ctxLoaded.snapshot.baselineDigest,
        });
        if (ctxLoaded.baseline.head !== mount.expectedHead) {
          verdicts.push("changed");
          reasonCodes.push("operational_context_integrity_refused");
          changedPaths.push(`.context/${mount.ordinal}`);
          continue;
        }
        const ctxDir = join(contextRoot, mount.digest);

        try {
          const canonicalCtx = await assertCanonicalDirectoryNoFollow(ctxDir);

          if (!isUnderRoot(contextRoot, canonicalCtx.realPath)) {
            verdicts.push("changed");
            reasonCodes.push("operational_context_integrity_refused");
            changedPaths.push(`.context/${mount.ordinal}`);
            continue;
          }
        } catch (error) {
          const kind = classifyDirectoryCheckError(error);

          verdicts.push(kind);
          if (kind === "changed") {
            reasonCodes.push("operational_context_integrity_refused");
            changedPaths.push(`.context/${mount.ordinal}`);
          } else {
            reasonCodes.push("operational_integrity_probe_failed");
          }
          continue;
        }

        const beforeCtxEntries = budget.observedEntries;
        const beforeCtxBytes = budget.observedBytes;
        const beforeCtxElapsed = budget.elapsedMs();
        const ctxVerify = await verifyOperationalIntegrityWithMetrics({
          cwd: ctxDir,
          baseline: ctxLoaded.baseline,
          limits: budget.remainingLimits(),
          stage: coreStage,
          resource: "context",
          fs: fsAdapter,
          git: gitAdapter,
          logger,
        });

        if (ctxVerify.result.integrityLimit) {
          const normalizedLimit = budget.normalizeCoreLimit(
            ctxVerify.result.integrityLimit,
            beforeCtxEntries,
            beforeCtxBytes,
            beforeCtxElapsed,
          );

          if (!integrityLimit) integrityLimit = normalizedLimit;
        } else {
          budget.recordCoreMetrics(ctxVerify.metrics);
        }
        if (ctxVerify.result.verdict === "changed") {
          verdicts.push("changed");
          reasonCodes.push(
            "operational_context_integrity_refused",
            ...ctxVerify.result.reasonCodes,
          );
          changedPaths.push(
            ...ctxVerify.result.changedPaths.map(
              (rel) => `.context/${mount.ordinal}/${rel}`,
            ),
          );
        } else if (ctxVerify.result.verdict === "indeterminate") {
          verdicts.push("indeterminate");
          reasonCodes.push(...ctxVerify.result.reasonCodes);
        }
      }

      if (
        !integrityLimit &&
        allContextSnapshotsLoaded &&
        loaded.snapshot.contextVectorDigest !== null &&
        sortedMounts.length > 0
      ) {
        const recomputedContextVector = workspaceEvidenceDigest(
          verifiedContextVectorEntries,
        );

        if (recomputedContextVector !== loaded.snapshot.contextVectorDigest) {
          verdicts.push("changed");
          reasonCodes.push("operational_context_integrity_refused");
        }
      }

      const overallVerdict = aggregateVerdict(verdicts);
      const durationMs = budget.elapsedMs();

      const result = commitVerify({
        verdict: overallVerdict,
        reasonCodes: sanitizeReasonCodes(reasonCodes),
        ...baselineMetadataFields(loaded.baseline),
        materializationDigest: effectiveMaterializationDigest,
        contextVectorDigest: effectiveContextVectorDigest,
        changedPaths: sanitizeChangedPaths(changedPaths),
        integrityLimit,
        counters: {
          entries: budget.observedEntries,
          bytes: budget.observedBytes,
          durationMs,
        },
        snapshotId: loaded.snapshot.id,
      });

      const logPayload = {
        commandId: command.id,
        workspaceHandle: handle,
        stage: "verify",
        verifyPhase: payload.verifyPhase,
        generation: payload.expectedBaselineGeneration,
        verdict: result.verdict,
        reasonCodes: result.reasonCodes,
        durationMs,
        entries: budget.observedEntries,
        bytes: budget.observedBytes,
      };

      if (overallVerdict === "changed") {
        logger.error(
          logPayload,
          "operational integrity verify detected contract violation",
        );
      } else if (overallVerdict === "indeterminate") {
        logger.warn(
          logPayload,
          "operational integrity verify was indeterminate",
        );
      } else {
        logger.info(logPayload, "operational integrity verify completed clean");
      }

      return result;
    },
  );
}
