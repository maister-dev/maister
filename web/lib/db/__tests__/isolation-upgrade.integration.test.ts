import type { ExecutionHostRead } from "../../../../runtime/execution-host-reads";
import type { Db } from "@/lib/execution-host/db";
import type {
  NodeAttemptOutputRepair,
  NodeAttemptOutputRepairSnapshot,
} from "@/lib/flows/graph/output-repair";

import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { describe, expect, it, onTestFinished, vi } from "vitest";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { eq, sql } from "drizzle-orm";

import { canonicalCommandJson } from "../../../../runtime/command-json";
import { CAPABILITY_PROFILE_V2 } from "../../../../runtime/execution-host-address";
import { EXECUTION_ISOLATION } from "../../../../runtime/execution-host-profile";
import {
  WORKSPACE_TERMINAL_EVENT,
  workspaceCommandRequestDigest,
  workspaceEvidenceDigest,
  type WorkspaceWorkloadReceipt,
  type WorkspaceWorkloadRequest,
} from "../../../../runtime/workspace-prepare";
import {
  isolationPolicyDigest,
  type EffectiveIsolationPolicy,
} from "../../../../runtime/isolation-access-policy";
import {
  HOST_STATE_FILE,
  openHostState,
} from "../../../../supervisor/src/host-state";
import { removeIsolationStoreSchema } from "../../../../supervisor/src/__tests__/_fixtures/legacy-host-state";

import { seedInFlightIsolationUpgrade } from "./isolation-upgrade-fixture";

import * as dbSchema from "@/lib/db/schema";
import { executionIsolationBindings } from "@/lib/db/schema";
import { operationalHostBaselineV3Schema } from "@/lib/agents/operational-baseline";
import { createMigrationRootThrough } from "@/lib/db/m43-cutover-migration-root";
import { declareStageDHostRegistryWriter } from "@/lib/db/stage-d-writer-capability";
import {
  getCommand,
  claimDelivering,
  markFailed,
  markSucceeded,
} from "@/lib/execution-host/commands";
import { createExecutionHosts } from "@/lib/execution-host/client";
import { companyBindingDigest } from "@/lib/execution-host/company-grants";
import { applyWorkspaceEvidence } from "@/lib/execution-host/events/workspace-prepare-projector";
import { ExecutionEventProjectionError } from "@/lib/execution-host/events/projector";
import {
  enqueueWorkspaceIntegrityAdvance,
  enqueueWorkspaceIntegrityCapture,
  loadFreshIntegrityLimitsSnapshot,
} from "@/lib/execution-host/operational-integrity";
import { holdOutboundCommandForReceipt } from "@/lib/execution-host/outbound-command-continuity";
import {
  primeResolverForTests,
  resetResolverForTests,
} from "@/lib/execution-host/resolver";
import { retireEligibleCommands } from "@/lib/execution-host/retirement";
import { assertExecutionHostReadOwner } from "@/lib/execution-host/transports/read-authority";
import {
  foldUnsentWorkspaceIsolationRetirement,
  refuseUnsentWorkspaceDispatch,
  foldWorkspaceIsolationRetirement,
  WorkspaceIsolationSettlementError,
} from "@/lib/execution-host/workspace-isolation-retirement";
import { readRunIsolationProjection } from "@/lib/execution-isolation/run-projection";
import { findResumableOperationalPreserveClaim } from "@/lib/gc/operational-remote-disposition";
import { getRunTimeline } from "@/lib/queries/run";
import { taskIsolationWitness } from "@/lib/tasks/launch-isolation-capture";
import { bindExternalOperation } from "@/lib/tokens/external-operation";
import {
  externalRequestDigest,
  operationIdentity,
  qualifiedNativeKey,
} from "@/lib/tokens/external-operation-key";
import { testRunnerSnapshot } from "@/lib/__tests__/runner-fixtures";
import {
  seedLocalHost,
  seedProjectRow,
  seedRun,
} from "@/test-support/execution-host-seed";
import { createFakeExecutionHost } from "@/test-support/fake-execution-host";
import { upgradeMainTestDb } from "@/test-support/migration-upgrade";
import {
  declareCurrentTestDatabaseWriter,
  startBarePostgresTestDb,
  startMainPostgresTestDb,
  startMainPostgresTestDbUpTo,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";

let currentTestDb: StartedPostgresTestDb["db"] | undefined;

vi.mock("@/lib/db/client", () => ({
  getDb: () => {
    if (!currentTestDb) {
      throw new Error("Test DB is not active for getDb()");
    }

    return currentTestDb;
  },
}));

const predecessor = "0544_output_repair_and_rework_session";

async function proveSettingEditLedger(
  database: StartedPostgresTestDb,
): Promise<void> {
  const ownerId = randomUUID();
  const actorId = randomUUID();
  const insert = `INSERT INTO execution_isolation_setting_edits(scope,owner_id,revision,actor_user_id,cleared)
    VALUES('runner',$1,1,$2,false),('runner',$1,1,$2,true)
    RETURNING id,created_at`;
  const { rows } = await database.pool.query<{ id: string; created_at: Date }>(
    insert,
    [ownerId, actorId],
  );

  expect(rows).toHaveLength(2);
  expect(rows[0].id).not.toBe(rows[1].id);
  expect(rows[0].created_at).toBeInstanceOf(Date);
  await expect(
    database.pool.query(
      "UPDATE execution_isolation_setting_edits SET cleared=true WHERE id=$1",
      [rows[0].id],
    ),
  ).rejects.toMatchObject({ constraint: "isolation_setting_edit_immutable" });
  await expect(
    database.pool.query(
      "DELETE FROM execution_isolation_setting_edits WHERE id=$1",
      [rows[0].id],
    ),
  ).rejects.toMatchObject({ constraint: "isolation_setting_edit_immutable" });
  const oldWriter = await database.pool.connect();

  try {
    await oldWriter.query("BEGIN");
    await oldWriter.query("SET LOCAL maister.isolation_writer=''");
    await expect(
      oldWriter.query(insert, [ownerId, actorId]),
    ).rejects.toMatchObject({
      constraint: "isolation_writer_required",
    });
  } finally {
    await oldWriter.query("ROLLBACK");
    oldWriter.release();
  }
}

async function proveTaskCapture(
  database: StartedPostgresTestDb,
  hostId: string,
  policy: EffectiveIsolationPolicy,
): Promise<void> {
  const project = await seedProjectRow(database.db);
  const user = randomUUID();
  const task = randomUUID();
  const request = randomUUID();
  const staleRequest = randomUUID();
  const runner = randomUUID();
  const digest = "b".repeat(64);
  const commit = "a".repeat(40);
  const profile = testRunnerSnapshot(runner);
  const { provider, env: _environment, ...runnerSnapshot } = profile;

  await database.pool.query(
    "INSERT INTO users(id,email,role) VALUES($1,$2,'admin')",
    [user, `${user}@fixture.test`],
  );
  await database.pool.query(
    "INSERT INTO tasks(id,project_id,number,title,prompt) VALUES($1,$2,1,'Request','Original request')",
    [task, project.id],
  );
  await database.pool.query(
    "INSERT INTO platform_acp_runners(id,adapter,capability_agent,model,provider) VALUES($1,$2,$3,$4,$5)",
    [runner, profile.adapter, profile.capabilityAgent, profile.model, provider],
  );
  const decision = {
    version: 1 as const,
    slot: "default",
    runnerId: runner,
    required: false,
    policy,
    policyDigest: isolationPolicyDigest(policy),
    sourceRevisions: {
      platform: 0,
      project: { id: project.id, revision: 0 },
      runner: { id: runner, revision: 0 },
      authorityDigest: digest,
    },
  };
  const slots = ["default", "_review", ".check", "-author"].map((slot) => ({
    ...decision,
    slot,
  }));
  const requestWitness = {
    metadataToken: digest,
    sourceRevision: "0",
    isolation: taskIsolationWitness({ slots, workspace: null }),
  };
  const sourceWitness = { commit, hostId, sourceRevision: "0", binding: {} };
  const settings = {
    version: 2,
    kind: "flow",
    workspace: "worktree",
    agentId: null,
    definitionSha256: null,
    flowId: "fixture-flow",
    flowRefId: "fixture:flow",
    flowRevisionId: "fixture-revision",
    packageInstallId: null,
    baseBranch: "main",
    baseCommit: commit,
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
    capabilityResolutionDigest: digest,
    taskSettingsDigest: digest,
    resolutionToken: digest,
    sessions: slots.map((isolationDecision) => ({
      sessionName: isolationDecision.slot,
      runnerId: runner,
      runnerSnapshot,
      runnerConfigDigest: digest,
      isolationDecision,
    })),
    isolationWorkspaceDecision: null,
  };
  const input = {
    version: 2,
    projectId: project.id,
    taskId: task,
    number: 1,
    title: "Request",
    prompt: "Original request",
    statementRevision: null,
    sourceVersion: null,
    target: "main",
    deliveryTarget: "main",
    clarifications: [],
  };
  const client = await database.pool.connect();
  const promote =
    "UPDATE task_launch_requests SET state='accepted',state_version=state_version+1,source_witness=$2 WHERE id=$1";

  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL maister.stage_d_placement_writer='v1'");
    for (const id of [request, staleRequest]) {
      await client.query(
        `INSERT INTO task_launch_requests(id,project_id,task_id,principal_kind,principal_id,operation,request_key,
          payload_digest,state,reservation_lane,state_version,policy_version,policy_kind,requested_at,source_deadline,request_witness,isolation_capture_version)
        VALUES($1,$2,$3,'session_user',$4,'launch',$1,$5,'pending_source','concurrent',1,2,'anyEligible',now(),now()+interval '5 minutes',$6,1)`,
        [id, project.id, task, user, digest, requestWitness],
      );
    }

    await client.query(promote, [request, sourceWitness]);
    const insert = `INSERT INTO task_launch_intents(id,project_id,task_id,principal_kind,principal_id,actor_user_id,
       launch_source,operation,request_key,payload_digest,task_revision,input_revision,input_digest,input_snapshot,settings_digest,
       settings_snapshot,basis,reservation_lane,isolation_capture_version,due_at)
      VALUES($1,$2,$3,'session_user',$4,$4,'web','launch',$1,$5,0,1,$5,$6,$5,$7,$8,'concurrent',1,now())`;
    const args = [
      request,
      project.id,
      task,
      user,
      digest,
      input,
      settings,
      { kind: "manual", userId: user },
    ];

    await client.query("SAVEPOINT wrong_capture");
    await expect(
      client.query(insert, [
        ...args.slice(0, 6),
        {
          ...settings,
          sessions: [
            {
              ...settings.sessions[0],
              isolationDecision: { ...decision, required: true },
            },
            ...settings.sessions.slice(1),
          ],
        },
        args[7],
      ]),
    ).rejects.toMatchObject({ constraint: "isolation_capture_binding" });
    await client.query("ROLLBACK TO SAVEPOINT wrong_capture");
    await client.query(insert, args);
    expect(
      (
        await client.query(
          "SELECT isolation_capture_version FROM task_launch_intents WHERE id=$1",
          [request],
        )
      ).rows,
    ).toEqual([{ isolation_capture_version: 1 }]);
    await client.query("COMMIT");

    await client.query(
      "UPDATE projects SET isolation_revision=1,isolation_policy=$2 WHERE id=$1",
      [project.id, { network: "none" }],
    );
    await client.query("BEGIN");
    await client.query("SET LOCAL maister.stage_d_placement_writer='v1'");
    await expect(
      client.query(promote, [staleRequest, sourceWitness]),
    ).rejects.toMatchObject({ constraint: "isolation_capture_current" });
  } finally {
    await client.query("ROLLBACK");
    client.release();
  }
}

describe("IT-ISO-03 PostgreSQL protected execution upgrade", () => {
  it("preserves predecessor Runs and blocks omission by old and capable writers after activation", async () => {
    const database = await startMainPostgresTestDbUpTo(
      { databaseName: "execution_isolation_upgrade" },
      predecessor,
    );

    try {
      await declareCurrentTestDatabaseWriter(database);
      await database.pool.query("RESET maister.isolation_writer");
      const project = await seedProjectRow(database.db);
      const runId = await seedRun(database.db, { projectId: project.id });
      const verifyInFlight = await seedInFlightIsolationUpgrade(
        database,
        project,
        runId,
      );

      await upgradeMainTestDb(database, predecessor);
      await declareCurrentTestDatabaseWriter(database);
      await verifyInFlight();
      const {
        rows: [row],
      } = await database.pool.query(
        `SELECT r.isolation_capture_version, (public.isolation_platform_settings()).isolation_admission_state
           FROM runs r WHERE r.id = $1`,
        [runId],
      );

      expect(row).toEqual({
        isolation_capture_version: null,
        isolation_admission_state: "prepare",
      });
      await expect(
        seedRun(database.db, { projectId: project.id }),
      ).resolves.toBeDefined();
      const pendingLegacyAdmission = await database.pool.connect();

      try {
        await pendingLegacyAdmission.query("BEGIN");
        await pendingLegacyAdmission.query(
          "SET LOCAL maister.isolation_writer = ''",
        );
        await pendingLegacyAdmission.query(
          `INSERT INTO runs(id,project_id,run_kind,status,flow_version,flow_revision)
           VALUES($1,$2,'scratch','Running','scratch','manual')`,
          [randomUUID(), project.id],
        );
        const activatingWriter = await database.pool.connect();

        try {
          await activatingWriter.query("BEGIN");
          await activatingWriter.query("SET LOCAL lock_timeout='100ms'");
          await expect(
            activatingWriter.query(
              "INSERT INTO platform_runtime_settings(id) VALUES('singleton')",
            ),
          ).rejects.toMatchObject({ code: "55P03" });
        } finally {
          await activatingWriter.query("ROLLBACK");
          activatingWriter.release();
        }
        await pendingLegacyAdmission.query("COMMIT");
      } finally {
        await pendingLegacyAdmission.query("ROLLBACK");
        pendingLegacyAdmission.release();
      }
      await database.pool.query(
        "INSERT INTO platform_runtime_settings(id) VALUES('singleton')",
      );
      await database.pool.query(
        "UPDATE platform_runtime_settings SET isolation_revision=1 WHERE id='singleton'",
      );
      await expect(
        database.pool.query(
          "DELETE FROM platform_runtime_settings WHERE id='singleton'",
        ),
      ).rejects.toMatchObject({ constraint: "isolation_settings_immutable" });
      await database.pool.query(
        "UPDATE platform_runtime_settings SET isolation_admission_state = 'active' WHERE id = 'singleton'",
      );
      const insert = `INSERT INTO runs (id, project_id, run_kind, status, flow_version, flow_revision)
                      VALUES ($1, $2, 'scratch', 'Running', 'scratch', 'manual')`;

      await expect(
        database.pool.query(insert, [randomUUID(), project.id]),
      ).rejects.toMatchObject({
        code: "23514",
        constraint: "isolation_capture_required",
      });

      const oldWriter = await database.pool.connect();

      try {
        await oldWriter.query("RESET maister.isolation_writer");
        await expect(
          oldWriter.query(insert, [randomUUID(), project.id]),
        ).rejects.toMatchObject({
          code: "23514",
          constraint: "isolation_writer_required",
        });
        await oldWriter.query("SET maister.isolation_writer = 'v1'");
      } finally {
        oldWriter.release();
      }
      await database.pool.query(
        "UPDATE platform_runtime_settings SET isolation_admission_state='drain' WHERE id='singleton'",
      );
      await verifyInFlight();
    } finally {
      await database.stop();
    }
  }, 120_000);
  it("IT-EDGE-ISO-24 fences applied evidence, expired session commands and interrupted compaction through drain", async () => {
    let database!: Awaited<ReturnType<typeof startMainPostgresTestDb>>;
    let project!: Awaited<ReturnType<typeof seedProjectRow>>;
    let boot!: string;
    let host!: Awaited<ReturnType<typeof seedLocalHost>>;
    let runtime!: EffectiveIsolationPolicy;
    let policyDigest!: string;
    let authorityDigest!: string;
    let capabilityDigest!: string;
    let appliedDigest!: string;
    let retirementDigest!: string;
    let expiresAt!: string;
    let run!: string;
    let assignment!: string;
    let command!: string;
    let binding!: string;
    let session!: string;
    let hostSession!: string;
    let incarnation!: string;
    let scope!: string;
    let store!: string;
    let workspace!: string;
    let handle!: string;
    const insertRun = `INSERT INTO runs(id,project_id,run_kind,status,flow_version,flow_revision,isolation_capture_version,isolation_decisions)
                        VALUES($1,$2,'scratch','Running','scratch','manual',1,$3)`;
    let decision!: {
      readonly version: 1;
      readonly slot: "default";
      readonly runnerId: null;
      readonly required: true;
      readonly policy: EffectiveIsolationPolicy;
      readonly policyDigest: string;
      readonly sourceRevisions: {
        readonly platform: 0;
        readonly project: { readonly id: string; readonly revision: 1 };
        readonly runner: null;
        readonly authorityDigest: string;
      };
    };
    const updateSettings =
      "UPDATE projects SET isolation_policy=$2, isolation_revision=$3 WHERE id=$1";
    let workspacePolicy!: EffectiveIsolationPolicy;
    let workspacePolicyDigest!: string;
    let workloadCommandId!: string;
    let workloadBindingId!: string;
    let issuedAt!: string;
    let workloadIntent!: {
      readonly version: 1;
      readonly policy: EffectiveIsolationPolicy;
      readonly policyDigest: string;
      readonly authorityDigest: string;
      readonly expiresAt: string;
      readonly owner: {
        readonly kind: "workspace_command";
        readonly commandId: string;
        readonly runId: string;
        readonly assignmentId: string;
        readonly assignmentEpoch: number;
      };
      readonly target: {
        readonly hostKey: string;
        readonly storeId: string;
        readonly bootId: string;
        readonly capabilityDigest: string;
        readonly workspace: { readonly id: string; readonly generation: number };
      };
    };
    let workloadRequest!: WorkspaceWorkloadRequest;
    let workloadDigest!: string;
    let workloadDb!: ReturnType<typeof drizzle<typeof dbSchema>>;
    const rollback = new Error("roll back the original terminal transaction");
    let workloadExecutionId!: string;
    let result!: Extract<WorkspaceWorkloadReceipt, { phase: "completed" }>["result"];
    let receipt!: Extract<WorkspaceWorkloadReceipt, { phase: "completed" }>;

    const beforeWorkloadCompaction = "0548_isolation_cancelled_setup_compaction";

    async function preparePlatform(): Promise<void> {
      database = await startMainPostgresTestDbUpTo(
        { databaseName: "execution_isolation_workload_upgrade" },
        beforeWorkloadCompaction,
      );
      onTestFinished(() => database.stop());
      await declareCurrentTestDatabaseWriter(database);
      project = await seedProjectRow(database.db);
      boot = randomUUID();
      host = await seedLocalHost(database.db, { bootId: boot });
      const mode = await database.pool.query(
        "SELECT (public.isolation_platform_settings()).isolation_admission_state",
      );

      expect(mode.rows).toEqual([{ isolation_admission_state: "prepare" }]);
      await database.pool.query(
        "INSERT INTO platform_runtime_settings(id) VALUES('singleton')",
      );
      runtime = {
        version: 1,
        workspace: "none",
        network: "none",
        destinationIds: [],
        serviceIds: [],
        toolIds: [],
        mcpIds: [],
        readOnlyRootIds: [],
        writableRootIds: [],
        limits: {
          timeoutMs: 60000,
          memoryBytes: 1073741824,
          cpuMillicores: 1000,
          processes: 16,
        },
        hardLimits: [],
      } satisfies EffectiveIsolationPolicy;
      policyDigest = isolationPolicyDigest(runtime);
      authorityDigest = "a".repeat(64);
      capabilityDigest = "b".repeat(64);
      appliedDigest = "c".repeat(64);
      retirementDigest = "d".repeat(64);
      expiresAt = new Date(Date.now() + 60_000).toISOString();
      run = randomUUID();
      assignment = randomUUID();
      command = randomUUID();
      binding = randomUUID();
      session = randomUUID();
      hostSession = randomUUID();
      incarnation = randomUUID();
      scope = randomUUID();
      store = randomUUID();
      workspace = randomUUID();
      handle = `ws_${workspace.replaceAll("-", "")}`;
      workspacePolicy = { ...runtime, workspace: "worktree" } as const;
      workspacePolicyDigest = isolationPolicyDigest(workspacePolicy);
      workloadCommandId = randomUUID();
      workloadBindingId = randomUUID();
      issuedAt = new Date().toISOString();
      workloadDb = drizzle(database.pool, { schema: dbSchema });
      workloadExecutionId = randomUUID();
    }

    async function verifyAdmissionAndUnsentRetirement(): Promise<void> {
      await database.pool.query(
        "UPDATE execution_hosts SET capabilities=capabilities || jsonb_build_object('capabilityEvidence',jsonb_build_object('storeId',$2::text,'bootId',$3::text)) WHERE id=$1",
        [host.id, store, boot],
      );
      const restriction = JSON.stringify({ required: true, network: "none" });

      await expect(
        database.pool.query(updateSettings, [project.id, restriction, 1]),
      ).rejects.toMatchObject({
        constraint: "isolation_admission_disabled",
      });
      await database.pool.query(
        "UPDATE platform_runtime_settings SET isolation_admission_state='active' WHERE id='singleton'",
      );
      await database.pool.query(updateSettings, [project.id, restriction, 1]);
      await expect(
        database.pool.query(updateSettings, [project.id, null, 1]),
      ).rejects.toMatchObject({
        constraint: "isolation_settings_revision",
      });
      await expect(
        database.pool.query(updateSettings, [
          project.id,
          '{"unexpected":true}',
          2,
        ]),
      ).rejects.toMatchObject({
        constraint: "projects_isolation_policy_ck",
      });
      const sourceRevisions = {
        platform: 0 as const,
        project: { id: project.id, revision: 1 as const },
        runner: null,
        authorityDigest,
      };
      decision = {
        version: 1 as const,
        slot: "default" as const,
        runnerId: null,
        required: true as const,
        policy: runtime,
        policyDigest,
        sourceRevisions,
      };

      await expect(
        database.pool.query(insertRun, [
          run,
          project.id,
          {
            slots: [{ ...decision, required: false }],
            workspace: null,
          },
        ]),
      ).rejects.toMatchObject({ constraint: "isolation_capture_current" });
      await database.pool.query(insertRun, [
        run,
        project.id,
        {
          slots: [decision],
          workspace: {
            ...decision,
            slot: "workspace_command",
            policy: workspacePolicy,
            policyDigest: workspacePolicyDigest,
          },
        },
      ]);
      await database.pool.query(
        `INSERT INTO execution_assignments(id,run_id,execution_host_id,epoch,state,placement_reason)
        VALUES($1,$2,$3,1,'active','launch')`,
        [assignment, run, host.id],
      );
      await database.pool.query(
        "UPDATE runs SET execution_assignment_id=$1 WHERE id=$2",
        [assignment, run],
      );
      await database.pool.query(
        "UPDATE execution_assignments SET execution_workspace_id=$2 WHERE id=$1",
        [assignment, handle],
      );
      await database.pool.query(
        `INSERT INTO workspaces(id,run_id,project_id,branch,ownership_kind,execution_host_id,
        preparation_assignment_id,workspace_generation,workspace_input_digest,execution_workspace_id)
        VALUES($1,$2,$3,'fixture','host_owned',$4,$5,1,$6,$7)`,
        [
          workspace,
          run,
          project.id,
          host.id,
          assignment,
          authorityDigest,
          handle,
        ],
      );
      await database.pool.query(
        "INSERT INTO run_sessions(id,run_id,session_name) VALUES($1,$2,'default')",
        [session, run],
      );
      workloadIntent = {
        version: 1,
        policy: workspacePolicy,
        policyDigest: workspacePolicyDigest,
        authorityDigest,
        expiresAt,
        owner: {
          kind: "workspace_command",
          commandId: workloadCommandId,
          runId: run,
          assignmentId: assignment,
          assignmentEpoch: 1,
        },
        target: {
          hostKey: host.hostKey,
          storeId: store,
          bootId: boot,
          capabilityDigest,
          workspace: { id: handle, generation: 1 },
        },
      } as const;
      const workloadPayload = {
        generation: 1,
        workload: "cli",
        declarationId: "fixture-workspace",
        inputGeneration: 1,
        inputDigest: authorityDigest,
        isolationIntent: workloadIntent,
      } as const;
      workloadRequest = {
        workspaceProtocol: 1,
        command: { id: workloadCommandId, kind: "workspace.run", issuedAt },
        owner: {
          kind: "assignment",
          hostKey: host.hostKey,
          runId: run,
          assignmentId: assignment,
          assignmentEpoch: 1,
        },
        payload: workloadPayload,
      } satisfies WorkspaceWorkloadRequest;
      workloadDigest = workspaceCommandRequestDigest(workloadRequest, {
        operationId: "stageCRunWorkload",
        target: { kind: "workspace", handle, generation: 1 },
      });

      await database.pool.query(
        "UPDATE runs SET status='Pending' WHERE id=$1",
        [run],
      );
      await database.pool.query(
        `INSERT INTO execution_commands(id,run_id,execution_assignment_id,execution_host_id,assignment_epoch,
        kind,target_session_id,payload,result,state,max_attempts,completed_at)
        VALUES($1,$2,$3,$4,1,'workspace.materialize',$5,$6,$7,'succeeded',3,now())`,
        [
          randomUUID(),
          run,
          assignment,
          host.id,
          handle,
          { generation: 1, manifestDigest: authorityDigest, objects: [] },
          {
            generation: 1,
            inputGeneration: 1,
            manifestDigest: authorityDigest,
          },
        ],
      );
      await database.pool.query(
        "UPDATE workspaces SET workspace_materialization_generation=1 WHERE id=$1",
        [workspace],
      );
      await database.pool.query(
        "UPDATE runs SET status='Running' WHERE id=$1",
        [run],
      );
      const workloadOwner = await database.pool.connect();

      try {
        await workloadOwner.query("BEGIN");
        await workloadOwner.query(
          `INSERT INTO execution_commands(id,run_id,execution_assignment_id,execution_host_id,assignment_epoch,
          kind,target_session_id,payload,max_attempts,created_at)
          VALUES($1,$2,$3,$4,1,'workspace.run',$5,$6,3,$7)`,
          [
            workloadCommandId,
            run,
            assignment,
            host.id,
            handle,
            workloadPayload,
            issuedAt,
          ],
        );
        await workloadOwner.query(
          `INSERT INTO execution_isolation_bindings(id,owner_kind,command_id,run_id,assignment_id,assignment_epoch,
          execution_host_id,host_key,host_store_id,host_boot_id,capability_digest,workspace_handle,workspace_generation,
          policy_digest,authority_digest,request_digest,isolation_intent,state,retry_deadline_at)
          VALUES($1,'workspace_command',$2,$3,$4,1,$5,$6,$7,$8,$9,$10,1,$11,$12,$13,$14,'pending',$15)`,
          [
            workloadBindingId,
            workloadCommandId,
            run,
            assignment,
            host.id,
            host.hostKey,
            store,
            boot,
            capabilityDigest,
            handle,
            workspacePolicyDigest,
            authorityDigest,
            workloadDigest,
            workloadIntent,
            expiresAt,
          ],
        );
        await workloadOwner.query("COMMIT");
        await expect(
          workloadOwner.query(
            "UPDATE workspaces SET removed_at=now() WHERE id=$1",
            [workspace],
          ),
        ).rejects.toMatchObject({
          constraint: "isolation_binding_retirement_required",
        });
      } finally {
        await workloadOwner.query("ROLLBACK");
        workloadOwner.release();
      }

      await expect(
        workloadDb.transaction(async (tx) => {
          const queued = await getCommand(tx, workloadCommandId);
          if (!queued) throw new Error("Missing fixture workload");
          const delivery = await claimDelivering(tx, queued.id, 0);
          if (!delivery.row) throw new Error("Missing first delivery");
          // A losing worker must not retire another worker's outstanding delivery.
          await refuseUnsentWorkspaceDispatch(tx, queued, host.hostKey);
          expect((await getCommand(tx, queued.id))?.state).toBe("delivering");
          // Stop can observe the claimed row before its only dispatcher sends.
          await holdOutboundCommandForReceipt(tx, delivery.row, new Date());
          expect((await getCommand(tx, queued.id))?.transportState).toBe("reconciliation_required");
          await refuseUnsentWorkspaceDispatch(tx, delivery.row, host.hostKey);
          expect(await getCommand(tx, queued.id)).toMatchObject({
            state: "failed", transportState: "not_sent",
            lastError: { isolationRetirement: { reason: "no_start", owner: workloadIntent.owner } },
          });
          throw rollback;
        }),
      ).rejects.toBe(rollback);

      await expect(
        workloadDb.transaction(async (tx) => {
          const workload = await getCommand(tx, workloadCommandId);

          if (!workload) throw new Error("Missing fixture workload");
          await expect(
            foldUnsentWorkspaceIsolationRetirement(
              tx,
              {
                ...workload,
                transportState: "dispatching",
              },
              host.hostKey,
            ),
          ).rejects.toBeInstanceOf(WorkspaceIsolationSettlementError);
          const proof = await foldUnsentWorkspaceIsolationRetirement(
            tx,
            workload,
            host.hostKey,
          );
          const transition = await markFailed(
            tx,
            workload.id,
            workload.attempts,
            { isolationRetirement: proof },
          );

          expect(transition.changed).toBe(true);
          expect(proof).toMatchObject({
            owner: workloadIntent.owner,
            target: workloadIntent.target,
            reason: "no_start",
          });
          const [bindingState] = await tx
            .select()
            .from(executionIsolationBindings)
            .where(eq(executionIsolationBindings.id, workloadBindingId));

          expect(bindingState).toMatchObject({
            state: "retired",
            retirementKind: "no_start",
            executionId: null,
          });
          throw rollback;
        }),
      ).rejects.toBe(rollback);
    }

    async function verifyReadOwnershipAndStaleBoot(): Promise<void> {
      await database.pool.query(
        "UPDATE execution_commands SET state='delivering', attempts=1, delivering_since=now() WHERE id=$1",
        [workloadCommandId],
      );
      const readRequest = {
        operation: "getWorkspaceCommandReceipt",
        arguments: [workloadCommandId],
      } satisfies ExecutionHostRead;
      const operations = [
        "getWorkspaceCommandReceipt",
        "capabilities",
        CAPABILITY_PROFILE_V2,
      ];

      await expect(
        assertExecutionHostReadOwner(
          workloadDb,
          host.id,
          readRequest,
          operations,
        ),
      ).rejects.toMatchObject({ details: { reason: "isolation_unavailable" } });
      await expect(
        assertExecutionHostReadOwner(database.db, host.id, readRequest, [
          ...operations,
          EXECUTION_ISOLATION,
        ]),
      ).resolves.toBeUndefined();
      result = {
        generation: 1,
        processOutcome: "exited",
        exitCode: 0,
        signal: null,
        checkValidity: "notRequested",
        outputState: "sealed",
        objects: [],
        quiescence: "proved",
        isolationApplied: {
          version: 1,
          owner: workloadIntent.owner,
          target: workloadIntent.target,
          policyDigest: workspacePolicyDigest,
          authorityDigest,
          executionId: workloadExecutionId,
          driver: "darwin_seatbelt",
          class: "isolated",
          appliedAt: issuedAt,
        },
      } as const;
      receipt = {
        phase: "completed",
        operationId: "stageCRunWorkload",
        commandId: workloadCommandId,
        target: { kind: "workspace", handle, generation: 1 },
        owner: workloadRequest.owner,
        eventId: randomUUID(),
        streamId: randomUUID(),
        requestSha256: workloadDigest,
        outcomeSha256: workspaceEvidenceDigest({ result }),
        result,
        isolationRetirement: {
          version: 1,
          owner: workloadIntent.owner,
          target: workloadIntent.target,
          reason: "scope_empty",
          policyDigest: workspacePolicyDigest,
          executionId: workloadExecutionId,
          observedAt: issuedAt,
          evidenceDigest: retirementDigest,
        },
      } satisfies Extract<WorkspaceWorkloadReceipt, { phase: "completed" }>;

      await expect(
        workloadDb.transaction(async (tx) => {
          const workload = await getCommand(tx, workloadCommandId);
          if (!workload) throw new Error("Missing fixture workload");

          const replacementBoot = randomUUID();
          const establishPeer = async (peerStore: string): Promise<void> => {
            const capabilities = {
              capabilityEvidence: {
                evidenceVersion: 1, sourceMode: "direct", bootId: replacementBoot,
                storeId: peerStore, observedAt: issuedAt,
              },
              isolation: {
                version: 1, hostKey: host.hostKey, storeId: peerStore, bootId: replacementBoot,
                build: "fixture-build", os: "darwin", osVersion: "26.0", arch: "arm64",
                driver: "darwin_seatbelt", driverVersion: "1",
                profiles: [{ workloadClass: "workspace_command", workspace: "worktree", network: "none", hardLimits: [] }],
              },
            };
            await tx.execute(sql`UPDATE execution_hosts
              SET last_boot_id=${replacementBoot}, capabilities=capabilities || ${JSON.stringify(capabilities)}::jsonb
              WHERE id=${host.id}`);
          };
          await establishPeer(randomUUID());
          await expect(
            foldWorkspaceIsolationRetirement(tx, workload, host.hostKey, receipt),
          ).rejects.toMatchObject({ details: { reason: "isolation_unavailable" } });

          await establishPeer(store);
          await expect(
            tx.transaction(async (savepoint) => {
              await savepoint.update(executionIsolationBindings)
                .set({ stopRequestedAt: new Date() })
                .where(eq(executionIsolationBindings.id, workloadBindingId));
              await foldWorkspaceIsolationRetirement(savepoint, workload, host.hostKey, receipt);
            }),
          ).rejects.toBeInstanceOf(WorkspaceIsolationSettlementError);

          const event: dbSchema.ExecutionEvent = {
            id: receipt.eventId,
            source: "host",
            sourceKey: null,
            runId: run,
            executionHostId: host.id,
            eventStreamId: null,
            hostSequence: 1n,
            executionAssignmentId: assignment,
            assignmentEpoch: 1,
            runSessionIncarnationId: null,
            hostBootId: boot,
            hostSessionId: null,
            envelopeVersion: 1,
            eventType: WORKSPACE_TERMINAL_EVENT,
            payloadSchema: WORKSPACE_TERMINAL_EVENT,
            payload: { workspaceReceipt: receipt },
            payloadSha256: null,
            payloadBytes: null,
            occurredAt: new Date(issuedAt),
            receivedAt: new Date(issuedAt),
            runSequence: 1n,
            ingestDisposition: "accepted",
            ingestError: null,
          };
          await expect(tx.transaction(async (savepoint) => {
            const refusal = { code: "PRECONDITION", message: "Refused", details: { reason: "isolation_unavailable" } };
            const rejected = {
              phase: "rejected",
              commandId: receipt.commandId,
              operationId: receipt.operationId,
              target: receipt.target,
              owner: receipt.owner,
              eventId: receipt.eventId,
              streamId: receipt.streamId,
              requestSha256: receipt.requestSha256,
              outcomeSha256: workspaceEvidenceDigest({ refusal }),
              refusal,
              isolationRetirement: receipt.isolationRetirement,
            };
            const rejectedEvent = { ...event, payload: { workspaceReceipt: rejected } };
            await applyWorkspaceEvidence(savepoint, rejectedEvent);
            await applyWorkspaceEvidence(savepoint, rejectedEvent);
            await expect(applyWorkspaceEvidence(savepoint, event)).rejects.toBeInstanceOf(ExecutionEventProjectionError);
            await expect(applyWorkspaceEvidence(savepoint, {
              ...event,
              payload: { workspaceReceipt: {
                ...rejected, isolationRetirement: { ...receipt.isolationRetirement, evidenceDigest: "e".repeat(64) },
              } },
            })).rejects.toBeInstanceOf(WorkspaceIsolationSettlementError);
            throw rollback;
          })).rejects.toBe(rollback);
          await applyWorkspaceEvidence(tx, event);
          const [historical] = await tx.select().from(executionIsolationBindings)
            .where(eq(executionIsolationBindings.id, workloadBindingId));
          expect(historical).toMatchObject({
            state: "retired", appliedAt: null, appliedDigest: null, driver: null,
            executionId: workloadExecutionId, retirementDigest,
          });
          expect(await getCommand(tx, workload.id)).toMatchObject({
            state: "succeeded",
            result: { ...result, eventId: receipt.eventId, outcomeSha256: receipt.outcomeSha256,
              isolationRetirement: receipt.isolationRetirement },
          });
          await applyWorkspaceEvidence(tx, event);
          const changedResult = { ...result, isolationApplied: { ...result.isolationApplied,
            appliedAt: new Date(Date.parse(issuedAt) - 1).toISOString() } };
          await expect(applyWorkspaceEvidence(tx, {
            ...event,
            payload: { workspaceReceipt: {
              ...receipt, result: changedResult, outcomeSha256: workspaceEvidenceDigest({ result: changedResult }),
            } },
          })).rejects.toBeInstanceOf(ExecutionEventProjectionError);
          throw rollback;
        }),
      ).rejects.toBe(rollback);

      await expect(
        workloadDb.transaction(async (tx) => {
          const workload = await getCommand(tx, workloadCommandId);

          if (!workload) throw new Error("Missing fixture workload");
          await tx
            .update(executionIsolationBindings)
            .set({
              claimToken: randomUUID(),
              claimExpiresAt: new Date(expiresAt),
            })
            .where(eq(executionIsolationBindings.id, workloadBindingId));
          await expect(
            foldWorkspaceIsolationRetirement(
              tx,
              workload,
              host.hostKey,
              receipt,
            ),
          ).rejects.toBeInstanceOf(WorkspaceIsolationSettlementError);
          await tx
            .update(executionIsolationBindings)
            .set({ claimToken: null, claimExpiresAt: null })
            .where(eq(executionIsolationBindings.id, workloadBindingId));
          await foldWorkspaceIsolationRetirement(
            tx,
            workload,
            host.hostKey,
            receipt,
          );
          expect(
            (await markSucceeded(tx, workload.id, workload.attempts, result))
              .changed,
          ).toBe(true);
          throw rollback;
        }),
      ).rejects.toBe(rollback);
      expect(
        (
          await database.pool.query(
            "SELECT state, applied_at, physical_retired_at FROM execution_isolation_bindings WHERE id=$1",
            [workloadBindingId],
          )
        ).rows,
      ).toEqual([
        { state: "pending", applied_at: null, physical_retired_at: null },
      ]);
      expect((await getCommand(workloadDb, workloadCommandId))?.state).toBe(
        "delivering",
      );
      await workloadDb.transaction(async (tx) => {
        const workload = await getCommand(tx, workloadCommandId);

        if (!workload) throw new Error("Missing fixture workload");
        await foldWorkspaceIsolationRetirement(
          tx,
          workload,
          host.hostKey,
          receipt,
        );
        expect(
          (await markSucceeded(tx, workload.id, workload.attempts, result))
            .changed,
        ).toBe(true);
      });
      expect(
        (
          await database.pool.query(
            "SELECT state, execution_id, applied_digest, retirement_digest FROM execution_isolation_bindings WHERE id=$1",
            [workloadBindingId],
          )
        ).rows,
      ).toEqual([
        {
          state: "retired",
          execution_id: workloadExecutionId,
          applied_digest: workspaceEvidenceDigest(result.isolationApplied),
          retirement_digest: retirementDigest,
        },
      ]);

      await workloadDb.transaction(async (tx) => {
        const workload = await getCommand(tx, workloadCommandId);

        if (!workload) throw new Error("Missing fixture workload");
        await foldWorkspaceIsolationRetirement(
          tx,
          workload,
          host.hostKey,
          receipt,
        );
        const retirement = receipt.isolationRetirement!;

        await expect(
          foldWorkspaceIsolationRetirement(tx, workload, host.hostKey, {
            ...receipt,
            isolationRetirement: {
              ...retirement,
              evidenceDigest: "e".repeat(64),
            },
          }),
        ).rejects.toBeInstanceOf(WorkspaceIsolationSettlementError);
      });
    }

    async function verifyWorkloadCompactionUpgrade(): Promise<void> {
      await database.pool.query(
        "UPDATE execution_commands SET completed_at=now()-interval '8 days' WHERE id=$1",
        [workloadCommandId],
      );
      const compact = `UPDATE execution_commands SET payload='{}', create_intent=NULL,
          request_canonical_json=NULL, receipt_evidence=NULL, result=NULL, last_error=NULL,
          retired_at=date_trunc('milliseconds',statement_timestamp()),
          updated_at=date_trunc('milliseconds',statement_timestamp())
        WHERE id=$1 RETURNING retired_at`;

      await expect(
        database.pool.query(compact, [workloadCommandId]),
      ).rejects.toMatchObject({ constraint: "workspace_prepare_command_immutable" });
      await upgradeMainTestDb(database, beforeWorkloadCompaction);
      const connection = await database.pool.connect();

      try {
        await connection.query("BEGIN");
        const { rows } = await connection.query<{ retired_at: Date }>(
          compact, [workloadCommandId],
        );

        await connection.query(
          "UPDATE execution_isolation_bindings SET isolation_intent=NULL, compacted_at=$2 WHERE id=$1",
          [workloadBindingId, rows[0].retired_at],
        );
        await connection.query("COMMIT");
      } finally {
        await connection.query("ROLLBACK");
        connection.release();
      }
      expect(
        (
          await database.pool.query(
            `SELECT c.payload, b.isolation_intent, b.state, b.retirement_digest,
               b.compacted_at = c.retired_at AS paired
             FROM execution_commands c JOIN execution_isolation_bindings b ON b.command_id = c.id
             WHERE c.id=$1`,
            [workloadCommandId],
          )
        ).rows,
      ).toEqual([{
        payload: {},
        isolation_intent: null,
        state: "retired",
        retirement_digest: retirementDigest,
        paired: true,
      }]);
    }

    async function verifySessionExpiryCompactionAndDrain(): Promise<void> {
      const owner = {
        kind: "acp_session",
        commandId: command,
        runId: run,
        assignmentId: assignment,
        assignmentEpoch: 1,
        slot: "default",
      };
      // The retry deadline stays later than the intent to prove that reconciliation
      // time cannot extend the window for starting another effect.
      const [deadline] = (
        await database.pool.query<{ expires_at: Date }>(
          "SELECT clock_timestamp() + interval '3 seconds' AS expires_at",
        )
      ).rows;
      const isolationIntent = {
        version: 1,
        policy: runtime,
        policyDigest,
        authorityDigest,
        owner,
        target: {
          hostKey: host.hostKey,
          storeId: store,
          bootId: boot,
          capabilityDigest,
          workspace: { id: handle, generation: 1 },
        },
        expiresAt: deadline.expires_at.toISOString(),
      };
      const request = canonicalCommandJson({
        command: { id: command, kind: "session.create" },
        fence: {
          hostKey: host.hostKey,
          runId: run,
          assignmentId: assignment,
          assignmentEpoch: 1,
        },
        payload: {
          sessionName: "default",
          executionWorkspaceId: handle,
          isolationIntent,
        },
      });
      const requestDigest = createHash("sha256").update(request).digest("hex");
      const ownerTurn = randomUUID();
      const createIntent = {
        version: 1,
        owner: { variant: "agent", turnId: ownerTurn, promptOrdinal: 0 },
        operationKey: `agent-create:${ownerTurn}:0`,
        generation: 0,
        supersedesCommandId: null,
        sessionFallback: false,
        requestCanonicalJson: request,
        requestSha256: requestDigest,
        isolationIntent,
      };
      const insertCommand = `INSERT INTO execution_commands(id,run_id,execution_assignment_id,execution_host_id,
        assignment_epoch,kind,max_attempts,create_intent)
        VALUES ($1,$2,$3,$4,1,'session.create',3,$5)`;
      const commandArgs = [command, run, assignment, host.id, createIntent];

      await expect(
        database.pool.query(insertCommand, commandArgs),
      ).rejects.toMatchObject({
        constraint: "isolation_binding_required",
      });

      const connection = await database.pool.connect();

      try {
        const insertBinding = `INSERT INTO execution_isolation_bindings(id,owner_kind,command_id,run_id,assignment_id,
          assignment_epoch,execution_host_id,host_key,host_store_id,host_boot_id,capability_digest,workspace_handle,workspace_generation,slot_key,session_name,
          create_generation,policy_digest,authority_digest,request_digest,isolation_intent,state,retry_deadline_at)
          VALUES ($1,'acp_session',$2,$3,$4,1,$5,$6,$7,$8,$9,$15,1,'default','default',0,$10,$11,$12,$13,'pending',$14)`;

        await connection.query("BEGIN");
        await connection.query(insertCommand, commandArgs);
        await connection.query(insertBinding, [
          binding,
          command,
          run,
          assignment,
          host.id,
          host.hostKey,
          store,
          boot,
          capabilityDigest,
          policyDigest,
          authorityDigest,
          requestDigest,
          isolationIntent,
          expiresAt,
          handle,
        ]);
        await connection.query("COMMIT");

        const insertIncarnation = `INSERT INTO run_session_incarnations(id,run_session_id,run_id,execution_assignment_id,
          assignment_epoch,execution_host_id,host_session_id,host_boot_id,state,origin)
          VALUES($1,$2,$3,$4,1,$5,$6,$7,'created','native')`;
        const incarnationArgs = [
          incarnation,
          session,
          run,
          assignment,
          host.id,
          hostSession,
          boot,
        ];

        await expect(
          connection.query(insertIncarnation, incarnationArgs),
        ).rejects.toMatchObject({
          constraint: "isolation_binding_application_required",
        });
        const apply = `UPDATE execution_isolation_bindings SET state='applied', execution_id=$2,
          incarnation_id=$3, driver='darwin_seatbelt', applied_digest=$4, applied_at=now() WHERE id=$1`;
        const applyParams = [binding, scope, incarnation, appliedDigest];

        await connection.query("BEGIN");
        await connection.query(insertIncarnation, incarnationArgs);
        await connection.query(
          "UPDATE workspaces SET workspace_generation=2 WHERE id=$1",
          [workspace],
        );
        await expect(
          connection.query(apply, applyParams),
        ).rejects.toMatchObject({ constraint: "isolation_binding_address" });
        await connection.query("ROLLBACK");
        await connection.query("BEGIN");
        await connection.query(insertIncarnation, incarnationArgs);
        await connection.query(
          "UPDATE execution_hosts SET capabilities=jsonb_set(capabilities,'{capabilityEvidence,storeId}',to_jsonb($2::text)) WHERE id=$1",
          [host.id, randomUUID()],
        );
        await expect(
          connection.query(apply, applyParams),
        ).rejects.toMatchObject({ constraint: "isolation_binding_address" });
        await connection.query("ROLLBACK");
        await connection.query("BEGIN");
        await connection.query(insertIncarnation, incarnationArgs);
        await connection.query(apply, applyParams);
        await connection.query("COMMIT");

        const effects = [
          "session.prompt",
          "session.input",
          "session.steer",
        ] as const;
        const enqueue = (kind: (typeof effects)[number], id: string) => {
          const prompt = kind === "session.prompt";
          const fence = {
            runId: run,
            assignmentId: assignment,
            assignmentEpoch: 1,
          };
          const canonical = canonicalCommandJson({
            requestVersion: 2,
            command: { id, kind },
            fence,
            target: { hostSessionId: hostSession },
            payload: { prompt: "Check" },
          });
          const reference = {
            ...fence,
            version: 1,
            variant: "initial",
            runSessionId: session,
            incarnationId: incarnation,
            turnId: ownerTurn,
            promptOrdinal: 0,
          };

          return connection.query(
            `INSERT INTO execution_commands(id,run_id,execution_assignment_id,execution_host_id,assignment_epoch,
             kind,target_session_id,max_attempts,owner_kind,owner_ref,logical_operation_key,request_schema,
             request_sha256,request_canonical_json)
             VALUES($1,$2,$3,$4,1,$5,$6,3,$7,$8,$9,$10,$11,$12)`,
            [
              id,
              run,
              assignment,
              host.id,
              kind,
              hostSession,
              ...(prompt
                ? [
                    "agent_turn",
                    reference,
                    id,
                    "maister.command.request.v2",
                    createHash("sha256").update(canonical).digest("hex"),
                    canonical,
                  ]
                : [null, null, null, null, null, null]),
            ],
          );
        };
        const deliver = (id: string) =>
          connection.query(
            "UPDATE execution_commands SET state='delivering', attempts=attempts+1, delivering_since=clock_timestamp() WHERE id=$1",
            [id],
          );
        const queued = effects.map(() => randomUUID());

        for (const [index, kind] of effects.entries())
          await enqueue(kind, queued[index]);
        const retry = randomUUID();

        await enqueue("session.input", retry);
        expect((await deliver(retry)).rowCount).toBe(1);
        // Keep the transaction open across the deadline so transaction time cannot authorize delivery.
        await connection.query("BEGIN");
        await connection.query(
          "SELECT pg_sleep(greatest(0,extract(epoch FROM $1::timestamptz-clock_timestamp())))",
          [isolationIntent.expiresAt],
        );
        const expired = {
          constraint: "isolation_binding_application_required",
        };

        await connection.query("SAVEPOINT expired_effect");
        for (const [index, kind] of effects.entries()) {
          await expect(enqueue(kind, randomUUID())).rejects.toMatchObject(
            expired,
          );
          await connection.query("ROLLBACK TO expired_effect");
          await expect(deliver(queued[index])).rejects.toMatchObject(expired);
          await connection.query("ROLLBACK TO expired_effect");
        }
        await expect(deliver(retry)).rejects.toMatchObject(expired);
        await connection.query("ROLLBACK");
        expect(
          (
            await connection.query(
              "UPDATE execution_commands SET state='succeeded',completed_at=clock_timestamp() WHERE id=$1",
              [retry],
            )
          ).rowCount,
        ).toBe(1);

        await expect(
          connection.query(
            "UPDATE execution_isolation_bindings SET applied_digest=$2 WHERE id=$1",
            [binding, retirementDigest],
          ),
        ).rejects.toMatchObject({ constraint: "isolation_binding_immutable" });
        await connection.query("UPDATE runs SET status='Done' WHERE id=$1", [
          run,
        ]);
        await connection.query(
          "UPDATE execution_commands SET state='succeeded',completed_at=now()-interval '8 days' WHERE id=$1",
          [command],
        );
        await verifyWorkloadCompactionUpgrade();
        const compactCommand = `UPDATE execution_commands SET create_intent=NULL,
          retired_at=date_trunc('milliseconds',statement_timestamp()),updated_at=date_trunc('milliseconds',statement_timestamp())
          WHERE id=$1 RETURNING retired_at`;

        // Rolling back admission retains this live owner's obligations and writer floor.
        await connection.query(
          "UPDATE platform_runtime_settings SET isolation_admission_state='drain' WHERE id='singleton'",
        );
        await expect(
          connection.query(insertRun, [
            randomUUID(),
            project.id,
            {
              slots: [decision],
              workspace: { ...decision, slot: "workspace_command" },
            },
          ]),
        ).rejects.toMatchObject({ constraint: "isolation_admission_disabled" });
        await expect(
          connection.query(compactCommand, [command]),
        ).rejects.toMatchObject({
          constraint: "isolation_binding_retirement_required",
        });
        await connection.query(
          "UPDATE execution_isolation_bindings SET state='retiring',stop_requested_at=now() WHERE id=$1",
          [binding],
        );
        await expect(
          connection.query(
            "UPDATE execution_isolation_bindings SET state='applied' WHERE id=$1",
            [binding],
          ),
        ).rejects.toMatchObject({
          constraint: "isolation_binding_lifecycle_ck",
        });
        await connection.query(
          `UPDATE execution_isolation_bindings SET state='retired',retirement_kind='scope_empty',
          retirement_digest=$2,physical_retired_at=now() WHERE id=$1`,
          [binding, retirementDigest],
        );
        await expect(
          connection.query(
            "DELETE FROM execution_isolation_bindings WHERE id=$1",
            [binding],
          ),
        ).rejects.toMatchObject({ constraint: "isolation_binding_immutable" });

        const interrupted = await database.pool.connect();

        try {
          await interrupted.query("BEGIN");
          expect(
            (await interrupted.query(compactCommand, [command])).rowCount,
          ).toBe(1);
        } finally {
          // Simulate worker loss between the two compaction writes.
          interrupted.release(true);
        }
        const retained = await connection.query(
          `SELECT b.state, b.retirement_digest, b.isolation_intent IS NOT NULL AS intent,
             c.create_intent IS NOT NULL AS original, c.retired_at
           FROM execution_isolation_bindings b JOIN execution_commands c ON c.id=b.command_id
           WHERE b.id=$1 FOR UPDATE`,
          [binding],
        );

        expect(retained.rows).toEqual([
          {
            state: "retired",
            retirement_digest: retirementDigest,
            intent: true,
            original: true,
            retired_at: null,
          },
        ]);
        await connection.query("BEGIN");
        const retired = await connection.query<{ retired_at: Date }>(
          compactCommand,
          [command],
        );

        await connection.query(
          "UPDATE execution_isolation_bindings SET isolation_intent=NULL,compacted_at=$2 WHERE id=$1",
          [binding, retired.rows[0].retired_at],
        );
        await connection.query("COMMIT");
        expect(
          (
            await connection.query(
              "SELECT state,policy_digest,isolation_intent FROM execution_isolation_bindings WHERE id=$1",
              [binding],
            )
          ).rows,
        ).toEqual([
          {
            state: "retired",
            policy_digest: policyDigest,
            isolation_intent: null,
          },
        ]);
      } finally {
        await connection.query("ROLLBACK");
        connection.release();
      }

      await database.pool.query(
        "UPDATE platform_runtime_settings SET isolation_admission_state='active' WHERE id='singleton'",
      );
      await proveTaskCapture(database, host.id, runtime);
      await proveSettingEditLedger(database);
      await database.pool.query(updateSettings, [project.id, null, 2]);
      await database.pool.query(
        "UPDATE platform_runtime_settings SET isolation_admission_state='drain' WHERE id='singleton'",
      );
      await expect(
        database.pool.query(
          "UPDATE platform_runtime_settings SET isolation_admission_state='prepare' WHERE id='singleton'",
        ),
      ).rejects.toMatchObject({ constraint: "isolation_settings_immutable" });
      await migrate(database.db, { migrationsFolder: "./lib/db/migrations" });
      expect(
        (
          await database.pool.query(
            "SELECT isolation_admission_state FROM platform_runtime_settings WHERE id='singleton'",
          )
        ).rows,
      ).toEqual([{ isolation_admission_state: "drain" }]);
    }

    await preparePlatform();
    await verifyAdmissionAndUnsentRetirement();
    await verifyReadOwnershipAndStaleBoot();
    await verifySessionExpiryCompactionAndDrain();
  }, 120_000);

  describe("0545 negative capture immutability and check constraints", () => {
    it("enforces isolation_capture_immutable across runs, task_launch_requests, and task_launch_intents", async () => {
      const database = await startMainPostgresTestDb({
        databaseName: "execution_isolation_negative_immutable",
      });

      try {
        await declareCurrentTestDatabaseWriter(database);
        await database.pool.query(
          "INSERT INTO platform_runtime_settings(id) VALUES('singleton') ON CONFLICT (id) DO NOTHING",
        );
        await database.pool.query(
          "UPDATE platform_runtime_settings SET isolation_admission_state='active' WHERE id='singleton'",
        );
        const project = await seedProjectRow(database.db);
        const host = await seedLocalHost(database.db);
        const userId = randomUUID();
        const taskId = randomUUID();
        const runnerId = randomUUID();
        const runnerProfile = testRunnerSnapshot(runnerId);

        await database.pool.query(
          "INSERT INTO users(id, email, role) VALUES($1, $2, 'admin')",
          [userId, `${userId}@fixture.test`],
        );
        await database.pool.query(
          "INSERT INTO tasks(id, project_id, number, title, prompt) VALUES($1, $2, 1, 'T38 task', 'T38 prompt')",
          [taskId, project.id],
        );
        await database.pool.query(
          "INSERT INTO platform_acp_runners(id, adapter, capability_agent, model, provider) VALUES($1, $2, $3, $4, $5)",
          [
            runnerId,
            runnerProfile.adapter,
            runnerProfile.capabilityAgent,
            runnerProfile.model,
            runnerProfile.provider,
          ],
        );
        const policy: EffectiveIsolationPolicy = {
          version: 1,
          workspace: "none",
          network: "none",
          destinationIds: [],
          serviceIds: [],
          toolIds: [],
          mcpIds: [],
          readOnlyRootIds: [],
          writableRootIds: [],
          limits: {
            timeoutMs: 60_000,
            memoryBytes: 1_073_741_824,
            cpuMillicores: 1000,
            processes: 16,
          },
          hardLimits: [],
        };
        const policyDigest = isolationPolicyDigest(policy);
        const digest = "a".repeat(64);
        const decision = {
          version: 1,
          slot: "default",
          runnerId,
          required: false,
          policy,
          policyDigest,
          sourceRevisions: {
            platform: 0,
            project: { id: project.id, revision: 0 },
            runner: { id: runnerId, revision: 0 },
            authorityDigest: digest,
          },
        };
        const { requestWitness, sourceWitness, settings, input } =
          makeLegacyTaskPayload({
            projectId: project.id,
            taskId,
            userId,
            hostId: host.id,
            runnerId,
            digest,
          });
        const capturedSettings = {
          ...settings,
          sessions: settings.sessions.map((session) => ({
            ...session,
            isolationDecision: decision,
          })),
          isolationWorkspaceDecision: null,
        };
        const capturedRequestWitness = {
          ...requestWitness,
          isolation: {
            version: 1,
            workspace: null,
            slots: [
              {
                slot: decision.slot,
                sourceRevisions: decision.sourceRevisions,
                decisionDigest: createHash("sha256")
                  .update(canonicalCommandJson(decision))
                  .digest("hex"),
              },
            ],
          },
        };
        const requestId = randomUUID();
        const runId = randomUUID();
        const scratchRunId = randomUUID();

        const writerClient = await database.pool.connect();

        try {
          await writerClient.query(
            "SELECT set_config('maister.stage_d_placement_writer', 'v1', false)",
          );
          await writerClient.query(
            `INSERT INTO task_launch_requests
              (id, project_id, task_id, principal_kind, principal_id, operation, request_key,
               payload_digest, state, reservation_lane, state_version, policy_version, policy_kind,
               requested_at, request_witness, source_witness, isolation_capture_version)
             VALUES ($1, $2, $3, 'session_user', $4, 'launch', $1, $5, 'accepted', 'concurrent',
                     1, 2, 'anyEligible', now(), $6, $7, 1)`,
            [
              requestId,
              project.id,
              taskId,
              userId,
              digest,
              capturedRequestWitness,
              sourceWitness,
            ],
          );
          await writerClient.query(
            `INSERT INTO task_launch_intents
              (id, project_id, task_id, principal_kind, principal_id, actor_user_id, launch_source,
               operation, request_key, payload_digest, task_revision, input_revision, input_digest,
               input_snapshot, settings_digest, settings_snapshot, basis, reservation_lane, state,
               isolation_capture_version, due_at)
             VALUES ($1, $2, $3, 'session_user', $4, $4, 'web', 'launch', $1, $5, 0, 1, $5, $6, $5, $7, $8,
                     'concurrent', 'queued', 1, now())`,
            [
              requestId,
              project.id,
              taskId,
              userId,
              digest,
              input,
              capturedSettings,
              { kind: "manual", userId },
            ],
          );
          await writerClient.query(
            `INSERT INTO flow_revisions
              (id, flow_ref_id, source, version_label, resolved_revision, manifest_digest,
               manifest, schema_version, installed_path)
             VALUES ('fixture-revision', 'fixture-flow', 'local', 'v1', 'fixture', $1,
                     '{"schemaVersion":1,"name":"Fixture","nodes":[]}'::jsonb, 1, '/tmp/fixture-flow')
             ON CONFLICT (id) DO NOTHING`,
            [digest],
          );
          await writerClient.query(
            `INSERT INTO flows
              (id, project_id, flow_ref_id, source, version, installed_path, manifest,
               schema_version, enabled_revision_id, enablement_state, trust_status)
             VALUES ('fixture-flow', $1, 'fixture-flow', 'local', 'v1', '/tmp/fixture-flow',
                     '{"schemaVersion":1,"name":"Fixture","nodes":[]}'::jsonb, 1,
                     'fixture-revision', 'Enabled', 'trusted')
             ON CONFLICT (id) DO NOTHING`,
            [project.id],
          );
          await writerClient.query(
            `UPDATE task_launch_intents
             SET state='preparing', state_version=2, lease_token=$2, lease_expires_at=now() + interval '1 minute'
             WHERE id=$1`,
            [requestId, randomUUID()],
          );
          await writerClient.query(
            `INSERT INTO runs
              (id, project_id, task_id, task_launch_intent_id, run_kind, status, flow_version,
               flow_revision, flow_id, flow_revision_id, execution_policy,
               resolved_capability_set, task_admission_snapshot,
               isolation_capture_version, isolation_decisions)
             VALUES ($1, $2, $3, $4, 'flow', 'Pending', 'v1', 'fixture-revision',
                     'fixture-flow', 'fixture-revision', $5, $6, $7, 1, NULL)`,
            [
              runId,
              project.id,
              taskId,
              requestId,
              capturedSettings.executionPolicy,
              capturedSettings.resolvedCapabilitySet,
              {
                version: 2,
                policyVersion: 2,
                mode: "manual",
                basis: "manual",
                intentId: requestId,
                inputRevision: 1,
                evidenceSha: sourceWitness.commit,
                evidenceTarget: capturedSettings.baseBranch,
                qualificationId: null,
                qualificationRevision: null,
                parent: null,
              },
            ],
          );
          await writerClient.query(
            `INSERT INTO runs
              (id, project_id, run_kind, status, flow_version, flow_revision,
               isolation_capture_version, isolation_decisions)
             VALUES ($1, $2, 'scratch', 'Running', 'scratch', 'manual', 1, $3)`,
            [scratchRunId, project.id, { slots: [decision], workspace: null }],
          );

          await expect(
            writerClient.query(
              "UPDATE runs SET isolation_capture_version=2 WHERE id=$1",
              [runId],
            ),
          ).rejects.toMatchObject({ constraint: "isolation_capture_immutable" });
          await expect(
            writerClient.query(
              "UPDATE runs SET isolation_decisions=$2 WHERE id=$1",
              [
                scratchRunId,
                { slots: [{ ...decision, required: true }], workspace: null },
              ],
            ),
          ).rejects.toMatchObject({ constraint: "isolation_capture_immutable" });
          await expect(
            writerClient.query(
              "UPDATE runs SET task_launch_intent_id=NULL WHERE id=$1",
              [runId],
            ),
          ).rejects.toMatchObject({ constraint: "isolation_capture_immutable" });
          await expect(
            writerClient.query(
              "UPDATE runs SET project_id=$2 WHERE id=$1",
              [runId, project.id],
            ),
          ).resolves.toBeDefined();
          const otherProject = await seedProjectRow(database.db);
          await expect(
            writerClient.query(
              "UPDATE runs SET project_id=$2 WHERE id=$1",
              [runId, otherProject.id],
            ),
          ).rejects.toMatchObject({ constraint: "isolation_capture_immutable" });
          const pendingReqId = randomUUID();
          const queuedIntentId = randomUUID();

          await writerClient.query(
            `INSERT INTO task_launch_requests
              (id, project_id, task_id, principal_kind, principal_id, operation, request_key,
               payload_digest, state, reservation_lane, state_version, policy_version, policy_kind,
               requested_at, source_deadline, request_witness, isolation_capture_version)
             VALUES ($1, $2, $3, 'session_user', $4, 'launch', $1, $5, 'pending_source', 'concurrent',
                     1, 2, 'anyEligible', now(), now() + interval '5 minutes', $6, 1)`,
            [
              pendingReqId,
              project.id,
              taskId,
              userId,
              digest,
              capturedRequestWitness,
            ],
          );
          await expect(
            writerClient.query(
              "UPDATE task_launch_requests SET state='accepted', state_version=2, source_witness=$2, isolation_capture_version=2 WHERE id=$1",
              [pendingReqId, sourceWitness],
            ),
          ).rejects.toMatchObject({ constraint: "isolation_capture_immutable" });

          await writerClient.query(
            `INSERT INTO task_launch_requests
              (id, project_id, task_id, principal_kind, principal_id, operation, request_key,
               payload_digest, state, reservation_lane, state_version, policy_version, policy_kind,
               requested_at, request_witness, source_witness, isolation_capture_version)
             VALUES ($1, $2, $3, 'session_user', $4, 'launch', $1, $5, 'accepted', 'concurrent',
                     1, 2, 'anyEligible', now(), $6, $7, 1)`,
            [
              queuedIntentId,
              project.id,
              taskId,
              userId,
              digest,
              capturedRequestWitness,
              sourceWitness,
            ],
          );
          await writerClient.query(
            `INSERT INTO task_launch_intents
              (id, project_id, task_id, principal_kind, principal_id, actor_user_id, launch_source,
               operation, request_key, payload_digest, task_revision, input_revision, input_digest,
               input_snapshot, settings_digest, settings_snapshot, basis, reservation_lane, state,
               isolation_capture_version, due_at)
             VALUES ($1, $2, $3, 'session_user', $4, $4, 'web', 'launch', $1, $5, 0, 1, $5, $6, $5, $7, $8,
                     'concurrent', 'queued', 1, now())`,
            [
              queuedIntentId,
              project.id,
              taskId,
              userId,
              digest,
              input,
              capturedSettings,
              { kind: "manual", userId },
            ],
          );
          await expect(
            writerClient.query(
              "UPDATE task_launch_intents SET state='preparing', state_version=2, lease_token=$2, lease_expires_at=now() + interval '1 minute', isolation_capture_version=2 WHERE id=$1",
              [queuedIntentId, randomUUID()],
            ),
          ).rejects.toMatchObject({ constraint: "isolation_capture_immutable" });
        } finally {
          writerClient.release(true);
        }
      } finally {
        await database.stop();
      }
    }, 120_000);

    it("rejects invalid rows across all 0545 policy, capture, binding, and setting-edit check constraints", async () => {
      const database = await startMainPostgresTestDb({
        databaseName: "execution_isolation_negative_checks",
      });

      try {
        await declareCurrentTestDatabaseWriter(database);
        await database.pool.query(
          "INSERT INTO platform_runtime_settings(id) VALUES('singleton') ON CONFLICT (id) DO NOTHING",
        );
        await database.pool.query(
          "UPDATE platform_runtime_settings SET isolation_admission_state='active' WHERE id='singleton'",
        );
        const project = await seedProjectRow(database.db);
        const host = await seedLocalHost(database.db);
        const userId = randomUUID();
        const taskId = randomUUID();
        const runnerId = randomUUID();
        const runnerProfile = testRunnerSnapshot(runnerId);

        await database.pool.query(
          "INSERT INTO users(id, email, role) VALUES($1, $2, 'admin')",
          [userId, `${userId}@fixture.test`],
        );
        await database.pool.query(
          "INSERT INTO tasks(id, project_id, number, title, prompt) VALUES($1, $2, 1, 'T38 task', 'T38 prompt')",
          [taskId, project.id],
        );
        await database.pool.query(
          "INSERT INTO platform_acp_runners(id, adapter, capability_agent, model, provider) VALUES($1, $2, $3, $4, $5)",
          [
            runnerId,
            runnerProfile.adapter,
            runnerProfile.capabilityAgent,
            runnerProfile.model,
            runnerProfile.provider,
          ],
        );
        const digest = "a".repeat(64);
        const runId = randomUUID();
        const assignmentId = randomUUID();
        const commandId = randomUUID();
        const bootId = randomUUID();
        const wsId = randomUUID();
        const wsHandle = `ws_${wsId.replaceAll("-", "")}`;
        const runtimePolicy: EffectiveIsolationPolicy = {
          version: 1,
          workspace: "none",
          network: "none",
          destinationIds: [],
          serviceIds: [],
          toolIds: [],
          mcpIds: [],
          readOnlyRootIds: [],
          writableRootIds: [],
          limits: {
            timeoutMs: 60_000,
            memoryBytes: 1_073_741_824,
            cpuMillicores: 1000,
            processes: 16,
          },
          hardLimits: [],
        };
        const policyDigest = isolationPolicyDigest(runtimePolicy);
        const decision = {
          version: 1,
          slot: "default",
          runnerId: null,
          required: true,
          policy: runtimePolicy,
          policyDigest,
          sourceRevisions: {
            platform: 0,
            project: { id: project.id, revision: 0 },
            runner: null,
            authorityDigest: digest,
          },
        };

        await database.pool.query(
          `UPDATE execution_hosts
           SET last_boot_id=$2,
               capabilities=capabilities || jsonb_build_object('capabilityEvidence', jsonb_build_object('storeId', 'store-neg', 'bootId', $2::text))
           WHERE id=$1`,
          [host.id, bootId],
        );
        await database.pool.query(
          `INSERT INTO runs (id, project_id, run_kind, status, flow_version, flow_revision,
             isolation_capture_version, isolation_decisions)
           VALUES ($1, $2, 'scratch', 'Running', 'scratch', 'manual', 1, $3)`,
          [runId, project.id, { slots: [decision], workspace: null }],
        );
        await database.pool.query(
          `INSERT INTO execution_assignments (id, run_id, execution_host_id, epoch, state, placement_reason, execution_workspace_id)
           VALUES ($1, $2, $3, 1, 'active', 'launch', $4)`,
          [assignmentId, runId, host.id, wsHandle],
        );
        await database.pool.query(
          "UPDATE runs SET execution_assignment_id=$1 WHERE id=$2",
          [assignmentId, runId],
        );
        await database.pool.query(
          `INSERT INTO workspaces (id, run_id, project_id, branch, ownership_kind, execution_host_id,
             preparation_assignment_id, workspace_generation, workspace_materialization_generation,
             workspace_input_digest, execution_workspace_id)
           VALUES ($1, $2, $3, 'fixture', 'host_owned', $4, $5, 1, 1, $6, $7)`,
          [wsId, runId, project.id, host.id, assignmentId, digest, wsHandle],
        );
        const owner = {
          kind: "acp_session",
          commandId,
          runId,
          assignmentId,
          assignmentEpoch: 1,
          slot: "default",
        };
        const validIntent = {
          version: 1,
          policy: runtimePolicy,
          policyDigest,
          authorityDigest: digest,
          owner,
          target: {
            hostKey: host.hostKey,
            storeId: "store-neg",
            bootId,
            capabilityDigest: digest,
            workspace: { id: wsHandle, generation: 1 },
          },
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
        };
        const reqCanonical = canonicalCommandJson({
          command: { id: commandId, kind: "session.create" },
          fence: {
            hostKey: host.hostKey,
            runId,
            assignmentId,
            assignmentEpoch: 1,
          },
          payload: {
            sessionName: "default",
            executionWorkspaceId: wsHandle,
            isolationIntent: validIntent,
          },
        });
        const reqDigest = createHash("sha256").update(reqCanonical).digest("hex");
        const ownerTurn = randomUUID();
        const ownerTurn2 = randomUUID();
        const cmdCreateIntent = {
          version: 1,
          owner: { variant: "agent", turnId: ownerTurn, promptOrdinal: 0 },
          operationKey: `agent-create:${ownerTurn}:0`,
          generation: 0,
          supersedesCommandId: null,
          sessionFallback: false,
          requestCanonicalJson: reqCanonical,
          requestSha256: reqDigest,
          isolationIntent: validIntent,
        };
        const negGenCmdId = randomUUID();
        const negGenIntent = {
          ...validIntent,
          owner: { ...owner, commandId: negGenCmdId },
        };
        const negGenCanonical = canonicalCommandJson({
          command: { id: negGenCmdId, kind: "session.create" },
          fence: {
            hostKey: host.hostKey,
            runId,
            assignmentId,
            assignmentEpoch: 1,
          },
          payload: {
            sessionName: "",
            executionWorkspaceId: wsHandle,
            isolationIntent: negGenIntent,
          },
        });
        const negGenDigest = createHash("sha256")
          .update(negGenCanonical)
          .digest("hex");

        const negCreateIntent = {
          ...cmdCreateIntent,
          owner: { variant: "agent", turnId: ownerTurn2, promptOrdinal: 0 },
          operationKey: `agent-create:${ownerTurn2}:0`,
          generation: 0,
          requestCanonicalJson: negGenCanonical,
          requestSha256: negGenDigest,
          isolationIntent: negGenIntent,
        };
        const withBindingCommand = async (
          cmdId: string,
          intentArg: typeof cmdCreateIntent,
          fn: (client: { query: typeof database.pool.query }) => Promise<void>,
        ) => {
          const client = await database.pool.connect();

          try {
            await client.query("BEGIN");
            await client.query(
              `INSERT INTO execution_commands (id, run_id, execution_assignment_id, execution_host_id, assignment_epoch,
                 kind, target_session_id, max_attempts, create_intent)
               VALUES ($1, $2, $3, $4, 1, 'session.create', 'default', 3, $5)`,
              [cmdId, runId, assignmentId, host.id, intentArg],
            );
            await fn(client);
          } finally {
            await client.query("ROLLBACK");
            client.release();
          }
        };

        await expect(
          database.pool.query(
            "UPDATE platform_runtime_settings SET isolation_policy=$1, isolation_revision=1 WHERE id='singleton'",
            [JSON.stringify({ unexpected: true })],
          ),
        ).rejects.toMatchObject({ constraint: "platform_isolation_policy_ck" });
        await expect(
          database.pool.query(
            "UPDATE platform_runtime_settings SET isolation_admission_state='bogus' WHERE id='singleton'",
          ),
        ).rejects.toMatchObject({ constraint: "platform_isolation_state_ck" });
        await expect(
          database.pool.query(
            "UPDATE projects SET isolation_policy=$2, isolation_revision=1 WHERE id=$1",
            [project.id, JSON.stringify({ unexpected: true })],
          ),
        ).rejects.toMatchObject({ constraint: "projects_isolation_policy_ck" });
        await expect(
          database.pool.query(
            "UPDATE platform_acp_runners SET isolation_policy=$2, isolation_revision=1 WHERE id=$1",
            [runnerId, JSON.stringify({ unexpected: true })],
          ),
        ).rejects.toMatchObject({ constraint: "runners_isolation_policy_ck" });

        await expect(
          database.pool.query(
            `INSERT INTO runs (id, project_id, run_kind, status, flow_version, flow_revision,
               isolation_capture_version, isolation_decisions)
             VALUES ($1, $2, 'scratch', 'Running', 'scratch', 'manual', 1, $3)`,
            [randomUUID(), project.id, { unexpected: true }],
          ),
        ).rejects.toMatchObject({ constraint: "runs_isolation_capture_ck" });

        const { requestWitness, sourceWitness, settings, input } =
          makeLegacyTaskPayload({
            projectId: project.id,
            taskId,
            userId,
            hostId: host.id,
            runnerId,
            digest,
          });
        const badReqId = randomUUID();
        const goodReqId = randomUUID();
        const stageDClient = await database.pool.connect();

        try {
          await stageDClient.query(
            "SELECT set_config('maister.stage_d_placement_writer', 'v1', false)",
          );
          await expect(
            stageDClient.query(
              `INSERT INTO task_launch_requests
                (id, project_id, task_id, principal_kind, principal_id, operation, request_key,
                 payload_digest, state, reservation_lane, state_version, policy_version, policy_kind,
                 requested_at, request_witness, source_witness, isolation_capture_version)
               VALUES ($1, $2, $3, 'session_user', $4, 'launch', $1, $5, 'accepted', 'concurrent',
                       1, 2, 'anyEligible', now(), $6, $7, 1)`,
              [
                badReqId,
                project.id,
                taskId,
                userId,
                digest,
                { ...requestWitness, isolation: { bad: true } },
                sourceWitness,
              ],
            ),
          ).rejects.toMatchObject({
            constraint: "task_launch_requests_isolation_capture_ck",
          });

          const validCaptureDecision = {
            version: 1,
            slot: "default",
            runnerId,
            required: false,
            policy: runtimePolicy,
            policyDigest,
            sourceRevisions: {
              platform: 0,
              project: { id: project.id, revision: 0 },
              runner: { id: runnerId, revision: 0 },
              authorityDigest: digest,
            },
          };
          const goodWitness = {
            ...requestWitness,
            isolation: {
              version: 1,
              workspace: null,
              slots: [
                {
                  slot: validCaptureDecision.slot,
                  sourceRevisions: validCaptureDecision.sourceRevisions,
                  decisionDigest: createHash("sha256")
                    .update(canonicalCommandJson(validCaptureDecision))
                    .digest("hex"),
                },
              ],
            },
          };

          await stageDClient.query(
            `INSERT INTO task_launch_requests
              (id, project_id, task_id, principal_kind, principal_id, operation, request_key,
               payload_digest, state, reservation_lane, state_version, policy_version, policy_kind,
               requested_at, request_witness, source_witness, isolation_capture_version)
             VALUES ($1, $2, $3, 'session_user', $4, 'launch', $1, $5, 'accepted', 'concurrent',
                     1, 2, 'anyEligible', now(), $6, $7, 1)`,
            [
              goodReqId,
              project.id,
              taskId,
              userId,
              digest,
              goodWitness,
              sourceWitness,
            ],
          );
          await expect(
            stageDClient.query(
              `INSERT INTO task_launch_intents
                (id, project_id, task_id, principal_kind, principal_id, actor_user_id, launch_source,
                 operation, request_key, payload_digest, task_revision, input_revision, input_digest,
                 input_snapshot, settings_digest, settings_snapshot, basis, reservation_lane, state,
                 isolation_capture_version, due_at)
               VALUES ($1, $2, $3, 'session_user', $4, $4, 'web', 'launch', $1, $5, 0, 1, $5, $6, $5, $7, $8,
                       'concurrent', 'queued', 1, now())`,
              [
                goodReqId,
                project.id,
                taskId,
                userId,
                digest,
                input,
                { ...settings, isolationWorkspaceDecision: { bad: true } },
                { kind: "manual", userId },
              ],
            ),
          ).rejects.toMatchObject({
            constraint: "task_launch_intents_isolation_capture_ck",
          });
        } finally {
          stageDClient.release(true);
        }

        await database.pool.query(
          `INSERT INTO execution_host_enrollments (host_id, instance_id, store_id)
           VALUES ($1, $2, 'store-neg')
           ON CONFLICT (host_id) DO NOTHING`,
          [host.id, randomUUID()],
        );
        await database.pool.query(
          `INSERT INTO execution_host_project_grants
            (host_id, project_id, revision, approved_by_user_id, repository_id, source_revision,
             binding_digest, applied_at, binding_ack_generation, binding_ack_action)
           VALUES ($1, $2, 1, $3, $2, '0', $4, now(), 1, 'install')
           ON CONFLICT DO NOTHING`,
          [host.id, project.id, userId, digest],
        );
        await expect(
          database.pool.query(
            `INSERT INTO project_host_operations
              (id, project_id, scoped_key, purpose, actor_user_id, execution_host_id, host_store_id,
               grant_revision, source_revision, request_digest, request_payload, state, max_attempts,
               next_attempt_at, deadline_at, isolation_capture_version, isolation_decision)
             VALUES ($1, $2, $6, 'dependency_setup', $3, $4, 'store-neg', 1, 0, $5, '{}'::jsonb,
                     'queued', 3, now(), now() + interval '1 minute', 1, NULL)`,
            [randomUUID(), project.id, userId, host.id, digest, "neg-scoped-key"],
          ),
        ).rejects.toMatchObject({ constraint: "project_host_operations_isolation_capture_ck" });

        await withBindingCommand(negGenCmdId, negCreateIntent, async (client) => {
          await expect(
            client.query(
              `INSERT INTO execution_isolation_bindings
                (id, owner_kind, command_id, run_id, assignment_id, assignment_epoch,
                 execution_host_id, host_key, host_store_id, host_boot_id, capability_digest,
                 workspace_handle, workspace_generation, slot_key, session_name, create_generation,
                 policy_digest, authority_digest, request_digest, isolation_intent, state, retry_deadline_at)
               VALUES ($1, 'acp_session', $2, $3, $4, 1, $5, $6, 'store-neg', $7, $8,
                       $9, 1, 'default', '', 0, $10, $8, $11, $12, 'pending', now() + interval '1 minute')`,
              [
                randomUUID(),
                negGenCmdId,
                runId,
                assignmentId,
                host.id,
                host.hostKey,
                bootId,
                digest,
                wsHandle,
                policyDigest,
                negGenDigest,
                negGenIntent,
              ],
            ),
          ).rejects.toMatchObject({ constraint: "isolation_binding_owner_ck" });
        });

        const badTargetCmdId = randomUUID();
        const badTargetTurn = randomUUID();
        const badTargetIntent = {
          ...validIntent,
          owner: { ...owner, commandId: badTargetCmdId },
          target: { ...validIntent.target, capabilityDigest: "not-sha256" },
        };
        const badTargetCanonical = canonicalCommandJson({
          command: { id: badTargetCmdId, kind: "session.create" },
          fence: {
            hostKey: host.hostKey,
            runId,
            assignmentId,
            assignmentEpoch: 1,
          },
          payload: {
            sessionName: "default",
            executionWorkspaceId: wsHandle,
            isolationIntent: badTargetIntent,
          },
        });
        const badTargetDigest = createHash("sha256")
          .update(badTargetCanonical)
          .digest("hex");
        const badTargetCreateIntent = {
          ...cmdCreateIntent,
          owner: { variant: "agent", turnId: badTargetTurn, promptOrdinal: 0 },
          operationKey: `agent-create:${badTargetTurn}:0`,
          generation: 0,
          requestCanonicalJson: badTargetCanonical,
          requestSha256: badTargetDigest,
          isolationIntent: badTargetIntent,
        };

        await withBindingCommand(badTargetCmdId, badTargetCreateIntent, async (client) => {
          await expect(
            client.query(
              `INSERT INTO execution_isolation_bindings
                (id, owner_kind, command_id, run_id, assignment_id, assignment_epoch,
                 execution_host_id, host_key, host_store_id, host_boot_id, capability_digest,
                 workspace_handle, workspace_generation, slot_key, session_name, create_generation,
                 policy_digest, authority_digest, request_digest, isolation_intent, state, retry_deadline_at)
               VALUES ($1, 'acp_session', $2, $3, $4, 1, $5, $6, 'store-neg', $7, 'not-sha256',
                       $8, 1, 'default', 'default', 0, $9, $10, $11, $12, 'pending', now() + interval '1 minute')`,
              [
                randomUUID(),
                badTargetCmdId,
                runId,
                assignmentId,
                host.id,
                host.hostKey,
                bootId,
                wsHandle,
                policyDigest,
                digest,
                badTargetDigest,
                badTargetIntent,
              ],
            ),
          ).rejects.toMatchObject({ constraint: "isolation_binding_target_ck" });
        });

        await withBindingCommand(commandId, cmdCreateIntent, async (client) => {
          await expect(
            client.query(
              `INSERT INTO execution_isolation_bindings
                (id, owner_kind, command_id, run_id, assignment_id, assignment_epoch,
                 execution_host_id, host_key, host_store_id, host_boot_id, capability_digest,
                 workspace_handle, workspace_generation, slot_key, session_name, create_generation,
                 policy_digest, authority_digest, request_digest, isolation_intent, driver, state, retry_deadline_at)
               VALUES ($1, 'acp_session', $2, $3, $4, 1, $5, $6, 'store-neg', $7, $8,
                       $9, 1, 'default', 'default', 0, $10, $8, $11, $12, 'darwin_seatbelt', 'pending', now() + interval '1 minute')`,
              [
                randomUUID(),
                commandId,
                runId,
                assignmentId,
                host.id,
                host.hostKey,
                bootId,
                digest,
                wsHandle,
                policyDigest,
                reqDigest,
                validIntent,
              ],
            ),
          ).rejects.toMatchObject({ constraint: "isolation_binding_application_ck" });
        });

        await withBindingCommand(commandId, cmdCreateIntent, async (client) => {
          await expect(
            client.query(
              `INSERT INTO execution_isolation_bindings
                (id, owner_kind, command_id, run_id, assignment_id, assignment_epoch,
                 execution_host_id, host_key, host_store_id, host_boot_id, capability_digest,
                 workspace_handle, workspace_generation, slot_key, session_name, create_generation,
                 policy_digest, authority_digest, request_digest, isolation_intent, hold_reason, state, retry_deadline_at)
               VALUES ($1, 'acp_session', $2, $3, $4, 1, $5, $6, 'store-neg', $7, $8,
                       $9, 1, 'default', 'default', 0, $10, $8, $11, $12, 'receipt_unavailable', 'pending', now() + interval '1 minute')`,
              [
                randomUUID(),
                commandId,
                runId,
                assignmentId,
                host.id,
                host.hostKey,
                bootId,
                digest,
                wsHandle,
                policyDigest,
                reqDigest,
                validIntent,
              ],
            ),
          ).rejects.toMatchObject({ constraint: "isolation_binding_lifecycle_ck" });
        });

        await expect(
          database.pool.query(
            `INSERT INTO execution_isolation_setting_edits (scope, owner_id, revision, actor_user_id, cleared)
             VALUES ('platform', 'not-singleton', 1, 'actor-1', false)`,
          ),
        ).rejects.toMatchObject({ constraint: "isolation_setting_edit_shape_ck" });
      } finally {
        await database.stop();
      }
    }, 120_000);
  });
});

const migrationsFolder = resolve("lib/db/migrations");

function makeLegacyTaskPayload(args: {
  projectId: string;
  taskId: string;
  userId: string;
  hostId: string;
  runnerId: string;
  digest: string;
}) {
  const profile = testRunnerSnapshot(args.runnerId);
  const { provider: _provider, env: _environment, ...runnerSnapshot } = profile;
  const commit = "a".repeat(40);
  const requestWitness = {
    metadataToken: args.digest,
    sourceRevision: "0",
  };
  const sourceWitness = {
    commit,
    hostId: args.hostId,
    sourceRevision: "0",
    binding: {},
  };
  const settings = {
    version: 2,
    kind: "flow",
    workspace: "worktree",
    agentId: null,
    definitionSha256: null,
    flowId: "fixture-flow",
    flowRefId: "fixture:flow",
    flowRevisionId: "fixture-revision",
    packageInstallId: null,
    baseBranch: "main",
    baseCommit: commit,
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
    capabilityResolutionDigest: args.digest,
    taskSettingsDigest: args.digest,
    resolutionToken: args.digest,
    sessions: [
      {
        sessionName: "default",
        runnerId: args.runnerId,
        runnerSnapshot,
        runnerConfigDigest: args.digest,
      },
    ],
  };
  const input = {
    version: 2,
    projectId: args.projectId,
    taskId: args.taskId,
    number: 1,
    title: "T38 task",
    prompt: "T38 prompt",
    statementRevision: null,
    sourceVersion: null,
    target: "main",
    deliveryTarget: "main",
    clarifications: [],
  };

  return { requestWitness, sourceWitness, settings, input };
}

function seedSupervisorStoreAtV31(root: string): {
  hostKey: string;
  storeId: string;
  commandId: string;
  workspaceId: string;
} {
  const file = join(root, HOST_STATE_FILE);
  const stamp = "2026-12-21T12:00:00.000Z";
  const digest = "a".repeat(64);
  const workspaceId = `ws_${"b".repeat(32)}`;
  const commandId = randomUUID();
  const assignmentId = randomUUID();
  const state = openHostState({ stateDir: root, now: () => new Date(stamp) });
  const { hostKey, storeId } = state;

  try {
    state.setFence("t38-supervisor-run", assignmentId, 2);
    state.insertWorkspace({
      id: workspaceId,
      runId: "t38-supervisor-run",
      projectSlug: "t38-project",
      kind: "directory",
      path: root,
      realPath: root,
      repoPath: null,
      runDir: root,
      adoptedAt: stamp,
      releasedAt: null,
      contextMounts: null,
    });
    state.reserveProducerReceipt(
      {
        commandId,
        runId: "t38-supervisor-run",
        assignmentId,
        epoch: 2,
        kind: "session.create",
        hostKey,
        hostSessionId: null,
        phase: "accepted",
        requestDigest: digest,
        eventId: null,
        httpStatus: 202,
        body: {},
        receivedAt: stamp,
        completedAt: null,
      },
      0,
    );
    state.applyCompanyBinding({
      companyId: "t38-company",
      action: "install",
      grantRevision: 1,
      bindingDigest: digest,
    });
  } finally {
    state.close();
  }

  using raw = new DatabaseSync(file);

  removeIsolationStoreSchema(raw);
  raw.exec("PRAGMA user_version=31");

  return { hostKey, storeId, commandId, workspaceId };
}

function buildPromptCommandParams(args: {
  commandId: string;
  runId: string;
  assignmentId: string;
  hostSessionId: string;
  runSessionId: string;
  incarnationId: string;
  promptOrdinal?: number;
}) {
  const fence = {
    runId: args.runId,
    assignmentId: args.assignmentId,
    assignmentEpoch: 1,
  };
  const canonical = canonicalCommandJson({
    requestVersion: 2,
    command: { id: args.commandId, kind: "session.prompt" },
    fence,
    target: { hostSessionId: args.hostSessionId },
    payload: { prompt: "Check" },
  });
  const reference = {
    ...fence,
    version: 1,
    variant: "initial",
    runSessionId: args.runSessionId,
    incarnationId: args.incarnationId,
    turnId: randomUUID(),
    promptOrdinal: args.promptOrdinal ?? 0,
  };

  return {
    ownerKind: "agent_turn",
    ownerRef: reference,
    logicalOperationKey: args.commandId,
    requestSchema: "maister.command.request.v2",
    requestSha256: createHash("sha256").update(canonical).digest("hex"),
    requestCanonicalJson: canonical,
  };
}

async function seedT38PredecessorDatabase(database: StartedPostgresTestDb) {
  const { db, pool } = database;
  const issuedAt = new Date("2026-12-21T12:00:00.000Z");
  const issuedAtIso = issuedAt.toISOString();
  const digestA = "a".repeat(64);
  const digestB = "b".repeat(64);
  const digestC = "c".repeat(64);
  const digestD = "d".repeat(64);
  const wsHandle = `ws_${"e".repeat(32)}`;
  const project = await seedProjectRow(db);
  const userId = randomUUID();
  const runnerId = randomUUID();
  const taskId = randomUUID();
  const profile = testRunnerSnapshot(runnerId);

  await pool.query(
    "INSERT INTO users (id, email, role) VALUES ($1, $2, 'admin')",
    [userId, `${userId}@fixture.test`],
  );
  await pool.query(
    "INSERT INTO platform_acp_runners (id, adapter, capability_agent, model, provider) VALUES ($1, $2, $3, $4, $5)",
    [
      runnerId,
      profile.adapter,
      profile.capabilityAgent,
      profile.model,
      profile.provider,
    ],
  );
  await pool.query(
    "INSERT INTO tasks (id, project_id, number, title, prompt) VALUES ($1, $2, 1, 'T38 task', 'T38 prompt')",
    [taskId, project.id],
  );

  let { rows: companyRows } = await pool.query<{ id: string }>(
    "SELECT id FROM companies LIMIT 1",
  );

  if (companyRows.length === 0) {
    const cid = randomUUID();

    await pool.query(
      "INSERT INTO companies (id, slug, name) VALUES ($1, $2, $3)",
      [cid, `comp-${cid.slice(0, 8)}`, "T38 Company"],
    );
    companyRows = [{ id: cid }];
  }

  const companyId = companyRows[0].id;
  const hostId = randomUUID();
  const hostKey = `eh_${hostId.replaceAll("-", "")}`;

  await db.transaction(async (tx) => {
    await declareStageDHostRegistryWriter(tx);
    await tx.insert(dbSchema.executionHosts).values({
      id: hostId,
      hostKey,
      kind: "outbound",
      displayName: "T38 Mixed Host",
      transport: { kind: "outbound" },
      capabilities: {
        protocolVersion: 1,
        supervisorVersion: "0.0.1-v31",
        workspaceProtocol: [1],
        operationalWorkspace: {
          version: 1,
          diagnosticArchive: true,
          worktreeBranch: true,
          companyWorkspace: true,
        },
        adapters: [],
      },
      readiness: "ready",
      lastBootId: randomUUID(),
      lastSeenAt: issuedAt,
    });
  });
  await pool.query(
    `INSERT INTO execution_host_enrollments (host_id, instance_id, store_id)
     VALUES ($1, $2, 'store-t38-v31')`,
    [hostId, randomUUID()],
  );
  const companyBinding = companyBindingDigest({
    hostId,
    companyId,
    offerRevision: null,
  });

  await pool.query(
    `INSERT INTO execution_host_company_grants
      (host_id, company_id, revision, binding_digest, approved_by_user_id, applied_at, binding_ack_generation, binding_ack_action)
     VALUES ($1, $2, 1, $3, $4, $5, 1, 'install')`,
    [hostId, companyId, companyBinding, userId, issuedAt],
  );
  await pool.query(
    "INSERT INTO platform_runtime_settings (id) VALUES ('singleton') ON CONFLICT DO NOTHING",
  );

  // 1. External operation receipt + task launch request & intent.
  const scratchRunId = await seedRun(db, { projectId: project.id });
  const operationId = randomUUID();
  const tokenId = randomUUID();
  const tuple = {
    kind: "externalScratchStart",
    version: 1,
    destination: `/api/v1/ext/projects/${project.slug}/scratch-runs`,
    key: randomUUID(),
  };
  const opKey = operationIdentity(tokenId, tuple);
  const opDigest = externalRequestDigest({ draftId: randomUUID() });

  await pool.query(
    `INSERT INTO external_operations(id, integration_scope_key, operation_kind, operation_version,
      destination_key, idempotency_key, request_digest, project_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [
      operationId,
      opKey.integrationScopeKey,
      opKey.operationKind,
      opKey.operationVersion,
      opKey.destinationKey,
      opKey.idempotencyKey,
      opDigest,
      project.id,
    ],
  );
  await bindExternalOperation(
    db,
    {
      operationId,
      nativeKey: qualifiedNativeKey(tokenId, tuple),
      replay: null,
    },
    {
      nativeKind: "scratch_run",
      nativeId: scratchRunId,
      status: "accepted",
      httpStatus: 202,
    },
  );

  const launchRequestId = randomUUID();
  const legacyTask = makeLegacyTaskPayload({
    projectId: project.id,
    taskId,
    userId,
    hostId,
    runnerId,
    digest: digestB,
  });

  {
    const client = await pool.connect();

    try {
      await client.query("BEGIN");
      await client.query("SET LOCAL maister.stage_d_placement_writer='v1'");
      await client.query(
        `INSERT INTO task_launch_requests(id, project_id, task_id, principal_kind, principal_id, operation, request_key,
          payload_digest, state, reservation_lane, state_version, policy_version, policy_kind, requested_at, source_deadline,
          request_witness, source_witness)
         VALUES ($1, $2, $3, 'session_user', $4, 'launch', $1, $5, 'accepted', 'concurrent', 2, 2, 'anyEligible',
                 now(), now() + interval '5 minutes', $6, $7)`,
        [
          launchRequestId,
          project.id,
          taskId,
          userId,
          digestB,
          legacyTask.requestWitness,
          legacyTask.sourceWitness,
        ],
      );
      await client.query(
        `INSERT INTO task_launch_intents(id, project_id, task_id, principal_kind, principal_id, actor_user_id,
          launch_source, operation, request_key, payload_digest, task_revision, input_revision, input_digest,
          input_snapshot, settings_digest, settings_snapshot, basis, reservation_lane, due_at)
         VALUES ($1, $2, $3, 'session_user', $4, $4, 'web', 'launch', $1, $5, 0, 1, $5, $6, $5, $7, $8, 'concurrent', now())`,
        [
          launchRequestId,
          project.id,
          taskId,
          userId,
          digestB,
          legacyTask.input,
          legacyTask.settings,
          { kind: "manual", userId },
        ],
      );
      await client.query("COMMIT");
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  }

  // 2. Operational V3 manifest, integrity observations, and pending diagnostic_archive disposal.
  const opRunId = randomUUID();
  const opAssignmentId = randomUUID();
  const opWorkspaceId = randomUUID();
  const resourceId = randomUUID();
  const claimId = randomUUID();
  const preserveId = randomUUID();
  const releaseId = randomUUID();
  const evidenceId = randomUUID();
  const limits = await loadFreshIntegrityLimitsSnapshot(db, { now: issuedAt });

  const resultContract = {
    kind: "agent_operational",
    schemaRef: "agent_operational",
    schemaVersion: 1,
    semanticVersion: 1,
    required: true,
    sha256: digestA,
    schema: { schemaVersion: 1, fields: [] },
    definition: { completion: { contract: "operational_v1" } },
    provenance: { source: "test" },
    promptAppendix: "",
  };

  await pool.query(
    `INSERT INTO runs (id, project_id, flow_version, run_kind, agent_kind, agent_workspace, status, workspace_mode, result_contract)
     VALUES ($1, $2, 'agent', 'agent', 'operational', 'none', 'Pending', 'own', $3)`,
    [opRunId, project.id, resultContract],
  );
  await db.transaction(async (tx) => {
    await declareStageDHostRegistryWriter(tx);
    await tx.insert(dbSchema.executionAssignments).values({
      id: opAssignmentId,
      runId: opRunId,
      executionHostId: hostId,
      epoch: 1,
      state: "active",
      placementReason: "launch",
    });
  });
  await pool.query("UPDATE runs SET execution_assignment_id=$1 WHERE id=$2", [
    opAssignmentId,
    opRunId,
  ]);
  await pool.query(
    `INSERT INTO workspaces
      (id, run_id, project_id, branch, ownership_kind, execution_host_id, preparation_assignment_id,
       workspace_generation, workspace_input_digest)
     VALUES ($1, $2, $3, 'fixture', 'host_owned', $4, $5, 1, $6)`,
    [opWorkspaceId, opRunId, project.id, hostId, opAssignmentId, digestA],
  );
  await pool.query(
    `INSERT INTO execution_commands
      (id, run_id, execution_assignment_id, execution_host_id, assignment_epoch, kind, target_session_id,
       payload, result, state, max_attempts, attempts, completed_at)
     VALUES ($1, $2, $3, $4, 1, 'workspace.prepare', $5, $6, $7, 'succeeded', 3, 1, $8)`,
    [
      randomUUID(),
      opRunId,
      opAssignmentId,
      hostId,
      opWorkspaceId,
      { mode: "emptyDirectory", inputDigest: digestA },
      {
        workspace: {
          handle: wsHandle,
          generation: 1,
          mode: "emptyDirectory",
          observedCommit: null,
        },
        inputDigest: digestA,
      },
      issuedAt,
    ],
  );
  await pool.query(
    "UPDATE workspaces SET execution_workspace_id=$1 WHERE id=$2",
    [wsHandle, opWorkspaceId],
  );
  await db.transaction(async (tx) => {
    await declareStageDHostRegistryWriter(tx);
    await tx
      .update(dbSchema.executionAssignments)
      .set({ executionWorkspaceId: wsHandle })
      .where(eq(dbSchema.executionAssignments.id, opAssignmentId));
  });
  await pool.query(
    `INSERT INTO operational_workspace_resources
      (id, run_id, owner_kind, project_id, role, ordinal, workspace_id, execution_host_id,
       host_store_id, execution_workspace_id, workspace_generation, resource_kind)
     VALUES ($1, $2, 'project', $3, 'primary', 0, $4, $5, 'store-t38-v31', $6, 1, 'plain_directory')`,
    [resourceId, opRunId, project.id, opWorkspaceId, hostId, wsHandle],
  );

  const captureObservationId = randomUUID();
  const advanceObservationId = randomUUID();
  const integrityOwner = {
    runId: opRunId,
    executionHostId: hostId,
    executionAssignmentId: opAssignmentId,
    assignmentEpoch: 1,
    workspaceHandle: wsHandle,
    workspaceGeneration: 1,
    attempt: 1,
    limits,
  };
  const capture = await enqueueWorkspaceIntegrityCapture(db, {
    ...integrityOwner,
    expectedHead: null,
    ownedBranchRef: null,
  });
  const captureCommandId = capture.commandId;

  await pool.query(
    `INSERT INTO operational_integrity_observations
      (id, run_id, resource_id, command_id, execution_host_id, host_store_id, boot_id,
       assignment_id, assignment_epoch, stage, attempt, prior_generation, generation,
       baseline_digest, materialization_digest, limits_snapshot, limits_digest, verdict,
       reason_codes, counters, receipt_digest, outbox_sequence, observed_at)
     VALUES
      ($1, $2, $3, $4, $5, 'store-t38-v31', 'boot-t38', $6, 1, 'capture', 1, NULL, 0,
       $7, NULL, $8, $9, 'clean', '{}', '{"entries":0,"bytes":0,"durationMs":1}', $10, 1, $11)`,
    [
      captureObservationId,
      opRunId,
      resourceId,
      captureCommandId,
      hostId,
      opAssignmentId,
      digestB,
      limits,
      limits.digest,
      digestA,
      issuedAt,
    ],
  );

  const v3Gen0Manifest = operationalHostBaselineV3Schema.parse({
    version: 3,
    generation: 0,
    resourceKind: "plain_directory",
    capturedAt: issuedAtIso,
    head: null,
    branch: null,
    observationId: captureObservationId,
    baselineDigest: digestB,
    sourceDigest: digestA,
    sourceEntryCount: 0,
    materializationDigest: null,
    contextVectorDigest: null,
    owner: {
      kind: "execution_host",
      executionHostId: hostId,
      hostStoreId: "store-t38-v31",
      scopeKind: "project",
      scopeId: project.id,
      resourceId,
      workspaceId: opWorkspaceId,
      workspaceHandle: wsHandle,
      workspaceGeneration: 1,
    },
    gitIdentity: null,
    indexDigest: null,
    indexContentDigest: null,
    historyDigest: null,
    gitConfigDigest: null,
    worktreeConfigDigest: null,
    refs: {},
  });

  await pool.query(
    "UPDATE runs SET operational_integrity_baseline=$1 WHERE id=$2",
    [v3Gen0Manifest, opRunId],
  );
  await pool.query(
    "UPDATE execution_commands SET state='succeeded', completed_at=$1 WHERE id=$2",
    [issuedAt, captureCommandId],
  );
  await pool.query(
    `INSERT INTO execution_commands
      (id, run_id, execution_assignment_id, execution_host_id, assignment_epoch, kind, target_session_id,
       payload, result, state, max_attempts, attempts, completed_at)
     VALUES ($1, $2, $3, $4, 1, 'workspace.materialize', $5, $6, $7, 'succeeded', 3, 1, $8)`,
    [
      randomUUID(),
      opRunId,
      opAssignmentId,
      hostId,
      wsHandle,
      { generation: 1, manifestDigest: digestD, objects: [] },
      { generation: 1, inputGeneration: 1, manifestDigest: digestD },
      issuedAt,
    ],
  );
  await pool.query(
    "UPDATE workspaces SET workspace_materialization_generation=1 WHERE id=$1",
    [opWorkspaceId],
  );
  const advance = await enqueueWorkspaceIntegrityAdvance(db, {
    ...integrityOwner,
    expectedBaselineGeneration: 0,
    expectedBaselineDigest: digestB,
    materializationDigest: digestD,
  });
  const advanceCommandId = advance.commandId;

  await pool.query(
    `INSERT INTO operational_integrity_observations
      (id, run_id, resource_id, command_id, execution_host_id, host_store_id, boot_id,
       assignment_id, assignment_epoch, stage, attempt, prior_generation, generation,
       baseline_digest, materialization_digest, limits_snapshot, limits_digest, verdict,
       reason_codes, counters, receipt_digest, outbox_sequence, observed_at)
     VALUES
      ($1, $2, $3, $4, $5, 'store-t38-v31', 'boot-t38', $6, 1, 'advance', 1, 0, 1,
       $7, $8, $9, $10, 'clean', '{}', '{"entries":0,"bytes":0,"durationMs":1}', $11, 2, $12)`,
    [
      advanceObservationId,
      opRunId,
      resourceId,
      advanceCommandId,
      hostId,
      opAssignmentId,
      digestC,
      digestD,
      limits,
      limits.digest,
      digestA,
      issuedAt,
    ],
  );
  await pool.query(
    "UPDATE execution_commands SET state='succeeded', completed_at=$1 WHERE id=$2",
    [issuedAt, advanceCommandId],
  );

  const v3Manifest = operationalHostBaselineV3Schema.parse({
    version: 3,
    generation: 1,
    resourceKind: "plain_directory",
    capturedAt: issuedAtIso,
    head: null,
    branch: null,
    observationId: advanceObservationId,
    baselineDigest: digestC,
    sourceDigest: digestA,
    sourceEntryCount: 0,
    materializationDigest: digestD,
    contextVectorDigest: null,
    owner: {
      kind: "execution_host",
      executionHostId: hostId,
      hostStoreId: "store-t38-v31",
      scopeKind: "project",
      scopeId: project.id,
      resourceId,
      workspaceId: opWorkspaceId,
      workspaceHandle: wsHandle,
      workspaceGeneration: 1,
    },
    gitIdentity: null,
    indexDigest: null,
    indexContentDigest: null,
    historyDigest: null,
    gitConfigDigest: null,
    worktreeConfigDigest: null,
    refs: {},
  });
  const opTerminal = {
    version: 1,
    status: "Failed",
    cause: "integrity_changed",
    effectiveOutcome: "failed",
    successful: false,
    validation: "unchecked",
    integrity: "changed",
    baselineGeneration: 1,
    resultRevision: null,
    reasonCodes: ["source_changed"],
    evidenceIds: [],
  };
  const opCleanup = {
    version: 1,
    resourceKind: "plain_directory",
    workspace: "none",
    state: "retry",
    revision: 2,
    armedAt: issuedAtIso,
    attempts: 1,
    dueAt: issuedAtIso,
    errorCode: "operational_release_failed",
    evidenceIds: [evidenceId],
    removedAt: null,
    releasedAt: null,
    lease: null,
    rearmReceipt: null,
  };

  await db.transaction(async (tx) => {
    await declareStageDHostRegistryWriter(tx);
    await tx
      .update(dbSchema.executionAssignments)
      .set({
        state: "released",
        endedAt: issuedAt,
        releasedReason: "run_terminal",
      })
      .where(eq(dbSchema.executionAssignments.id, opAssignmentId));
  });
  await pool.query(
    `UPDATE runs SET status='Failed', operational_integrity_baseline=$1, operational_terminal=$2, operational_cleanup=$3
     WHERE id=$4`,
    [v3Manifest, opTerminal, opCleanup, opRunId],
  );
  await pool.query(
    `UPDATE workspaces SET lifecycle_operation_state='claiming', lifecycle_operation_name='retention_gc',
      lifecycle_operation_attempt_id=$1, lifecycle_operation_expected_run_status='Failed',
      lifecycle_operation_claimed_at=$2, lifecycle_operation_lease_expires_at=$2
     WHERE id=$3`,
    [claimId, issuedAt, opWorkspaceId],
  );
  await pool.query(
    `INSERT INTO execution_runtime_objects
      (id, run_id, execution_host_id, execution_assignment_id, assignment_epoch, kind, logical_name,
       mime_type, size_bytes, sha256, generation, retention_class, state, sealed_at)
     VALUES ($1, $2, $3, $4, 1, 'diagnostic', 't38-diagnostic-manifest.ndjson',
             'application/x-ndjson', 128, $5, 1, 'run', 'available', $6)`,
    [evidenceId, opRunId, hostId, opAssignmentId, digestA, issuedAt],
  );
  await queueDiagnosticRelease(pool, {
    opRunId, opAssignmentId, hostId, wsHandle, claimId, preserveId,
    releaseId, evidenceId, issuedAt, digestC,
  });

  // 3. Flow Run with active process obligations + output_repair + private output_repair_snapshot + hitl session_policy.
  const flowRunId = await seedRun(db, { projectId: project.id, runKind: "flow" });
  const flowAssignmentId = randomUUID();
  const runSessionId = randomUUID();
  const hostSessionId = randomUUID();
  const incarnationId = randomUUID();
  const createCmdId = randomUUID();
  const promptCmdId = randomUUID();
  const attemptId = randomUUID();
  const gateId = randomUUID();
  const deltaText = `private corrective input ${randomUUID()}`;
  const promptSha256 = createHash("sha256").update(deltaText).digest("hex");
  const actionResume = {
    version: 1,
    kind: "output_repair",
    sourceCommandId: randomUUID(),
    sourceAssignmentId: flowAssignmentId,
    assignmentId: flowAssignmentId,
    promptOrdinal: 1,
    resumeSessionId: hostSessionId,
    round: 1,
    sourceIncarnationId: incarnationId,
    promptSha256,
    onSessionUnavailable: "fail",
    workspacePreserved: true,
    dispatchMode: "live_reuse",
  };
  const outputRepair: NodeAttemptOutputRepair = {
    schemaVersion: 1,
    status: "running",
    maxTurns: 2,
    usedTurns: 1,
    originalFailure: {
      recordedAt: issuedAtIso,
      errorCode: "structured_missing",
      summary: "Missing block",
      deficiencies: [],
    },
    rounds: [
      {
        round: 1,
        promptOrdinal: 1,
        promptSha256,
        promptBytes: Buffer.byteLength(deltaText),
        sessionMode: "live_reuse",
        workspacePreserved: true,
        authorizedAt: issuedAtIso,
        dispatchedAt: issuedAtIso,
        deficiencies: [],
      },
    ],
  };
  const outputRepairSnapshot: NodeAttemptOutputRepairSnapshot = {
    schemaVersion: 1,
    pendingPrompt: { round: 1, deltaText, deltaSha256: promptSha256 },
    pendingVerification: {
      commandId: randomUUID(),
      mode: "verify",
      promptOrdinal: 1,
      requestDigest: createHash("sha256").update(attemptId).digest("hex"),
      startedAt: issuedAtIso,
    },
  };

  await db.transaction(async (tx) => {
    await declareStageDHostRegistryWriter(tx);
    await tx.insert(dbSchema.executionAssignments).values({
      id: flowAssignmentId,
      runId: flowRunId,
      executionHostId: hostId,
      epoch: 1,
      state: "active",
      placementReason: "launch",
    });
  });
  await pool.query("UPDATE runs SET execution_assignment_id=$1 WHERE id=$2", [
    flowAssignmentId,
    flowRunId,
  ]);
  await pool.query(
    "INSERT INTO run_sessions (id, run_id, session_name, host_session_id) VALUES ($1, $2, 'default', $3)",
    [runSessionId, flowRunId, hostSessionId],
  );
  await pool.query(
    `INSERT INTO run_session_incarnations
      (id, run_session_id, run_id, execution_assignment_id, assignment_epoch, execution_host_id,
       host_session_id, host_boot_id, state, origin)
     VALUES ($1, $2, $3, $4, 1, $5, $6, 'boot-t38', 'active', 'native')`,
    [incarnationId, runSessionId, flowRunId, flowAssignmentId, hostId, hostSessionId],
  );
  const flowPromptMeta = buildPromptCommandParams({
    commandId: promptCmdId,
    runId: flowRunId,
    assignmentId: flowAssignmentId,
    hostSessionId,
    runSessionId,
    incarnationId,
    promptOrdinal: 1,
  });

  await pool.query(
    `INSERT INTO execution_commands
      (id, run_id, execution_assignment_id, execution_host_id, assignment_epoch, kind, target_session_id,
       state, max_attempts, attempts, completed_at)
     VALUES ($1, $2, $3, $4, 1, 'session.create', $5, 'succeeded', 3, 1, $6)`,
    [createCmdId, flowRunId, flowAssignmentId, hostId, hostSessionId, issuedAt],
  );
  await pool.query(
    `INSERT INTO execution_commands
      (id, run_id, execution_assignment_id, execution_host_id, assignment_epoch, kind, target_session_id,
       state, max_attempts, attempts, owner_kind, owner_ref, logical_operation_key,
       request_schema, request_sha256, request_canonical_json)
     VALUES ($1, $2, $3, $4, 1, 'session.prompt', $5, 'delivering', 3, 1, $6, $7, $8, $9, $10, $11)`,
    [
      promptCmdId,
      flowRunId,
      flowAssignmentId,
      hostId,
      hostSessionId,
      flowPromptMeta.ownerKind,
      flowPromptMeta.ownerRef,
      flowPromptMeta.logicalOperationKey,
      flowPromptMeta.requestSchema,
      flowPromptMeta.requestSha256,
      flowPromptMeta.requestCanonicalJson,
    ],
  );
  await pool.query(
    `INSERT INTO node_attempts
      (id, run_id, node_id, node_type, status, execution_assignment_id,
       action_prompt_ordinal, action_resume, output_repair, output_repair_snapshot)
     VALUES ($1, $2, 'impl', 'ai_coding', 'Running', $3, 1, $4, $5, $6)`,
    [
      attemptId,
      flowRunId,
      flowAssignmentId,
      actionResume,
      outputRepair,
      outputRepairSnapshot,
    ],
  );
  await pool.query(
    `INSERT INTO hitl_requests (id, run_id, step_id, kind, prompt, session_policy)
     VALUES ($1, $2, 'review', 'human', 'Approve?', 'new_session')`,
    [gateId, flowRunId],
  );

  return {
    project,
    userId,
    runnerId,
    taskId,
    companyId,
    hostId,
    hostKey,
    scratchRunId,
    externalOperationId: operationId,
    externalKey: opKey,
    launchRequestId,
    opRunId,
    opAssignmentId,
    opWorkspaceId,
    wsHandle,
    resourceId,
    claimId,
    preserveId,
    releaseId,
    evidenceId,
    v3Manifest,
    opCleanup,
    flowRunId,
    flowAssignmentId,
    runSessionId,
    hostSessionId,
    incarnationId,
    createCmdId,
    promptCmdId,
    attemptId,
    gateId,
    actionResume,
    outputRepair,
    outputRepairSnapshot,
    deltaText,
  };
}

async function assertT38RetainedAndTimelineRedacted(
  database: StartedPostgresTestDb,
  seeded: Awaited<ReturnType<typeof seedT38PredecessorDatabase>>,
): Promise<void> {
  const { db, pool } = database;

  // 1. External operation receipt + task_launch_requests / task_launch_intents retained with NULL capture version.
  expect(
    (
      await pool.query(
        "SELECT native_receipt_id, http_status, status FROM external_operations WHERE id=$1",
        [seeded.externalOperationId],
      )
    ).rows,
  ).toEqual([
    {
      native_receipt_id: seeded.scratchRunId,
      http_status: 202,
      status: "succeeded",
    },
  ]);
  expect(
    (
      await pool.query(
        `SELECT r.state, r.isolation_capture_version AS req_ver, i.isolation_capture_version AS intent_ver
         FROM task_launch_requests r JOIN task_launch_intents i USING (id)
         WHERE r.id=$1`,
        [seeded.launchRequestId],
      )
    ).rows,
  ).toEqual([{ state: "accepted", req_ver: null, intent_ver: null }]);

  // 2. Operational V3 manifest, integrity observations, diagnostic_archive, and company grant retained.
  const [workspaceRow] = await db
    .select()
    .from(dbSchema.workspaces)
    .where(eq(dbSchema.workspaces.id, seeded.opWorkspaceId));

  expect(
    await findResumableOperationalPreserveClaim(db, workspaceRow),
  ).toEqual({
    attemptId: seeded.claimId,
    preserveCommandId: seeded.preserveId,
    assignmentId: seeded.opAssignmentId,
    generation: 1,
  });
  expect(
    (
      await pool.query(
        `SELECT r.operational_integrity_baseline, r.operational_cleanup,
          (SELECT count(*)::int FROM operational_workspace_resources w WHERE w.id=$2) AS resources,
          (SELECT count(*)::int FROM operational_integrity_observations o WHERE o.run_id=$1) AS observations,
          (SELECT count(*)::int FROM execution_host_company_grants g WHERE g.host_id=$3 AND g.company_id=$4 AND g.revoked_at IS NULL) AS grants,
          (SELECT payload->>'disposition' FROM execution_commands WHERE id=$5) AS release_disposition
         FROM runs r WHERE r.id=$1`,
        [
          seeded.opRunId,
          seeded.resourceId,
          seeded.hostId,
          seeded.companyId,
          seeded.releaseId,
        ],
      )
    ).rows,
  ).toEqual([
    {
      operational_integrity_baseline: seeded.v3Manifest,
      operational_cleanup: seeded.opCleanup,
      resources: 1,
      observations: 2,
      grants: 1,
      release_disposition: "diagnostic_archive",
    },
  ]);

  // 3. Active process obligations, output_repair, private snapshot, action_resume, and hitl session_policy retained.
  expect(
    (
      await pool.query(
        `SELECT i.state AS incarnation_state, c.state AS prompt_state,
          n.action_resume, n.output_repair, n.output_repair_snapshot, h.session_policy, r.isolation_capture_version
         FROM runs r
         JOIN run_session_incarnations i ON i.run_id=r.id
         JOIN execution_commands c ON c.id=$2
         JOIN node_attempts n ON n.id=$3
         JOIN hitl_requests h ON h.id=$4
         WHERE r.id=$1`,
        [seeded.flowRunId, seeded.promptCmdId, seeded.attemptId, seeded.gateId],
      )
    ).rows,
  ).toEqual([
    {
      incarnation_state: "active",
      prompt_state: "delivering",
      action_resume: seeded.actionResume,
      output_repair: seeded.outputRepair,
      output_repair_snapshot: seeded.outputRepairSnapshot,
      session_policy: "new_session",
      isolation_capture_version: null,
    },
  ]);

  // 4. Verify private output_repair_snapshot stays out of public getRunTimeline & readRunIsolationProjection.
  currentTestDb = db;
  try {
    const timeline = await getRunTimeline(seeded.flowRunId);

    expect(timeline.entries).toHaveLength(1);
    expect(timeline.entries[0].outputRepair).toEqual(seeded.outputRepair);
    expect(timeline.entries[0].actionPromptOrdinal).toBe(1);
    expect("outputRepairSnapshot" in timeline.entries[0]).toBe(false);
    const serializedTimeline = JSON.stringify(timeline);

    expect(serializedTimeline).not.toContain(seeded.deltaText);
    expect(serializedTimeline).not.toContain(
      seeded.outputRepairSnapshot.pendingVerification!.commandId,
    );
    expect(serializedTimeline).not.toContain(
      seeded.outputRepairSnapshot.pendingVerification!.requestDigest,
    );
  } finally {
    currentTestDb = undefined;
  }

  const isolationProjection = await readRunIsolationProjection(
    db,
    seeded.flowRunId,
  );

  expect(isolationProjection.slots).toMatchObject([
    { class: "legacy", status: "unverified", retirement: "unknown" },
  ]);
  expect(JSON.stringify(isolationProjection)).not.toContain(seeded.deltaText);
}

async function queueDiagnosticRelease(
  pool: StartedPostgresTestDb["pool"],
  {
    opRunId, opAssignmentId, hostId, wsHandle, claimId, preserveId,
    releaseId, evidenceId, issuedAt, digestC,
  }: {
    opRunId: string;
    opAssignmentId: string;
    hostId: string;
    wsHandle: string;
    claimId: string;
    preserveId: string;
    releaseId: string;
    evidenceId: string;
    issuedAt: Date;
    digestC: string;
  },
): Promise<void> {
  const preservePayload = {
    generation: 1,
    claimId,
    fence: 1,
    quiescenceId: claimId,
    disposition: "diagnostic_archive",
  };
  const preservation = {
    ...preservePayload,
    dispositionId: preserveId,
    handle: wsHandle,
    diagnosticManifestId: evidenceId,
    evidenceObjectIds: [evidenceId],
    evidenceDigest: digestC,
  };
  const releasePayload = {
    ...preservePayload,
    dispositionId: preserveId,
    proof: workspaceEvidenceDigest(preservation),
  };

  await pool.query(
    `INSERT INTO execution_commands
      (id, run_id, execution_assignment_id, execution_host_id, assignment_epoch, kind, target_session_id,
       payload, result, state, max_attempts, attempts, completed_at)
     VALUES
      ($1, $2, $3, $4, 1, 'workspace.preserve', $5, $6, $7, 'succeeded', 3, 1, $8),
      ($9, $2, $3, $4, 1, 'workspace.release', $5, $10, NULL, 'queued', 3, 0, NULL)`,
    [
      preserveId,
      opRunId,
      opAssignmentId,
      hostId,
      wsHandle,
      preservePayload,
      { ...preservation, proof: releasePayload.proof },
      issuedAt,
      releaseId,
      releasePayload,
    ],
  );
}

async function refuseLegacyReleaseClaim(
  database: StartedPostgresTestDb,
  releaseId: string,
): Promise<void> {
  const worker = await database.pool.connect();

  try {
    await worker.query("BEGIN");
    await worker.query("SET LOCAL maister.isolation_writer=''");
    await expect(
      worker.query(
        `UPDATE execution_commands SET state='delivering', attempts=attempts+1,
           delivering_since=clock_timestamp(), transport_state='dispatching' WHERE id=$1`,
        [releaseId],
      ),
    ).rejects.toMatchObject({ constraint: "isolation_writer_required" });
  } finally {
    await worker.query("ROLLBACK");
    worker.release();
  }
}

describe("T38 mixed-deployment upgrade orders, data retention, and drain rollback", () => {
  it("supports Web upgrading from 0544 through the current journal first in prepare while Supervisor remains v31", async () => {
    const supervisorRoot = mkdtempSync(
      join(tmpdir(), "maister-t38-supervisor-v31-"),
    );
    const database = await startBarePostgresTestDb({
      databaseName: "t38_web_first_v31_supervisor",
    });

    try {
      const supV31 = seedSupervisorStoreAtV31(supervisorRoot);
      const predRoot = await createMigrationRootThrough(
        migrationsFolder,
        predecessor,
      );

      try {
        await migrate(database.db, { migrationsFolder: predRoot });
      } finally {
        await rm(predRoot, { recursive: true, force: true });
      }

      await declareCurrentTestDatabaseWriter(database);
      await database.pool.query("RESET maister.isolation_writer");
      const seeded = await seedT38PredecessorDatabase(database);

      const journal: { entries: { tag: string }[] } = JSON.parse(
        await readFile(join(migrationsFolder, "meta/_journal.json"), "utf8"),
      );
      const baseline = journal.entries.findIndex(({ tag }) => tag === predecessor);
      expect(baseline).toBeGreaterThanOrEqual(0);
      for (const { tag } of journal.entries.slice(baseline + 1)) {
        const stepRoot = await createMigrationRootThrough(
          migrationsFolder,
          tag,
        );

        try {
          await migrate(database.db, { migrationsFolder: stepRoot });
        } finally {
          await rm(stepRoot, { recursive: true, force: true });
        }
      }

      await declareCurrentTestDatabaseWriter(database);
      expect(
        (
          await database.pool.query(
            "SELECT to_regclass('public.runner_isolation_revision_floors') AS floor_table",
          )
        ).rows,
      ).toEqual([{ floor_table: "runner_isolation_revision_floors" }]);

      // Exercise 0547's runner revision floor trigger on the upgraded database:
      // deleting a runner with revision 1 preserves min_revision = 2 on recreate.
      const floorProbeRunnerId = `t38-floor-${randomUUID()}`;
      const floorProbeProfile = testRunnerSnapshot(floorProbeRunnerId);
      const floorClient = await database.pool.connect();

      try {
        await floorClient.query("BEGIN");
        await floorClient.query("SET LOCAL maister.isolation_writer = 'v1'");
        await floorClient.query(
          `INSERT INTO platform_acp_runners(id, adapter, capability_agent, model, provider, isolation_revision)
           VALUES ($1, $2, $3, $4, $5, 1)`,
          [
            floorProbeRunnerId,
            floorProbeProfile.adapter,
            floorProbeProfile.capabilityAgent,
            floorProbeProfile.model,
            floorProbeProfile.provider,
          ],
        );
        await floorClient.query(
          `DELETE FROM platform_acp_runners WHERE id = $1`,
          [floorProbeRunnerId],
        );
        expect(
          (
            await floorClient.query(
              `SELECT min_revision::int AS min_revision
                 FROM runner_isolation_revision_floors
                WHERE runner_id = $1`,
              [floorProbeRunnerId],
            )
          ).rows,
        ).toEqual([{ min_revision: 2 }]);
        const recreated = await floorClient.query(
          `INSERT INTO platform_acp_runners(id, adapter, capability_agent, model, provider, isolation_revision)
           VALUES ($1, $2, $3, $4, $5, 0)
           RETURNING isolation_revision::int AS isolation_revision`,
          [
            floorProbeRunnerId,
            floorProbeProfile.adapter,
            floorProbeProfile.capabilityAgent,
            floorProbeProfile.model,
            floorProbeProfile.provider,
          ],
        );

        expect(recreated.rows).toEqual([{ isolation_revision: 2 }]);
        await floorClient.query("ROLLBACK");
      } finally {
        floorClient.release();
      }

      expect(
        (
          await database.pool.query(
            "SELECT (public.isolation_platform_settings()).isolation_admission_state AS mode",
          )
        ).rows,
      ).toEqual([{ mode: "prepare" }]);

      await assertT38RetainedAndTimelineRedacted(database, seeded);

      // Legacy active work continues while Web is in prepare and Supervisor is v31 (no EXECUTION_ISOLATION).
      const legacyReqId = randomUUID();
      const legacyTask = makeLegacyTaskPayload({
        projectId: seeded.project.id,
        taskId: seeded.taskId,
        userId: seeded.userId,
        hostId: seeded.hostId,
        runnerId: seeded.runnerId,
        digest: "f".repeat(64),
      });
      const legacyClient = await database.pool.connect();

      try {
        await legacyClient.query("BEGIN");
        await legacyClient.query("SET LOCAL maister.stage_d_placement_writer='v1'");
        await legacyClient.query(
          `INSERT INTO task_launch_requests(id, project_id, task_id, principal_kind, principal_id, operation, request_key,
            payload_digest, state, reservation_lane, state_version, policy_version, policy_kind, requested_at, source_deadline,
            request_witness, source_witness)
           VALUES ($1, $2, $3, 'session_user', $4, 'launch', $1, $5, 'accepted', 'concurrent', 2, 2, 'anyEligible',
                   now(), now() + interval '5 minutes', $6, $7)`,
          [
            legacyReqId,
            seeded.project.id,
            seeded.taskId,
            seeded.userId,
            "f".repeat(64),
            legacyTask.requestWitness,
            legacyTask.sourceWitness,
          ],
        );
        await legacyClient.query(
          `INSERT INTO task_launch_intents(id, project_id, task_id, principal_kind, principal_id, actor_user_id,
            launch_source, operation, request_key, payload_digest, task_revision, input_revision, input_digest,
            input_snapshot, settings_digest, settings_snapshot, basis, reservation_lane, due_at)
           VALUES ($1, $2, $3, 'session_user', $4, $4, 'web', 'launch', $1, $5, 0, 1, $5, $6, $5, $7, $8, 'concurrent', now())`,
          [
            legacyReqId,
            seeded.project.id,
            seeded.taskId,
            seeded.userId,
            "f".repeat(64),
            legacyTask.input,
            legacyTask.settings,
            { kind: "manual", userId: seeded.userId },
          ],
        );
        await legacyClient.query("COMMIT");
      } finally {
        await legacyClient.query("ROLLBACK");
        legacyClient.release();
      }

      const legacyRunId = await seedRun(database.db, {
        projectId: seeded.project.id,
        runKind: "flow",
      });
      const legacyAssignmentId = randomUUID();
      const legacySessionId = randomUUID();
      const legacyHostSessionId = randomUUID();
      const legacyIncarnationId = randomUUID();
      const legacyCreateCmd = randomUUID();
      const legacyPromptCmd = randomUUID();
      const legacyPromptMeta = buildPromptCommandParams({
        commandId: legacyPromptCmd,
        runId: legacyRunId,
        assignmentId: legacyAssignmentId,
        hostSessionId: legacyHostSessionId,
        runSessionId: legacySessionId,
        incarnationId: legacyIncarnationId,
      });

      await database.db.transaction(async (tx) => {
        await declareStageDHostRegistryWriter(tx);
        await tx.insert(dbSchema.executionAssignments).values({
          id: legacyAssignmentId,
          runId: legacyRunId,
          executionHostId: seeded.hostId,
          epoch: 1,
          state: "active",
          placementReason: "launch",
        });
      });
      await database.pool.query(
        "UPDATE runs SET execution_assignment_id=$1 WHERE id=$2",
        [legacyAssignmentId, legacyRunId],
      );
      await database.pool.query(
        "INSERT INTO run_sessions (id, run_id, session_name, host_session_id) VALUES ($1, $2, 'default', $3)",
        [legacySessionId, legacyRunId, legacyHostSessionId],
      );
      await database.pool.query(
        `INSERT INTO run_session_incarnations
          (id, run_session_id, run_id, execution_assignment_id, assignment_epoch, execution_host_id,
           host_session_id, host_boot_id, state, origin)
         VALUES ($1, $2, $3, $4, 1, $5, $6, 'boot-t38', 'active', 'native')`,
        [
          legacyIncarnationId,
          legacySessionId,
          legacyRunId,
          legacyAssignmentId,
          seeded.hostId,
          legacyHostSessionId,
        ],
      );
      await database.pool.query(
        `INSERT INTO execution_commands
          (id, run_id, execution_assignment_id, execution_host_id, assignment_epoch, kind, target_session_id,
           state, attempts, max_attempts, completed_at)
         VALUES ($1, $2, $3, $4, 1, 'session.create', $5, 'succeeded', 1, 3, now())`,
        [
          legacyCreateCmd,
          legacyRunId,
          legacyAssignmentId,
          seeded.hostId,
          legacyHostSessionId,
        ],
      );
      await database.pool.query(
        `INSERT INTO execution_commands
          (id, run_id, execution_assignment_id, execution_host_id, assignment_epoch, kind, target_session_id,
           state, max_attempts, owner_kind, owner_ref, logical_operation_key,
           request_schema, request_sha256, request_canonical_json)
         VALUES ($1, $2, $3, $4, 1, 'session.prompt', $5, 'queued', 3, $6, $7, $8, $9, $10, $11)`,
        [
          legacyPromptCmd,
          legacyRunId,
          legacyAssignmentId,
          seeded.hostId,
          legacyHostSessionId,
          legacyPromptMeta.ownerKind,
          legacyPromptMeta.ownerRef,
          legacyPromptMeta.logicalOperationKey,
          legacyPromptMeta.requestSchema,
          legacyPromptMeta.requestSha256,
          legacyPromptMeta.requestCanonicalJson,
        ],
      );

      // Pending diagnostic_archive disposal finishes cleanly in prepare on the v31 host.
      const releaseMeta = (
        await database.pool.query<{ payload: Record<string, unknown> }>(
          "SELECT payload FROM execution_commands WHERE id=$1",
          [seeded.releaseId],
        )
      ).rows[0].payload;

      await database.pool.query(
        "UPDATE execution_commands SET state='succeeded', attempts=1, completed_at=now(), result=$2 WHERE id=$1",
        [
          seeded.releaseId,
          {
            ...releaseMeta,
            handle: seeded.wsHandle,
            removed: true,
            gitRegistration: "never_registered",
          },
        ],
      );
      await database.pool.query(
        `UPDATE workspaces SET removed_at=now(), removal_kind='retention_gc', preservation_outcome='diagnostic_archived'
         WHERE id=$1`,
        [seeded.opWorkspaceId],
      );

      // Legacy reads work on the v31 host without EXECUTION_ISOLATION.
      await expect(
        assertExecutionHostReadOwner(
          database.db,
          seeded.hostId,
          {
            operation: "getCommandReceipt",
            arguments: [legacyCreateCmd],
          },
          ["getCommandReceipt", "capabilities", CAPABILITY_PROFILE_V2],
        ),
      ).resolves.toBeUndefined();

      // Supervisor SQLite store remains untouched at v31 until its own upgrade runs.
      using rawSup = new DatabaseSync(join(supervisorRoot, HOST_STATE_FILE));

      expect(rawSup.prepare("PRAGMA user_version").get()).toEqual({
        user_version: 31,
      });
      expect(
        rawSup
          .prepare("SELECT host_key FROM host_identity WHERE id=1")
          .get(),
      ).toEqual({ host_key: supV31.hostKey });
    } finally {
      rmSync(supervisorRoot, { recursive: true, force: true });
      await database.stop();
    }
  }, 120_000);

  it("upgrades Supervisor to v34 first, rolls back interrupted 0545, fences drain and compacts protected obligations", async () => {
    let supervisorRoot!: string;
    let database!: Awaited<ReturnType<typeof startBarePostgresTestDb>>;
    let seeded!: Awaited<ReturnType<typeof seedT38PredecessorDatabase>>;
    let decision!: {
      version: 1;
      slot: string;
      runnerId: null;
      required: true;
      policy: EffectiveIsolationPolicy;
      policyDigest: string;
      sourceRevisions: {
        platform: number;
        project: { id: string; revision: number };
        runner: null;
        authorityDigest: string;
      };
    };
    let protectedRunId!: string;
    let protectedAssignmentId!: string;
    let protectedWorkspaceId!: string;
    let protectedHandle!: string;
    let protectedCreateCmd!: string;
    let protectedPromptCmd!: string;
    let protectedBindingId!: string;
    let protectedScopeId!: string;
    let protectedIncarnationId!: string;

    async function preparePredecessor(): Promise<void> {
      supervisorRoot = mkdtempSync(
        join(tmpdir(), "maister-t38-supervisor-v34-"),
      );
      onTestFinished(() => rmSync(supervisorRoot, { recursive: true, force: true }));
      database = await startBarePostgresTestDb({
        databaseName: "t38_supervisor_first_drain_rollback",
      });
      onTestFinished(() => database.stop());
    }

    async function verifyUpgradeAndProtectedAdmission(): Promise<void> {
      // Order 2 step 1: Supervisor upgrades v31 -> v34 first while Web is still on 0544 -> prepare.
      const supV31 = seedSupervisorStoreAtV31(supervisorRoot);
      const upgradedSup = openHostState({ stateDir: supervisorRoot });

      try {
        expect(upgradedSup.hostKey).toBe(supV31.hostKey);
        expect(upgradedSup.storeId).toBe(supV31.storeId);
        expect(
          upgradedSup.getReceipt(supV31.commandId)?.phase,
        ).toBe("accepted");
        expect(
          upgradedSup.getActiveCompanyBinding("t38-company"),
        ).toMatchObject({ companyId: "t38-company", revision: 1 });
      } finally {
        upgradedSup.close();
      }
      {
        using rawSup = new DatabaseSync(join(supervisorRoot, HOST_STATE_FILE));

        expect(rawSup.prepare("PRAGMA user_version").get()).toEqual({
          user_version: 34,
        });
      }

      const predRoot = await createMigrationRootThrough(
        migrationsFolder,
        predecessor,
      );

      try {
        await migrate(database.db, { migrationsFolder: predRoot });
      } finally {
        await rm(predRoot, { recursive: true, force: true });
      }

      await declareCurrentTestDatabaseWriter(database);
      seeded = await seedT38PredecessorDatabase(database);
      const bootId = randomUUID();
      const storeId = "store-t38-v31";
      const v34Capabilities = {
        protocolVersion: 1,
        supervisorVersion: "0.0.1-v34",
        workspaceProtocol: [1],
        operationalWorkspace: {
          version: 1,
          diagnosticArchive: true,
          worktreeBranch: true,
          companyWorkspace: true,
        },
        capabilityEvidence: {
          evidenceVersion: 1,
          sourceMode: "direct",
          bootId,
          storeId,
          observedAt: new Date().toISOString(),
        },
        isolation: {
          version: 1,
          hostKey: seeded.hostKey,
          storeId,
          bootId,
          build: "fixture-build",
          os: "darwin",
          osVersion: "26.0",
          arch: "arm64",
          driver: "darwin_seatbelt",
          driverVersion: "1",
          profiles: [
            {
              workloadClass: "acp_session",
              workspace: "worktree",
              network: "none",
              hardLimits: [],
            },
          ],
        },
        adapters: [],
      };

      await database.db.transaction(async (tx) => {
        await declareStageDHostRegistryWriter(tx);
        await tx
          .update(dbSchema.executionHosts)
          .set({ capabilities: v34Capabilities, lastBootId: bootId })
          .where(eq(dbSchema.executionHosts.id, seeded.hostId));
      });

      // Interrupted Web migration rollback rehearsal: execute real 0545_execution_isolation.sql
      // through Drizzle migrate() with an injected failure before commit -> atomic rollback.
      const faultRoot = await createMigrationRootThrough(
        migrationsFolder,
        "0545_execution_isolation",
      );

      try {
        const sql0545Path = join(faultRoot, "0545_execution_isolation.sql");
        const sql0545 = await readFile(sql0545Path, "utf8");

        await writeFile(
          sql0545Path,
          `${sql0545}\n--> statement-breakpoint\nSELECT 1 / 0;\n`,
        );
        await expect(
          migrate(database.db, { migrationsFolder: faultRoot }),
        ).rejects.toThrow();
      } finally {
        await rm(faultRoot, { recursive: true, force: true });
      }

      expect(
        (
          await database.pool.query(
            `SELECT to_regclass('public.execution_isolation_setting_edits') AS edits_table,
              to_regclass('public.execution_isolation_bindings') AS bindings_table,
              EXISTS (
                SELECT 1 FROM information_schema.columns
                WHERE table_schema='public' AND table_name='platform_runtime_settings'
                  AND column_name='isolation_admission_state'
              ) AS has_admission_col`,
          )
        ).rows,
      ).toEqual([
        { edits_table: null, bindings_table: null, has_admission_col: false },
      ]);

      // Retry Web upgrade cleanly through the current journal in prepare while Supervisor is already v34.
      await migrate(database.db, { migrationsFolder });
      await declareCurrentTestDatabaseWriter(database);
      await assertT38RetainedAndTimelineRedacted(database, seeded);

      // While Web is in prepare (even with Supervisor at v34), required policies refuse & legacy continues.
      await expect(
        database.pool.query(
          "UPDATE projects SET isolation_policy=$2, isolation_revision=1 WHERE id=$1",
          [seeded.project.id, JSON.stringify({ required: true, network: "none" })],
        ),
      ).rejects.toMatchObject({ constraint: "isolation_admission_disabled" });
      await expect(
        seedRun(database.db, { projectId: seeded.project.id }),
      ).resolves.toBeDefined();

      // Activate isolation admission, admit an active protected Run + binding + incarnation + queued prompt.
      await database.pool.query(
        "UPDATE platform_runtime_settings SET isolation_admission_state='active' WHERE id='singleton'",
      );

      const digest = "a".repeat(64);
      const runtimePolicy = {
        version: 1,
        workspace: "worktree",
        network: "none",
        destinationIds: [],
        serviceIds: [],
        toolIds: [],
        mcpIds: [],
        readOnlyRootIds: [],
        writableRootIds: [],
        limits: {
          timeoutMs: 60000,
          memoryBytes: 1073741824,
          cpuMillicores: 1000,
          processes: 16,
        },
        hardLimits: [],
      } satisfies EffectiveIsolationPolicy;
      const policyDigest = isolationPolicyDigest(runtimePolicy);
      decision = {
        version: 1,
        slot: "default",
        runnerId: null,
        required: true,
        policy: runtimePolicy,
        policyDigest,
        sourceRevisions: {
          platform: 0,
          project: { id: seeded.project.id, revision: 0 },
          runner: null,
          authorityDigest: digest,
        },
      };
      protectedRunId = randomUUID();
      protectedAssignmentId = randomUUID();
      protectedWorkspaceId = randomUUID();
      protectedHandle = `ws_${protectedWorkspaceId.replaceAll("-", "")}`;
      const protectedSessionId = randomUUID();
      const protectedHostSessionId = randomUUID();
      protectedIncarnationId = randomUUID();
      protectedCreateCmd = randomUUID();
      protectedPromptCmd = randomUUID();
      protectedBindingId = randomUUID();
      protectedScopeId = randomUUID();

      await database.pool.query(
        `INSERT INTO runs (id, project_id, run_kind, status, flow_version, flow_revision,
          isolation_capture_version, isolation_decisions)
         VALUES ($1, $2, 'scratch', 'Running', 'scratch', 'manual', 1, $3)`,
        [
          protectedRunId,
          seeded.project.id,
          { slots: [decision], workspace: null },
        ],
      );
      await database.db.transaction(async (tx) => {
        await declareStageDHostRegistryWriter(tx);
        await tx.insert(dbSchema.executionAssignments).values({
          id: protectedAssignmentId,
          runId: protectedRunId,
          executionHostId: seeded.hostId,
          epoch: 1,
          state: "active",
          placementReason: "launch",
          executionWorkspaceId: protectedHandle,
        });
      });
      await database.pool.query(
        "UPDATE runs SET execution_assignment_id=$1 WHERE id=$2",
        [protectedAssignmentId, protectedRunId],
      );
      await database.pool.query(
        `INSERT INTO workspaces (id, run_id, project_id, branch, ownership_kind, execution_host_id,
          preparation_assignment_id, workspace_generation, workspace_input_digest)
         VALUES ($1, $2, $3, 'fixture', 'host_owned', $4, $5, 1, $6)`,
        [
          protectedWorkspaceId,
          protectedRunId,
          seeded.project.id,
          seeded.hostId,
          protectedAssignmentId,
          digest,
        ],
      );
      await database.pool.query(
        "UPDATE runs SET status='Pending' WHERE id=$1",
        [protectedRunId],
      );

      await database.pool.query(
        `INSERT INTO execution_commands (id, run_id, execution_assignment_id, execution_host_id, assignment_epoch,
          kind, target_session_id, payload, result, state, max_attempts, completed_at)
         VALUES ($1, $2, $3, $4, 1, 'workspace.prepare', $5, $6, $7, 'succeeded', 3, now())`,
        [
          randomUUID(),
          protectedRunId,
          protectedAssignmentId,
          seeded.hostId,
          protectedWorkspaceId,
          { mode: "emptyDirectory", inputDigest: digest },
          {
            workspace: {
              handle: protectedHandle,
              generation: 1,
              mode: "emptyDirectory",
              observedCommit: null,
            },
            inputDigest: digest,
          },
        ],
      );
      await database.pool.query(
        "UPDATE workspaces SET execution_workspace_id=$1 WHERE id=$2",
        [protectedHandle, protectedWorkspaceId],
      );
      await database.pool.query(
        `INSERT INTO execution_commands (id, run_id, execution_assignment_id, execution_host_id, assignment_epoch,
          kind, target_session_id, payload, result, state, max_attempts, completed_at)
         VALUES ($1, $2, $3, $4, 1, 'workspace.materialize', $5, $6, $7, 'succeeded', 3, now())`,
        [
          randomUUID(),
          protectedRunId,
          protectedAssignmentId,
          seeded.hostId,
          protectedHandle,
          { generation: 1, manifestDigest: digest, objects: [] },
          { generation: 1, inputGeneration: 1, manifestDigest: digest },
        ],
      );
      await database.pool.query(
        "UPDATE workspaces SET workspace_materialization_generation=1 WHERE id=$1",
        [protectedWorkspaceId],
      );
      await database.pool.query(
        "UPDATE runs SET status='Running' WHERE id=$1",
        [protectedRunId],
      );
      await database.pool.query(
        "INSERT INTO run_sessions (id, run_id, session_name, host_session_id) VALUES ($1, $2, 'default', $3)",
        [protectedSessionId, protectedRunId, protectedHostSessionId],
      );

      const expiresAt = new Date(Date.now() + 60_000).toISOString();
      const isolationIntent = {
        version: 1,
        policy: runtimePolicy,
        policyDigest,
        authorityDigest: digest,
        owner: {
          kind: "acp_session",
          commandId: protectedCreateCmd,
          runId: protectedRunId,
          assignmentId: protectedAssignmentId,
          assignmentEpoch: 1,
          slot: "default",
        },
        target: {
          hostKey: seeded.hostKey,
          storeId,
          bootId,
          capabilityDigest: digest,
          workspace: { id: protectedHandle, generation: 1 },
        },
        expiresAt,
      };
      const requestCanonicalJson = canonicalCommandJson({
        command: { id: protectedCreateCmd, kind: "session.create" },
        fence: {
          hostKey: seeded.hostKey,
          runId: protectedRunId,
          assignmentId: protectedAssignmentId,
          assignmentEpoch: 1,
        },
        payload: {
          sessionName: "default",
          executionWorkspaceId: protectedHandle,
          isolationIntent,
        },
      });
      const requestDigest = createHash("sha256")
        .update(requestCanonicalJson)
        .digest("hex");
      const ownerTurn = randomUUID();
      const createIntent = {
        version: 1,
        owner: { variant: "agent", turnId: ownerTurn, promptOrdinal: 0 },
        operationKey: `agent-create:${ownerTurn}:0`,
        generation: 0,
        supersedesCommandId: null,
        sessionFallback: false,
        requestCanonicalJson,
        requestSha256: requestDigest,
        isolationIntent,
      };

      {
        const conn = await database.pool.connect();

        try {
          await conn.query("BEGIN");
          await conn.query(
            `INSERT INTO execution_commands (id, run_id, execution_assignment_id, execution_host_id, assignment_epoch,
              kind, max_attempts, create_intent)
             VALUES ($1, $2, $3, $4, 1, 'session.create', 3, $5)`,
            [
              protectedCreateCmd,
              protectedRunId,
              protectedAssignmentId,
              seeded.hostId,
              createIntent,
            ],
          );
          await conn.query(
            `INSERT INTO execution_isolation_bindings (id, owner_kind, command_id, run_id, assignment_id,
              assignment_epoch, execution_host_id, host_key, host_store_id, host_boot_id, capability_digest,
              workspace_handle, workspace_generation, slot_key, session_name, create_generation,
              policy_digest, authority_digest, request_digest, isolation_intent, state, retry_deadline_at)
             VALUES ($1, 'acp_session', $2, $3, $4, 1, $5, $6, $7, $8, $9, $10, 1, 'default', 'default', 0,
                     $11, $12, $13, $14, 'pending', $15)`,
            [
              protectedBindingId,
              protectedCreateCmd,
              protectedRunId,
              protectedAssignmentId,
              seeded.hostId,
              seeded.hostKey,
              storeId,
              bootId,
              digest,
              protectedHandle,
              policyDigest,
              digest,
              requestDigest,
              isolationIntent,
              expiresAt,
            ],
          );
          await conn.query(
            `INSERT INTO run_session_incarnations (id, run_session_id, run_id, execution_assignment_id,
              assignment_epoch, execution_host_id, host_session_id, host_boot_id, state, origin)
             VALUES ($1, $2, $3, $4, 1, $5, $6, $7, 'created', 'native')`,
            [
              protectedIncarnationId,
              protectedSessionId,
              protectedRunId,
              protectedAssignmentId,
              seeded.hostId,
              protectedHostSessionId,
              bootId,
            ],
          );
          await conn.query(
            `UPDATE execution_isolation_bindings SET state='applied', execution_id=$2,
              incarnation_id=$3, driver='darwin_seatbelt', applied_digest=$4, applied_at=now() WHERE id=$1`,
            [protectedBindingId, protectedScopeId, protectedIncarnationId, digest],
          );
          const protectedPromptMeta = buildPromptCommandParams({
            commandId: protectedPromptCmd,
            runId: protectedRunId,
            assignmentId: protectedAssignmentId,
            hostSessionId: protectedHostSessionId,
            runSessionId: protectedSessionId,
            incarnationId: protectedIncarnationId,
          });

          await conn.query(
            `INSERT INTO execution_commands (id, run_id, execution_assignment_id, execution_host_id, assignment_epoch,
              kind, target_session_id, max_attempts, owner_kind, owner_ref, logical_operation_key,
              request_schema, request_sha256, request_canonical_json)
             VALUES ($1, $2, $3, $4, 1, 'session.prompt', $5, 3, $6, $7, $8, $9, $10, $11)`,
            [
              protectedPromptCmd,
              protectedRunId,
              protectedAssignmentId,
              seeded.hostId,
              protectedHostSessionId,
              protectedPromptMeta.ownerKind,
              protectedPromptMeta.ownerRef,
              protectedPromptMeta.logicalOperationKey,
              protectedPromptMeta.requestSchema,
              protectedPromptMeta.requestSha256,
              protectedPromptMeta.requestCanonicalJson,
            ],
          );
          await conn.query("COMMIT");
        } finally {
          await conn.query("ROLLBACK");
          conn.release();
        }
      }
    }

    async function verifyDrainAndCompaction(): Promise<void> {
      // Simulate an interrupted drain transition that rolls back cleanly before executing the real active -> drain rollback.
      const interruptedDrain = await database.pool.connect();

      try {
        await interruptedDrain.query("BEGIN");
        await interruptedDrain.query(
          "UPDATE platform_runtime_settings SET isolation_admission_state='drain' WHERE id='singleton'",
        );
      } finally {
        interruptedDrain.release(true);
      }
      expect(
        (
          await database.pool.query(
            "SELECT isolation_admission_state FROM platform_runtime_settings WHERE id='singleton'",
          )
        ).rows,
      ).toEqual([{ isolation_admission_state: "active" }]);

      // Execute active -> drain rollback rehearsal.
      await database.pool.query(
        "UPDATE platform_runtime_settings SET isolation_admission_state='drain' WHERE id='singleton'",
      );
      await expect(
        database.pool.query(
          "UPDATE platform_runtime_settings SET isolation_admission_state='prepare' WHERE id='singleton'",
        ),
      ).rejects.toMatchObject({ constraint: "isolation_settings_immutable" });

      // All unresolved T38 + protected obligations remain intact across drain rollback.
      await assertT38RetainedAndTimelineRedacted(database, seeded);
      expect(
        (
          await database.pool.query(
            "SELECT state, execution_id, incarnation_id FROM execution_isolation_bindings WHERE id=$1",
            [protectedBindingId],
          )
        ).rows,
      ).toEqual([
        {
          state: "applied",
          execution_id: protectedScopeId,
          incarnation_id: protectedIncarnationId,
        },
      ]);

      // Drain refuses new protected admissions AND legacy admissions without capture.
      await expect(
        database.pool.query(
          `INSERT INTO runs (id, project_id, run_kind, status, flow_version, flow_revision,
            isolation_capture_version, isolation_decisions)
           VALUES ($1, $2, 'scratch', 'Running', 'scratch', 'manual', 1, $3)`,
          [
            randomUUID(),
            seeded.project.id,
            { slots: [decision], workspace: null },
          ],
        ),
      ).rejects.toMatchObject({ constraint: "isolation_admission_disabled" });
      await expect(
        database.pool.query(
          `INSERT INTO runs (id, project_id, run_kind, status, flow_version, flow_revision)
           VALUES ($1, $2, 'scratch', 'Running', 'scratch', 'manual')`,
          [randomUUID(), seeded.project.id],
        ),
      ).rejects.toMatchObject({ constraint: "isolation_capture_required" });

      // Writer floor remains enforced against old writers across drain.
      const oldWriter = await database.pool.connect();

      try {
        await oldWriter.query("RESET maister.isolation_writer");
        await expect(
          oldWriter.query(
            `INSERT INTO runs (id, project_id, run_kind, status, flow_version, flow_revision)
             VALUES ($1, $2, 'scratch', 'Running', 'scratch', 'manual')`,
            [randomUUID(), seeded.project.id],
          ),
        ).rejects.toMatchObject({ constraint: "isolation_writer_required" });
        await expect(
          oldWriter.query(
            "UPDATE execution_isolation_bindings SET state='retiring', stop_requested_at=now() WHERE id=$1",
            [protectedBindingId],
          ),
        ).rejects.toMatchObject({ constraint: "isolation_writer_required" });
        await expect(
          oldWriter.query(
            "UPDATE platform_runtime_settings SET isolation_revision=isolation_revision+1 WHERE id='singleton'",
          ),
        ).rejects.toMatchObject({ constraint: "isolation_writer_required" });
      } finally {
        await oldWriter.query("SET maister.isolation_writer = 'v1'");
        oldWriter.release();
      }

      // Existing unresolved protected obligations can still deliver prompts and settle cleanly through drain,
      // while workspace.release stays blocked until physical isolation retirement is confirmed.
      expect(
        (
          await database.pool.query(
            "UPDATE execution_commands SET state='delivering', attempts=1, delivering_since=clock_timestamp() WHERE id=$1",
            [protectedPromptCmd],
          )
        ).rowCount,
      ).toBe(1);
      await expect(
        database.pool.query(
          `INSERT INTO execution_commands (id, run_id, execution_assignment_id, execution_host_id, assignment_epoch,
            kind, target_session_id, state, max_attempts)
           VALUES ($1, $2, $3, $4, 1, 'workspace.release', $5, 'queued', 3)`,
          [
            randomUUID(),
            protectedRunId,
            protectedAssignmentId,
            seeded.hostId,
            protectedHandle,
          ],
        ),
      ).rejects.toMatchObject({
        constraint: "isolation_binding_retirement_required",
      });

      await expect(
        database.pool.query(
          "UPDATE workspaces SET removed_at=now() WHERE id=$1",
          [protectedWorkspaceId],
        ),
      ).rejects.toMatchObject({
        constraint: "isolation_binding_retirement_required",
      });
      await database.pool.query("UPDATE runs SET status='Done' WHERE id=$1", [
        protectedRunId,
      ]);
      await database.pool.query(
        "UPDATE execution_commands SET state='succeeded', completed_at=now() - interval '8 days' WHERE id=$1",
        [protectedCreateCmd],
      );
      await expect(
        database.pool.query(
          `UPDATE execution_commands
           SET create_intent=NULL,
               retired_at=date_trunc('milliseconds', statement_timestamp()),
               updated_at=date_trunc('milliseconds', statement_timestamp())
           WHERE id=$1`,
          [protectedCreateCmd],
        ),
      ).rejects.toMatchObject({
        constraint: "isolation_binding_retirement_required",
      });

      await database.pool.query(
        "UPDATE execution_isolation_bindings SET state='retiring', stop_requested_at=now() WHERE id=$1",
        [protectedBindingId],
      );
      await database.pool.query(
        `UPDATE execution_isolation_bindings SET state='retired', retirement_kind='scope_empty',
          retirement_digest=$2, physical_retired_at=now() WHERE id=$1`,
        [protectedBindingId, "e".repeat(64)],
      );

      const compactClient = await database.pool.connect();

      try {
        await compactClient.query("BEGIN");
        const retiredRow = (
          await compactClient.query<{ retired_at: Date }>(
            `UPDATE execution_commands
             SET create_intent=NULL,
                 retired_at=date_trunc('milliseconds', statement_timestamp()),
                 updated_at=date_trunc('milliseconds', statement_timestamp())
             WHERE id=$1
             RETURNING retired_at`,
            [protectedCreateCmd],
          )
        ).rows[0];

        await compactClient.query(
          "UPDATE execution_isolation_bindings SET isolation_intent=NULL, compacted_at=$2 WHERE id=$1",
          [protectedBindingId, retiredRow.retired_at],
        );
        await compactClient.query("COMMIT");
      } finally {
        await compactClient.query("ROLLBACK");
        compactClient.release();
      }

      expect(
        (
          await database.pool.query(
            "SELECT state, isolation_intent FROM execution_isolation_bindings WHERE id=$1",
            [protectedBindingId],
          )
        ).rows,
      ).toEqual([{ state: "retired", isolation_intent: null }]);

      const releaseId = randomUUID();
      const claimId = randomUUID();
      const issuedAt = new Date();

      await database.db.transaction(async (tx) => {
        await declareStageDHostRegistryWriter(tx);
        await tx
          .update(dbSchema.executionAssignments)
          .set({ state: "released", endedAt: issuedAt, releasedReason: "run_terminal" })
          .where(eq(dbSchema.executionAssignments.id, protectedAssignmentId));
      });
      await database.pool.query(
        `UPDATE workspaces SET lifecycle_operation_state='claiming', lifecycle_operation_name='retention_gc',
          lifecycle_operation_attempt_id=$1, lifecycle_operation_expected_run_status='Done',
          lifecycle_operation_claimed_at=$2, lifecycle_operation_lease_expires_at=$2::timestamptz + interval '1 minute'
         WHERE id=$3`,
        [claimId, issuedAt, protectedWorkspaceId],
      );
      await queueDiagnosticRelease(database.pool, {
        opRunId: protectedRunId,
        opAssignmentId: protectedAssignmentId,
        hostId: seeded.hostId,
        wsHandle: protectedHandle,
        claimId,
        releaseId,
        preserveId: randomUUID(),
        evidenceId: randomUUID(),
        issuedAt,
        digestC: "c".repeat(64),
      });
      await refuseLegacyReleaseClaim(database, releaseId);
      expect((await claimDelivering(database.db, releaseId, 0)).changed).toBe(true);
      await refuseLegacyReleaseClaim(database, releaseId);
    }

    await preparePredecessor();
    await verifyUpgradeAndProtectedAdmission();
    await verifyDrainAndCompaction();
  }, 120_000);
});

describe("M3A mixed-isolation compaction and hot query index plans", () => {
  it("compacts an unprotected session.create on a mixed-isolation Run while retaining protected slot guards", async () => {
    const database = await startMainPostgresTestDb({
      databaseName: "m3a_mixed_isolation_compaction",
    });

    try {
      await declareCurrentTestDatabaseWriter(database);
      await database.pool.query(
        "INSERT INTO platform_runtime_settings(id) VALUES('singleton') ON CONFLICT (id) DO NOTHING",
      );
      await database.pool.query(
        "UPDATE platform_runtime_settings SET isolation_admission_state='active' WHERE id='singleton'",
      );

      const project = await seedProjectRow(database.db);
      const { id: hostId, hostKey } = await seedLocalHost(database.db);
      const bootId = randomUUID();
      const storeId = "store-m3a-compact";
      const digest = "a".repeat(64);

      await database.db.transaction(async (tx) => {
        await declareStageDHostRegistryWriter(tx);
        await tx
          .update(dbSchema.executionHosts)
          .set({
            lastBootId: bootId,
            capabilities: {
              protocolVersion: 1,
              supervisorVersion: "0.0.1-m3a",
              workspaceProtocol: [1],
              capabilityEvidence: {
                evidenceVersion: 1,
                sourceMode: "direct",
                bootId,
                storeId,
                observedAt: new Date().toISOString(),
              },
              adapters: [],
            },
          })
          .where(eq(dbSchema.executionHosts.id, hostId));
      });

      const [hostRow] = await database.db
        .select()
        .from(dbSchema.executionHosts)
        .where(eq(dbSchema.executionHosts.id, hostId));

      primeResolverForTests(hostRow!);

      const runtimePolicy = {
        version: 1,
        workspace: "worktree",
        network: "none",
        destinationIds: [],
        serviceIds: [],
        toolIds: [],
        mcpIds: [],
        readOnlyRootIds: [],
        writableRootIds: [],
        limits: {
          timeoutMs: 60000,
          memoryBytes: 1073741824,
          cpuMillicores: 1000,
          processes: 16,
        },
        hardLimits: [],
      } satisfies EffectiveIsolationPolicy;
      const policyDigest = isolationPolicyDigest(runtimePolicy);
      const sourceRevisions = {
        platform: 0,
        project: { id: project.id, revision: 0 },
        runner: null,
        authorityDigest: digest,
      };
      const protectedDecision = {
        version: 1,
        slot: "protected",
        runnerId: null,
        required: true,
        policy: runtimePolicy,
        policyDigest,
        sourceRevisions,
      };
      const unprotectedDecision = {
        version: 1,
        slot: "unprotected",
        runnerId: null,
        required: false,
        policy: runtimePolicy,
        policyDigest,
        sourceRevisions,
      };

      const runId = randomUUID();
      const assignmentId = randomUUID();
      const workspaceId = randomUUID();
      const handle = `ws_${workspaceId.replaceAll("-", "")}`;
      const protectedSessionId = randomUUID();
      const protectedHostSessionId = randomUUID();
      const protectedIncarnationId = randomUUID();
      const protectedCreateCmd = randomUUID();
      const protectedBindingId = randomUUID();
      const protectedScopeId = randomUUID();
      const unprotectedSessionId = randomUUID();
      const unprotectedHostSessionId = randomUUID();
      const unprotectedCreateCmd = randomUUID();

      await database.pool.query(
        `INSERT INTO runs (id, project_id, run_kind, status, flow_version, flow_revision,
          isolation_capture_version, isolation_decisions)
         VALUES ($1, $2, 'scratch', 'Running', 'scratch', 'manual', 1, $3)`,
        [
          runId,
          project.id,
          { slots: [protectedDecision, unprotectedDecision], workspace: null },
        ],
      );
      await database.db.transaction(async (tx) => {
        await declareStageDHostRegistryWriter(tx);
        await tx.insert(dbSchema.executionAssignments).values({
          id: assignmentId,
          runId,
          executionHostId: hostId,
          epoch: 1,
          state: "active",
          placementReason: "launch",
          executionWorkspaceId: handle,
        });
      });
      await database.pool.query(
        "UPDATE runs SET execution_assignment_id=$1 WHERE id=$2",
        [assignmentId, runId],
      );
      await database.pool.query(
        `INSERT INTO workspaces (id, run_id, project_id, branch, ownership_kind, execution_host_id,
          preparation_assignment_id, workspace_generation, workspace_input_digest, execution_workspace_id)
         VALUES ($1, $2, $3, 'fixture', 'host_owned', $4, $5, 1, $6, $7)`,
        [workspaceId, runId, project.id, hostId, assignmentId, digest, handle],
      );
      await database.pool.query(
        "UPDATE runs SET status='Pending' WHERE id=$1",
        [runId],
      );
      await database.pool.query(
        `INSERT INTO execution_commands (id, run_id, execution_assignment_id, execution_host_id, assignment_epoch,
          kind, target_session_id, payload, result, state, max_attempts, completed_at)
         VALUES ($1, $2, $3, $4, 1, 'workspace.materialize', $5, $6, $7, 'succeeded', 3, now())`,
        [
          randomUUID(),
          runId,
          assignmentId,
          hostId,
          handle,
          { generation: 1, manifestDigest: digest, objects: [] },
          { generation: 1, inputGeneration: 1, manifestDigest: digest },
        ],
      );
      await database.pool.query(
        "UPDATE workspaces SET workspace_materialization_generation=1 WHERE id=$1",
        [workspaceId],
      );
      await database.pool.query(
        "UPDATE runs SET status='Running' WHERE id=$1",
        [runId],
      );
      await database.pool.query(
        `INSERT INTO run_sessions (id, run_id, session_name, host_session_id)
         VALUES ($1, $2, 'protected', $3), ($4, $2, 'unprotected', $5)`,
        [
          protectedSessionId,
          runId,
          protectedHostSessionId,
          unprotectedSessionId,
          unprotectedHostSessionId,
        ],
      );

      const expiresAt = new Date(Date.now() + 60_000).toISOString();
      const isolationIntent = {
        version: 1,
        policy: runtimePolicy,
        policyDigest,
        authorityDigest: digest,
        owner: {
          kind: "acp_session",
          commandId: protectedCreateCmd,
          runId,
          assignmentId,
          assignmentEpoch: 1,
          slot: "protected",
        },
        target: {
          hostKey,
          storeId,
          bootId,
          capabilityDigest: digest,
          workspace: { id: handle, generation: 1 },
        },
        expiresAt,
      };
      const protectedCanonicalJson = canonicalCommandJson({
        command: { id: protectedCreateCmd, kind: "session.create" },
        fence: {
          hostKey,
          runId,
          assignmentId,
          assignmentEpoch: 1,
        },
        payload: {
          sessionName: "protected",
          executionWorkspaceId: handle,
          isolationIntent,
        },
      });
      const protectedDigest = createHash("sha256")
        .update(protectedCanonicalJson)
        .digest("hex");
      const protectedTurn = randomUUID();
      const protectedCreateIntent = {
        version: 1,
        owner: { variant: "agent", turnId: protectedTurn, promptOrdinal: 0 },
        operationKey: `agent-create:${protectedTurn}:0`,
        generation: 0,
        supersedesCommandId: null,
        sessionFallback: false,
        requestCanonicalJson: protectedCanonicalJson,
        requestSha256: protectedDigest,
        isolationIntent,
      };

      const unprotectedCanonicalJson = canonicalCommandJson({
        command: { id: unprotectedCreateCmd, kind: "session.create" },
        fence: {
          hostKey,
          runId,
          assignmentId,
          assignmentEpoch: 1,
        },
        payload: {
          sessionName: "unprotected",
          executionWorkspaceId: handle,
        },
      });
      const unprotectedDigest = createHash("sha256")
        .update(unprotectedCanonicalJson)
        .digest("hex");
      const unprotectedTurn = randomUUID();
      const unprotectedCreateIntent = {
        version: 1,
        owner: { variant: "agent", turnId: unprotectedTurn, promptOrdinal: 1 },
        operationKey: `agent-create:${unprotectedTurn}:1`,
        generation: 0,
        supersedesCommandId: null,
        sessionFallback: false,
        requestCanonicalJson: unprotectedCanonicalJson,
        requestSha256: unprotectedDigest,
      };

      const conn = await database.pool.connect();

      try {
        await conn.query("BEGIN");
        await conn.query(
          `INSERT INTO execution_commands (id, run_id, execution_assignment_id, execution_host_id, assignment_epoch,
            kind, state, attempts, max_attempts, completed_at, create_intent)
           VALUES ($1, $2, $3, $4, 1, 'session.create', 'succeeded', 1, 3, now() - interval '8 days', $5),
                  ($6, $2, $3, $4, 1, 'session.create', 'succeeded', 1, 3, now() - interval '8 days', $7)`,
          [
            protectedCreateCmd,
            runId,
            assignmentId,
            hostId,
            protectedCreateIntent,
            unprotectedCreateCmd,
            unprotectedCreateIntent,
          ],
        );
        await conn.query(
          `INSERT INTO execution_isolation_bindings (id, owner_kind, command_id, run_id, assignment_id,
            assignment_epoch, execution_host_id, host_key, host_store_id, host_boot_id, capability_digest,
            workspace_handle, workspace_generation, slot_key, session_name, create_generation,
            policy_digest, authority_digest, request_digest, isolation_intent, state, retry_deadline_at)
           VALUES ($1, 'acp_session', $2, $3, $4, 1, $5, $6, $7, $8, $9, $10, 1, 'protected', 'protected', 0,
                   $11, $12, $13, $14, 'pending', $15)`,
          [
            protectedBindingId,
            protectedCreateCmd,
            runId,
            assignmentId,
            hostId,
            hostKey,
            storeId,
            bootId,
            digest,
            handle,
            policyDigest,
            digest,
            protectedDigest,
            isolationIntent,
            expiresAt,
          ],
        );
        await conn.query(
          `INSERT INTO run_session_incarnations (id, run_session_id, run_id, execution_assignment_id,
            assignment_epoch, execution_host_id, host_session_id, host_boot_id, state, origin)
           VALUES ($1, $2, $3, $4, 1, $5, $6, $7, 'created', 'native')`,
          [
            protectedIncarnationId,
            protectedSessionId,
            runId,
            assignmentId,
            hostId,
            protectedHostSessionId,
            bootId,
          ],
        );
        await conn.query(
          `UPDATE execution_isolation_bindings SET state='applied', execution_id=$2,
            incarnation_id=$3, driver='darwin_seatbelt', applied_digest=$4, applied_at=now() WHERE id=$1`,
          [protectedBindingId, protectedScopeId, protectedIncarnationId, digest],
        );
        await conn.query("COMMIT");
      } finally {
        await conn.query("ROLLBACK");
        conn.release();
      }

      await database.pool.query("UPDATE runs SET status='Done' WHERE id=$1", [
        runId,
      ]);

      const fake = createFakeExecutionHost();
      const hosts = createExecutionHosts({
        db: database.db as unknown as Db,
        transport: {
          ...fake.transport,
          async retireCommand(commandId, request) {
            return {
              commandId,
              requestSha256: request.expectedRequestSha256,
              phase: request.expectedPhase,
              compacted: true,
              retiredAt: new Date().toISOString(),
            };
          },
        },
      });

      const summary = await retireEligibleCommands({
        db: database.db as unknown as Db,
        hosts,
        now: new Date(),
      });

      expect(summary).toMatchObject({
        retired: 1,
        failed: 0,
        reasons: { isolation_retirement_unconfirmed: 1 },
      });

      expect(
        (
          await database.pool.query(
            `SELECT id, retired_at IS NOT NULL AS retired, create_intent IS NULL AS cleared
             FROM execution_commands
             WHERE id IN ($1, $2)
             ORDER BY id`,
            [protectedCreateCmd, unprotectedCreateCmd],
          )
        ).rows,
      ).toEqual(
        [
          { id: protectedCreateCmd, retired: false, cleared: false },
          { id: unprotectedCreateCmd, retired: true, cleared: true },
        ].sort((a, b) => a.id.localeCompare(b.id)),
      );

      // Negative control: protected slot still cannot compact before physical retirement.
      await expect(
        database.pool.query(
          `UPDATE execution_commands
           SET create_intent=NULL,
               retired_at=date_trunc('milliseconds', statement_timestamp()),
               updated_at=date_trunc('milliseconds', statement_timestamp())
           WHERE id=$1`,
          [protectedCreateCmd],
        ),
      ).rejects.toMatchObject({
        constraint: "isolation_binding_retirement_required",
      });
    } finally {
      resetResolverForTests();
      await database.stop();
    }
  }, 120_000);

  it("uses partial and projection indexes for guard_isolation_command, guard_isolation_workspace_release, and readRunIsolationProjection", async () => {
    const database = await startMainPostgresTestDb({
      databaseName: "m3a_isolation_explain_plans",
    });

    try {
      await declareCurrentTestDatabaseWriter(database);
      await database.pool.query(
        "INSERT INTO platform_runtime_settings(id) VALUES('singleton') ON CONFLICT (id) DO NOTHING",
      );
      await database.pool.query(
        "UPDATE platform_runtime_settings SET isolation_admission_state='active' WHERE id='singleton'",
      );

      const project = await seedProjectRow(database.db);
      const { id: hostId, hostKey } = await seedLocalHost(database.db);
      const bootId = randomUUID();
      const storeId = "store-m3a-explain";
      const digest = "b".repeat(64);

      await database.db.transaction(async (tx) => {
        await declareStageDHostRegistryWriter(tx);
        await tx
          .update(dbSchema.executionHosts)
          .set({
            lastBootId: bootId,
            capabilities: {
              protocolVersion: 1,
              supervisorVersion: "0.0.1-m3a",
              workspaceProtocol: [1],
              capabilityEvidence: {
                evidenceVersion: 1,
                sourceMode: "direct",
                bootId,
                storeId,
                observedAt: new Date().toISOString(),
              },
              adapters: [],
            },
          })
          .where(eq(dbSchema.executionHosts.id, hostId));
      });

      const runtimePolicy = {
        version: 1,
        workspace: "worktree",
        network: "none",
        destinationIds: [],
        serviceIds: [],
        toolIds: [],
        mcpIds: [],
        readOnlyRootIds: [],
        writableRootIds: [],
        limits: {
          timeoutMs: 60000,
          memoryBytes: 1073741824,
          cpuMillicores: 1000,
          processes: 16,
        },
        hardLimits: [],
      } satisfies EffectiveIsolationPolicy;
      const policyDigest = isolationPolicyDigest(runtimePolicy);
      const sourceRevisions = {
        platform: 0,
        project: { id: project.id, revision: 0 },
        runner: null,
        authorityDigest: digest,
      };
      const workspaceDecision = {
        version: 1,
        slot: "workspace_command",
        runnerId: null,
        required: true,
        policy: runtimePolicy,
        policyDigest,
        sourceRevisions,
      };

      const runId = randomUUID();
      const assignmentId = randomUUID();
      const workspaceId = randomUUID();
      const handle = `ws_${workspaceId.replaceAll("-", "")}`;
      const workloadCmdId = randomUUID();
      const workloadBindingId = randomUUID();
      const expiresAt = new Date(Date.now() + 60_000).toISOString();

      await database.pool.query(
        `INSERT INTO runs (id, project_id, run_kind, status, flow_version, flow_revision,
          isolation_capture_version, isolation_decisions)
         VALUES ($1, $2, 'scratch', 'Running', 'scratch', 'manual', 1, $3)`,
        [
          runId,
          project.id,
          { slots: [workspaceDecision], workspace: workspaceDecision },
        ],
      );
      await database.db.transaction(async (tx) => {
        await declareStageDHostRegistryWriter(tx);
        await tx.insert(dbSchema.executionAssignments).values({
          id: assignmentId,
          runId,
          executionHostId: hostId,
          epoch: 1,
          state: "active",
          placementReason: "launch",
          executionWorkspaceId: handle,
        });
      });
      await database.pool.query(
        "UPDATE runs SET execution_assignment_id=$1 WHERE id=$2",
        [assignmentId, runId],
      );
      await database.pool.query(
        `INSERT INTO workspaces (id, run_id, project_id, branch, ownership_kind, execution_host_id,
          preparation_assignment_id, workspace_generation, workspace_input_digest, execution_workspace_id)
         VALUES ($1, $2, $3, 'fixture', 'host_owned', $4, $5, 1, $6, $7)`,
        [workspaceId, runId, project.id, hostId, assignmentId, digest, handle],
      );
      await database.pool.query(
        "UPDATE runs SET status='Pending' WHERE id=$1",
        [runId],
      );
      await database.pool.query(
        `INSERT INTO execution_commands (id, run_id, execution_assignment_id, execution_host_id, assignment_epoch,
          kind, target_session_id, payload, result, state, max_attempts, completed_at)
         VALUES ($1, $2, $3, $4, 1, 'workspace.materialize', $5, $6, $7, 'succeeded', 3, now())`,
        [
          randomUUID(),
          runId,
          assignmentId,
          hostId,
          handle,
          { generation: 1, manifestDigest: digest, objects: [] },
          { generation: 1, inputGeneration: 1, manifestDigest: digest },
        ],
      );
      await database.pool.query(
        "UPDATE workspaces SET workspace_materialization_generation=1 WHERE id=$1",
        [workspaceId],
      );
      await database.pool.query(
        "UPDATE runs SET status='Running' WHERE id=$1",
        [runId],
      );

      const workloadIntent = {
        version: 1,
        policy: runtimePolicy,
        policyDigest,
        authorityDigest: digest,
        owner: {
          kind: "workspace_command",
          commandId: workloadCmdId,
          runId,
          assignmentId,
          assignmentEpoch: 1,
        },
        target: {
          hostKey,
          storeId,
          bootId,
          capabilityDigest: digest,
          workspace: { id: handle, generation: 1 },
        },
        expiresAt,
      } as const;
      const workloadPayload = {
        generation: 1,
        workload: "cli",
        declarationId: "fixture-workspace",
        inputGeneration: 1,
        inputDigest: digest,
        isolationIntent: workloadIntent,
      } as const;
      const workloadIssuedAt = new Date().toISOString();
      const workloadRequest = {
        workspaceProtocol: 1,
        command: {
          id: workloadCmdId,
          kind: "workspace.run",
          issuedAt: workloadIssuedAt,
        },
        owner: {
          kind: "assignment",
          hostKey,
          runId,
          assignmentId,
          assignmentEpoch: 1,
        },
        payload: workloadPayload,
      } satisfies WorkspaceWorkloadRequest;
      const workloadDigest = workspaceCommandRequestDigest(workloadRequest, {
        operationId: "stageCRunWorkload",
        target: { kind: "workspace", handle, generation: 1 },
      });

      const conn = await database.pool.connect();

      try {
        await conn.query("BEGIN");
        await conn.query(
          `INSERT INTO execution_commands (id, run_id, execution_assignment_id, execution_host_id, assignment_epoch,
            kind, target_session_id, payload, state, max_attempts, created_at)
           VALUES ($1, $2, $3, $4, 1, 'workspace.run', $5, $6, 'queued', 3, $7)`,
          [
            workloadCmdId,
            runId,
            assignmentId,
            hostId,
            handle,
            workloadPayload,
            workloadIssuedAt,
          ],
        );
        await conn.query(
          `INSERT INTO execution_isolation_bindings (id, owner_kind, command_id, run_id, assignment_id,
            assignment_epoch, execution_host_id, host_key, host_store_id, host_boot_id, capability_digest,
            workspace_handle, workspace_generation, policy_digest, authority_digest, request_digest,
            isolation_intent, state, retry_deadline_at)
           VALUES ($1, 'workspace_command', $2, $3, $4, 1, $5, $6, $7, $8, $9, $10, 1, $11, $12, $13, $14,
                   'pending', $15)`,
          [
            workloadBindingId,
            workloadCmdId,
            runId,
            assignmentId,
            hostId,
            hostKey,
            storeId,
            bootId,
            digest,
            handle,
            policyDigest,
            digest,
            workloadDigest,
            workloadIntent,
            expiresAt,
          ],
        );
        await conn.query("COMMIT");
      } finally {
        await conn.query("ROLLBACK");
        conn.release();
      }

      // Seed 200 background runs/workspaces/workspace_command bindings so the cost-based
      // planner uses real indexes across all joined tables instead of seq scans.
      const bgClient = await database.pool.connect();

      try {
        await bgClient.query("BEGIN");
        await bgClient.query("SET LOCAL maister.stage_d_placement_writer='v1'");
        await bgClient.query(
          `WITH bg_runs AS (
             INSERT INTO runs (
               id, project_id, run_kind, status, flow_version, flow_revision,
               isolation_capture_version, isolation_decisions
             )
             SELECT
               gen_random_uuid()::text, $1, 'scratch', 'Pending', 'scratch', 'manual', 1, $2::jsonb
             FROM generate_series(1, 200)
             RETURNING id
           )
           INSERT INTO execution_assignments (
             id, run_id, execution_host_id, epoch, state, placement_reason, execution_workspace_id
           )
           SELECT
             gen_random_uuid()::text, bg_runs.id, $3, 1, 'active', 'launch', 'ws_' || replace(bg_runs.id, '-', '')
           FROM bg_runs`,
          [
            project.id,
            { slots: [workspaceDecision], workspace: workspaceDecision },
            hostId,
          ],
        );
        await bgClient.query(
          `UPDATE runs
           SET execution_assignment_id = a.id
           FROM execution_assignments a
           WHERE a.run_id = runs.id AND runs.id <> $1`,
          [runId],
        );
        await bgClient.query(
          `INSERT INTO workspaces (
             id, run_id, project_id, branch, ownership_kind, execution_host_id,
             preparation_assignment_id, workspace_generation, workspace_input_digest,
             execution_workspace_id
           )
           SELECT
             gen_random_uuid(), a.run_id, $1, 'fixture', 'host_owned', $2,
             a.id, 1, $3, a.execution_workspace_id
           FROM execution_assignments a
           WHERE a.run_id <> $4`,
          [project.id, hostId, digest, runId],
        );
        await bgClient.query(
          `INSERT INTO execution_commands (
             id, run_id, execution_assignment_id, execution_host_id, assignment_epoch,
             kind, target_session_id, payload, result, state, max_attempts, completed_at
           )
           SELECT
             gen_random_uuid()::text, a.run_id, a.id, $1, 1,
             'workspace.materialize', a.execution_workspace_id,
             $2::jsonb, $3::jsonb, 'succeeded', 3, now()
           FROM execution_assignments a
           WHERE a.run_id <> $4`,
          [
            hostId,
            { generation: 1, manifestDigest: digest, objects: [] },
            { generation: 1, inputGeneration: 1, manifestDigest: digest },
            runId,
          ],
        );
        await bgClient.query(
          `UPDATE workspaces SET workspace_materialization_generation = 1 WHERE run_id <> $1`,
          [runId],
        );
        await bgClient.query(
          `UPDATE runs SET status = 'Running' WHERE id <> $1`,
          [runId],
        );
        await bgClient.query(
          `WITH seeds AS (
             SELECT
               gen_random_uuid()::text AS cmd_id,
               a.id AS assignment_id,
               a.run_id,
               a.execution_workspace_id
             FROM execution_assignments a
             WHERE a.run_id <> $10
           )
           INSERT INTO execution_commands (
             id, run_id, execution_assignment_id, execution_host_id, assignment_epoch,
             kind, target_session_id, payload, state, max_attempts, created_at
           )
           SELECT
             s.cmd_id,
             s.run_id,
             s.assignment_id,
             $1,
             1,
             'workspace.run',
             s.execution_workspace_id,
             jsonb_build_object(
               'generation', 1,
               'workload', 'cli',
               'declarationId', 'fixture-workspace',
               'inputGeneration', 1,
               'inputDigest', $2::text,
               'isolationIntent', jsonb_build_object(
                 'version', 1,
                 'policy', $3::jsonb,
                 'policyDigest', $4::text,
                 'authorityDigest', $2::text,
                 'owner', jsonb_build_object(
                   'kind', 'workspace_command',
                   'commandId', s.cmd_id,
                   'runId', s.run_id,
                   'assignmentId', s.assignment_id,
                   'assignmentEpoch', 1
                 ),
                 'target', jsonb_build_object(
                   'hostKey', $5::text,
                   'storeId', $6::text,
                   'bootId', $7::text,
                   'capabilityDigest', $2::text,
                   'workspace', jsonb_build_object('id', s.execution_workspace_id, 'generation', 1)
                 ),
                 'expiresAt', $8::text
               )
             ),
             'queued',
             3,
             $9::timestamptz
           FROM seeds s`,
          [
            hostId,
            digest,
            runtimePolicy,
            policyDigest,
            hostKey,
            storeId,
            bootId,
            expiresAt,
            workloadIssuedAt,
            runId,
          ],
        );
        await bgClient.query(
          `INSERT INTO execution_isolation_bindings (
             id, owner_kind, command_id, run_id, assignment_id, assignment_epoch,
             execution_host_id, host_key, host_store_id, host_boot_id, capability_digest,
             workspace_handle, workspace_generation, policy_digest, authority_digest,
             request_digest, isolation_intent, state, retry_deadline_at
           )
           SELECT
             gen_random_uuid(),
             'workspace_command',
             cmds.id,
             cmds.run_id,
             cmds.execution_assignment_id,
             1,
             $1,
             $2::text,
             $3::text,
             $4::text,
             $5::text,
             cmds.target_session_id,
             1,
             $6::text,
             $5::text,
             public.isolation_workspace_request_digest(cmds, $2::text),
             cmds.payload->'isolationIntent',
             'pending',
             $7::timestamptz
           FROM execution_commands cmds
           WHERE cmds.kind = 'workspace.run' AND cmds.run_id <> $8`,
          [
            hostId,
            hostKey,
            storeId,
            bootId,
            digest,
            policyDigest,
            expiresAt,
            runId,
          ],
        );
        await bgClient.query("COMMIT");
      } finally {
        await bgClient.query("ROLLBACK");
        bgClient.release();
      }

      await database.pool.query(
        "ANALYZE execution_isolation_bindings; ANALYZE runs; ANALYZE execution_commands;",
      );

      const explainPlan = async (
        query: string,
        params: unknown[],
      ): Promise<string> => {
        const res = await database.pool.query<{ "QUERY PLAN": string }>(
          `EXPLAIN (FORMAT TEXT) ${query}`,
          params,
        );

        return res.rows.map((row) => row["QUERY PLAN"]).join("\n");
      };

      const commandGuardPlan = await explainPlan(
        `SELECT 1 FROM public.execution_isolation_bindings b
         WHERE b.run_id = $1 AND b.state <> 'retired'`,
        [runId],
      );

      expect(commandGuardPlan).toMatch(/isolation_binding_run_idx/);
      expect(commandGuardPlan).not.toMatch(
        /Seq Scan on execution_isolation_bindings/,
      );

      const workspaceReleasePlan = await explainPlan(
        `SELECT 1 FROM public.execution_isolation_bindings binding
         WHERE binding.execution_host_id = $1
           AND binding.workspace_handle = $2
           AND binding.state <> 'retired'`,
        [hostId, handle],
      );

      expect(workspaceReleasePlan).toMatch(/isolation_binding_workspace_idx/);
      expect(workspaceReleasePlan).not.toMatch(
        /Seq Scan on execution_isolation_bindings/,
      );

      const projectionPlan = await explainPlan(
        `SELECT DISTINCT ON (b.slot_key) b.slot_key, b.state
         FROM public.execution_isolation_bindings b
         INNER JOIN public.runs r
           ON r.id = b.run_id AND r.execution_assignment_id = b.assignment_id
         INNER JOIN public.execution_commands c
           ON c.id = b.command_id
         LEFT JOIN public.run_session_incarnations i
           ON i.id = b.incarnation_id
         LEFT JOIN public.run_sessions s
           ON s.id = i.run_session_id
         WHERE b.run_id = $1
         ORDER BY b.slot_key, c.created_at DESC, b.id DESC
         LIMIT 64`,
        [runId],
      );

      expect(projectionPlan).toMatch(/isolation_binding_run_projection_idx/);
      expect(projectionPlan).not.toMatch(
        /Seq Scan on execution_isolation_bindings/,
      );

      await expect(
        readRunIsolationProjection(database.db as unknown as Db, runId),
      ).resolves.toMatchObject({ version: 1 });
    } finally {
      await database.stop();
    }
  }, 120_000);
});
