import type { WorkspaceSourceRefPage } from "../../runtime/workspace-prepare";
import type { GitPreviewObjectEnvironment } from "../../runtime/git-preview-objects";

import { execFile, spawn } from "node:child_process";
import { isAbsolute, sep } from "node:path";
import { promisify } from "node:util";

import { z } from "zod";

import { GIT_OBJECT_ID } from "../../runtime/wait-head";
import {
  isRetainedArchiveRef,
  isWorkspaceSourceRef,
  workspaceEvidenceDigest,
} from "../../runtime/workspace-prepare";

import { gitPolicy } from "./git-policy";
import { SupervisorError } from "./types";

export function repositoryGitPolicy(): readonly string[] {
  return [...gitPolicy, "-c", "protocol.file.allow=always"];
}

const exec = promisify(execFile);
const SOURCE_READ_TIMEOUT_MS = 8_000;
const WORKSPACE_GIT_TIMEOUT_MS = 60_000;
const GIT_ENVIRONMENT = [
  "PATH",
  "HOME",
  "USERPROFILE",
  "LOCALAPPDATA",
  "APPDATA",
  "SystemRoot",
  "SYSTEMROOT",
  "PATHEXT",
  "TEMP",
  "TMP",
  "SSH_AUTH_SOCK",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
] as const;
const OpaqueId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/);
const UpstreamRef = z.string().refine(isWorkspaceSourceRef);

export const WorkspaceSourceQuery = z.union([
  z.object({
    repositoryId: OpaqueId,
    ref: UpstreamRef,
    pinnedCommit: z
      .string()
      .regex(/^[0-9a-fA-F]{7,64}$/)
      .optional(),
  }).strict(),
  z.object({
    repositoryId: OpaqueId,
    ref: z.string().refine(isRetainedArchiveRef),
    pinnedCommit: z.string().regex(GIT_OBJECT_ID),
  }).strict(),
]);
export const WorkspaceRefListingQuery = z
  .object({
    cursor: z.string().min(1).max(512).optional(),
  })
  .strict();
export const WorkspaceRepositoryId = OpaqueId;
export type WorkspaceSources = Pick<
  ReadonlyMap<string, string>,
  "get" | "size"
> & {
  revision?: (repositoryId: string) => string | undefined;
};

/** Translate Git's path separators only. Keep aliases visible to physical identity checks. */
export function nativeGitPath(path: string): string {
  return path.replaceAll("/", sep);
}

export async function executeWorkspaceGit(
  args: readonly string[],
  timeoutOrOptions:
    | number
    | Readonly<{
        timeout?: number;
        ignoreGlobalConfig?: boolean;
      }> = WORKSPACE_GIT_TIMEOUT_MS,
): Promise<string> {
  const options =
    typeof timeoutOrOptions === "number"
      ? { timeout: timeoutOrOptions }
      : timeoutOrOptions;

  return (await executeWorkspaceGitBytes(args, options))
    .toString("utf8")
    .trim();
}

function buildWorkspaceGitEnv(
  options: Readonly<{
    indexFile?: string;
    commitDate?: string;
    previewObjects?: GitPreviewObjectEnvironment;
    ignoreGlobalConfig?: boolean;
  }> = {},
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    GIT_TERMINAL_PROMPT: "0",
    // The per-ref rejection summaries in Git push --porcelain are translated.
    LC_ALL: "C",
    ...options.previewObjects,
  };

  if (options.indexFile !== undefined) env.GIT_INDEX_FILE = options.indexFile;
  if (options.commitDate !== undefined) {
    env.GIT_AUTHOR_DATE = options.commitDate;
    env.GIT_COMMITTER_DATE = options.commitDate;
  }
  for (const name of GIT_ENVIRONMENT) {
    const value = process.env[name];

    if (value !== undefined) env[name] = value;
  }
  if (options.ignoreGlobalConfig) {
    env.GIT_CONFIG_GLOBAL = "";
    env.GIT_CONFIG_NOSYSTEM = "1";
  }

  return env;
}

function buildWorkspaceGitArgs(args: readonly string[]): string[] {
  return [
    "-c",
    "protocol.ext.allow=never",
    "-c",
    "http.followRedirects=false",
    "-c",
    process.platform === "win32"
      ? "core.hooksPath=NUL"
      : "core.hooksPath=/dev/null",
    "-c",
    "core.fsmonitor=false",
    ...args,
  ];
}

export async function executeWorkspaceGitBytes(
  args: readonly string[],
  options: Readonly<{
    timeout?: number;
    indexFile?: string;
    commitDate?: string;
    maxBuffer?: number;
    previewObjects?: GitPreviewObjectEnvironment;
    ignoreGlobalConfig?: boolean;
  }> = {},
): Promise<Buffer> {
  const result = await exec("git", buildWorkspaceGitArgs(args), {
    env: buildWorkspaceGitEnv(options),
    timeout: options.timeout ?? WORKSPACE_GIT_TIMEOUT_MS,
    maxBuffer: options.maxBuffer ?? 64 * 1024,
    encoding: "buffer",
  });

  return result.stdout;
}

/**
 * Streams stdout bytes from hardened workspace Git without loading full patches
 * into a single in-memory buffer. Kills the child immediately if `onChunk`
 * throws (for example on a diagnostic archive budget limit or ownership fence).
 */
export async function streamWorkspaceGitBytes(
  args: readonly string[],
  onChunk: (chunk: Buffer) => Promise<void> | void,
  options: Readonly<{
    timeout?: number;
    indexFile?: string;
    commitDate?: string;
    previewObjects?: GitPreviewObjectEnvironment;
  }> = {},
): Promise<void> {
  const child = spawn("git", buildWorkspaceGitArgs(args), {
    env: buildWorkspaceGitEnv(options),
    stdio: ["ignore", "pipe", "pipe"],
  });
  const timeoutMs = options.timeout ?? WORKSPACE_GIT_TIMEOUT_MS;
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    child.kill("SIGKILL");
  }, timeoutMs);

  const stderrChunks: Buffer[] = [];
  let stderrBytes = 0;

  child.stderr.on("data", (chunk: Buffer) => {
    if (stderrBytes < 8192) {
      stderrChunks.push(chunk.subarray(0, 8192 - stderrBytes));
      stderrBytes += chunk.byteLength;
    }
  });

  const exitPromise = new Promise<{
    code: number | null;
    signal: NodeJS.Signals | null;
  }>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code, signal) => resolve({ code, signal }));
  });
  exitPromise.catch(() => {});

  try {
    for await (const chunk of child.stdout) {
      await onChunk(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    const { code, signal } = await exitPromise;

    if (timedOut) {
      throw new Error(`git timed out after ${timeoutMs}ms`);
    }
    if (code !== 0) {
      const detail = Buffer.concat(stderrChunks).toString("utf8").trim();

      throw new Error(
        `git exited with status ${code ?? signal ?? "unknown"}${detail ? `: ${detail}` : ""}`,
      );
    }
  } catch (error) {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
    }
    await exitPromise.catch(() => {});
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

function isApprovedSourceAddress(value: string): boolean {
  if (isAbsolute(value)) return true;
  const url = URL.parse(value);

  return (
    url !== null &&
    (url.protocol === "https:" || url.protocol === "ssh:") &&
    !url.password &&
    !url.search &&
    !url.hash &&
    (url.protocol !== "https:" || !url.username)
  );
}

/** Repository addresses are operator configuration and are never taken from a request. */
export function configuredWorkspaceSources(): ReadonlyMap<string, string> {
  const configured = process.env.MAISTER_WORKSPACE_REPOSITORIES;

  if (!configured) return new Map();

  try {
    const sources = z
      .record(
        OpaqueId,
        z.string().min(1).max(4_096).refine(isApprovedSourceAddress),
      )
      .parse(JSON.parse(configured));

    return new Map(Object.entries(sources));
  } catch {
    throw new SupervisorError(
      "PRECONDITION",
      "MAISTER_WORKSPACE_REPOSITORIES must map approved repository IDs to credential-free Git addresses",
      { details: { reason: "invalid_request" } },
    );
  }
}

export async function observeWorkspaceSource(
  source: string,
  ref: string,
): Promise<string> {
  const commit = await observeWorkspaceTarget(source, ref);

  if (commit === null)
    throw new SupervisorError(
      "PRECONDITION",
      "The approved Git source does not advertise this ref",
      { details: { reason: "source_ref_unapproved" } },
    );

  return commit;
}

export async function observeWorkspaceTarget(
  source: string,
  ref: string,
  git: readonly string[] = [],
): Promise<string | null> {
  let output: string;

  try {
    output = await executeWorkspaceGit(
      [...git, "ls-remote", "--refs", "--heads", "--", source, ref],
      SOURCE_READ_TIMEOUT_MS,
    );
  } catch {
    throw new SupervisorError(
      "EXECUTOR_UNAVAILABLE",
      "The approved Git source did not return a revision",
      { details: { reason: "source_commit_unavailable" } },
    );
  }
  if (!output) return null;
  const [commit, advertisedRef] = output.split("\t");

  if (!GIT_OBJECT_ID.test(commit) || advertisedRef !== ref)
    throw new SupervisorError(
      "PRECONDITION",
      "The approved Git source does not advertise this ref",
      { details: { reason: "source_ref_unapproved" } },
    );

  return commit;
}

export async function listWorkspaceSourceRefs(
  source: string,
  scope: Readonly<{
    repositoryId: string;
    hostKey: string;
    cursor?: string;
    bindingRevision?: string;
  }>,
): Promise<WorkspaceSourceRefPage> {
  const { cursor } = scope;
  const identity = [scope.hostKey, scope.repositoryId];

  if (scope.bindingRevision !== undefined) identity.push(scope.bindingRevision);
  const domain = `${workspaceEvidenceDigest(identity)}:`;
  let after: string | null = null;

  if (cursor !== undefined) {
    const decoded = Buffer.from(cursor, "base64url");
    const position = decoded.toString("utf8");

    after = position.slice(domain.length);
    if (
      decoded.toString("base64url") !== cursor ||
      !position.startsWith(domain) ||
      !UpstreamRef.safeParse(after).success
    )
      throw new SupervisorError(
        "PRECONDITION",
        "Invalid repository ref cursor",
        {
          details: { reason: "invalid_request" },
        },
      );
  }
  let advertised: string;

  try {
    advertised = await executeWorkspaceGit(
      ["ls-remote", "--symref", "--", source, "HEAD", "refs/heads/*"],
      SOURCE_READ_TIMEOUT_MS,
    );
  } catch {
    throw new SupervisorError(
      "EXECUTOR_UNAVAILABLE",
      "The approved Git source did not return its refs",
      {
        details: { reason: "source_commit_unavailable" },
      },
    );
  }
  const all: string[] = [];
  let defaultRef: string | null = null;

  for (const entry of advertised.split("\n")) {
    const [object, ref] = entry.split("\t");

    if (ref === "HEAD" && object.startsWith("ref: ")) {
      const parsed = UpstreamRef.safeParse(object.slice(5));

      if (parsed.success) defaultRef = parsed.data;
    } else if (
      GIT_OBJECT_ID.test(object) &&
      UpstreamRef.safeParse(ref).success
    ) {
      all.push(ref);
    }
  }
  const remaining = [...new Set(all)]
    .sort()
    .filter((ref) => after === null || ref > after);
  const refs = remaining.slice(0, 100);
  const last = refs.at(-1);

  return {
    refs,
    defaultRef: defaultRef && all.includes(defaultRef) ? defaultRef : null,
    nextCursor:
      remaining.length > refs.length && last
        ? Buffer.from(domain + last).toString("base64url")
        : null,
  };
}
