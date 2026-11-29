import type {
  TaskLaunchInputSnapshot,
  TaskLaunchSettingsSnapshot,
} from "@/lib/tasks/launch-types";

import { randomUUID } from "node:crypto";

import { afterAll, beforeAll, expect, it } from "vitest";

import { testRunnerSnapshot } from "@/lib/__tests__/runner-fixtures";
import { pgErrorOf } from "@/lib/db/pg-error";
import { flowRevisions, flows, runs, taskLaunchIntents } from "@/lib/db/schema";
import {
  startMainPostgresTestDb,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";

let testDatabase: StartedPostgresTestDb;

type SeededTaskContext = Readonly<{
  userId: string;
  projectId: string;
  taskId: string;
  flowId: string;
  flowRefId: string;
  flowRevisionId: string;
  inputSnapshot: TaskLaunchInputSnapshot;
  settingsSnapshot: Extract<TaskLaunchSettingsSnapshot, { version: 2 }>;
}>;

async function seedTaskContext(suffix: string): Promise<SeededTaskContext> {
  const userId = randomUUID();
  const projectId = randomUUID();
  const taskId = randomUUID();
  const flowId = randomUUID();
  const flowRefId = `fixture:flow-${suffix}`;
  const flowRevisionId = randomUUID();

  await testDatabase.pool.query(
    "INSERT INTO users(id,email,role,account_status,must_change_password) VALUES($1,$2,'admin','active',false)",
    [userId, `${userId}@test.local`],
  );
  await testDatabase.pool.query(
    "INSERT INTO projects(id,slug,name,repo_path,maister_yaml_path,task_key) VALUES($1,$2,'Migration 0419 Test',$3,$4,$5)",
    [
      projectId,
      `p-${projectId}`,
      `/tmp/repo-${suffix}`,
      `/tmp/repo-${suffix}/maister.yaml`,
      `M${projectId.replaceAll("-", "").slice(0, 7).toUpperCase()}`,
    ],
  );
  await testDatabase.pool.query(
    "INSERT INTO tasks(id,project_id,number,title,prompt) VALUES($1,$2,1,'Task title','Task prompt')",
    [taskId, projectId],
  );

  const manifest = {
    schemaVersion: 1,
    name: "Migration 0419 flow",
    nodes: [
      {
        id: "implement",
        type: "ai_coding",
        action: { prompt: "Implement" },
        transitions: { success: "done" },
      },
    ],
  };

  await testDatabase.db.insert(flowRevisions).values({
    id: flowRevisionId,
    flowRefId,
    source: "local",
    versionLabel: "v1",
    resolvedRevision: "fixture",
    manifestDigest: "4".repeat(64),
    manifest,
    schemaVersion: 1,
    installedPath: `/tmp/flow-${suffix}`,
    setupStatus: "not_required",
    packageStatus: "Installed",
    execTrust: "trusted",
  });
  await testDatabase.db.insert(flows).values({
    id: flowId,
    projectId,
    flowRefId,
    source: "local",
    version: "v1",
    installedPath: `/tmp/flow-${suffix}`,
    manifest,
    schemaVersion: 1,
    enabledRevisionId: flowRevisionId,
    enablementState: "Enabled",
    trustStatus: "trusted",
  });

  const {
    provider: _provider,
    env: _environment,
    ...runnerIdentity
  } = testRunnerSnapshot("fixture-runner");

  const inputSnapshot: TaskLaunchInputSnapshot = {
    version: 2,
    projectId,
    taskId,
    number: 1,
    title: "Task title",
    prompt: "Task prompt",
    statementRevision: null,
    sourceVersion: null,
    target: "main",
    deliveryTarget: "main",
    clarifications: [],
  };

  const settingsSnapshot: TaskLaunchSettingsSnapshot = {
    version: 2,
    kind: "flow",
    workspace: "worktree",
    agentId: null,
    definitionSha256: null,
    flowId,
    flowRefId,
    flowRevisionId,
    packageInstallId: null,
    sessions: [
      {
        sessionName: "default",
        runnerId: "fixture-runner",
        runnerSnapshot: runnerIdentity,
        runnerConfigDigest: "b".repeat(64),
      },
    ],
    baseBranch: "main",
    baseCommit: "a".repeat(40),
    targetBranch: "main",
    promotionMode: "pull_request",
    autoPromote: true,
    deliveryPolicy: {
      strategy: "pull_request",
      push: "on_success",
      trigger: "auto_on_ready",
      targetBranch: "main",
    },
    executionPolicy: { preset: "supervised" },
    resolvedCapabilitySet: {
      flowRevisionId,
      flowOrigin: "git",
      capabilities: [],
      mcps: [],
    },
    capabilityResolutionDigest: "8".repeat(64),
    taskSettingsDigest: "c".repeat(64),
    resolutionToken: "d".repeat(64),
  };

  return {
    userId,
    projectId,
    taskId,
    flowId,
    flowRefId,
    flowRevisionId,
    inputSnapshot,
    settingsSnapshot,
  };
}

async function createSettledFailedFlowRun(
  ctx: SeededTaskContext,
): Promise<{ intentId: string; runId: string }> {
  const intentId = randomUUID();
  const runId = randomUUID();

  await testDatabase.db.insert(taskLaunchIntents).values({
    id: intentId,
    projectId: ctx.projectId,
    taskId: ctx.taskId,
    principalKind: "session_user",
    principalId: ctx.userId,
    actorUserId: ctx.userId,
    launchSource: "web",
    operation: "launch",
    requestKey: randomUUID(),
    payloadDigest: "1".repeat(64),
    taskRevision: 0,
    inputRevision: 1,
    inputDigest: "2".repeat(64),
    inputSnapshot: ctx.inputSnapshot,
    settingsDigest: "3".repeat(64),
    settingsSnapshot: ctx.settingsSnapshot,
    basis: { kind: "manual", userId: ctx.userId },
    dueAt: new Date(),
  });

  await testDatabase.pool.query(
    "UPDATE task_launch_intents SET state='preparing', state_version=2, lease_token=$2, lease_expires_at=$3 WHERE id=$1",
    [intentId, randomUUID(), new Date(Date.now() + 60_000)],
  );

  await testDatabase.db.insert(runs).values({
    id: runId,
    taskId: ctx.taskId,
    projectId: ctx.projectId,
    runKind: "flow",
    status: "Pending",
    flowId: ctx.flowId,
    flowRevisionId: ctx.flowRevisionId,
    flowVersion: "v1",
    taskLaunchIntentId: intentId,
    executionPolicy: ctx.settingsSnapshot.executionPolicy,
    resolvedCapabilitySet: ctx.settingsSnapshot.resolvedCapabilitySet,
    taskAdmissionSnapshot: {
      version: 2,
      policyVersion: 2,
      mode: "manual",
      basis: "manual",
      intentId,
      inputRevision: 1,
      qualificationId: null,
      qualificationRevision: null,
      evidenceTarget: ctx.settingsSnapshot.baseBranch,
      evidenceSha: ctx.settingsSnapshot.baseCommit,
      parent: null,
    },
  });

  await testDatabase.pool.query(
    "UPDATE task_launch_intents SET state='run_bound', state_version=3, run_id=$2, original_run_id=$2, lease_token=NULL, lease_expires_at=NULL WHERE id=$1",
    [intentId, runId],
  );

  await testDatabase.pool.query(
    "UPDATE runs SET status='Failed', ended_at=now() WHERE id=$1",
    [runId],
  );

  const settled = await testDatabase.pool.query<{
    state: string;
    terminal_outcome: string | null;
    state_version: number;
  }>(
    "SELECT state, terminal_outcome, state_version FROM task_launch_intents WHERE id=$1",
    [intentId],
  );

  expect(settled.rows[0]).toEqual({
    state: "settled",
    terminal_outcome: "Failed",
    state_version: 4,
  });

  return { intentId, runId };
}

beforeAll(async () => {
  testDatabase = await startMainPostgresTestDb({
    databaseName: "rework_claim_failed_crashed_mig",
  });
}, 180_000);

afterAll(async () => {
  await testDatabase?.stop();
});

it("T-FC1: workspaces defaults handoff_* to NULL, accepts all-non-null and reset, and rejects all 6 partial combinations with 23514 workspaces_handoff_shape_check", async () => {
  const ctx = await seedTaskContext("ws-shape");
  const { runId } = await createSettledFailedFlowRun(ctx);
  const workspaceId = randomUUID();

  await testDatabase.pool.query(
    "INSERT INTO workspaces(id, run_id, project_id, branch, worktree_path, parent_repo_path) VALUES($1,$2,$3,'maister/test',$4,$5)",
    [
      workspaceId,
      runId,
      ctx.projectId,
      `/tmp/wt-${workspaceId}`,
      `/tmp/repo-ws-shape`,
    ],
  );

  const initial = await testDatabase.pool.query<{
    handoff_branch: string | null;
    handoff_remote: string | null;
    handoff_at: Date | null;
  }>(
    "SELECT handoff_branch, handoff_remote, handoff_at FROM workspaces WHERE id=$1",
    [workspaceId],
  );

  expect(initial.rows[0]).toEqual({
    handoff_branch: null,
    handoff_remote: null,
    handoff_at: null,
  });

  await testDatabase.pool.query(
    "UPDATE workspaces SET handoff_branch='handoff/fix', handoff_remote='origin', handoff_at=now() WHERE id=$1",
    [workspaceId],
  );

  const updated = await testDatabase.pool.query<{
    handoff_branch: string | null;
    handoff_remote: string | null;
    handoff_at: Date | null;
  }>(
    "SELECT handoff_branch, handoff_remote, handoff_at FROM workspaces WHERE id=$1",
    [workspaceId],
  );

  expect(updated.rows[0]?.handoff_branch).toBe("handoff/fix");
  expect(updated.rows[0]?.handoff_remote).toBe("origin");
  expect(updated.rows[0]?.handoff_at).toBeInstanceOf(Date);

  await testDatabase.pool.query(
    "UPDATE workspaces SET handoff_branch=NULL, handoff_remote=NULL, handoff_at=NULL WHERE id=$1",
    [workspaceId],
  );

  const now = new Date();
  const partialCombinations: Array<
    [string | null, string | null, Date | null]
  > = [
    ["handoff/only-branch", null, null],
    [null, "origin", null],
    [null, null, now],
    ["handoff/branch-remote", "origin", null],
    ["handoff/branch-at", null, now],
    [null, "origin", now],
  ];

  for (const [branch, remote, at] of partialCombinations) {
    let caught: unknown = null;

    try {
      await testDatabase.pool.query(
        "UPDATE workspaces SET handoff_branch=$2, handoff_remote=$3, handoff_at=$4 WHERE id=$1",
        [workspaceId, branch, remote, at],
      );
    } catch (err) {
      caught = err;
    }

    const pg = pgErrorOf(caught);

    expect(pg?.code).toBe("23514");
    expect(pg?.constraint).toBe("workspaces_handoff_shape_check");
  }
});

it("T-FC1: guard_task_launch_intent rejects settled -> run_bound on Failed without open failed_rework_claim or node_restart", async () => {
  const ctx = await seedTaskContext("no-claim");
  const { intentId } = await createSettledFailedFlowRun(ctx);

  let caught: unknown = null;

  try {
    await testDatabase.pool.query(
      "UPDATE task_launch_intents SET state='run_bound', state_version=5, terminal_outcome=NULL, reason=NULL WHERE id=$1",
      [intentId],
    );
  } catch (err) {
    caught = err;
  }

  const pg = pgErrorOf(caught);

  expect(pg?.code).toBe("23514");
  expect(pg?.constraint).toBe("task_launch_intents_transition_check");
});

it("T-FC1: guard_task_launch_intent rejects settled -> run_bound when failed_rework_claim is closed, lacks owner_user_id, has crashed_rework_claim, or belongs to another run", async () => {
  const ctx1 = await seedTaskContext("neg-1");
  const { intentId, runId } = await createSettledFailedFlowRun(ctx1);

  const ctx2 = await seedTaskContext("neg-2");
  const { runId: otherRunId } = await createSettledFailedFlowRun(ctx2);

  await testDatabase.pool.query(
    "INSERT INTO node_attempts(id, run_id, node_id, node_type, attempt, status, owner_user_id, decision, ended_at) VALUES($1,$2,'implement','ai_coding',1,'NeedsInput',$3,'failed_rework_claim',NULL)",
    [randomUUID(), otherRunId, ctx2.userId],
  );

  for (const caseSpec of [
    { label: "other-run-only", insertOnTarget: false },
    {
      label: "closed-claim",
      insertOnTarget: true,
      ownerUserId: ctx1.userId,
      decision: "failed_rework_claim",
      endedAt: new Date(),
      attempt: 1,
    },
    {
      label: "missing-owner",
      insertOnTarget: true,
      ownerUserId: null,
      decision: "failed_rework_claim",
      endedAt: null,
      attempt: 2,
    },
    {
      label: "wrong-decision",
      insertOnTarget: true,
      ownerUserId: ctx1.userId,
      decision: "crashed_rework_claim",
      endedAt: null,
      attempt: 3,
    },
  ]) {
    if (caseSpec.insertOnTarget) {
      await testDatabase.pool.query(
        "INSERT INTO node_attempts(id, run_id, node_id, node_type, attempt, status, owner_user_id, decision, ended_at) VALUES($1,$2,'implement','ai_coding',$3,'NeedsInput',$4,$5,$6)",
        [
          randomUUID(),
          runId,
          caseSpec.attempt,
          caseSpec.ownerUserId,
          caseSpec.decision,
          caseSpec.endedAt,
        ],
      );
    }

    let caught: unknown = null;

    try {
      await testDatabase.pool.query(
        "UPDATE task_launch_intents SET state='run_bound', state_version=5, terminal_outcome=NULL, reason=NULL WHERE id=$1",
        [intentId],
      );
    } catch (err) {
      caught = err;
    }

    const pg = pgErrorOf(caught);

    expect(pg?.code, caseSpec.label).toBe("23514");
    expect(pg?.constraint, caseSpec.label).toBe(
      "task_launch_intents_transition_check",
    );
  }
});

it("T-FC1: guard_task_launch_intent admits settled -> run_bound on Failed when an open failed_rework_claim row exists on that top-level project Flow", async () => {
  const ctx = await seedTaskContext("admit");
  const { intentId, runId } = await createSettledFailedFlowRun(ctx);

  await testDatabase.pool.query(
    "INSERT INTO node_attempts(id, run_id, node_id, node_type, attempt, status, owner_user_id, decision, ended_at) VALUES($1,$2,'implement','ai_coding',2,'NeedsInput',$3,'failed_rework_claim',NULL)",
    [randomUUID(), runId, ctx.userId],
  );

  await testDatabase.pool.query(
    "UPDATE task_launch_intents SET state='run_bound', state_version=5, terminal_outcome=NULL, reason=NULL WHERE id=$1",
    [intentId],
  );

  const rebound = await testDatabase.pool.query<{
    state: string;
    state_version: number;
    terminal_outcome: string | null;
  }>(
    "SELECT state, state_version, terminal_outcome FROM task_launch_intents WHERE id=$1",
    [intentId],
  );

  expect(rebound.rows[0]).toEqual({
    state: "run_bound",
    state_version: 5,
    terminal_outcome: null,
  });
});
