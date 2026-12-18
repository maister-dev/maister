import type {
  ProjectConfigCommand,
  ProjectConfigCommit,
  ProjectReceipt,
} from "../../runtime/execution-host-project-operation";
import type { HostState } from "./host-state";
import { lstat, mkdtemp, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import pino from "pino";
import { canonicalCommandJson } from "../../runtime/command-json";
import { GIT_OBJECT_ID } from "../../runtime/wait-head";
import {
  cleanupStagedProjectResult,
  gitPolicy,
  stageProjectResult,
  verifyEffectiveSource,
} from "./managed-project-checkout";
import { recordProjectEffect } from "./managed-project-effect";
import { readProjectInput } from "./managed-project-input";
import {
  checkoutSnapshot,
  managedIndexDigest,
  pushConfigHead,
} from "./managed-remote";
import { privateDirectory, realDirectory } from "./prepare-owned-workspace";
import { withSqliteFileLock } from "./sqlite-file-lock";
import { executeWorkspaceGitBytes } from "./workspace-source";
import { SupervisorError } from "./types";

const log = pino({ name: "managed-project-config" });
const filename = "maister.yaml";
type Git = (
  args: string[],
  options?: { indexFile?: string; commitDate?: string },
) => Promise<string>;
function stale(): never {
  throw new SupervisorError(
    "CONFLICT",
    "Configuration review no longer matches the checkout",
  );
}

async function fileIdentity(path: string, git: Git): Promise<string | null> {
  try {
    const info = await lstat(join(path, filename));
    if (!info.isFile() || info.nlink !== 1) stale();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  return git(["hash-object", "--no-filters", "--", filename]);
}

// A fixed identity, timestamp, parent and tree reproduce the same commit across crashes.
async function prepareCommit(
  git: Git,
  claim: ProjectConfigCommit,
  root: string,
  mode: string,
) {
  const proposed = await readProjectInput(root, claim.projection);
  const scratch = await mkdtemp(
    join(
      await privateDirectory(root, "config-staging"),
      claim.operationId + "-",
    ),
  );
  try {
    const file = join(scratch, "projection");
    await writeFile(file, proposed, { mode: 0o600, flag: "wx", flush: true });
    const blob = await git(["hash-object", "-w", "--no-filters", "--", file]);
    const indexFile = join(scratch, "index");
    await git(["read-tree", claim.expectedHead], { indexFile });
    await git(
      [
        "update-index",
        "--add",
        "--cacheinfo",
        mode + "," + blob + "," + filename,
      ],
      { indexFile },
    );
    const tree = await git(["write-tree"], { indexFile });
    const commit = await git(
      [
        "-c",
        "user.name=maister",
        "-c",
        "user.email=noreply@maister.local",
        "-c",
        "commit.gpgSign=false",
        "commit-tree",
        tree,
        "-p",
        claim.expectedHead,
        "-m",
        "chore(maister): persist project config",
        "-m",
        "MAIster-Operation: " + claim.operationId,
      ],
      {
        commitDate: new Date(Date.parse(claim.deadline) - 120000).toISOString(),
      },
    );
    if (!GIT_OBJECT_ID.test(commit) || !GIT_OBJECT_ID.test(blob)) stale();
    return { commit, tree, blob };
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

async function publishConfig(
  path: string,
  root: string,
  branch: string,
  claim: ProjectConfigCommit,
  git: Git,
  replay: boolean,
) {
  const base = await git(["ls-tree", claim.expectedHead, "--", filename]);
  const match = /^(100644|100755) blob ([0-9a-f]{40,64})\tmaister\.yaml$/u.exec(
    base,
  );
  if (base && !match) stale();
  const previous = match?.[2] ?? null;
  const mode = match?.[1] ?? "100644";
  const next = await prepareCommit(git, claim, root, mode);
  const head = await git(["rev-parse", "HEAD"]);
  if (head !== claim.expectedHead && (!replay || head !== next.commit)) stale();
  const currentTree = await git(["write-tree"]);
  if (currentTree !== next.tree) {
    const timeout = () =>
      Math.min(30_000, Math.max(1, Date.parse(claim.deadline) - Date.now()));
    if (
      head !== claim.expectedHead ||
      currentTree !== (await git(["rev-parse", head + "^{tree}"])) ||
      claim.indexDigest !== (await managedIndexDigest(path, timeout())) ||
      (await fileIdentity(path, git)) !== previous ||
      (await git([
        "status",
        "--porcelain=v1",
        "--untracked-files=all",
        "--ignore-submodules=none",
      ]))
    )
      stale();
    if (
      (await git(["symbolic-ref", "HEAD"])) !== branch ||
      (await git(["rev-parse", "HEAD"])) !== claim.expectedHead ||
      claim.indexDigest !== (await managedIndexDigest(path, timeout()))
    )
      stale();
    // A two-tree update refuses unrelated changes and leaves other paths alone.
    await recordProjectEffect(root, {
      kind: "config_commit",
      claim,
      commit: next.commit,
    });
    await git(["read-tree", "-u", "-m", claim.expectedHead, next.commit]);
  } else if (!replay) stale();
  if (
    (await fileIdentity(path, git)) !== next.blob ||
    (await git(["write-tree"])) !== next.tree ||
    (await git(["symbolic-ref", "HEAD"])) !== branch
  )
    throw new SupervisorError(
      "PRECONDITION",
      "Configuration publication needs reconciliation",
    );
  if (head !== next.commit)
    await git(["update-ref", branch, next.commit, claim.expectedHead]);
  if (
    (await git(["rev-parse", "HEAD"])) !== next.commit ||
    (await git(["status", "--porcelain=v1", "--untracked-files=all"]))
  )
    throw new SupervisorError(
      "PRECONDITION",
      "Configuration commit could not be verified",
    );
  return {
    commit: next.commit,
    base: claim.expectedHead,
    configRevision: claim.configRevision,
    projectionDigest: claim.projection.sha256,
    indexDigest: await managedIndexDigest(
      path,
      Math.min(30_000, Math.max(1, Date.parse(claim.deadline) - Date.now())),
    ),
  };
}

export async function applyManagedConfig(
  state: HostState,
  claim: ProjectConfigCommand,
): Promise<ProjectReceipt> {
  const root = state.stateDirReal;
  if (!root)
    throw new SupervisorError(
      "PRECONDITION",
      "Durable storage required for configuration",
    );
  const receipts = state.projectOperations;
  const admission = receipts.acceptConfig(claim);
  if (
    admission.kind === "replay" &&
    admission.receipt.phase !== "accepted" &&
    admission.receipt.phase !== "indeterminate"
  )
    return admission.receipt;
  const fields = {
    operationId: claim.operationId,
    projectId: claim.projectId,
    checkoutGeneration: claim.checkoutGeneration,
    fence: claim.fence,
  };
  try {
    const { path, locator, branch } = receipts.requireWriter(claim);
    const locks = await privateDirectory(root, "project-locks");
    const git: Git = async (args, options = {}) => {
      receipts.requireWriter(claim);
      const timeout = Math.min(30000, Date.parse(claim.deadline) - Date.now());
      if (timeout <= 0)
        throw new SupervisorError(
          "PRECONDITION",
          "Configuration operation expired",
        );
      return (
        await executeWorkspaceGitBytes(
          [
            ...gitPolicy,
            "-c",
            "core.autocrlf=false",
            "--no-optional-locks",
            "-C",
            path,
            ...args,
          ],
          { ...options, timeout },
        )
      )
        .toString("utf8")
        .trim();
    };
    return await withSqliteFileLock(
      join(locks, basename(dirname(path))),
      async () => {
        const pending = receipts.lookup(claim);
        if (
          pending &&
          pending.phase !== "accepted" &&
          pending.phase !== "indeterminate"
        )
          return pending;
        if (
          !(await realDirectory(path)) ||
          !(await realDirectory(join(path, ".git"))) ||
          !(await verifyEffectiveSource(path, locator))
        )
          stale();
        if ("projection" in claim) {
          const attributes = await git([
            "check-attr",
            "-z",
            "filter",
            "working-tree-encoding",
            "ident",
            "eol",
            "--",
            filename,
          ]);
          const values = attributes.split("\0").filter((_, i) => i % 3 === 2);
          if (
            values.length !== 4 ||
            values.some((value) => value !== "unspecified" && value !== "unset")
          )
            stale();
        }
        const snapshot = await checkoutSnapshot(
          path,
          git,
          locator,
          branch,
          Math.min(30_000, Math.max(1, Date.parse(claim.deadline) - Date.now())),
        );
        let result;
        if ("projection" in claim) {
          result = await publishConfig(
            path,
            root,
            branch,
            claim,
            git,
            admission.kind === "replay",
          );
        } else {
          if (snapshot.head !== claim.commit || !snapshot.clean) stale();
          await recordProjectEffect(root, { kind: "config_push", claim });
          const observed = await pushConfigHead(
            git,
            locator,
            branch,
            claim.commit,
            claim.expectedRemote,
          );
          result = {
            commit: claim.commit,
            observed,
            decisionId: claim.decisionId,
          };
        }
        receipts.requireWriter(claim);
        const object = await stageProjectResult(
          state,
          Buffer.from(canonicalCommandJson({ ...fields, branch, ...result })),
        );
        log.info(
          {
            ...fields,
            phase: "verified",
            ...("projection" in claim
              ? { configRevision: claim.configRevision }
              : { remoteObservation: "matched" }),
            effect: "projection" in claim ? "commit" : "push",
          },
          "managed configuration verified",
        );
        try {
          return receipts.complete(claim, object);
        } catch (error) {
          await cleanupStagedProjectResult(state, object.objectId);
          throw error;
        }
      },
      Math.max(0, Date.parse(claim.deadline) - Date.now()),
    );
  } catch (error) {
    const current = receipts.lookup(claim);
    if (
      current &&
      current.phase !== "accepted" &&
      current.phase !== "indeterminate"
    )
      return current;
    log.warn(
      { ...fields, code: (error as NodeJS.ErrnoException).code },
      "configuration effect requires verification",
    );
    if (error instanceof SupervisorError && error.code === "CONFLICT")
      return receipts.reject(claim, {
        status: 409,
        code: "CONFLICT",
        reason: "non_run_operation_conflict",
      });
    return receipts.markIndeterminate(claim);
  }
}
