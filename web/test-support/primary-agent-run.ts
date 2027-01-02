import type { Pool } from "pg";
import type { AgentActivitySnapshot } from "@/lib/agents/activity-types";
import type { ProjectAgentProfileSnapshot } from "@/lib/agents/project-instance-profile";
import type { AgentTaskRunResultContract } from "@/lib/run-results/types";
import type { DeliveryPolicy } from "@/lib/runs/delivery-policy";
import type {
  TaskLaunchInputV2Snapshot,
  TaskLaunchReturnContext,
} from "@/lib/tasks/launch-types";

import { createHash, randomUUID } from "node:crypto";

import { canonicalCommandJson } from "../../runtime/command-json";

import {
  bindQueuedPrimaryAgentRun,
  seedBoundPrimaryAgentRun,
  seedQueuedTaskIntent,
  withTaskLaunchTransaction,
} from "./primary-task-launch";

import { legacyPromotionModeFromStrategy } from "@/lib/runs/delivery-policy";

export type HistoricalWorkspace = Readonly<{
  repoPath: string;
  worktreePath: string;
  baseCommit: string;
  branch?: string;
}>;

export type PrimaryAgentAttempt = Readonly<{
  activitySnapshot?: AgentActivitySnapshot;
  projectId: string;
  slug: string;
  taskId: string;
  taskNumber: number;
  targetRevision: number;
  linkId: string;
  agentId: string;
  runnerId: string;
  userId: string;
  workspace: "worktree" | "repo_read" | "none";
  deliveryPolicySnapshot: DeliveryPolicy;
  contract: AgentTaskRunResultContract;
  contractSha256: string;
  runId?: string;
  originalWorkspace?: HistoricalWorkspace;
  projectAgentProfile?: ProjectAgentProfileSnapshot;
  correction?: {
    predecessorRunId: string;
    resultSha256: string;
    branchContinuation?: TaskLaunchReturnContext["branchContinuation"];
    feedbackReferences?: TaskLaunchReturnContext["feedbackReferences"];
    formattedFeedback?: string;
    inspectQueued: (intentId: string) => Promise<void>;
  };
}>;

/** Bind a real launch intent before exposing the primary Run to either test lane. */
export async function insertBoundPrimaryAgentRun(
  pool: Pool,
  args: PrimaryAgentAttempt & {
    status: "Running" | "Review" | "Done" | "Failed";
  },
): Promise<string> {
  const runId = args.runId ?? randomUUID();
  const intentId = randomUUID();
  const baseCommit = args.originalWorkspace?.baseCommit ?? "a".repeat(40);
  const activity = args.activitySnapshot ?? {
    version: 1,
    agentId: args.agentId,
    definitionSha256: "b".repeat(64),
    packageInstallId: "pkg-1",
    packageName: args.agentId.split(":")[0],
    versionLabel: "v1.0.0",
  };
  const digest = createHash("sha256").update(runId).digest("hex");
  const correction = args.correction;
  const attempt = correction ? 2 : 1;
  const witness = {
    version: 1,
    role: "primary",
    targetKind: "agent",
    flowId: null,
    attachmentId: args.linkId,
    targetRevision: args.targetRevision,
    inputRevision: 1,
    attachmentDigest: digest,
    resultContractSha256: args.contractSha256,
    predecessorRunId: correction?.predecessorRunId ?? null,
    predecessorHandoff: correction && {
      version: 1,
      kind: "return_for_corrections",
      predecessorRunId: correction.predecessorRunId,
      hitlRequestId: null,
      acceptedAnswerId: null,
      verifiedSeedSha:
        correction.branchContinuation?.preparation.commitSha ?? null,
      preservedSnapshotRef: null,
      reopenedCompletedTask: true,
    },
  };
  const effectiveBaseCommit = args.workspace === "none" ? null : baseCommit;
  const settingsSnapshot = {
    version: 2,
    kind: "agent",
    flowId: null,
    flowRefId: null,
    flowRevisionId: null,
    packageInstallId: activity.packageInstallId,
    agentId: args.agentId,
    definitionSha256: activity.definitionSha256,
    workspace: args.workspace,
    baseBranch: "main",
    baseCommit: effectiveBaseCommit,
    targetBranch: "main",
    promotionMode: legacyPromotionModeFromStrategy(
      args.deliveryPolicySnapshot.strategy,
    ),
    capabilityResolutionDigest: digest,
    resolvedCapabilitySet: null,
    taskSettingsDigest: digest,
    resolutionToken: digest,
    sessions: [
      {
        sessionName: "default",
        runnerId: args.runnerId,
        runnerSnapshot: {
          id: args.runnerId,
          adapter: "claude",
          capabilityAgent: "claude",
          model: "sonnet",
        },
        runnerConfigDigest: digest,
      },
    ],
    autoPromote: false,
    executionPolicy: { preset: "supervised" },
    deliveryPolicy: args.deliveryPolicySnapshot,
    returnContext: correction && {
      version: 1,
      predecessorRunId: correction.predecessorRunId,
      seedKind: correction.branchContinuation
        ? "verified_head"
        : "retained_result",
      verifiedSeedSha:
        correction.branchContinuation?.preparation.commitSha ?? null,
      preservedSnapshotRef: null,
      priorResultRevision: 1,
      priorResultSha256: correction.resultSha256,
      feedbackReferences: correction.feedbackReferences ?? [],
      formattedFeedback: correction.formattedFeedback ?? "",
      branchContinuation: correction.branchContinuation,
      instructions: "Cover the missing case",
      previewDigest: digest,
      reopenedCompletedTask: true,
    },
  };
  const {
    rows: [taskMeta],
  } = await pool.query<{
    title: string;
    prompt: string;
    revision: number;
  }>(
    "SELECT title, prompt, revision FROM tasks WHERE id = $1 AND project_id = $2",
    [args.taskId, args.projectId],
  );

  if (!taskMeta) throw new Error("Primary attempt requires an existing task");

  const inputSnapshot: TaskLaunchInputV2Snapshot = {
    version: 2,
    projectId: args.projectId,
    taskId: args.taskId,
    number: args.taskNumber,
    title: taskMeta.title,
    prompt: taskMeta.prompt,
    statementRevision: null,
    sourceVersion: null,
    target: "main",
    deliveryTarget: "main",
    clarifications: [],
  };
  const inputDigest = createHash("sha256")
    .update(canonicalCommandJson(inputSnapshot))
    .digest("hex");
  const prepIdentity = {
    version: 2,
    kind: "agent",
    runId,
    taskAttemptNumber: attempt,
    workspace: args.workspace,
    branch:
      args.workspace === "worktree"
        ? (args.originalWorkspace?.branch ?? `maister/${runId}`)
        : null,
    parentRepoPath:
      args.workspace === "none"
        ? null
        : (args.originalWorkspace?.repoPath ?? `/tmp/${args.slug}`),
    worktreePath:
      args.originalWorkspace?.worktreePath ?? `/tmp/${args.slug}/${runId}`,
    runtimePath: `/tmp/${args.slug}/rt-${runId}`,
    resourceId: digest,
    incarnationId: randomUUID(),
    baseCommit: effectiveBaseCommit,
    inputDigest,
    settingsDigest: digest,
  };

  const fixture = {
    intentId,
    userId: args.userId,
    requestKey: `rk-${runId}`,
    taskRevision: taskMeta.revision,
    digest,
    inputDigest,
    inputSnapshot,
    settingsSnapshot,
    witness,
    preparationIdentity: prepIdentity,
    activitySnapshot: args.activitySnapshot,
    packageName: activity.packageName ?? args.agentId.split(":")[0],
    contract: args.contract,
    deliveryPolicySnapshot: args.deliveryPolicySnapshot,
    projectAgentProfile: args.projectAgentProfile,
  };

  if (correction) {
    await withTaskLaunchTransaction(pool, (client) => seedQueuedTaskIntent(client, fixture));
    await correction.inspectQueued(intentId);
  }
  await withTaskLaunchTransaction(pool, async (client) => {
    if (correction) await bindQueuedPrimaryAgentRun(client, fixture);
    else await seedBoundPrimaryAgentRun(client, fixture);
    await client.query(
      `UPDATE runs SET status = $2,
          review_entered_at = CASE WHEN $2 = 'Review' THEN now() END,
          ended_at = CASE WHEN $2 IN ('Done', 'Failed') THEN now() END
        WHERE id = $1`,
      [runId, args.status],
    );
  });

  return runId;
}
