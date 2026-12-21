import type { DatabaseSync } from "node:sqlite";
import type { Logger } from "pino";
import type { OperationalIntegrityBaselineCore } from "../../runtime/operational-integrity";
import type { SqliteStorage } from "./sqlite-storage";

import { createHash, randomUUID } from "node:crypto";
import {
  chmodSync,
  constants as fsConstants,
  lstatSync,
  mkdirSync,
  readdirSync,
  unlinkSync,
} from "node:fs";
import { chmod, mkdir, open, realpath, rename, rm, rmdir } from "node:fs/promises";
import path from "node:path";

import pino from "pino";

import { canonicalCommandJson } from "../../runtime/command-json";
import { canonicalOperationalBaselineDigest } from "../../runtime/operational-integrity";
import { SupervisorError } from "./types";
import { isUnderRoot } from "./workspace-roots";

export const OPERATIONAL_INTEGRITY_SCHEMA = `
CREATE TABLE IF NOT EXISTS operational_integrity_snapshots (
  id TEXT PRIMARY KEY NOT NULL,
  workspace_id TEXT NOT NULL,
  workspace_generation INTEGER NOT NULL CHECK (workspace_generation >= 1),
  resource_role TEXT NOT NULL CHECK (resource_role IN ('primary', 'context')),
  resource_ordinal INTEGER NOT NULL CHECK (resource_ordinal >= 0),
  generation INTEGER NOT NULL CHECK (generation >= 0),
  baseline_digest TEXT NOT NULL CHECK (length(baseline_digest) = 64 AND baseline_digest NOT GLOB '*[^a-f0-9]*'),
  blob_rel_path TEXT NOT NULL,
  blob_sha256 TEXT NOT NULL CHECK (length(blob_sha256) = 64 AND blob_sha256 NOT GLOB '*[^a-f0-9]*'),
  blob_size_bytes INTEGER NOT NULL CHECK (blob_size_bytes >= 0),
  materialization_digest TEXT CHECK (materialization_digest IS NULL OR (length(materialization_digest) = 64 AND materialization_digest NOT GLOB '*[^a-f0-9]*')),
  context_vector_digest TEXT CHECK (context_vector_digest IS NULL OR (length(context_vector_digest) = 64 AND context_vector_digest NOT GLOB '*[^a-f0-9]*')),
  created_at TEXT NOT NULL,
  acked_at TEXT,
  deleted_at TEXT,
  UNIQUE (workspace_id, workspace_generation, resource_role, resource_ordinal, generation)
) STRICT;
CREATE INDEX IF NOT EXISTS operational_integrity_snapshots_ws_idx
  ON operational_integrity_snapshots (workspace_id, deleted_at, acked_at);

CREATE TABLE IF NOT EXISTS operational_integrity_commands (
  command_id TEXT PRIMARY KEY NOT NULL,
  workspace_id TEXT NOT NULL,
  stage TEXT NOT NULL CHECK (stage IN ('capture', 'advance', 'verify')),
  verify_phase TEXT CHECK (
    (stage = 'verify' AND verify_phase IN ('pre_create', 'pre_prompt', 'post_checkpoint', 'pre_resume', 'terminal', 'cleanup'))
    OR (stage <> 'verify' AND verify_phase IS NULL)
  ),
  attempt INTEGER NOT NULL CHECK (attempt >= 1),
  verdict TEXT NOT NULL CHECK (verdict IN ('clean', 'changed', 'indeterminate')),
  receipt_digest TEXT NOT NULL CHECK (length(receipt_digest) = 64 AND receipt_digest NOT GLOB '*[^a-f0-9]*'),
  snapshot_id TEXT,
  created_at TEXT NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS operational_integrity_commands_ws_idx
  ON operational_integrity_commands (workspace_id, created_at);
CREATE INDEX IF NOT EXISTS operational_integrity_commands_snapshot_idx
  ON operational_integrity_commands (snapshot_id)
  WHERE snapshot_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS operational_worktree_branches (
  workspace_id TEXT PRIMARY KEY NOT NULL,
  branch_ref TEXT NOT NULL UNIQUE,
  base_commit TEXT NOT NULL CHECK ((length(base_commit) = 40 OR length(base_commit) = 64) AND base_commit NOT GLOB '*[^a-f0-9]*'),
  created_at TEXT NOT NULL,
  deleted_at TEXT
) STRICT;
`;

export const OPERATIONAL_INTEGRITY_DIR_NAME = "operational-integrity";
const BLOB_REL_PATH_PATTERN = /^[0-9a-f]{64}\/[A-Za-z0-9_-]{1,128}\.json$/;

export type OperationalSnapshotRole = "primary" | "context";
export type OperationalIntegrityStage = "capture" | "advance" | "verify";
export type OperationalIntegrityVerifyPhase =
  | "pre_create"
  | "pre_prompt"
  | "post_checkpoint"
  | "pre_resume"
  | "terminal"
  | "cleanup";

export type OperationalIntegritySnapshotRecord = Readonly<{
  id: string;
  workspaceId: string;
  workspaceGeneration: number;
  resourceRole: OperationalSnapshotRole;
  resourceOrdinal: number;
  generation: number;
  baselineDigest: string;
  blobRelPath: string;
  blobSha256: string;
  blobSizeBytes: number;
  materializationDigest: string | null;
  contextVectorDigest: string | null;
  createdAt: string;
  ackedAt: string | null;
  deletedAt: string | null;
}>;

export type OperationalIntegrityCommandRecord = Readonly<{
  commandId: string;
  workspaceId: string;
  stage: OperationalIntegrityStage;
  verifyPhase: OperationalIntegrityVerifyPhase | null;
  attempt: number;
  verdict: "clean" | "changed" | "indeterminate";
  receiptDigest: string;
  snapshotId: string | null;
  createdAt: string;
}>;

export type OperationalWorktreeBranchRecord = Readonly<{
  workspaceId: string;
  branchRef: string;
  baseCommit: string;
  createdAt: string;
  deletedAt: string | null;
}>;

export type SaveOperationalSnapshotInput = Readonly<{
  id?: string;
  workspaceId: string;
  workspaceGeneration: number;
  resourceRole: OperationalSnapshotRole;
  resourceOrdinal: number;
  generation: number;
  baseline: OperationalIntegrityBaselineCore;
  materializationDigest: string | null;
  contextVectorDigest: string | null;
}>;

export type LoadOperationalSnapshotKey = Readonly<{
  workspaceId: string;
  workspaceGeneration: number;
  resourceRole: OperationalSnapshotRole;
  resourceOrdinal: number;
  generation: number;
}>;

export type LoadOperationalSnapshotResult =
  | Readonly<{
      ok: true;
      snapshot: OperationalIntegritySnapshotRecord;
      baseline: OperationalIntegrityBaselineCore;
    }>
  | Readonly<{
      ok: false;
      reason: "operational_integrity_probe_failed";
      cause:
        | "snapshot_missing"
        | "snapshot_deleted"
        | "blob_path_unsafe"
        | "blob_missing"
        | "blob_corrupt";
    }>;

export type RecordOperationalCommandInput = Readonly<{
  commandId: string;
  workspaceId: string;
  stage: OperationalIntegrityStage;
  verifyPhase: OperationalIntegrityVerifyPhase | null;
  attempt: number;
  verdict: "clean" | "changed" | "indeterminate";
  receiptDigest: string;
  snapshotId: string | null;
}>;

export type RegisterOperationalBranchInput = Readonly<{
  workspaceId: string;
  branchRef: string;
  baseCommit: string;
}>;

export type OperationalIntegrityStore = Readonly<{
  saveSnapshot(
    input: SaveOperationalSnapshotInput,
  ): Promise<OperationalIntegritySnapshotRecord>;
  loadSnapshot(
    key: LoadOperationalSnapshotKey,
  ): Promise<LoadOperationalSnapshotResult>;
  loadSnapshotById(snapshotId: string): Promise<LoadOperationalSnapshotResult>;
  loadLatestSnapshot(
    workspaceId: string,
    workspaceGeneration: number,
    resourceRole: OperationalSnapshotRole,
    resourceOrdinal: number,
  ): Promise<LoadOperationalSnapshotResult>;
  listSnapshotsForWorkspace(
    workspaceId: string,
  ): OperationalIntegritySnapshotRecord[];
  acknowledgeSnapshot(snapshotId: string, ackedAt?: string): boolean;
  acknowledgeWorkspaceSnapshots(workspaceId: string, ackedAt?: string): number;
  reclaimReleasedWorkspaceSnapshots(
    workspaceId: string,
    deletedAt?: string,
  ): Promise<number>;
  reclaimAllReleasedWorkspaceSnapshots(
    limit?: number,
    deletedAt?: string,
  ): Promise<number>;
  recordCommand(input: RecordOperationalCommandInput): void;
  getCommand(commandId: string): OperationalIntegrityCommandRecord | null;
  registerWorktreeBranch(input: RegisterOperationalBranchInput): void;
  getWorktreeBranch(workspaceId: string): OperationalWorktreeBranchRecord | null;
  markWorktreeBranchDeleted(workspaceId: string, deletedAt?: string): boolean;
}>;

type SnapshotDbRow = {
  id: string;
  workspace_id: string;
  workspace_generation: number;
  resource_role: OperationalSnapshotRole;
  resource_ordinal: number;
  generation: number;
  baseline_digest: string;
  blob_rel_path: string;
  blob_sha256: string;
  blob_size_bytes: number;
  materialization_digest: string | null;
  context_vector_digest: string | null;
  created_at: string;
  acked_at: string | null;
  deleted_at: string | null;
};

type CommandDbRow = {
  command_id: string;
  workspace_id: string;
  stage: OperationalIntegrityStage;
  verify_phase: OperationalIntegrityVerifyPhase | null;
  attempt: number;
  verdict: "clean" | "changed" | "indeterminate";
  receipt_digest: string;
  snapshot_id: string | null;
  created_at: string;
};

type BranchDbRow = {
  workspace_id: string;
  branch_ref: string;
  base_commit: string;
  created_at: string;
  deleted_at: string | null;
};

function sha256Hex(data: string | Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

function mapSnapshotRow(row: SnapshotDbRow): OperationalIntegritySnapshotRecord {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    workspaceGeneration: row.workspace_generation,
    resourceRole: row.resource_role,
    resourceOrdinal: row.resource_ordinal,
    generation: row.generation,
    baselineDigest: row.baseline_digest,
    blobRelPath: row.blob_rel_path,
    blobSha256: row.blob_sha256,
    blobSizeBytes: row.blob_size_bytes,
    materializationDigest: row.materialization_digest,
    contextVectorDigest: row.context_vector_digest,
    createdAt: row.created_at,
    ackedAt: row.acked_at,
    deletedAt: row.deleted_at,
  };
}

function mapCommandRow(row: CommandDbRow): OperationalIntegrityCommandRecord {
  return {
    commandId: row.command_id,
    workspaceId: row.workspace_id,
    stage: row.stage,
    verifyPhase: row.verify_phase,
    attempt: row.attempt,
    verdict: row.verdict,
    receiptDigest: row.receipt_digest,
    snapshotId: row.snapshot_id,
    createdAt: row.created_at,
  };
}

function mapBranchRow(row: BranchDbRow): OperationalWorktreeBranchRecord {
  return {
    workspaceId: row.workspace_id,
    branchRef: row.branch_ref,
    baseCommit: row.base_commit,
    createdAt: row.created_at,
    deletedAt: row.deleted_at,
  };
}

function isUniqueConstraintError(error: unknown): boolean {
  return (
    error instanceof Error &&
    /UNIQUE constraint failed/i.test(error.message)
  );
}

/**
 * Removes orphan `.tmp.*` staging files inside `<stateDirReal>/operational-integrity/`
 * left behind by a crash prior to atomic rename. Never follows symlinks or touches
 * committed `.json` blobs.
 */
export function sweepOrphanIntegrityTempFilesSync(
  stateDirReal: string,
  logger?: Logger,
): number {
  const rootDir = path.join(stateDirReal, OPERATIONAL_INTEGRITY_DIR_NAME);
  let swept = 0;

  try {
    mkdirSync(rootDir, { recursive: true, mode: 0o700 });
    const rootStat = lstatSync(rootDir);
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
      return 0;
    }
    if (process.platform !== "win32") {
      chmodSync(rootDir, 0o700);
    }
  } catch {
    return 0;
  }

  let buckets: string[];
  try {
    buckets = readdirSync(rootDir);
  } catch {
    return 0;
  }

  for (const bucket of buckets) {
    if (!/^[0-9a-f]{64}$/.test(bucket)) continue;
    const bucketPath = path.join(rootDir, bucket);
    try {
      const stat = lstatSync(bucketPath);
      if (stat.isSymbolicLink() || !stat.isDirectory()) continue;
      for (const name of readdirSync(bucketPath)) {
        if (!name.includes(".tmp.")) continue;
        const candidate = path.join(bucketPath, name);
        try {
          const entryStat = lstatSync(candidate);
          if (entryStat.isSymbolicLink() || !entryStat.isFile()) continue;
          unlinkSync(candidate);
          swept += 1;
        } catch {
          // Best-effort cleanup of orphan temp file
        }
      }
    } catch {
      // Ignore unreadable bucket on boot
    }
  }

  if (swept > 0) {
    logger?.debug(
      { sweptTempFiles: swept },
      "swept orphan operational integrity temp files on boot",
    );
  }

  return swept;
}

async function syncDirectoryBestEffort(dirPath: string): Promise<void> {
  if (process.platform === "win32") return;
  let dirHandle: Awaited<ReturnType<typeof open>> | null = null;
  try {
    dirHandle = await open(
      dirPath,
      fsConstants.O_RDONLY | (fsConstants.O_DIRECTORY ?? 0),
    );
    await dirHandle.sync();
  } catch {
    // Some filesystems do not support directory fsync
  } finally {
    await dirHandle?.close().catch(() => {});
  }
}

async function readFileNoFollowVerified(
  filePath: string,
  expectedSizeBytes: number,
  expectedSha256: string,
): Promise<Buffer | null> {
  const openFlags =
    fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);
  let handle: Awaited<ReturnType<typeof open>> | null = null;
  try {
    handle = await open(filePath, openFlags);
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size !== expectedSizeBytes) {
      return null;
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
      if (bytesRead === 0) return null;
      offset += bytesRead;
    }
    if (sha256Hex(buffer) !== expectedSha256) {
      return null;
    }
    return buffer;
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => {});
  }
}

export function createOperationalIntegrityStore(args: {
  db: DatabaseSync;
  storage: SqliteStorage;
  stateDirReal: string | null;
  now: () => Date;
  logger?: Logger;
}): OperationalIntegrityStore {
  const { db, storage, stateDirReal, now } = args;
  const logger =
    args.logger?.child({ component: "supervisor.integrity-store" }) ??
    pino({
      name: "supervisor.integrity-store",
      level: process.env.LOG_LEVEL ?? "info",
    });

  // In-memory fallback strictly for `:memory:` unit/integration host states.
  const memoryBlobs = new Map<string, Buffer>();

  if (stateDirReal !== null) {
    sweepOrphanIntegrityTempFilesSync(stateDirReal, logger);
  }

  const integrityRootPath = (): string | null =>
    stateDirReal === null
      ? null
      : path.join(stateDirReal, OPERATIONAL_INTEGRITY_DIR_NAME);

  const ensureConfinedBucketDir = async (
    workspaceId: string,
  ): Promise<{ rootDir: string; bucketDir: string; wsHash: string } | null> => {
    const rootDir = integrityRootPath();
    if (rootDir === null) return null;
    await mkdir(rootDir, { recursive: true, mode: 0o700 });
    const realRoot = await realpath(rootDir);
    if (realRoot !== rootDir) {
      throw new SupervisorError(
        "PRECONDITION",
        "Operational integrity store root is not canonical",
        { details: { reason: "operational_preparation_path_unsafe" } },
      );
    }
    if (process.platform !== "win32") {
      await chmod(rootDir, 0o700);
    }
    const wsHash = sha256Hex(workspaceId);
    const bucketDir = path.join(rootDir, wsHash);
    if (!isUnderRoot(rootDir, bucketDir)) {
      throw new SupervisorError(
        "PRECONDITION",
        "Operational integrity bucket escaped store root",
        { details: { reason: "operational_preparation_path_unsafe" } },
      );
    }
    await mkdir(bucketDir, { recursive: true, mode: 0o700 });
    const realBucket = await realpath(bucketDir);
    if (realBucket !== bucketDir) {
      throw new SupervisorError(
        "PRECONDITION",
        "Operational integrity bucket is not canonical",
        { details: { reason: "operational_preparation_path_unsafe" } },
      );
    }
    if (process.platform !== "win32") {
      await chmod(bucketDir, 0o700);
    }
    return { rootDir, bucketDir, wsHash };
  };

  const loadSnapshotFromRow = async (
    row: SnapshotDbRow | undefined,
  ): Promise<LoadOperationalSnapshotResult> => {
    if (!row) {
      return {
        ok: false,
        reason: "operational_integrity_probe_failed",
        cause: "snapshot_missing",
      };
    }
    if (row.deleted_at !== null) {
      return {
        ok: false,
        reason: "operational_integrity_probe_failed",
        cause: "snapshot_deleted",
      };
    }
    if (!BLOB_REL_PATH_PATTERN.test(row.blob_rel_path)) {
      logger.error(
        {
          snapshotId: row.id,
          workspaceHandle: row.workspace_id,
          generation: row.generation,
          cause: "blob_path_unsafe",
        },
        "rejected malformed operational integrity blob relative path",
      );
      return {
        ok: false,
        reason: "operational_integrity_probe_failed",
        cause: "blob_path_unsafe",
      };
    }

    let bytes: Buffer | null = null;
    const rootDir = integrityRootPath();
    if (rootDir === null) {
      const stored = memoryBlobs.get(row.blob_rel_path);
      if (
        stored &&
        stored.byteLength === row.blob_size_bytes &&
        sha256Hex(stored) === row.blob_sha256
      ) {
        bytes = stored;
      }
    } else {
      const targetPath = path.join(rootDir, ...row.blob_rel_path.split("/"));
      if (!isUnderRoot(rootDir, targetPath)) {
        logger.error(
          {
            snapshotId: row.id,
            workspaceHandle: row.workspace_id,
            generation: row.generation,
            cause: "blob_path_unsafe",
          },
          "rejected operational integrity blob outside store root",
        );
        return {
          ok: false,
          reason: "operational_integrity_probe_failed",
          cause: "blob_path_unsafe",
        };
      }
      bytes = await readFileNoFollowVerified(
        targetPath,
        row.blob_size_bytes,
        row.blob_sha256,
      );
    }

    if (!bytes) {
      logger.error(
        {
          snapshotId: row.id,
          workspaceHandle: row.workspace_id,
          generation: row.generation,
          cause: "blob_corrupt_or_missing",
        },
        "operational integrity snapshot blob missing or checksum mismatch",
      );
      return {
        ok: false,
        reason: "operational_integrity_probe_failed",
        cause: "blob_corrupt",
      };
    }

    let parsed: OperationalIntegrityBaselineCore;
    try {
      parsed = JSON.parse(
        bytes.toString("utf8"),
      ) as OperationalIntegrityBaselineCore;
      if (canonicalOperationalBaselineDigest(parsed) !== row.baseline_digest) {
        logger.error(
          {
            snapshotId: row.id,
            workspaceHandle: row.workspace_id,
            generation: row.generation,
            cause: "baseline_digest_mismatch",
          },
          "operational integrity baseline digest mismatch",
        );
        return {
          ok: false,
          reason: "operational_integrity_probe_failed",
          cause: "blob_corrupt",
        };
      }
    } catch {
      logger.error(
        {
          snapshotId: row.id,
          workspaceHandle: row.workspace_id,
          generation: row.generation,
          cause: "json_parse_error",
        },
        "operational integrity snapshot JSON parse failed",
      );
      return {
        ok: false,
        reason: "operational_integrity_probe_failed",
        cause: "blob_corrupt",
      };
    }

    return {
      ok: true,
      snapshot: mapSnapshotRow(row),
      baseline: parsed,
    };
  };

  const reclaimReleasedWorkspaceSnapshots: OperationalIntegrityStore["reclaimReleasedWorkspaceSnapshots"] =
    async (workspaceId, deletedAt) => {
      const workspaceRow = db
        .prepare(`SELECT released_at FROM workspaces WHERE id = ?`)
        .get(workspaceId) as { released_at: string | null } | undefined;
      if (!workspaceRow || workspaceRow.released_at === null) {
        return 0;
      }

      const eligible = db
        .prepare(
          `SELECT id, blob_rel_path FROM operational_integrity_snapshots
           WHERE workspace_id = ? AND acked_at IS NOT NULL AND deleted_at IS NULL`,
        )
        .all(workspaceId) as Array<{ id: string; blob_rel_path: string }>;

      if (eligible.length === 0) return 0;

      const timestamp = deletedAt ?? now().toISOString();
      const rootDir = integrityRootPath();
      let reclaimed = 0;
      const touchedBuckets = new Set<string>();

      for (const row of eligible) {
        if (rootDir !== null && BLOB_REL_PATH_PATTERN.test(row.blob_rel_path)) {
          const target = path.join(rootDir, ...row.blob_rel_path.split("/"));
          if (isUnderRoot(rootDir, target)) {
            await rm(target, { force: true }).catch(() => {});
            touchedBuckets.add(path.dirname(target));
          }
        } else {
          memoryBlobs.delete(row.blob_rel_path);
        }
        storage.write(() => {
          db.prepare(
            `UPDATE operational_integrity_snapshots
             SET deleted_at = ?
             WHERE id = ? AND acked_at IS NOT NULL AND deleted_at IS NULL`,
          ).run(timestamp, row.id);
        });
        reclaimed += 1;
      }

      if (rootDir !== null) {
        for (const bucketDir of touchedBuckets) {
          if (isUnderRoot(rootDir, bucketDir)) {
            await rmdir(bucketDir).catch(() => {});
          }
        }
      }

      if (reclaimed > 0) {
        logger.debug(
          { workspaceHandle: workspaceId, reclaimedCount: reclaimed },
          "reclaimed acknowledged operational integrity blobs after workspace release",
        );
      }

      return reclaimed;
    };

  return {
    async saveSnapshot(input) {
      const existing = db
        .prepare(
          `SELECT id FROM operational_integrity_snapshots
           WHERE workspace_id = ? AND workspace_generation = ?
             AND resource_role = ? AND resource_ordinal = ? AND generation = ?`,
        )
        .get(
          input.workspaceId,
          input.workspaceGeneration,
          input.resourceRole,
          input.resourceOrdinal,
          input.generation,
        ) as { id: string } | undefined;
      if (existing) {
        throw new SupervisorError(
          "CONFLICT",
          "Operational integrity snapshot already exists for this workspace generation",
        );
      }

      const snapshotId = input.id ?? `ois_${randomUUID().replace(/-/g, "")}`;
      const serialized = canonicalCommandJson(input.baseline);
      const bytes = Buffer.from(serialized, "utf8");
      const blobSha256 = sha256Hex(bytes);
      const blobSizeBytes = bytes.byteLength;
      const baselineDigest = canonicalOperationalBaselineDigest(input.baseline);
      const wsHash = sha256Hex(input.workspaceId);
      const blobRelPath = `${wsHash}/${snapshotId}.json`;
      const createdAt = now().toISOString();

      const dirs = await ensureConfinedBucketDir(input.workspaceId);
      let finalPath: string | null = null;
      let tmpPath: string | null = null;

      if (dirs !== null) {
        const targetPath = path.join(dirs.bucketDir, `${snapshotId}.json`);
        tmpPath = path.join(
          dirs.bucketDir,
          `${snapshotId}.json.tmp.${randomUUID()}`,
        );

        const writeFlags =
          fsConstants.O_WRONLY |
          fsConstants.O_CREAT |
          fsConstants.O_EXCL |
          (fsConstants.O_NOFOLLOW ?? 0);
        let handle: Awaited<ReturnType<typeof open>> | null = null;
        try {
          handle = await open(tmpPath, writeFlags, 0o600);
          let written = 0;
          while (written < bytes.byteLength) {
            const { bytesWritten } = await handle.write(
              bytes,
              written,
              bytes.byteLength - written,
              written,
            );
            written += bytesWritten;
          }
          await handle.sync();
          await handle.close();
          handle = null;

          await rename(tmpPath, targetPath);
          finalPath = targetPath;
          tmpPath = null;
          await syncDirectoryBestEffort(dirs.bucketDir);

          // Verify stored bytes + SHA-256 via O_NOFOLLOW before committing SQLite row
          const verified = await readFileNoFollowVerified(
            finalPath,
            blobSizeBytes,
            blobSha256,
          );
          if (!verified) {
            throw new SupervisorError(
              "PRECONDITION",
              "Operational integrity blob verification failed after atomic rename",
            );
          }
        } catch (error) {
          await handle?.close().catch(() => {});
          if (tmpPath) await rm(tmpPath, { force: true }).catch(() => {});
          if (finalPath) await rm(finalPath, { force: true }).catch(() => {});
          throw error;
        }
      } else {
        memoryBlobs.set(blobRelPath, bytes);
      }

      try {
        storage.write(() => {
          db.prepare(
            `INSERT INTO operational_integrity_snapshots (
              id, workspace_id, workspace_generation, resource_role, resource_ordinal,
              generation, baseline_digest, blob_rel_path, blob_sha256, blob_size_bytes,
              materialization_digest, context_vector_digest, created_at, acked_at, deleted_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL)`,
          ).run(
            snapshotId,
            input.workspaceId,
            input.workspaceGeneration,
            input.resourceRole,
            input.resourceOrdinal,
            input.generation,
            baselineDigest,
            blobRelPath,
            blobSha256,
            blobSizeBytes,
            input.materializationDigest,
            input.contextVectorDigest,
            createdAt,
          );
        });
      } catch (error) {
        if (finalPath) {
          await rm(finalPath, { force: true }).catch(() => {});
        } else {
          memoryBlobs.delete(blobRelPath);
        }
        if (isUniqueConstraintError(error)) {
          throw new SupervisorError(
            "CONFLICT",
            "Operational integrity snapshot already exists for this workspace generation",
          );
        }
        throw error;
      }

      logger.info(
        {
          snapshotId,
          workspaceHandle: input.workspaceId,
          workspaceGeneration: input.workspaceGeneration,
          resourceRole: input.resourceRole,
          resourceOrdinal: input.resourceOrdinal,
          generation: input.generation,
          blobSizeBytes,
        },
        "saved operational integrity snapshot",
      );

      return {
        id: snapshotId,
        workspaceId: input.workspaceId,
        workspaceGeneration: input.workspaceGeneration,
        resourceRole: input.resourceRole,
        resourceOrdinal: input.resourceOrdinal,
        generation: input.generation,
        baselineDigest,
        blobRelPath,
        blobSha256,
        blobSizeBytes,
        materializationDigest: input.materializationDigest,
        contextVectorDigest: input.contextVectorDigest,
        createdAt,
        ackedAt: null,
        deletedAt: null,
      };
    },

    async loadSnapshot(key) {
      const row = db
        .prepare(
          `SELECT * FROM operational_integrity_snapshots
           WHERE workspace_id = ? AND workspace_generation = ?
             AND resource_role = ? AND resource_ordinal = ? AND generation = ?`,
        )
        .get(
          key.workspaceId,
          key.workspaceGeneration,
          key.resourceRole,
          key.resourceOrdinal,
          key.generation,
        ) as SnapshotDbRow | undefined;

      return loadSnapshotFromRow(row);
    },

    async loadSnapshotById(snapshotId) {
      const row = db
        .prepare(`SELECT * FROM operational_integrity_snapshots WHERE id = ?`)
        .get(snapshotId) as SnapshotDbRow | undefined;

      return loadSnapshotFromRow(row);
    },

    async loadLatestSnapshot(
      workspaceId,
      workspaceGeneration,
      resourceRole,
      resourceOrdinal,
    ) {
      const row = db
        .prepare(
          `SELECT * FROM operational_integrity_snapshots
           WHERE workspace_id = ? AND workspace_generation = ?
             AND resource_role = ? AND resource_ordinal = ?
             AND deleted_at IS NULL
           ORDER BY generation DESC
           LIMIT 1`,
        )
        .get(
          workspaceId,
          workspaceGeneration,
          resourceRole,
          resourceOrdinal,
        ) as SnapshotDbRow | undefined;

      return loadSnapshotFromRow(row);
    },

    listSnapshotsForWorkspace(workspaceId) {
      const rows = db
        .prepare(
          `SELECT * FROM operational_integrity_snapshots
           WHERE workspace_id = ?
           ORDER BY resource_role ASC, resource_ordinal ASC, generation ASC`,
        )
        .all(workspaceId) as SnapshotDbRow[];

      return rows.map(mapSnapshotRow);
    },

    acknowledgeSnapshot(snapshotId, ackedAt) {
      const timestamp = ackedAt ?? now().toISOString();
      const changes = storage.write(
        () =>
          db
            .prepare(
              `UPDATE operational_integrity_snapshots
               SET acked_at = COALESCE(acked_at, ?)
               WHERE id = ? AND deleted_at IS NULL`,
            )
            .run(timestamp, snapshotId).changes,
      );
      if (Number(changes) > 0) {
        logger.debug(
          { snapshotId },
          "acknowledged operational integrity snapshot",
        );
      }
      return Number(changes) > 0;
    },

    acknowledgeWorkspaceSnapshots(workspaceId, ackedAt) {
      const timestamp = ackedAt ?? now().toISOString();
      const changes = storage.write(
        () =>
          db
            .prepare(
              `UPDATE operational_integrity_snapshots
               SET acked_at = COALESCE(acked_at, ?)
               WHERE workspace_id = ? AND deleted_at IS NULL AND acked_at IS NULL`,
            )
            .run(timestamp, workspaceId).changes,
      );
      const count = Number(changes);
      if (count > 0) {
        logger.debug(
          { workspaceHandle: workspaceId, acknowledgedCount: count },
          "acknowledged operational integrity snapshots for workspace",
        );
      }
      return count;
    },

    reclaimReleasedWorkspaceSnapshots,

    async reclaimAllReleasedWorkspaceSnapshots(limit = 64, deletedAt) {
      const workspaceRows = db
        .prepare(
          `SELECT DISTINCT s.workspace_id
           FROM operational_integrity_snapshots s
           JOIN workspaces w ON w.id = s.workspace_id
           WHERE w.released_at IS NOT NULL
             AND s.acked_at IS NOT NULL
             AND s.deleted_at IS NULL
           LIMIT ?`,
        )
        .all(Math.max(1, limit)) as Array<{ workspace_id: string }>;

      let total = 0;
      for (const row of workspaceRows) {
        total += await reclaimReleasedWorkspaceSnapshots(
          row.workspace_id,
          deletedAt,
        );
      }
      return total;
    },

    recordCommand(input) {
      const createdAt = now().toISOString();
      storage.write(() => {
        db.prepare(
          `INSERT INTO operational_integrity_commands (
            command_id, workspace_id, stage, verify_phase, attempt,
            verdict, receipt_digest, snapshot_id, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT (command_id) DO UPDATE SET
            attempt = MAX(operational_integrity_commands.attempt, excluded.attempt),
            verdict = excluded.verdict,
            receipt_digest = excluded.receipt_digest,
            snapshot_id = COALESCE(excluded.snapshot_id, operational_integrity_commands.snapshot_id),
            created_at = excluded.created_at`,
        ).run(
          input.commandId,
          input.workspaceId,
          input.stage,
          input.verifyPhase,
          input.attempt,
          input.verdict,
          input.receiptDigest,
          input.snapshotId,
          createdAt,
        );
      });
    },

    getCommand(commandId) {
      const row = db
        .prepare(
          `SELECT * FROM operational_integrity_commands WHERE command_id = ?`,
        )
        .get(commandId) as CommandDbRow | undefined;

      return row ? mapCommandRow(row) : null;
    },

    registerWorktreeBranch(input) {
      const createdAt = now().toISOString();
      storage.write(() => {
        db.prepare(
          `INSERT INTO operational_worktree_branches (
            workspace_id, branch_ref, base_commit, created_at, deleted_at
          ) VALUES (?, ?, ?, ?, NULL)`,
        ).run(input.workspaceId, input.branchRef, input.baseCommit, createdAt);
      });
    },

    getWorktreeBranch(workspaceId) {
      const row = db
        .prepare(
          `SELECT * FROM operational_worktree_branches WHERE workspace_id = ?`,
        )
        .get(workspaceId) as BranchDbRow | undefined;

      return row ? mapBranchRow(row) : null;
    },

    markWorktreeBranchDeleted(workspaceId, deletedAt) {
      const timestamp = deletedAt ?? now().toISOString();
      const changes = storage.write(
        () =>
          db
            .prepare(
              `UPDATE operational_worktree_branches
               SET deleted_at = COALESCE(deleted_at, ?)
               WHERE workspace_id = ?`,
            )
            .run(timestamp, workspaceId).changes,
      );
      return Number(changes) > 0;
    },
  };
}
