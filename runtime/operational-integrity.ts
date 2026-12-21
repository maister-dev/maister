import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { constants, type Stats } from "node:fs";
import { lstat, open, readdir, readlink, realpath } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { canonicalCommandJson } from "./command-json.ts";
import { MaisterError, isMaisterError } from "./maister-error.ts";
import { safeErrorCauseChain } from "./safe-error-cause.ts";
import {
  parseWorkspaceIntegrityLimit,
  readWorkspaceIntegrityLimit,
  workspaceIntegrityLimitSchema,
  type OperationalIntegrityBaselineCore,
  type OperationalIntegrityEntry,
  type OperationalIntegrityRef,
  type OperationalIntegrityResult,
  type OperationalIntegrityScanMetrics,
  type OperationalIntegrityTree,
  type OperationalIntegrityVerdict,
  type OperationalProbeContext,
  type OperationalRefEvidence,
  type OperationalResourceKind,
  type WorkspaceIntegrityLimit,
} from "./operational-integrity-types.ts";

export {
  parseWorkspaceIntegrityLimit,
  readWorkspaceIntegrityLimit,
  workspaceIntegrityLimitSchema,
};
export type {
  OperationalIntegrityBaselineCore,
  OperationalIntegrityEntry,
  OperationalIntegrityRef,
  OperationalIntegrityResult,
  OperationalIntegrityScanMetrics,
  OperationalIntegrityTree,
  OperationalIntegrityVerdict,
  OperationalProbeContext,
  OperationalRefEvidence,
  OperationalResourceKind,
  WorkspaceIntegrityLimit,
};

export const OPERATIONAL_INTEGRITY_READ_BUFFER_BYTES = 1024 * 1024;
export const OPERATIONAL_INTEGRITY_WORKTREE_CONFIG_MAX_BYTES = 1024 * 1024;
export const OPERATIONAL_INTEGRITY_GIT_MAX_BUFFER_BYTES = 8 * 1024 * 1024;

export type OperationalIntegrityLimits = Readonly<{
  maxEntries: number;
  maxSizeBytes: number;
  maxDurationMs: number;
}>;

export type OperationalIntegrityStat = Pick<
  Stats,
  | "isDirectory"
  | "isSymbolicLink"
  | "isFile"
  | "mode"
  | "size"
  | "ino"
  | "dev"
  | "mtimeMs"
  | "ctimeMs"
>;

export type OperationalIntegrityFileHandle = Readonly<{
  stat(): Promise<
    Pick<Stats, "ino" | "dev" | "size" | "mtimeMs" | "ctimeMs" | "isFile">
  >;
  read(
    buffer: Buffer,
    offset: number,
    length: number,
    position: number | null,
  ): Promise<{ bytesRead: number }>;
  close(): Promise<void>;
}>;

export type OperationalIntegrityFsAdapter = Readonly<{
  lstat(absolutePath: string): Promise<OperationalIntegrityStat>;
  realpath(absolutePath: string): Promise<string>;
  readdir(absolutePath: string): Promise<string[]>;
  readlink(absolutePath: string): Promise<string>;
  openReadOnlyNoFollow(
    absolutePath: string,
  ): Promise<OperationalIntegrityFileHandle>;
}>;

export type OperationalIntegrityGitAdapter = Readonly<{
  exec(
    cwd: string,
    args: readonly string[],
    options: Readonly<{
      env: NodeJS.ProcessEnv;
      timeoutMs: number;
      maxBufferBytes: number;
    }>,
  ): Promise<{ stdout: string }>;
  isTimeoutError?(error: unknown): boolean;
}>;

export type OperationalIntegrityLogger = Readonly<{
  debug?(payload: Record<string, unknown>, msg: string): void;
  warn?(payload: Record<string, unknown>, msg: string): void;
  error?(payload: Record<string, unknown>, msg: string): void;
}>;

export type OperationalProbeCleanupFailure = Readonly<{
  cleanupOperation: "probe.close";
  primaryError: unknown;
  cleanupError: unknown;
  context?: OperationalProbeContext;
}>;

type ProbeLimitAxis = WorkspaceIntegrityLimit["limitAxis"];

type ProbeLimitDetails = {
  limitAxis: ProbeLimitAxis;
  observed: number;
  maximum: number;
  observedEntries: number;
  observedBytes: number;
  elapsedMs: number;
  maxEntries: number;
  maxBytes: number;
  maxProbeMs: number;
  integrityLimit: WorkspaceIntegrityLimit;
};

export type OperationalProbeCoreOptions = Readonly<{
  limits: OperationalIntegrityLimits;
  fs?: OperationalIntegrityFsAdapter;
  git?: OperationalIntegrityGitAdapter;
  clock?: () => number;
  nowIso?: () => string;
  stage?: WorkspaceIntegrityLimit["stage"];
  resource?: WorkspaceIntegrityLimit["resource"];
  context?: OperationalProbeContext;
  logger?: OperationalIntegrityLogger;
  onCleanupFailure?: (info: OperationalProbeCleanupFailure) => void;
}>;

export type CaptureBaselineCoreOptions = OperationalProbeCoreOptions &
  Readonly<{
    cwd: string;
    resourceKind: OperationalResourceKind;
    legacyEphemeral?: boolean;
    version?: 3;
    ownedRefs?: readonly string[];
  }>;

export type CaptureGenerationCoreOptions<
  TBaseline extends OperationalIntegrityBaselineCore =
    OperationalIntegrityBaselineCore,
> = OperationalProbeCoreOptions &
  Readonly<{
    cwd: string;
    baseline: TBaseline;
    ownedPaths: readonly string[];
  }>;

export type VerifyIntegrityCoreOptions = OperationalProbeCoreOptions &
  Readonly<{
    cwd: string;
    baseline: OperationalIntegrityBaselineCore | null;
    refEvidence?: readonly OperationalRefEvidence[];
  }>;

const digest = (bytes: string | Uint8Array): string =>
  createHash("sha256").update(bytes).digest("hex");

const entryKey = (entry: OperationalIntegrityEntry): string =>
  canonicalCommandJson(entry);

export function canonicalOperationalBaselineDigest(
  baseline: OperationalIntegrityBaselineCore,
): string {
  return digest(canonicalCommandJson(baseline));
}

function assertAbsolutePath(absolutePath: string): URL {
  if (!path.isAbsolute(absolutePath)) {
    throw new MaisterError(
      "CONFIG",
      "Operational integrity filesystem access requires an absolute path",
    );
  }
  return pathToFileURL(absolutePath);
}

/** Join runtime-owned workspace segments without invoking path.join static asset tracing. */
function joinRuntimePath(directory: string, ...parts: string[]): string {
  assertAbsolutePath(directory);
  const base =
    directory.endsWith(path.sep) && directory.length > path.sep.length
      ? directory.slice(0, -path.sep.length)
      : directory === path.sep
        ? ""
        : directory;

  return fileURLToPath(pathToFileURL([base, ...parts].join(path.sep)));
}

export function createNodeOperationalIntegrityFs(): OperationalIntegrityFsAdapter {
  const openFlags =
    constants.O_RDONLY |
    (constants.O_NOFOLLOW ?? 0) |
    (constants.O_NONBLOCK ?? 0);

  return {
    lstat: (absolutePath) => lstat(assertAbsolutePath(absolutePath)),
    realpath: (absolutePath) => realpath(assertAbsolutePath(absolutePath)),
    readdir: (absolutePath) => readdir(assertAbsolutePath(absolutePath)),
    readlink: (absolutePath) => readlink(assertAbsolutePath(absolutePath)),
    openReadOnlyNoFollow: (absolutePath) =>
      open(assertAbsolutePath(absolutePath), openFlags),
  };
}

class CoreGitTimeoutError extends Error {
  constructor(cause: unknown) {
    super("git integrity inspection timed out", { cause });
    this.name = "CoreGitTimeoutError";
  }
}

export function createNodeOperationalIntegrityGit(): OperationalIntegrityGitAdapter {
  return {
    exec: (cwd, args, options) =>
      new Promise<{ stdout: string }>((resolve, reject) => {
        execFile(
          "git",
          ["-C", cwd, ...args],
          {
            env: options.env,
            timeout: options.timeoutMs,
            maxBuffer: options.maxBufferBytes,
            encoding: "utf8",
          },
          (error, stdout) => {
            if (error) {
              const killedByTimeout =
                typeof error === "object" &&
                error !== null &&
                (("killed" in error && error.killed === true) ||
                  ("code" in error && error.code === "ETIMEDOUT"));

              reject(killedByTimeout ? new CoreGitTimeoutError(error) : error);
              return;
            }
            resolve({ stdout });
          },
        );
      }),
    isTimeoutError: (error) => error instanceof CoreGitTimeoutError,
  };
}

function probeError(reason: string, details?: ProbeLimitDetails): MaisterError {
  return new MaisterError(
    "PRECONDITION",
    "Operational integrity could not be established. Preserve the workspace for diagnosis.",
    { details: { reason, ...details } },
  );
}

async function probeOperation<T>(
  operation: string,
  effect: () => Promise<T>,
): Promise<T> {
  try {
    return await effect();
  } catch (error) {
    if (isMaisterError(error)) throw error;
    throw new MaisterError(
      "PRECONDITION",
      "operational integrity probe failed",
      {
        cause: error,
        details: {
          reason: "operational_integrity_probe_failed",
          probeOperation: operation,
          causeChain: safeErrorCauseChain(error),
        },
      },
    );
  }
}

/** A failed close must not replace the operation that made this probe fail. */
async function withProbeFile<Result>(
  file: OperationalIntegrityFileHandle,
  context: OperationalProbeContext | undefined,
  onCleanupFailure:
    | ((info: OperationalProbeCleanupFailure) => void)
    | undefined,
  consume: () => Promise<Result>,
): Promise<Result> {
  let result: Result;

  try {
    result = await consume();
  } catch (primaryError) {
    try {
      await probeOperation("close", () => file.close());
    } catch (cleanupError) {
      onCleanupFailure?.({
        cleanupOperation: "probe.close",
        primaryError,
        cleanupError,
        context,
      });
    }
    throw primaryError;
  }
  await probeOperation("close", () => file.close());

  return result;
}

function logProbeFailure(
  logger: OperationalIntegrityLogger | undefined,
  phase: "capture" | "verify",
  resourceKind: OperationalResourceKind,
  error: unknown,
  context: OperationalProbeContext = {},
): void {
  if (!logger) return;
  const details = isMaisterError(error) ? error.details : undefined;
  const reason =
    typeof details?.reason === "string"
      ? details.reason
      : "operational_integrity_probe_failed";
  const payload: Record<string, unknown> = {
    ...context,
    phase,
    resourceKind,
    probeOperation: details?.probeOperation,
    causeChain: details?.causeChain ?? safeErrorCauseChain(error),
    reason,
    ...(reason === "operational_integrity_limit"
      ? {
          limitAxis: details?.limitAxis,
          observed: details?.observed,
          maximum: details?.maximum,
          observedEntries: details?.observedEntries,
          observedBytes: details?.observedBytes,
          elapsedMs: details?.elapsedMs,
          maxEntries: details?.maxEntries,
          maxBytes: details?.maxBytes,
          maxProbeMs: details?.maxProbeMs,
        }
      : {}),
  };

  if (
    reason === "operational_integrity_probe_failed" &&
    typeof logger.error === "function"
  ) {
    logger.error(payload, "[FIX:operational-integrity] operational integrity probe failed");
    return;
  }
  logger.warn?.(payload, "[FIX:operational-integrity] operational integrity probe refused");
}

const OPERATIONAL_CONFIG_SECTIONS = new Set([
  "core",
  "extensions",
  "index",
  "feature",
  "checkout",
  "sparsecheckout",
  "filter",
  "diff",
  "merge",
  "submodule",
  "alias",
  "protocol",
  "url",
  "hooks",
]);

export function scopedOperationalConfig(config: string): string[] {
  return config.split("\0").filter((entry) => {
    const key = entry.split("\n", 1)[0].toLowerCase();
    const section = key.split(".", 1)[0];

    return (
      OPERATIONAL_CONFIG_SECTIONS.has(section) ||
      key === "include.path" ||
      (section === "includeif" && key.endsWith(".path"))
    );
  });
}

export function isUnexpectedNestedGitPath(relativePath: string): boolean {
  return (
    relativePath === ".git" ||
    relativePath.endsWith("/.git") ||
    relativePath.includes("/.git/")
  );
}

async function captureTreeCore(
  cwd: string,
  resourceKind: OperationalResourceKind,
  options: OperationalProbeCoreOptions,
  refScope?: readonly string[] | "detect_detached",
): Promise<{
  tree: OperationalIntegrityTree;
  metrics: OperationalIntegrityScanMetrics;
}> {
  const fs = options.fs ?? createNodeOperationalIntegrityFs();
  const clock = options.clock ?? (() => performance.now());
  const startedAt = clock();
  const maxProbeMs = options.limits.maxDurationMs;
  const deadline = startedAt + maxProbeMs;
  const maxEntries = options.limits.maxEntries;
  const maxBytes = options.limits.maxSizeBytes;
  const stage = options.stage ?? "baseline";
  const resource = options.resource ?? "primary";

  const candidate = path.resolve(cwd);
  const rootInfo = await probeOperation("lstat", () => fs.lstat(candidate));

  if (!rootInfo.isDirectory() || rootInfo.isSymbolicLink())
    throw probeError("operational_integrity_root_replaced");
  const root = await probeOperation("realpath", () => fs.realpath(candidate));
  const source: OperationalIntegrityEntry[] = [];
  let bytes = 0;
  let sharedBuffer: Buffer | null = null;

  const limitError = (
    limitAxis: ProbeLimitAxis,
    observed: number,
    maximum: number,
  ): MaisterError => {
    const elapsedMs = Math.ceil(clock() - startedAt);
    const measurement = {
      limitAxis,
      observed,
      maximum,
      observedEntries: source.length,
      observedBytes: bytes,
      elapsedMs,
    };

    return probeError("operational_integrity_limit", {
      ...measurement,
      integrityLimit: {
        ...measurement,
        reason: "operational_integrity_limit",
        stage,
        resource,
        unit:
          limitAxis === "time"
            ? "ms"
            : limitAxis === "entries"
              ? "entries"
              : "B",
      },
      maxEntries,
      maxBytes,
      maxProbeMs,
    });
  };

  const check = (): void => {
    const now = clock();

    if (now >= deadline)
      throw limitError("time", Math.ceil(now - startedAt), maxProbeMs);
    if (bytes > maxBytes) throw limitError("bytes", bytes, maxBytes);
    if (source.length > maxEntries)
      throw limitError("entries", source.length, maxEntries);
  };

  const visit = async (relative: string): Promise<void> => {
    check();
    if (source.length >= maxEntries)
      throw limitError("entries", source.length + 1, maxEntries);
    const absolute = joinRuntimePath(root, ...relative.split("/"));
    const info = await probeOperation("lstat", () => fs.lstat(absolute));
    const mode = info.mode & 0o777;

    if (info.isSymbolicLink()) {
      const target = await probeOperation("readlink", () =>
        fs.readlink(absolute),
      );

      bytes += Buffer.byteLength(target);
      source.push({
        path: relative,
        type: "symlink",
        sha256: digest(target),
        mode,
      });
    } else if (info.isDirectory()) {
      if (
        (await probeOperation("realpath", () => fs.realpath(absolute))) !==
        absolute
      )
        throw probeError("operational_integrity_symlink_race");
      source.push({
        path: relative,
        type: "directory",
        sha256: digest(""),
        mode,
      });
      for (const name of (
        await probeOperation("readdir", () => fs.readdir(absolute))
      ).sort())
        await visit(`${relative}/${name}`);
    } else if (info.isFile()) {
      bytes += info.size;
      check();
      const file = await probeOperation("open", () =>
        fs.openReadOnlyNoFollow(absolute),
      );

      await withProbeFile(
        file,
        options.context,
        options.onCleanupFailure,
        async () => {
          const opened = await probeOperation("stat", () => file.stat());

          if (
            (typeof opened.isFile === "function" && !opened.isFile()) ||
            opened.ino !== info.ino ||
            opened.dev !== info.dev ||
            opened.size !== info.size
          )
            throw probeError("operational_integrity_file_race");
          const hash = createHash("sha256");
          const buffer = (sharedBuffer ??= Buffer.alloc(
            OPERATIONAL_INTEGRITY_READ_BUFFER_BYTES,
          ));
          let count = 0;

          while (true) {
            check();
            const read = await probeOperation("read", () =>
              file.read(buffer, 0, buffer.length, null),
            );

            if (read.bytesRead === 0) break;
            count += read.bytesRead;
            if (count > info.size)
              throw probeError("operational_integrity_file_race");
            hash.update(buffer.subarray(0, read.bytesRead));
          }
          const closed = await probeOperation("stat", () => file.stat());

          if (
            count !== info.size ||
            closed.size !== info.size ||
            closed.mtimeMs !== info.mtimeMs
          )
            throw probeError("operational_integrity_file_race");
          source.push({
            path: relative,
            type: "file",
            sha256: hash.digest("hex"),
            mode,
          });
        },
      );
    } else throw probeError("operational_integrity_special_file");
    check();
  };

  check();
  for (const name of (
    await probeOperation("readdir", () => fs.readdir(root))
  ).sort()) {
    if (name !== ".git" || resourceKind === "plain_directory")
      await visit(name);
  }
  check();

  if (resourceKind === "plain_directory") {
    const metrics: OperationalIntegrityScanMetrics = {
      observedEntries: source.length,
      observedBytes: bytes,
      elapsedMs: Math.max(0, Math.ceil(clock() - startedAt)),
    };
    options.logger?.debug?.(
      { stage, resource, resourceKind, ...metrics },
      "[operational-integrity-core] scanned plain directory",
    );
    return {
      tree: {
        source,
        head: null,
        branch: null,
        indexDigest: null,
        indexContentDigest: null,
        historyDigest: null,
        gitIdentity: null,
        gitConfigDigest: null,
        refs: [],
      },
      metrics,
    };
  }

  const gitAdapter = options.git ?? createNodeOperationalIntegrityGit();
  const git = async (args: string[]): Promise<string> => {
    check();
    const result = await probeOperation(`git.${args[0]}`, () =>
      gitAdapter
        .exec(root, ["-c", "core.fsmonitor=false", ...args], {
          env: { ...process.env, LC_ALL: "C", GIT_OPTIONAL_LOCKS: "0" },
          timeoutMs: Math.max(1, Math.ceil(deadline - clock())),
          maxBufferBytes: OPERATIONAL_INTEGRITY_GIT_MAX_BUFFER_BYTES,
        })
        .catch((error: unknown) => {
          if (gitAdapter.isTimeoutError?.(error))
            throw limitError(
              "time",
              Math.max(maxProbeMs, Math.ceil(clock() - startedAt)),
              maxProbeMs,
            );
          throw error;
        }),
    );

    check();

    return result.stdout;
  };

  const detectedBranch =
    refScope === "detect_detached"
      ? await git(["rev-parse", "--abbrev-ref", "HEAD"])
      : null;
  const scopedRefs =
    refScope === "detect_detached"
      ? detectedBranch?.trim() === "HEAD"
        ? []
        : undefined
      : refScope;

  const [
    head,
    branch,
    index,
    indexContent,
    history,
    gitDirectory,
    refsText,
    localConfig,
  ] = await Promise.all([
    git(["rev-parse", "--verify", "HEAD"]),
    detectedBranch ?? git(["rev-parse", "--abbrev-ref", "HEAD"]),
    git(["ls-files", "--stage", "-v", "-z"]),
    git(["ls-files", "--stage", "-z"]),
    git(["reflog", "show", "--format=%H:%gD", "HEAD"]),
    git(["rev-parse", "--absolute-git-dir"]),
    scopedRefs?.length === 0
      ? Promise.resolve("")
      : git([
          "for-each-ref",
          "--format=%(refname) %(objectname)",
          ...(scopedRefs ?? []),
        ]),
    git([
      "config",
      "--local",
      ...(scopedRefs ? ["--includes"] : []),
      "--null",
      "--list",
    ]),
  ]);

  let worktreeConfigDigest: string | null = null;

  try {
    const handle = await probeOperation("open", () =>
      fs.openReadOnlyNoFollow(
        joinRuntimePath(gitDirectory.trim(), "config.worktree"),
      ),
    );

    await withProbeFile(
      handle,
      options.context,
      options.onCleanupFailure,
      async () => {
        const before = await probeOperation("stat", () => handle.stat());

        if (!before.isFile())
          throw probeError("operational_integrity_file_race");
        const hash = createHash("sha256");
        const buffer = (sharedBuffer ??= Buffer.alloc(
          OPERATIONAL_INTEGRITY_READ_BUFFER_BYTES,
        ));
        let total = 0;

        while (true) {
          const { bytesRead } = await probeOperation("read", () =>
            handle.read(buffer, 0, buffer.length, total),
          );

          if (!bytesRead) break;
          total += bytesRead;
          if (total > OPERATIONAL_INTEGRITY_WORKTREE_CONFIG_MAX_BYTES)
            throw limitError(
              "worktree_config_bytes",
              total,
              OPERATIONAL_INTEGRITY_WORKTREE_CONFIG_MAX_BYTES,
            );
          hash.update(buffer.subarray(0, bytesRead));
          check();
        }
        const after = await probeOperation("stat", () => handle.stat());

        if (
          !before.isFile() ||
          before.size !== total ||
          before.size !== after.size ||
          before.mtimeMs !== after.mtimeMs ||
          before.ctimeMs !== after.ctimeMs
        )
          throw probeError("operational_integrity_file_race");
        worktreeConfigDigest = hash.digest("hex");
      },
    );
  } catch (error) {
    const native = isMaisterError(error) ? error.cause : error;

    if (
      !(
        native &&
        typeof native === "object" &&
        "code" in native &&
        native.code === "ENOENT"
      )
    )
      throw error;
  }

  const wkConfig =
    scopedRefs && worktreeConfigDigest
      ? await git(["config", "--worktree", "--includes", "--null", "--list"])
      : "";
  const gitIdentity = await probeOperation("realpath", () =>
    fs.realpath(gitDirectory.trim()),
  );

  check();

  const metrics: OperationalIntegrityScanMetrics = {
    observedEntries: source.length,
    observedBytes: bytes,
    elapsedMs: Math.max(0, Math.ceil(clock() - startedAt)),
  };
  options.logger?.debug?.(
    { stage, resource, resourceKind, ...metrics },
    "[operational-integrity-core] scanned repository workspace",
  );

  return {
    tree: {
      source,
      head: head.trim(),
      branch: branch.trim(),
      indexDigest: digest(index),
      indexContentDigest: digest(indexContent),
      historyDigest: digest(history),
      gitIdentity: digest(gitIdentity),
      gitConfigDigest: digest(
        scopedRefs
          ? canonicalCommandJson([
              scopedOperationalConfig(localConfig),
              scopedOperationalConfig(wkConfig),
            ])
          : canonicalCommandJson({ localConfig, worktreeConfigDigest }),
      ),
      ...(scopedRefs ? { worktreeConfigDigest } : {}),
      refs: refsText
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => {
          const [ref, sha] = line.split(" ");

          return { ref, sha };
        })
        .filter(({ ref }) => !scopedRefs || scopedRefs.includes(ref)),
    },
    metrics,
  };
}

export async function captureOperationalBaselineWithMetrics(
  options: CaptureBaselineCoreOptions,
): Promise<{
  baseline: OperationalIntegrityBaselineCore;
  metrics: OperationalIntegrityScanMetrics;
}> {
  try {
    const refScope: readonly string[] | "detect_detached" | undefined =
      options.version === 3
        ? (options.ownedRefs ?? [])
        : options.resourceKind === "ephemeral_checkout" &&
            !options.legacyEphemeral
          ? "detect_detached"
          : undefined;
    const { tree, metrics } = await captureTreeCore(
      options.cwd,
      options.resourceKind,
      options,
      refScope,
    );
    const version: 1 | 2 | 3 =
      options.version === 3
        ? 3
        : tree.worktreeConfigDigest !== undefined
          ? 2
          : 1;

    return {
      baseline: {
        version,
        generation: 0,
        resourceKind: options.resourceKind,
        capturedAt: (options.nowIso ?? (() => new Date().toISOString()))(),
        ...tree,
        platform: [],
      },
      metrics,
    };
  } catch (error) {
    logProbeFailure(
      options.logger,
      "capture",
      options.resourceKind,
      error,
      options.context,
    );
    if (isMaisterError(error)) throw error;
    throw new MaisterError(
      "PRECONDITION",
      "operational integrity capture failed",
      {
        cause: error,
        details: {
          reason: "operational_integrity_probe_failed",
          causeChain: safeErrorCauseChain(error),
        },
      },
    );
  }
}

export async function captureOperationalBaselineCore(
  options: CaptureBaselineCoreOptions,
): Promise<OperationalIntegrityBaselineCore> {
  const { baseline } = await captureOperationalBaselineWithMetrics(options);

  return baseline;
}

export function expectedOperationalEntries(
  baseline: OperationalIntegrityBaselineCore,
): Map<string, OperationalIntegrityEntry> {
  const expected = new Map(baseline.source.map((entry) => [entry.path, entry]));

  for (const entry of baseline.platform) {
    if (entry.type === "absent") expected.delete(entry.path);
    else expected.set(entry.path, entry);
  }

  return expected;
}

export function changedOperationalEntries(
  expected: Map<string, OperationalIntegrityEntry>,
  actual: readonly OperationalIntegrityEntry[],
): OperationalIntegrityEntry[] {
  const current = new Map(actual.map((entry) => [entry.path, entry]));
  const changed: OperationalIntegrityEntry[] = [];

  for (const name of new Set([...expected.keys(), ...current.keys()])) {
    const before = expected.get(name);
    const after = current.get(name);

    if (before && after && entryKey(before) === entryKey(after)) continue;
    changed.push(
      after ?? { path: name, type: "absent", sha256: digest(""), mode: 0 },
    );
  }

  return changed.sort((a, b) => a.path.localeCompare(b.path));
}

function isScopedBaselineVersion(version: number): boolean {
  return version === 2 || version === 3;
}

/** Only trusted generation writes may extend expected bytes; no directory exemptions survive. */
export async function captureOperationalGenerationWithMetrics<
  TBaseline extends OperationalIntegrityBaselineCore,
>(
  options: CaptureGenerationCoreOptions<TBaseline>,
): Promise<{
  baseline: TBaseline;
  metrics: OperationalIntegrityScanMetrics;
}> {
  const { baseline, ownedPaths } = options;

  if (
    ownedPaths.some(
      (name) =>
        path.isAbsolute(name) ||
        name
          .split("/")
          .some(
            (part) =>
              !part || part === ".." || part === "." || part === ".git",
          ) ||
        name.includes("\\"),
    )
  )
    throw probeError("operational_materialization_conflict");

  const ownedRefs = isScopedBaselineVersion(baseline.version)
    ? baseline.refs.map(({ ref }) => ref)
    : undefined;
  const { tree, metrics } = await captureTreeCore(
    options.cwd,
    baseline.resourceKind,
    { ...options, stage: options.stage ?? "materialization" },
    ownedRefs,
  ).catch((error: unknown) => {
    logProbeFailure(
      options.logger,
      "capture",
      baseline.resourceKind,
      error,
      options.context,
    );
    throw error;
  });

  const expected = expectedOperationalEntries(baseline);
  const changed = changedOperationalEntries(expected, tree.source);
  const owned = new Set(ownedPaths);
  const parents = new Set(
    ownedPaths.flatMap((name) => {
      const segments = name.split("/");

      return segments
        .slice(0, -1)
        .map((_, index) => segments.slice(0, index + 1).join("/"));
    }),
  );
  const allowed = (entry: OperationalIntegrityEntry): boolean => {
    if (
      entry.type === "directory" &&
      parents.has(entry.path) &&
      !expected.has(entry.path)
    )
      return true;
    const segments = entry.path.split("/");

    return segments.some((_, index) =>
      owned.has(segments.slice(0, index + 1).join("/")),
    );
  };

  if (
    tree.head !== baseline.head ||
    tree.branch !== baseline.branch ||
    tree.historyDigest !== baseline.historyDigest ||
    tree.gitIdentity !== baseline.gitIdentity ||
    (baseline.gitConfigDigest !== undefined &&
      tree.gitConfigDigest !== baseline.gitConfigDigest) ||
    (ownedRefs &&
      (tree.worktreeConfigDigest !== baseline.worktreeConfigDigest ||
        canonicalCommandJson(tree.refs) !==
          canonicalCommandJson(baseline.refs))) ||
    tree.indexContentDigest !== baseline.indexContentDigest ||
    changed.some((entry) => !allowed(entry))
  ) {
    throw probeError("operational_materialization_conflict");
  }

  return {
    baseline: {
      ...baseline,
      generation: baseline.generation + 1,
      indexDigest: tree.indexDigest,
      platform: [...baseline.platform, ...changed],
    },
    metrics,
  };
}

export async function captureOperationalGenerationCore<
  TBaseline extends OperationalIntegrityBaselineCore,
>(options: CaptureGenerationCoreOptions<TBaseline>): Promise<TBaseline> {
  const { baseline } = await captureOperationalGenerationWithMetrics(options);

  return baseline;
}

export function compareOperationalTreeToBaseline(
  baseline: OperationalIntegrityBaselineCore,
  tree: OperationalIntegrityTree,
  refEvidence: readonly OperationalRefEvidence[] = [],
): OperationalIntegrityResult {
  const changedPaths = changedOperationalEntries(
    expectedOperationalEntries(baseline),
    tree.source,
  ).map((entry) => entry.path);
  const reasonCodes: string[] = [];
  const scoped = isScopedBaselineVersion(baseline.version);

  if (changedPaths.length > 0) reasonCodes.push("operational_source_changed");
  if (
    tree.head !== baseline.head ||
    tree.branch !== baseline.branch ||
    tree.historyDigest !== baseline.historyDigest ||
    tree.gitIdentity !== baseline.gitIdentity ||
    (scoped && tree.worktreeConfigDigest !== baseline.worktreeConfigDigest) ||
    (baseline.gitConfigDigest !== undefined &&
      tree.gitConfigDigest !== baseline.gitConfigDigest)
  )
    reasonCodes.push("operational_history_changed");
  if (
    tree.indexDigest !== baseline.indexDigest ||
    tree.indexContentDigest !== baseline.indexContentDigest
  )
    reasonCodes.push("operational_index_changed");

  const before = new Map(baseline.refs.map((entry) => [entry.ref, entry.sha]));
  const after = new Map(tree.refs.map((entry) => [entry.ref, entry.sha]));
  const foreignConflict = [
    ...new Set([...before.keys(), ...after.keys()]),
  ].some(
    (ref) =>
      before.get(ref) !== after.get(ref) &&
      (scoped ||
        !refEvidence.some(
          (evidence) =>
            evidence.ref === ref &&
            (evidence.kind === "allocated"
              ? !before.has(ref) && after.get(ref) === evidence.sha
              : before.get(ref) === evidence.sha && !after.has(ref)),
        )),
  );

  if (foreignConflict && scoped)
    reasonCodes.push("operational_owned_refs_changed");
  else if (foreignConflict && reasonCodes.length === 0)
    reasonCodes.push("operational_repository_conflict");

  const conflicted =
    baseline.resourceKind === "shared_repository" ||
    reasonCodes.includes("operational_repository_conflict");

  return {
    verdict:
      reasonCodes.length === 0
        ? "clean"
        : conflicted
          ? "indeterminate"
          : "changed",
    reasonCodes,
    changedPaths,
  };
}

export async function verifyOperationalIntegrityWithMetrics(
  options: VerifyIntegrityCoreOptions,
): Promise<{
  result: OperationalIntegrityResult;
  metrics?: OperationalIntegrityScanMetrics;
}> {
  const { baseline } = options;

  if (
    !baseline ||
    (baseline.version !== 1 &&
      baseline.version !== 2 &&
      baseline.version !== 3) ||
    (baseline.version === 3
      ? baseline.generation < 0
      : baseline.generation < 1)
  ) {
    return {
      result: {
        verdict: "indeterminate",
        reasonCodes: ["operational_baseline_missing"],
        changedPaths: [],
      },
    };
  }

  try {
    const ownedRefs = isScopedBaselineVersion(baseline.version)
      ? baseline.refs.map(({ ref }) => ref)
      : undefined;
    const { tree, metrics } = await captureTreeCore(
      options.cwd,
      baseline.resourceKind,
      { ...options, stage: options.stage ?? "final_verification" },
      ownedRefs,
    );

    return {
      result: compareOperationalTreeToBaseline(
        baseline,
        tree,
        options.refEvidence,
      ),
      metrics,
    };
  } catch (error) {
    logProbeFailure(
      options.logger,
      "verify",
      baseline.resourceKind,
      error,
      options.context,
    );
    const integrityLimit = readWorkspaceIntegrityLimit(error);

    return {
      result: {
        verdict: "indeterminate",
        ...(integrityLimit ? { integrityLimit } : {}),
        reasonCodes: [
          isMaisterError(error) && typeof error.details?.reason === "string"
            ? error.details.reason
            : "operational_integrity_probe_failed",
        ],
        changedPaths: [],
      },
    };
  }
}

export async function verifyOperationalIntegrityCore(
  options: VerifyIntegrityCoreOptions,
): Promise<OperationalIntegrityResult> {
  const { result } = await verifyOperationalIntegrityWithMetrics(options);

  return result;
}
