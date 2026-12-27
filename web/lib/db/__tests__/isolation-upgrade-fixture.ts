import type {
  NodeAttemptOutputRepair,
  NodeAttemptOutputRepairSnapshot,
} from "@/lib/flows/graph/output-repair";
import type { StartedPostgresTestDb } from "@/test-support/pg-container";

import { createHash, randomUUID } from "node:crypto";

import { expect } from "vitest";

import { readRunIsolationProjection } from "@/lib/execution-isolation/run-projection";
import { bindExternalOperation } from "@/lib/tokens/external-operation";
import {
  externalRequestDigest,
  operationIdentity,
  qualifiedNativeKey,
} from "@/lib/tokens/external-operation-key";
import { seedLocalHost, seedRun } from "@/test-support/execution-host-seed";
import { createTestPool } from "@/test-support/pg-container";

/** Populate the last pre-isolation schema, retaining independent Scratch and Flow owners. */
export async function seedInFlightIsolationUpgrade(
  database: StartedPostgresTestDb,
  project: { id: string; slug: string },
  scratchRunId: string,
): Promise<() => Promise<void>> {
  const { db, pool } = database;
  const operationId = randomUUID();
  const tokenId = randomUUID();
  const tuple = {
    kind: "externalScratchStart",
    version: 1,
    destination: `/api/v1/ext/projects/${project.slug}/scratch-runs`,
    key: randomUUID(),
  };
  const key = operationIdentity(tokenId, tuple);
  const requestDigest = externalRequestDigest({ draftId: randomUUID() });

  await pool.query(
    `INSERT INTO external_operations(id, integration_scope_key, operation_kind, operation_version,
      destination_key, idempotency_key, request_digest, project_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
    [
      operationId,
      key.integrationScopeKey,
      key.operationKind,
      key.operationVersion,
      key.destinationKey,
      key.idempotencyKey,
      requestDigest,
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

  const run = await seedRun(db, { projectId: project.id, runKind: "flow" });
  const host = await seedLocalHost(db);
  const assignment = randomUUID();
  const session = randomUUID();
  const attempt = randomUUID();
  const gate = randomUUID();
  const now = new Date().toISOString();
  const deltaText = "private corrective input " + randomUUID();
  const promptSha256 = createHash("sha256").update(deltaText).digest("hex");
  const resume = {
    version: 1,
    kind: "output_repair",
    sourceCommandId: randomUUID(),
    sourceAssignmentId: assignment,
    assignmentId: assignment,
    promptOrdinal: 1,
    resumeSessionId: session,
    round: 1,
    sourceIncarnationId: randomUUID(),
    promptSha256,
    onSessionUnavailable: "fail",
    workspacePreserved: true,
    dispatchMode: "live_reuse",
  };
  const repair: NodeAttemptOutputRepair = {
    schemaVersion: 1,
    status: "running",
    maxTurns: 2,
    usedTurns: 1,
    originalFailure: {
      recordedAt: now,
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
        authorizedAt: now,
        dispatchedAt: now,
        deficiencies: [],
      },
    ],
  };
  const snapshot: NodeAttemptOutputRepairSnapshot = {
    schemaVersion: 1,
    pendingPrompt: { round: 1, deltaText, deltaSha256: promptSha256 },
    pendingVerification: {
      commandId: randomUUID(),
      mode: "verify",
      promptOrdinal: 1,
      requestDigest: createHash("sha256").update(attempt).digest("hex"),
      startedAt: now,
    },
  };

  await pool.query(
    `INSERT INTO execution_assignments(id,run_id,execution_host_id,epoch,state,placement_reason)
     VALUES ($1,$2,$3,1,'active','launch')`,
    [assignment, run, host.id],
  );
  await pool.query(
    "INSERT INTO run_sessions(id,run_id,session_name,host_session_id) VALUES ($1,$2,'default',$3)",
    [randomUUID(), run, session],
  );
  await pool.query(
    `INSERT INTO node_attempts(id,run_id,node_id,node_type,status,execution_assignment_id,
      action_prompt_ordinal,action_resume,output_repair,output_repair_snapshot)
     VALUES ($1,$2,'impl','ai_coding','Running',$3,1,$4,$5,$6)`,
    [attempt, run, assignment, resume, repair, snapshot],
  );
  await pool.query(
    `INSERT INTO hitl_requests(id,run_id,step_id,kind,prompt,session_policy)
     VALUES ($1,$2,'review','human','Approve?','new_session')`,
    [gate, run],
  );

  return async () => {
    const reader = createTestPool({
      connectionString: database.databaseUrl,
      max: 1,
    });

    try {
      const operations = await reader.query(
        `SELECT o.id, o.request_digest, o.native_receipt_id, o.http_status, o.projection,
          r.isolation_capture_version FROM external_operations o JOIN runs r ON r.id=o.native_receipt_id
         WHERE o.integration_scope_key=$1 AND o.operation_kind=$2 AND o.operation_version=$3
           AND o.destination_key=$4 AND o.idempotency_key=$5 AND o.status='succeeded'`,
        [
          key.integrationScopeKey,
          key.operationKind,
          key.operationVersion,
          key.destinationKey,
          key.idempotencyKey,
        ],
      );

      expect(operations.rows).toEqual([
        {
          id: operationId,
          request_digest: requestDigest,
          native_receipt_id: scratchRunId,
          http_status: 202,
          projection: { status: "accepted" },
          isolation_capture_version: null,
        },
      ]);
      const retained = await reader.query(
        `SELECT n.execution_assignment_id, n.action_resume, n.output_repair,
          n.output_repair_snapshot, h.session_policy, r.isolation_capture_version
         FROM node_attempts n JOIN hitl_requests h USING (run_id) JOIN runs r ON r.id=n.run_id
         WHERE n.id=$1 AND h.id=$2 AND n.run_id=$3`,
        [attempt, gate, run],
      );

      expect(retained.rows).toEqual([
        {
          execution_assignment_id: assignment,
          action_resume: resume,
          output_repair: repair,
          output_repair_snapshot: snapshot,
          session_policy: "new_session",
          isolation_capture_version: null,
        },
      ]);
      const projection = await readRunIsolationProjection(db, run);

      expect(projection.slots).toMatchObject([
        { class: "legacy", status: "unverified", retirement: "unknown" },
      ]);
      for (const value of [
        deltaText,
        promptSha256,
        session,
        snapshot.pendingVerification!.commandId,
      ]) {
        expect(JSON.stringify(projection)).not.toContain(value);
      }
    } finally {
      await reader.end();
    }
  };
}
