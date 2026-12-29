import type {
  TaskLaunchInputSnapshot,
  TaskLaunchSettingsSnapshot,
} from "@/lib/tasks/launch-types";
import type { TaskExecutionChildProof } from "@/lib/tasks/qualification-types";

import { createHash, randomUUID } from "node:crypto";

import { and, eq, sql } from "drizzle-orm";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { afterAll, beforeAll, expect, it } from "vitest";

import { canonicalCommandJson } from "../../../../runtime/command-json";

import { taskLaunchIntents, runs, flows, flowRevisions } from "@/lib/db/schema";
import { insertAssignedTask } from "@/test-support/assigned-task";
import { seedLocalHost, seedRun } from "@/test-support/execution-host-seed";
import { qualificationFixture } from "@/test-support/task-qualification";
import {
  postLaunchIntentRunDefaults,
  upgradeMainTestDb,
} from "@/test-support/migration-upgrade";
import { retryDigest } from "@/lib/agents/retry-guards";
import { testRunnerSnapshot } from "@/lib/__tests__/runner-fixtures";
import {
  applyMainMigration,
  declareCurrentTestDatabaseWriter,
  startMainPostgresTestDb,
  startMainPostgresTestDbUpTo,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";

let database: StartedPostgresTestDb;

async function coordinatorPromptFixture(
  target: StartedPostgresTestDb,
  projectId: string,
  nodeType: "orchestrator" | "ai_coding",
): Promise<
  Readonly<{
    commandId: string;
    runId: string;
    nodeAttemptId: string;
    requestSha256: string;
  }>
> {
  const runId = await seedRun(target.db, { projectId, runKind: "flow" });
  const existingHost = await target.pool.query<{
    id: string;
    host_key: string;
  }>(
    "SELECT id,host_key FROM execution_hosts WHERE retired_at IS NULL LIMIT 1",
  );
  const host =
    existingHost.rows[0] ??
    (await seedLocalHost(target.db).then((value) => ({
      id: value.id,
      host_key: value.hostKey,
    })));
  const assignmentId = randomUUID();
  const nodeAttemptId = randomUUID();
  const commandId = randomUUID();
  const sessionId = randomUUID();

  await target.pool.query(
    "INSERT INTO execution_assignments(id,run_id,execution_host_id,epoch,state,placement_reason) VALUES($1,$2,$3,1,'active','launch')",
    [assignmentId, runId, host.id],
  );
  await target.pool.query(
    "UPDATE runs SET execution_assignment_id=$2,current_step_id='coordinate' WHERE id=$1",
    [runId, assignmentId],
  );
  await target.pool.query(
    "INSERT INTO node_attempts(id,run_id,node_id,node_type,status) VALUES($1,$2,'coordinate',$3,'Running')",
    [nodeAttemptId, runId, nodeType],
  );
  const request = canonicalCommandJson({
    requestVersion: 2,
    command: {
      id: commandId,
      kind: "session.prompt",
      issuedAt: new Date().toISOString(),
    },
    fence: { hostKey: host.host_key, runId, assignmentId, assignmentEpoch: 1 },
    target: { hostSessionId: sessionId },
    payload: { prompt: "Retained private coordinator request" },
  });
  const requestSha256 = createHash("sha256").update(request).digest("hex");
  const owner = {
    version: 1,
    variant: "node",
    runId,
    runSessionId: randomUUID(),
    incarnationId: randomUUID(),
    assignmentId,
    assignmentEpoch: 1,
    nodeAttemptId,
    promptOrdinal: 0,
  };

  await target.pool.query(
    "INSERT INTO execution_commands(id,run_id,execution_assignment_id,execution_host_id,assignment_epoch,kind,target_session_id,payload,max_attempts,owner_kind,owner_ref,logical_operation_key,request_schema,request_sha256,request_canonical_json) VALUES($1,$2,$3,$4,1,'session.prompt',$5,'{}',3,'flow_node_attempt',$6,$7,'maister.command.request.v2',$8,$9)",
    [
      commandId,
      runId,
      assignmentId,
      host.id,
      sessionId,
      owner,
      `node:${nodeAttemptId}:0`,
      requestSha256,
      request,
    ],
  );

  return { commandId, runId, nodeAttemptId, requestSha256 };
}

async function insertCoordinatorContext(
  sourceCommandId: string,
  receipts: readonly unknown[],
): Promise<string> {
  const commandId = randomUUID();

  await database.pool.query(
    `
    WITH original AS (
      SELECT *,jsonb_set(request_canonical_json::jsonb,'{command,id}',to_jsonb($2::text))::text AS request
      FROM execution_commands WHERE id=$1
    )
    INSERT INTO execution_commands(id,run_id,execution_assignment_id,execution_host_id,assignment_epoch,kind,target_session_id,payload,max_attempts,owner_kind,owner_ref,logical_operation_key,request_schema,request_sha256,request_canonical_json,coordinator_child_launch_context)
    SELECT $2,run_id,execution_assignment_id,execution_host_id,assignment_epoch,kind,target_session_id,payload,max_attempts,owner_kind,owner_ref,logical_operation_key||':'||$2,request_schema,encode(sha256(convert_to(request,'UTF8')),'hex'),request,
      jsonb_build_object('version',1,'nodeAttemptId',owner_ref->>'nodeAttemptId','promptOrdinal',owner_ref->'promptOrdinal','requestSha256',encode(sha256(convert_to(request,'UTF8')),'hex'),'receipts',$3::jsonb)
    FROM original`,
    [sourceCommandId, commandId, JSON.stringify(receipts)],
  );

  return commandId;
}

beforeAll(async () => {
  database = await startMainPostgresTestDb({
    databaseName: "launch_admission_schema",
  });
}, 180_000);
afterAll(async () => {
  await database?.stop();
});

it("DB01 persists one immutable task reservation and rejects malformed launch snapshots", async () => {
  const projectId = randomUUID();
  const taskId = randomUUID();
  const userId = randomUUID();

  await database.pool.query(
    "INSERT INTO users(id,email,role) VALUES($1,$2,'admin')",
    [userId, `${userId}@test.local`],
  );
  await database.pool.query(
    "INSERT INTO projects(id,slug,name,repo_path,maister_yaml_path,task_key) VALUES($1,$2,'Launch admission','/tmp/launch-admission','/tmp/maister.yaml',$3)",
    [
      projectId,
      `p-${projectId}`,
      `L${projectId.replaceAll("-", "").slice(0, 7).toUpperCase()}`,
    ],
  );
  await database.pool.query(
    "INSERT INTO tasks(id,project_id,number,title,prompt) VALUES($1,$2,1,'Request','Original request')",
    [taskId, projectId],
  );
  const exists = await database.pool.query(
    "SELECT to_regclass('public.task_launch_intents') AS relation",
  );

  expect(exists.rows[0].relation).toBe("task_launch_intents");
  const constraints = await database.pool.query(
    "SELECT conname FROM pg_constraint WHERE conrelid='task_launch_intents'::regclass",
  );

  expect(
    constraints.rows.map((row: { conname: string }) => row.conname),
  ).toContain("task_launch_intents_snapshot_check");
  await database.pool.query(
    "UPDATE tasks SET qualification_mode='required',triage_status='flagged',triage_flag_origin='qualification' WHERE id=$1",
    [taskId],
  );
  const input: TaskLaunchInputSnapshot = {
    version: 2,
    projectId,
    taskId,
    number: 1,
    title: "Request",
    prompt: "Original request",
    statementRevision: null,
    sourceVersion: null,
    target: "main",
    deliveryTarget: "main",
    clarifications: [],
  };
  const {
    provider: _provider,
    env: _environment,
    ...runnerIdentity
  } = testRunnerSnapshot("fixture-runner");
  const settings: TaskLaunchSettingsSnapshot = {
    version: 2,
    kind: "flow",
    workspace: "worktree",
    agentId: null,
    definitionSha256: null,
    flowId: "fixture-flow",
    flowRefId: "fixture:flow",
    flowRevisionId: "fixture-revision",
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
      flowRevisionId: "fixture-revision",
      flowOrigin: "git",
      capabilities: [],
      mcps: [],
    },
    capabilityResolutionDigest: "8".repeat(64),
    taskSettingsDigest: "c".repeat(64),
    resolutionToken: "d".repeat(64),
  };
  const accepted: typeof taskLaunchIntents.$inferInsert = {
    id: randomUUID(),
    projectId,
    taskId,
    principalKind: "session_user",
    principalId: userId,
    actorUserId: userId,
    launchSource: "web",
    operation: "launch",
    requestKey: randomUUID(),
    payloadDigest: "1".repeat(64),
    taskRevision: 0,
    inputRevision: 1,
    inputDigest: "2".repeat(64),
    inputSnapshot: input,
    settingsDigest: "3".repeat(64),
    settingsSnapshot: settings,
    basis: { kind: "manual", userId },
    dueAt: new Date(),
  };

  await database.db.insert(taskLaunchIntents).values(accepted);
  await expect(
    database.db
      .insert(taskLaunchIntents)
      .values({ ...accepted, id: randomUUID(), requestKey: randomUUID() }),
  ).rejects.toMatchObject({
    cause: { constraint: "task_launch_shared_reservation" },
  });
  await expect(
    database.db
      .update(taskLaunchIntents)
      .set({ inputSnapshot: { ...input, prompt: "Changed request" } })
      .where(eq(taskLaunchIntents.id, accepted.id)),
  ).rejects.toMatchObject({
    cause: { constraint: "task_launch_intents_request_immutable" },
  });
  await expect(
    database.db
      .update(taskLaunchIntents)
      .set({ state: "held", reason: "launch_input_changed" })
      .where(eq(taskLaunchIntents.id, accepted.id)),
  ).rejects.toMatchObject({
    cause: { constraint: "task_launch_intents_state_version" },
  });
  await database.db
    .update(taskLaunchIntents)
    .set({ state: "held", reason: "launch_input_changed", stateVersion: 2 })
    .where(eq(taskLaunchIntents.id, accepted.id));
  await expect(
    database.db
      .insert(taskLaunchIntents)
      .values({ ...accepted, id: randomUUID(), requestKey: randomUUID() }),
  ).rejects.toMatchObject({
    cause: { constraint: "task_launch_shared_reservation" },
  });
  await expect(
    database.db
      .delete(taskLaunchIntents)
      .where(eq(taskLaunchIntents.id, accepted.id)),
  ).rejects.toMatchObject({
    cause: { constraint: "task_launch_intents_active_retention" },
  });
  const cancellation = {
    version: 1 as const,
    principalKind: "session_user" as const,
    principalId: userId,
    actorUserId: userId,
    requestKey: randomUUID(),
    payloadDigest: "5".repeat(64),
    expectedStateVersion: 2,
    cancelledAt: new Date().toISOString(),
  };

  await database.db
    .update(taskLaunchIntents)
    .set({
      state: "cancelled",
      stateVersion: 3,
      cancellationReceipt: cancellation,
    })
    .where(eq(taskLaunchIntents.id, accepted.id));
  await expect(
    database.db
      .update(taskLaunchIntents)
      .set({
        cancellationReceipt: { ...cancellation, payloadDigest: "6".repeat(64) },
      })
      .where(eq(taskLaunchIntents.id, accepted.id)),
  ).rejects.toMatchObject({
    cause: { constraint: "task_launch_intents_cancellation_immutable" },
  });
  await expect(
    database.db.insert(taskLaunchIntents).values({
      ...accepted,
      id: randomUUID(),
      requestKey: randomUUID(),
      settingsSnapshot: { ...settings, sessions: [] },
    }),
  ).rejects.toMatchObject({
    cause: { constraint: "task_launch_intents_snapshot_check" },
  });
  await expect(
    database.db.insert(taskLaunchIntents).values({
      ...accepted,
      id: randomUUID(),
      requestKey: randomUUID(),
      principalKind: "project_token",
    }),
  ).rejects.toMatchObject({
    cause: { constraint: "task_launch_intents_token_origin_current" },
  });
  await expect(
    database.db.insert(taskLaunchIntents).values({
      ...accepted,
      id: randomUUID(),
      requestKey: randomUUID(),
      principalKind: "system",
      basis: {
        kind: "automatic",
        qualificationId: "missing",
        qualificationRevision: 1,
        qualificationInputDigest: "2".repeat(64),
        evidenceTarget: "main",
        evidenceSha: settings.baseCommit,
      },
    }),
  ).rejects.toMatchObject({
    cause: { constraint: "task_launch_intents_automatic_admission" },
  });
  const oldWriter = await database.pool.connect();

  try {
    await oldWriter.query("SET maister.task_launch_writer='v1'");
    await expect(
      oldWriter.query(
        "UPDATE task_launch_intents SET updated_at=clock_timestamp() WHERE id=$1",
        [accepted.id],
      ),
    ).rejects.toMatchObject({ constraint: "task_launch_writer_capability" });
  } finally {
    await oldWriter.query("SET maister.task_launch_writer='v3'");
    oldWriter.release();
  }
  await expect(
    database.db.insert(taskLaunchIntents).values({
      ...accepted,
      id: randomUUID(),
      requestKey: randomUUID(),
      settingsSnapshot: { ...settings, baseCommit: "a".repeat(41) },
    }),
  ).rejects.toMatchObject({
    cause: { constraint: "task_launch_intents_snapshot_check" },
  });
  const [ready] = await database.db
    .insert(taskLaunchIntents)
    .values({ ...accepted, id: randomUUID(), requestKey: randomUUID() })
    .returning();
  const unchanged = (
    await database.pool.query(
      "SELECT qualification_mode,triage_status,current_qualification_id FROM tasks WHERE id=$1",
      [taskId],
    )
  ).rows[0];

  expect(unchanged).toEqual({
    qualification_mode: "required",
    triage_status: "flagged",
    current_qualification_id: null,
  });
  await database.db.insert(flowRevisions).values({
    id: settings.flowRevisionId,
    flowRefId: settings.flowRefId,
    source: "local",
    versionLabel: "v1",
    resolvedRevision: "fixture",
    manifestDigest: "4".repeat(64),
    manifest: {},
    schemaVersion: 1,
    installedPath: "/tmp/launch-admission",
    setupStatus: "not_required",
    packageStatus: "Installed",
    execTrust: "trusted",
  });
  await database.db.insert(flows).values({
    id: settings.flowId,
    projectId,
    flowRefId: settings.flowRefId,
    source: "local",
    version: "v1",
    installedPath: "/tmp/launch-admission",
    manifest: {},
    schemaVersion: 1,
    enabledRevisionId: settings.flowRevisionId,
    enablementState: "Enabled",
    trustStatus: "trusted",
  });
  await database.db
    .update(taskLaunchIntents)
    .set({
      state: "preparing",
      stateVersion: 2,
      leaseToken: randomUUID(),
      leaseExpiresAt: new Date(Date.now() + 60_000),
    })
    .where(eq(taskLaunchIntents.id, ready.id));
  const run: typeof runs.$inferInsert = {
    id: randomUUID(),
    taskId,
    projectId,
    runKind: "flow",
    status: "Pending",
    flowId: settings.flowId,
    flowRevisionId: settings.flowRevisionId,
    flowVersion: "v1",
    taskLaunchIntentId: ready.id,
    executionPolicy: settings.executionPolicy,
    resolvedCapabilitySet: settings.resolvedCapabilitySet,
    taskAdmissionSnapshot: {
      version: 2,
      policyVersion: 2,
      mode: "manual",
      basis: "manual",
      intentId: ready.id,
      inputRevision: 1,
      qualificationId: null,
      qualificationRevision: null,
      evidenceTarget: settings.baseBranch,
      evidenceSha: settings.baseCommit,
      parent: null,
    },
  };

  await expect(
    database.db
      .insert(runs)
      .values({ ...run, executionPolicy: { preset: "unattended" } }),
  ).rejects.toMatchObject({
    cause: { constraint: "runs_task_launch_settings_required" },
  });
  await database.db.insert(runs).values(run);
  const incompatible = await database.pool.connect();

  try {
    await incompatible.query("SET maister.task_launch_writer='v1'");
    await expect(
      incompatible.query("UPDATE runs SET status='Running' WHERE id=$1", [
        run.id,
      ]),
    ).rejects.toMatchObject({ constraint: "task_launch_writer_capability" });
    await expect(
      incompatible.query("UPDATE tasks SET title='Silent edit' WHERE id=$1", [
        taskId,
      ]),
    ).rejects.toMatchObject({ constraint: "task_launch_writer_capability" });
  } finally {
    await incompatible.query("SET maister.task_launch_writer='v3'");
    incompatible.release();
  }

  await expect(
    database.db.insert(runs).values({ ...run, id: randomUUID() }),
  ).rejects.toMatchObject({
    cause: { constraint: "runs_task_launch_intent_uq" },
  });
  await database.db
    .update(taskLaunchIntents)
    .set({
      state: "run_bound",
      runId: run.id,
      originalRunId: run.id,
      stateVersion: 3,
      leaseToken: null,
      leaseExpiresAt: null,
    })
    .where(eq(taskLaunchIntents.id, ready.id));
  await expect(
    database.db
      .update(taskLaunchIntents)
      .set({ state: "settled", stateVersion: 4, terminalOutcome: "Done" })
      .where(eq(taskLaunchIntents.id, ready.id)),
  ).rejects.toMatchObject({
    cause: { constraint: "task_launch_intents_terminal_binding" },
  });
  await expect(
    database.db.transaction(async (tx) => {
      await tx
        .update(runs)
        .set({ status: "Abandoned", endedAt: new Date() })
        .where(eq(runs.id, run.id));
      await tx
        .update(taskLaunchIntents)
        .set({
          state: "cancelled",
          stateVersion: 4,
          cancellationReceipt: { ...cancellation, expectedStateVersion: 3 },
        })
        .where(eq(taskLaunchIntents.id, ready.id));
    }),
  ).rejects.toMatchObject({
    cause: { constraint: "task_launch_intents_cancel_key_uq" },
  });
  await database.db.transaction(async (tx) => {
    await tx
      .update(runs)
      .set({ status: "Abandoned", endedAt: new Date() })
      .where(eq(runs.id, run.id));
    await tx
      .update(taskLaunchIntents)
      .set({
        state: "cancelled",
        stateVersion: 4,
        cancellationReceipt: {
          ...cancellation,
          requestKey: randomUUID(),
          expectedStateVersion: 3,
        },
      })
      .where(eq(taskLaunchIntents.id, ready.id));
  });
  await database.db.delete(runs).where(eq(runs.id, run.id));
  const [retained] = await database.db
    .select()
    .from(taskLaunchIntents)
    .where(eq(taskLaunchIntents.id, ready.id));

  const noRepository = {
    ...settings,
    kind: "agent" as const,
    workspace: "none" as const,
    agentId: "fixture:code-delivery",
    definitionSha256: "7".repeat(64),
    flowId: null,
    flowRefId: null,
    flowRevisionId: null,
    baseCommit: null,
    resolvedCapabilitySet: null,
  };
  const [repositoryFree] = await database.db
    .insert(taskLaunchIntents)
    .values({
      ...accepted,
      id: randomUUID(),
      requestKey: randomUUID(),
      settingsSnapshot: noRepository,
    })
    .returning();

  expect(repositoryFree.settingsSnapshot.baseCommit).toBeNull();
  await database.db
    .update(taskLaunchIntents)
    .set({ state: "cancelled", stateVersion: 2 })
    .where(eq(taskLaunchIntents.id, repositoryFree.id));
  expect(retained).toMatchObject({
    originalRunId: run.id,
    runId: null,
    stateVersion: 5,
    state: "cancelled",
  });
});

it("DB02 upgrades immutable v1 intent history without inventing missing execution input and fences its old writer", async () => {
  const partial = await startMainPostgresTestDbUpTo(
    { databaseName: "launch_execution_snapshot_upgrade" },
    "0218_task_launch_commit_shape",
  );

  try {
    const [source] = await database.db
      .select()
      .from(taskLaunchIntents)
      .where(
        and(
          eq(taskLaunchIntents.principalKind, "session_user"),
          eq(taskLaunchIntents.launchSource, "web"),
        ),
      )
      .limit(1);

    if (source.settingsSnapshot.version !== 2)
      throw new Error("Missing current launch snapshot fixture");
    const {
      resolvedCapabilitySet: _capabilities,
      capabilityResolutionDigest: _capabilityDigest,
      ...settingsFields
    } = source.settingsSnapshot;
    const legacySettings = { ...settingsFields, version: 1 as const };
    const legacyInput = { ...source.inputSnapshot, version: 1 as const };

    await partial.pool.query(
      "INSERT INTO users(id,email,role) VALUES($1,$2,'admin')",
      [source.actorUserId, `${source.actorUserId}@test.local`],
    );
    await partial.pool.query(
      "INSERT INTO projects(id,slug,name,repo_path,task_key) VALUES($1,$1,'Upgrade','/tmp/intent-upgrade','UPGRADE')",
      [source.projectId],
    );
    await partial.pool.query(
      "INSERT INTO tasks(id,project_id,number,title,prompt,revision,qualification_input_revision) VALUES($1,$2,1,$3,$4,$5,$6)",
      [
        source.taskId,
        source.projectId,
        legacyInput.title,
        legacyInput.prompt,
        source.taskRevision,
        source.inputRevision,
      ],
    );
    const historicalRunId = randomUUID();

    await partial.pool.query(
      "INSERT INTO runs(id,project_id,flow_version,status,run_kind) VALUES($1,$2,'v1','Running','flow')",
      [historicalRunId, source.projectId],
    );
    const intentId = randomUUID();

    await partial.db.transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL maister.task_launch_writer='v1'`);
      await tx.execute(sql`INSERT INTO task_launch_intents (
        id,project_id,task_id,principal_kind,principal_id,actor_user_id,launch_source,operation,
        request_key,payload_digest,task_revision,input_revision,input_digest,settings_digest,
        input_snapshot,settings_snapshot,basis,due_at
      ) VALUES (${intentId},${source.projectId},${source.taskId},'session_user',${source.principalId},${source.actorUserId},'web','launch',
        ${randomUUID()},${"9".repeat(64)},${source.taskRevision},${source.inputRevision},${retryDigest(legacyInput)},${retryDigest(legacySettings)},
        ${JSON.stringify(legacyInput)}::jsonb,${JSON.stringify(legacySettings)}::jsonb,${JSON.stringify(source.basis)}::jsonb,clock_timestamp())`);
    });
    const before = (
      await partial.pool.query(
        "SELECT to_jsonb(i) AS value FROM task_launch_intents i WHERE id=$1",
        [intentId],
      )
    ).rows[0].value;

    const historicalTriggerId = randomUUID();
    const historicalScheduleId = randomUUID();

    await partial.pool.query(
      "INSERT INTO agent_trigger_attempts(id,project_id,source_agent_id,schedule_id,binding_snapshot,fence,delivery_key,trigger_source,reserved_run_id,claimed_at,due_at,settled_at,outcome) VALUES($1,$2,'historical-agent',$3,$4,1,'historical-fire','domain_event',$5,clock_timestamp(),clock_timestamp()+interval '1 minute',clock_timestamp(),'queued')",
      [
        historicalTriggerId,
        source.projectId,
        historicalScheduleId,
        { version: 1, scheduleId: historicalScheduleId },
        historicalRunId,
      ],
    );
    const historicalTrigger = (
      await partial.pool.query(
        "SELECT to_jsonb(a) value FROM agent_trigger_attempts a WHERE id=$1",
        [historicalTriggerId],
      )
    ).rows[0].value;

    await upgradeMainTestDb(partial, "0218_task_launch_commit_shape");
    await migrate(partial.db, { migrationsFolder: "./lib/db/migrations" });
    expect(
      (
        await partial.pool.query(
          "SELECT to_jsonb(i)-ARRAY['preparation_identity','preparation_phase','cleanup_state','dispatch_receipt','parent_observed_version','requested_execution_host_id','effective_execution_host_id','execution_host_provenance','execution_host_eligibility_revision'] AS value FROM task_launch_intents i WHERE id=$1",
          [intentId],
        )
      ).rows[0].value,
    ).toEqual({
      ...before,
      isolation_capture_version: null,
      execution_witness: null,
      agent_link_id: null,
    });
    expect(
      (
        await partial.pool.query(
          "SELECT to_jsonb(a) value FROM agent_trigger_attempts a WHERE id=$1",
          [historicalTriggerId],
        )
      ).rows[0].value,
    ).toEqual({
      ...historicalTrigger,
      agent_event_claim_id: null,
      company_id: null,
      specialist_assignment: null,
      stand_inspection: null,
    });
    await expect(
      partial.pool.query(
        "UPDATE agent_trigger_attempts SET run_id=$2,original_run_id=$2 WHERE id=$1",
        [historicalTriggerId, historicalRunId],
      ),
    ).rejects.toMatchObject({
      constraint: "agent_trigger_attempt_settlement_immutable",
    });
    await expect(
      partial.pool.query(
        "UPDATE agent_trigger_attempts SET outcome='failed' WHERE id=$1",
        [historicalTriggerId],
      ),
    ).rejects.toMatchObject({
      constraint: "agent_trigger_attempt_settlement_immutable",
    });
    const oldWriter = await partial.pool.connect();

    try {
      await oldWriter.query("SET maister.task_launch_writer='v1'");
      await expect(
        oldWriter.query(
          "UPDATE task_launch_intents SET updated_at=clock_timestamp() WHERE id=$1",
          [intentId],
        ),
      ).rejects.toMatchObject({ constraint: "task_launch_writer_capability" });
      await oldWriter.query("SET maister.task_launch_writer='v2'");
      await expect(
        oldWriter.query(
          "UPDATE task_launch_intents SET updated_at=clock_timestamp() WHERE id=$1",
          [intentId],
        ),
      ).rejects.toMatchObject({ constraint: "task_launch_writer_capability" });
      // Existing capacity remains usable; acquiring new capacity requires the new counter-aware binary.
      await oldWriter.query("UPDATE runs SET status='NeedsInput' WHERE id=$1", [
        historicalRunId,
      ]);
      await oldWriter.query("UPDATE runs SET status='Review' WHERE id=$1", [
        historicalRunId,
      ]);
      await expect(
        oldWriter.query("UPDATE runs SET status='Running' WHERE id=$1", [
          historicalRunId,
        ]),
      ).rejects.toMatchObject({ constraint: "task_launch_writer_capability" });
      await expect(
        oldWriter.query(
          "INSERT INTO runs(id,project_id,flow_version,status,run_kind) VALUES($1,$2,'v1','Pending','flow')",
          [randomUUID(), source.projectId],
        ),
      ).rejects.toMatchObject({ constraint: "task_launch_writer_capability" });
      await oldWriter.query("SET maister.task_launch_writer='v3'");
      await oldWriter.query("UPDATE runs SET status='Running' WHERE id=$1", [
        historicalRunId,
      ]);
      await oldWriter.query(
        "INSERT INTO runs(id,project_id,flow_version,status,run_kind) VALUES($1,$2,'v1','Pending','flow')",
        [randomUUID(), source.projectId],
      );
      // 0569: task-linked Flow runs, project-scoped agent runs, and queue_claimed_at
      // still require direct_task_assignment_writer='v1' (taskless Flow stays v3-compatible).
      const unreservedTaskId = randomUUID();
      const seedClient = await partial.pool.connect();

      try {
        await seedClient.query("BEGIN");
        await seedClient.query("SET LOCAL maister.direct_task_assignment_writer='v1'");
        await seedClient.query(
          "INSERT INTO tasks(id,project_id,number,title,prompt) VALUES($1,$2,9901,'Unreserved writer floor task','prompt')",
          [unreservedTaskId, source.projectId],
        );
        await seedClient.query("COMMIT");
      } finally {
        seedClient.release();
      }
      await expect(
        oldWriter.query(
          "INSERT INTO runs(id,project_id,task_id,flow_version,status,run_kind) VALUES($1,$2,$3,'v1','Pending','flow')",
          [randomUUID(), source.projectId, unreservedTaskId],
        ),
      ).rejects.toMatchObject({
        constraint: "direct_task_assignment_writer_required",
      });
      await expect(
        oldWriter.query(
          "INSERT INTO runs(id,project_id,flow_version,status,run_kind) VALUES($1,$2,'agent','Pending','agent')",
          [randomUUID(), source.projectId],
        ),
      ).rejects.toMatchObject({
        constraint: "direct_task_assignment_writer_required",
      });
      await expect(
        oldWriter.query(
          "UPDATE tasks SET queue_claimed_at=clock_timestamp() WHERE id=$1",
          [unreservedTaskId],
        ),
      ).rejects.toMatchObject({
        constraint: "direct_task_assignment_writer_required",
      });
    } finally {
      await oldWriter.query(
        "SET maister.task_launch_writer='v3'; SET maister.direct_task_assignment_writer='v1'",
      );
      oldWriter.release();
    }
    await partial.db
      .update(taskLaunchIntents)
      .set({
        state: "preparing",
        stateVersion: 2,
        leaseToken: randomUUID(),
        leaseExpiresAt: new Date(Date.now() + 60_000),
      })
      .where(eq(taskLaunchIntents.id, intentId));
    await expect(
      partial.db.insert(runs).values({
        id: randomUUID(),
        projectId: source.projectId,
        taskId: source.taskId,
        runKind: "flow",
        status: "Pending",
        flowVersion: "v1",
        flowId: legacySettings.flowId,
        flowRevisionId: legacySettings.flowRevisionId,
        executionPolicy: legacySettings.executionPolicy,
        taskLaunchIntentId: intentId,
        taskAdmissionSnapshot: {
          version: 2,
          policyVersion: 2,
          mode: "manual",
          basis: "manual",
          intentId,
          inputRevision: source.inputRevision,
          qualificationId: null,
          qualificationRevision: null,
          parent: null,
          evidenceTarget: legacySettings.baseBranch,
          evidenceSha: legacySettings.baseCommit,
        },
      }),
    ).rejects.toMatchObject({
      cause: { constraint: "runs_task_launch_binding_required" },
    });
  } finally {
    await partial.stop();
  }
}, 180_000);

it("DB03 preserves populated 0226 history and leaves new origin, context and parent witnesses unknown through upgrade and replay", async () => {
  const partial = await startMainPostgresTestDbUpTo(
    { databaseName: "queued_child_upgrade" },
    "0226_session_create_owner_continuation",
  );

  try {
    await partial.pool.query("SET maister.task_launch_writer='v3'");
    const [source] = await database.db
      .select()
      .from(taskLaunchIntents)
      .where(eq(taskLaunchIntents.principalKind, "session_user"))
      .limit(1);

    await partial.pool.query(
      "INSERT INTO users(id,email,role) VALUES($1,$2,'admin')",
      [source.actorUserId, `${source.actorUserId}@test.local`],
    );
    await partial.pool.query(
      "INSERT INTO projects(id,slug,name,repo_path,task_key) VALUES($1,$1,'Upgrade','/tmp/child-upgrade','CHILDUP')",
      [source.projectId],
    );
    await partial.pool.query(
      "INSERT INTO tasks(id,project_id,number,title,prompt,revision,qualification_input_revision) VALUES($1,$2,1,$3,$4,$5,$6)",
      [
        source.taskId,
        source.projectId,
        source.inputSnapshot.title,
        source.inputSnapshot.prompt,
        source.taskRevision,
        source.inputRevision,
      ],
    );
    const historicalIntent = (
      await database.pool.query<{ value: Readonly<Record<string, unknown>> }>(
        "SELECT to_jsonb(i)-'parent_observed_version' AS value FROM task_launch_intents i WHERE id=$1",
        [source.id],
      )
    ).rows[0].value;

    await partial.pool.query(
      "INSERT INTO task_launch_intents SELECT (jsonb_populate_record(NULL::task_launch_intents,$1::jsonb)).*",
      [
        JSON.stringify({
          ...historicalIntent,
          state: "queued",
          state_version: 1,
          // Replay the frozen request as a fresh 0226 queue entry, regardless
          // of which lifecycle state the source fixture has reached.
          run_id: null,
          original_run_id: null,
          dispatch_committed_at: null,
          attempts: 0,
          reason: null,
          cancellation_receipt: null,
          lease_token: null,
          lease_expires_at: null,
          preparation_identity: null,
          preparation_phase: null,
          terminal_outcome: null,
        }),
      ],
    );
    const command = await coordinatorPromptFixture(
      partial,
      source.projectId,
      "orchestrator",
    );
    const tokenId = randomUUID();
    const qualificationId = randomUUID();

    await partial.pool.query(
      "INSERT INTO project_tokens(id,project_id,name,prefix,token_hash,scopes,revoked_at) VALUES($1,$2,'Historical token','retained','retained-hash','[\"runs:delegate\"]',clock_timestamp())",
      [tokenId, source.projectId],
    );
    await partial.pool.query(
      "UPDATE tasks SET qualification_revision_counter=1 WHERE id=$1",
      [source.taskId],
    );
    await partial.pool.query(
      "INSERT INTO task_qualifications(id,project_id,task_id,revision,input_revision,input_digest,request_key,payload_digest,author_kind,author_identity,author_user_id,evidence_target,evidence_sha,value,routing,publication_state,published_at) VALUES($1,$2,$3,1,$4,$5,$6,$7,'user',$8,$8,'main',$9,$10,'{\"flowId\":null,\"runnerId\":null,\"baseBranch\":null,\"enqueue\":false}','accepted',clock_timestamp())",
      [
        qualificationId,
        source.projectId,
        source.taskId,
        source.inputRevision,
        source.inputDigest,
        randomUUID(),
        "a".repeat(64),
        source.actorUserId,
        "a".repeat(40),
        qualificationFixture(),
      ],
    );
    const readHistory = async () => ({
      run: (
        await partial.pool.query(
          "SELECT to_jsonb(r) value FROM runs r WHERE id=$1",
          [command.runId],
        )
      ).rows[0].value,
      qualification: (
        await partial.pool.query(
          "SELECT to_jsonb(q) value FROM task_qualifications q WHERE id=$1",
          [qualificationId],
        )
      ).rows[0].value,
      token: (
        await partial.pool.query(
          "SELECT to_jsonb(t)-ARRAY['bound_run_id','origin_kind','revocation_reason','company_id','company_run_id','knowledge_node_attempt_id','installation_run_id','space_discussion_turn_id'] value FROM project_tokens t WHERE id=$1",
          [tokenId],
        )
      ).rows[0].value,
      intent: (
        await partial.pool.query(
          "SELECT to_jsonb(i)-ARRAY['parent_observed_version','requested_execution_host_id','effective_execution_host_id','execution_host_provenance','execution_host_eligibility_revision'] value FROM task_launch_intents i WHERE id=$1",
          [source.id],
        )
      ).rows[0].value,
      command: (
        await partial.pool.query(
          "SELECT to_jsonb(c)-'coordinator_child_launch_context' value FROM execution_commands c WHERE id=$1",
          [command.commandId],
        )
      ).rows[0].value,
    });
    const before = await readHistory();

    await upgradeMainTestDb(partial, "0226_session_create_owner_continuation");
    await migrate(partial.db, { migrationsFolder: "./lib/db/migrations" });
    expect(await readHistory()).toEqual({
      ...before,
      run: { ...before.run, ...postLaunchIntentRunDefaults },
      intent: {
        ...before.intent,
        isolation_capture_version: null,
        execution_witness: null,
        agent_link_id: null,
      },
    });
    expect(
      (
        await partial.pool.query(
          "SELECT bound_run_id,origin_kind,revocation_reason,company_id,company_run_id,knowledge_node_attempt_id,installation_run_id,space_discussion_turn_id FROM project_tokens WHERE id=$1",
          [tokenId],
        )
      ).rows[0],
    ).toEqual({
      bound_run_id: null,
      origin_kind: null,
      revocation_reason: null,
      company_id: null,
      company_run_id: null,
      knowledge_node_attempt_id: null,
      installation_run_id: null,
      space_discussion_turn_id: null,
    });
    expect(
      (
        await partial.pool.query(
          "SELECT parent_observed_version FROM task_launch_intents WHERE id=$1",
          [source.id],
        )
      ).rows[0].parent_observed_version,
    ).toBeNull();
    expect(
      (
        await partial.pool.query(
          "SELECT coordinator_child_launch_context FROM execution_commands WHERE id=$1",
          [command.commandId],
        )
      ).rows[0].coordinator_child_launch_context,
    ).toBeNull();
    await expect(
      partial.pool.query(
        "UPDATE project_tokens SET origin_kind='orchestrator_run',bound_run_id=$2 WHERE id=$1",
        [tokenId, command.runId],
      ),
    ).rejects.toMatchObject({
      constraint: "project_tokens_run_origin_immutable",
    });
    await expect(
      partial.pool.query(
        "UPDATE project_tokens SET revocation_reason='rotation' WHERE id=$1",
        [tokenId],
      ),
    ).rejects.toMatchObject({
      constraint: "project_tokens_revocation_monotonic",
    });
  } finally {
    await partial.stop();
  }
}, 180_000);

it("DB04 fresh SQL binds machine origins immutably and refuses unstamped or backwards rotation", async () => {
  const projectId = (
    await database.pool.query<{ project_id: string }>(
      "SELECT project_id FROM task_launch_intents LIMIT 1",
    )
  ).rows[0].project_id;
  const owner = await coordinatorPromptFixture(
    database,
    projectId,
    "orchestrator",
  );
  const tokenId = randomUUID();
  const otherProjectId = randomUUID();

  await database.pool.query(
    "INSERT INTO projects(id,slug,name,repo_path,task_key) VALUES($1,$1,'Other','/tmp/other-origin','OTHEROR')",
    [otherProjectId],
  );
  await expect(
    database.pool.query(
      "INSERT INTO project_tokens(id,project_id,name,prefix,token_hash,origin_kind,bound_run_id) VALUES($1,$2,'Cross project','cross','hash','orchestrator_run',$3)",
      [randomUUID(), otherProjectId, owner.runId],
    ),
  ).rejects.toMatchObject({ constraint: "project_tokens_run_origin_owner" });
  await database.pool.query(
    "INSERT INTO project_tokens(id,project_id,name,prefix,token_hash,scopes,origin_kind,bound_run_id) VALUES($1,$2,'Bound coordinator','bound','hash','[\"runs:delegate\"]','orchestrator_run',$3)",
    [tokenId, projectId, owner.runId],
  );
  // Audit-only updates must not plan the INSERT-only Run ownership query.
  const runLock = await database.pool.connect();

  try {
    await runLock.query("BEGIN");
    await runLock.query("LOCK TABLE runs IN ACCESS EXCLUSIVE MODE");
    const auditUpdate = await database.pool.connect();

    try {
      await auditUpdate.query("BEGIN");
      await auditUpdate.query("SET LOCAL lock_timeout='500ms'");
      const updated = await auditUpdate.query(
        "UPDATE project_tokens SET last_used_at=clock_timestamp() WHERE id=$1 RETURNING id",
        [tokenId],
      );

      expect(updated.rowCount).toBe(1);
    } finally {
      try {
        await auditUpdate.query("ROLLBACK");
      } finally {
        auditUpdate.release();
      }
    }
  } finally {
    try {
      await runLock.query("ROLLBACK");
    } finally {
      runLock.release();
    }
  }
  await expect(
    database.pool.query(
      "UPDATE project_tokens SET bound_run_id=$2 WHERE id=$1",
      [tokenId, randomUUID()],
    ),
  ).rejects.toMatchObject({
    constraint: "project_tokens_run_origin_immutable",
  });
  await expect(
    database.pool.query("UPDATE project_tokens SET project_id=$2 WHERE id=$1", [
      tokenId,
      otherProjectId,
    ]),
  ).rejects.toMatchObject({
    constraint: "project_tokens_run_origin_immutable",
  });
  await expect(
    database.pool.query(
      "UPDATE project_tokens SET revocation_reason='rotation' WHERE id=$1",
      [tokenId],
    ),
  ).rejects.toMatchObject({
    constraint: "project_tokens_revocation_reason_check",
  });
  await database.pool.query(
    "UPDATE project_tokens SET revoked_at=clock_timestamp(),revocation_reason='rotation' WHERE id=$1",
    [tokenId],
  );
  await expect(
    database.pool.query(
      "UPDATE project_tokens SET revoked_at=NULL,revocation_reason=NULL WHERE id=$1",
      [tokenId],
    ),
  ).rejects.toMatchObject({
    constraint: "project_tokens_revocation_monotonic",
  });
  await database.pool.query(
    "UPDATE project_tokens SET revocation_reason='revoked' WHERE id=$1",
    [tokenId],
  );
  await expect(
    database.pool.query(
      "UPDATE project_tokens SET revocation_reason='rotation' WHERE id=$1",
      [tokenId],
    ),
  ).rejects.toMatchObject({
    constraint: "project_tokens_revocation_monotonic",
  });
  const ordinaryToken = randomUUID();

  await database.pool.query(
    "INSERT INTO project_tokens(id,project_id,name,prefix,token_hash) VALUES($1,$2,'Ordinary token','ordinary','hash')",
    [ordinaryToken, projectId],
  );
  await expect(
    database.pool.query(
      "UPDATE project_tokens SET revoked_at=clock_timestamp(),revocation_reason='rotation' WHERE id=$1",
      [ordinaryToken],
    ),
  ).rejects.toMatchObject({
    constraint: "project_tokens_rotation_origin_check",
  });
});

it("DB05 fresh SQL requires an immutable bounded coordinator-owned prompt and completed witness before parent observation", async () => {
  const [source] = await database.db
    .select()
    .from(taskLaunchIntents)
    .where(eq(taskLaunchIntents.principalKind, "session_user"))
    .limit(1);
  const coordinator = await coordinatorPromptFixture(
    database,
    source.projectId,
    "orchestrator",
  );
  const ordinary = await coordinatorPromptFixture(
    database,
    source.projectId,
    "ai_coding",
  );
  const taskId = randomUUID();
  const intentId = randomUUID();
  const proof: TaskExecutionChildProof = {
    version: 1,
    parentRunId: coordinator.runId,
    parentTaskId: null,
    parentAdmissionDigest: "a".repeat(64),
    parentLegacy: true,
    planRevision: "migration-guard",
    childInputDigest: source.inputDigest,
    relationId: null,
  };

  await database.pool.query(
    "INSERT INTO tasks(id,project_id,number,title,prompt,qualification_mode,qualification_child_proof) VALUES($1,$2,2,$3,$4,'execution_child',$5)",
    [
      taskId,
      source.projectId,
      source.inputSnapshot.title,
      source.inputSnapshot.prompt,
      proof,
    ],
  );
  await database.db.insert(taskLaunchIntents).values({
    id: intentId,
    projectId: source.projectId,
    taskId,
    principalKind: "system",
    principalId: "migration-coordinator",
    launchSource: "execution_child",
    operation: "launch",
    requestKey: randomUUID(),
    payloadDigest: "e".repeat(64),
    taskRevision: 0,
    inputRevision: 1,
    inputDigest: source.inputDigest,
    inputSnapshot: { ...source.inputSnapshot, taskId, number: 2 },
    settingsDigest: source.settingsDigest,
    settingsSnapshot: source.settingsSnapshot,
    basis: { kind: "execution_child", parent: proof },
    dueAt: new Date(),
  });
  await database.pool.query(
    "UPDATE task_launch_intents SET state='cancelled',state_version=2 WHERE id=$1",
    [intentId],
  );
  const receipt = {
    intentId,
    taskId,
    state: "cancelled",
    stateVersion: 2,
    reason: null,
  };

  await expect(
    insertCoordinatorContext(ordinary.commandId, [receipt]),
  ).rejects.toMatchObject({
    constraint: "execution_commands_coordinator_context_owner",
  });
  for (const malformed of [
    { ...receipt, stateVersion: -1 },
    { ...receipt, reason: "unsafe\nreason" },
    { ...receipt, prompt: "Not diagnostic data" },
  ]) {
    await expect(
      insertCoordinatorContext(coordinator.commandId, [malformed]),
    ).rejects.toMatchObject({
      constraint: "execution_commands_coordinator_context_receipt",
    });
  }
  const commandId = await insertCoordinatorContext(coordinator.commandId, [
    receipt,
  ]);

  await expect(
    database.pool.query(
      "UPDATE execution_commands SET coordinator_child_launch_context=NULL WHERE id=$1",
      [commandId],
    ),
  ).rejects.toMatchObject({
    constraint: "execution_commands_coordinator_context_immutable",
  });
  await expect(
    database.pool.query(
      "UPDATE execution_commands SET coordinator_child_launch_context='{}' WHERE id=$1",
      [coordinator.commandId],
    ),
  ).rejects.toMatchObject({
    constraint: "execution_commands_coordinator_context_immutable",
  });
  await expect(
    database.pool.query(
      "UPDATE task_launch_intents SET parent_observed_version=2 WHERE id=$1",
      [intentId],
    ),
  ).rejects.toMatchObject({
    constraint: "task_launch_parent_observation_owner",
  });
  expect(
    (
      await database.pool.query(
        "SELECT parent_observed_version FROM task_launch_intents WHERE id=$1",
        [intentId],
      )
    ).rows[0].parent_observed_version,
  ).toBeNull();
  expect(
    (
      await database.pool.query(
        "SELECT transport_state,application_state FROM execution_commands WHERE id=$1",
        [commandId],
      )
    ).rows[0],
  ).toEqual({ transport_state: "not_sent", application_state: "pending" });
});

it("IT-DTA-01 enforces exclusive project-scoped task targets, deferred link protection, primary witness immutability, reopened review exclusion, and populated 0550 upgrade", async () => {
  const partial = await startMainPostgresTestDbUpTo(
    { databaseName: "dta_upgrade_0550" },
    "0550_isolation_slot_and_release_writer",
  );

  try {
    const userId = randomUUID();
    const projectA = randomUUID();
    const projectB = randomUUID();
    const flowA = randomUUID();
    const flowB = randomUUID();
    const agentId = randomUUID();
    const linkA = randomUUID();
    const linkB = randomUUID();
    const legacyTaskId = randomUUID();

    await partial.pool.query(
      "SET maister.task_launch_writer='v3'; SET maister.agent_preparation_writer='v2'; SET maister.task_qualification_writer='v1'; SET maister.isolation_writer='v1'; SET maister.remote_project_source_writer='v1'; SET maister.remote_project_ops_writer='v1'; SET maister.remote_operational_writer='v1'; SET maister.scratch_input_delivery_writer='v1'",
    );
    await partial.pool.query(
      "INSERT INTO users(id,email,role) VALUES($1,$2,'admin')",
      [userId, `${userId}@test.local`],
    );
    for (const [id, slug, key] of [
      [projectA, `pa-${projectA.slice(0, 8)}`, `A${projectA.replaceAll("-", "").slice(0, 7).toUpperCase()}`],
      [projectB, `pb-${projectB.slice(0, 8)}`, `B${projectB.replaceAll("-", "").slice(0, 7).toUpperCase()}`],
    ] as const) {
      await partial.pool.query(
        "INSERT INTO projects(id,slug,name,repo_path,maister_yaml_path,task_key) VALUES($1,$2,$2,'/tmp/'||$2,'/tmp/maister.yaml',$3)",
        [id, slug, key],
      );
    }
    for (const [id, pid, ref] of [
      [flowA, projectA, "pkg:flow-a"],
      [flowB, projectB, "pkg:flow-b"],
    ] as const) {
      await partial.pool.query(
        "INSERT INTO flows(id,project_id,flow_ref_id,source,version,installed_path,manifest,schema_version) VALUES($1,$2,$3,'local','1.0.0','/tmp/flow','{}'::jsonb,2)",
        [id, pid, ref],
      );
    }
    await partial.pool.query(
      "INSERT INTO agents(id,package_name,version_label,origin,name,description,kind,mode,workspace,risk_tier,triggers,source_path) VALUES($1,'project-team','1.0.0','git','Dev','Developer','code_delivery','session','worktree','standard','[\"manual\"]'::jsonb,'/tmp/dev.md')",
      [agentId],
    );
    await partial.pool.query(
      "INSERT INTO agent_project_links(id,agent_id,project_id,enabled) VALUES($1,$2,$3,true),($4,$2,$5,true)",
      [linkA, agentId, projectA, linkB, projectB],
    );
    await partial.pool.query(
      "INSERT INTO tasks(id,project_id,number,title,prompt,flow_id) VALUES($1,$2,1,'Legacy Flow Task','Original prompt',$3)",
      [legacyTaskId, projectA, flowA],
    );

    // At the original ownership boundary only off/manual were legal. 0560
    // deliberately widens this constraint for automatic participation.
    await applyMainMigration(partial.db, "0551_package_skill_namespace");
    await applyMainMigration(partial.db, "0552_company_flow_namespace");
    await applyMainMigration(partial.db, "0553_direct_task_assignment_ownership");
    await declareCurrentTestDatabaseWriter(partial);
    await expect(
      partial.pool.query(
        "UPDATE agent_project_links SET task_participation='automatic' WHERE id=$1",
        [linkA],
      ),
    ).rejects.toMatchObject({
      constraint: "agent_project_links_task_participation_check",
    });
    await partial.pool.query(
      "UPDATE agent_project_links SET task_participation='manual' WHERE id=$1",
      [linkB],
    );
    await upgradeMainTestDb(partial, "0553_direct_task_assignment_ownership");

    // Populated rows default cleanly.
    const upgradedTask = (
      await partial.pool.query(
        "SELECT flow_id, assigned_agent_link_id, target_revision, target_source FROM tasks WHERE id=$1",
        [legacyTaskId],
      )
    ).rows[0];
    expect(upgradedTask).toEqual({
      flow_id: flowA,
      assigned_agent_link_id: null,
      target_revision: 0,
      target_source: "legacy",
    });

    const upgradedLink = (
      await partial.pool.query(
        "SELECT task_participation FROM agent_project_links WHERE id=$1",
        [linkA],
      )
    ).rows[0];
    expect(upgradedLink).toEqual({ task_participation: "off" });

    // Existing manual links survive the upgrade. The current constraint
    // accepts automatic and still rejects unknown participation modes.
    expect(
      (await partial.pool.query(
        "SELECT task_participation FROM agent_project_links WHERE id=$1",
        [linkB],
      )).rows[0],
    ).toEqual({ task_participation: "manual" });
    await expect(
      partial.pool.query(
        "UPDATE agent_project_links SET task_participation='unknown' WHERE id=$1",
        [linkA],
      ),
    ).rejects.toMatchObject({
      constraint: "agent_project_links_task_participation_check",
    });
    const automatic = await partial.pool.query(
      "UPDATE agent_project_links SET task_participation='automatic' WHERE id=$1 RETURNING task_participation",
      [linkA],
    );
    expect(automatic.rows).toEqual([{ task_participation: "automatic" }]);
    await partial.pool.query(
      "UPDATE agent_project_links SET task_participation='manual' WHERE id=$1",
      [linkA],
    );

    // Exclusive target check rejects both flow_id and assigned_agent_link_id.
    const agentTaskId = randomUUID();
    await expect(
      partial.pool.query(
        "INSERT INTO tasks(id,project_id,number,title,prompt,flow_id,assigned_agent_link_id) VALUES($1,$2,2,'Bad Both','Body',$3,$4)",
        [agentTaskId, projectA, flowA, linkA],
      ),
    ).rejects.toMatchObject({
      constraint: "tasks_execution_target_exclusive_check",
    });

    // Cross-project link FK rejected (deferred check fires at commit/statement).
    await expect(
      partial.pool.query(
        "INSERT INTO tasks(id,project_id,number,title,prompt,assigned_agent_link_id) VALUES($1,$2,2,'Cross Project Link','Body',$3)",
        [agentTaskId, projectA, linkB],
      ),
    ).rejects.toMatchObject({
      constraint: "tasks_project_assigned_agent_link_fk",
    });

    // Cross-project flow FK rejected.
    await expect(
      partial.pool.query(
        "INSERT INTO tasks(id,project_id,number,title,prompt,flow_id) VALUES($1,$2,2,'Cross Project Flow','Body',$3)",
        [agentTaskId, projectA, flowB],
      ),
    ).rejects.toMatchObject({
      constraint: "tasks_project_flow_fk",
    });

    // Valid same-project agent assignment succeeds.
    await insertAssignedTask(partial.db, {
      id: agentTaskId,
      projectId: projectA,
      number: 2,
      title: "Assigned Agent Task",
      prompt: "Do work",
      assignedAgentLinkId: linkA,
      targetRevision: 1,
      targetSource: "explicit",
    });

    // Deleting linkA directly or via parent agent deletion fails due to deferred NO ACTION FK.
    await expect(
      partial.pool.query("DELETE FROM agent_project_links WHERE id=$1", [linkA]),
    ).rejects.toMatchObject({
      constraint: "tasks_project_assigned_agent_link_fk",
    });
    await expect(
      partial.pool.query("DELETE FROM agents WHERE id=$1", [agentId]),
    ).rejects.toMatchObject({
      constraint: "tasks_project_assigned_agent_link_fk",
    });

    // The upgraded writer records the assignment exactly once.
    const activity = await partial.pool.query(
      `SELECT agent_target_witness->'next' AS target FROM task_activity
       WHERE task_id=$1 AND project_id=$2 AND event_kind='execution_target_changed'`,
      [agentTaskId, projectA],
    );
    expect(activity.rows).toEqual([{ target: { agentId, linkId: linkA } }]);

    // Bind a valid primary agent Run and check uniqueness + immutability + reopened Review exclusion.
    const {
      provider: _provider,
      env: _env,
      ...runnerIdentity
    } = testRunnerSnapshot("fixture-runner");
    const contractSha = "1".repeat(64);
    const attachmentDigest = "2".repeat(64);
    const defSha = "3".repeat(64);
    const witness = {
      version: 1,
      role: "primary",
      targetKind: "agent",
      flowId: null,
      attachmentId: linkA,
      targetRevision: 1,
      inputRevision: 1,
      attachmentDigest,
      resultContractSha256: contractSha,
      predecessorRunId: null,
    };
    const agentInput = {
      version: 2,
      projectId: projectA,
      taskId: agentTaskId,
      number: 2,
      title: "Assigned Agent Task",
      prompt: "Do work",
      statementRevision: null,
      sourceVersion: null,
      target: "main",
      deliveryTarget: "main",
      clarifications: [],
    };
    const agentSettings = {
      version: 2,
      kind: "agent",
      workspace: "worktree",
      agentId,
      definitionSha256: defSha,
      flowId: null,
      flowRefId: null,
      flowRevisionId: null,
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
      autoPromote: false,
      deliveryPolicy: {
        strategy: "pull_request",
        push: "manual",
        trigger: "manual",
        targetBranch: "main",
      },
      executionPolicy: { preset: "supervised" },
      resolvedCapabilitySet: null,
      capabilityResolutionDigest: "8".repeat(64),
      taskSettingsDigest: "c".repeat(64),
      resolutionToken: "d".repeat(64),
    };
    const intent1 = randomUUID();
    const run1 = randomUUID();
    const inputDigest = retryDigest(agentInput);
    const settingsDigest = retryDigest(agentSettings);

    const insertIntent = (id: string, digest: string, linkId: string | null) =>
      partial.pool.query(
        `INSERT INTO task_launch_intents(
          id,project_id,task_id,principal_kind,principal_id,actor_user_id,launch_source,operation,
          request_key,payload_digest,task_revision,input_revision,input_digest,settings_digest,
          input_snapshot,settings_snapshot,basis,due_at,execution_witness,agent_link_id
        ) VALUES($1,$2,$3,'session_user',$4,$4,'web','launch',$5,$6,0,1,$7,$8,$9::jsonb,$10::jsonb,$11::jsonb,clock_timestamp(),$12::jsonb,$13)`,
        [
          id,
          projectA,
          agentTaskId,
          userId,
          randomUUID(),
          digest,
          inputDigest,
          settingsDigest,
          JSON.stringify(agentInput),
          JSON.stringify(agentSettings),
          JSON.stringify({ kind: "manual", userId }),
          JSON.stringify(witness),
          linkId,
        ],
      );

    for (const link of [null, linkB]) {
      await expect(insertIntent(intent1, "9".repeat(64), link)).rejects.toMatchObject({
        code: "23514", constraint: "assignment_link_identity",
      });
    }
    await insertIntent(intent1, "9".repeat(64), linkA);
    const prepIdentity = {
      version: 2,
      kind: "agent",
      workspace: "worktree",
      runId: run1,
      taskAttemptNumber: 1,
      parentRepoPath: "/tmp/pa",
      worktreePath: "/tmp/wt-1",
      runtimePath: "/tmp/rt-1",
      branch: "maister/task-2-1",
      baseCommit: "a".repeat(40),
      resourceId: "4".repeat(64),
      incarnationId: randomUUID(),
      inputDigest,
      settingsDigest,
    };
    await partial.pool.query(
      "UPDATE task_launch_intents SET state='preparing',state_version=2,lease_token=$2,lease_expires_at=clock_timestamp()+interval '30 seconds',preparation_identity=$3::jsonb,preparation_phase='reserved' WHERE id=$1",
      [intent1, randomUUID(), JSON.stringify(prepIdentity)],
    );
    const agentTaskContract = {
      kind: "agent_task",
      schemaVersion: 1,
      required: true,
      schemaRef: `maister:agent_task@${contractSha}`,
      sha256: contractSha,
      schema: { type: "object" },
    };
    const insertRun = (id: string, intentId: string, linkId: string | null) =>
      partial.pool.query(
        `INSERT INTO runs(
          id,project_id,task_id,run_kind,agent_kind,agent_id,source_agent_id,agent_workspace,
          activity_sort_at,activity_timestamp_provenance,agent_activity_snapshot,
          flow_version,status,execution_policy,task_launch_intent_id,task_admission_snapshot,
          execution_role,primary_attempt_number,execution_witness,result_contract,agent_link_id
        ) VALUES($1,$2,$3,'agent','code_delivery',$4,$4,'worktree',clock_timestamp(),'verified_creation',$5::jsonb,'agent','Pending',$6::jsonb,$7,$8::jsonb,'primary',1,$9::jsonb,$10::jsonb,$11)`,
        [
          id,
          projectA,
          agentTaskId,
          agentId,
          JSON.stringify({ version: 1, agentId, definitionSha256: defSha }),
          JSON.stringify({ preset: "supervised" }),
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
            parent: null,
            evidenceTarget: "main",
            evidenceSha: "a".repeat(40),
          }),
          JSON.stringify(witness),
          JSON.stringify(agentTaskContract),
          linkId,
        ],
      );

    for (const link of [null, linkB]) {
      await expect(insertRun(run1, intent1, link)).rejects.toMatchObject({
        code: "23514", constraint: "assignment_link_identity",
      });
    }
    await insertRun(run1, intent1, linkA);
    await partial.pool.query(
      "UPDATE task_launch_intents SET state='run_bound',state_version=3,run_id=$2,original_run_id=$2,preparation_phase='run_bound',lease_token=NULL,lease_expires_at=NULL WHERE id=$1",
      [intent1, run1],
    );

    // Immutability of execution_role, primary_attempt_number, execution_witness, and agent_task result_contract.
    await expect(
      partial.pool.query("UPDATE runs SET execution_role='auxiliary' WHERE id=$1", [run1]),
    ).rejects.toMatchObject({ constraint: "runs_primary_execution_immutable" });
    await expect(
      partial.pool.query("UPDATE runs SET primary_attempt_number=2 WHERE id=$1", [run1]),
    ).rejects.toMatchObject({ constraint: "runs_primary_execution_immutable" });
    await expect(
      partial.pool.query("UPDATE runs SET result_contract=NULL WHERE id=$1", [run1]),
    ).rejects.toMatchObject({ constraint: "runs_result_contract_immutable" });

    // Auxiliary helper Run coexists on the same task with NULL primary_attempt_number.
    await partial.pool.query(
      "INSERT INTO runs(id,project_id,task_id,run_kind,agent_kind,agent_id,agent_workspace,flow_version,status,execution_role) VALUES($1,$2,$3,'agent','code_delivery',$4,'none','agent','Done','auxiliary')",
      [randomUUID(), projectA, agentTaskId, agentId],
    );

    // Terminalize run1 -> Done (settles intent1), then reopen Done -> Review and verify competing ordinary launch is blocked!
    await partial.pool.query("UPDATE runs SET status='Done',ended_at=clock_timestamp() WHERE id=$1", [run1]);
    await partial.pool.query("UPDATE runs SET status='Review',ended_at=NULL WHERE id=$1", [run1]);
    await expect(insertIntent(randomUUID(), "8".repeat(64), linkA))
      .rejects.toMatchObject({ constraint: "task_launch_shared_reservation" });

    // Duplicate primary_attempt_number (1) on a second bound primary Run is rejected by partial unique index.
    await partial.pool.query("UPDATE runs SET status='Failed',ended_at=clock_timestamp() WHERE id=$1", [run1]);
    const intent2 = randomUUID();
    const run2 = randomUUID();
    await insertIntent(intent2, "7".repeat(64), linkA);
    await partial.pool.query(
      "UPDATE task_launch_intents SET state='preparing',state_version=2,lease_token=$2,lease_expires_at=clock_timestamp()+interval '30 seconds',preparation_identity=$3::jsonb,preparation_phase='reserved' WHERE id=$1",
      [intent2, randomUUID(), JSON.stringify({ ...prepIdentity, runId: run2, taskAttemptNumber: 1, incarnationId: randomUUID() })],
    );
    await expect(insertRun(run2, intent2, linkA))
      .rejects.toMatchObject({ constraint: "runs_task_primary_attempt_uq" });

    // Project deletion cascades cleanly across deferred FK (both tasks and links removed before commit).
    const projectDeleteId = randomUUID();
    const deleteLinkId = randomUUID();
    await partial.pool.query(
      "INSERT INTO projects(id,slug,name,repo_path,maister_yaml_path,task_key) VALUES($1,$2,'DelProj','/tmp/delproj','/tmp/maister.yaml',$3)",
      [projectDeleteId, `del-${projectDeleteId.slice(0, 8)}`, `D${projectDeleteId.replaceAll("-", "").slice(0, 7).toUpperCase()}`],
    );
    await partial.pool.query(
      "INSERT INTO agent_project_links(id,agent_id,project_id,enabled,task_participation) VALUES($1,$2,$3,true,'manual')",
      [deleteLinkId, agentId, projectDeleteId],
    );
    await insertAssignedTask(partial.db, {
      id: randomUUID(),
      projectId: projectDeleteId,
      number: 1,
      title: "Delete Cascade",
      prompt: "Body",
      assignedAgentLinkId: deleteLinkId,
      targetRevision: 1,
      targetSource: "explicit",
    });
    await partial.pool.query("DELETE FROM projects WHERE id=$1", [projectDeleteId]);
  } finally {
    await partial.stop();
  }
}, 180_000);

it("IT-EDGE-DTA-03 rejects v3-only writes, forged primary role without intent, concurrent primary agent lane, and misbound agent_task contract", async () => {
  const projectId = randomUUID();
  const userId = randomUUID();
  const agentId = randomUUID();
  const linkId = randomUUID();
  const taskId = randomUUID();

  await database.pool.query("INSERT INTO users(id,email,role) VALUES($1,$2,'admin')", [userId, `${userId}@test.local`]);
  await database.pool.query(
    "INSERT INTO projects(id,slug,name,repo_path,maister_yaml_path,task_key) VALUES($1,$2,'Edge DTA','/tmp/edge-dta','/tmp/maister.yaml',$3)",
    [projectId, `ed-${projectId.slice(0, 8)}`, `E${projectId.replaceAll("-", "").slice(0, 7).toUpperCase()}`],
  );
  await database.pool.query(
    "INSERT INTO agents(id,package_name,version_label,origin,name,description,kind,mode,workspace,risk_tier,triggers,source_path) VALUES($1,'project-team','1.0.0','git','EdgeDev','Dev','code_delivery','session','worktree','standard','[\"manual\"]'::jsonb,'/tmp/edge-dev.md')",
    [agentId],
  );
  await database.pool.query(
    "INSERT INTO agent_project_links(id,agent_id,project_id,enabled,task_participation) VALUES($1,$2,$3,true,'manual')",
    [linkId, agentId, projectId],
  );
  await insertAssignedTask(database.db, {
    id: taskId,
    projectId,
    number: 1,
    title: "Edge Task",
    prompt: "Body",
    assignedAgentLinkId: linkId,
    targetRevision: 1,
    targetSource: "explicit",
  });

  // 1. v3-only writer (without maister.direct_task_assignment_writer='v1') rejected across all guarded surfaces.
  const v3Only = await database.pool.connect();
  try {
    await v3Only.query("SET maister.task_launch_writer='v3'; SET maister.direct_task_assignment_writer=''");
    await expect(
      v3Only.query("INSERT INTO tasks(id,project_id,number,title,prompt) VALUES($1,$2,2,'V3 Task','Body')", [randomUUID(), projectId]),
    ).rejects.toMatchObject({ constraint: "direct_task_assignment_writer_required" });
    await expect(
      v3Only.query("UPDATE tasks SET assigned_agent_link_id=NULL WHERE id=$1", [taskId]),
    ).rejects.toMatchObject({ constraint: "direct_task_assignment_writer_required" });
    await expect(
      v3Only.query("UPDATE agent_project_links SET enabled=false WHERE id=$1", [linkId]),
    ).rejects.toMatchObject({ constraint: "direct_task_assignment_writer_required" });
    await expect(
      v3Only.query(
        "INSERT INTO task_launch_requests(id,project_id,task_id,principal_kind,principal_id,operation,request_key,payload_digest,state,reservation_lane,state_version,policy_version,requested_at) VALUES($1,$2,$3,'session_user',$4,'launch',$5,$6,'accepted','ordinary',1,1,clock_timestamp())",
        [randomUUID(), projectId, taskId, userId, randomUUID(), "a".repeat(64)],
      ),
    ).rejects.toMatchObject({ constraint: "direct_task_assignment_writer_required" });
    await expect(
      v3Only.query(
        "INSERT INTO runs(id,project_id,task_id,run_kind,agent_kind,agent_id,agent_workspace,flow_version,status,execution_role) VALUES($1,$2,$3,'agent','code_delivery',$4,'worktree','agent','Pending','auxiliary')",
        [randomUUID(), projectId, taskId, agentId],
      ),
    ).rejects.toMatchObject({ constraint: "direct_task_assignment_writer_required" });
    await expect(
      v3Only.query(
        `INSERT INTO task_launch_intents(id,project_id,task_id,principal_kind,principal_id,actor_user_id,launch_source,
          operation,request_key,payload_digest,reservation_lane,due_at)
         VALUES($1,$2,$3,'session_user',$4,$4,'web','launch',$5,$6,'ordinary',clock_timestamp())`,
        [randomUUID(), projectId, taskId, userId, randomUUID(), "a".repeat(64)],
      ),
    ).rejects.toMatchObject({ constraint: "direct_task_assignment_writer_required" });
  } finally {
    await v3Only.query("SET maister.direct_task_assignment_writer='v1'");
    v3Only.release();
  }

  for (const revision of [2147483648, "malformed", "1", null]) {
    await expect(database.pool.query(
      "UPDATE tasks SET reassignment_consent=$2::jsonb WHERE id=$1",
      [taskId, JSON.stringify({ inputRevision: revision, targetRevision: 1 })],
    )).rejects.toMatchObject({ code: "23514", constraint: "tasks_reassignment_consent_binding" });
  }

  // 2. Forged primary role with NULL task_launch_intent_id rejected even with v1 writer.
  await expect(
    database.pool.query(
      "INSERT INTO runs(id,project_id,task_id,run_kind,agent_kind,agent_id,agent_workspace,flow_version,status,execution_role,primary_attempt_number) VALUES($1,$2,$3,'agent','code_delivery',$4,'worktree','agent','Pending','primary',1)",
      [randomUUID(), projectId, taskId, agentId],
    ),
  ).rejects.toMatchObject({ constraint: "runs_primary_attempt_shape_check" });

  // 3. agent_task result_contract on auxiliary Run rejected.
  await expect(
    database.pool.query(
      "INSERT INTO runs(id,project_id,task_id,run_kind,agent_kind,agent_id,agent_workspace,flow_version,status,execution_role,result_contract) VALUES($1,$2,$3,'agent','code_delivery',$4,'worktree','agent','Pending','auxiliary',$5::jsonb)",
      [
        randomUUID(),
        projectId,
        taskId,
        agentId,
        JSON.stringify({
          kind: "agent_task",
          schemaVersion: 1,
          required: true,
          schemaRef: `maister:agent_task@${"1".repeat(64)}`,
          sha256: "1".repeat(64),
          schema: { type: "object" },
        }),
      ],
    ),
  ).rejects.toMatchObject({ constraint: "runs_agent_task_contract_check" });

  // 4. Concurrent reservation lane on a primary agent launch intent rejected.
  const { provider: _p, env: _e, ...runnerIdentity } = testRunnerSnapshot("fixture-runner");
  const witness = {
    version: 1,
    role: "primary",
    targetKind: "agent",
    flowId: null,
    attachmentId: linkId,
    targetRevision: 1,
    inputRevision: 1,
    attachmentDigest: "2".repeat(64),
    resultContractSha256: "1".repeat(64),
    predecessorRunId: null,
  };
  const input = {
    version: 2,
    projectId,
    taskId,
    number: 1,
    title: "Edge Task",
    prompt: "Body",
    statementRevision: null,
    sourceVersion: null,
    target: "main",
    deliveryTarget: "main",
    clarifications: [],
  };
  const settings = {
    version: 2,
    kind: "agent",
    workspace: "worktree",
    agentId,
    definitionSha256: "3".repeat(64),
    flowId: null,
    flowRefId: null,
    flowRevisionId: null,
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
    autoPromote: false,
    deliveryPolicy: {
      strategy: "pull_request",
      push: "manual",
      trigger: "manual",
      targetBranch: "main",
    },
    executionPolicy: { preset: "supervised" },
    resolvedCapabilitySet: null,
    capabilityResolutionDigest: "8".repeat(64),
    taskSettingsDigest: "c".repeat(64),
    resolutionToken: "d".repeat(64),
  };
  async function insertIntent(lane: "ordinary" | "concurrent", basis: { kind: "manual"; userId: string } | { kind: "automatic"; qualificationId: string }): Promise<void> {
    await database.pool.query(
      `INSERT INTO task_launch_intents(
        id,project_id,task_id,principal_kind,principal_id,actor_user_id,launch_source,operation,
        request_key,payload_digest,task_revision,input_revision,input_digest,settings_digest,
        input_snapshot,settings_snapshot,basis,reservation_lane,due_at,execution_witness,agent_link_id
      ) VALUES($1,$2,$3,'session_user',$4,$4,'web','launch',$5,$6,0,1,$7,$8,$9::jsonb,$10::jsonb,$11::jsonb,$12,clock_timestamp(),$13::jsonb,$14)`,
      [
        randomUUID(), projectId, taskId, userId, randomUUID(), "9".repeat(64),
        retryDigest(input), retryDigest(settings), JSON.stringify(input), JSON.stringify(settings),
        JSON.stringify(basis), lane, JSON.stringify(witness), linkId,
      ],
    );
  }

  await expect(insertIntent("concurrent", { kind: "manual", userId })).rejects.toMatchObject({
    constraint: "task_launch_requests_execution_witness_ck",
  });

  // Both opt-ins must be checked before evaluating the qualification.
  const automatic = { kind: "automatic", qualificationId: randomUUID() } as const;

  await expect(insertIntent("ordinary", automatic)).rejects.toMatchObject({
    constraint: "task_launch_intents_execution_witness_ck",
  });
  await database.pool.query("UPDATE agent_project_links SET task_participation='automatic' WHERE id=$1", [linkId]);
  await expect(insertIntent("ordinary", automatic)).rejects.toMatchObject({
    constraint: "task_launch_intents_execution_witness_ck",
  });
  await database.pool.query(
    `UPDATE projects SET task_queue_settings='{"allowAgentAutoLaunch":true}'::jsonb WHERE id=$1`, [projectId],
  );
  await expect(insertIntent("ordinary", automatic)).rejects.toMatchObject({
    constraint: "task_launch_intents_automatic_admission",
  });
});
