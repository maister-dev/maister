import type { StartedPostgresTestDb } from "./pg-container";
import type { ConversationFixture } from "./project-agent-conversation";
import type { Db } from "@/lib/execution-host/db";

import { randomUUID } from "node:crypto";

import { eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { expect } from "vitest";

import {
  testPlatformRunnerRow,
  testRunnerSnapshot,
} from "@/lib/__tests__/runner-fixtures";
import {
  runnerExecutorInput,
  runnerSupervisorInput,
} from "@/lib/acp-runners/spawn-intent";
import { resolveConversationIsolation } from "@/lib/execution-isolation/standalone-agent-admission";
import * as schema from "@/lib/db/schema";
import {
  mintAssignment,
  releaseAssignmentForRun,
  setAssignmentWorkspace,
} from "@/lib/execution-host/assignments";
import { markFenced } from "@/lib/execution-host/commands";
import {
  readCreateIntent,
  storeCreateIntent,
} from "@/lib/execution-host/create-intent-contract";
import { retireUnsentTerminalSessionIsolation } from "@/lib/execution-host/isolation-retirement";
import { redactPayload } from "@/lib/execution-host/redact";
import { retireEligibleCommands } from "@/lib/execution-host/retirement";
import { persistSessionIsolation } from "@/lib/execution-host/session-isolation";
import {
  asAssignmentId,
  asCommandId,
  asExecutionWorkspaceId,
} from "@/lib/execution-host/types";

import { workspaceEvidenceDigest } from "../../runtime/workspace-prepare";
import { conversationEnforcementProfile } from "../../runtime/conversation-session";
import {
  isolationCapabilityDigest,
  parseIsolationCapability,
} from "../../runtime/execution-isolation";

import {
  commitConversationWrite,
  writePair,
} from "./project-agent-conversation";
import { seedLocalHost } from "./execution-host-seed";

async function protectedHost(database: StartedPostgresTestDb) {
  const bootId = randomUUID();
  const storeId = randomUUID();
  const { id, hostKey } = await seedLocalHost(database.db, { bootId });
  const isolation = parseIsolationCapability({
    version: 1,
    hostKey,
    storeId,
    bootId,
    build: "fixture",
    os: "linux",
    osVersion: "6",
    arch: "x64",
    driver: "linux_bwrap",
    driverVersion: "1",
    profiles: [
      {
        workloadClass: "acp_session",
        workspace: "none",
        network: "allowlist",
        hardLimits: [],
      },
    ],
  });

  await database.db
    .update(schema.executionHosts)
    .set({
      capabilities: {
        isolation,
        capabilityEvidence: {
          evidenceVersion: 1,
          sourceMode: "direct",
          storeId,
          bootId,
          observedAt: new Date().toISOString(),
        },
      },
    })
    .where(eq(schema.executionHosts.id, id));

  return {
    id,
    hostKey,
    storeId,
    bootId,
    capabilityDigest: isolationCapabilityDigest(isolation),
  };
}

type Host = Awaited<ReturnType<typeof protectedHost>>;

async function prepareWorkspace(
  tx: Db,
  fixture: ConversationFixture,
  host: Host,
) {
  const { runId, projectId } = fixture;
  const assignment = await mintAssignment(tx, {
    runId,
    hostId: host.id,
    reason: "launch",
  });
  const workspaceId = randomUUID();
  const handle = asExecutionWorkspaceId(
    `ws_${workspaceId.replaceAll("-", "")}`,
  );
  const inputDigest = workspaceEvidenceDigest({
    mode: "emptyDirectory",
    runId,
  });
  const owner = {
    runId,
    executionHostId: host.id,
    executionAssignmentId: assignment.id,
    assignmentEpoch: assignment.epoch,
    maxAttempts: 3,
  };
  const receipt = {
    ...owner,
    state: "succeeded",
    attempts: 1,
    completedAt: new Date(),
  } as const;

  await tx.insert(schema.workspaces).values({
    id: workspaceId,
    runId,
    projectId,
    branch: "conversation",
    executionHostId: host.id,
    ownershipKind: "host_owned",
    preparationAssignmentId: assignment.id,
    workspaceGeneration: 1,
    workspaceInputDigest: inputDigest,
  });
  await tx.insert(schema.executionCommands).values({
    ...receipt,
    id: randomUUID(),
    kind: "workspace.prepare",
    targetSessionId: workspaceId,
    payload: { mode: "emptyDirectory", inputDigest },
    result: { workspace: { mode: "emptyDirectory", generation: 1, handle } },
  });
  await setAssignmentWorkspace(tx, assignment.id, handle);
  await tx
    .update(schema.workspaces)
    .set({ executionWorkspaceId: handle })
    .where(eq(schema.workspaces.id, workspaceId));
  await tx.insert(schema.executionCommands).values({
    ...receipt,
    id: randomUUID(),
    kind: "workspace.materialize",
    targetSessionId: handle,
    payload: { generation: 1, manifestDigest: inputDigest, objects: [] },
    result: { generation: 1, inputGeneration: 1, manifestDigest: inputDigest },
  });
  await tx
    .update(schema.workspaces)
    .set({ workspaceMaterializationGeneration: 1 })
    .where(eq(schema.workspaces.id, workspaceId));

  return { owner, handle };
}

async function reserveCreate(db: Db, fixture: ConversationFixture, host: Host) {
  const { runId, conversationId, capture, runner } = fixture;
  const [decision] = capture.slots;
  const commandId = asCommandId(randomUUID());

  return db.transaction(async (tx) => {
    const { owner, handle } = await prepareWorkspace(tx, fixture, host);
    const createdAt = new Date();
    const fence = {
      hostKey: host.hostKey,
      runId,
      assignmentId: asAssignmentId(owner.executionAssignmentId),
      assignmentEpoch: owner.assignmentEpoch,
    };
    const envelope = {
      command: {
        id: commandId,
        kind: "session.create",
        issuedAt: createdAt.toISOString(),
      },
      fence,
      payload: {
        purpose: "project_agent_conversation",
        agentKind: "code_delivery",
        reapOnEndTurn: true,
        stepId: "agent",
        sessionName: "default",
        executionWorkspaceId: handle,
        executor: runnerExecutorInput(runner),
        runner: runnerSupervisorInput({ snapshot: runner }),
        enforcementProfile: conversationEnforcementProfile(),
        isolationIntent: {
          version: 1,
          policy: decision.policy,
          policyDigest: decision.policyDigest,
          authorityDigest: decision.sourceRevisions.authorityDigest,
          expiresAt: new Date(createdAt.getTime() + 60_000).toISOString(),
          owner: {
            kind: "acp_session",
            runId,
            commandId,
            assignmentId: fence.assignmentId,
            assignmentEpoch: fence.assignmentEpoch,
            slot: "default",
          },
          target: {
            hostKey: host.hostKey,
            bootId: host.bootId,
            storeId: host.storeId,
            capabilityDigest: host.capabilityDigest,
            workspace: { id: handle, generation: 1 },
          },
        },
      },
    } as const;
    const createIntent = storeCreateIntent({
      owner: {
        variant: "project_agent_conversation",
        conversationId,
        turnRunId: runId,
        promptOrdinal: 0,
      },
      generation: 0,
      supersedesCommandId: null,
      sessionFallback: false,
      envelope,
    });

    await tx
      .update(schema.runs)
      .set({ status: "Running" })
      .where(eq(schema.runs.id, runId));
    await tx.execute(sql`UPDATE project_agent_conversation_turns SET disposition='running',
      exec_deadline_at=now()+interval '5 minutes' WHERE run_id=${runId}`);
    const [command] = await tx
      .insert(schema.executionCommands)
      .values({
        ...owner,
        id: commandId,
        kind: "session.create",
        createdAt,
        createIntent,
        payload: redactPayload("session.create", envelope.payload),
      })
      .returning();
    const { intent } = readCreateIntent(command, host.hostKey);
    expect(intent).toMatchObject({
      owner: { variant: "project_agent_conversation", conversationId, turnRunId: runId },
      operationKey: `project-agent-conversation-create:${runId}:0`,
    });
    const foreign = randomUUID();
    for (const replacement of [
      { ...intent, operationKey: `agent-create:${runId}:0` },
      {
        ...intent,
        owner: { ...intent.owner, turnRunId: foreign },
        operationKey: `project-agent-conversation-create:${foreign}:0`,
      },
    ]) {
      expect(() =>
        readCreateIntent({ ...command, createIntent: replacement }, host.hostKey),
      ).toThrow(
        expect.objectContaining({
          code: "CONFLICT",
          details: expect.objectContaining({ reason: "command_invariant_conflict" }),
        }),
      );
    }
    const bindingId = await persistSessionIsolation(tx, command);

    if (!bindingId) throw new Error("Missing protected session reservation");

    return { commandId, bindingId, owner, handle };
  });
}

type Reservation = Awaited<ReturnType<typeof reserveCreate>>;

/** Exercise the native no-start proof. No create was sent and no incarnation exists. */
async function fenceAndRelease(
  db: Db,
  reservation: Reservation,
  host: Host,
): Promise<Date> {
  const {
    commandId,
    owner: { runId },
  } = reservation;

  return db.transaction(async (tx) => {
    const { row } = await markFenced(
      tx,
      commandId,
      0,
      {
        code: "CONFLICT",
        message: "Fenced before transport",
        details: { reason: "assignment_fenced", transport: "not_sent" },
      },
      { transportState: "not_sent" },
    );

    if (!row?.completedAt) throw new Error("The private create was not fenced");
    await retireUnsentTerminalSessionIsolation(tx, row, host.hostKey);
    await releaseAssignmentForRun(tx, runId, "cancelled");
    await tx
      .update(schema.runs)
      .set({ status: "Abandoned", endedAt: new Date() })
      .where(eq(schema.runs.id, runId));
    await tx.execute(sql`UPDATE project_agent_conversation_turns SET disposition='cancelled',
      settled_at=now() WHERE run_id=${runId}`);

    return row.completedAt;
  });
}

/** The addressed disposal trigger verifies this receipt pair before accepting removed_at. */
async function disposeWorkspace(
  db: Db,
  { owner, handle }: Reservation,
): Promise<void> {
  const { runId } = owner;
  const claimId = randomUUID();
  const preserve = {
    generation: 1,
    claimId,
    fence: 1,
    quiescenceId: randomUUID(),
    disposition: "empty_verified",
  };
  const dispositionId = randomUUID();
  const preserved = { ...preserve, dispositionId, handle, empty: true };
  const release = {
    ...preserve,
    dispositionId,
    proof: workspaceEvidenceDigest(preserved),
  };
  const receipt = {
    ...owner,
    targetSessionId: handle,
    state: "succeeded",
    attempts: 1,
    completedAt: new Date(),
  } as const;

  await db.transaction(async (tx) => {
    await tx.execute(sql`UPDATE workspaces SET lifecycle_operation_state='claiming',
      lifecycle_operation_attempt_id=${claimId}, lifecycle_operation_name='retention_gc',
      lifecycle_operation_expected_run_status='Abandoned', lifecycle_operation_claimed_at=now(),
      lifecycle_operation_lease_expires_at=now()+interval '1 minute' WHERE run_id=${runId}`);
    await tx.insert(schema.executionCommands).values({
      ...receipt,
      id: dispositionId,
      kind: "workspace.preserve",
      payload: preserve,
      result: { ...preserved, proof: release.proof },
    });
    await tx.insert(schema.executionCommands).values({
      ...receipt,
      id: randomUUID(),
      kind: "workspace.release",
      payload: release,
      result: {
        ...release,
        handle,
        removed: true,
        gitRegistration: "never_registered",
      },
    });
    await tx.execute(sql`UPDATE workspaces SET removed_at=now(),removal_kind='retention_gc',
      preservation_outcome='not_needed',lifecycle_operation_state='none',
      lifecycle_operation_attempt_id=NULL,lifecycle_operation_name=NULL,
      lifecycle_operation_expected_run_status=NULL,lifecycle_operation_claimed_at=NULL,
      lifecycle_operation_lease_expires_at=NULL WHERE run_id=${runId}`);
    await tx.execute(
      sql`UPDATE project_agent_conversation_turns SET released_at=now() WHERE run_id=${runId}`,
    );
  });
}

async function verifyCompaction(
  database: StartedPostgresTestDb,
  db: Db,
  reservation: Reservation,
  now: Date,
): Promise<void> {
  const { commandId, bindingId } = reservation;
  const { pool } = database;
  const partial = `UPDATE execution_commands SET retired_at=completed_at+interval '7 days',
    updated_at=completed_at+interval '7 days',create_intent=NULL,last_error=NULL,payload='{}'
    WHERE id=$1`;

  await expect(
    commitConversationWrite(database, (client) =>
      client.query(partial, [commandId]),
    ),
  ).rejects.toMatchObject({
    code: "23514",
    constraint: "isolation_binding_retirement_required",
  });
  await expect(
    commitConversationWrite(database, async (client) => {
      await client.query(partial, [commandId]);
      await client.query(
        `UPDATE execution_isolation_bindings SET isolation_intent=NULL,
      compacted_at=now() WHERE id=$1`,
        [bindingId],
      );
    }),
  ).rejects.toMatchObject({
    code: "23514",
    constraint: "isolation_binding_immutable",
  });

  await retireEligibleCommands({ db, now });
  const { rows } = await pool.query(
    `
    SELECT c.retired_at, c.create_intent, b.compacted_at, b.isolation_intent, b.retirement_kind
    FROM execution_commands c JOIN execution_isolation_bindings b ON b.command_id=c.id
    WHERE c.id=$1 AND b.id=$2`,
    [commandId, bindingId],
  );

  expect(rows).toEqual([
    {
      retired_at: now,
      create_intent: null,
      compacted_at: now,
      isolation_intent: null,
      retirement_kind: "no_start",
    },
  ]);
}

/** Leave the caller's control pair intact and purge two independently bound sibling turns. */
export async function verifyConversationRetirement(
  database: StartedPostgresTestDb,
  fixture: ConversationFixture,
): Promise<void> {
  const db = drizzle(database.pool, { schema });
  const host = await protectedHost(database);
  const runner = testRunnerSnapshot(randomUUID(), "claude");

  await db
    .insert(schema.platformAcpRunners)
    .values(testPlatformRunnerRow(runner.id, "claude"));
  const egress = { network: "allowlist", destinationIds: ["anthropic-api"] };

  await database.pool.query(
    "UPDATE platform_runtime_settings SET isolation_policy=$1,isolation_revision=isolation_revision+1 WHERE id='singleton'",
    [egress],
  );
  await database.pool.query(
    "UPDATE projects SET isolation_policy=$1,isolation_revision=isolation_revision+1 WHERE id=$2",
    [egress, fixture.projectId],
  );
  const slot = await resolveConversationIsolation(
    db,
    fixture.projectId,
    runner,
    fixture.snapshot.definitionSha256,
  );
  const run = "DELETE FROM runs WHERE id=$1";
  const turn = "DELETE FROM project_agent_conversation_turns WHERE run_id=$1";

  for (const order of [
    [run, turn],
    [turn, run],
  ]) {
    const pair = {
      ...fixture,
      runner,
      capture: { slots: [slot], workspace: null },
      runId: randomUUID(),
      conversationId: randomUUID(),
      sessionId: randomUUID(),
    };
    const { runId } = pair;
    const purge = () =>
      commitConversationWrite(database, async (client) => {
        for (const statement of order) {
          expect((await client.query(statement, [runId])).rowCount).toBe(1);
        }
        await client.query(
          "DELETE FROM project_agent_conversations WHERE id=$1",
          [pair.conversationId],
        );
      });

    await commitConversationWrite(database, (client) =>
      writePair(client, pair),
    );
    const reservation = await reserveCreate(db, pair, host);

    const completedAt = await fenceAndRelease(db, reservation, host);
    const eligibleAt = new Date(
      completedAt.getTime() + 7 * 24 * 60 * 60 * 1000,
    );

    await disposeWorkspace(db, reservation);
    // Model separately retained lifecycle receipts only after verified disposal.
    const lifecycle = await database.pool.query(
      `UPDATE execution_commands c
      SET retired_at=completed_at+interval '8 days'
      WHERE c.run_id=$1 AND c.state='succeeded'
        AND c.kind IN ('workspace.prepare','workspace.materialize','workspace.preserve','workspace.release')
        AND EXISTS (SELECT 1 FROM workspaces w WHERE w.run_id=c.run_id AND w.removed_at IS NOT NULL)`,
      [runId],
    );

    expect(lifecycle.rowCount).toBe(4);
    const early = await retireEligibleCommands({
      db,
      now: new Date(eligibleAt.getTime() - 1),
    });

    expect(early).toMatchObject({ failed: 0, reasons: { replay_grace: 1 } });
    await expect(purge()).rejects.toMatchObject({
      code: "23514",
      constraint: "execution_commands_protected_evidence",
    });
    await verifyCompaction(database, db, reservation, eligibleAt);
    await purge();
    const { rows } = await database.pool.query(
      `SELECT r.id FROM runs r
       JOIN project_agent_conversation_turns t ON t.run_id=r.id WHERE r.id IN ($1,$2)
       UNION ALL SELECT id FROM run_sessions WHERE run_id=$2
       UNION ALL SELECT id FROM execution_commands WHERE run_id=$2
       UNION ALL SELECT id::text FROM execution_isolation_bindings WHERE run_id=$2`,
      [fixture.runId, runId],
    );

    expect(rows).toEqual([{ id: fixture.runId }]);
  }
}
