import type { Pool, PoolClient } from "pg";
import type { AgentActivitySnapshot } from "@/lib/agents/activity-types";
import type { ProjectAgentProfileSnapshot } from "@/lib/agents/project-instance-profile";
import type { RunResultContract } from "@/lib/run-results/types";

import { createHash, randomUUID } from "node:crypto";

import {
  DIRECT_TASK_ASSIGNMENT_WRITER_CAPABILITY,
  DIRECT_TASK_ASSIGNMENT_WRITER_SETTING,
  TASK_LAUNCH_WRITER_CAPABILITY,
  TASK_LAUNCH_WRITER_SETTING,
} from "@/lib/db/writer-capability";

/** Keep writer capabilities, deferred constraints and transitions on one connection. */
export async function withTaskLaunchTransaction<T>(
  pool: Pool,
  write: (client: PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();

  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config($1, $2, true), set_config($3, $4, true)", [
      TASK_LAUNCH_WRITER_SETTING, TASK_LAUNCH_WRITER_CAPABILITY,
      DIRECT_TASK_ASSIGNMENT_WRITER_SETTING, DIRECT_TASK_ASSIGNMENT_WRITER_CAPABILITY,
    ]);
    const result = await write(client);

    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

type IntentFixture = Readonly<{
  intentId: string;
  userId: string;
  requestKey: string;
  taskRevision: number;
  digest: string;
  inputDigest?: string;
  inputSnapshot: Readonly<{ version: number; projectId: string; taskId: string; target: string }>;
  settingsSnapshot: Readonly<{ version: number; kind: string }>;
  witness: Readonly<{ attachmentId: string | null; inputRevision: number }>;
}>;

export async function seedQueuedTaskIntent(client: PoolClient, input: IntentFixture): Promise<void> {
  const { intentId, userId, requestKey, taskRevision, digest, inputSnapshot, settingsSnapshot, witness } = input;

  await client.query(
    `INSERT INTO task_launch_intents (
       id, schema_version, project_id, task_id, task_revision, input_revision,
       principal_kind, principal_id, actor_user_id, launch_source, operation,
       request_key, payload_digest, input_digest, settings_digest,
       input_snapshot, settings_snapshot, basis, execution_witness,
       agent_link_id, reservation_lane, state, due_at
     ) VALUES (
       $1, 1, $2, $3, $4, $5, 'session_user', $6, $6, 'web', 'launch',
       $7, $8, $14, $8, $9::jsonb, $10::jsonb, $11::jsonb, $12::jsonb,
       $13, 'ordinary', 'queued', clock_timestamp()
     )`,
    [
      intentId, inputSnapshot.projectId, inputSnapshot.taskId, taskRevision, witness.inputRevision,
      userId, requestKey, digest, inputSnapshot, settingsSnapshot, { kind: "manual", userId },
      witness, witness.attachmentId, input.inputDigest ?? digest,
    ],
  );
}

type PreparedIntentFixture = IntentFixture & Readonly<{
  preparationIdentity: Readonly<{ runId: string; taskAttemptNumber: number; baseCommit: string | null }>;
}>;

export async function seedPreparingTaskIntent(
  client: PoolClient,
  input: PreparedIntentFixture,
): Promise<void> {
  await seedQueuedTaskIntent(client, input);
  await prepareQueuedTaskIntent(client, input);
}

async function prepareQueuedTaskIntent(client: PoolClient, input: PreparedIntentFixture): Promise<void> {
  await client.query(
    `UPDATE task_launch_intents SET state = 'preparing', state_version = 2,
       lease_token = 'lease-1', lease_expires_at = clock_timestamp() + interval '50 seconds',
       preparation_identity = $2::jsonb, preparation_phase = 'reserved' WHERE id = $1`,
    [input.intentId, input.preparationIdentity],
  );
}

export async function bindTaskIntent(client: PoolClient, intentId: string, runId: string): Promise<void> {
  await client.query(
    `UPDATE task_launch_intents SET state = 'run_bound', state_version = 3,
       run_id = $2, original_run_id = $2, lease_token = NULL, lease_expires_at = NULL,
       preparation_phase = 'run_bound' WHERE id = $1`,
    [intentId, runId],
  );
}

type AgentRunFixture = PreparedIntentFixture & Readonly<{
  settingsSnapshot: Readonly<{
    agentId: string;
    definitionSha256: string;
    packageInstallId: string | null;
    workspace: string;
    executionPolicy: Readonly<Record<string, unknown>>;
  }>;
  packageName: string;
  displayName?: string;
  contract: RunResultContract | Readonly<Record<string, unknown>> | null;
  projectAgentProfile?: ProjectAgentProfileSnapshot;
  activitySnapshot?: AgentActivitySnapshot;
  timestamps?: Readonly<{ launch: Date; start: Date; end: Date }>;
  deliveryPolicySnapshot?: Readonly<Record<string, unknown>>;
  mergeCommitSha?: string | null;
  ageMinutes?: Readonly<{ launch: number; start: number; end: number }>;
}>;

/** Bind a Pending manual primary. The caller owns the scenario-specific
 * status, result ledger, workspace, and any terminal intent transition. */
export async function seedBoundPrimaryAgentRun(
  client: PoolClient,
  input: AgentRunFixture,
): Promise<void> {
  await seedQueuedTaskIntent(client, input);
  await bindQueuedPrimaryAgentRun(client, input);
}

/** Corrections expose their committed queue entry before preparing the next attempt. */
export async function bindQueuedPrimaryAgentRun(client: PoolClient, input: AgentRunFixture): Promise<void> {
  const { inputSnapshot, preparationIdentity, intentId, witness, ageMinutes, timestamps } = input;
  const { agentId, definitionSha256, packageInstallId, workspace } = input.settingsSnapshot;
  const { runId, taskAttemptNumber, baseCommit } = preparationIdentity;
  const admission = {
    version: 2, policyVersion: 2, mode: "manual", basis: "manual", intentId,
    inputRevision: witness.inputRevision, qualificationId: null, qualificationRevision: null,
    evidenceTarget: inputSnapshot.target, evidenceSha: baseCommit, parent: null,
  };
  const activity = input.activitySnapshot ?? {
    version: 1, agentId, definitionSha256, packageInstallId, packageName: input.packageName,
    versionLabel: "v1.0.0", displayName: input.displayName,
  };

  await prepareQueuedTaskIntent(client, input);
  await client.query(
    `INSERT INTO runs (
       id, run_kind, agent_kind, project_id, task_id, agent_id, source_agent_id,
       agent_link_id, status, flow_version, flow_revision, agent_workspace,
       task_launch_intent_id, task_admission_snapshot, execution_role, primary_attempt_number,
       execution_witness, execution_policy, merge_commit_sha, delivery_policy_snapshot, result_contract,
       launched_at, activity_sort_at, activity_timestamp_provenance, agent_activity_snapshot,
       started_at, ended_at, project_agent_profile
     ) VALUES (
       $1, 'agent', 'code_delivery', $2, $3, $4, $4, $5, 'Pending', 'agent', 'manual', $6,
       $7, $8::jsonb, 'primary', $9, $10::jsonb, $22::jsonb,
       $11, $12::jsonb, $13::jsonb, COALESCE($18::timestamptz, now() - make_interval(mins => $14)),
       COALESCE($18::timestamptz, now() - make_interval(mins => $14)), 'launch', $15::jsonb,
       COALESCE($19::timestamptz, now() - make_interval(mins => $16)),
       COALESCE($20::timestamptz, now() - make_interval(mins => $17)), $21::jsonb
     )`,
    [
      runId, inputSnapshot.projectId, inputSnapshot.taskId, agentId, witness.attachmentId, workspace,
      intentId, admission, taskAttemptNumber, witness, input.mergeCommitSha ?? null,
      input.deliveryPolicySnapshot ?? null, input.contract, ageMinutes?.launch ?? 0, activity,
      ageMinutes?.start ?? 0, ageMinutes?.end ?? null,
      timestamps?.launch, timestamps?.start, timestamps?.end, input.projectAgentProfile,
      input.settingsSnapshot.executionPolicy,
    ],
  );
  await bindTaskIntent(client, intentId, runId);
}

export async function insertDirectPrimaryAgentRun(pool: Pool, args: {
  status: "Done" | "Running";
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
  deliveryPolicySnapshot: Record<string, unknown>;
  contract: RunResultContract;
  contractSha256: string;
  runId?: string;
  timestamps?: AgentRunFixture["timestamps"];
}): Promise<string> {
  const runId = args.runId ?? randomUUID();
  const intentId = randomUUID();
  const baseCommit = "a".repeat(40);
  const defSha = "b".repeat(64);
  const digest = createHash("sha256").update(runId).digest("hex");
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
    predecessorRunId: null,
  };
  const effectiveBaseCommit = args.workspace === "none" ? null : baseCommit;
  const settingsSnapshot = {
    version: 2,
    kind: "agent",
    flowId: null,
    flowRefId: null,
    flowRevisionId: null,
    packageInstallId: "pkg-1",
    agentId: args.agentId,
    definitionSha256: defSha,
    workspace: args.workspace,
    baseBranch: "main",
    baseCommit: effectiveBaseCommit,
    targetBranch: "main",
    promotionMode: "local_merge",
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
  };
  const { rows: [taskMeta] } = await pool.query<{ title: string; prompt: string; revision: number }>(
    "SELECT title, prompt, revision FROM tasks WHERE id=$1",
    [args.taskId],
  );
  const inputSnapshot = {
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
  const prepIdentity = {
    version: 2,
    kind: "agent",
    runId,
    taskAttemptNumber: 1,
    workspace: args.workspace,
    branch: args.workspace === "worktree" ? `maister/${runId}` : null,
    parentRepoPath: args.workspace === "none" ? null : `/tmp/${args.slug}`,
    worktreePath: `/tmp/${args.slug}/${runId}`,
    runtimePath: `/tmp/${args.slug}/rt-${runId}`,
    resourceId: digest,
    incarnationId: randomUUID(),
    baseCommit: effectiveBaseCommit,
    inputDigest: digest,
    settingsDigest: digest,
  };

  await withTaskLaunchTransaction(pool, async (client) => {
    await seedBoundPrimaryAgentRun(client, {
      intentId, userId: args.userId, requestKey: `rk-${runId}`, taskRevision: taskMeta.revision,
      digest, inputSnapshot, settingsSnapshot, witness, preparationIdentity: prepIdentity,
      packageName: args.agentId.split(":")[0], contract: args.contract,
      deliveryPolicySnapshot: args.deliveryPolicySnapshot, timestamps: args.timestamps,
    });
    await client.query(
      `UPDATE "runs" SET "status" = $2, "ended_at" = CASE WHEN $2='Done' THEN COALESCE(ended_at, now()) END WHERE "id" = $1`,
      [runId, args.status],
    );
  });

  return runId;
}
