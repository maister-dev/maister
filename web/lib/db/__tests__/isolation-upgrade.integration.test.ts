import type { ExecutionHostRead } from "../../../../runtime/execution-host-reads";

import { createHash, randomUUID } from "node:crypto";

import { describe, expect, it } from "vitest";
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

import { seedInFlightIsolationUpgrade } from "./isolation-upgrade-fixture";

import * as dbSchema from "@/lib/db/schema";
import { executionIsolationBindings } from "@/lib/db/schema";
import {
  getCommand,
  claimDelivering,
  markFailed,
  markSucceeded,
} from "@/lib/execution-host/commands";
import { applyWorkspaceEvidence } from "@/lib/execution-host/events/workspace-prepare-projector";
import { ExecutionEventProjectionError } from "@/lib/execution-host/events/projector";
import { holdOutboundCommandForReceipt } from "@/lib/execution-host/outbound-command-continuity";
import { assertExecutionHostReadOwner } from "@/lib/execution-host/transports/read-authority";
import {
  foldUnsentWorkspaceIsolationRetirement,
  refuseUnsentWorkspaceDispatch,
  foldWorkspaceIsolationRetirement,
  WorkspaceIsolationSettlementError,
} from "@/lib/execution-host/workspace-isolation-retirement";
import { testRunnerSnapshot } from "@/lib/__tests__/runner-fixtures";
import {
  seedLocalHost,
  seedProjectRow,
  seedRun,
} from "@/test-support/execution-host-seed";
import { upgradeMainTestDb } from "@/test-support/migration-upgrade";
import {
  declareCurrentTestDatabaseWriter,
  startMainPostgresTestDb,
  startMainPostgresTestDbUpTo,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";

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
    version: 1,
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
  const requestWitness = {
    metadataToken: digest,
    sourceRevision: "0",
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
    sessions: [
      {
        sessionName: decision.slot,
        runnerId: runner,
        runnerSnapshot,
        runnerConfigDigest: digest,
        isolationDecision: decision,
      },
    ],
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
  });
  it("IT-EDGE-ISO-24 fences applied evidence, expired session commands and interrupted compaction through drain", async () => {
    const database = await startMainPostgresTestDb({
      databaseName: "execution_isolation_clean",
    });

    try {
      await declareCurrentTestDatabaseWriter(database);
      const project = await seedProjectRow(database.db);
      const boot = randomUUID();
      const host = await seedLocalHost(database.db, { bootId: boot });
      const mode = await database.pool.query(
        "SELECT (public.isolation_platform_settings()).isolation_admission_state",
      );

      expect(mode.rows).toEqual([{ isolation_admission_state: "prepare" }]);
      await database.pool.query(
        "INSERT INTO platform_runtime_settings(id) VALUES('singleton')",
      );
      const runtime = {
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
      const policyDigest = isolationPolicyDigest(runtime);
      const authorityDigest = "a".repeat(64);
      const capabilityDigest = "b".repeat(64);
      const appliedDigest = "c".repeat(64);
      const retirementDigest = "d".repeat(64);
      const expiresAt = new Date(Date.now() + 60_000).toISOString();
      const run = randomUUID();
      const assignment = randomUUID();
      const command = randomUUID();
      const binding = randomUUID();
      const session = randomUUID();
      const hostSession = randomUUID();
      const incarnation = randomUUID();
      const scope = randomUUID();
      const store = randomUUID();
      const workspace = randomUUID();
      const handle = `ws_${workspace.replaceAll("-", "")}`;

      await database.pool.query(
        "UPDATE execution_hosts SET capabilities=capabilities || jsonb_build_object('capabilityEvidence',jsonb_build_object('storeId',$2::text,'bootId',$3::text)) WHERE id=$1",
        [host.id, store, boot],
      );
      const updateSettings =
        "UPDATE projects SET isolation_policy=$2, isolation_revision=$3 WHERE id=$1";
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
        platform: 0,
        project: { id: project.id, revision: 1 },
        runner: null,
        authorityDigest,
      };
      const workspacePolicy = { ...runtime, workspace: "worktree" } as const;
      const workspacePolicyDigest = isolationPolicyDigest(workspacePolicy);
      const decision = {
        version: 1,
        slot: "default",
        runnerId: null,
        required: true,
        policy: runtime,
        policyDigest,
        sourceRevisions,
      };
      const insertRun = `INSERT INTO runs(id,project_id,run_kind,status,flow_version,flow_revision,isolation_capture_version,isolation_decisions)
                        VALUES($1,$2,'scratch','Running','scratch','manual',1,$3)`;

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
      const workloadCommandId = randomUUID();
      const workloadBindingId = randomUUID();
      const workloadIntent = {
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
      const issuedAt = new Date().toISOString();
      const workloadRequest = {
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
      const workloadDigest = workspaceCommandRequestDigest(workloadRequest, {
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

      const workloadDb = drizzle(database.pool, { schema: dbSchema });
      const rollback = new Error("roll back the original terminal transaction");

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
      const workloadExecutionId = randomUUID();
      const result = {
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
      const receipt = {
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
        await expect(
          foldWorkspaceIsolationRetirement(tx, workload, host.hostKey, {
            ...receipt,
            isolationRetirement: {
              ...receipt.isolationRetirement,
              evidenceDigest: "e".repeat(64),
            },
          }),
        ).rejects.toBeInstanceOf(WorkspaceIsolationSettlementError);
      });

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
    } finally {
      await database.stop();
    }
  });
});
