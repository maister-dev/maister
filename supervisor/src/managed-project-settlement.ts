import type {
  ProjectSettlement,
  ProjectReceipt,
} from "../../runtime/execution-host-project-operation";
import type { HostState } from "./host-state";
import { createHash } from "node:crypto";
import { rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { canonicalCommandJson } from "../../runtime/command-json";
import { isAcquisition } from "../../runtime/execution-host-project-operation";
import { verifiedDisposalMarker } from "./managed-checkout-disposal";
import { readProjectEffect } from "./managed-project-effect";
import {
  cleanupStagedProjectResult,
  gitPolicy,
  stageProjectResult,
  verifyEffectiveSource,
} from "./managed-project-checkout";
import {
  checkoutSnapshot,
  completedRemoteChange,
  observe,
  remoteAddress,
} from "./managed-remote";
import { privateDirectory, realDirectory } from "./prepare-owned-workspace";
import { withSqliteFileLock } from "./sqlite-file-lock";
import {
  executeWorkspaceGit,
  executeWorkspaceGitBytes,
} from "./workspace-source";
import { SupervisorError } from "./types";

const effectUnconfirmed = {
  status: 503,
  code: "EXECUTOR_UNAVAILABLE",
  reason: "effect_unconfirmed",
} as const;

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
  const locks = await privateDirectory(root, "project-locks");
  let effect = await readProjectEffect(root, key);
  if (!effect) {
    if (key.purpose === "checkout_disposal") {
      const info = store.settlementInfo(key);
      if (!info?.checkoutPath) return prior;
      return withSqliteFileLock(
        join(locks, basename(dirname(info.checkoutPath))),
        async () => {
          const pending = store.lookup(key);
          if (
            pending &&
            pending.phase !== "accepted" &&
            pending.phase !== "indeterminate"
          )
            return pending;
          const currentInfo = store.settlementInfo(key);
          if (!currentInfo?.checkoutPath) return prior;
          const path = currentInfo.checkoutPath;
          if (!(await realDirectory(dirname(path)))) return prior;
          const retired = path + ".retiring-" + key.operationId;
          const marker = retired + ".verified";
          const approved = await verifiedDisposalMarker(
            marker,
            key.requestDigest,
          );
          const hasPath = Boolean(await realDirectory(path));
          const hasRetired = Boolean(await realDirectory(retired));
          if (approved && !hasPath && !hasRetired) {
            const receipt = store.complete(key, {
              objectId: key.operationId,
              byteLength: 0,
              sha256: createHash("sha256").digest("hex"),
            });
            await rm(marker, { force: true }).catch(() => undefined);
            return receipt;
          }
          if (currentInfo.expired && hasPath && !hasRetired && !approved) {
            return store.reject(key, effectUnconfirmed);
          }
          return prior;
        },
        5000,
      );
    }
    if (
      key.purpose !== "remote_mutation" &&
      key.purpose !== "config_commit" &&
      key.purpose !== "config_push"
    )
      return prior;
    const info = store.settlementInfo(key);
    if (!info?.expired) return prior;
    const settleWithoutEffect = async (): Promise<ProjectReceipt> => {
      const pending = store.lookup(key);
      if (
        pending &&
        pending.phase !== "accepted" &&
        pending.phase !== "indeterminate"
      )
        return pending;
      const lateEffect = await readProjectEffect(root, key);
      if (lateEffect) return prior;
      if (!store.settlementInfo(key)?.expired) return prior;
      return store.reject(key, effectUnconfirmed);
    };
    if (info.checkoutPath) {
      return withSqliteFileLock(
        join(locks, basename(dirname(info.checkoutPath))),
        settleWithoutEffect,
        5000,
      );
    }
    return settleWithoutEffect();
  }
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
      const expired = store.settlementInfo(key)?.expired ?? false;
      const git = async (args: string[]) => {
        store.settlementCheckout(claim);
        return executeWorkspaceGit(
          [...gitPolicy, "--no-optional-locks", "-C", path, ...args],
          5000,
        );
      };
      const hasCheckout =
        (await realDirectory(path)) && (await realDirectory(join(path, ".git")));
      if (!hasCheckout) {
        if (expired && effect.kind === "remote_mutation" && isAcquisition(effect.claim))
          return store.reject(key, effectUnconfirmed);
        return prior;
      }
      if (!(await verifyEffectiveSource(path, locator))) return prior;
      if (effect.kind === "remote_mutation" && isAcquisition(effect.claim)) {
        const hasBranch = Boolean(
          await git(["for-each-ref", "--format=%(objectname)", branch]),
        );
        if (!hasBranch) {
          if (expired) return store.reject(key, effectUnconfirmed);
          return prior;
        }
      }
      const current = await checkoutSnapshot(path, git, locator, branch, 5000);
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
        ) {
          if (
            expired &&
            current.head === request.expectedHead &&
            current.clean &&
            current.indexDigest === request.indexDigest
          )
            return store.reject(key, effectUnconfirmed);
          return prior;
        }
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
        const observed = await observe(git, locator, branch).catch(() => undefined);
        if (current.head !== request.commit || observed !== request.commit) {
          if (expired && observed === request.expectedRemote)
            return store.reject(key, effectUnconfirmed);
          return prior;
        }
        result = {
          branch,
          commit: request.commit,
          observed: request.commit,
          decisionId: request.decisionId,
        };
      } else if (isAcquisition(effect.claim)) {
        const tracking =
          "refs/remotes/origin/" + branch.slice("refs/heads/".length);
        const trackingHead = await git([
          "for-each-ref",
          "--format=%(objectname)",
          tracking,
        ]);
        if (
          !current.clean ||
          trackingHead !== effect.claim.expectedHead ||
          (effect.claim.fence === 1 && current.head !== effect.claim.expectedHead)
        ) {
          if (expired && trackingHead !== effect.claim.expectedHead && current.clean)
            return store.reject(key, effectUnconfirmed);
          return prior;
        }
        result = {
          head: current.head,
          branch,
          observed: effect.claim.expectedHead,
        };
      } else {
        if (!effect.before) return prior;
        result = await completedRemoteChange(
          git,
          effect.claim,
          effect.before,
          current,
        );
        if (!result) {
          if (expired && current.snapshot === effect.before.snapshot) {
            if (effect.claim.action === "push") {
              const observed = await observe(
                git,
                await remoteAddress(git, effect.claim.remoteId),
                effect.claim.branch,
              ).catch(() => undefined);
              if (observed === effect.claim.expectedHead)
                return store.reject(key, effectUnconfirmed);
            } else {
              return store.reject(key, effectUnconfirmed);
            }
          }
          return prior;
        }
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
      try {
        return store.complete(claim, object);
      } catch (error) {
        await cleanupStagedProjectResult(state, object.objectId);
        throw error;
      }
    },
    5000,
  );
}
