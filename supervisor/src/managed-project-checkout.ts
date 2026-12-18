import type {
  ProjectMutation,
  ProjectReceipt,
  ProjectObject,
} from "../../runtime/execution-host-project-operation";
import type { HostState } from "./host-state";

import { createHash, randomUUID } from "node:crypto";
import { mkdir, readdir, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";

import pino from "pino";

import { approvedGitLocator } from "../../runtime/execution-host-project-binding";
import { canonicalCommandJson } from "../../runtime/command-json";
import { privateDirectory, realDirectory } from "./prepare-owned-workspace";
import { executeWorkspaceGit } from "./workspace-source";
import { withSqliteFileLock } from "./sqlite-file-lock";
import { isAcquisition } from "../../runtime/execution-host-project-operation";
import { recordProjectEffect } from "./managed-project-effect";
import { gitPolicy, runRemoteChange } from "./managed-remote";
import { SupervisorError } from "./types";

const log = pino({ name: "managed-project-checkout" });
export { gitPolicy };

export async function cleanupStagedProjectResult(
  state: HostState,
  objectId: string,
): Promise<void> {
  if (!state.stateDirReal) return;
  const spool = await privateDirectory(state.stateDirReal, "project-results").catch(
    () => null,
  );
  if (!spool) return;
  await rm(join(spool, objectId), { force: true }).catch(() => undefined);
}

export async function stageProjectResult(
  state: HostState,
  bytes: Buffer,
): Promise<ProjectObject> {
  if (!state.stateDirReal || bytes.length > 8_388_608)
    throw new SupervisorError(
      "PRECONDITION",
      "Project result cannot be staged",
    );
  const objectId = randomUUID();
  const spool = await privateDirectory(state.stateDirReal, "project-results");
  await writeFile(join(spool, objectId), bytes, {
    mode: 0o600,
    flag: "wx",
    flush: true,
  });
  return {
    objectId,
    sha256: createHash("sha256").update(bytes).digest("hex"),
    byteLength: bytes.length,
  };
}

async function prepareDirectory(
  root: string,
  path: string,
  branch: string,
): Promise<void> {
  const parent = await privateDirectory(
    await privateDirectory(root, "managed-projects"),
    basename(dirname(path)),
  );
  if (join(parent, basename(path)) !== path)
    throw new SupervisorError(
      "PRECONDITION",
      "Checkout path outside host storage",
    );
  if (!(await realDirectory(path))) {
    await mkdir(path, { mode: 0o700 });
  }
  if (
    !(await realDirectory(join(path, ".git"))) &&
    !(await readdir(path)).length
  ) {
    await executeWorkspaceGit([
      ...gitPolicy,
      "-C",
      path,
      "init",
      "--template=",
      "-q",
      "-b",
      branch.slice("refs/heads/".length),
    ]);
  }
  if (!(await realDirectory(join(path, ".git"))))
    throw new SupervisorError(
      "PRECONDITION",
      "Managed repository is unavailable",
    );
}

export async function verifyEffectiveSource(
  path: string,
  locator: string,
): Promise<boolean> {
  if (approvedGitLocator(locator) !== locator) return false;
  const effective = await executeWorkspaceGit([
    ...gitPolicy,
    "-C",
    path,
    "ls-remote",
    "--get-url",
    "--",
    locator,
  ]);
  return effective === locator;
}

/** An interrupted writer can resume only under its original physical claim. */
export async function acquireManagedCheckout(
  state: HostState,
  claim: ProjectMutation,
): Promise<ProjectReceipt> {
  const receipts = state.projectOperations;
  const admission = receipts.acceptFetch(claim);
  if (
    admission.kind === "replay" &&
    admission.receipt.phase !== "accepted" &&
    admission.receipt.phase !== "indeterminate"
  )
    return admission.receipt;
  const { locator, path } =
    admission.kind === "execute"
      ? admission.checkout
      : receipts.requireWriter(claim);
  const fields = {
    operationId: claim.operationId,
    projectId: claim.projectId,
    purpose: "remote_mutation",
    generation: claim.checkoutGeneration,
  };
  log.info({ ...fields, phase: "accepted" }, "managed checkout accepted");
  const root = state.stateDirReal;
  if (!root)
    throw new SupervisorError(
      "PRECONDITION",
      "Managed checkout requires durable storage",
    );
  try {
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
        receipts.requireWriter(claim);
        if (isAcquisition(claim)) {
          await recordProjectEffect(root, {
            kind: "remote_mutation",
            claim,
            before: null,
          });
          await prepareDirectory(root, path, claim.branch);
        } else if (
          !(await realDirectory(path)) ||
          !(await realDirectory(join(path, ".git")))
        )
          throw new SupervisorError(
            "CONFLICT",
            "Managed checkout is unavailable",
          );
        if (!(await verifyEffectiveSource(path, locator))) {
          log.warn(
            { ...fields, reason: "source_locator_unapproved" },
            "managed checkout destination refused",
          );
          return receipts.reject(claim, {
            status: 422,
            code: "CONFIG",
            reason: "source_locator_unapproved",
          });
        }
        const git = async (args: string[]): Promise<string> => {
          receipts.requireWriter(claim);
          const remaining = Date.parse(claim.deadline) - Date.now();
          if (remaining <= 0)
            throw new SupervisorError(
              "PRECONDITION",
              "Project acquisition deadline elapsed",
            );
          return executeWorkspaceGit(
            [...gitPolicy, "-C", path, ...args],
            Math.min(remaining, 30_000),
          );
        };
        if (!isAcquisition(claim)) {
          const result = await runRemoteChange(root, path, git, locator, claim);
          receipts.requireWriter(claim);
          const object = await stageProjectResult(
            state,
            Buffer.from(
              canonicalCommandJson({
                ...result,
                operationId: claim.operationId,
                projectId: claim.projectId,
                checkoutGeneration: claim.checkoutGeneration,
                fence: claim.fence,
              }),
            ),
          );
          log.info(
            { ...fields, action: claim.action, verified: true },
            "managed remote readback",
          );
          const {
            branch,
            grantRevision,
            sourceRevision,
            checkoutGeneration,
            fence,
          } = claim;
          const preserved =
            claim.action === "inspect" &&
            claim.remoteId === "origin" &&
            result.clean &&
            result.observed === result.head;
          try {
            return receipts.complete(
              claim,
              object,
              preserved
                ? {
                    branch,
                    grantRevision,
                    sourceRevision,
                    checkoutGeneration,
                    fence,
                    snapshot: result.snapshot,
                  }
                : undefined,
            );
          } catch (error) {
            await cleanupStagedProjectResult(state, object.objectId);
            throw error;
          }
        }
        const branch = claim.branch.slice("refs/heads/".length);
        const tracking = "refs/remotes/origin/" + branch;
        const remotes = await git(["remote"]);
        if (!remotes) await git(["remote", "add", "origin", locator]);
        if (
          (await git([
            "config",
            "--local",
            "--get-all",
            "remote.origin.url",
          ])) !== locator ||
          (await git(["remote", "get-url", "--all", "origin"])) !== locator ||
          (await git(["remote", "get-url", "--push", "--all", "origin"])) !==
            locator
        ) {
          return receipts.reject(claim, {
            status: 422,
            code: "CONFIG",
            reason: "source_locator_unapproved",
          });
        }
        if ((await git(["symbolic-ref", "HEAD"])) !== claim.branch)
          return receipts.reject(claim, {
            status: 409,
            code: "CONFLICT",
            reason: "non_run_operation_conflict",
          });
        const existing = await git([
          "for-each-ref",
          "--format=%(objectname)",
          claim.branch,
        ]);
        const recovered =
          admission.kind === "replay" &&
          (await git(["for-each-ref", "--format=%(objectname)", tracking])) ===
            claim.expectedHead;
        if (!recovered)
          await git([
            "fetch",
            "--no-tags",
            "--no-recurse-submodules",
            "--no-write-fetch-head",
            "--depth=1",
            "--",
            locator,
            claim.branch + ":" + tracking,
          ]);
        const observed = await git([
          "rev-parse",
          "--verify",
          tracking + "^{commit}",
        ]);
        if (observed !== claim.expectedHead)
          return receipts.reject(claim, {
            status: 409,
            code: "CONFLICT",
            reason: "non_run_operation_conflict",
          });
        if (!existing)
          await git([
            "checkout",
            "--no-recurse-submodules",
            "-b",
            branch,
            observed,
            "--",
          ]);
        const head = await git(["rev-parse", "--verify", "HEAD^{commit}"]);
        const dirty = await git([
          "status",
          "--porcelain=v1",
          "--untracked-files=all",
          "--ignore-submodules=none",
        ]);
        if (dirty || (claim.fence === 1 && head !== observed))
          throw new SupervisorError(
            "PRECONDITION",
            "Managed checkout state could not be verified",
          );
        const object = await stageProjectResult(
          state,
          Buffer.from(
            canonicalCommandJson({
              operationId: claim.operationId,
              projectId: claim.projectId,
              checkoutGeneration: claim.checkoutGeneration,
              fence: claim.fence,
              branch: claim.branch,
              observed,
              head,
            }),
          ),
        );
        let receipt: ProjectReceipt;
        try {
          receipt = receipts.complete(claim, object);
        } catch (error) {
          await cleanupStagedProjectResult(state, object.objectId);
          throw error;
        }
        log.info(
          { ...fields, phase: receipt.phase },
          "managed checkout acquired",
        );
        return receipt;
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
    if (error instanceof SupervisorError && error.code === "CONFLICT")
      return receipts.reject(claim, {
        status: 409,
        code: "CONFLICT",
        reason: "non_run_operation_conflict",
      });
    log.warn(
      {
        ...fields,
        phase: "indeterminate",
        reason:
          error instanceof SupervisorError ? error.code : "effect_unconfirmed",
      },
      "checkout requires reconciliation on the original store",
    );
    return receipts.markIndeterminate(claim);
  }
}
