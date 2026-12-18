import type {
  RepositoryRead,
  RepositorySelection,
  RepositoryBrowse,
  RepositoryBlob,
} from "../../runtime/repository-read";
import type { HostState } from "./host-state";

import { createHash } from "node:crypto";

import { GIT_OBJECT_ID } from "../../runtime/wait-head";
import {
  isWorkspaceSourceRef,
  workspaceEvidenceDigest,
} from "../../runtime/workspace-prepare";
import { repositoryBlobLimit } from "../../runtime/repository-read";
import { MAX_OBJECT_RESPONSE_BYTES } from "../../runtime/object-integrity";

import {
  privateDirectory,
  withRepositoryCache,
} from "./prepare-owned-workspace";
import { gitPolicy, verifyEffectiveSource } from "./managed-project-checkout";
import {
  executeWorkspaceGitBytes,
  executeWorkspaceGit,
} from "./workspace-source";

const pageLimit = 100;

export class RepositoryReadFailure extends Error {
  constructor(
    readonly reason: "source_access_revoked" | "source_limit_exceeded",
  ) {
    super(reason);
    this.name = "RepositoryReadFailure";
  }
}
export function denied(): never {
  throw new RepositoryReadFailure("source_access_revoked");
}
export function limit(): never {
  throw new RepositoryReadFailure("source_limit_exceeded");
}

export function approvedSource(
  state: HostState,
  q: Pick<RepositorySelection, "storeId" | "projectId" | "grantRevision" | "sourceRevision">,
): string {
  if (q.storeId !== state.storeId) denied();
  const locator = state.boundRepository(
    q.projectId,
    q.grantRevision,
    q.sourceRevision,
  );

  if (!locator) denied();

  return locator;
}

async function gitBytes(
  path: string,
  args: string[],
  maxBuffer = MAX_OBJECT_RESPONSE_BYTES,
) {
  try {
    return await executeWorkspaceGitBytes(
      [
        ...gitPolicy,
        "-C",
        path,
        "--no-replace-objects",
        "--literal-pathspecs",
        ...args,
      ],
      { maxBuffer, timeout: 20000 },
    );
  } catch (error) {
    if (
      (error as NodeJS.ErrnoException).code ===
      "ERR_CHILD_PROCESS_STDIO_MAXBUFFER"
    )
      limit();
    throw error;
  }
}
function isSafeGitTreePath(path: string): boolean {
  return (
    path.length > 0 &&
    path.length <= 4096 &&
    !/[\\\u0000-\u001f\u007f\ufffd]/u.test(path) &&
    path.split("/").every((part) => part && part !== "." && part !== "..")
  );
}
async function gitText(path: string, args: string[]) {
  const bytes = await gitBytes(path, args);
  const raw = bytes.toString("utf8");

  if (!Buffer.from(raw).equals(bytes)) denied();

  return raw;
}
async function gitLossyText(path: string, args: string[]) {
  const bytes = await gitBytes(path, args);

  return new TextDecoder("utf-8", { fatal: false }).decode(bytes);
}
async function isAncestor(repo: string, commit: string, head: string) {
  if (commit === head) return true;
  try {
    await gitBytes(repo, ["merge-base", "--is-ancestor", commit, head]);
    return true;
  } catch (error) {
    if (
      error instanceof Error &&
      "code" in error &&
      typeof error.code === "number"
    )
      return false;
    throw error;
  }
}
async function requireAncestor(repo: string, commit: string, head: string) {
  if (!(await isAncestor(repo, commit, head))) denied();
}

type Entry = Readonly<{ name: string; kind: "tree" | "blob"; oid: string }>;
async function tree(
  repo: string,
  treeish: string,
  leaf?: string,
): Promise<Entry[]> {
  const output = await gitLossyText(repo, [
    "ls-tree",
    "-z",
    treeish,
    "--",
    ...(leaf ? [leaf] : []),
  ]);

  return output
    .split("\0")
    .filter(Boolean)
    .flatMap((line): Entry[] => {
      const tab = line.indexOf("\t");
      const [mode, kind, oid] = line.slice(0, tab).split(" ");
      const name = line.slice(tab + 1);

      if (mode === "120000" || mode === "160000") return [];
      if (tab < 0 || !GIT_OBJECT_ID.test(oid) || (kind !== "tree" && kind !== "blob"))
        denied();
      if (!isSafeGitTreePath(name)) return [];

      return [{ name, kind, oid }];
    });
}

async function pathEntry(repo: string, q: RepositoryBrowse | RepositoryBlob) {
  if (!q.path) return { kind: "tree", oid: q.commit } as const;
  const [entry] = await tree(repo, q.commit, q.path);

  if (!entry || entry.name !== q.path) denied();

  return entry;
}

async function blob(repo: string, q: RepositoryBlob) {
  const entry = await pathEntry(repo, q);

  if (entry.kind !== "blob") denied();
  const size = Number(await gitText(repo, ["cat-file", "-s", entry.oid]));

  if (!Number.isSafeInteger(size) || size < 0 || size > repositoryBlobLimit)
    limit();
  const bytes = await gitBytes(
    repo,
    ["cat-file", "blob", entry.oid],
    Math.max(size, 1),
  );

  if (bytes.length !== size) denied();

  return { bytes };
}

async function tags(repo: string, q: RepositoryBrowse) {
  const raw = await gitLossyText(repo, ["ls-remote", "--tags", "origin"]);
  const candidates = raw
    .split("\n")
    .filter(Boolean)
    .flatMap((line) => {
      const [commit, ref] = line.split("\t");
      const name = ref?.replace(/^refs\/tags\//u, "").replace(/\^\{\}$/u, "");

      return name &&
        commit &&
        GIT_OBJECT_ID.test(commit) &&
        isWorkspaceSourceRef("refs/heads/" + name)
        ? [{ name, commit }]
        : [];
    });
  const uniqueCommits = [...new Set(candidates.map((c) => c.commit))];
  const ancestors = new Set<string>();
  const batchSize = 8;
  for (let i = 0; i < uniqueCommits.length; i += batchSize) {
    const batch = uniqueCommits.slice(i, i + batchSize);
    const checks = await Promise.all(
      batch.map(async (commit) => ({
        commit,
        ok: await isAncestor(repo, commit, q.commit),
      })),
    );
    for (const check of checks) if (check.ok) ancestors.add(check.commit);
  }

  // A tag is a label on already visible history. It cannot authorize a commit.
  return candidates.filter((entry) => ancestors.has(entry.commit));
}
async function historyPage(
  repo: string,
  request: Exclude<RepositoryRead, { operation: "readRepositoryBlob" }>,
) {
  const { cursor, ...selection } = request.arguments[1];
  const fingerprint = workspaceEvidenceDigest([request.operation, selection]);
  const after = cursor ? Number(cursor.split(".")[1]) : 0;
  const at = (index: number) => fingerprint + "." + index;

  if (
    cursor &&
    (!Number.isSafeInteger(after) || after <= 0 || cursor !== at(after))
  )
    denied();
  const paths = selection.path ? [selection.path] : [];
  const history = await gitLossyText(repo, [
    "log",
    "--no-show-signature",
    `--skip=${after}`,
    `--max-count=${pageLimit + 1}`,
    "--format=%H%x00%ct%x00%s",
    "-z",
    selection.commit,
    "--",
    ...paths,
  ]);
  const values = history.split("\0");

  if (values.pop() !== "" || values.length % 3) denied();
  const entries = Array.from({ length: values.length / 3 }, (_, i) => ({
    commit: values[i * 3],
    timestamp: Number(values[i * 3 + 1]),
    subject: values[i * 3 + 2],
  }));
  if (cursor && entries.length === 0) denied();
  const hasMore = entries.length > pageLimit;
  const bytes = Buffer.from(JSON.stringify(entries.slice(0, pageLimit)));

  if (bytes.length > MAX_OBJECT_RESPONSE_BYTES) limit();

  return { bytes, ...(hasMore ? { cursor: at(after + pageLimit) } : {}) };
}
async function pageEntries(
  repo: string,
  request: Exclude<RepositoryRead, { operation: "readRepositoryBlob" }>,
): Promise<readonly object[]> {
  const [, q] = request.arguments;

  switch (request.operation) {
    case "listRepositoryTree": {
      if (q.view === "tags") return tags(repo, q);
      const entry = await pathEntry(repo, q);

      if (entry.kind !== "tree") denied();

      return tree(repo, entry.oid);
    }
    case "readRepositoryDiff": {
      if (!q.base) denied();
      await requireAncestor(repo, q.base, q.commit);
      const args = ["diff", "--no-ext-diff", "--no-textconv", "--no-renames"];

      if (q.path) {
        const patch = await gitLossyText(repo, [
          ...args,
          "--patch",
          q.base,
          q.commit,
          "--",
          q.path,
        ]);

        return patch ? [{ path: q.path, patch }] : [];
      }
      const entries = (
        await gitLossyText(repo, [
          ...args,
          "--name-status",
          "-z",
          q.base,
          q.commit,
          "--",
        ])
      ).split("\0");

      if (entries.pop() !== "" || entries.length % 2) denied();

      return Array.from({ length: entries.length / 2 }, (_, i) => ({
        path: entries[i * 2 + 1],
        status: entries[i * 2],
      })).filter((item) => isSafeGitTreePath(item.path));
    }
    case "readRepositoryHistory":
      denied();
  }
}

async function page(
  repo: string,
  request: Exclude<RepositoryRead, { operation: "readRepositoryBlob" }>,
) {
  if (request.operation === "readRepositoryHistory")
    return historyPage(repo, request);
  const { cursor, ...selection } = request.arguments[1];
  const entries = await pageEntries(repo, request);
  const fingerprint = workspaceEvidenceDigest([
    request.operation,
    selection,
    entries,
  ]);
  const after = cursor ? Number(cursor.split(".")[1]) : 0;
  const at = (index: number) => fingerprint + "." + index;

  if (
    cursor &&
    (!Number.isSafeInteger(after) ||
      after <= 0 ||
      after >= entries.length ||
      cursor !== at(after))
  )
    denied();
  const next = after + pageLimit;
  const bytes = Buffer.from(JSON.stringify(entries.slice(after, next)));

  if (bytes.length > MAX_OBJECT_RESPONSE_BYTES) limit();

  return { bytes, ...(next < entries.length ? { cursor: at(next) } : {}) };
}

export async function inspectRepository(
  state: HostState,
  request: RepositoryRead,
) {
  const q = request.arguments[1];
  const source = approvedSource(state, q);

  if (!state.stateDirReal) denied();
  const root = await privateDirectory(state.stateDirReal, "repository-cache");
  const check = () => {
    if (approvedSource(state, q) !== source) denied();
  };

  return withRepositoryCache(
    source,
    root,
    async (repo) => {
      if (!(await verifyEffectiveSource(repo, source))) denied();
      const effective = await executeWorkspaceGit([
        ...gitPolicy,
        "-C",
        repo,
        "remote",
        "get-url",
        "origin",
      ]);

      if (effective !== source) denied();
      check();
      // Fetch only the named branch. Cached objects and caller-supplied SHAs are never fetch targets.
      await gitBytes(repo, [
        "fetch",
        "--no-tags",
        "--no-recurse-submodules",
        "--",
        "origin",
        q.ref,
      ]);
      const head = (
        await gitText(repo, ["rev-parse", "--verify", "FETCH_HEAD^{commit}"])
      ).trim();

      if (!GIT_OBJECT_ID.test(head)) denied();
      await requireAncestor(repo, q.commit, head);
      check();
      const result = await (request.operation === "readRepositoryBlob"
        ? blob(repo, request.arguments[1])
        : page(repo, request));

      check();

      return {
        ...result,
        sha256: createHash("sha256").update(result.bytes).digest("hex"),
      };
    },
    check,
  );
}
