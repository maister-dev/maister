import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import { resolve } from "node:path";

import { eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  isOperationalHostBaselineV3,
  operationalHostBaselineV3Schema,
  readOperationalBaselineHead,
} from "@/lib/agents/operational-baseline";
import { issueCompanyAgentRunToken } from "@/lib/agents/tokens";
import { findResumableOperationalPreserveClaim } from "@/lib/gc/operational-remote-disposition";
import { workspaceEvidenceDigest } from "../../../../runtime/workspace-prepare";
import { createMigrationRootThrough } from "@/lib/db/m43-cutover-migration-root";
import * as schema from "@/lib/db/schema";
import { testPlatformRunnerRow } from "@/lib/__tests__/runner-fixtures";
import { declareStageDHostRegistryWriter } from "@/lib/db/stage-d-writer-capability";
import {
  AGENT_PREPARATION_WRITER_CAPABILITY,
  EXECUTION_AB_WRITER_CAPABILITY,
  REMOTE_PROJECT_WRITER_SQL,
  SCRATCH_INPUT_DELIVERY_WRITER_CAPABILITY,
  SCRATCH_INPUT_DELIVERY_WRITER_SETTING,
  TASK_LAUNCH_WRITER_CAPABILITY,
  TASK_LAUNCH_WRITER_SETTING,
  TASK_QUALIFICATION_WRITER_CAPABILITY,
  TASK_QUALIFICATION_WRITER_SETTING,
  WRITER_CAPABILITY_SETTING,
} from "@/lib/db/writer-capability";
import { commandReceiptFamily } from "@/lib/execution-host/command-authority";
import { companyBindingDigest } from "@/lib/execution-host/company-grants";
import {
  enqueueWorkspaceIntegrityAdvance,
  enqueueWorkspaceIntegrityCapture,
  enqueueWorkspaceIntegrityVerify,
  loadFreshIntegrityLimitsSnapshot,
} from "@/lib/execution-host/operational-integrity";
import type { RunResultContract } from "@/lib/run-results/types";
import { insertHistoricalPlatformRunner } from "@/test-support/historical-platform-runners";
import { seedProject } from "@/test-support/execution-host-seed";
import {
  loadHostRow,
  seedCompanySpecialistPackage,
} from "@/test-support/remote-company";
import {
  declareCurrentTestDatabaseWriter,
  startBarePostgresTestDb,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";

const {
  agents,
  executionAssignments,
  executionCommands,
  executionHosts,
  platformRuntimeSettings,
  runs,
  workspaces,
} = schema;

const migrationsFolder = resolve("lib/db/migrations");
const DIGEST_A = "a".repeat(64);
const DIGEST_B = "b".repeat(64);
const DIGEST_C = "c".repeat(64);
const DIGEST_D = "d".repeat(64);
const HEAD_SHA = "1".repeat(40);
const WS_HANDLE = `ws_${"e".repeat(32)}`;

function makeResultContract(): RunResultContract {
  return {
    kind: "agent_operational",
    schemaRef: "agent_operational",
    schemaVersion: 1,
    semanticVersion: 1,
    required: true,
    sha256: DIGEST_A,
    schema: { schemaVersion: 1, fields: [] },
    definition: { completion: { contract: "operational_v1" } },
    provenance: { source: "test" },
    promptAppendix: "",
  } as unknown as RunResultContract;
}

// The latest Drizzle insert builders also name columns absent from 0540/0541.
async function seedHistoricalOperationalRun(
  database: StartedPostgresTestDb,
  row: Pick<typeof runs.$inferInsert,
    "id" | "projectId" | "flowVersion" | "status" | "workspaceMode" |
    "operationalIntegrityBaseline" | "operationalTerminal"
  >,
): Promise<void> {
  await database.pool.query(
    `INSERT INTO runs (
       id, project_id, flow_version, run_kind, agent_kind, agent_workspace, status,
       workspace_mode, result_contract, operational_integrity_baseline, operational_terminal
     ) VALUES ($1, $2, $3, 'agent', 'operational', 'none', $4, $5, $6, $7, $8)`,
    [
      row.id, row.projectId, row.flowVersion, row.status, row.workspaceMode ?? null,
      makeResultContract(), row.operationalIntegrityBaseline ?? null, row.operationalTerminal ?? null,
    ],
  );
}

function makeV1Baseline() {
  return {
    version: 1 as const,
    generation: 0,
    resourceKind: "plain_directory" as const,
    capturedAt: "2026-12-19T00:00:00.000Z",
    head: null,
    branch: null,
    indexDigest: null,
    indexContentDigest: null,
    historyDigest: null,
    gitIdentity: null,
    refs: [],
    source: [],
    platform: [],
  };
}

function makeV3Baseline(args: {
  generation: number;
  observationId: string;
  baselineDigest: string;
  materializationDigest: string | null;
  contextVectorDigest: string | null;
  hostId: string;
  projectId: string;
  resourceId: string;
  workspaceId: string;
  resourceKind?: "plain_directory" | "ephemeral_checkout" | "worktree";
  head?: string | null;
}) {
  const resourceKind = args.resourceKind ?? "plain_directory";
  const isGit = resourceKind !== "plain_directory";
  return operationalHostBaselineV3Schema.parse({
    version: 3,
    generation: args.generation,
    resourceKind,
    capturedAt: "2026-12-19T00:00:00.000Z",
    head: isGit ? (args.head ?? HEAD_SHA) : null,
    branch: null,
    observationId: args.observationId,
    baselineDigest: args.baselineDigest,
    sourceDigest: DIGEST_A,
    sourceEntryCount: isGit ? 1 : 0,
    materializationDigest: args.materializationDigest,
    contextVectorDigest: args.contextVectorDigest,
    owner: {
      kind: "execution_host",
      executionHostId: args.hostId,
      hostStoreId: "store-oa-0541",
      scopeKind: "project",
      scopeId: args.projectId,
      resourceId: args.resourceId,
      workspaceId: args.workspaceId,
      workspaceHandle: WS_HANDLE,
      workspaceGeneration: 1,
    },
    gitIdentity: isGit ? DIGEST_A : null,
    indexDigest: isGit ? DIGEST_A : null,
    indexContentDigest: isGit ? DIGEST_A : null,
    historyDigest: isGit ? DIGEST_A : null,
    gitConfigDigest: isGit ? DIGEST_A : null,
    worktreeConfigDigest: null,
    refs: {},
  });
}

describe("Migration OA (0541_remote_operational_integrity) schema, triggers, writer floor, and fresh limits", () => {
  let fixture: StartedPostgresTestDb;
  let projectId: string;
  let hostId: string;
  let preUpgradeV1RunId: string;

  async function upgradeThrough(tag: string): Promise<void> {
    const root = await createMigrationRootThrough(migrationsFolder, tag);
    try {
      await migrate(fixture.db, { migrationsFolder: root });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }

  beforeAll(async () => {
    fixture = await startBarePostgresTestDb({
      databaseName: "remote_operational_oa_0541",
    });
    // 1. Migrate through 0540 and seed a populated V1 operational run before upgrading to 0541
    await upgradeThrough("0540_external_scratch_input_drafts");
    await declareCurrentTestDatabaseWriter(fixture);

    projectId = await seedProject(fixture.db);
    hostId = randomUUID();
    await fixture.db.transaction(async (tx) => {
      await declareStageDHostRegistryWriter(tx);
      await tx.insert(executionHosts).values({
        id: hostId,
        hostKey: "eh_" + hostId.replaceAll("-", ""),
        kind: "outbound",
        displayName: "Remote OA Host",
        transport: { kind: "outbound" },
      });
    });

    preUpgradeV1RunId = randomUUID();
    await seedHistoricalOperationalRun(fixture, {
      id: preUpgradeV1RunId,
      projectId,
      flowVersion: "agent",
      status: "Pending",
      operationalIntegrityBaseline: makeV1Baseline(),
    });

    // Ensure singleton platform_runtime_settings row exists for settings mutation test
    await fixture.pool.query(
      "INSERT INTO platform_runtime_settings (id) VALUES ('singleton') ON CONFLICT DO NOTHING",
    );

    // 2. Upgrade populated DB from 0540 -> latest (0541+)
    await migrate(fixture.db, { migrationsFolder });
    await declareCurrentTestDatabaseWriter(fixture);
  }, 300_000);

  afterAll(async () => {
    await fixture?.stop();
  });

  it("IT-ROI-08 validates OA (0541) tables, V3 baseline function, workspace command family, fresh per-scan limits without execution_command_requests, and capture->materialize->advance->session lifecycle", async () => {
    // 1. Populated upgrade preserved pre-existing V1 run intact
    const [preserved] = await fixture.db
      .select()
      .from(runs)
      .where(eq(runs.id, preUpgradeV1RunId));
    expect(preserved?.operationalIntegrityBaseline?.version).toBe(1);

    // 2. All 3 integrity command kinds classify as "workspace" receipt family (skip ordinary retirement)
    for (const kind of [
      "workspace.integrity.capture",
      "workspace.integrity.advance",
      "workspace.integrity.verify",
    ] as const) {
      expect(commandReceiptFamily({ kind, payload: {} })).toBe("workspace");
    }

    // 3. Fresh per-scan settings: changing platform_runtime_settings emits two distinct limitsDigests
    const snap1 = await loadFreshIntegrityLimitsSnapshot(fixture.db, {
      now: new Date("2026-12-19T12:00:00.000Z"),
    });
    await fixture.db
      .update(platformRuntimeSettings)
      .set({ workspaceIntegrityMaxEntries: 42_000 })
      .where(eq(platformRuntimeSettings.id, "singleton"));
    const snap2 = await loadFreshIntegrityLimitsSnapshot(fixture.db, {
      now: new Date("2026-12-19T12:00:00.000Z"),
    });
    expect(snap1.digest).not.toBe(snap2.digest);
    expect(snap2.maxEntries).toBe(42_000);
    expect(snap2.provenance.maxEntries).toBe("db");

    // 4. Full valid V3 lifecycle: Pending run -> workspace -> resource -> capture(0) -> materialize -> advance(1) -> session.create
    const runId = randomUUID();
    const assignmentId = randomUUID();
    const workspaceId = randomUUID();
    const resourceId = randomUUID();

    await fixture.db.transaction(async (tx) => {
      await declareStageDHostRegistryWriter(tx);
      await tx.insert(runs).values({
        id: runId,
        projectId,
        runKind: "agent",
        flowVersion: "agent",
        agentKind: "operational",
        agentWorkspace: "repo_read",
        persistent: false,
        status: "Pending",
        resultContract: makeResultContract(),
      });
      await tx.insert(executionAssignments).values({
        id: assignmentId,
        runId,
        executionHostId: hostId,
        epoch: 1,
        state: "active",
        placementReason: "launch",
        executionWorkspaceId: WS_HANDLE,
      });
      await tx
        .update(runs)
        .set({ executionAssignmentId: assignmentId })
        .where(eq(runs.id, runId));
      await tx.insert(workspaces).values({
        id: workspaceId,
        projectId,
        runId,
        branch: `op-${runId.slice(0, 8)}`,
        baseBranch: "main",
        baseCommit: HEAD_SHA,
        ownershipKind: "host_owned",
        executionHostId: hostId,
        executionWorkspaceId: WS_HANDLE,
        workspaceGeneration: 1,
        workspaceInputDigest: DIGEST_A,
        preparationAssignmentId: assignmentId,
      });
    });

    await fixture.pool.query(
      `INSERT INTO operational_workspace_resources
        (id, run_id, owner_kind, project_id, role, ordinal, workspace_id,
         execution_host_id, host_store_id, execution_workspace_id,
         workspace_generation, resource_kind, pinned_commit)
       VALUES ($1,$2,'project',$3,'primary',0,$4,$5,'store-oa-0541',$6,1,'ephemeral_checkout',$7)`,
      [resourceId, runId, projectId, workspaceId, hostId, WS_HANDLE, HEAD_SHA],
    );

    // Enqueue capture(0) directly into execution_commands.payload (zero rows in execution_command_requests)
    const { commandId: captureCmdId } = await enqueueWorkspaceIntegrityCapture(
      fixture.db,
      {
        runId,
        executionHostId: hostId,
        executionAssignmentId: assignmentId,
        assignmentEpoch: 1,
        workspaceHandle: WS_HANDLE,
        workspaceGeneration: 1,
        attempt: 1,
        expectedHead: HEAD_SHA,
        ownedBranchRef: null,
        limits: snap1,
      },
    );
    const reqRows = await fixture.pool.query(
      `SELECT count(*)::int AS c FROM execution_command_requests WHERE command_id = $1`,
      [captureCmdId],
    );
    expect(reqRows.rows[0]?.c).toBe(0);

    // Record clean capture(0) observation and set V3 gen 0 baseline
    const obs0Id = randomUUID();
    await fixture.pool.query(
      `INSERT INTO operational_integrity_observations
        (id, run_id, resource_id, command_id, execution_host_id, host_store_id,
         boot_id, assignment_id, assignment_epoch, stage, attempt, generation,
         baseline_digest, limits_snapshot, limits_digest, verdict, reason_codes,
         counters, receipt_digest, outbox_sequence, observed_at)
       VALUES ($1,$2,$3,$4,$5,'store-oa-0541','boot-1',$6,1,'capture',1,0,$7,$8,$9,'clean','{}','{"entries":1,"bytes":12,"durationMs":5}',$10,1,now())`,
      [
        obs0Id,
        runId,
        resourceId,
        captureCmdId,
        hostId,
        assignmentId,
        DIGEST_B,
        JSON.stringify(snap1),
        snap1.digest,
        DIGEST_C,
      ],
    );
    const v3Gen0 = makeV3Baseline({
      generation: 0,
      observationId: obs0Id,
      baselineDigest: DIGEST_B,
      materializationDigest: null,
      contextVectorDigest: null,
      hostId,
      projectId,
      resourceId,
      workspaceId,
      resourceKind: "ephemeral_checkout",
      head: HEAD_SHA,
    });
    await fixture.db
      .update(runs)
      .set({ operationalIntegrityBaseline: v3Gen0 })
      .where(eq(runs.id, runId));

    // Verify top-level head preserved for qualification.ts:833
    const [afterGen0] = await fixture.db
      .select()
      .from(runs)
      .where(eq(runs.id, runId));
    expect(isOperationalHostBaselineV3(afterGen0?.operationalIntegrityBaseline)).toBe(true);
    expect(readOperationalBaselineHead(afterGen0?.operationalIntegrityBaseline)).toBe(HEAD_SHA);

    // Now workspace.materialize succeeds!
    const matCmdId = randomUUID();
    await fixture.db.insert(executionCommands).values({
      id: matCmdId,
      runId,
      executionHostId: hostId,
      executionAssignmentId: assignmentId,
      assignmentEpoch: 1,
      targetSessionId: WS_HANDLE,
      kind: "workspace.materialize",
      payload: {
        generation: 1,
        manifestDigest: DIGEST_D,
        objects: [{ objectId: randomUUID(), sha256: DIGEST_D }],
      },
      state: "succeeded",
      maxAttempts: 5,
      completedAt: new Date(),
    });
    await fixture.db
      .update(workspaces)
      .set({
        workspaceMaterializationGeneration: 1,
      })
      .where(eq(workspaces.id, workspaceId));

    // Enqueue advance(0 -> 1) with fresh snap2
    const { commandId: advanceCmdId } = await enqueueWorkspaceIntegrityAdvance(
      fixture.db,
      {
        runId,
        executionHostId: hostId,
        executionAssignmentId: assignmentId,
        assignmentEpoch: 1,
        workspaceHandle: WS_HANDLE,
        workspaceGeneration: 1,
        attempt: 1,
        expectedBaselineGeneration: 0,
        expectedBaselineDigest: DIGEST_B,
        materializationDigest: DIGEST_D,
        limits: snap2,
      },
    );
    const obs1Id = randomUUID();
    await fixture.pool.query(
      `INSERT INTO operational_integrity_observations
        (id, run_id, resource_id, command_id, execution_host_id, host_store_id,
         boot_id, assignment_id, assignment_epoch, stage, attempt, prior_generation,
         generation, baseline_digest, materialization_digest, limits_snapshot,
         limits_digest, verdict, reason_codes, counters, receipt_digest,
         outbox_sequence, observed_at)
       VALUES ($1,$2,$3,$4,$5,'store-oa-0541','boot-1',$6,1,'advance',1,0,1,$7,$8,$9,$10,'clean','{}','{"entries":1,"bytes":12,"durationMs":7}',$11,2,now())`,
      [
        obs1Id,
        runId,
        resourceId,
        advanceCmdId,
        hostId,
        assignmentId,
        DIGEST_C,
        DIGEST_D,
        JSON.stringify(snap2),
        snap2.digest,
        DIGEST_D,
      ],
    );
    const v3Gen1 = makeV3Baseline({
      generation: 1,
      observationId: obs1Id,
      baselineDigest: DIGEST_C,
      materializationDigest: DIGEST_D,
      contextVectorDigest: null,
      hostId,
      projectId,
      resourceId,
      workspaceId,
      resourceKind: "ephemeral_checkout",
      head: HEAD_SHA,
    });
    await fixture.db
      .update(runs)
      .set({ operationalIntegrityBaseline: v3Gen1 })
      .where(eq(runs.id, runId));

    // Verify enqueueWorkspaceIntegrityVerify works on active assignment
    const { commandId: verifyCmdId } = await enqueueWorkspaceIntegrityVerify(
      fixture.db,
      {
        runId,
        executionHostId: hostId,
        executionAssignmentId: assignmentId,
        assignmentEpoch: 1,
        workspaceHandle: WS_HANDLE,
        workspaceGeneration: 1,
        verifyPhase: "pre_create",
        attempt: 1,
        expectedBaselineGeneration: 1,
        expectedBaselineDigest: DIGEST_C,
        materializationDigest: DIGEST_D,
        limits: snap2,
      },
    );
    expect(verifyCmdId).toBeTruthy();

    // Now session.create succeeds at gen 1!
    const createCmdId = randomUUID();
    await fixture.db.insert(executionCommands).values({
      id: createCmdId,
      runId,
      executionHostId: hostId,
      executionAssignmentId: assignmentId,
      assignmentEpoch: 1,
      targetSessionId: null,
      kind: "session.create",
      payload: { executionWorkspaceId: WS_HANDLE },
      state: "queued",
      maxAttempts: 5,
    });
  }, 60_000);

  it("IT-EDGE-ROI-03 rejects observation tamper, materialize before capture(0), session.create at gen 0, unverified V3 advance, V1<->V3 switching, missing writer GUC, and workspace commands under specialist cancellation", async () => {
    const runId = randomUUID();
    const assignmentId = randomUUID();
    const workspaceId = randomUUID();
    const resourceId = randomUUID();
    const wsHandle2 = `ws_${"f".repeat(32)}`;

    await fixture.db.transaction(async (tx) => {
      await declareStageDHostRegistryWriter(tx);
      await tx.insert(runs).values({
        id: runId,
        projectId,
        runKind: "agent",
        flowVersion: "agent",
        agentKind: "operational",
        agentWorkspace: "none",
        persistent: false,
        status: "Pending",
        resultContract: makeResultContract(),
      });
      await tx.insert(executionAssignments).values({
        id: assignmentId,
        runId,
        executionHostId: hostId,
        epoch: 1,
        state: "active",
        placementReason: "launch",
        executionWorkspaceId: wsHandle2,
      });
      await tx
        .update(runs)
        .set({ executionAssignmentId: assignmentId })
        .where(eq(runs.id, runId));
      await tx.insert(workspaces).values({
        id: workspaceId,
        projectId,
        runId,
        branch: `op-${runId.slice(0, 8)}`,
        baseBranch: "main",
        baseCommit: null,
        ownershipKind: "host_owned",
        executionHostId: hostId,
        executionWorkspaceId: wsHandle2,
        workspaceGeneration: 1,
        workspaceInputDigest: DIGEST_A,
        preparationAssignmentId: assignmentId,
      });
    });
    await fixture.pool.query(
      `INSERT INTO operational_workspace_resources
        (id, run_id, owner_kind, project_id, role, ordinal, workspace_id,
         execution_host_id, host_store_id, execution_workspace_id,
         workspace_generation, resource_kind)
       VALUES ($1,$2,'project',$3,'primary',0,$4,$5,'store-oa-0541',$6,1,'plain_directory')`,
      [resourceId, runId, projectId, workspaceId, hostId, wsHandle2],
    );

    // 1. workspace.materialize BEFORE capture(0) fails with 23514
    await expect(
      fixture.db.insert(executionCommands).values({
        id: randomUUID(),
        runId,
        executionHostId: hostId,
        executionAssignmentId: assignmentId,
        assignmentEpoch: 1,
        targetSessionId: wsHandle2,
        kind: "workspace.materialize",
        payload: {
          generation: 1,
          manifestDigest: DIGEST_D,
          objects: [{ objectId: randomUUID(), sha256: DIGEST_D }],
        },
        state: "queued",
      maxAttempts: 5,
      }),
    ).rejects.toMatchObject({
      cause: { code: "23514", constraint: "operational_capture_before_materialize_required" },
    });

    // Seed capture(0) observation + V3 gen 0 baseline
    const snap = await loadFreshIntegrityLimitsSnapshot(fixture.db);
    const { commandId: capCmdId } = await enqueueWorkspaceIntegrityCapture(
      fixture.db,
      {
        runId,
        executionHostId: hostId,
        executionAssignmentId: assignmentId,
        assignmentEpoch: 1,
        workspaceHandle: wsHandle2,
        workspaceGeneration: 1,
        attempt: 1,
        expectedHead: null,
        ownedBranchRef: null,
        limits: snap,
      },
    );
    const obs0Id = randomUUID();
    await fixture.pool.query(
      `INSERT INTO operational_integrity_observations
        (id, run_id, resource_id, command_id, execution_host_id, host_store_id,
         boot_id, assignment_id, assignment_epoch, stage, attempt, generation,
         baseline_digest, limits_snapshot, limits_digest, verdict, reason_codes,
         counters, receipt_digest, outbox_sequence, observed_at)
       VALUES ($1,$2,$3,$4,$5,'store-oa-0541','boot-1',$6,1,'capture',1,0,$7,$8,$9,'clean','{}','{"entries":0,"bytes":0,"durationMs":1}',$10,1,now())`,
      [
        obs0Id,
        runId,
        resourceId,
        capCmdId,
        hostId,
        assignmentId,
        DIGEST_B,
        JSON.stringify(snap),
        snap.digest,
        DIGEST_C,
      ],
    );

    // 2. Direct SQL UPDATE and DELETE on operational_integrity_observations rejected (23514)
    await expect(
      fixture.pool.query(
        `UPDATE operational_integrity_observations SET verdict = 'changed' WHERE id = $1`,
        [obs0Id],
      ),
    ).rejects.toMatchObject({
      code: "23514",
      constraint: "operational_integrity_observations_immutable",
    });
    await expect(
      fixture.pool.query(
        `DELETE FROM operational_integrity_observations WHERE id = $1`,
        [obs0Id],
      ),
    ).rejects.toMatchObject({
      code: "23514",
      constraint: "operational_integrity_observations_immutable",
    });

    const v3Gen0 = operationalHostBaselineV3Schema.parse({
      ...makeV3Baseline({
        generation: 0,
        observationId: obs0Id,
        baselineDigest: DIGEST_B,
        materializationDigest: null,
        contextVectorDigest: null,
        hostId,
        projectId,
        resourceId,
        workspaceId,
      }),
      owner: {
        kind: "execution_host",
        executionHostId: hostId,
        hostStoreId: "store-oa-0541",
        scopeKind: "project",
        scopeId: projectId,
        resourceId,
        workspaceId,
        workspaceHandle: wsHandle2,
        workspaceGeneration: 1,
      },
    });
    await fixture.db
      .update(runs)
      .set({ operationalIntegrityBaseline: v3Gen0 })
      .where(eq(runs.id, runId));

    // 3. session.create at generation = 0 fails with 23514 even if workspace_materialization_generation = 1
    await fixture.db
      .update(workspaces)
      .set({
        workspaceMaterializationGeneration: 1,
      })
      .where(eq(workspaces.id, workspaceId));
    await expect(
      fixture.db.insert(executionCommands).values({
        id: randomUUID(),
        runId,
        executionHostId: hostId,
        executionAssignmentId: assignmentId,
        assignmentEpoch: 1,
        targetSessionId: null,
        kind: "session.create",
        payload: { executionWorkspaceId: wsHandle2 },
        state: "queued",
      maxAttempts: 5,
      }),
    ).rejects.toMatchObject({
      cause: { code: "23514", constraint: "operational_advance_before_session_required" },
    });

    // 4. V3 advance WITHOUT committed clean advance observation fails with 23514
    const fakeV3Gen1 = {
      ...v3Gen0,
      generation: 1,
      observationId: randomUUID(),
      baselineDigest: DIGEST_C,
      materializationDigest: DIGEST_D,
    };
    await expect(
      fixture.pool.query(
        `UPDATE runs SET operational_integrity_baseline = $1::jsonb WHERE id = $2`,
        [JSON.stringify(fakeV3Gen1), runId],
      ),
    ).rejects.toMatchObject({
      code: "23514",
      constraint: "runs_operational_baseline_immutable",
    });

    // 5. V3 -> V1 switching fails with 23514, and V1 -> V3 switching fails with 23514
    await expect(
      fixture.pool.query(
        `UPDATE runs SET operational_integrity_baseline = $1::jsonb WHERE id = $2`,
        [JSON.stringify(makeV1Baseline()), runId],
      ),
    ).rejects.toMatchObject({
      code: "23514",
      constraint: "runs_operational_baseline_immutable",
    });
    await expect(
      fixture.pool.query(
        `UPDATE runs SET operational_integrity_baseline = $1::jsonb WHERE id = $2`,
        [JSON.stringify(v3Gen0), preUpgradeV1RunId],
      ),
    ).rejects.toMatchObject({
      code: "23514",
      constraint: "runs_operational_baseline_immutable",
    });

    // 6. Legacy connection WITHOUT maister.remote_operational_writer='v1' cannot write V3 observations/baselines,
    //    while legacy V1 baseline updates under agent_preparation_writer='v2' still succeed!
    const legacyClient = new Client({ connectionString: fixture.databaseUrl });
    await legacyClient.connect();
    try {
      await legacyClient.query(
        `SET ${WRITER_CAPABILITY_SETTING} = '${EXECUTION_AB_WRITER_CAPABILITY}';
         SET ${TASK_QUALIFICATION_WRITER_SETTING} = '${TASK_QUALIFICATION_WRITER_CAPABILITY}';
         SET maister.agent_preparation_writer = '${AGENT_PREPARATION_WRITER_CAPABILITY}';
         SET ${TASK_LAUNCH_WRITER_SETTING} = '${TASK_LAUNCH_WRITER_CAPABILITY}';
         SET ${SCRATCH_INPUT_DELIVERY_WRITER_SETTING} = '${SCRATCH_INPUT_DELIVERY_WRITER_CAPABILITY}';
         ${REMOTE_PROJECT_WRITER_SQL}`,
      );
      await expect(
        legacyClient.query(
          `INSERT INTO operational_integrity_observations
            (id, run_id, resource_id, command_id, execution_host_id, host_store_id,
             boot_id, assignment_id, assignment_epoch, stage, attempt, generation,
             baseline_digest, limits_snapshot, limits_digest, verdict, reason_codes,
             counters, receipt_digest, outbox_sequence, observed_at)
           VALUES ($1,$2,$3,$4,$5,'store-oa-0541','boot-1',$6,1,'verify',1,0,$7,$8,$9,'clean','{}','{"entries":0,"bytes":0,"durationMs":1}',$10,2,now())`,
          [
            randomUUID(),
            runId,
            resourceId,
            randomUUID(),
            hostId,
            assignmentId,
            DIGEST_B,
            JSON.stringify(snap),
            snap.digest,
            DIGEST_C,
          ],
        ),
      ).rejects.toMatchObject({
        code: "23514",
        constraint: "remote_operational_writer_required",
      });

      // Legacy V1 generation advance under v2 writer still succeeds
      const v1Gen1 = { ...makeV1Baseline(), generation: 1 };
      await expect(
        legacyClient.query(
          `UPDATE runs SET operational_integrity_baseline = $1::jsonb WHERE id = $2`,
          [JSON.stringify(v1Gen1), preUpgradeV1RunId],
        ),
      ).resolves.toBeTruthy();
    } finally {
      await legacyClient.end();
    }

    // 7. Specialist cancellation intent blocks workspace.integrity.capture/advance & workspace.prepare/materialize
    const triggerSql = await fixture.pool.query(
      `SELECT pg_get_triggerdef(oid) AS def FROM pg_trigger WHERE tgname = 'specialist_cancellation_command_guard'`,
    );
    const def = String(triggerSql.rows[0]?.def ?? "");
    expect(def).toContain("workspace.prepare");
    expect(def).toContain("workspace.materialize");
    expect(def).toContain("workspace.run");
    expect(def).toContain("workspace.integrity.capture");
    expect(def).toContain("workspace.integrity.advance");
  }, 60_000);

  it("OD (0541 -> 0542): upgrades populated DB, enforces diagnostic_archived check, partial index, failed-prepare disposal, publication fence, and cleanup lease guard", async () => {
    // 1. Apply migrations through 0541 on a fresh bare DB, seed populated rows, then upgrade to 0542.
    const db = await startBarePostgresTestDb({
      databaseName: "remote_op_od_0542_upgrade",
    });
    let dir0541: string | null = null;
    try {
      dir0541 = await createMigrationRootThrough(
        migrationsFolder,
        "0541_remote_operational_integrity",
      );
      await migrate(db.db, { migrationsFolder: dir0541 });
      await declareCurrentTestDatabaseWriter(db);

      const projectId = await seedProject(db.db);
      const hostId = randomUUID();
      await db.db.transaction(async (tx) => {
        await declareStageDHostRegistryWriter(tx);
        await tx.insert(executionHosts).values({
          id: hostId,
          hostKey: `eh_${randomUUID().replaceAll("-", "")}`,
          displayName: "OD Upgrade Host",
          kind: "local_direct",
          transport: { kind: "local_direct" },
          capabilities: {},
        });
      });

      const runId = randomUUID();
      const assignmentId = randomUUID();
      await seedHistoricalOperationalRun(db, {
        id: runId,
        projectId,
        flowVersion: "1.0.0",
        workspaceMode: "own",
        status: "Pending",
      });
      await db.db.insert(executionAssignments).values({
        id: assignmentId,
        runId,
        executionHostId: hostId,
        epoch: 1,
        state: "active",
        placementReason: "launch",
      });
      await db.db
        .update(runs)
        .set({ executionAssignmentId: assignmentId })
        .where(eq(runs.id, runId));
      const wsId = randomUUID();
      await db.pool.query(
        `INSERT INTO workspaces (
           id, project_id, run_id, branch, ownership_kind, execution_host_id,
           execution_workspace_id, preparation_assignment_id,
           workspace_generation, workspace_input_digest, lifecycle_operation_state
         ) VALUES ($1, $2, $3, $4, 'host_owned', $5, NULL, $6, 1, $7, 'none')`,
        [
          wsId,
          projectId,
          runId,
          `maister/op-${runId.slice(0, 8)}`,
          hostId,
          assignmentId,
          "a".repeat(64),
        ],
      );
      const prepCmdId = randomUUID();
      await db.db.insert(executionCommands).values({
        id: prepCmdId,
        runId,
        executionHostId: hostId,
        executionAssignmentId: assignmentId,
        assignmentEpoch: 1,
        targetSessionId: wsId,
        kind: "workspace.prepare",
        payload: { mode: "emptyDirectory", inputDigest: "a".repeat(64) },
        state: "queued",
        attempts: 0,
        maxAttempts: 3,
      });

      // Second operational run WITHOUT a failed workspace.prepare to test rejection
      const runIdNoFail = randomUUID();
      const assignmentIdNoFail = randomUUID();
      await seedHistoricalOperationalRun(db, {
        id: runIdNoFail,
        projectId,
        flowVersion: "1.0.0",
        workspaceMode: "own",
        status: "Failed",
        operationalTerminal: {
          version: 1,
          status: "Failed",
          cause: "prepare_failed",
          effectiveOutcome: "failed",
          successful: false,
          validation: "unchecked",
          integrity: "unchecked",
          baselineGeneration: null,
          resultRevision: null,
          reasonCodes: ["prepare_failed"],
          evidenceIds: [],
        },
      });
      await db.db.insert(executionAssignments).values({
        id: assignmentIdNoFail,
        runId: runIdNoFail,
        executionHostId: hostId,
        epoch: 1,
        state: "released",
        placementReason: "launch",
        endedAt: new Date(),
        releasedReason: "run_terminal",
      });
      const wsIdNoFail = randomUUID();
      await db.pool.query(
        `INSERT INTO workspaces (
           id, project_id, run_id, branch, ownership_kind, execution_host_id,
           execution_workspace_id, preparation_assignment_id,
           workspace_generation, workspace_input_digest, lifecycle_operation_state
         ) VALUES ($1, $2, $3, $4, 'host_owned', $5, NULL, $6, 1, $7, 'none')`,
        [
          wsIdNoFail,
          projectId,
          runIdNoFail,
          `maister/op-${runIdNoFail.slice(0, 8)}`,
          hostId,
          assignmentIdNoFail,
          "b".repeat(64),
        ],
      );

      // 2. Apply full migrations (including 0542_remote_operational_disposal)
      await migrate(db.db, { migrationsFolder });

      // 3. Verify partial index execution_runtime_objects_diagnostic_available_idx exists
      const idx = await db.pool.query(
        `SELECT indexdef FROM pg_indexes WHERE indexname = 'execution_runtime_objects_diagnostic_available_idx'`,
      );
      expect(idx.rows).toHaveLength(1);
      expect(String(idx.rows[0].indexdef)).toContain("diagnostic");
      expect(String(idx.rows[0].indexdef)).toContain("available");

      // 4. Verify workspaces_preservation_outcome_check includes diagnostic_archived
      const chk = await db.pool.query(
        `SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname = 'workspaces_preservation_outcome_check'`,
      );
      expect(String(chk.rows[0]?.def ?? "")).toContain("diagnostic_archived");

      // 5. Handle-less host_owned workspace CANNOT be marked removed without a failed workspace.prepare!
      await expect(
        db.pool.query(
          `UPDATE workspaces SET removed_at = now(), removal_kind = 'retention_gc', preservation_outcome = 'not_needed' WHERE id = $1`,
          [wsIdNoFail],
        ),
      ).rejects.toMatchObject({
        code: "23514",
        constraint: "addressed_workspace_disposal_receipt",
      });

      // Fail workspace.prepare, release assignment, settle run Failed -> handle-less disposal IS accepted!
      await db.db
        .update(executionCommands)
        .set({
          state: "failed",
          attempts: 1,
          completedAt: new Date(),
          lastError: { code: "PRECONDITION", message: "prepare failed" },
        })
        .where(eq(executionCommands.id, prepCmdId));
      await db.db
        .update(executionAssignments)
        .set({
          state: "released",
          endedAt: new Date(),
          releasedReason: "run_terminal",
        })
        .where(eq(executionAssignments.id, assignmentId));
      await db.db
        .update(runs)
        .set({
          status: "Failed",
          operationalTerminal: {
            version: 1,
            status: "Failed",
            cause: "prepare_failed",
            effectiveOutcome: "failed",
            successful: false,
            validation: "unchecked",
            integrity: "unchecked",
            baselineGeneration: null,
            resultRevision: null,
            reasonCodes: ["prepare_failed"],
            evidenceIds: [],
          },
        })
        .where(eq(runs.id, runId));

      await expect(
        db.pool.query(
          `UPDATE workspaces SET removed_at = now(), removal_kind = 'retention_gc', preservation_outcome = 'not_needed' WHERE id = $1`,
          [wsId],
        ),
      ).resolves.toBeTruthy();

      // 6. guard_retained_workspace_publication, guard_retained_workspace_sync & guard_execution_command_request
      //    all explicitly forbid operational runs (operational_delivery_forbidden)
      await expect(
        db.db.insert(executionCommands).values({
          id: randomUUID(),
          runId,
          executionHostId: hostId,
          executionAssignmentId: assignmentId,
          assignmentEpoch: 1,
          targetSessionId: `ws_${"c".repeat(32)}`,
          kind: "workspace.publish",
          payload: {
            generation: 1,
            claimId: randomUUID(),
            fence: 1,
            publication: "push",
            expected: {
              head: "a".repeat(40),
              remoteId: "origin",
              targetRef: "refs/heads/main",
              priorTarget: null,
            },
          },
          state: "queued",
          attempts: 0,
          maxAttempts: 3,
        }),
      ).rejects.toMatchObject({
        cause: {
          code: "23514",
          constraint: "operational_delivery_forbidden",
        },
      });

      await expect(
        db.db.insert(executionCommands).values({
          id: randomUUID(),
          runId,
          executionHostId: hostId,
          executionAssignmentId: assignmentId,
          assignmentEpoch: 1,
          targetSessionId: `ws_${"c".repeat(32)}`,
          kind: "workspace.sync",
          payload: {
            generation: 1,
            claimId: randomUUID(),
            fence: 1,
            strategy: "rebase",
            expected: {
              head: "a".repeat(40),
              remoteId: projectId,
              priorTarget: "b".repeat(40),
            },
          },
          state: "queued",
          attempts: 0,
          maxAttempts: 3,
        }),
      ).rejects.toMatchObject({
        cause: {
          code: "23514",
          constraint: "operational_delivery_forbidden",
        },
      });

      const pubReqCmdId = randomUUID();
      const pubCreatedAt = new Date("2026-12-19T12:00:00.000Z");
      const pubTarget = `ws_${"c".repeat(32)}`;
      const pubPayload = { action: "push", remote: "origin" };
      await expect(
        db.db.transaction(async (tx) => {
          await tx.execute(sql`
            INSERT INTO execution_commands (id, run_id, execution_host_id, execution_assignment_id, assignment_epoch, target_session_id, kind, payload, state, attempts, max_attempts, created_at)
            VALUES (${pubReqCmdId}, ${runId}, ${hostId}, ${assignmentId}, 1, ${pubTarget}, 'workspace.publication', '{"privateRequestVersion":1,"action":"push"}'::jsonb, 'queued', 0, 3, ${pubCreatedAt})
          `);
          await tx.execute(sql`
            INSERT INTO execution_command_requests (command_id, kind, request_version, payload, request_sha256)
            VALUES (
              ${pubReqCmdId},
              'workspace.publication',
              1,
              ${JSON.stringify(pubPayload)}::jsonb,
              task_launch_admission_digest(
                jsonb_build_object(
                  'version', 1,
                  'commandId', ${pubReqCmdId}::text,
                  'kind', 'workspace.publication',
                  'hostId', ${hostId}::text,
                  'runId', ${runId}::text,
                  'assignmentId', ${assignmentId}::text,
                  'assignmentEpoch', 1,
                  'target', ${pubTarget}::text,
                  'issuedAt', '2026-12-19T12:00:00.000Z',
                  'payload', ${JSON.stringify(pubPayload)}::jsonb
                )
              )
            )
          `);
        }),
      ).rejects.toMatchObject({
        cause: {
          code: "23514",
          constraint: "operational_delivery_forbidden",
        },
      });

      // 7. check_operational_run_state rejects non-null operational_cleanup.lease whenever ANY workspaces row exists (even plain_directory)!
      await expect(
        db.pool.query(
          `UPDATE runs SET operational_cleanup = $1::jsonb WHERE id = $2`,
          [
            JSON.stringify({
              version: 1,
              resourceKind: "plain_directory",
              workspace: "none",
              state: "armed",
              revision: 1,
              armedAt: new Date().toISOString(),
              attempts: 0,
              dueAt: new Date().toISOString(),
              errorCode: null,
              evidenceIds: [],
              removedAt: null,
              releasedAt: null,
              lease: {
                id: randomUUID(),
                owner: "operational-disposition",
                expiresAt: new Date(Date.now() + 60_000).toISOString(),
              },
              rearmReceipt: null,
            }),
            runId,
          ],
        ),
      ).rejects.toMatchObject({
        code: "23514",
        constraint: "runs_operational_cleanup_check",
      });
    } finally {
      if (dir0541) await rm(dir0541, { recursive: true, force: true });
      await db.stop();
    }
  }, 60_000);

  it("IT-ROC-02 & IT-EDGE-ROC-01: migration OC (0543) upgrades populated 0542 cleanly, enforces workspaces XOR/branch CHECK, reuses workspace_input_captures, updates company SQL guards, and guards company run token grants", async () => {
    const db = await startBarePostgresTestDb({
      databaseName: "remote_operational_0543_upgrade",
      lane: "integration",
    });
    let dir0542: string | null = null;
    try {
      // 1. Migrate to 0542 and seed existing companies & project workspaces
      dir0542 = await createMigrationRootThrough(
        migrationsFolder,
        "0542_remote_operational_disposal",
      );
      await migrate(db.db, { migrationsFolder: dir0542 });
      await declareCurrentTestDatabaseWriter(db);

      const userId = randomUUID();
      await db.pool.query(
        `INSERT INTO users (id, email, name, role, account_status, must_change_password)
         VALUES ($1, $2, 'Admin OC', 'admin', 'active', false)`,
        [userId, `admin-oc-${userId.slice(0, 8)}@example.test`],
      );
      const { rows: compRows } = await db.pool.query<{ id: string }>(
        `SELECT id FROM companies LIMIT 1`,
      );
      let companyId = compRows[0]?.id;
      if (!companyId) {
        companyId = randomUUID();
        await db.pool.query(`INSERT INTO companies (id) VALUES ($1)`, [
          companyId,
        ]);
      }

      const projectId = await seedProject(db.db);
      const existingRunId = randomUUID();
      await db.pool.query(
        `INSERT INTO runs (id, project_id, run_kind, status, flow_version)
         VALUES ($1, $2, 'flow', 'Running', '1.0.0')`,
        [existingRunId, projectId],
      );
      const legacyWsId = randomUUID();
      await db.pool.query(
        `INSERT INTO workspaces (id, run_id, project_id, branch, ownership_kind, worktree_path, parent_repo_path)
         VALUES ($1, $2, $3, 'maister-op/legacy', 'legacy_path', $4, '/tmp/parent')`,
        [legacyWsId, existingRunId, projectId, `/tmp/legacy-${legacyWsId}`],
      );

      // 2. Apply full migration lineage through 0543_company_execution_host_grants
      await migrate(db.db, { migrationsFolder });

      // Existing company & legacy workspace preserved with default company preference columns
      const { rows: compAfter } = await db.pool.query<{
        id: string;
        default_execution_host_id: string | null;
        execution_host_preference_revision: number;
        execution_host_auto_placement: boolean;
      }>(
        `SELECT id, default_execution_host_id, execution_host_preference_revision, execution_host_auto_placement
         FROM companies WHERE id = $1`,
        [companyId],
      );
      expect(compAfter[0]).toEqual({
        id: companyId,
        default_execution_host_id: null,
        execution_host_preference_revision: 1,
        execution_host_auto_placement: false,
      });

      const { rows: wsAfter } = await db.pool.query<{
        project_id: string | null;
        company_id: string | null;
        branch: string | null;
      }>(
        `SELECT project_id, company_id, branch FROM workspaces WHERE id = $1`,
        [legacyWsId],
      );
      expect(wsAfter[0]).toEqual({
        project_id: projectId,
        company_id: null,
        branch: "maister-op/legacy",
      });

      // company_grants accepts hosts:manage
      const grantId = randomUUID();
      await expect(
        db.pool.query(
          `INSERT INTO company_grants (id, company_id, principal_type, principal_id, action, created_by)
           VALUES ($1, $2, 'user', $3, 'hosts:manage', $3)`,
          [grantId, companyId, userId],
        ),
      ).resolves.toBeTruthy();

      // Seed enrolled host + company operational run + active assignment
      const hostId = randomUUID();
      const hostKey = `eh_oc_${hostId.replace(/-/g, "").slice(0, 12)}`;
      await db.db.transaction(async (tx) => {
        await declareStageDHostRegistryWriter(tx);
        await tx.insert(executionHosts).values({
          id: hostId,
          hostKey,
          displayName: "OC Enrolled Host",
          kind: "outbound",
          transport: { kind: "outbound" },
          capabilities: {
            workspaceProtocol: [1],
            operationalWorkspace: {
              version: 1,
              diagnosticArchive: true,
              worktreeBranch: true,
              companyWorkspace: true,
            },
          },
          readiness: "ready",
        });
      });
      await db.pool.query(
        `INSERT INTO execution_host_enrollments (host_id, instance_id, store_id)
         VALUES ($1, $2, $3)`,
        [hostId, `inst-${hostId.slice(0, 8)}`, `store-${hostId.slice(0, 8)}`],
      );
      await db.pool.query(
        `INSERT INTO execution_host_credentials (id, host_id, generation, public_key, key_fingerprint, state)
         VALUES ($1, $2, 1, $3, $4, 'active')`,
        [randomUUID(), hostId, "pk-oc-test", DIGEST_A],
      );
      await db.pool.query(
        `INSERT INTO execution_host_observations (host_id, observation_id, observed_at, boot_id, descriptor, owner_slots)
         VALUES ($1, $2, now(), 'boot-oc', '{}'::jsonb, 8)`,
        [hostId, randomUUID()],
      );
      await db.pool.query(
        `INSERT INTO execution_host_delivery (host_id, generation, credential_generation, session_id, boot_id, gateway_id, mode, wire_version, effective_operations, attempt_id, attempt_digest, successor_public_key, attachment_id, expires_at, last_contact_at)
         VALUES ($1, 1, 1, $2, 'boot-oc', 'gw-oc', 'wss', 1, $3::jsonb, $4, $5, 'pk-succ', 'att-oc', now() + interval '10 minutes', now())`,
        [
          hostId,
          randomUUID(),
          JSON.stringify([
            "sendWorkspacePreparation",
            "sendWorkspaceMaterialization",
            "sendWorkspaceIntegrityCommand",
            "workspace.integrity.v1",
            "company.execution.v1",
            "workspace.prepare.company.v1",
          ]),
          randomUUID(),
          DIGEST_B,
        ],
      );

      // Seed real company specialist + coordinator flow package using full admission lifecycle
      const coPkg = await seedCompanySpecialistPackage({
        db: db.db as never,
        companyId,
        actorId: userId,
        includeFlow: true,
      });
      await db.pool.query(
        `INSERT INTO execution_host_company_grants (host_id, company_id, revision, approved_by_user_id, binding_digest, applied_at, binding_ack_generation, binding_ack_action)
         VALUES ($1, $2, 1, $3, $4, now(), 1, 'install')`,
        [
          hostId,
          companyId,
          userId,
          companyBindingDigest({ hostId, companyId, offerRevision: null }),
        ],
      );
      await db.pool.query(
        `INSERT INTO execution_host_company_readiness (host_id, company_id, grant_revision, runner_id, effective_profile_digest, ready, observed_at)
         VALUES ($1, $2, 1, $3, $4, true, now())`,
        [hostId, companyId, coPkg.runnerId, DIGEST_D],
      );
      const enrolledHostRow = await loadHostRow(db.db as never, hostId);
      const coA1 = await coPkg.createAssignment();
      const reserved1 = await coA1.reserveOnHost(enrolledHostRow);
      const companyRunId = reserved1.runId;
      const companyAssignmentId = reserved1.placementId;

      // 3. EDGE-ROC-01: workspaces_scope_owner_check rejects all invalid combinations (23514)
      // (a) both project_id and company_id NULL
      await expect(
        db.pool.query(
          `INSERT INTO workspaces (id, run_id, project_id, company_id, branch, ownership_kind, execution_host_id, preparation_assignment_id, workspace_generation, workspace_input_digest)
           VALUES ($1, $2, NULL, NULL, NULL, 'host_owned', $3, $4, 1, $5)`,
          [randomUUID(), companyRunId, hostId, companyAssignmentId, DIGEST_A],
        ),
      ).rejects.toMatchObject({
        code: "23514",
        constraint: "workspaces_scope_owner_check",
      });

      // (b) both project_id and company_id non-NULL
      await expect(
        db.pool.query(
          `INSERT INTO workspaces (id, run_id, project_id, company_id, branch, ownership_kind, execution_host_id, preparation_assignment_id, workspace_generation, workspace_input_digest)
           VALUES ($1, $2, $3, $4, 'b', 'host_owned', $5, $6, 1, $7)`,
          [
            randomUUID(),
            companyRunId,
            projectId,
            companyId,
            hostId,
            companyAssignmentId,
            DIGEST_A,
          ],
        ),
      ).rejects.toMatchObject({
        code: "23514",
        constraint: "workspaces_scope_owner_check",
      });

      // (c) legacy_path with NULL project_id
      await expect(
        db.pool.query(
          `INSERT INTO workspaces (id, run_id, project_id, company_id, branch, ownership_kind, worktree_path, parent_repo_path)
           VALUES ($1, $2, NULL, $3, NULL, 'legacy_path', $4, '/tmp/parent')`,
          [randomUUID(), companyRunId, companyId, `/tmp/bad-${randomUUID()}`],
        ),
      ).rejects.toMatchObject({
        code: "23514",
        constraint: "workspaces_scope_owner_check",
      });

      // (d) company host_owned with non-NULL branch
      await expect(
        db.pool.query(
          `INSERT INTO workspaces (id, run_id, project_id, company_id, branch, ownership_kind, execution_host_id, preparation_assignment_id, workspace_generation, workspace_input_digest)
           VALUES ($1, $2, NULL, $3, 'maister-op/nope', 'host_owned', $4, $5, 1, $6)`,
          [
            randomUUID(),
            companyRunId,
            companyId,
            hostId,
            companyAssignmentId,
            DIGEST_A,
          ],
        ),
      ).rejects.toMatchObject({
        code: "23514",
        constraint: "workspaces_scope_owner_check",
      });

      // (e) company host_owned with non-NULL base_commit
      await expect(
        db.pool.query(
          `INSERT INTO workspaces (id, run_id, project_id, company_id, branch, base_commit, ownership_kind, execution_host_id, preparation_assignment_id, workspace_generation, workspace_input_digest)
           VALUES ($1, $2, NULL, $3, NULL, $4, 'host_owned', $5, $6, 1, $7)`,
          [
            randomUUID(),
            companyRunId,
            companyId,
            HEAD_SHA,
            hostId,
            companyAssignmentId,
            DIGEST_A,
          ],
        ),
      ).rejects.toMatchObject({
        code: "23514",
        constraint: "workspaces_scope_owner_check",
      });

      // 4. ROC-02: valid company host_owned workspace + workspace_input_captures reuse
      const { rows: autoWsRows } = await db.pool.query<{
        id: string;
        project_id: string | null;
        company_id: string | null;
        branch: string | null;
        base_commit: string | null;
        ownership_kind: string;
      }>(
        `SELECT id, project_id, company_id, branch, base_commit, ownership_kind FROM workspaces WHERE run_id = $1`,
        [companyRunId],
      );
      expect(autoWsRows).toHaveLength(1);
      expect(autoWsRows[0]).toMatchObject({
        project_id: null,
        company_id: companyId,
        branch: null,
        base_commit: null,
        ownership_kind: "host_owned",
      });
      const companyWsId = autoWsRows[0]!.id;
      const { rows: autoCaptureRows } = await db.pool.query<{ workspace_id: string }>(
        `SELECT workspace_id FROM workspace_input_captures WHERE workspace_id = $1`,
        [companyWsId],
      );
      expect(autoCaptureRows).toHaveLength(1);

      // 5. guard_addressed_stop_owner accepts company host_owned run!
      await expect(
        db.pool.query(
          `UPDATE execution_assignments
           SET addressed_stop_requested_at = now(), addressed_stop_requested_by = $1
           WHERE id = $2`,
          [userId, companyAssignmentId],
        ),
      ).resolves.toBeTruthy();

      // 6. check_company_cancellation_command blocks workspace.prepare/materialize/integrity.*
      const coA2 = await coPkg.createAssignment();
      const reserved2 = await coA2.reserveOnHost(enrolledHostRow);
      const cancelRunId = reserved2.runId;
      const cancelAssignId = reserved2.placementId;
      const { rows: cancelWsRows } = await db.pool.query<{ id: string }>(
        `SELECT id FROM workspaces WHERE run_id = $1`,
        [cancelRunId],
      );
      const cancelWsId = cancelWsRows[0]!.id;
      await db.pool.query(
        `UPDATE runs SET company_cancellation_intent = $1::jsonb WHERE id = $2`,
        [
          JSON.stringify({
            version: 1,
            userId,
            requestedAt: "2026-12-19T00:00:00.000Z",
            assignmentId: cancelAssignId,
            driverToken: null,
          }),
          cancelRunId,
        ],
      );
      await expect(
        db.pool.query(
          `INSERT INTO execution_commands (id, run_id, execution_host_id, execution_assignment_id, assignment_epoch, target_session_id, kind, payload, state, attempts, max_attempts)
           VALUES ($1, $2, $3, $4, 1, $5, 'workspace.prepare', $6::jsonb, 'queued', 0, 3)`,
          [
            randomUUID(),
            cancelRunId,
            hostId,
            cancelAssignId,
            cancelWsId,
            JSON.stringify({ mode: "emptyDirectory", inputDigest: DIGEST_A }),
          ],
        ),
      ).rejects.toMatchObject({
        code: "23514",
        constraint: "execution_commands_company_cancellation",
      });

      // 7. company_flow_retry_has_dispatch_witness excludes pre-prompt workspace.* commands
      const coFlowA = await coPkg.createFlowAssignment!();
      const reservedFlow = await coFlowA.reserveOnHost(enrolledHostRow);
      const flowRunId = reservedFlow.runId;
      const flowAssignId = reservedFlow.placementId;
      const { rows: flowWsRows } = await db.pool.query<{ id: string }>(
        `SELECT id FROM workspaces WHERE run_id = $1`,
        [flowRunId],
      );
      const flowWsId = flowWsRows[0]!.id;
      await db.pool.query(
        `UPDATE execution_commands SET state = 'failed', attempts = 1, completed_at = now()
         WHERE run_id = $1 AND kind = 'workspace.prepare'`,
        [flowRunId],
      );
      await db.pool.query(
        `INSERT INTO domain_events (project_id, kind, run_id, actor_type, payload, occurred_at)
         VALUES ($1, 'run.failed', $2, 'system', '{"cause":{"source":"graph"},"failurePhase":"before_dispatch"}'::jsonb, now())`,
        [projectId, flowRunId],
      );
      expect(flowWsId).toBeTruthy();
      const { rows: witnessRows } = await db.pool.query<{ ok: boolean }>(
        `SELECT company_flow_retry_has_dispatch_witness($1) AS ok`,
        [flowRunId],
      );
      expect(witnessRows[0]?.ok).toBe(true);

      // 8. guard_execution_host_company_run_token_grant enforces applied install grant & rejects revoked/unapplied grants
      const coA3 = await coPkg.createAssignment();
      const reserved3 = await coA3.reserveOnHost(enrolledHostRow);
      const tokRunId = reserved3.runId;
      await db.pool.query(`UPDATE runs SET status = 'Running' WHERE id = $1`, [
        tokRunId,
      ]);
      const issuedTok = await issueCompanyAgentRunToken({
        runId: tokRunId,
        db: db.db as never,
      });
      const { rows: stampedTokRows } = await db.pool.query<{
        token_id: string;
        grant_revision: string;
      }>(
        `SELECT token_id, grant_revision::text FROM execution_host_company_run_token_grants
         WHERE token_id = $1 AND run_id = $2 AND host_id = $3 AND company_id = $4`,
        [issuedTok.tokenId, tokRunId, hostId, companyId],
      );
      expect(stampedTokRows).toHaveLength(1);
      expect(stampedTokRows[0]?.grant_revision).toBe("1");

      // Reserve & issue token on coA4 while active, then remove its grant stamp, revoke grant rev 1,
      // and verify BOTH issueCompanyAgentRunToken AND guard_execution_host_company_run_token_grant reject rev 1!
      const coA4 = await coPkg.createAssignment();
      const reserved4 = await coA4.reserveOnHost(enrolledHostRow);
      const revRunId = reserved4.runId;
      await db.pool.query(`UPDATE runs SET status = 'Running' WHERE id = $1`, [
        revRunId,
      ]);
      const revTok = await issueCompanyAgentRunToken({
        runId: revRunId,
        db: db.db as never,
      });
      await db.pool.query(
        `DELETE FROM execution_host_company_run_token_grants WHERE token_id = $1`,
        [revTok.tokenId],
      );
      const { rows: revBeforeGrantRevoke } = await db.pool.query<{ rev: string }>(
        `SELECT revision::text AS rev FROM execution_host_inventory_revision WHERE id = 'singleton'`,
      );
      await db.pool.query(
        `UPDATE execution_host_company_grants SET revoked_at = now(), revoked_by_user_id = $1
         WHERE host_id = $2 AND company_id = $3 AND revision = 1`,
        [userId, hostId, companyId],
      );
      const { rows: revAfterGrantRevoke } = await db.pool.query<{ rev: string }>(
        `SELECT revision::text AS rev FROM execution_host_inventory_revision WHERE id = 'singleton'`,
      );
      expect(BigInt(revAfterGrantRevoke[0]!.rev)).toBeGreaterThan(
        BigInt(revBeforeGrantRevoke[0]!.rev),
      );
      await expect(
        issueCompanyAgentRunToken({
          runId: revRunId,
          db: db.db as never,
        }),
      ).rejects.toMatchObject({ code: "UNAUTHORIZED" });
      await expect(
        db.pool.query(
          `INSERT INTO execution_host_company_run_token_grants (token_id, run_id, host_id, company_id, grant_revision)
           VALUES ($1, $2, $3, $4, 1)`,
          [revTok.tokenId, revRunId, hostId, companyId],
        ),
      ).rejects.toMatchObject({
        code: "23514",
        constraint: "execution_host_company_run_token_grant_owner",
      });

      // 9. H-5: grant & offer mutations advance execution_host_inventory_revision;
      //    H-4: guard_company_replacement_retry permits fenced/cancelled workspace commands;
      //    M-4: operational_integrity_observations.run_id uses ON DELETE RESTRICT.
      const personalOfferHostId = randomUUID();
      await db.db.transaction(async (tx) => {
        await declareStageDHostRegistryWriter(tx);
        await tx.execute(
          sql`INSERT INTO execution_hosts (id, host_key, kind, display_name, transport, capabilities, readiness)
              VALUES (${personalOfferHostId}, ${`eh_${personalOfferHostId.replaceAll("-", "")}`}, 'outbound', 'Personal Offer Trigger Host', '{"kind":"outbound"}'::jsonb, '{}'::jsonb, 'ready')`,
        );
        await tx.execute(
          sql`INSERT INTO execution_host_enrollments (host_id, instance_id, owner_user_id, store_id, slot_ceiling, revision)
              VALUES (${personalOfferHostId}, ${`inst-${personalOfferHostId.slice(0, 8)}`}, ${userId}, ${`store-${personalOfferHostId.slice(0, 8)}`}, 1, 1)`,
        );
      });
      const { rows: revBeforeOffer } = await db.pool.query<{ rev: string }>(
        `SELECT revision::text AS rev FROM execution_host_inventory_revision WHERE id = 'singleton'`,
      );
      await db.pool.query(
        `INSERT INTO execution_host_company_offers (host_id, company_id, revision, offered_by_user_id)
         VALUES ($1, $2, 1, $3)`,
        [personalOfferHostId, companyId, userId],
      );
      const { rows: revAfterOffer } = await db.pool.query<{ rev: string }>(
        `SELECT revision::text AS rev FROM execution_host_inventory_revision WHERE id = 'singleton'`,
      );
      expect(BigInt(revAfterOffer[0]!.rev)).toBeGreaterThan(
        BigInt(revBeforeOffer[0]!.rev),
      );
      await db.pool.query(
        `INSERT INTO execution_host_company_grants (host_id, company_id, revision, offer_revision, binding_digest, approved_by_user_id)
         VALUES ($1, $2, 1, 1, $3, $4)`,
        [personalOfferHostId, companyId, "a".repeat(64), userId],
      );
      const { rows: revAfterGrant } = await db.pool.query<{ rev: string }>(
        `SELECT revision::text AS rev FROM execution_host_inventory_revision WHERE id = 'singleton'`,
      );
      expect(BigInt(revAfterGrant[0]!.rev)).toBeGreaterThan(
        BigInt(revAfterOffer[0]!.rev),
      );

      // 10. P2-H15 & P2-M7: companies preference CHECK constraint & inventory-revision trigger
      await expect(
        db.pool.query(
          `UPDATE companies
           SET execution_host_auto_placement = true, default_execution_host_id = $1
           WHERE id = $2`,
          [hostId, companyId],
        ),
      ).rejects.toMatchObject({
        code: "23514",
        constraint: "companies_execution_host_auto_placement_check",
      });
      const { rows: revBeforeCompPref } = await db.pool.query<{ rev: string }>(
        `SELECT revision::text AS rev FROM execution_host_inventory_revision WHERE id = 'singleton'`,
      );
      await db.pool.query(
        `UPDATE companies
         SET execution_host_auto_placement = true,
             default_execution_host_id = NULL,
             execution_host_preference_revision = execution_host_preference_revision + 1
         WHERE id = $1`,
        [companyId],
      );
      const { rows: revAfterCompPref } = await db.pool.query<{ rev: string }>(
        `SELECT revision::text AS rev FROM execution_host_inventory_revision WHERE id = 'singleton'`,
      );
      expect(BigInt(revAfterCompPref[0]!.rev)).toBeGreaterThan(
        BigInt(revBeforeCompPref[0]!.rev),
      );
      await db.pool.query(
        `UPDATE companies
         SET execution_host_auto_placement = false,
             execution_host_preference_revision = execution_host_preference_revision + 1
         WHERE id = $1`,
        [companyId],
      );

      // 11. P2-H17 (H-4) behavioral test: guard_company_replacement_retry rejects queued/accepted
      //     workspace.prepare commands and permits fenced/cancelled workspace.prepare commands.
      //     Re-insert active grant rev 2 on hostId since rev 1 was revoked in step 8.
      await db.pool.query(
        `INSERT INTO execution_host_company_grants (host_id, company_id, revision, binding_digest, approved_by_user_id, applied_at, binding_ack_generation, binding_ack_action)
         VALUES ($1, $2, 2, $3, $4, now(), 1, 'install')`,
        [
          hostId,
          companyId,
          companyBindingDigest({ hostId, companyId, offerRevision: null }),
          userId,
        ],
      );
      await db.pool.query(
        `INSERT INTO execution_host_company_readiness (host_id, company_id, grant_revision, runner_id, effective_profile_digest, ready, observed_at)
         VALUES ($1, $2, 2, $3, $4, true, now())`,
        [hostId, companyId, coPkg.runnerId, DIGEST_D],
      );
      const coRetryA = await coPkg.createAssignment();
      const reservedRetry = await coRetryA.reserveOnHost(enrolledHostRow);
      const retrySrcRunId = reservedRetry.runId;
      const retrySrcAssignId = reservedRetry.placementId;
      await db.pool.query(
        `UPDATE execution_assignments
         SET state = 'released', ended_at = now(), released_reason = 'run_terminal'
         WHERE id = $1`,
        [retrySrcAssignId],
      );
      await db.pool.query(
        `UPDATE runs
         SET status = 'Failed',
             ended_at = now(),
             operational_terminal = $1::jsonb
         WHERE id = $2`,
        [
          JSON.stringify({
            version: 1,
            status: "Failed",
            cause: "prepare_failed",
            effectiveOutcome: "failed",
            successful: false,
            validation: "unchecked",
            integrity: "unchecked",
            baselineGeneration: null,
            resultRevision: null,
            reasonCodes: ["prepare_failed"],
            evidenceIds: [],
          }),
          retrySrcRunId,
        ],
      );
      await db.pool.query(
        `INSERT INTO domain_events (project_id, kind, run_id, actor_type, payload, occurred_at)
         VALUES ($1, 'run.failed', $2, 'system', '{"cause":{"source":"agent"},"failurePhase":"before_dispatch"}'::jsonb, now())`,
        [projectId, retrySrcRunId],
      );
      const { rows: retryMetaRows } = await db.pool.query<{
        source_agent_id: string;
        assignment_id: string;
        assignment_revision: number;
        context_revision: number;
        owner_epoch: number;
        result_sha256: string;
        source_sha256: string;
        runner_snapshot: unknown;
        runner_id: string;
        trigger_source: string;
        company_execution_snapshot: {
          specialistBinding: { id: string; revision: number; snapshotSha256: string };
          assignment: { id: string; inputRevision: number; inputSha256: string };
        };
        binding_snapshot: {
          definition: unknown;
          packageInstallId: string;
          packageRevision: string;
          effectiveConfiguration: unknown;
        };
      }>(
        `SELECT r.source_agent_id,
                link.assignment_id,
                subject.revision AS assignment_revision,
                subject.context_revision,
                owner.epoch AS owner_epoch,
                task_launch_admission_digest(r.result_contract) AS result_sha256,
                company_retry_source_digest(r) AS source_sha256,
                sess.runner_snapshot,
                sess.runner_id,
                r.trigger_source,
                r.company_execution_snapshot,
                br.snapshot AS binding_snapshot
         FROM runs r
         JOIN specialist_run_links link ON link.run_id = r.id
         JOIN specialist_assignments subject ON subject.id = link.assignment_id
         JOIN company_specialist_binding_revisions br
           ON br.binding_id = r.company_execution_snapshot->'specialistBinding'->>'id'
          AND br.revision = (r.company_execution_snapshot->'specialistBinding'->>'revision')::integer
         JOIN specialist_owner_claims owner ON owner.assignment_id = subject.id
           AND owner.run_id = r.id AND owner.placement_id = r.execution_assignment_id
         JOIN run_sessions sess ON sess.run_id = r.id AND sess.session_name = 'default'
         WHERE r.id = $1`,
        [retrySrcRunId],
      );
      const retryMeta = retryMetaRows[0]!;
      const retryRecipe = {
        version: 3,
        strategy: "pre_work_retry",
        owner: { kind: "company", companyId },
        projectId: null,
        taskId: null,
        taskRevision: null,
        project: null,
        agentId: retryMeta.source_agent_id,
        trigger: { source: retryMeta.trigger_source, eventId: null, payload: null },
        runner: retryMeta.runner_snapshot,
        policy: { version: 1 },
        contextDigest: DIGEST_C,
        coordinatorFlowBinding: null,
        specialistBinding: retryMeta.company_execution_snapshot.specialistBinding,
        assignment: retryMeta.company_execution_snapshot.assignment,
        definition: {
          parsed: retryMeta.binding_snapshot.definition,
          packageInstallId: retryMeta.binding_snapshot.packageInstallId,
          resolvedRevision: retryMeta.binding_snapshot.packageRevision,
        },
        configuration: retryMeta.binding_snapshot.effectiveConfiguration,
        replacement: {
          sourceRunId: retrySrcRunId,
          ownerEpoch: retryMeta.owner_epoch,
          contextRevision: retryMeta.context_revision,
          assignmentRevision: retryMeta.assignment_revision,
          resultSha256: retryMeta.result_sha256,
          sourceSha256: retryMeta.source_sha256,
        },
      };
      const attemptReplacementIntent = async (intentId: string) =>
        db.pool.query(
          `INSERT INTO agent_retry_intents (
             id, source_run_id, company_id, source_agent_id, actor_identity, actor_user_id,
             request_key, request_digest, selected_runner_id, recipe, preview_fingerprint,
             successor_run_id, state
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, $11, $12, 'accepted')`,
          [
            intentId,
            retrySrcRunId,
            companyId,
            retryMeta.source_agent_id,
            `user:${userId}`,
            userId,
            `req-${randomUUID()}`,
            DIGEST_A,
            retryMeta.runner_id,
            JSON.stringify(retryRecipe),
            DIGEST_B,
            randomUUID(),
          ],
        );

      // (a) workspace.prepare is 'queued' -> rejected
      await db.pool.query(
        `UPDATE execution_commands SET state = 'queued', completed_at = NULL
         WHERE run_id = $1 AND kind = 'workspace.prepare'`,
        [retrySrcRunId],
      );
      await expect(attemptReplacementIntent(randomUUID())).rejects.toMatchObject({
        code: "23514",
        constraint: "company_retry_replacement_reference",
      });

      // (b) workspace.prepare is 'accepted' -> rejected
      await db.pool.query(
        `UPDATE execution_commands SET state = 'accepted', completed_at = NULL
         WHERE run_id = $1 AND kind = 'workspace.prepare'`,
        [retrySrcRunId],
      );
      await expect(attemptReplacementIntent(randomUUID())).rejects.toMatchObject({
        code: "23514",
        constraint: "company_retry_replacement_reference",
      });

      // (c) workspace.prepare is 'fenced' -> accepted! (rolled back so (d) can also test insert cleanly)
      await db.pool.query(
        `UPDATE execution_commands SET state = 'fenced', completed_at = now()
         WHERE run_id = $1 AND kind = 'workspace.prepare'`,
        [retrySrcRunId],
      );
      const fencedClient = await db.pool.connect();
      try {
        await fencedClient.query("BEGIN");
        await expect(
          fencedClient.query(
            `INSERT INTO agent_retry_intents (
               id, source_run_id, company_id, source_agent_id, actor_identity, actor_user_id,
               request_key, request_digest, selected_runner_id, recipe, preview_fingerprint,
               successor_run_id, state
             ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, $11, $12, 'accepted')`,
            [
              randomUUID(),
              retrySrcRunId,
              companyId,
              retryMeta.source_agent_id,
              `user:${userId}`,
              userId,
              `req-${randomUUID()}`,
              DIGEST_A,
              retryMeta.runner_id,
              JSON.stringify(retryRecipe),
              DIGEST_B,
              randomUUID(),
            ],
          ),
        ).resolves.toBeTruthy();
        await fencedClient.query("ROLLBACK");
      } finally {
        fencedClient.release();
      }

      // (d) workspace.prepare is 'delivering' -> rejected, 'failed' -> accepted!
      await db.pool.query(
        `UPDATE execution_commands SET state = 'delivering', completed_at = NULL
         WHERE run_id = $1 AND kind = 'workspace.prepare'`,
        [retrySrcRunId],
      );
      await expect(attemptReplacementIntent(randomUUID())).rejects.toMatchObject({
        code: "23514",
        constraint: "company_retry_replacement_reference",
      });
      await db.pool.query(
        `UPDATE execution_commands SET state = 'failed', completed_at = now()
         WHERE run_id = $1 AND kind = 'workspace.prepare'`,
        [retrySrcRunId],
      );
      await expect(attemptReplacementIntent(randomUUID())).resolves.toBeTruthy();

      const { rows: obsFkRows } = await db.pool.query<{ confdeltype: string }>(
        `SELECT confdeltype::text AS confdeltype
         FROM pg_constraint
         WHERE conname = 'operational_integrity_observations_run_id_runs_id_fk'`,
      );
      expect(obsFkRows[0]?.confdeltype).toBe("r");
    } finally {
      if (dir0542) await rm(dir0542, { recursive: true, force: true });
      await db.stop();
    }
  }, 60_000);

  it("T39 upgrades a populated 0540 database across 0540 -> 0541 -> 0542 -> 0543 with zero data loss, zero invented backfills, forward-only rollback writer fencing, and intact journal/Brain lineage", async () => {
    const db = await startBarePostgresTestDb({
      databaseName: "t39_populated_0540_to_0543",
    });
    let dir0540: string | null = null;
    const legacyClient = new Client({ connectionString: db.databaseUrl });
    try {
      // 1. Migrate strictly through 0540 (exact pre-initiative baseline)
      dir0540 = await createMigrationRootThrough(
        migrationsFolder,
        "0540_external_scratch_input_drafts",
      );
      await migrate(db.db as never, { migrationsFolder: dir0540 });
      await declareCurrentTestDatabaseWriter(db);

      const userId = randomUUID();
      await db.pool.query(
        `INSERT INTO users (id, email, role, account_status) VALUES ($1, $2, 'admin', 'active')`,
        [userId, `t39-${userId}@example.test`],
      );
      const projectId = await seedProject(db.db as never);
      await insertHistoricalPlatformRunner(
        db.db,
        testPlatformRunnerRow("t39-runner", "claude"),
      );
      const { rows: companyRows } = await db.pool.query<{ id: string }>(
        `SELECT id FROM companies LIMIT 1`,
      );
      const companyId = companyRows[0]!.id;

      // Seed historical V1 local operational agents (one clean, one quarantined) + code_delivery agent
      const opAgentId = `t39:op-local-${randomUUID().slice(0, 8)}`;
      const quarantinedAgentId = `t39:op-quar-${randomUUID().slice(0, 8)}`;
      const deliveryAgentId = `t39:code-del-${randomUUID().slice(0, 8)}`;
      const v1Baseline = makeV1Baseline();
      const resultContract = makeResultContract();

      await db.db.insert(agents).values([
        {
          id: opAgentId,
          packageName: "t39-pkg",
          versionLabel: "v1.0.0",
          origin: "authored",
          name: "Op Local",
          description: "local operational",
          kind: "operational",
          completionContract: { contract: "operational_v1" },
          runnerId: "t39-runner",
          workspace: "none",
          mode: "session",
          triggers: ["manual"],
          riskTier: "read_only",
          sourcePath: "/tmp/t39-op-local.md",
        },
        {
          id: quarantinedAgentId,
          packageName: "t39-pkg",
          versionLabel: "v1.0.0",
          origin: "authored",
          name: "Op Quarantined",
          description: "quarantined operational",
          kind: "operational",
          completionContract: { contract: "operational_v1" },
          runnerId: "t39-runner",
          workspace: "none",
          mode: "session",
          triggers: ["manual"],
          riskTier: "read_only",
          sourcePath: "/tmp/t39-op-quar.md",
        },
        {
          id: deliveryAgentId,
          packageName: "t39-pkg",
          versionLabel: "v1.0.0",
          origin: "authored",
          name: "Code Delivery",
          description: "code delivery",
          kind: "code_delivery",
          runnerId: "t39-runner",
          workspace: "worktree",
          mode: "session",
          triggers: ["manual"],
          riskTier: "standard",
          sourcePath: "/tmp/t39-code-del.md",
        },
      ]);
      await db.pool.query(
        `UPDATE agents SET quarantined_at = now(), quarantine_reason = 'operational_source_changed' WHERE id = $1`,
        [quarantinedAgentId],
      );

      // Seed historical 0540 runs across all required shapes:
      // Active Running, NeedsInputIdle, Done (V1 baseline), Failed (cleanup retry), Crashed (cleanup exhausted), code_delivery, scratch, flow
      const runIds = {
        opRunning: randomUUID(),
        opIdle: randomUUID(),
        opDone: randomUUID(),
        opRetryCleanup: randomUUID(),
        opExhaustedCleanup: randomUUID(),
        codeDelivery: randomUUID(),
        scratch: randomUUID(),
        flow: randomUUID(),
      };

      const insertOpRun = async (
        id: string,
        status: string,
        agentId: string,
        extra: {
          baseline?: unknown;
          cleanup?: unknown;
          terminal?: unknown;
        } = {},
      ) => {
        await db.pool.query(
          `INSERT INTO runs (
            id, project_id, run_kind, agent_kind, agent_id, agent_workspace, persistent, status, flow_version, flow_revision,
            result_contract, operational_integrity_baseline, operational_cleanup, operational_terminal
          ) VALUES ($1, $2, 'agent', 'operational', $3, 'none', false, $4, 'agent', 'manual', $5::jsonb, $6::jsonb, $7::jsonb, $8::jsonb)`,
          [
            id,
            projectId,
            agentId,
            status,
            JSON.stringify(resultContract),
            extra.baseline ? JSON.stringify(extra.baseline) : null,
            extra.cleanup ? JSON.stringify(extra.cleanup) : null,
            extra.terminal ? JSON.stringify(extra.terminal) : null,
          ],
        );
      };

      await insertOpRun(runIds.opRunning, "Running", opAgentId, {
        baseline: v1Baseline,
      });
      await insertOpRun(runIds.opIdle, "NeedsInputIdle", opAgentId, {
        baseline: v1Baseline,
      });
      await insertOpRun(runIds.opDone, "Running", opAgentId, {
        baseline: v1Baseline,
      });
      await db.pool.query(
        `INSERT INTO run_results(id,run_id,revision,validity,schema_ref,schema_version,schema_sha256,value,value_bytes,producer_kind,producer_ref,engine_version)
         VALUES($1,$2,1,'valid','agent_operational',1,$3,'{"outcome":"success","summary":"ok"}'::jsonb,36,'agent_session','op-local','3.17.0')`,
        [randomUUID(), runIds.opDone, DIGEST_A],
      );
      await db.pool.query(
        `UPDATE runs SET status = 'Done', operational_terminal = $1::jsonb, operational_cleanup = $2::jsonb WHERE id = $3`,
        [
          JSON.stringify({
            version: 1,
            status: "Done",
            cause: "agent_completed",
            effectiveOutcome: "success",
            successful: true,
            validation: "valid",
            integrity: "clean",
            baselineGeneration: 0,
            resultRevision: 1,
            reasonCodes: [],
            evidenceIds: [],
          }),
          JSON.stringify({
            version: 1,
            resourceKind: "plain_directory",
            workspace: "none",
            state: "released",
            revision: 1,
            armedAt: "2026-12-19T00:00:00.000Z",
            attempts: 1,
            dueAt: null,
            errorCode: null,
            evidenceIds: [],
            removedAt: "2026-12-19T00:01:00.000Z",
            releasedAt: "2026-12-19T00:01:00.000Z",
            lease: null,
            rearmReceipt: null,
          }),
          runIds.opDone,
        ],
      );
      await insertOpRun(runIds.opRetryCleanup, "Failed", quarantinedAgentId, {
        baseline: v1Baseline,
        terminal: {
          version: 1,
          status: "Failed",
          cause: "operational_source_changed",
          effectiveOutcome: "failed",
          successful: false,
          validation: "unchecked",
          integrity: "changed",
          baselineGeneration: 0,
          resultRevision: null,
          reasonCodes: ["operational_source_changed"],
          evidenceIds: [],
        },
        cleanup: {
          version: 1,
          resourceKind: "plain_directory",
          workspace: "none",
          state: "retry",
          revision: 2,
          armedAt: "2026-12-19T00:00:00.000Z",
          attempts: 2,
          dueAt: "2026-12-19T01:00:00.000Z",
          errorCode: "operational_preservation_failed",
          evidenceIds: [],
          removedAt: null,
          releasedAt: null,
          lease: null,
          rearmReceipt: null,
        },
      });
      await insertOpRun(runIds.opExhaustedCleanup, "Crashed", opAgentId, {
        baseline: v1Baseline,
        terminal: {
          version: 1,
          status: "Crashed",
          cause: "host_crashed",
          effectiveOutcome: "crashed",
          successful: false,
          validation: "unchecked",
          integrity: "indeterminate",
          baselineGeneration: 0,
          resultRevision: null,
          reasonCodes: ["operational_integrity_probe_failed"],
          evidenceIds: [],
        },
        cleanup: {
          version: 1,
          resourceKind: "plain_directory",
          workspace: "none",
          state: "exhausted",
          revision: 5,
          armedAt: "2026-12-19T00:00:00.000Z",
          attempts: 5,
          dueAt: null,
          errorCode: "operational_preservation_failed",
          evidenceIds: [],
          removedAt: null,
          releasedAt: null,
          lease: null,
          rearmReceipt: null,
        },
      });
      await db.pool.query(
        `INSERT INTO runs (id, project_id, run_kind, agent_kind, agent_id, status, flow_version, flow_revision)
         VALUES ($1, $2, 'agent', 'code_delivery', $3, 'Done', 'agent', 'manual')`,
        [runIds.codeDelivery, projectId, deliveryAgentId],
      );
      await db.pool.query(
        `INSERT INTO runs (id, project_id, run_kind, status, flow_version, flow_revision)
         VALUES ($1, $2, 'scratch', 'Done', 'scratch', 'manual'), ($3, $2, 'flow', 'Done', 'flow', 'manual')`,
        [runIds.scratch, projectId, runIds.flow],
      );

      // 2. Apply full forward migrations 0540 -> 0541 -> 0542 -> 0543
      await migrate(db.db as never, { migrationsFolder });
      await declareCurrentTestDatabaseWriter(db);

      // Verify zero data loss and zero invented clean backfills
      const { rows: afterRuns } = await db.pool.query<{
        id: string;
        status: string;
        baseline: unknown;
        cleanup: { state?: string; attempts?: number } | null;
      }>(
        `SELECT id, status, operational_integrity_baseline AS baseline, operational_cleanup AS cleanup
         FROM runs WHERE id = ANY($1::text[])`,
        [Object.values(runIds)],
      );
      expect(afterRuns).toHaveLength(Object.values(runIds).length);
      const byId = new Map(afterRuns.map((r) => [r.id, r]));
      expect(byId.get(runIds.opRunning)?.status).toBe("Running");
      expect(byId.get(runIds.opIdle)?.status).toBe("NeedsInputIdle");
      expect(byId.get(runIds.opDone)?.baseline).toEqual(v1Baseline);
      expect(byId.get(runIds.opRetryCleanup)?.cleanup?.state).toBe("retry");
      expect(byId.get(runIds.opExhaustedCleanup)?.cleanup?.state).toBe(
        "exhausted",
      );
      expect(byId.get(runIds.codeDelivery)?.status).toBe("Done");
      expect(byId.get(runIds.scratch)?.status).toBe("Done");
      expect(byId.get(runIds.flow)?.status).toBe("Done");

      // Zero invented operational_integrity_observations backfills
      const { rows: obsCount } = await db.pool.query<{ count: string }>(
        `SELECT count(*)::text AS count FROM operational_integrity_observations`,
      );
      expect(obsCount[0]?.count).toBe("0");

      // Quarantined agent preserved intact
      const { rows: qAgents } = await db.pool.query<{
        quarantined_at: Date | null;
        quarantine_reason: string | null;
      }>(
        `SELECT quarantined_at, quarantine_reason FROM agents WHERE id = $1`,
        [quarantinedAgentId],
      );
      expect(qAgents[0]?.quarantined_at).not.toBeNull();
      expect(qAgents[0]?.quarantine_reason).toBe("operational_source_changed");

      // 3. Forward-only rollback drill (§12): an older Web replica missing
      //    maister.remote_operational_writer = 'v1' (with only legacy writer GUCs)
      //    CAN read historical runs & update legacy V1 rows, MUST fail closed on
      //    V3 baseline writes, and cannot delete/mutate integrity observations.
      await legacyClient.connect();
      await legacyClient.query(
        `SELECT
           set_config($1, $2, false),
           set_config('maister.agent_preparation_writer', $3, false),
           set_config($4, $5, false),
           set_config($6, $7, false),
           set_config($8, $9, false)`,
        [
          WRITER_CAPABILITY_SETTING,
          EXECUTION_AB_WRITER_CAPABILITY,
          AGENT_PREPARATION_WRITER_CAPABILITY,
          TASK_QUALIFICATION_WRITER_SETTING,
          TASK_QUALIFICATION_WRITER_CAPABILITY,
          TASK_LAUNCH_WRITER_SETTING,
          TASK_LAUNCH_WRITER_CAPABILITY,
          SCRATCH_INPUT_DELIVERY_WRITER_SETTING,
          SCRATCH_INPUT_DELIVERY_WRITER_CAPABILITY,
        ],
      );

      // Seed a host + assignment + resource + observation via current writer so we can test rollback fencing
      const hostId = randomUUID();
      await db.db.transaction(async (tx) => {
        await declareStageDHostRegistryWriter(tx);
        await tx.insert(executionHosts).values({
          id: hostId,
          hostKey: `host-t39-${hostId.slice(0, 8)}`,
          displayName: "T39 Host",
          kind: "local_direct",
          readiness: "ready",
          transport: { kind: "local_direct" } as never,
          capabilities: {} as never,
        });
      });
      const rollbackRunId = randomUUID();
      await insertOpRun(rollbackRunId, "Pending", opAgentId);
      const assignId = randomUUID();
      const wsId = randomUUID();
      const resId = randomUUID();
      const obsId = randomUUID();
      const cmdId = randomUUID();
      await db.pool.query(
        `INSERT INTO execution_assignments (id, run_id, execution_host_id, epoch, state, placement_reason, execution_workspace_id)
         VALUES ($1, $2, $3, 1, 'active', 'launch', $4)`,
        [assignId, rollbackRunId, hostId, WS_HANDLE],
      );
      await db.pool.query(
        `UPDATE runs SET execution_assignment_id = $1 WHERE id = $2`,
        [assignId, rollbackRunId],
      );
      await db.pool.query(
        `INSERT INTO workspaces (id, run_id, project_id, branch, ownership_kind, execution_host_id, execution_workspace_id, preparation_assignment_id, workspace_generation, workspace_input_digest)
         VALUES ($1, $2, $3, 'maister/t39', 'host_owned', $4, $5, $6, 1, $7)`,
        [wsId, rollbackRunId, projectId, hostId, WS_HANDLE, assignId, DIGEST_A],
      );
      await db.pool.query(
        `INSERT INTO operational_workspace_resources (id, run_id, owner_kind, project_id, company_id, role, ordinal, workspace_id, execution_host_id, host_store_id, execution_workspace_id, workspace_generation, resource_kind)
         VALUES ($1, $2, 'project', $3, NULL, 'primary', 0, $4, $5, $6, $7, 1, 'plain_directory')`,
        [resId, rollbackRunId, projectId, wsId, hostId, `store-t39-${hostId.slice(0, 8)}`, WS_HANDLE],
      );
      const limits = await loadFreshIntegrityLimitsSnapshot(db.db as never);
      await enqueueWorkspaceIntegrityCapture(db.db as never, {
        commandId: cmdId,
        runId: rollbackRunId,
        executionHostId: hostId,
        executionAssignmentId: assignId,
        assignmentEpoch: 1,
        workspaceHandle: WS_HANDLE,
        workspaceGeneration: 1,
        attempt: 1,
        expectedHead: null,
        ownedBranchRef: null,
        limits,
      });
      await db.pool.query(
        `UPDATE execution_commands SET state = 'succeeded', attempts = 1, completed_at = now() WHERE id = $1`,
        [cmdId],
      );
      await db.pool.query(
        `INSERT INTO operational_integrity_observations (id, run_id, resource_id, command_id, execution_host_id, host_store_id, boot_id, assignment_id, assignment_epoch, stage, attempt, generation, baseline_digest, limits_snapshot, limits_digest, verdict, reason_codes, counters, receipt_digest, outbox_sequence, observed_at)
         VALUES ($1, $2, $3, $4, $5, $6, 'boot-t39', $7, 1, 'capture', 1, 0, $8, $9::jsonb, $10, 'clean', '{}'::text[], '{"entries":0,"bytes":0,"elapsedMs":1}'::jsonb, $11, 1, now())`,
        [obsId, rollbackRunId, resId, cmdId, hostId, `store-t39-${hostId.slice(0, 8)}`, assignId, DIGEST_A, JSON.stringify(limits), limits.digest, DIGEST_C],
      );

      // Legacy replica CANNOT write a V3 baseline without remote_operational_writer = 'v1'
      const v3Attempt = makeV3Baseline({
        generation: 0,
        observationId: obsId,
        baselineDigest: DIGEST_A,
        materializationDigest: null,
        contextVectorDigest: null,
        hostId,
        projectId,
        resourceId: resId,
        workspaceId: wsId,
      });
      await expect(
        legacyClient.query(
          `UPDATE runs SET operational_integrity_baseline = $1::jsonb WHERE id = $2`,
          [JSON.stringify(v3Attempt), rollbackRunId],
        ),
      ).rejects.toMatchObject({ code: "23514" });

      // Append-only integrity observation CANNOT be deleted even on rollback
      await expect(
        legacyClient.query(
          `DELETE FROM operational_integrity_observations WHERE id = $1`,
          [obsId],
        ),
      ).rejects.toMatchObject({ code: "23514" });

      // 4. Verify journal strictly increasing timestamps across 0540..0543, untouched gaps [64, 69, 74, 75], and untouched Brain lineage (0019)
      const { readFile } = await import("node:fs/promises");
      const mainJournal = JSON.parse(
        await readFile(
          resolve("lib/db/migrations/meta/_journal.json"),
          "utf8",
        ),
      ) as { entries: Array<{ idx: number; tag: string; when: number }> };
      const byIdx = new Map(mainJournal.entries.map((e) => [e.idx, e]));
      for (const gap of [64, 69, 74, 75]) {
        expect(byIdx.has(gap)).toBe(false);
      }
      const e540 = byIdx.get(540)!;
      const e541 = byIdx.get(541)!;
      const e542 = byIdx.get(542)!;
      const e543 = byIdx.get(543)!;
      expect(e541.tag).toBe("0541_remote_operational_integrity");
      expect(e542.tag).toBe("0542_remote_operational_disposal");
      expect(e543.tag).toBe("0543_company_execution_host_grants");
      expect(e541.when).toBeGreaterThan(e540.when);
      expect(e542.when).toBeGreaterThan(e541.when);
      expect(e543.when).toBeGreaterThan(e542.when);

      const brainJournal = JSON.parse(
        await readFile(
          resolve("lib/db/brain-migrations/meta/_journal.json"),
          "utf8",
        ),
      ) as { entries: Array<{ idx: number; tag: string }> };
      expect(brainJournal.entries.at(-1)?.tag).toMatch(/^0019_/u);
      expect(companyId).toBeTruthy();
    } finally {
      await legacyClient.end().catch(() => {});
      if (dir0540) await rm(dir0540, { recursive: true, force: true });
      await db.stop();
    }
  }, 90_000);
});

it("T38 retains the V3 manifest, pending diagnostic disposal, and live company grant from 0544 through isolation", async () => {
  const database = await startBarePostgresTestDb({
    databaseName: "remote_operational_isolation_upgrade",
  });
  const { db, pool, databaseUrl } = database;
  const migrateThrough = async (tag: string) => {
    const root = await createMigrationRootThrough(migrationsFolder, tag);

    try {
      await migrate(db, { migrationsFolder: root });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  };

  try {
    await migrateThrough("0544_output_repair_and_rework_session");
    await declareCurrentTestDatabaseWriter(database);
    const projectId = await seedProject(db);
    const hostId = randomUUID();
    const hostKey = `eh_${hostId.replaceAll("-", "")}`;
    const runId = randomUUID();
    const assignmentId = randomUUID();
    const workspaceId = randomUUID();
    const resourceId = randomUUID();
    const prepareId = randomUUID();
    const claimId = randomUUID();
    const preserveId = randomUUID();
    const releaseId = randomUUID();
    const evidenceId = randomUUID();
    const userId = randomUUID();
    const {
      rows: [{ id: companyId }],
    } = await pool.query<{ id: string }>("SELECT id FROM companies");
    const issuedAt = new Date();
    const issuedAtIso = issuedAt.toISOString();

    await db.transaction(async (tx) => {
      await declareStageDHostRegistryWriter(tx);
      await tx.insert(executionHosts).values({
        id: hostId,
        hostKey,
        kind: "outbound",
        displayName: "T38 upgrade host",
        transport: { kind: "outbound" },
        capabilities: {
          workspaceProtocol: [1],
          operationalWorkspace: {
            version: 1,
            diagnosticArchive: true,
            worktreeBranch: true,
            companyWorkspace: true,
          },
        },
      });
    });
    await pool.query(
      `INSERT INTO execution_host_enrollments (host_id, instance_id, store_id)
       VALUES ($1,$2,'store-oa-0541')`,
      [hostId, randomUUID()],
    );
    await pool.query(
      "INSERT INTO users (id,email,role) VALUES ($1,$2,'admin')",
      [userId, `${userId}@fixture.test`],
    );
    await pool.query(
      `INSERT INTO execution_host_company_grants
        (host_id,company_id,revision,binding_digest,approved_by_user_id,applied_at,binding_ack_generation,binding_ack_action)
       VALUES ($1,$2,1,$3,$4,$5,1,'install')`,
      [
        hostId,
        companyId,
        companyBindingDigest({ hostId, companyId, offerRevision: null }),
        userId,
        issuedAt,
      ],
    );
    await pool.query(
      "INSERT INTO platform_runtime_settings (id) VALUES ('singleton') ON CONFLICT DO NOTHING",
    );
    await seedHistoricalOperationalRun(database, {
      id: runId,
      projectId,
      status: "Pending",
      flowVersion: "agent",
      workspaceMode: "own",
    });
    await db.transaction(async (tx) => {
      await declareStageDHostRegistryWriter(tx);
      await tx.insert(executionAssignments).values({
        id: assignmentId,
        runId,
        executionHostId: hostId,
        epoch: 1,
        state: "active",
        placementReason: "launch",
      });
    });
    await pool.query("UPDATE runs SET execution_assignment_id=$1 WHERE id=$2", [
      assignmentId,
      runId,
    ]);
    await pool.query(
      `INSERT INTO workspaces
        (id,run_id,project_id,branch,ownership_kind,execution_host_id,preparation_assignment_id,
         workspace_generation,workspace_input_digest)
       VALUES ($1,$2,$3,'fixture','host_owned',$4,$5,1,$6)`,
      [workspaceId, runId, projectId, hostId, assignmentId, DIGEST_A],
    );
    const commandOwner = {
      runId,
      executionAssignmentId: assignmentId,
      executionHostId: hostId,
      assignmentEpoch: 1,
      maxAttempts: 3,
    };
    await db.insert(executionCommands).values({
      ...commandOwner,
      id: prepareId,
      kind: "workspace.prepare",
      targetSessionId: workspaceId,
      state: "succeeded",
      attempts: 1,
      completedAt: issuedAt,
      payload: { mode: "emptyDirectory", inputDigest: DIGEST_A },
      result: {
        workspace: {
          handle: WS_HANDLE,
          generation: 1,
          mode: "emptyDirectory",
          observedCommit: null,
        },
        inputDigest: DIGEST_A,
      },
    });
    await pool.query(
      "UPDATE workspaces SET execution_workspace_id=$1 WHERE id=$2",
      [WS_HANDLE, workspaceId],
    );
    await db.transaction(async (tx) => {
      await declareStageDHostRegistryWriter(tx);
      await tx
        .update(executionAssignments)
        .set({ executionWorkspaceId: WS_HANDLE })
        .where(eq(executionAssignments.id, assignmentId));
    });
    await pool.query(
      `INSERT INTO operational_workspace_resources
        (id,run_id,owner_kind,project_id,role,ordinal,workspace_id,execution_host_id,
         host_store_id,execution_workspace_id,workspace_generation,resource_kind)
       VALUES ($1,$2,'project',$3,'primary',0,$4,$5,'store-oa-0541',$6,1,'plain_directory')`,
      [resourceId, runId, projectId, workspaceId, hostId, WS_HANDLE],
    );

    const limits = await loadFreshIntegrityLimitsSnapshot(db, {
      now: issuedAt,
    });
    const integrityOwner = {
      runId,
      executionHostId: hostId,
      executionAssignmentId: assignmentId,
      assignmentEpoch: 1,
      workspaceHandle: WS_HANDLE,
      workspaceGeneration: 1,
      attempt: 1,
      limits,
    };
    const recordBaseline = async (
      commandId: string,
      generation: 0 | 1,
      baselineDigest: string,
    ) => {
      const observationId = randomUUID();
      const materializationDigest = generation === 0 ? null : DIGEST_D;

      await pool.query(
        `INSERT INTO operational_integrity_observations
          (id,run_id,resource_id,command_id,execution_host_id,host_store_id,boot_id,
           assignment_id,assignment_epoch,stage,attempt,prior_generation,generation,
           baseline_digest,materialization_digest,limits_snapshot,limits_digest,verdict,
           reason_codes,counters,receipt_digest,outbox_sequence,observed_at)
         VALUES ($1,$2,$3,$4,$5,'store-oa-0541','boot-t38',$6,1,$7,1,$8,$9,
                 $10,$11,$12,$13,'clean','{}','{"entries":0,"bytes":0,"durationMs":1}',$14,$15,$16)`,
        [
          observationId,
          runId,
          resourceId,
          commandId,
          hostId,
          assignmentId,
          generation === 0 ? "capture" : "advance",
          generation === 0 ? null : 0,
          generation,
          baselineDigest,
          materializationDigest,
          limits,
          limits.digest,
          DIGEST_A,
          generation + 1,
          issuedAt,
        ],
      );
      const manifest = {
        ...makeV3Baseline({
          generation,
          observationId,
          baselineDigest,
          materializationDigest,
          contextVectorDigest: null,
          hostId,
          projectId,
          resourceId,
          workspaceId,
        }),
        capturedAt: issuedAtIso,
      };

      await pool.query(
        "UPDATE runs SET operational_integrity_baseline=$1 WHERE id=$2",
        [manifest, runId],
      );
      await pool.query(
        "UPDATE execution_commands SET state='succeeded', completed_at=$1 WHERE id=$2",
        [issuedAt, commandId],
      );
      return manifest;
    };
    const capture = await enqueueWorkspaceIntegrityCapture(db, {
      ...integrityOwner,
      expectedHead: null,
      ownedBranchRef: null,
    });

    await recordBaseline(capture.commandId, 0, DIGEST_B);
    await db.insert(executionCommands).values({
      ...commandOwner,
      id: randomUUID(),
      kind: "workspace.materialize",
      targetSessionId: WS_HANDLE,
      state: "succeeded",
      attempts: 1,
      completedAt: issuedAt,
      payload: { generation: 1, manifestDigest: DIGEST_D, objects: [] },
      result: { generation: 1, inputGeneration: 1, manifestDigest: DIGEST_D },
    });
    await pool.query(
      "UPDATE workspaces SET workspace_materialization_generation=1 WHERE id=$1",
      [workspaceId],
    );
    const advance = await enqueueWorkspaceIntegrityAdvance(db, {
      ...integrityOwner,
      expectedBaselineGeneration: 0,
      expectedBaselineDigest: DIGEST_B,
      materializationDigest: DIGEST_D,
    });
    const manifest = await recordBaseline(advance.commandId, 1, DIGEST_C);

    const terminal = {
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
    const cleanup = {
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
        .update(executionAssignments)
        .set({
          state: "released",
          endedAt: issuedAt,
          releasedReason: "run_terminal",
        })
        .where(eq(executionAssignments.id, assignmentId));
    });
    await pool.query(
      "UPDATE runs SET status='Failed',operational_terminal=$1,operational_cleanup=$2 WHERE id=$3",
      [terminal, cleanup, runId],
    );
    await pool.query(
      `UPDATE workspaces SET lifecycle_operation_state='claiming',lifecycle_operation_name='retention_gc',
       lifecycle_operation_attempt_id=$1,lifecycle_operation_expected_run_status='Failed',
       lifecycle_operation_claimed_at=$2,lifecycle_operation_lease_expires_at=$3 WHERE id=$4`,
      [claimId, issuedAt, new Date(issuedAt.getTime() + 60_000), workspaceId],
    );
    await pool.query(
      `INSERT INTO execution_runtime_objects
        (id,run_id,execution_host_id,execution_assignment_id,assignment_epoch,kind,logical_name,
         mime_type,size_bytes,sha256,generation,retention_class,state,sealed_at)
       VALUES ($1,$2,$3,$4,1,'diagnostic','operational-diagnosis-manifest.ndjson',
               'application/x-ndjson',128,$5,1,'run','available',$6)`,
      [evidenceId, runId, hostId, assignmentId, DIGEST_A, issuedAt],
    );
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
      handle: WS_HANDLE,
      diagnosticManifestId: evidenceId,
      evidenceObjectIds: [evidenceId],
      evidenceDigest: DIGEST_C,
    };
    const releasePayload = {
      ...preservePayload,
      dispositionId: preserveId,
      proof: workspaceEvidenceDigest(preservation),
    };

    await db.insert(executionCommands).values({
      ...commandOwner,
      id: preserveId,
      kind: "workspace.preserve",
      targetSessionId: WS_HANDLE,
      payload: preservePayload,
      state: "succeeded",
      attempts: 1,
      completedAt: issuedAt,
      result: { ...preservation, proof: releasePayload.proof },
    });
    await db.insert(executionCommands).values({
      ...commandOwner,
      id: releaseId,
      kind: "workspace.release",
      targetSessionId: WS_HANDLE,
      payload: releasePayload,
      state: "queued",
      attempts: 0,
    });

    await pool.query(
      "UPDATE workspaces SET lifecycle_operation_lease_expires_at=$1 WHERE id=$2",
      [issuedAt, workspaceId],
    );

    const readSnapshot = async (connection: Pick<Client, "query">) => {
      const { rows } = await connection.query<{ snapshot: unknown }>(
        `SELECT jsonb_build_object(
          'manifest', r.operational_integrity_baseline, 'terminal', r.operational_terminal,
          'cleanup',r.operational_cleanup,
          'observations',(SELECT jsonb_agg(to_jsonb(o) ORDER BY o.outbox_sequence)
            FROM operational_integrity_observations o WHERE o.run_id=r.id),
          'resource',(SELECT to_jsonb(o) FROM operational_workspace_resources o WHERE o.id=$2),
          'workspace',(SELECT to_jsonb(w) FROM workspaces w WHERE w.id=$3),
          'assignment',(SELECT to_jsonb(a) FROM execution_assignments a WHERE a.id=$4),
          'preserve',(SELECT to_jsonb(c) FROM execution_commands c WHERE c.id=$5),
          'release',(SELECT to_jsonb(c) FROM execution_commands c WHERE c.id=$6),
          'evidence',(SELECT to_jsonb(o) FROM execution_runtime_objects o WHERE o.id=$7),
          'companyGrant',(SELECT to_jsonb(g) FROM execution_host_company_grants g WHERE g.host_id=$8 AND g.company_id=$9)
        ) AS snapshot FROM runs r WHERE r.id=$1`,
        [
          runId,
          resourceId,
          workspaceId,
          assignmentId,
          preserveId,
          releaseId,
          evidenceId,
          hostId,
          companyId,
        ],
      );

      return rows[0]?.snapshot;
    };
    const before = await readSnapshot(pool);

    expect(before).toMatchObject({
      manifest,
      terminal,
      cleanup,
      observations: [
        {
          id: expect.any(String),
          stage: "capture",
          generation: 0,
          assignment_id: assignmentId,
        },
        {
          id: manifest.observationId,
          stage: "advance",
          generation: 1,
          assignment_id: assignmentId,
        },
      ],
      resource: { id: resourceId, workspace_id: workspaceId },
      workspace: { removed_at: null, lifecycle_operation_attempt_id: claimId },
      assignment: { id: assignmentId, state: "released" },
      preserve: { id: preserveId, state: "succeeded" },
      release: { id: releaseId, state: "queued", payload: releasePayload },
      evidence: { id: evidenceId, state: "available" },
      companyGrant: {
        company_id: companyId,
        revoked_at: null,
        binding_ack_action: "install",
      },
    });

    for (const tag of [
      "0545_execution_isolation",
      "0546_isolation_command_expiry",
    ]) {
      await migrateThrough(tag);
      const reader = new Client({ connectionString: databaseUrl });

      await reader.connect();
      try {
        expect(await readSnapshot(reader)).toEqual(before);
        const reopened = drizzle(reader, { schema });
        const [retained] = await reopened
          .select()
          .from(workspaces)
          .where(eq(workspaces.id, workspaceId));

        expect(
          await findResumableOperationalPreserveClaim(reopened, retained),
        ).toEqual({
          attemptId: claimId,
          preserveCommandId: preserveId,
          assignmentId,
          generation: 1,
        });
        const { rows } = await reader.query(
          `SELECT isolation_capture_version, isolation_decisions,
             (SELECT isolation_admission_state FROM platform_runtime_settings WHERE id='singleton') AS admission,
             (SELECT count(*)::int FROM execution_isolation_bindings WHERE run_id=$1) AS new_bindings
           FROM runs WHERE id=$1`,
          [runId],
        );

        expect(rows).toEqual([
          {
            isolation_capture_version: null,
            isolation_decisions: null,
            admission: "prepare",
            new_bindings: 0,
          },
        ]);
      } finally {
        await reader.end();
      }
    }
  } finally {
    await database.stop();
  }
}, 120_000);
