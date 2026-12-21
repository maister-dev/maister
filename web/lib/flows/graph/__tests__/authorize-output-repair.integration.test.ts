import { randomUUID } from "node:crypto";

import { eq, sql } from "drizzle-orm";
import type { Db } from "@/lib/execution-host/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { closeDb } from "@/lib/db/client";
import {
  companies,
  executionAssignments,
  executionCommands,
  nodeAttempts,
  runSessionIncarnations,
  runSessions,
  runs,
  workspaces,
} from "@/lib/db/schema";
import { PromptOwnerInvariantError } from "@/lib/execution-host/prompt-owners";
import {
  authorizeOutputRepair,
  promoteRepairOrdinalOnPreAcceptSessionLoss,
} from "@/lib/flows/graph/action-resume";
import { FlowDriverClaimLost } from "@/lib/flows/graph/driver-claim";
import { admitNodePrompt } from "@/lib/flows/graph/node-prompt-owner";
import {
  compactDeficiencyRecord,
  type OutputRepairFailureSummary,
} from "@/lib/flows/graph/output-repair";
import {
  seedLocalHost,
  seedProjectRow,
  seedRun,
} from "@/test-support/execution-host-seed";
import {
  declareCurrentTestDatabaseWriter,
  startMainPostgresTestDb,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";

const SHA_DELTA = "a".repeat(64);
const SHA_FALLBACK = "b".repeat(64);

let testDatabase: StartedPostgresTestDb;
let db: Db;
let hostId: string;
let projectId: string;
let companyId: string;

beforeAll(async () => {
  testDatabase = await startMainPostgresTestDb({
    databaseName: "authorize_output_repair_test",
  });
  db = testDatabase.db as unknown as Db;
  await declareCurrentTestDatabaseWriter(testDatabase);
  projectId = (await seedProjectRow(testDatabase.db)).id;
  hostId = (await seedLocalHost(testDatabase.db)).id;
  companyId = randomUUID();
  await db.insert(companies).values({ id: companyId }).onConflictDoNothing();
  const [companyRow] = await db.select({ id: companies.id }).from(companies).limit(1);
  companyId = companyRow.id;
}, 180_000);

afterAll(async () => {
  await closeDb();
  await testDatabase?.stop();
});

async function seedAttemptFixture(opts: {
  incarnationState?: "created" | "active" | "exited";
  addressedStop?: boolean;
  companyCancel?: boolean;
  driverToken?: string;
} = {}) {
  const runId = randomUUID();
  const assignmentId = randomUUID();
  const runSessionId = randomUUID();
  const incarnationId = randomUUID();
  const hostSessionId = randomUUID();
  const attemptId = randomUUID();
  const sourceCommandId = randomUUID();
  const driverToken = opts.driverToken ?? `tok-${randomUUID()}`;
  const acpSessionId = `acp-${randomUUID().slice(0, 8)}`;

  const wsHandle = opts.addressedStop ? `ws_${runId.replaceAll("-", "")}` : null;

  if (opts.companyCancel) {
    const snapshot = {
      schemaVersion: 1,
      owner: { kind: "company", companyId },
      assignmentRevision: 1,
      assignment: { id: "asg-1", inputRevision: 1, inputSha256: SHA_DELTA },
      specialistBinding: { id: "sb-1", revision: 1, snapshotSha256: SHA_DELTA },
      authority: {
        actor: { kind: "user", id: "u1", runId: null, attemptId: null },
        witness: {
          kind: "company_grant",
          owner: { kind: "company", companyId },
          authorityId: "g-1",
          revision: 1,
          action: "assignments:update",
        },
      },
    };
    const resultContract = {
      kind: "agent_operational",
      schemaVersion: 1,
      semanticVersion: 1,
      required: true,
      sha256: SHA_DELTA,
      schema: { type: "object" },
      definition: { id: "ag-1" },
      provenance: { source: "test" },
    };

    await db.execute(
      sql`ALTER TABLE runs DISABLE TRIGGER runs_company_execution_guard`,
    );
    await db.execute(
      sql`ALTER TABLE runs DISABLE TRIGGER runs_company_execution_link_check`,
    );
    try {
      await db.execute(sql`
        INSERT INTO runs (
          id, company_id, project_id, run_kind, agent_kind, agent_workspace,
          persistent, source_agent_id, activity_sort_at, activity_timestamp_provenance,
          result_contract, company_execution_snapshot,
          status, flow_version, flow_revision, execution_data_plane_mode
        ) VALUES (
          ${runId}, ${companyId}, NULL, 'agent', 'operational', 'none',
          false, 'ag-1', now(), 'verified_creation',
          ${JSON.stringify(resultContract)}::jsonb,
          ${JSON.stringify(snapshot)}::jsonb,
          'Running', 'scratch', 'manual', 'canonical_events_v1'
        )
      `);
    } finally {
      await db.execute(
        sql`ALTER TABLE runs ENABLE TRIGGER runs_company_execution_guard`,
      );
      await db.execute(
        sql`ALTER TABLE runs ENABLE TRIGGER runs_company_execution_link_check`,
      );
    }
  } else {
    await seedRun(db, { id: runId, projectId, runKind: "flow" });
  }
  await db.insert(executionAssignments).values({
    id: assignmentId,
    runId,
    executionHostId: hostId,
    epoch: 1,
    state: "active",
    placementReason: "launch",
    ...(wsHandle ? { executionWorkspaceId: wsHandle } : {}),
  });
  await db
    .update(runs)
    .set({
      status: "Running",
      currentStepId: "impl",
      executionAssignmentId: assignmentId,
      ...(opts.companyCancel
        ? {
            companyCancellationIntent: {
              version: 1,
              userId: "u1",
              requestedAt: new Date().toISOString(),
              assignmentId,
              driverToken: null,
            },
          }
        : {
            flowDriverToken: driverToken,
            flowDriverLeaseExpiresAt: new Date(Date.now() + 60_000),
          }),
    })
    .where(eq(runs.id, runId));

  if (opts.addressedStop && wsHandle) {
    await db.insert(workspaces).values({
      id: randomUUID(),
      runId,
      projectId,
      branch: `maister/test-${runId.slice(0, 8)}`,
      ownershipKind: "host_owned",
      worktreePath: null,
      parentRepoPath: null,
      executionHostId: hostId,
      executionWorkspaceId: wsHandle,
      preparationAssignmentId: assignmentId,
      workspaceGeneration: 1,
      workspaceMaterializationGeneration: null,
      workspaceInputDigest: "0".repeat(64),
    } as never);
    await db
      .update(executionAssignments)
      .set({
        addressedStopRequestedAt: new Date(),
        addressedStopRequestedBy: "operator",
      })
      .where(eq(executionAssignments.id, assignmentId));
  }

  await db.insert(runSessions).values({
    id: runSessionId,
    runId,
    sessionName: "default",
    executionAssignmentId: assignmentId,
    hostSessionId,
    acpSessionId,
  });
  await db.insert(runSessionIncarnations).values({
    id: incarnationId,
    runId,
    runSessionId,
    executionAssignmentId: assignmentId,
    executionHostId: hostId,
    assignmentEpoch: 1,
    hostSessionId,
    acpSessionId,
    state: opts.incarnationState ?? "active",
    origin: "native",
  });
  await db.insert(nodeAttempts).values({
    id: attemptId,
    runId,
    nodeId: "impl",
    nodeType: "ai_coding",
    attempt: 1,
    status: "Running",
    executionAssignmentId: assignmentId,
    actionPromptOrdinal: 0,
    actionCompletion: {
      version: 1,
      promptOrdinal: 0,
      commandId: sourceCommandId,
      result: { ok: true, stdout: "", vars: {}, acpSessionId },
      originalOutput: { kind: "absent" },
    } as never,
  });

  return {
    runId,
    assignmentId,
    runSessionId,
    incarnationId,
    hostSessionId,
    attemptId,
    sourceCommandId,
    driverToken,
    acpSessionId,
  };
}

function sampleFailure(): OutputRepairFailureSummary {
  return {
    recordedAt: "2026-12-18T20:00:00.000Z",
    errorCode: "CONFIG",
    summary: "structured_missing: missing block",
    deficiencies: [
      compactDeficiencyRecord({
        code: "structured_missing",
        summary: "missing block",
      }),
    ],
  };
}

describe("IT-AOR-06 authorizeOutputRepair CAS, Stop/driver guards, and incarnation invariant", () => {
  it("IT-AOR-06 allows only one concurrent caller to advance ordinal under CAS race", async () => {
    const fx = await seedAttemptFixture();
    const invoke = () =>
      db.transaction((tx) =>
        authorizeOutputRepair(tx, {
          runId: fx.runId,
          assignmentId: fx.assignmentId,
          nodeAttemptId: fx.attemptId,
          expectedPromptOrdinal: 0,
          expectedUsedTurns: 0,
          maxTurns: 2,
          sourceCommandId: fx.sourceCommandId,
          sourceIncarnationId: fx.incarnationId,
          resumeSessionId: fx.acpSessionId,
          hasLiveHostSession: true,
          adapterSupportsResume: true,
          onSessionUnavailable: "fail",
          originalFailure: sampleFailure(),
          deficiencies: sampleFailure().deficiencies,
          pendingPrompt: {
            round: 1,
            deltaText: "Fix missing block",
            deltaSha256: SHA_DELTA,
          },
          driverClaim: {
            scope: "assignment",
            runId: fx.runId,
            assignmentId: fx.assignmentId,
            assignmentEpoch: 1,
            token: fx.driverToken,
          },
        }),
      );

    const [first, second] = await Promise.all([invoke(), invoke()]);
    const outcomes = [first.outcome, second.outcome].sort();

    expect(outcomes).toEqual(["already_advanced", "authorized"]);

    const [row] = await db
      .select()
      .from(nodeAttempts)
      .where(eq(nodeAttempts.id, fx.attemptId));

    expect(row.actionPromptOrdinal).toBe(1);
    expect(row.actionCompletion).toBeNull();
    expect(row.actionResume).toMatchObject({
      kind: "output_repair",
      round: 1,
      promptOrdinal: 1,
      dispatchMode: "live_reuse",
      promptSha256: SHA_DELTA,
    });
    expect(row.outputRepair).toMatchObject({
      status: "pending",
      maxTurns: 2,
      usedTurns: 1,
    });
    expect(row.outputRepairSnapshot?.pendingPrompt?.deltaText).toBe(
      "Fix missing block",
    );
  }, 60_000);

  it("IT-AOR-06 refuses authorization on addressedStopRequestedAt, stale driver claim, and unavailable session when fail", async () => {
    const stopped = await seedAttemptFixture({ addressedStop: true });
    const stopRes = await db.transaction((tx) =>
      authorizeOutputRepair(tx, {
        runId: stopped.runId,
        assignmentId: stopped.assignmentId,
        nodeAttemptId: stopped.attemptId,
        expectedPromptOrdinal: 0,
        expectedUsedTurns: 0,
        maxTurns: 2,
        sourceCommandId: stopped.sourceCommandId,
        sourceIncarnationId: stopped.incarnationId,
        resumeSessionId: stopped.acpSessionId,
        hasLiveHostSession: true,
        adapterSupportsResume: true,
        onSessionUnavailable: "fail",
        originalFailure: sampleFailure(),
        deficiencies: sampleFailure().deficiencies,
        pendingPrompt: { round: 1, deltaText: "x", deltaSha256: SHA_DELTA },
      }),
    );
    expect(stopRes).toEqual({ outcome: "stopped", reason: "cancelled" });

    const stale = await seedAttemptFixture();
    await expect(
      db.transaction((tx) =>
        authorizeOutputRepair(tx, {
          runId: stale.runId,
          assignmentId: stale.assignmentId,
          nodeAttemptId: stale.attemptId,
          expectedPromptOrdinal: 0,
          expectedUsedTurns: 0,
          maxTurns: 2,
          sourceCommandId: stale.sourceCommandId,
          sourceIncarnationId: stale.incarnationId,
          resumeSessionId: stale.acpSessionId,
          hasLiveHostSession: true,
          adapterSupportsResume: true,
          onSessionUnavailable: "fail",
          originalFailure: sampleFailure(),
          deficiencies: sampleFailure().deficiencies,
          pendingPrompt: { round: 1, deltaText: "x", deltaSha256: SHA_DELTA },
          driverClaim: {
            scope: "assignment",
            runId: stale.runId,
            assignmentId: stale.assignmentId,
            assignmentEpoch: 1,
            token: "wrong-token",
          },
        }),
      ),
    ).rejects.toBeInstanceOf(FlowDriverClaimLost);

    const exited = await seedAttemptFixture({ incarnationState: "exited" });
    const unavail = await db.transaction((tx) =>
      authorizeOutputRepair(tx, {
        runId: exited.runId,
        assignmentId: exited.assignmentId,
        nodeAttemptId: exited.attemptId,
        expectedPromptOrdinal: 0,
        expectedUsedTurns: 0,
        maxTurns: 2,
        sourceCommandId: exited.sourceCommandId,
        sourceIncarnationId: exited.incarnationId,
        resumeSessionId: exited.acpSessionId,
        hasLiveHostSession: false,
        adapterSupportsResume: false,
        onSessionUnavailable: "fail",
        originalFailure: sampleFailure(),
        deficiencies: sampleFailure().deficiencies,
        pendingPrompt: { round: 1, deltaText: "x", deltaSha256: SHA_DELTA },
      }),
    );
    expect(unavail.outcome).toBe("session_unavailable");

    const cancelled = await seedAttemptFixture({ companyCancel: true });
    const cancelRes = await db.transaction((tx) =>
      authorizeOutputRepair(tx, {
        runId: cancelled.runId,
        assignmentId: cancelled.assignmentId,
        nodeAttemptId: cancelled.attemptId,
        expectedPromptOrdinal: 0,
        expectedUsedTurns: 0,
        maxTurns: 2,
        sourceCommandId: cancelled.sourceCommandId,
        sourceIncarnationId: cancelled.incarnationId,
        resumeSessionId: cancelled.acpSessionId,
        hasLiveHostSession: true,
        adapterSupportsResume: true,
        onSessionUnavailable: "fail",
        originalFailure: sampleFailure(),
        deficiencies: sampleFailure().deficiencies,
        pendingPrompt: { round: 1, deltaText: "x", deltaSha256: SHA_DELTA },
      }),
    );
    expect(cancelRes).toEqual({ outcome: "stopped", reason: "cancelled" });
  }, 60_000);

  it("IT-AOR-06 enforces admitNodePrompt incarnation invariant across live_reuse, session_resume, and fresh_fallback", async () => {
    const fx = await seedAttemptFixture();
    await db.transaction((tx) =>
      authorizeOutputRepair(tx, {
        runId: fx.runId,
        assignmentId: fx.assignmentId,
        nodeAttemptId: fx.attemptId,
        expectedPromptOrdinal: 0,
        expectedUsedTurns: 0,
        maxTurns: 2,
        sourceCommandId: fx.sourceCommandId,
        sourceIncarnationId: fx.incarnationId,
        resumeSessionId: fx.acpSessionId,
        hasLiveHostSession: true,
        adapterSupportsResume: true,
        onSessionUnavailable: "new_session",
        originalFailure: sampleFailure(),
        deficiencies: sampleFailure().deficiencies,
        pendingPrompt: {
          round: 1,
          deltaText: "delta",
          deltaSha256: SHA_DELTA,
          fallbackText: "recap + delta",
          fallbackSha256: SHA_FALLBACK,
        },
      }),
    );

    const fakeClient = {
      host: { id: hostId },
      assignment: { id: fx.assignmentId, runId: fx.runId, epoch: 1 },
    } as never;

    // live_reuse succeeds on source incarnation.
    const admitted = await db.transaction((tx) =>
      admitNodePrompt(tx, fakeClient, fx.hostSessionId, {
        variant: "node",
        nodeAttemptId: fx.attemptId,
        promptOrdinal: 1,
      }),
    );
    expect(admitted.logicalOperationKey).toBe(
      `flow_node_attempt:node:${fx.attemptId}:1`,
    );

    // Insert a failed pre-accept 404 session.prompt at ordinal 1 and promote to session_resume.
    const failedCmdId = randomUUID();
    await db.insert(executionCommands).values({
      id: failedCmdId,
      runId: fx.runId,
      executionAssignmentId: fx.assignmentId,
      executionHostId: hostId,
      assignmentEpoch: 1,
      kind: "session.prompt",
      targetSessionId: fx.hostSessionId,
      ownerKind: "flow_node_attempt",
      ownerRef: {
        version: 1,
        nodeAttemptId: fx.attemptId,
        promptOrdinal: 1,
        variant: "node",
        runId: fx.runId,
        runSessionId: fx.runSessionId,
        incarnationId: fx.incarnationId,
        assignmentId: fx.assignmentId,
        assignmentEpoch: 1,
      } as never,
      logicalOperationKey: `flow_node_attempt:node:${fx.attemptId}:1`,
      requestSchema: "maister.command.request.v1",
      requestSha256: SHA_DELTA,
      state: "failed",
      transportState: "acknowledged",
      acceptedAt: null,
      completedAt: new Date(),
      maxAttempts: 1,
      lastError: { code: "PRECONDITION", message: "session_not_found" } as never,
    } as never);

    const promoted = await db.transaction((tx) =>
      promoteRepairOrdinalOnPreAcceptSessionLoss(tx, {
        runId: fx.runId,
        assignmentId: fx.assignmentId,
        nodeAttemptId: fx.attemptId,
        expectedPromptOrdinal: 1,
        nextDispatchMode: "session_resume",
        advanceOrdinal: true,
      }),
    );
    expect(promoted).toMatchObject({
      outcome: "promoted",
      promptOrdinal: 2,
      dispatchMode: "session_resume",
    });

    // session_resume MUST reject the old source incarnation!
    await expect(
      db.transaction((tx) =>
        admitNodePrompt(tx, fakeClient, fx.hostSessionId, {
          variant: "node",
          nodeAttemptId: fx.attemptId,
          promptOrdinal: 2,
        }),
      ),
    ).rejects.toBeInstanceOf(PromptOwnerInvariantError);

    const resumedHostSessionId = randomUUID();
    const resumedIncarnationId = randomUUID();
    // Mark old incarnation exited before opening the resumed active incarnation (unique active per run_session).
    await db
      .update(runSessionIncarnations)
      .set({ state: "exited", endedAt: new Date() })
      .where(eq(runSessionIncarnations.id, fx.incarnationId));
    await db
      .update(runSessions)
      .set({ hostSessionId: resumedHostSessionId })
      .where(eq(runSessions.id, fx.runSessionId));
    // session_resume MUST succeed on a NEW incarnation carrying the same acpSessionId.
    await db.insert(runSessionIncarnations).values({
      id: resumedIncarnationId,
      runId: fx.runId,
      runSessionId: fx.runSessionId,
      executionAssignmentId: fx.assignmentId,
      executionHostId: hostId,
      assignmentEpoch: 1,
      hostSessionId: resumedHostSessionId,
      acpSessionId: fx.acpSessionId,
      state: "active",
      origin: "native",
    });
    const resumedAdmit = await db.transaction((tx) =>
      admitNodePrompt(tx, fakeClient, resumedHostSessionId, {
        variant: "node",
        nodeAttemptId: fx.attemptId,
        promptOrdinal: 2,
      }),
    );
    expect(resumedAdmit.logicalOperationKey).toBe(
      `flow_node_attempt:node:${fx.attemptId}:2`,
    );

    // An unknown/accepted command MUST NOT be promoted.
    await db.insert(executionCommands).values({
      id: randomUUID(),
      runId: fx.runId,
      executionAssignmentId: fx.assignmentId,
      executionHostId: hostId,
      assignmentEpoch: 1,
      kind: "session.prompt",
      targetSessionId: resumedHostSessionId,
      ownerKind: "flow_node_attempt",
      ownerRef: {
        version: 1,
        nodeAttemptId: fx.attemptId,
        promptOrdinal: 2,
        variant: "node",
        runId: fx.runId,
        runSessionId: fx.runSessionId,
        incarnationId: resumedIncarnationId,
        assignmentId: fx.assignmentId,
        assignmentEpoch: 1,
      } as never,
      logicalOperationKey: `flow_node_attempt:node:${fx.attemptId}:2`,
      requestSchema: "maister.command.request.v1",
      requestSha256: SHA_DELTA,
      state: "delivering",
      transportState: "unknown",
      acceptedAt: null,
      maxAttempts: 1,
    } as never);
    const blocked = await db.transaction((tx) =>
      promoteRepairOrdinalOnPreAcceptSessionLoss(tx, {
        runId: fx.runId,
        assignmentId: fx.assignmentId,
        nodeAttemptId: fx.attemptId,
        expectedPromptOrdinal: 2,
        nextDispatchMode: "fresh_fallback",
        advanceOrdinal: true,
      }),
    );
    expect(blocked.outcome).toBe("not_promotable");

    // fresh_fallback accepts a brand-new incarnation with a different acpSessionId and rejects the source incarnation.
    const fb = await seedAttemptFixture({ incarnationState: "exited" });
    const fbAuth = await db.transaction((tx) =>
      authorizeOutputRepair(tx, {
        runId: fb.runId,
        assignmentId: fb.assignmentId,
        nodeAttemptId: fb.attemptId,
        expectedPromptOrdinal: 0,
        expectedUsedTurns: 0,
        maxTurns: 1,
        sourceCommandId: fb.sourceCommandId,
        sourceIncarnationId: fb.incarnationId,
        resumeSessionId: fb.acpSessionId,
        hasLiveHostSession: false,
        adapterSupportsResume: false,
        onSessionUnavailable: "new_session",
        originalFailure: sampleFailure(),
        deficiencies: sampleFailure().deficiencies,
        pendingPrompt: {
          round: 1,
          deltaText: "delta",
          deltaSha256: SHA_DELTA,
          fallbackText: "recap + delta",
          fallbackSha256: SHA_FALLBACK,
        },
      }),
    );
    expect(fbAuth).toMatchObject({ outcome: "authorized", dispatchMode: "fresh_fallback" });

    const freshHostSessionId = randomUUID();
    await db
      .update(runSessions)
      .set({ hostSessionId: freshHostSessionId, acpSessionId: "acp-brand-new" })
      .where(eq(runSessions.id, fb.runSessionId));
    await db.insert(runSessionIncarnations).values({
      id: randomUUID(),
      runId: fb.runId,
      runSessionId: fb.runSessionId,
      executionAssignmentId: fb.assignmentId,
      executionHostId: hostId,
      assignmentEpoch: 1,
      hostSessionId: freshHostSessionId,
      acpSessionId: "acp-brand-new",
      state: "active",
      origin: "native",
    });
    const fbClient = {
      host: { id: hostId },
      assignment: { id: fb.assignmentId, runId: fb.runId, epoch: 1 },
    } as never;
    const fbAdmit = await db.transaction((tx) =>
      admitNodePrompt(tx, fbClient, freshHostSessionId, {
        variant: "node",
        nodeAttemptId: fb.attemptId,
        promptOrdinal: 1,
      }),
    );
    expect(fbAdmit.logicalOperationKey).toBe(`flow_node_attempt:node:${fb.attemptId}:1`);
  }, 60_000);

  it("IT-AOR-06 keeps output_repair pg_column_size <= 65536 across 5 full 25-deficiency rounds", async () => {
    const fx = await seedAttemptFixture();
    const twentyFive = Array.from({ length: 25 }, (_, i) =>
      compactDeficiencyRecord({
        code: "structured_schema_violation",
        fieldPath: `section_${i}.nested.value`,
        summary: `field violation ${i}: ${"x".repeat(250)}`,
      }),
    );

    for (let r = 0; r < 5; r += 1) {
      const res = await db.transaction((tx) =>
        authorizeOutputRepair(tx, {
          runId: fx.runId,
          assignmentId: fx.assignmentId,
          nodeAttemptId: fx.attemptId,
          expectedPromptOrdinal: r,
          expectedUsedTurns: r,
          maxTurns: 5,
          sourceCommandId: fx.sourceCommandId,
          sourceIncarnationId: fx.incarnationId,
          resumeSessionId: fx.acpSessionId,
          hasLiveHostSession: true,
          adapterSupportsResume: true,
          onSessionUnavailable: "fail",
          originalFailure: {
            recordedAt: "2026-12-18T20:00:00.000Z",
            errorCode: "CONFIG",
            summary: "25 issues",
            deficiencies: twentyFive,
          },
          deficiencies: twentyFive,
          pendingPrompt: {
            round: r + 1,
            deltaText: "p".repeat(16_000),
            deltaSha256: SHA_DELTA,
          },
        }),
      );
      expect(res.outcome).toBe("authorized");
    }

    const sizeRow = await testDatabase.pool.query<{ sz: number }>(
      `SELECT pg_column_size(output_repair)::int AS sz FROM node_attempts WHERE id = $1`,
      [fx.attemptId],
    );
    expect(sizeRow.rows[0].sz).toBeLessThanOrEqual(65_536);

    // Worst-case 13 files × 25 long missingSections across 5 rounds is deterministically
    // bounded below the 64 KiB CHECK constraint without triggering PG 23514.
    const fxBig = await seedAttemptFixture();
    const longSections = Array.from(
      { length: 25 },
      (_, j) => `Section ${j} ${"S".repeat(140)}`,
    );
    const thirteenFiles = Array.from({ length: 13 }, (_, i) =>
      compactDeficiencyRecord({
        code: "file_missing_sections",
        artifactId: `doc_${i}`,
        logicalPath: `docs/very-long-architecture-section-document-${i}.md`,
        missingSections: longSections,
        summary: `Missing 25 required sections in document ${i}: ${"M".repeat(160)}`,
      }),
    );

    for (let r = 0; r < 5; r += 1) {
      const res = await db.transaction((tx) =>
        authorizeOutputRepair(tx, {
          runId: fxBig.runId,
          assignmentId: fxBig.assignmentId,
          nodeAttemptId: fxBig.attemptId,
          expectedPromptOrdinal: r,
          expectedUsedTurns: r,
          maxTurns: 5,
          sourceCommandId: fxBig.sourceCommandId,
          sourceIncarnationId: fxBig.incarnationId,
          resumeSessionId: fxBig.acpSessionId,
          hasLiveHostSession: true,
          adapterSupportsResume: true,
          onSessionUnavailable: "fail",
          originalFailure: {
            recordedAt: "2026-12-18T20:00:00.000Z",
            errorCode: "CONFIG",
            summary: "13 files missing 25 sections each",
            deficiencies: thirteenFiles,
          },
          deficiencies: thirteenFiles,
          pendingPrompt: {
            round: r + 1,
            deltaText: "p".repeat(16_000),
            deltaSha256: SHA_DELTA,
          },
        }),
      );
      expect(res.outcome).toBe("authorized");
    }

    const bigSizeRow = await testDatabase.pool.query<{ sz: number }>(
      `SELECT pg_column_size(output_repair)::int AS sz FROM node_attempts WHERE id = $1`,
      [fxBig.attemptId],
    );
    expect(bigSizeRow.rows[0].sz).toBeLessThanOrEqual(65_536);
    const [bigAttempt] = await db
      .select()
      .from(nodeAttempts)
      .where(eq(nodeAttempts.id, fxBig.attemptId));
    expect(bigAttempt.outputRepair?.rounds).toHaveLength(5);
    expect(bigAttempt.outputRepair?.usedTurns).toBe(5);
    expect(
      bigAttempt.outputRepair?.originalFailure.truncated ||
        bigAttempt.outputRepair?.rounds.some((r) => r.truncated),
    ).toBe(true);
  }, 60_000);

  it("IT-AOR-06 records fresh_fallback promptSha256 and promptBytes from fallbackText", async () => {
    const fx = await seedAttemptFixture({ incarnationState: "exited" });
    const deltaText = "short delta";
    const fallbackText = "full recap prompt with original instructions and delta payload";

    const res = await db.transaction((tx) =>
      authorizeOutputRepair(tx, {
        runId: fx.runId,
        assignmentId: fx.assignmentId,
        nodeAttemptId: fx.attemptId,
        expectedPromptOrdinal: 0,
        expectedUsedTurns: 0,
        maxTurns: 2,
        sourceCommandId: fx.sourceCommandId,
        sourceIncarnationId: fx.incarnationId,
        resumeSessionId: fx.acpSessionId,
        hasLiveHostSession: false,
        adapterSupportsResume: false,
        onSessionUnavailable: "new_session",
        originalFailure: sampleFailure(),
        deficiencies: sampleFailure().deficiencies,
        pendingPrompt: {
          round: 1,
          deltaText,
          deltaSha256: SHA_DELTA,
          fallbackText,
          fallbackSha256: SHA_FALLBACK,
        },
      }),
    );

    expect(res).toMatchObject({
      outcome: "authorized",
      dispatchMode: "fresh_fallback",
    });
    const [row] = await db
      .select()
      .from(nodeAttempts)
      .where(eq(nodeAttempts.id, fx.attemptId));
    expect(row.outputRepair?.rounds[0]).toMatchObject({
      sessionMode: "fresh_fallback",
      promptSha256: SHA_FALLBACK,
      promptBytes: Buffer.byteLength(fallbackText, "utf8"),
    });
  }, 60_000);
});
