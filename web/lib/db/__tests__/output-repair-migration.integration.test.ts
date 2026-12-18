import { randomBytes, randomUUID } from "node:crypto";

import pino from "pino";
import { describe, expect, it } from "vitest";

import {
  seedLocalHost,
  seedProjectRow,
  seedRun,
} from "@/test-support/execution-host-seed";
import { upgradeMainTestDb } from "@/test-support/migration-upgrade";
import {
  declareCurrentTestDatabaseWriter,
  startMainPostgresTestDbUpTo,
} from "@/test-support/pg-container";

const log = pino({
  name: "test-output-repair-migration",
  level: process.env.LOG_LEVEL ?? "info",
});

const PREDECESSOR_TAG = "0543_company_execution_host_grants";
const SHA_A = "a".repeat(64);
const SHA_B = "b".repeat(64);

function validOutputRepair(overrides: Record<string, unknown> = {}) {
  return {
    schemaVersion: 1,
    status: "pending",
    maxTurns: 2,
    usedTurns: 1,
    originalFailure: { codes: ["structured_missing"], summary: "missing block" },
    rounds: [
      {
        round: 1,
        promptOrdinal: 1,
        promptSha256: SHA_A,
        promptBytes: 120,
        sessionMode: "live_reuse",
        authorizedAt: "2026-12-18T20:00:00.000Z",
        deficiencies: [],
      },
    ],
    ...overrides,
  };
}

function validRepairResume(
  assignmentId: string,
  ordinal: number,
  overrides: Record<string, unknown> = {},
) {
  return {
    version: 1,
    kind: "output_repair",
    sourceCommandId: randomUUID(),
    sourceAssignmentId: assignmentId,
    assignmentId,
    promptOrdinal: ordinal,
    resumeSessionId: "acp-sess-1",
    round: 1,
    sourceIncarnationId: "inc-1",
    promptSha256: SHA_A,
    onSessionUnavailable: "fail",
    workspacePreserved: true,
    dispatchMode: "live_reuse",
    ...overrides,
  };
}

describe("IT-AOR-02 migration 0544 output repair and rework session constraints", () => {
  it("IT-AOR-02 preserves all 7 predecessor action_resume kinds and enforces 0544 CHECK boundaries", async () => {
    const db = await startMainPostgresTestDbUpTo(
      { databaseName: "output_repair_0544" },
      PREDECESSOR_TAG,
    );

    try {
      await declareCurrentTestDatabaseWriter(db);
      const projectId = (await seedProjectRow(db.db)).id;
      const { id: hostId } = await seedLocalHost(db.db);
      const runId = randomUUID();
      const assignmentId = randomUUID();

      await seedRun(db.db, { id: runId, projectId, runKind: "flow" });
      await db.pool.query(
        `INSERT INTO execution_assignments(id, run_id, execution_host_id, epoch, state, placement_reason)
         VALUES($1, $2, $3, 1, 'active', 'launch')`,
        [assignmentId, runId, hostId],
      );

      const baseIdentity = (ordinal: number) => ({
        version: 1,
        sourceCommandId: randomUUID(),
        sourceAssignmentId: assignmentId,
        assignmentId,
        promptOrdinal: ordinal,
        resumeSessionId: "acp-legacy",
      });

      const permSourceCmd = randomUUID();
      const permResult = {
        ...baseIdentity(0),
        sourceCommandId: permSourceCmd,
        kind: "permission_result",
        hitlRequestId: randomUUID(),
        sourceRequestId: "req-1",
        optionId: "allow",
        inputCommandId: randomUUID(),
        checkpointCommandId: randomUUID(),
        sourceIncarnationId: "inc-0",
      };

      const legacyResumes: Array<{
        nodeId: string;
        ordinal: number;
        resume: Record<string, unknown>;
        completion?: Record<string, unknown>;
      }> = [
        {
          nodeId: "leg-clar",
          ordinal: 1,
          resume: {
            ...baseIdentity(1),
            kind: "clarification",
            questionId: randomUUID(),
            sourceIncarnationId: "inc-0",
            answer: null,
          },
        },
        {
          nodeId: "leg-nq",
          ordinal: 1,
          resume: {
            ...baseIdentity(1),
            kind: "node_question",
            questionId: randomUUID(),
            checkpointCommandId: randomUUID(),
            sourceIncarnationId: "inc-0",
          },
        },
        {
          nodeId: "leg-int",
          ordinal: 1,
          resume: { ...baseIdentity(1), kind: "interrupt", cause: "operator" },
        },
        {
          nodeId: "leg-orch",
          ordinal: 1,
          resume: { ...baseIdentity(1), kind: "orchestrator" },
        },
        {
          nodeId: "leg-perm",
          ordinal: 0,
          resume: {
            ...baseIdentity(0),
            kind: "permission",
            hitlRequestId: randomUUID(),
            sourceRequestId: "req-1",
            optionId: "allow",
          },
        },
        {
          nodeId: "leg-pcont",
          ordinal: 1,
          resume: {
            ...baseIdentity(1),
            kind: "permission_continue",
            hitlRequestId: randomUUID(),
            sourceRequestId: "req-1",
            optionId: "allow",
            inputCommandId: randomUUID(),
            checkpointCommandId: randomUUID(),
            sourceIncarnationId: "inc-0",
          },
        },
        {
          nodeId: "leg-pres",
          ordinal: 0,
          resume: permResult,
          completion: {
            version: 1,
            promptOrdinal: 0,
            commandId: permSourceCmd,
            result: { ok: true },
            originalOutput: { kind: "absent" },
          },
        },
      ];

      for (const entry of legacyResumes) {
        const suspendClarificationGuard = entry.resume.kind === "clarification";

        if (suspendClarificationGuard) {
          // Cross-table specialist-question provenance is outside this CHECK-constraint
          // test; keep node_attempts_action_resume_check enforced on insert.
          await db.pool.query(
            `ALTER TABLE node_attempts DISABLE TRIGGER specialist_flow_question_resume_guard`,
          );
        }
        try {
          await db.pool.query(
            `INSERT INTO node_attempts(id, run_id, node_id, node_type, status, execution_assignment_id, action_prompt_ordinal, action_resume, action_completion)
             VALUES($1, $2, $3, 'ai_coding', 'Running', $4, $5, $6::jsonb, $7::jsonb)`,
            [
              randomUUID(),
              runId,
              entry.nodeId,
              assignmentId,
              entry.ordinal,
              JSON.stringify(entry.resume),
              entry.completion ? JSON.stringify(entry.completion) : null,
            ],
          );
        } finally {
          if (suspendClarificationGuard) {
            await db.pool.query(
              `ALTER TABLE node_attempts ENABLE TRIGGER specialist_flow_question_resume_guard`,
            );
          }
        }
      }

      const hitlId = randomUUID();

      await db.pool.query(
        `INSERT INTO hitl_requests(id, run_id, step_id, kind, prompt)
         VALUES($1, $2, 'review', 'human', 'Approve?')`,
        [hitlId, runId],
      );

      log.debug({ legacyCount: legacyResumes.length }, "applying migration 0544");
      await upgradeMainTestDb(db, PREDECESSOR_TAG);

      const preserved = await db.pool.query<{
        output_repair: unknown;
        output_repair_snapshot: unknown;
      }>(`SELECT output_repair, output_repair_snapshot FROM node_attempts WHERE run_id = $1`, [
        runId,
      ]);

      expect(preserved.rowCount).toBe(7);
      expect(
        preserved.rows.every(
          (r) => r.output_repair === null && r.output_repair_snapshot === null,
        ),
      ).toBe(true);

      // Valid output_repair, snapshot, resume (incl. fresh_fallback & maxTurns=0), and session_policy.
      const attemptId = randomUUID();

      await db.pool.query(
        `INSERT INTO node_attempts(id, run_id, node_id, node_type, status, execution_assignment_id, action_prompt_ordinal, action_resume, output_repair, output_repair_snapshot)
         VALUES($1, $2, 'impl', 'ai_coding', 'Running', $3, 1, $4::jsonb, $5::jsonb, $6::jsonb)`,
        [
          attemptId,
          runId,
          assignmentId,
          JSON.stringify(validRepairResume(assignmentId, 1)),
          JSON.stringify(validOutputRepair()),
          JSON.stringify({
            schemaVersion: 1,
            validStructuredOutput: null,
            workspaceFileBaseline: {},
            pendingPrompt: null,
            pendingVerification: null,
          }),
        ],
      );

      await db.pool.query(
        `UPDATE node_attempts SET action_resume = $1::jsonb WHERE id = $2`,
        [
          JSON.stringify(
            validRepairResume(assignmentId, 1, {
              onSessionUnavailable: "new_session",
              dispatchMode: "fresh_fallback",
              fallbackPromptSha256: SHA_B,
            }),
          ),
          attemptId,
        ],
      );

      await db.pool.query(
        `UPDATE node_attempts SET output_repair = $1::jsonb WHERE id = $2`,
        [
          JSON.stringify(
            validOutputRepair({
              status: "non_recoverable",
              maxTurns: 0,
              usedTurns: 0,
              rounds: [],
            }),
          ),
          attemptId,
        ],
      );

      await db.pool.query(
        `UPDATE hitl_requests SET session_policy = 'resume' WHERE id = $1`,
        [hitlId],
      );
      await db.pool.query(
        `UPDATE hitl_requests SET session_policy = 'new_session' WHERE id = $1`,
        [hitlId],
      );

      const expectReject = async (label: string, query: string, params: unknown[]) => {
        await expect(
          db.pool.query(query, params),
          `expected CHECK rejection for ${label}`,
        ).rejects.toMatchObject({ code: "23514" });
      };

      // action_resume rejections
      await expectReject(
        "round=0",
        `UPDATE node_attempts SET action_resume = $1::jsonb WHERE id = $2`,
        [JSON.stringify(validRepairResume(assignmentId, 1, { round: 0 })), attemptId],
      );
      await expectReject(
        "round=6",
        `UPDATE node_attempts SET action_resume = $1::jsonb WHERE id = $2`,
        [JSON.stringify(validRepairResume(assignmentId, 1, { round: 6 })), attemptId],
      );
      await expectReject(
        "ordinal=0",
        `UPDATE node_attempts SET action_prompt_ordinal = 0, action_resume = $1::jsonb WHERE id = $2`,
        [JSON.stringify(validRepairResume(assignmentId, 0)), attemptId],
      );
      await expectReject(
        "fresh_fallback without fallbackPromptSha256",
        `UPDATE node_attempts SET action_resume = $1::jsonb WHERE id = $2`,
        [
          JSON.stringify(
            validRepairResume(assignmentId, 1, {
              onSessionUnavailable: "new_session",
              dispatchMode: "fresh_fallback",
            }),
          ),
          attemptId,
        ],
      );
      await expectReject(
        "fresh_fallback when onSessionUnavailable=fail",
        `UPDATE node_attempts SET action_resume = $1::jsonb WHERE id = $2`,
        [
          JSON.stringify(
            validRepairResume(assignmentId, 1, {
              onSessionUnavailable: "fail",
              dispatchMode: "fresh_fallback",
              fallbackPromptSha256: SHA_B,
            }),
          ),
          attemptId,
        ],
      );

      // output_repair rejections
      await expectReject(
        "usedTurns > maxTurns",
        `UPDATE node_attempts SET output_repair = $1::jsonb WHERE id = $2`,
        [
          JSON.stringify(validOutputRepair({ maxTurns: 1, usedTurns: 2, rounds: [{}, {}] })),
          attemptId,
        ],
      );
      await expectReject(
        "rounds length mismatch",
        `UPDATE node_attempts SET output_repair = $1::jsonb WHERE id = $2`,
        [JSON.stringify(validOutputRepair({ usedTurns: 1, rounds: [] })), attemptId],
      );
      await expectReject(
        "output_repair pg_column_size > 65536",
        `UPDATE node_attempts SET output_repair = $1::jsonb WHERE id = $2`,
        [
          JSON.stringify(
            validOutputRepair({
              // High-entropy base64 exceeds 65536 bytes even after TOAST compression.
              originalFailure: {
                blob: randomBytes(72_000).toString("base64"),
              },
            }),
          ),
          attemptId,
        ],
      );

      // output_repair_snapshot rejection
      await expectReject(
        "unknown snapshot key",
        `UPDATE node_attempts SET output_repair_snapshot = $1::jsonb WHERE id = $2`,
        [
          JSON.stringify({ schemaVersion: 1, unexpectedKey: true }),
          attemptId,
        ],
      );

      // hitl_requests.session_policy rejection
      await expectReject(
        "invalid session_policy",
        `UPDATE hitl_requests SET session_policy = 'fresh' WHERE id = $1`,
        [hitlId],
      );
    } finally {
      await db.stop();
    }
  }, 120_000);
});
