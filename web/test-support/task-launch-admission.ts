import type { StartedPostgresTestDb } from "@/test-support/pg-container";
import type { ScheduledAgentRequestSnapshot } from "@/lib/agents/scheduled-request";

import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import path from "node:path";

import { eq, sql } from "drizzle-orm";

import { testPlatformRunnerRow } from "@/lib/__tests__/runner-fixtures";
import { declareStageDPlacementWriter } from "@/lib/db/stage-d-writer-capability";
import { flows, flowRevisions, taskLaunchIntents, runs } from "@/lib/db/schema";
import { initRepo } from "@/test-support/git-fixture";
import { insertHistoricalPlatformRunner } from "@/test-support/historical-platform-runners";

export type TaskLaunchFixture = Readonly<{
  userId: string;
  projectId: string;
  flowId: string;
  runnerId: string;
  repo: string;
}>;

/** Create the run-bound control state through the real SQL claim/binding guards, without dispatch. */
export async function bindPendingTaskLaunchFixture(
  database: StartedPostgresTestDb,
  intentId: string,
  initialRunContext: Readonly<{
    agentId?: string;
    scheduledRequestSnapshot?: ScheduledAgentRequestSnapshot;
  }> = {},
): Promise<{ runId: string; stateVersion: number }> {
  return database.db.transaction(async (tx) => {
    await declareStageDPlacementWriter(tx);
    const [intent] = await tx
      .select()
      .from(taskLaunchIntents)
      .where(eq(taskLaunchIntents.id, intentId))
      .for("update");

    if (!intent)
      throw new Error("Pending launch control requires an accepted intent");
    const settings = intent.settingsSnapshot;

    if (
      settings.version !== 2 ||
      settings.kind !== "flow" ||
      (intent.basis.kind !== "manual" && intent.basis.kind !== "automatic")
    )
      throw new Error(
        "Pending launch control requires a current ordinary Flow intent",
      );
    const runId = randomUUID();
    const prepIdentity = {
      version: 1 as const,
      runId,
      taskAttemptNumber: 1,
      branch: `maister/task-${intent.taskId}/attempt-1`,
      parentRepoPath: `/tmp/fixture-${intent.projectId}`,
      worktreePath: `/tmp/fixture-${intent.projectId}/${runId}`,
      resourceId: "0".repeat(64),
      incarnationId: randomUUID(),
      baseCommit: settings.baseCommit,
      inputDigest: intent.inputDigest,
      settingsDigest: intent.settingsDigest,
    };

    await tx
      .update(taskLaunchIntents)
      .set({
        state: "preparing",
        stateVersion: intent.stateVersion + 1,
        leaseToken: randomUUID(),
        leaseExpiresAt: new Date(Date.now() + 60_000),
        preparationIdentity: prepIdentity,
        preparationPhase: "reserved",
      })
      .where(eq(taskLaunchIntents.id, intentId));

    if (intent.executionWitness?.role === "primary") {
      await tx.execute(
        sql`SELECT set_config('maister.direct_task_assignment_writer', 'v1', true)`,
      );
    }
    await tx.insert(runs).values({
      id: runId,
      projectId: intent.projectId,
      taskId: intent.taskId,
      runKind: "flow",
      status: "Pending",
      flowId: settings.flowId,
      flowRevisionId: settings.flowRevisionId,
      flowVersion: "v1",
      taskLaunchIntentId: intentId,
      ...(intent.executionWitness
        ? {
            executionRole: intent.executionWitness.role,
            primaryAttemptNumber:
              intent.executionWitness.role === "primary" ? 1 : null,
            executionWitness: intent.executionWitness,
          }
        : {}),
      executionPolicy: settings.executionPolicy,
      resolvedCapabilitySet: settings.resolvedCapabilitySet,
      agentId: initialRunContext.agentId,
      scheduledRequestSnapshot: initialRunContext.scheduledRequestSnapshot,
      taskAdmissionSnapshot: {
        version: 2,
        policyVersion: 2,
        mode: intent.basis.kind === "automatic" ? "required" : "manual",
        basis: intent.basis.kind,
        intentId,
        inputRevision: intent.inputRevision,
        qualificationId:
          intent.basis.kind === "automatic"
            ? intent.basis.qualificationId
            : null,
        qualificationRevision:
          intent.basis.kind === "automatic"
            ? intent.basis.qualificationRevision
            : null,
        evidenceTarget: settings.baseBranch,
        evidenceSha: settings.baseCommit,
        parent: null,
      },
    });
    const stateVersion = intent.stateVersion + 2;

    await tx
      .update(taskLaunchIntents)
      .set({
        state: "run_bound",
        stateVersion,
        runId,
        originalRunId: runId,
        leaseToken: null,
        leaseExpiresAt: null,
      })
      .where(eq(taskLaunchIntents.id, intentId));

    return { runId, stateVersion };
  });
}

export async function seedTaskLaunchFixture(
  database: StartedPostgresTestDb,
  root: string,
  command = "true",
  remoteOrigin?: string,
): Promise<TaskLaunchFixture> {
  const repo = await initRepo(path.join(root, "repo"));
  const userId = randomUUID();
  const projectId = randomUUID();
  const runnerId = randomUUID();

  await database.pool.query(
    "INSERT INTO users(id,email,role,account_status,must_change_password) VALUES($1,$2,'admin','active',false)",
    [userId, `${userId}@test.local`],
  );
  if (remoteOrigin) {
    await database.pool.query(
      "INSERT INTO projects(id,slug,name,repo_path,source_kind,repo_url,source_locator_digest,task_key,task_qualification_baseline) VALUES($1,$1,'Launch',NULL,'remote',$2,encode(sha256(convert_to($2,'UTF8')),'hex'),'LAUNCH','required')",
      [projectId, remoteOrigin],
    );
  } else
    await database.pool.query(
      "INSERT INTO projects(id,slug,name,repo_path,task_key,task_qualification_baseline) VALUES($1,$1,'Launch',$2,'LAUNCH','required')",
      [projectId, repo],
    );
  await insertHistoricalPlatformRunner(
    database.db,
    testPlatformRunnerRow(runnerId, "codex"),
  );
  // Upgrade fixtures also seed this runner before later settings columns exist.
  await database.pool.query(
    `INSERT INTO platform_runtime_settings(id, default_runner_id) VALUES ('singleton', $1)
     ON CONFLICT (id) DO UPDATE SET default_runner_id = EXCLUDED.default_runner_id`,
    [runnerId],
  );
  const flowId = await seedTaskLaunchFlow(database, root, projectId, command);

  return { userId, projectId, flowId, runnerId, repo };
}

export async function seedTaskLaunchFlow(
  database: StartedPostgresTestDb,
  root: string,
  projectId: string,
  command = "true",
): Promise<string> {
  const flowId = randomUUID();
  const revisionId = randomUUID();
  const flowInstallPath = path.join(root, "flow");

  await mkdir(flowInstallPath, { recursive: true });
  const manifest = {
    schemaVersion: 1,
    name: "Launch fixture",
    nodes: [
      {
        id: "check",
        type: "cli",
        action: { command },
        transitions: { success: "done" },
      },
    ],
  };

  await database.db.insert(flowRevisions).values({
    id: revisionId,
    flowRefId: flowId,
    source: "local",
    versionLabel: "v1",
    resolvedRevision: "fixture",
    manifestDigest: "a".repeat(64),
    manifest,
    schemaVersion: 1,
    installedPath: flowInstallPath,
    setupStatus: "not_required",
    packageStatus: "Installed",
    execTrust: "trusted",
  });
  await database.db.insert(flows).values({
    id: flowId,
    projectId,
    flowRefId: flowId,
    source: "local",
    version: "v1",
    installedPath: flowInstallPath,
    manifest,
    schemaVersion: 1,
    enabledRevisionId: revisionId,
    enablementState: "Enabled",
    trustStatus: "trusted",
  });

  return flowId;
}
