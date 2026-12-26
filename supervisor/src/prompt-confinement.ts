import type { BigIntStats } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import type {
  RuntimeFileFunding,
  RuntimeFileRow,
} from "./runtime-file-budget";

import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { accessSync, constants, existsSync, statSync } from "node:fs";
import {
  chmod,
  lstat,
  mkdir,
  open,
  readdir,
  realpath,
  rename,
  rm,
  rmdir,
} from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { normalizeWorkspaceRelativeFilePath } from "../../runtime/repository-path";

import { HostRuntimeEventError } from "./host-runtime-errors";
import { installedReleaseManifest } from "./release-manifest";
import { MAX_RUNTIME_OBJECT_BYTES } from "./runtime-object-limits";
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

/** Typed internal failure reasons mapped 1:1 from native confined-reader exits 1–10. */
export type ConfinedReadFailureReason =
  | "invalid_args"
  | "not_found"
  | "symlink"
  | "not_regular"
  | "hardlink"
  | "too_large"
  | "root_changed"
  | "file_changed"
  | "access"
  | "io";

export function mapConfinedReadExitCode(
  code: number | null,
  stderrToken?: string,
): ConfinedReadFailureReason | null {
  switch (stderrToken) {
    case "invalid_args":
    case "not_found":
    case "symlink":
    case "not_regular":
    case "hardlink":
    case "too_large":
    case "root_changed":
    case "file_changed":
    case "access":
    case "io":
      return stderrToken;
    default:
      break;
  }
  switch (code) {
    case 1:
      return "invalid_args";
    case 2:
      return "not_found";
    case 3:
      return "symlink";
    case 4:
      return "not_regular";
    case 5:
      return "hardlink";
    case 6:
      return "too_large";
    case 7:
      return "root_changed";
    case 8:
      return "file_changed";
    case 9:
      return "access";
    case 10:
      return "io";
    default:
      return null;
  }
}

function mapErrnoToConfinedReason(
  error: unknown,
  isParentDir: boolean,
): ConfinedReadFailureReason {
  const code = (error as NodeJS.ErrnoException | null | undefined)?.code;
  switch (code) {
    case "ENOENT":
      return "not_found";
    case "ELOOP":
      return "symlink";
    case "ENOTDIR":
      return isParentDir ? "not_regular" : "not_found";
    case "EISDIR":
    case "ENXIO":
      return "not_regular";
    case "EACCES":
    case "EPERM":
      return "access";
    case "ESTALE":
      return "file_changed";
    default:
      return "io";
  }
}

const READ_CHUNK_BYTES = 64 * 1024;
const NATIVE_HELPER_TIMEOUT_MS = 30_000;
const NATIVE_HELPER_MAX_STDERR_BYTES = 4_096;
const MAX_PINNED_META_BYTES = 64 * 1024;
const TURN_VIEW_SPOOL_PREFIX = "turn-view:";

/** Matches `SCRATCH_MAX_UPLOAD_TOTAL_BYTES` (100 MiB) to cap per-turn view amplification. */
export const MAX_TURN_WORKSPACE_VIEW_BYTES = 100 * 1024 * 1024;

const UNAVAILABLE_FILE_ERRNOS = new Set([
  "ENOENT",
  "ENOTDIR",
  "ENAMETOOLONG",
  "ELOOP",
  "EACCES",
  "EPERM",
  "EISDIR",
  "ENXIO",
  "ESTALE",
]);

const CONFINED_REF_REJECTION_TOKENS = new Set([
  "invalid_args",
  "not_found",
  "symlink",
  "not_regular",
  "hardlink",
  "too_large",
  "root_changed",
  "file_changed",
  "access",
]);

function isUnavailableFileErrno(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null | undefined)?.code;

  return typeof code === "string" && UNAVAILABLE_FILE_ERRNOS.has(code);
}

async function closeQuietly(handle: FileHandle | undefined): Promise<void> {
  if (!handle) return;
  try {
    await handle.close();
  } catch {
    // Ignore close errors so they cannot mask a prior validation or read error.
  }
}

function storageUnavailableError(
  message = "Workspace file storage is unavailable",
  cause?: unknown,
): SupervisorError {
  return new SupervisorError("EXECUTOR_UNAVAILABLE", message, {
    ...(cause !== undefined ? { cause } : {}),
    details: { reason: "runtime_storage_unavailable" },
  });
}

// libuv already applies O_CLOEXEC to fs.open on POSIX; include the constant if exposed.
const O_CLOEXEC_FLAG = (constants as { O_CLOEXEC?: number }).O_CLOEXEC ?? 0;

function readOnlyNoFollowFlags(): number {
  return (
    constants.O_RDONLY |
    (process.platform === "win32"
      ? 0
      : (constants.O_NOFOLLOW ?? 0) |
        (constants.O_NONBLOCK ?? 0) |
        O_CLOEXEC_FLAG)
  );
}

/**
 * Shared regular-file reader used by workspace previews
 * (`workspace-change-preview.ts`), pinned-view verification, and the in-process
 * dev/test fallback of `readConfinedWorkspaceFile`.
 *
 * On POSIX, opens with `O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC` (so a symlink or
 * FIFO cannot be followed or block), verifies regular-file kind, optional
 * single-link invariant (`nlink === 1n` to block external hard-link swaps),
 * bounded byte size, exact EOF, and unchanged `(dev, ino, size, mtimeNs, ctimeNs)`
 * plus `realpath` before and after reading. On `win32`, `O_NOFOLLOW` is not
 * exposed by Node.js so callers requiring hard link/reparse-point safety must
 * route through `readConfinedWorkspaceFile` (which invokes the native helper).
 */
export async function readStableRegularFile(input: {
  filePath: string;
  expectedRealPath?: string;
  maxBytes: number;
  requireSingleLink?: boolean;
  computeSha256?: boolean;
  discardBytes?: boolean;
  onChunk?: (chunk: Buffer) => Promise<void> | void;
  onFailure: (reason: StableRegularFileErrorReason) => never;
  onDetailedFailure?: (reason: ConfinedReadFailureReason) => never;
}): Promise<StableRegularFileResult> {
  const fail = (
    legacy: StableRegularFileErrorReason,
    detailed: ConfinedReadFailureReason,
  ): never => {
    if (input.onDetailedFailure) return input.onDetailedFailure(detailed);
    return input.onFailure(legacy);
  };
  const openFlags = readOnlyNoFollowFlags();
  const expectedReal = input.expectedRealPath ?? input.filePath;
  const shouldHash = input.computeSha256 !== false;
  const streamOnly = Boolean(input.onChunk) || input.discardBytes === true;

  let descriptor: FileHandle;
  let linkInfo: BigIntStats;

  try {
    linkInfo = await lstat(input.filePath, { bigint: true });

    if (linkInfo.isSymbolicLink()) {
      return fail("resource_unavailable", "symlink");
    }
    if (!linkInfo.isFile()) {
      return fail("resource_unavailable", "not_regular");
    }
    if (input.requireSingleLink && linkInfo.nlink !== 1n) {
      return fail("resource_unavailable", "hardlink");
    }
    if ((await realpath(input.filePath)) !== expectedReal) {
      return fail("resource_unavailable", "symlink");
    }
    descriptor = await open(input.filePath, openFlags);
  } catch (error) {
    if (isUnavailableFileErrno(error)) {
      return fail("resource_unavailable", mapErrnoToConfinedReason(error, false));
    }
    throw error;
  }

  try {
    const before = await descriptor.stat({ bigint: true });

    if (!before.isFile()) {
      return fail("resource_unavailable", "not_regular");
    }
    if (before.dev !== linkInfo.dev || before.ino !== linkInfo.ino) {
      return fail("resource_unavailable", "file_changed");
    }
    if (input.requireSingleLink && before.nlink !== 1n) {
      return fail("resource_unavailable", "hardlink");
    }
    if (input.maxBytes < 0 || before.size > BigInt(input.maxBytes)) {
      return fail("unsupported_representation", "too_large");
    }

    const expectedLength = Number(before.size);
    const hash = shouldHash ? createHash("sha256") : null;
    const bytes = streamOnly ? Buffer.alloc(0) : Buffer.alloc(expectedLength);
    let offset = 0;

    if (streamOnly) {
      const chunkBuf =
        expectedLength > 0
          ? Buffer.allocUnsafe(Math.min(READ_CHUNK_BYTES, expectedLength))
          : Buffer.alloc(0);

      while (offset < expectedLength) {
        const toRead = Math.min(chunkBuf.byteLength, expectedLength - offset);
        const { bytesRead } = await descriptor.read(
          chunkBuf,
          0,
          toRead,
          offset,
        );

        if (bytesRead === 0) return fail("stale_source", "file_changed");
        const slice = chunkBuf.subarray(0, bytesRead);

        if (hash) hash.update(slice);
        if (input.onChunk) await input.onChunk(slice);
        offset += bytesRead;
      }
    } else {
      while (offset < expectedLength) {
        const { bytesRead } = await descriptor.read(
          bytes,
          offset,
          expectedLength - offset,
          offset,
        );

        if (bytesRead === 0) return fail("stale_source", "file_changed");
        offset += bytesRead;
      }
      if (hash) hash.update(bytes);
    }

    // Confirm EOF (detect concurrent growth while descriptor was open).
    const probe = Buffer.allocUnsafe(1);
    const extra = await descriptor.read(probe, 0, 1, expectedLength);

    if (extra.bytesRead > 0) return fail("stale_source", "file_changed");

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
      currentReal !== expectedReal
    ) {
      return fail("stale_source", "file_changed");
    }

    return {
      bytes,
      sha256: hash ? hash.digest("hex") : "",
      byteSize: expectedLength,
      dev: after.dev.toString(),
      ino: after.ino.toString(),
      size: after.size.toString(),
      mtimeNs: after.mtimeNs.toString(),
      ctimeNs: after.ctimeNs.toString(),
    };
  } catch (error) {
    if (isUnavailableFileErrno(error)) {
      return fail("resource_unavailable", mapErrnoToConfinedReason(error, false));
    }
    throw error;
  } finally {
    await closeQuietly(descriptor);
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

type NativeConfinedReadHelper = Readonly<{
  binary: string;
  prefixArgs: readonly string[];
}>;

function isRunnableRegularFile(candidate: string): boolean {
  try {
    if (!statSync(candidate).isFile()) return false;
    if (process.platform !== "win32") {
      accessSync(candidate, constants.X_OK);
    }

    return true;
  } catch {
    return false;
  }
}

export function hasNativeConfinedReader(): boolean {
  return resolveConfinedReadHelper() !== null;
}

function resolveConfinedReadHelper(): NativeConfinedReadHelper | null {
  const packaged = existsSync(installedReleaseManifest);
  const override = process.env.MAISTER_CONFINED_READ_BIN;

  if (override !== undefined && override.length > 0) {
    if (!path.isAbsolute(override) || !isRunnableRegularFile(override)) {
      throw storageUnavailableError(
        "Confined workspace file reader helper is unavailable",
      );
    }

    return { binary: override, prefixArgs: [] };
  }

  if (process.platform === "win32") {
    const winNative = process.env.MAISTER_WINDOWS_NATIVE;

    if (winNative !== undefined && winNative.length > 0) {
      if (!path.isAbsolute(winNative) || !isRunnableRegularFile(winNative)) {
        throw storageUnavailableError(
          "Confined workspace file reader helper is unavailable",
        );
      }

      return { binary: winNative, prefixArgs: ["read-confined"] };
    }
    if (packaged) {
      const candidate = fileURLToPath(
        new URL("../runtime/maister-supervisor-native.exe", installedReleaseManifest),
      );

      if (!isRunnableRegularFile(candidate)) {
        throw storageUnavailableError(
          "Confined workspace file reader helper is unavailable",
        );
      }

      return { binary: candidate, prefixArgs: ["read-confined"] };
    }

    return null;
  }

  if (packaged) {
    if (process.platform === "linux" || process.platform === "darwin") {
      const candidate = fileURLToPath(
        new URL("../runtime/maister-confined-read", installedReleaseManifest),
      );

      if (isRunnableRegularFile(candidate)) {
        return { binary: candidate, prefixArgs: [] };
      }
    }
    throw storageUnavailableError(
      "Confined workspace file reader helper is unavailable",
    );
  }

  return null;
}

const U64_DECIMAL_RE = /^[0-9]{1,20}$/u;
const I64_DECIMAL_RE = /^-?[0-9]{1,20}$/u;

function parseHelperMeta(
  raw: string,
  expectedTotalBytes: number,
): { dev: string; ino: string; size: string; mtimeNs: string; ctimeNs: string } | null {
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;

    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return null;
    }
    const { dev, ino, size, mtimeNs, ctimeNs } = parsed;

    if (
      typeof dev !== "string" ||
      !U64_DECIMAL_RE.test(dev) ||
      typeof ino !== "string" ||
      !U64_DECIMAL_RE.test(ino) ||
      typeof size !== "string" ||
      !U64_DECIMAL_RE.test(size) ||
      size !== String(expectedTotalBytes) ||
      typeof mtimeNs !== "string" ||
      !I64_DECIMAL_RE.test(mtimeNs) ||
      typeof ctimeNs !== "string" ||
      !I64_DECIMAL_RE.test(ctimeNs)
    ) {
      return null;
    }

    return { dev, ino, size, mtimeNs, ctimeNs };
  } catch {
    return null;
  }
}

async function readWithNativeHelper(
  helper: NativeConfinedReadHelper,
  input: {
    root: WorkspaceFileRoot;
    normalizedPath: string;
    maxBytes: number;
    requireSingleLink: boolean;
    computeSha256: boolean;
    discardBytes: boolean;
    onChunk?: (chunk: Buffer) => Promise<void> | void;
    onTypedFailure?: (reason: ConfinedReadFailureReason) => never;
  },
): Promise<StableRegularFileResult> {
  if (input.maxBytes < 0 || !Number.isSafeInteger(input.maxBytes)) {
    if (input.onTypedFailure) input.onTypedFailure("invalid_args");
    throw invalidFileRefError();
  }
  const args = [
    ...helper.prefixArgs,
    input.root.realPath,
    input.root.dev,
    input.root.ino,
    input.normalizedPath,
    String(input.maxBytes),
    input.requireSingleLink ? "1" : "0",
  ];
  const child = spawn(helper.binary, args, {
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });

  const stderrChunks: Buffer[] = [];
  let stderrBytes = 0;

  child.stderr.on("data", (chunk: Buffer) => {
    if (stderrBytes >= NATIVE_HELPER_MAX_STDERR_BYTES) return;
    const slice = chunk.subarray(0, NATIVE_HELPER_MAX_STDERR_BYTES - stderrBytes);

    stderrChunks.push(slice);
    stderrBytes += slice.byteLength;
  });

  let timedOut = false;
  let spawnError: Error | undefined;
  const exitPromise = new Promise<{
    code: number | null;
    signal: NodeJS.Signals | null;
  }>((resolve) => {
    child.once("error", (err) => {
      spawnError = err;
      resolve({ code: null, signal: null });
    });
    child.once("close", (code, signal) => {
      resolve({ code, signal });
    });
  });

  const timer = setTimeout(() => {
    timedOut = true;
    child.kill("SIGKILL");
  }, NATIVE_HELPER_TIMEOUT_MS);

  timer.unref();

  const streamOnly = Boolean(input.onChunk) || input.discardBytes;
  const hash = input.computeSha256 ? createHash("sha256") : null;
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  let exceeded = false;

  try {
    for await (const rawChunk of child.stdout) {
      const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);

      totalBytes += chunk.byteLength;
      if (totalBytes > input.maxBytes) {
        exceeded = true;
        child.kill("SIGKILL");
        child.stdout.destroy();
        break;
      }
      if (hash) hash.update(chunk);
      if (input.onChunk) await input.onChunk(chunk);
      else if (!streamOnly) chunks.push(chunk);
    }
  } catch (error) {
    if (!exceeded) {
      child.kill("SIGKILL");
      await exitPromise;
      clearTimeout(timer);
      if (!spawnError) throw error;
    }
  } finally {
    clearTimeout(timer);
  }

  const { code, signal } = await exitPromise;

  if (exceeded) {
    if (input.onTypedFailure) input.onTypedFailure("too_large");
    throw invalidFileRefError();
  }
  if (timedOut) {
    throw storageUnavailableError(
      "Confined workspace file reader timed out",
    );
  }
  if (spawnError) {
    throw storageUnavailableError(
      "Confined workspace file reader failed to start",
      spawnError,
    );
  }

  const stderrText = Buffer.concat(stderrChunks).toString("utf8").trim();

  if (code !== 0 || signal !== null) {
    if (input.onTypedFailure && signal === null) {
      const mapped = mapConfinedReadExitCode(code, stderrText);
      if (mapped) input.onTypedFailure(mapped);
    }
    if (CONFINED_REF_REJECTION_TOKENS.has(stderrText)) {
      throw invalidFileRefError();
    }
    throw storageUnavailableError();
  }

  const meta = parseHelperMeta(stderrText, totalBytes);

  if (!meta) {
    throw storageUnavailableError();
  }

  try {
    await verifyWorkspaceFileRoot(input.root);
  } catch (error) {
    if (input.onTypedFailure) input.onTypedFailure("root_changed");
    throw error;
  }

  return {
    bytes: streamOnly ? Buffer.alloc(0) : Buffer.concat(chunks, totalBytes),
    sha256: hash ? hash.digest("hex") : "",
    byteSize: totalBytes,
    ...meta,
  };
}

/**
 * Resolve and read a workspace-relative file under an adopted root, rejecting
 * symlinks, intermediate symlink hops, `.git/` internals, hard links,
 * non-regular files, unreadable files, and concurrent root or parent swaps.
 *
 * When a native helper is available (`maister-confined-read` using `openat2`
 * on Linux with `openat` fallback, `openat` on macOS, or
 * `maister-supervisor-native.exe read-confined` on Windows), it performs the
 * confined traversal and read out of process and streams bytes over stdout.
 * In packaged releases (`release-manifest.json` present) or when
 * `MAISTER_CONFINED_READ_BIN` / `MAISTER_WINDOWS_NATIVE` is set, a missing or
 * non-executable helper fails closed.
 *
 * In dev/test runs without a built helper binary, this falls back to an
 * in-process reader that opens and holds parent directory descriptors with
 * `O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC`, stepping through
 * `/proc/self/fd/<fd>/<segment>` on Linux (where procfs provides FD-relative
 * traversal) and performing `lstat` + `open(..., O_NOFOLLOW | O_NONBLOCK)`
 * with pre/post `(dev, ino)` verification on macOS (best-effort in-process
 * fallback because Node.js does not expose `openat(2)`), closing every held
 * descriptor in `finally`. On Windows without the native helper, only `lstat`
 * and `open` with pre/post checks are available.
 */
export async function readConfinedWorkspaceFile(input: {
  root: WorkspaceFileRoot;
  relativePath: string;
  maxBytes?: number;
  computeSha256?: boolean;
  discardBytes?: boolean;
  onChunk?: (chunk: Buffer) => Promise<void> | void;
  /**
   * Optional typed failure hook for callers such as `verifyWorkspaceOutputs`.
   * Default callers omit it and keep receiving opaque `invalidFileRefError()`.
   */
  onTypedFailure?: (reason: ConfinedReadFailureReason) => never;
}): Promise<StableRegularFileResult> {
  const failTyped = (reason: ConfinedReadFailureReason): never => {
    if (input.onTypedFailure) input.onTypedFailure(reason);
    throw invalidFileRefError();
  };
  const normalized = normalizeWorkspaceRelativeFilePath(input.relativePath);

  if (!normalized) {
    return failTyped("invalid_args");
  }

  try {
    await verifyWorkspaceFileRoot(input.root);
  } catch {
    failTyped("root_changed");
  }
  const maxBytes = input.maxBytes ?? MAX_RUNTIME_OBJECT_BYTES;
  const computeSha256 = input.computeSha256 !== false;
  const discardBytes = input.discardBytes === true;
  const helper = resolveConfinedReadHelper();

  if (helper) {
    return readWithNativeHelper(helper, {
      root: input.root,
      normalizedPath: normalized,
      maxBytes,
      requireSingleLink: true,
      computeSha256,
      discardBytes,
      onChunk: input.onChunk,
      onTypedFailure: input.onTypedFailure,
    });
  }

  const canonicalRoot = input.root.realPath;
  const segments = normalized.split("/");
  const targetPath = path.join(canonicalRoot, ...segments);

  if (!isUnderRoot(canonicalRoot, targetPath)) {
    failTyped("symlink");
  }

  const isPosix = process.platform !== "win32";
  const useProcSelfFd = process.platform === "linux";
  const dirFlags =
    constants.O_RDONLY |
    (constants.O_DIRECTORY ?? 0) |
    (constants.O_NOFOLLOW ?? 0) |
    (constants.O_NONBLOCK ?? 0) |
    O_CLOEXEC_FLAG;

  let rootHandle: FileHandle | undefined;
  const parentChain: Array<{
    handle?: FileHandle;
    dirPath: string;
    dev: bigint;
    ino: bigint;
  }> = [];

  try {
    let parentFd = -1;

    if (isPosix) {
      try {
        rootHandle = await open(canonicalRoot, dirFlags);
        const rootStat = await rootHandle.stat({ bigint: true });

        if (
          !rootStat.isDirectory() ||
          rootStat.dev !== BigInt(input.root.dev) ||
          rootStat.ino !== BigInt(input.root.ino) ||
          rootStat.birthtimeNs !== BigInt(input.root.birthtimeNs)
        ) {
          failTyped("root_changed");
        }
        parentFd = rootHandle.fd;
      } catch (err) {
        if (err instanceof SupervisorError) throw err;
        failTyped("root_changed");
      }
    }

    let cursor = canonicalRoot;

    for (const segment of segments.slice(0, -1)) {
      cursor = path.join(cursor, segment);
      try {
        if (useProcSelfFd) {
          const handle = await open(`/proc/self/fd/${parentFd}/${segment}`, dirFlags);
          const dirStat = await handle.stat({ bigint: true });

          if (!dirStat.isDirectory()) {
            await closeQuietly(handle);
            failTyped("not_regular");
          }
          parentChain.push({
            handle,
            dirPath: cursor,
            dev: dirStat.dev,
            ino: dirStat.ino,
          });
          parentFd = handle.fd;
        } else if (isPosix) {
          const linkStat = await lstat(cursor, { bigint: true });

          if (linkStat.isSymbolicLink()) {
            failTyped("symlink");
          }
          if (!linkStat.isDirectory()) {
            failTyped("not_regular");
          }
          const handle = await open(cursor, dirFlags);
          const dirStat = await handle.stat({ bigint: true });

          if (
            !dirStat.isDirectory() ||
            dirStat.dev !== linkStat.dev ||
            dirStat.ino !== linkStat.ino
          ) {
            await closeQuietly(handle);
            failTyped("file_changed");
          }
          parentChain.push({
            handle,
            dirPath: cursor,
            dev: dirStat.dev,
            ino: dirStat.ino,
          });
          parentFd = handle.fd;
        } else {
          const dirStat = await lstat(cursor, { bigint: true });

          if (dirStat.isSymbolicLink()) {
            failTyped("symlink");
          }
          if (!dirStat.isDirectory()) {
            failTyped("not_regular");
          }
          parentChain.push({
            dirPath: cursor,
            dev: dirStat.dev,
            ino: dirStat.ino,
          });
        }
      } catch (err) {
        if (err instanceof SupervisorError) throw err;
        failTyped(mapErrnoToConfinedReason(err, true));
      }
    }

    const leafSegment = segments[segments.length - 1]!;
    const openPath = useProcSelfFd
      ? `/proc/self/fd/${parentFd}/${leafSegment}`
      : targetPath;

    const read = await readStableRegularFile({
      filePath: openPath,
      expectedRealPath: targetPath,
      maxBytes,
      requireSingleLink: true,
      computeSha256,
      discardBytes,
      onChunk: input.onChunk,
      onFailure: () => {
        throw invalidFileRefError();
      },
      onDetailedFailure: input.onTypedFailure,
    }).catch((error: unknown) => {
      if (
        error instanceof SupervisorError ||
        error instanceof HostRuntimeEventError
      ) {
        throw error;
      }
      throw storageUnavailableError(undefined, error);
    });

    // Re-verify the held descriptors and paths kept the exact same (dev, ino)
    // and remained non-symlink directories across the entire read.
    for (const parent of parentChain) {
      try {
        if (parent.handle) {
          const fdAfter = await parent.handle.stat({ bigint: true });

          if (
            !fdAfter.isDirectory() ||
            fdAfter.dev !== parent.dev ||
            fdAfter.ino !== parent.ino
          ) {
            failTyped("file_changed");
          }
        }
        const dirAfter = await lstat(parent.dirPath, { bigint: true });

        if (
          dirAfter.isSymbolicLink() ||
          !dirAfter.isDirectory() ||
          dirAfter.dev !== parent.dev ||
          dirAfter.ino !== parent.ino
        ) {
          failTyped(dirAfter.isSymbolicLink() ? "symlink" : "file_changed");
        }
      } catch (err) {
        if (err instanceof SupervisorError) throw err;
        failTyped("file_changed");
      }
    }

    if (rootHandle) {
      try {
        const rootAfter = await rootHandle.stat({ bigint: true });

        if (
          !rootAfter.isDirectory() ||
          rootAfter.dev !== BigInt(input.root.dev) ||
          rootAfter.ino !== BigInt(input.root.ino) ||
          rootAfter.birthtimeNs !== BigInt(input.root.birthtimeNs)
        ) {
          failTyped("root_changed");
        }
      } catch (err) {
        if (err instanceof SupervisorError) throw err;
        failTyped("root_changed");
      }
    }

    try {
      await verifyWorkspaceFileRoot(input.root);
    } catch {
      failTyped("root_changed");
    }

    return read;
  } finally {
    for (let i = parentChain.length - 1; i >= 0; i -= 1) {
      await closeQuietly(parentChain[i]?.handle);
    }
    await closeQuietly(rootHandle);
  }
}

export type TurnWorkspaceViewSpoolBudget = Readonly<{
  reserveRuntimeFile(file: RuntimeFileRow, funding: RuntimeFileFunding): void;
  growRuntimeFile(
    fileId: string,
    bytes: number,
    funding: RuntimeFileFunding,
  ): void;
  recordRuntimeFileBytes(fileId: string, writtenBytes: number): void;
  sealRuntimeFile(fileId: string, writtenBytes: number): void;
  releaseRuntimeSpool(fileId: string): void;
  releaseRuntimeSpoolsByPrefix(prefix: string): number;
}>;

export type TurnWorkspaceViewStoreOptions = Readonly<{
  spoolBudget?: TurnWorkspaceViewSpoolBudget;
  maxTurnBytes?: number;
}>;

type PinnedViewMeta = Readonly<{
  runId: string;
  commandId: string;
  ordinal: number;
  sessionId?: string | null;
  workspaceId: string;
  workspaceGeneration: number | null;
  spoolFileId?: string | null;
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

function hashDirSegment(raw: string): string {
  return createHash("sha256").update(raw, "utf8").digest("hex");
}

async function clearReadOnlyRecursive(target: string): Promise<void> {
  const info = await lstat(target).catch(() => null);

  if (!info) return;
  if (info.isDirectory() && !info.isSymbolicLink()) {
    await chmod(target, 0o700).catch(() => {});
    const entries = await readdir(target).catch(() => []);

    for (const entry of entries) {
      await clearReadOnlyRecursive(path.join(target, entry));
    }
  } else {
    await chmod(target, 0o600).catch(() => {});
  }
}

async function removeFilePath(target: string): Promise<void> {
  if (process.platform === "win32") {
    await chmod(target, 0o600).catch(() => {});
  }
  await rm(target, { force: true });
}

async function removeDirPath(target: string): Promise<void> {
  if (process.platform === "win32") {
    await clearReadOnlyRecursive(target);
  }
  await rm(target, { recursive: true, force: true });
}

async function writeAllToHandle(
  handle: FileHandle,
  chunk: Buffer,
): Promise<void> {
  let written = 0;

  while (written < chunk.byteLength) {
    const res = await handle.write(chunk, written, chunk.byteLength - written);

    if (res.bytesWritten === 0)
      throw storageUnavailableError("Turn workspace view storage made no progress");
    written += res.bytesWritten;
  }
}

type RunGate = {
  activeReaders: number;
  writerActive: boolean;
  queue: Array<{ kind: "read" | "write"; grant: () => void }>;
};

/**
 * Host-private read-only turn view store for negotiated `workspace_file_ref`
 * prompt blocks (ADR-245 T24).
 *
 * Each resolved `workspace_file_ref` is verified and streamed in 64 KiB chunks
 * into a turn-bound private read-only (`0o400`) file inside a `0o700`
 * directory under `<viewsRoot>/files/<sha256(runId)>/<sha256(commandId)>/`,
 * with pinning metadata kept separately under
 * `<viewsRoot>/meta/<sha256(runId)>/<sha256(commandId)>/`.
 *
 * - Isolated across concurrent Runs even when two Runs reference the same name.
 * - Reused across retry of the same `(commandId, ordinal)` only when live
 *   source identity and SHA-256 remain identical; parent swap or mutation on
 *   retry fails closed with `invalid_file_reference`.
 * - Bounded by `maxTurnBytes` per turn and accounted against the optional
 *   `HostState` spool budget (`turn-view:<uuid>`).
 * - Cleaned up per turn, per session, per workspace/generation, or per run,
 *   serialized against concurrent `pinWorkspaceFileRef` calls.
 */
export class TurnWorkspaceViewStore {
  private readonly viewsRoot: string;
  private readonly filesRoot: string;
  private readonly metaRoot: string;
  private readonly spoolBudget?: TurnWorkspaceViewSpoolBudget;
  private readonly maxTurnBytes: number;
  private readonly pinned = new Map<string, PinnedViewMeta>();
  private readonly runGates = new Map<string, RunGate>();
  private readonly turnLocks = new Map<string, Promise<void>>();
  private startupSweep: Promise<void> | null = null;

  constructor(viewsRoot: string, opts?: TurnWorkspaceViewStoreOptions) {
    this.viewsRoot = path.resolve(viewsRoot);
    this.filesRoot = path.join(this.viewsRoot, "files");
    this.metaRoot = path.join(this.viewsRoot, "meta");
    this.spoolBudget = opts?.spoolBudget;
    this.maxTurnBytes = opts?.maxTurnBytes ?? MAX_TURN_WORKSPACE_VIEW_BYTES;
  }

  private keyFor(runId: string, commandId: string, ordinal: number): string {
    return JSON.stringify([runId, commandId, ordinal]);
  }

  private runFilesDir(runId: string): string {
    return path.join(this.filesRoot, hashDirSegment(runId));
  }

  private runMetaDir(runId: string): string {
    return path.join(this.metaRoot, hashDirSegment(runId));
  }

  private turnDir(runId: string, commandId: string): string {
    return path.join(this.runFilesDir(runId), hashDirSegment(commandId));
  }

  private metaTurnDir(runId: string, commandId: string): string {
    return path.join(this.runMetaDir(runId), hashDirSegment(commandId));
  }

  private metaPath(runId: string, commandId: string, ordinal: number): string {
    return path.join(this.metaTurnDir(runId, commandId), `${ordinal}.meta.json`);
  }

  private drainRunGate(runId: string, gate: RunGate): void {
    while (gate.queue.length > 0 && !gate.writerActive) {
      const head = gate.queue[0]!;

      if (head.kind === "write") {
        if (gate.activeReaders > 0) break;
        gate.queue.shift();
        gate.writerActive = true;
        head.grant();
        break;
      }
      gate.queue.shift();
      gate.activeReaders += 1;
      head.grant();
    }
    if (
      gate.activeReaders === 0 &&
      !gate.writerActive &&
      gate.queue.length === 0
    ) {
      this.runGates.delete(runId);
    }
  }

  private async acquireRunGate(
    runId: string,
    kind: "read" | "write",
  ): Promise<void> {
    let gate = this.runGates.get(runId);

    if (!gate) {
      gate = { activeReaders: 0, writerActive: false, queue: [] };
      this.runGates.set(runId, gate);
    }
    if (
      gate.queue.length === 0 &&
      !gate.writerActive &&
      (kind === "read" || gate.activeReaders === 0)
    ) {
      if (kind === "read") gate.activeReaders += 1;
      else gate.writerActive = true;

      return;
    }
    await new Promise<void>((resolve) => {
      gate.queue.push({ kind, grant: resolve });
    });
  }

  private releaseRunGate(runId: string, kind: "read" | "write"): void {
    const gate = this.runGates.get(runId);

    if (!gate) return;
    if (kind === "read") gate.activeReaders -= 1;
    else gate.writerActive = false;
    this.drainRunGate(runId, gate);
  }

  private async withTurnLock<T>(
    runId: string,
    commandId: string,
    fn: () => Promise<T>,
  ): Promise<T> {
    await this.acquireRunGate(runId, "read");
    const lockKey = JSON.stringify([runId, commandId]);
    const prev = this.turnLocks.get(lockKey) ?? Promise.resolve();
    let release!: () => void;
    const next = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = prev.then(
      () => next,
      () => next,
    );

    this.turnLocks.set(lockKey, tail);
    try {
      await prev.catch(() => {});

      return await fn();
    } finally {
      release();
      if (this.turnLocks.get(lockKey) === tail) {
        this.turnLocks.delete(lockKey);
      }
      this.releaseRunGate(runId, "read");
    }
  }

  private async withRunLock<T>(runId: string, fn: () => Promise<T>): Promise<T> {
    await this.acquireRunGate(runId, "write");
    try {
      return await fn();
    } finally {
      this.releaseRunGate(runId, "write");
    }
  }

  private async loadPinnedMeta(
    runId: string,
    commandId: string,
    ordinal: number,
  ): Promise<PinnedViewMeta | null> {
    const key = this.keyFor(runId, commandId, ordinal);
    const cached = this.pinned.get(key);

    if (cached) return cached;

    const metaFile = this.metaPath(runId, commandId, ordinal);
    let fh: FileHandle | undefined;

    try {
      fh = await open(metaFile, readOnlyNoFollowFlags());
      const info = await fh.stat({ bigint: true });

      if (!info.isFile() || info.size > BigInt(MAX_PINNED_META_BYTES)) {
        throw invalidFileRefError();
      }
      const raw = await fh.readFile("utf8");
      const parsed = JSON.parse(raw) as PinnedViewMeta;
      const viewsRootReal = await realpath(this.viewsRoot);
      const filesRootReal = path.join(viewsRootReal, "files");
      const metaFileReal = await realpath(metaFile);

      if (
        parsed &&
        typeof parsed.viewPath === "string" &&
        typeof parsed.sha256 === "string" &&
        typeof parsed.relativePath === "string" &&
        typeof parsed.byteSize === "number" &&
        Number.isSafeInteger(parsed.byteSize) &&
        parsed.byteSize >= 0 &&
        isUnderRoot(viewsRootReal, metaFileReal) &&
        isUnderRoot(filesRootReal, path.resolve(parsed.viewPath))
      ) {
        this.pinned.set(key, parsed);

        return parsed;
      }
    } catch (error) {
      if (error instanceof SupervisorError) throw error;
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw invalidFileRefError();
    } finally {
      await closeQuietly(fh);
    }

    throw invalidFileRefError();
  }

  private usedBytesForTurn(runId: string, commandId: string): number {
    let total = 0;

    for (const meta of this.pinned.values()) {
      if (meta.runId === runId && meta.commandId === commandId) {
        total += meta.byteSize;
      }
    }

    return total;
  }

  async pinWorkspaceFileRef(input: {
    runId: string;
    commandId: string;
    sessionId?: string | null;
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

    return this.withTurnLock(input.runId, input.commandId, async () => {
      if (!normalizeWorkspaceRelativeFilePath(input.relativePath)) {
        throw invalidFileRefError();
      }
      await verifyWorkspaceFileRoot(input.root);

      const existing = await this.loadPinnedMeta(
        input.runId,
        input.commandId,
        input.ordinal,
      );

      if (existing) {
        // Stream and hash without retaining the file in heap to confirm the
        // live workspace file has not moved or mutated since pinning.
        const live = await readConfinedWorkspaceFile({
          root: input.root,
          relativePath: input.relativePath,
          maxBytes: Math.min(MAX_RUNTIME_OBJECT_BYTES, existing.byteSize),
          discardBytes: true,
          computeSha256: true,
        });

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

        const viewsRootReal = await realpath(this.viewsRoot);
        const filesRootReal = path.join(viewsRootReal, "files");

        if (!isUnderRoot(filesRootReal, existing.viewPath)) {
          throw invalidFileRefError();
        }

        const viewCheck = await readStableRegularFile({
          filePath: existing.viewPath,
          maxBytes: Math.min(MAX_RUNTIME_OBJECT_BYTES, existing.byteSize),
          requireSingleLink: true,
          discardBytes: true,
          computeSha256: true,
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

      const usedTurnBytes = this.usedBytesForTurn(input.runId, input.commandId);
      const remainingTurnBytes = Math.max(0, this.maxTurnBytes - usedTurnBytes);
      const fileMaxBytes = Math.min(MAX_RUNTIME_OBJECT_BYTES, remainingTurnBytes);

      const dir = this.turnDir(input.runId, input.commandId);
      const metaDir = this.metaTurnDir(input.runId, input.commandId);

      await mkdir(dir, { recursive: true, mode: 0o700 });
      await mkdir(metaDir, { recursive: true, mode: 0o700 });
      const viewsRootReal = await realpath(this.viewsRoot);
      const filesRootReal = path.join(viewsRootReal, "files");
      const metaRootReal = path.join(viewsRootReal, "meta");
      const dirReal = await realpath(dir);
      const metaDirReal = await realpath(metaDir);

      if (
        !isUnderRoot(viewsRootReal, dirReal) ||
        !isUnderRoot(filesRootReal, dirReal) ||
        !isUnderRoot(viewsRootReal, metaDirReal) ||
        !isUnderRoot(metaRootReal, metaDirReal)
      ) {
        throw invalidFileRefError();
      }

      const displayName =
        input.name?.trim() || path.posix.basename(input.relativePath);
      const safeFileName = `${input.ordinal}-${sanitizeViewBasename(displayName)}`;
      const viewPath = path.join(dirReal, safeFileName);
      const tmpPath = path.join(dirReal, `.${safeFileName}.${randomUUID()}.tmp`);
      const spoolFileId = `${TURN_VIEW_SPOOL_PREFIX}${randomUUID()}`;

      let spoolReserved = false;
      let reservedBytes = 0;
      let growthStep = READ_CHUNK_BYTES;
      let writtenBytes = 0;
      let fh: FileHandle | undefined;
      let tmpCreated = false;
      let viewPublished = false;
      let metaTmp: string | undefined;

      const ensureSpoolCapacity = (targetBytes: number): void => {
        if (!this.spoolBudget || targetBytes <= reservedBytes) return;
        const needed = targetBytes - reservedBytes;
        const maxAdd = Math.max(needed, fileMaxBytes - reservedBytes);
        const desired = Math.min(
          maxAdd,
          reservedBytes === 0 && targetBytes < growthStep
            ? needed
            : Math.max(needed, growthStep),
        );

        try {
          this.spoolBudget.growRuntimeFile(spoolFileId, desired, {
            kind: "regular",
          });
          reservedBytes += desired;
          growthStep = Math.min(4 * 1024 * 1024, growthStep * 4);
        } catch (error) {
          if (
            desired > needed &&
            error instanceof HostRuntimeEventError &&
            error.reason === "runtime_storage_pressure"
          ) {
            this.spoolBudget.growRuntimeFile(spoolFileId, needed, {
              kind: "regular",
            });
            reservedBytes += needed;

            return;
          }
          throw error;
        }
      };

      try {
        if (this.spoolBudget) {
          this.spoolBudget.reserveRuntimeFile(
            {
              fileId: spoolFileId,
              privatePath: viewPath,
              temporaryPath: tmpPath,
              kind: "spool",
              walletId: null,
              capacityBytes: 0,
              writtenBytes: 0,
              sealed: false,
            },
            { kind: "regular" },
          );
          spoolReserved = true;
        }

        fh = await open(tmpPath, "wx", 0o600);
        tmpCreated = true;

        const targetHandle = fh;
        let lastRecordedBytes = 0;
        const live = await readConfinedWorkspaceFile({
          root: input.root,
          relativePath: input.relativePath,
          maxBytes: fileMaxBytes,
          computeSha256: true,
          onChunk: async (chunk) => {
            if (writtenBytes + chunk.byteLength > fileMaxBytes) {
              throw invalidFileRefError();
            }
            const grew = writtenBytes + chunk.byteLength > reservedBytes;

            ensureSpoolCapacity(writtenBytes + chunk.byteLength);
            await writeAllToHandle(targetHandle, chunk);
            writtenBytes += chunk.byteLength;
            if (this.spoolBudget && (grew || writtenBytes - lastRecordedBytes >= 1024 * 1024)) {
              this.spoolBudget.recordRuntimeFileBytes(spoolFileId, writtenBytes);
              lastRecordedBytes = writtenBytes;
            }
          },
        });

        await targetHandle.sync();
        // Mark the private view strictly read-only on the open descriptor
        // before closing and publishing into viewPath.
        await targetHandle.chmod(0o400);
        await targetHandle.close();
        fh = undefined;

        await rename(tmpPath, viewPath);
        tmpCreated = false;
        viewPublished = true;

        if (this.spoolBudget) {
          this.spoolBudget.sealRuntimeFile(spoolFileId, live.byteSize);
        }

        const meta: PinnedViewMeta = {
          runId: input.runId,
          commandId: input.commandId,
          ordinal: input.ordinal,
          ...(input.sessionId !== undefined ? { sessionId: input.sessionId } : {}),
          workspaceId: input.workspaceId,
          workspaceGeneration: input.workspaceGeneration,
          ...(this.spoolBudget ? { spoolFileId } : {}),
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

        const metaFile = path.join(metaDirReal, `${input.ordinal}.meta.json`);

        metaTmp = `${metaFile}.${randomUUID()}.tmp`;
        const mfh = await open(metaTmp, "wx", 0o600);

        try {
          await mfh.writeFile(JSON.stringify(meta), "utf8");
          await mfh.sync();
        } finally {
          await closeQuietly(mfh);
        }
        await rename(metaTmp, metaFile);
        metaTmp = undefined;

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
      } catch (err) {
        await closeQuietly(fh);
        fh = undefined;
        let removedOk = true;

        if (tmpCreated) {
          try {
            await removeFilePath(tmpPath);
            tmpCreated = false;
          } catch {
            removedOk = false;
          }
        }
        if (viewPublished) {
          try {
            await removeFilePath(viewPath);
            viewPublished = false;
          } catch {
            removedOk = false;
          }
        }
        if (metaTmp) {
          await removeFilePath(metaTmp).catch(() => {});
        }
        if (spoolReserved && removedOk) {
          try {
            this.spoolBudget?.releaseRuntimeSpool(spoolFileId);
          } catch {
            // Preserve the original failure if spool cleanup also fails.
          }
        }
        throw err;
      }
    });
  }

  private async releaseEntries(entries: readonly PinnedViewMeta[]): Promise<boolean> {
    let allRemoved = true;
    const touchedDirs = new Set<string>();

    for (const entry of entries) {
      let removed = false;

      try {
        await removeFilePath(entry.viewPath);
        removed = true;
      } catch {
        allRemoved = false;
      }
      if (!removed) continue;
      await removeFilePath(
        this.metaPath(entry.runId, entry.commandId, entry.ordinal),
      ).catch(() => {});
      this.pinned.delete(
        this.keyFor(entry.runId, entry.commandId, entry.ordinal),
      );
      if (entry.spoolFileId && this.spoolBudget) {
        try {
          this.spoolBudget.releaseRuntimeSpool(entry.spoolFileId);
        } catch {
          // Ignore if already swept at startup.
        }
      }
      touchedDirs.add(path.dirname(entry.viewPath));
      touchedDirs.add(this.metaTurnDir(entry.runId, entry.commandId));
    }

    for (const dir of touchedDirs) {
      await rmdir(dir).catch(() => {});
    }

    return allRemoved;
  }

  async sweepAllTurnViews(): Promise<void> {
    const sweep = (async () => {
      this.pinned.clear();
      let removed = false;

      try {
        await removeDirPath(this.viewsRoot);
        removed = true;
      } catch {
        removed = false;
      }
      if (removed && this.spoolBudget) {
        this.spoolBudget.releaseRuntimeSpoolsByPrefix(TURN_VIEW_SPOOL_PREFIX);
      }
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
    if (commandId !== undefined) {
      await this.withTurnLock(runId, commandId, async () => {
        const matching = [...this.pinned.values()].filter(
          (meta) => meta.runId === runId && meta.commandId === commandId,
        );
        const allRemoved = await this.releaseEntries(matching);

        if (allRemoved) {
          await removeDirPath(this.turnDir(runId, commandId)).catch(() => {});
          await removeDirPath(this.metaTurnDir(runId, commandId)).catch(
            () => {},
          );
        }
      });

      return;
    }

    await this.withRunLock(runId, async () => {
      const matching = [...this.pinned.values()].filter(
        (meta) => meta.runId === runId,
      );
      const allRemoved = await this.releaseEntries(matching);

      if (allRemoved) {
        await removeDirPath(this.runFilesDir(runId)).catch(() => {});
        await removeDirPath(this.runMetaDir(runId)).catch(() => {});
      }
    });
  }

  async releaseSessionViews(runId: string, sessionId: string): Promise<void> {
    if (this.startupSweep) {
      await this.startupSweep;
    }
    await this.withRunLock(runId, async () => {
      const matching = [...this.pinned.values()].filter(
        (meta) => meta.runId === runId && meta.sessionId === sessionId,
      );

      await this.releaseEntries(matching);
      await rmdir(this.runFilesDir(runId)).catch(() => {});
      await rmdir(this.runMetaDir(runId)).catch(() => {});
    });
  }

  async releaseWorkspaceViews(
    runId: string,
    workspaceId: string,
    workspaceGeneration?: number | null,
  ): Promise<void> {
    if (this.startupSweep) {
      await this.startupSweep;
    }
    await this.withRunLock(runId, async () => {
      const matching = [...this.pinned.values()].filter(
        (meta) =>
          meta.runId === runId &&
          meta.workspaceId === workspaceId &&
          (workspaceGeneration === undefined ||
            meta.workspaceGeneration === workspaceGeneration),
      );

      await this.releaseEntries(matching);
      await rmdir(this.runFilesDir(runId)).catch(() => {});
      await rmdir(this.runMetaDir(runId)).catch(() => {});
    });
  }
}
