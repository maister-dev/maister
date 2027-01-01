import "server-only";

import type { Db } from "@/lib/execution-host/db";
import type {
  DeliveryObligation,
  StoredDeliveryPolicy,
} from "@/lib/runs/delivery-policy";
import type { BranchContinuationWitnessV1 } from "@/lib/workbench-git/branch-continuation";

import { and, desc, eq } from "drizzle-orm";
import pino from "pino";

import { projects, runPublications, runs, workspaces } from "@/lib/db/schema";
import { isMaisterError, MaisterError } from "@/lib/errors";
import { transportForExecutionHost } from "@/lib/execution-host/default-transport";
import { findActiveLocalHost, getHostById } from "@/lib/execution-host/hosts";
import {
  readAddressedWorkspacePublicationTarget,
  resolveAddressedWorkspaceRevision,
} from "@/lib/execution-host/workspace-preparation";
import { captureBranchContinuationWitness } from "./launch-continuation";

const log = pino({
  name: "task-return-for-corrections",
  level: process.env.LOG_LEVEL ?? "info",
});

export type ContinuationPolicy = StoredDeliveryPolicy & {
  targetBranch: string;
};

export type ReturnExistingBranchOption = Readonly<{
  eligible: boolean;
  remote: string;
  remoteBranch: string;
  prNumber: number | null;
  prUrl: string | null;
  baseBranch: string | null;
  priorHeadSha: string | null;
  unavailableReason: string | null;
}>;

// Only a verified continuation pins a destination. Fresh corrections resolve
// the current task, attachment and project layers at preview and acceptance.
export function continuationDelivery(policy: ContinuationPolicy | undefined) {
  return policy
    ? { targetBranch: policy.targetBranch, deliveryPolicy: policy }
    : {};
}

export async function observeRemoteBranchContinuationHeads(
  db: Db,
  args: {
    project: typeof projects.$inferSelect;
    workspace: typeof workspaces.$inferSelect;
    publishedBranch: string;
    targetBranch: string;
  },
): Promise<{
  observedRemoteHead?: string;
  expectedTargetCommit?: string;
}> {
  const { project, workspace, publishedBranch, targetBranch } = args;

  if (
    project.sourceKind !== "remote" &&
    workspace.ownershipKind !== "host_owned"
  ) {
    return {};
  }

  let observedRemoteHead: string | undefined;
  let expectedTargetCommit: string | undefined;

  if (
    workspace.ownershipKind === "host_owned" &&
    !workspace.removedAt &&
    workspace.executionWorkspaceId
  ) {
    try {
      const targetObs = await readAddressedWorkspacePublicationTarget(
        db,
        workspace,
        {
          remoteId: project.id,
          targetRef: `refs/heads/${publishedBranch}`,
        },
      );

      if (targetObs.priorTarget) {
        observedRemoteHead = targetObs.priorTarget;
      }
    } catch (error) {
      log.debug(
        {
          projectId: project.id,
          workspaceId: workspace.id,
          code: isMaisterError(error) ? error.code : "workspace_probe_failed",
        },
        "addressed workspace publication target probe fell back to host ref resolution",
      );
    }
  }

  const hostId = workspace.executionHostId ?? project.defaultExecutionHostId;
  const host = hostId
    ? await getHostById(db, hostId)
    : await findActiveLocalHost(db);

  if (host) {
    const transport = transportForExecutionHost(host);

    if (!observedRemoteHead) {
      try {
        const remoteObs = await resolveAddressedWorkspaceRevision(
          project.id,
          publishedBranch,
          undefined,
          transport,
        );

        observedRemoteHead = remoteObs.commit;
      } catch (error) {
        log.warn(
          {
            projectId: project.id,
            hostId: host.id,
            code: isMaisterError(error)
              ? error.code
              : "remote_head_unavailable",
          },
          "existing-branch published head unavailable",
        );
      }
    }

    try {
      const targetObs = await resolveAddressedWorkspaceRevision(
        project.id,
        targetBranch,
        undefined,
        transport,
      );

      expectedTargetCommit = targetObs.commit;
    } catch (error) {
      log.warn(
        {
          projectId: project.id,
          hostId: host.id,
          code: isMaisterError(error) ? error.code : "target_unavailable",
        },
        "existing-branch integration target unavailable",
      );
    }
  }

  return {
    ...(observedRemoteHead ? { observedRemoteHead } : {}),
    ...(expectedTargetCommit ? { expectedTargetCommit } : {}),
  };
}

export async function resolveReturnBranchContinuation(
  db: Db,
  args: {
    project: typeof projects.$inferSelect;
    run: typeof runs.$inferSelect;
    workspace: typeof workspaces.$inferSelect | undefined;
    obligation: DeliveryObligation;
    priorTarget: string;
    continueExistingBranch: boolean | undefined;
  },
): Promise<{
  branchContinuation: BranchContinuationWitnessV1 | null;
  existingBranchOption: ReturnExistingBranchOption | null;
}> {
  const {
    project,
    run,
    workspace,
    obligation,
    priorTarget,
    continueExistingBranch,
  } = args;

  if (obligation !== "code_delivery" || !workspace) {
    return { branchContinuation: null, existingBranchOption: null };
  }

  const [latestPub] = await db
    .select({
      remoteName: runPublications.remoteName,
      headRef: runPublications.headRef,
      baseRef: runPublications.baseRef,
      prNumber: runPublications.prNumber,
      prUrl: runPublications.prUrl,
    })
    .from(runPublications)
    .where(
      and(
        eq(runPublications.runId, run.id),
        eq(runPublications.phase, "observed"),
      ),
    )
    .orderBy(desc(runPublications.generation))
    .limit(1);

  const publishedRemote =
    latestPub?.remoteName ?? workspace.publishedRemote ?? null;
  const publishedBranch =
    latestPub?.headRef.replace(/^refs\/heads\//, "") ??
    workspace.publishedBranch ??
    null;
  const hasPublishedBranch = Boolean(
    publishedRemote && publishedBranch && (latestPub || workspace.publishedAt),
  );

  if (!hasPublishedBranch || !publishedRemote || !publishedBranch) {
    return { branchContinuation: null, existingBranchOption: null };
  }

  // Review may have opened the PR against a different target from launch.
  // Probe and continue the recorded publication against that exact base.
  const targetBranch =
    latestPub?.baseRef.replace(/^refs\/heads\//, "") ??
    workspace.targetBranch ??
    priorTarget;
  const hostObs = await observeRemoteBranchContinuationHeads(db, {
    project,
    workspace,
    publishedBranch,
    targetBranch,
  });

  if (continueExistingBranch === true) {
    const branchContinuation = await captureBranchContinuationWitness(db, {
      projectId: project.id,
      predecessorRunId: run.id,
      localBranch: `maister/return-preview-${run.id.slice(0, 8)}`,
      localDetached: false,
      logicalRunId: run.id,
      targetBranch,
      ...hostObs,
    });

    return {
      branchContinuation,
      existingBranchOption: {
        eligible: true,
        remote: branchContinuation.published.remote,
        remoteBranch: branchContinuation.published.branch,
        prNumber: branchContinuation.predecessor.pr?.number ?? null,
        prUrl: branchContinuation.predecessor.pr?.url ?? null,
        baseBranch:
          branchContinuation.predecessor.pr?.baseBranch ??
          branchContinuation.target.branch,
        priorHeadSha: branchContinuation.preparation.commitSha,
        unavailableReason: null,
      },
    };
  }

  try {
    const probe = await captureBranchContinuationWitness(db, {
      projectId: project.id,
      predecessorRunId: run.id,
      localBranch: `maister/return-preview-${run.id.slice(0, 8)}`,
      localDetached: false,
      logicalRunId: run.id,
      targetBranch,
      ...hostObs,
    });

    return {
      branchContinuation: null,
      existingBranchOption: {
        eligible: true,
        remote: probe.published.remote,
        remoteBranch: probe.published.branch,
        prNumber: probe.predecessor.pr?.number ?? null,
        prUrl: probe.predecessor.pr?.url ?? null,
        baseBranch: probe.predecessor.pr?.baseBranch ?? probe.target.branch,
        priorHeadSha: probe.preparation.commitSha,
        unavailableReason: null,
      },
    };
  } catch (error) {
    const reason =
      isMaisterError(error) && typeof error.details?.reason === "string"
        ? error.details.reason
        : "existing_branch_unavailable";

    return {
      branchContinuation: null,
      existingBranchOption: {
        eligible: false,
        remote: publishedRemote,
        remoteBranch: publishedBranch,
        prNumber: latestPub?.prNumber ?? workspace.prNumber ?? null,
        prUrl: latestPub?.prUrl ?? workspace.prUrl ?? null,
        baseBranch: targetBranch,
        priorHeadSha: null,
        unavailableReason: reason,
      },
    };
  }
}

export async function verifySubmittedBranchContinuation(
  db: Db,
  args: {
    project: typeof projects.$inferSelect;
    predecessorRunId: string;
    workspace: typeof workspaces.$inferSelect;
    expectedContinuation: BranchContinuationWitnessV1;
    expectedSeedSha: string | null;
  },
): Promise<void> {
  const {
    project,
    predecessorRunId,
    workspace,
    expectedContinuation,
    expectedSeedSha,
  } = args;
  const hostObs = await observeRemoteBranchContinuationHeads(db, {
    project,
    workspace,
    publishedBranch: expectedContinuation.published.branch,
    targetBranch: expectedContinuation.target.branch,
  });
  let currentContinuation: BranchContinuationWitnessV1;

  try {
    currentContinuation = await captureBranchContinuationWitness(db, {
      projectId: project.id,
      predecessorRunId,
      localBranch: `maister/return-preview-${predecessorRunId.slice(0, 8)}`,
      localDetached: false,
      logicalRunId: predecessorRunId,
      targetBranch: expectedContinuation.target.branch,
      ...hostObs,
    });
  } catch (cause) {
    throw new MaisterError(
      "CONFLICT",
      "Published branch continuation changed during handoff. Review it again.",
      { cause, details: { reason: "return_preview_changed" } },
    );
  }

  if (
    currentContinuation.witnessDigest !== expectedContinuation.witnessDigest ||
    currentContinuation.preparation.commitSha !== expectedSeedSha
  ) {
    throw new MaisterError(
      "CONFLICT",
      "Published branch continuation changed during handoff. Review it again.",
      { details: { reason: "return_preview_changed" } },
    );
  }
}
