import type {
  ProjectDisposal,
  ProjectReceipt,
} from "../../runtime/execution-host-project-operation";
import type { HostState } from "./host-state";
import { createHash } from "node:crypto";
import { basename, dirname, join } from "node:path";
import { readFile, rename, rm, writeFile } from "node:fs/promises";
import pino from "pino";
import { gitPolicy } from "./managed-project-checkout";
import { checkoutSnapshot } from "./managed-remote";
import { privateDirectory, realDirectory } from "./prepare-owned-workspace";
import { withSqliteFileLock } from "./sqlite-file-lock";
import { executeWorkspaceGit } from "./workspace-source";
import { SupervisorError } from "./types";

const log = pino({ name: "managed-checkout-disposal" });
const rejected = {
  status: 409,
  code: "CONFLICT",
  reason: "non_run_operation_conflict",
} as const;

export async function verifiedDisposalMarker(
  file: string,
  requestDigest: string,
): Promise<boolean> {
  try {
    if ((await readFile(file, "utf8")) !== requestDigest)
      throw new SupervisorError(
        "CONFLICT",
        "Different managed checkout removal marker",
      );
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

/** The host can verify the previous origin observation without using a revoked network grant. */
async function preserved(
  path: string,
  owner: { branch: string; locatorDigest: string },
  claim: ProjectDisposal,
): Promise<boolean> {
  if (
    !(await realDirectory(path)) ||
    !(await realDirectory(join(path, ".git")))
  )
    return false;
  const git = (args: string[]) =>
    executeWorkspaceGit([...gitPolicy, "-C", path, ...args]);
  const origin = await git([
    "config",
    "--local",
    "--get-all",
    "remote.origin.url",
  ]);
  if (createHash("sha256").update(origin).digest("hex") !== owner.locatorDigest)
    return false;
  const current = await checkoutSnapshot(path, git, origin, owner.branch);
  if (!current.clean || current.snapshot !== claim.preservationDigest)
    return false;
  const refs = await git([
    "for-each-ref",
    "--format=%(refname)",
    "refs/heads",
    "refs/tags",
    "refs/stash",
  ]);
  if (
    refs !== owner.branch ||
    (await git([
      "ls-files",
      "--others",
      "--ignored",
      "--exclude-standard",
      "--directory",
      "-z",
    ]))
  )
    return false;
  return (
    (await git(["worktree", "list", "--porcelain"]))
      .split("\n")
      .filter((line) => line.startsWith("worktree ")).length === 1
  );
}

export async function disposeManagedCheckout(
  state: HostState,
  claim: ProjectDisposal,
): Promise<ProjectReceipt> {
  const receipts = state.projectOperations;
  const root = state.stateDirReal;
  if (!root)
    throw new SupervisorError(
      "PRECONDITION",
      "Managed checkout requires durable storage",
    );
  const admission = receipts.acceptDisposal(claim);
  if (
    admission.kind === "replay" &&
    admission.receipt.phase !== "accepted" &&
    admission.receipt.phase !== "indeterminate"
  )
    return admission.receipt;
  const fields = {
    operationId: claim.operationId,
    projectId: claim.projectId,
    generation: claim.checkoutGeneration,
  };
  try {
    const owner = receipts.requireDisposal(claim);
    const path = owner.path;
    const locks = await privateDirectory(root, "project-locks");
    return await withSqliteFileLock(
      join(locks, basename(dirname(path))),
      async () => {
        const current = receipts.lookup(claim);
        if (
          current &&
          current.phase !== "accepted" &&
          current.phase !== "indeterminate"
        )
          return current;
        receipts.requireDisposal(claim);
        const retired = path + ".retiring-" + claim.operationId;
        const marker = retired + ".verified";
        let moved = false;
        try {
          if (!(await realDirectory(dirname(path))))
            return receipts.markIndeterminate(claim);
          moved = !!(await realDirectory(retired));
          const approved = await verifiedDisposalMarker(
            marker,
            claim.requestDigest,
          );
          if (!moved && !approved) {
            // No destructive effect has started. A nonzero Git exit (e.g. no
            // configured origin) or stdout overflow is a failed proof, not an
            // uncertain removal.
            const verified = await preserved(path, owner, claim).catch(
              (error: unknown) => {
                if (
                  error instanceof Error &&
                  "code" in error &&
                  (typeof error.code === "number" ||
                    error.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER")
                )
                  return false;
                throw error;
              },
            );
            if (!verified) return receipts.reject(claim, rejected);
            receipts.requireDisposal(claim);
            await rename(path, retired);
            moved = true;
          }
          if (await realDirectory(path)) return receipts.markIndeterminate(claim);
          if (!approved) {
            if (!(await preserved(retired, owner, claim)))
              return receipts.markIndeterminate(claim);
            await writeFile(marker, claim.requestDigest, {
              mode: 0o600,
              flag: "wx",
              flush: true,
            });
          }
          receipts.requireDisposal(claim);
          if (moved) await rm(retired, { recursive: true });
          if ((await realDirectory(path)) || (await realDirectory(retired)))
            return receipts.markIndeterminate(claim);
          const receipt = receipts.complete(claim, {
            objectId: claim.operationId,
            byteLength: 0,
            sha256: createHash("sha256").digest("hex"),
          });
          await rm(marker, { force: true }).catch(
            (error: NodeJS.ErrnoException) => {
              log.warn(
                { ...fields, code: error.code },
                "managed checkout marker cleanup failed",
              );
            },
          );
          log.info(
            { ...fields, phase: receipt.phase },
            "verified managed checkout removal",
          );
          return receipt;
        } catch (error) {
          log.warn(
            { ...fields, code: (error as NodeJS.ErrnoException).code },
            "managed checkout removal interrupted",
          );
          if (
            !moved &&
            error instanceof SupervisorError &&
            error.code === "CONFLICT"
          )
            return receipts.reject(claim, rejected);
          return receipts.markIndeterminate(claim);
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
      "managed checkout removal interrupted",
    );
    return receipts.markIndeterminate(claim);
  }
}
