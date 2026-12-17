import type { BigIntStats } from "node:fs";
import type { FileHandle } from "node:fs/promises";

import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import {
  chmod,
  lstat,
  mkdir,
  open,
  readFile,
  realpath,
  rename,
  rm,
} from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { normalizeWorkspaceRelativeFilePath } from "../../runtime/repository-path";

import { MAX_RUNTIME_OBJECT_BYTES } from "./runtime-objects";
import { SupervisorError } from "./types";
import {
  invalidFileRefError,
  verifyWorkspaceFileRoot,
  type WorkspaceFileRoot,
} from "./workspace-file-root";
import { isUnderRoot } from "./workspace-roots";

// Defense-in-depth (ADR-041 trust boundary): the web tier already confines the
// resource URIs it assembles, but the supervisor is a SEPARATE process that may
// run on a different host and accept prompts from any caller. So it re-validates
// every content-block file reference against roots IT controls (bound to the
// session at creation), never trusting the request. A `resource_link` is a pure
// pointer the agent will READ → it MUST be a `file:` URI inside the sandbox; a
// remote scheme (http/ssh/…) is rejected outright. A `resource` block may carry
// inline content under a non-file logical uri → that is not a filesystem read
// and is left alone; only its `file:` uris are confined.

export type ConfinementRoots = {
  worktreePath: string;
  /** Project repo (file_path attachments may reference repo-absolute paths). */
  repoPath?: string;
  /** The run's `.maister/<slug>/runs/<runId>` dir — covers uploaded files. */
  runDir: string;
  /**
   * M36 Phase 5 (ADR-097): the SOLE filesystem root for a project-less
   * local-package assistant session (the local-package working dir). When set,
   * it REPLACES worktree ∪ repo as the allow-set (the run dir stays allowed for
   * uploaded files); a `file:` URI outside it is rejected.
   */
  confineRoot?: string;
  /**
   * ADR-245: on host-owned workspaces, caller-supplied raw `file:` `resource_link`
   * URIs are prohibited — callers must use `runtime_object` or `workspace_file_ref`.
   */
  forbidCallerFileLinks?: boolean;
};

/** Resolve a `file:` URI to its filesystem path, or null for any other scheme. */
function fileUriToPath(uri: string): string | null {
  let parsed: URL;

  try {
    parsed = new URL(uri);
  } catch {
    return null;
  }
  if (parsed.protocol !== "file:") return null;

  try {
    return fileURLToPath(parsed);
  } catch {
    return null;
  }
}

/**
 * Return the first confinement violation message for a prompt's content blocks,
 * or null when every block is in-bounds. Pure — exported for the supervisor test
 * suite. `blocks` is the as-received array (validated for shape upstream).
 */
export function contentBlockUriViolation(
  blocks: ReadonlyArray<unknown> | undefined,
  roots: ConfinementRoots,
): string | null {
  if (!blocks || blocks.length === 0) return null;

  // ADR-097: a project-less session pins to its single working dir (+ run dir
  // for uploads); otherwise the worktree ∪ repo ∪ run-dir allow-set.
  const allowed = (
    roots.confineRoot
      ? [roots.confineRoot, roots.runDir]
      : [
          roots.worktreePath,
          roots.runDir,
          ...(roots.repoPath ? [roots.repoPath] : []),
        ]
  ).map((root) => path.resolve(root));

  for (const block of blocks) {
    const b = block as {
      type?: string;
      uri?: unknown;
      resource?: { uri?: unknown } | null;
    };
    const isLink = b.type === "resource_link";
    const isResource = b.type === "resource";

    if (!isLink && !isResource) continue;

    const uri = isLink ? b.uri : b.resource?.uri;

    if (typeof uri !== "string") continue;

    const fsPath = fileUriToPath(uri);

    if (fsPath === null) {
      // A resource_link to a non-file scheme is the remote-exfiltration vector.
      if (isLink) {
        return `resource_link must be a file: URI inside the run sandbox: ${uri}`;
      }

      continue;
    }

    if (roots.forbidCallerFileLinks) {
      return "host-owned workspaces prohibit caller-supplied file: resource URIs";
    }

    const resolved = path.resolve(fsPath);

    if (!allowed.some((root) => isUnderRoot(root, resolved))) {
      return `resource URI escapes the run sandbox: ${uri}`;
    }
  }

  return null;
}

export type StableRegularFileResult = Readonly<{
  bytes: Buffer;
  sha256: string;
  byteSize: number;
  dev: string;
  ino: string;
  size: string;
  mtimeNs: string;
  ctimeNs: string;
}>;

export type StableRegularFileErrorReason =
  "resource_unavailable" | "unsupported_representation" | "stale_source";

/**
 * Shared race-safe regular-file reader used by both workspace previews
 * (`workspace-change-preview.ts`) and host-confined `workspace_file_ref`
 * resolution (`TurnWorkspaceViewStore`).
 *
 * Opens without following symlinks (`O_NOFOLLOW | O_NONBLOCK`), verifies
 * regular-file kind, optional single-link invariant (`nlink === 1n` to block
 * external hard-link swaps), bounded byte size, exact EOF, and unchanged
 * `(dev, ino, size, mtimeNs, ctimeNs)` + `realpath` before and after read.
 */
export async function readStableRegularFile(input: {
  filePath: string;
  maxBytes: number;
  requireSingleLink?: boolean;
  onFailure: (reason: StableRegularFileErrorReason) => never;
}): Promise<StableRegularFileResult> {
  const openFlags =
    constants.O_RDONLY |
    (process.platform === "win32"
      ? 0
      : constants.O_NOFOLLOW | constants.O_NONBLOCK);

  let descriptor: FileHandle;
  let linkInfo: BigIntStats;

  try {
    linkInfo = await lstat(input.filePath, { bigint: true });

    if (linkInfo.isSymbolicLink() || !linkInfo.isFile()) {
      return input.onFailure("resource_unavailable");
    }
    if (input.requireSingleLink && linkInfo.nlink !== 1n) {
      return input.onFailure("resource_unavailable");
    }
    if ((await realpath(input.filePath)) !== input.filePath) {
      return input.onFailure("resource_unavailable");
    }
    descriptor = await open(input.filePath, openFlags);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;

    if (
      code === "ENOENT" ||
      code === "ENOTDIR" ||
      code === "ENAMETOOLONG" ||
      code === "ELOOP" ||
      code === "EACCES" ||
      code === "EPERM" ||
      code === "EISDIR" ||
      code === "ENXIO"
    ) {
      return input.onFailure("resource_unavailable");
    }
    throw error;
  }

  try {
    const before = await descriptor.stat({ bigint: true });

    if (
      !before.isFile() ||
      before.dev !== linkInfo.dev ||
      before.ino !== linkInfo.ino
    ) {
      return input.onFailure("resource_unavailable");
    }
    if (input.requireSingleLink && before.nlink !== 1n) {
      return input.onFailure("resource_unavailable");
    }
    if (before.size > BigInt(input.maxBytes)) {
      return input.onFailure("unsupported_representation");
    }

    const expectedLength = Number(before.size);
    const bytes = Buffer.alloc(expectedLength);
    let offset = 0;

    while (offset < expectedLength) {
      const { bytesRead } = await descriptor.read(
        bytes,
        offset,
        expectedLength - offset,
        offset,
      );

      if (bytesRead === 0) return input.onFailure("stale_source");
      offset += bytesRead;
    }

    // Confirm EOF (detect concurrent growth while descriptor was open).
    const probe = Buffer.allocUnsafe(1);
    const extra = await descriptor.read(probe, 0, 1, expectedLength);

    if (extra.bytesRead > 0) return input.onFailure("stale_source");

    const after = await descriptor.stat({ bigint: true });
    const current = await lstat(input.filePath, { bigint: true });
    const currentReal = await realpath(input.filePath);

    if (
      current.isSymbolicLink() ||
      !current.isFile() ||
      (input.requireSingleLink &&
        (after.nlink !== 1n || current.nlink !== 1n)) ||
      before.dev !== after.dev ||
      before.ino !== after.ino ||
      before.ctimeNs !== after.ctimeNs ||
      before.mtimeNs !== after.mtimeNs ||
      before.size !== after.size ||
      after.ino !== current.ino ||
      after.dev !== current.dev ||
      after.size !== current.size ||
      after.mtimeNs !== current.mtimeNs ||
      after.ctimeNs !== current.ctimeNs ||
      currentReal !== input.filePath
    ) {
      return input.onFailure("stale_source");
    }

    const sha256 = createHash("sha256").update(bytes).digest("hex");

    return {
      bytes,
      sha256,
      byteSize: expectedLength,
      dev: after.dev.toString(),
      ino: after.ino.toString(),
      size: after.size.toString(),
      mtimeNs: after.mtimeNs.toString(),
      ctimeNs: after.ctimeNs.toString(),
    };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;

    if (
      code === "ENOENT" ||
      code === "EACCES" ||
      code === "EPERM" ||
      code === "ELOOP"
    ) {
      return input.onFailure("resource_unavailable");
    }
    throw error;
  } finally {
    await descriptor.close();
  }
}

// Legacy local file links use exactly the same source reader and private
// views as negotiated workspace references. Never resolve the request path to
// choose a root, since doing so would follow an untrusted symlink.
export function localFileReference(
  uri: string,
  roots: readonly (WorkspaceFileRoot | undefined)[],
): { root: WorkspaceFileRoot; relativePath: string } {
  const file = fileUriToPath(uri);

  if (!file) throw invalidFileRefError();
  for (const root of roots) {
    if (root && isUnderRoot(root.path, file))
      return {
        root,
        relativePath: path.relative(root.path, file).split(path.sep).join("/"),
      };
  }
  throw invalidFileRefError();
}

/**
 * Resolve and read a workspace-relative file under an adopted root with
 * segment-by-segment parent directory pinning (rejecting symlinks, intermediate
 * symlink hops, `.git/` internals, hard-link swaps, non-regular files,
 * unreadable files, and concurrent parent directory swaps).
 */
export async function readConfinedWorkspaceFile(input: {
  root: WorkspaceFileRoot;
  relativePath: string;
  maxBytes?: number;
}): Promise<StableRegularFileResult> {
  const normalized = normalizeWorkspaceRelativeFilePath(input.relativePath);

  if (!normalized) {
    throw invalidFileRefError();
  }

  await verifyWorkspaceFileRoot(input.root);
  const canonicalRoot = input.root.realPath;
  const segments = normalized.split("/");
  const parentChain: Array<{ dirPath: string; dev: bigint; ino: bigint }> = [];
  let cursor = canonicalRoot;

  for (const segment of segments.slice(0, -1)) {
    cursor = path.join(cursor, segment);
    try {
      const dirStat = await lstat(cursor, { bigint: true });

      if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
        throw invalidFileRefError();
      }
      parentChain.push({ dirPath: cursor, dev: dirStat.dev, ino: dirStat.ino });
    } catch (err) {
      if (err instanceof SupervisorError) throw err;
      throw invalidFileRefError();
    }
  }

  const targetPath = path.join(canonicalRoot, ...segments);

  if (!isUnderRoot(canonicalRoot, targetPath)) {
    throw invalidFileRefError();
  }

  const read = await readStableRegularFile({
    filePath: targetPath,
    maxBytes: input.maxBytes ?? MAX_RUNTIME_OBJECT_BYTES,
    requireSingleLink: true,
    onFailure: () => {
      throw invalidFileRefError();
    },
  }).catch((error: unknown) => {
    if (error instanceof SupervisorError) throw error;
    throw new SupervisorError(
      "EXECUTOR_UNAVAILABLE",
      "Workspace file storage is unavailable",
      {
        details: { reason: "runtime_storage_unavailable" },
      },
    );
  });

  // Re-verify every parent directory segment kept the exact same (dev, ino)
  // and remained a non-symlink directory across the entire read.
  for (const parent of parentChain) {
    try {
      const dirAfter = await lstat(parent.dirPath, { bigint: true });

      if (
        dirAfter.isSymbolicLink() ||
        !dirAfter.isDirectory() ||
        dirAfter.dev !== parent.dev ||
        dirAfter.ino !== parent.ino
      ) {
        throw invalidFileRefError();
      }
    } catch (err) {
      if (err instanceof SupervisorError) throw err;
      throw invalidFileRefError();
    }
  }

  await verifyWorkspaceFileRoot(input.root);

  return read;
}

type PinnedViewMeta = Readonly<{
  runId: string;
  commandId: string;
  ordinal: number;
  workspaceId: string;
  workspaceGeneration: number | null;
  root: WorkspaceFileRoot;
  relativePath: string;
  viewPath: string;
  name: string;
  byteSize: number;
  sha256: string;
  dev: string;
  ino: string;
  size: string;
  mtimeNs: string;
  ctimeNs: string;
}>;

function sanitizeViewBasename(rawName: string): string {
  const base = path.posix.basename(rawName).replace(/[^A-Za-z0-9._-]/g, "_");
  const trimmed = base.replace(/^\.+/, "").slice(0, 80);

  return trimmed.length > 0 ? trimmed : "file";
}

function safeDirSegment(raw: string): string {
  return raw.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 128) || "id";
}

/**
 * Host-private read-only turn view store for negotiated `workspace_file_ref`
 * prompt blocks (ADR-245 T24).
 *
 * Each resolved `workspace_file_ref` is verified race-safely, pinned with its
 * source `(dev, ino, size, mtimeNs, ctimeNs, sha256)`, and materialized into a
 * turn-bound private read-only (`0o400`) file inside a `0o700` directory under
 * `<runtimeRoot>/.maister/turn-views/<runId>/<commandId>/`.
 *
 * - Isolated across concurrent Runs even when two Runs reference the same name.
 * - Reused across retry of the same `(commandId, ordinal)` only when live
 *   source identity and SHA-256 remain identical; parent swap or mutation on
 *   retry fails closed with `invalid_file_reference`.
 * - Cleaned up cleanly when a turn fails preparation, finishes, or when the
 *   session/workspace releases.
 */
export class TurnWorkspaceViewStore {
  private readonly viewsRoot: string;
  private readonly pinned = new Map<string, PinnedViewMeta>();
  private startupSweep: Promise<void> | null = null;

  constructor(runtimeRoot: string) {
    this.viewsRoot = path.resolve(runtimeRoot, ".maister", "turn-views");
  }

  private keyFor(runId: string, commandId: string, ordinal: number): string {
    return `${runId}:${commandId}:${ordinal}`;
  }

  private turnDir(runId: string, commandId: string): string {
    return path.join(
      this.viewsRoot,
      safeDirSegment(runId),
      safeDirSegment(commandId),
    );
  }

  private metaPath(runId: string, commandId: string, ordinal: number): string {
    return path.join(this.turnDir(runId, commandId), `${ordinal}.meta.json`);
  }

  private async loadPinnedMeta(
    runId: string,
    commandId: string,
    ordinal: number,
  ): Promise<PinnedViewMeta | null> {
    const key = this.keyFor(runId, commandId, ordinal);
    const cached = this.pinned.get(key);

    if (cached) return cached;

    try {
      const raw = await readFile(
        this.metaPath(runId, commandId, ordinal),
        "utf8",
      );
      const parsed = JSON.parse(raw) as PinnedViewMeta;

      if (
        parsed &&
        typeof parsed.viewPath === "string" &&
        typeof parsed.sha256 === "string" &&
        typeof parsed.relativePath === "string"
      ) {
        this.pinned.set(key, parsed);

        return parsed;
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw invalidFileRefError();
    }

    throw invalidFileRefError();
  }

  async pinWorkspaceFileRef(input: {
    runId: string;
    commandId: string;
    workspaceId: string;
    workspaceGeneration: number | null;
    root: WorkspaceFileRoot;
    relativePath: string;
    ordinal: number;
    name?: string;
  }): Promise<{
    viewPath: string;
    name: string;
    sha256: string;
    byteSize: number;
  }> {
    if (this.startupSweep) {
      await this.startupSweep;
    }
    // Always confine and verify the live workspace file first (detects symlink
    // hops, hard-link swaps, parent swaps, and mutations even on retries).
    const live = await readConfinedWorkspaceFile({
      root: input.root,
      relativePath: input.relativePath,
      maxBytes: MAX_RUNTIME_OBJECT_BYTES,
    });

    const existing = await this.loadPinnedMeta(
      input.runId,
      input.commandId,
      input.ordinal,
    );

    if (existing) {
      const identityMatches =
        existing.workspaceId === input.workspaceId &&
        existing.workspaceGeneration === input.workspaceGeneration &&
        existing.root?.realPath === input.root.realPath &&
        existing.root.dev === input.root.dev &&
        existing.root.ino === input.root.ino &&
        existing.root.birthtimeNs === input.root.birthtimeNs &&
        existing.relativePath === input.relativePath &&
        existing.dev === live.dev &&
        existing.ino === live.ino &&
        existing.size === live.size &&
        existing.mtimeNs === live.mtimeNs &&
        existing.ctimeNs === live.ctimeNs &&
        existing.sha256 === live.sha256;

      if (!identityMatches) {
        throw invalidFileRefError();
      }

      // Verify the pinned private view itself is still intact and matches SHA-256.
      const viewCheck = await readStableRegularFile({
        filePath: existing.viewPath,
        maxBytes: MAX_RUNTIME_OBJECT_BYTES,
        requireSingleLink: true,
        onFailure: () => {
          throw invalidFileRefError();
        },
      });

      if (viewCheck.sha256 !== existing.sha256) {
        throw invalidFileRefError();
      }

      return {
        viewPath: existing.viewPath,
        name: existing.name,
        sha256: existing.sha256,
        byteSize: existing.byteSize,
      };
    }

    const dir = this.turnDir(input.runId, input.commandId);

    await mkdir(dir, { recursive: true, mode: 0o700 });
    const dirReal = await realpath(dir);

    const displayName =
      input.name?.trim() || path.posix.basename(input.relativePath);
    const safeFileName = `${input.ordinal}-${sanitizeViewBasename(displayName)}`;
    const viewPath = path.join(dirReal, safeFileName);
    const tmpPath = path.join(dirReal, `.${safeFileName}.${randomUUID()}.tmp`);

    const fh = await open(tmpPath, "wx", 0o600);

    try {
      let written = 0;

      while (written < live.bytes.byteLength) {
        const res = await fh.write(
          live.bytes,
          written,
          live.bytes.byteLength - written,
        );

        if (res.bytesWritten === 0) throw invalidFileRefError();
        written += res.bytesWritten;
      }
      await fh.sync();
    } catch (err) {
      await fh.close().catch(() => {});
      await rm(tmpPath, { force: true }).catch(() => {});
      throw err;
    }
    await fh.close();

    // Mark private view strictly read-only (0o400) before publishing into viewPath.
    await chmod(tmpPath, 0o400);
    await rename(tmpPath, viewPath);

    const meta: PinnedViewMeta = {
      runId: input.runId,
      commandId: input.commandId,
      ordinal: input.ordinal,
      workspaceId: input.workspaceId,
      workspaceGeneration: input.workspaceGeneration,
      root: input.root,
      relativePath: input.relativePath,
      viewPath,
      name: displayName,
      byteSize: live.byteSize,
      sha256: live.sha256,
      dev: live.dev,
      ino: live.ino,
      size: live.size,
      mtimeNs: live.mtimeNs,
      ctimeNs: live.ctimeNs,
    };

    const metaFile = this.metaPath(input.runId, input.commandId, input.ordinal);
    const metaTmp = `${metaFile}.${randomUUID()}.tmp`;
    const mfh = await open(metaTmp, "wx", 0o600);

    try {
      await mfh.writeFile(JSON.stringify(meta), "utf8");
      await mfh.sync();
    } finally {
      await mfh.close();
    }
    await rename(metaTmp, metaFile);

    this.pinned.set(
      this.keyFor(input.runId, input.commandId, input.ordinal),
      meta,
    );

    return {
      viewPath,
      name: displayName,
      sha256: live.sha256,
      byteSize: live.byteSize,
    };
  }

  async sweepAllTurnViews(): Promise<void> {
    const sweep = (async () => {
      this.pinned.clear();
      await rm(this.viewsRoot, { recursive: true, force: true }).catch(
        () => {},
      );
    })();

    this.startupSweep = sweep;
    try {
      await sweep;
    } finally {
      if (this.startupSweep === sweep) {
        this.startupSweep = null;
      }
    }
  }

  async releaseTurnViews(runId: string, commandId?: string): Promise<void> {
    if (this.startupSweep) {
      await this.startupSweep;
    }
    const prefix = commandId ? `${runId}:${commandId}:` : `${runId}:`;

    for (const key of this.pinned.keys()) {
      if (key.startsWith(prefix)) {
        this.pinned.delete(key);
      }
    }

    const targetDir = commandId
      ? this.turnDir(runId, commandId)
      : path.join(this.viewsRoot, safeDirSegment(runId));

    await rm(targetDir, { recursive: true, force: true }).catch(() => {});
  }
}
