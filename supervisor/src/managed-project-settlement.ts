import type {
  ProjectSettlement,
  ProjectReceipt,
} from "../../runtime/execution-host-project-operation";
import type { HostState } from "./host-state";
import { createHash } from "node:crypto";
import { basename, dirname, join } from "node:path";
import { canonicalCommandJson } from "../../runtime/command-json";
import { isAcquisition } from "../../runtime/execution-host-project-operation";
import { readProjectEffect } from "./managed-project-effect";
import {
  gitPolicy,
  stageProjectResult,
  verifyEffectiveSource,
} from "./managed-project-checkout";
import {
  checkoutSnapshot,
  completedRemoteChange,
  observe,
} from "./managed-remote";
import { privateDirectory, realDirectory } from "./prepare-owned-workspace";
import { withSqliteFileLock } from "./sqlite-file-lock";
import {
  executeWorkspaceGit,
  executeWorkspaceGitBytes,
} from "./workspace-source";
import { SupervisorError } from "./types";

/** Verify an existing outcome even after expiry. No checkout, ref or network writes. */
export async function settleProjectOperation(
  state: HostState,
  key: ProjectSettlement,
): Promise<ProjectReceipt> {
  const store = state.projectOperations;
  const prior = store.settleMissing(key);
  if (prior.phase !== "accepted" && prior.phase !== "indeterminate")
    return prior;
  const root = state.stateDirReal;
  if (!root) return prior;
  const effect = await readProjectEffect(root, key);
  if (!effect) return prior;
  const { claim } = effect;
  if (
    effect.kind !== key.purpose ||
    claim.authorityDigest !== key.authorityDigest ||
    claim.projectId !== key.ownerId
  )
    throw new SupervisorError(
      "CONFLICT",
      "Project settlement identity changed",
    );
  const { path, branch, locator } = store.settlementCheckout(claim);
  const locks = await privateDirectory(root, "project-locks");
  return withSqliteFileLock(
    join(locks, basename(dirname(path))),
    async () => {
      const pending = store.lookup(key);
      if (
        pending &&
        pending.phase !== "indeterminate" &&
        pending.phase !== "accepted"
      )
        return pending;
      const git = async (args: string[]) => {
        store.settlementCheckout(claim);
        return executeWorkspaceGit(
          [...gitPolicy, "--no-optional-locks", "-C", path, ...args],
          5000,
        );
      };
      if (
        !(await realDirectory(path)) ||
        !(await realDirectory(join(path, ".git"))) ||
        !(await verifyEffectiveSource(path, locator))
      )
        return prior;
      const current = await checkoutSnapshot(path, git, locator, branch);
      let result;
      if (effect.kind === "config_commit") {
        const request = effect.claim;
        if (
          current.head !== effect.commit ||
          !current.clean ||
          (await git(["rev-parse", "HEAD^"])) !== request.expectedHead ||
          (await git([
            "diff-tree",
            "--no-commit-id",
            "--name-only",
            "-r",
            "HEAD",
          ])) !== "maister.yaml" ||
          (await git(["hash-object", "--no-filters", "--", "maister.yaml"])) !==
            (await git(["rev-parse", "HEAD:maister.yaml"]))
        )
          return prior;
        const blob = await executeWorkspaceGitBytes(
          [
            ...gitPolicy,
            "--no-optional-locks",
            "-C",
            path,
            "cat-file",
            "blob",
            "HEAD:maister.yaml",
          ],
          { timeout: 5000, maxBuffer: 1048576 },
        );
        if (
          blob.length !== request.projection.byteLength ||
          createHash("sha256").update(blob).digest("hex") !==
            request.projection.sha256
        )
          return prior;
        result = {
          branch,
          commit: current.head,
          base: request.expectedHead,
          configRevision: request.configRevision,
          projectionDigest: request.projection.sha256,
          indexDigest: current.indexDigest,
        };
      } else if (effect.kind === "config_push") {
        const request = effect.claim;
        if (
          current.head !== request.commit ||
          (await observe(git, locator, branch)) !== request.commit
        )
          return prior;
        result = {
          branch,
          commit: request.commit,
          observed: request.commit,
          decisionId: request.decisionId,
        };
      } else if (isAcquisition(effect.claim)) {
        const tracking =
          "refs/remotes/origin/" + branch.slice("refs/heads/".length);
        if (
          !current.clean ||
          current.head !== effect.claim.expectedHead ||
          (await git(["rev-parse", "--verify", tracking + "^{commit}"])) !==
            current.head
        )
          return prior;
        result = { head: current.head, branch, observed: current.head };
      } else {
        if (!effect.before) return prior;
        result = await completedRemoteChange(
          git,
          effect.claim,
          effect.before,
          current,
        );
        if (!result) return prior;
      }
      store.settlementCheckout(claim);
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
      return store.complete(claim, object);
    },
    5000,
  );
}
