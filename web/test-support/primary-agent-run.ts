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

  const client = await pool.connect();

  try {
    await client.query("BEGIN");
    await client.query(
      `SELECT set_config('maister.task_launch_writer', 'v3', true)`,
    );
    await client.query(
      `SELECT set_config('maister.direct_task_assignment_writer', 'v1', true)`,
    );
    await client.query(
      `INSERT INTO "task_launch_intents" (
         "id", "schema_version", "project_id", "task_id", "task_revision", "input_revision",
         "principal_kind", "principal_id", "actor_user_id", "launch_source", "operation",
         "request_key", "payload_digest", "input_digest", "settings_digest",
         "input_snapshot", "settings_snapshot", "basis", "execution_witness",
         "reservation_lane", "state", "due_at", "agent_link_id"
       ) VALUES (
         $1, 1, $2, $3, $11, 1,
         'session_user', $4, $4, 'web', 'launch',
         $5, $6, $12, $6,
         $7::jsonb, $8::jsonb, $9::jsonb, $10::jsonb,
         'ordinary', 'queued', clock_timestamp(), $13
       )`,
      [
        intentId,
        args.projectId,
        args.taskId,
        args.userId,
        `rk-${runId}`,
        digest,
        JSON.stringify(inputSnapshot),
        JSON.stringify(settingsSnapshot),
        JSON.stringify({ kind: "manual", userId: args.userId }),
        JSON.stringify(witness),
        taskMeta.revision,
        inputDigest,
        args.linkId,
      ],
    );
    if (correction) {
      await client.query("COMMIT");
      await correction.inspectQueued(intentId);
      await client.query("BEGIN");
    }
    await client.query(
      `UPDATE "task_launch_intents"
         SET "state" = 'preparing',
             "state_version" = 2,
             "lease_token" = 'lease-1',
             "lease_expires_at" = clock_timestamp() + interval '50 seconds',
             "preparation_identity" = $2::jsonb,
             "preparation_phase" = 'reserved'
       WHERE "id" = $1`,
      [intentId, JSON.stringify(prepIdentity)],
    );
    await client.query(
      `INSERT INTO "runs" (
         "id", "run_kind", "agent_kind", "project_id", "task_id", "agent_id", "source_agent_id",
         "status", "flow_version", "flow_revision", "agent_workspace",
         "task_launch_intent_id", "task_admission_snapshot",
         "execution_role", "primary_attempt_number", "execution_witness",
         "execution_policy", "delivery_policy_snapshot", "result_contract",
         "launched_at", "activity_sort_at", "activity_timestamp_provenance",
         "agent_activity_snapshot", "agent_link_id", "project_agent_profile"
       ) VALUES (
         $1, 'agent', 'code_delivery', $2, $3, $4, $4,
         'Pending', 'agent', 'manual', $5,
         $6, $7::jsonb,
         'primary', $12, $8::jsonb,
         '{"preset":"supervised"}'::jsonb, $9::jsonb, $10::jsonb,
         now(), now(), 'launch',
         $11::jsonb, $13, $14::jsonb
       )`,
      [
        runId,
        args.projectId,
        args.taskId,
        args.agentId,
        args.workspace,
        intentId,
        JSON.stringify({
          version: 2,
          policyVersion: 2,
          mode: "manual",
          basis: "manual",
          intentId,
          inputRevision: 1,
          qualificationId: null,
          qualificationRevision: null,
          evidenceTarget: "main",
          evidenceSha: effectiveBaseCommit,
          parent: null,
        }),
        JSON.stringify(witness),
        JSON.stringify(args.deliveryPolicySnapshot),
        JSON.stringify(args.contract),
        JSON.stringify(activity),
        attempt,
        args.linkId,
        args.projectAgentProfile ?? null,
      ],
    );
    await client.query(
      `UPDATE "task_launch_intents"
         SET "state" = 'run_bound',
             "state_version" = 3,
             "run_id" = $2,
             "original_run_id" = $2,
             "lease_token" = NULL,
             "lease_expires_at" = NULL,
             "preparation_phase" = 'run_bound'
       WHERE "id" = $1`,
      [intentId, runId],
    );
    await client.query(
      `UPDATE "runs" SET "status" = $2,
          "review_entered_at" = CASE WHEN $2 = 'Review' THEN now() END,
          "ended_at" = CASE WHEN $2 IN ('Done', 'Failed') THEN now() END
        WHERE "id" = $1`,
      [runId, args.status],
    );
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }

  return runId;
}
