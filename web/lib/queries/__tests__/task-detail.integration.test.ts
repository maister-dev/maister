import { randomUUID } from "node:crypto";

import { type NodePgDatabase } from "drizzle-orm/node-postgres";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import * as schemaModule from "@/lib/db/schema";
import { CANONICAL_PROJECTION_CONSUMERS } from "@/lib/execution-host/events/projection-consumers";
import {
  AGENT_TASK_CONTRACT_SHA256,
  buildAgentTaskContract,
} from "@/lib/run-results/agent-task-schema";
import { reconcileRunCostRollups } from "@/lib/runs/cost-rollups";
import { insertAssignedTask } from "@/test-support/assigned-task";
import { insertDirectPrimaryAgentRun } from "@/test-support/primary-task-launch";
import {
  startMainPostgresTestDb,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";

// ADR-119 / T4.3 — the runs-history table renders at most the 10 NEWEST runs,
// while the count chip + token aggregates reflect the TRUE total over ALL runs.
// Real Postgres so the SQL-aggregate split (totals over all, rows limited to 10)
// is exercised end to end.

const schema = schemaModule as unknown as Record<string, any>;

let testDatabase: StartedPostgresTestDb;
let db: NodePgDatabase;

vi.mock("@/lib/db/client", () => ({ getDb: () => db, db: () => db }));

let getTaskDetail: typeof import("@/lib/queries/task-detail").getTaskDetail;

const RUN_COUNT = 12;
const PER_RUN = {
  input: 100,
  output: 10,
  cacheRead: 1,
  cacheCreation: 1,
};

beforeAll(async () => {
  testDatabase = await startMainPostgresTestDb({
    databaseName: "task_detail_cap_test",
  });

  db = testDatabase.db;

  await db.insert(schema.users).values({
    id: "u-1",
    email: "u1@test.com",
    role: "member",
    accountStatus: "active",
    passwordHash: "x",
  });
  await db.insert(schema.projects).values({
    id: "proj-cap",
    slug: "proj-cap",
    name: "Cap",
    taskKey: "CAP",
    repoPath: "/repos/proj-cap",
    mainBranch: "main",
    maisterYamlPath: "/repos/proj-cap/maister.yaml",
  });
  await db.insert(schema.projectMembers).values({
    id: "pm-1",
    projectId: "proj-cap",
    userId: "u-1",
    role: "member",
  });
  await db.insert(schema.tasks).values({
    id: "task-cap",
    projectId: "proj-cap",
    number: 42,
    title: "cap task",
    prompt: "do it",
  });

  const base = Date.parse("2026-06-01T00:00:00Z");

  for (let i = 0; i < RUN_COUNT; i += 1) {
    const runId = `run-${String(i).padStart(2, "0")}`;

    await db.insert(schema.runs).values({
      id: runId,
      runKind: "flow",
      projectId: "proj-cap",
      taskId: "task-cap",
      flowVersion: "v1.0.0",
      status: "Done",
      startedAt: new Date(base + i * 60_000),
      endedAt: new Date(base + i * 60_000 + 30_000),
    });
    await db.insert(schema.executionEvents).values({
      id: randomUUID(),
      source: "manager",
      sourceKey: `task-detail:${runId}:0`,
      runId,
      eventType: "usage.recorded",
      payloadSchema: "maister.usage.recorded.v1",
      payload: {
        sessionName: "default",
        model: "claude-sonnet-4-6",
        inputTokens: PER_RUN.input,
        outputTokens: PER_RUN.output,
        cacheReadInputTokens: PER_RUN.cacheRead,
        cacheCreationInputTokens: PER_RUN.cacheCreation,
        resumed: false,
      },
      occurredAt: new Date(base + i * 60_000 + 29_000),
      receivedAt: new Date(base + i * 60_000 + 29_000),
      runSequence: BigInt(0),
      ingestDisposition: "accepted",
    });
  }

  await db.insert(schema.hitlRequests).values({
    id: "hitl-cap-1",
    runId: "run-11",
    stepId: "agent",
    kind: "agent_question",
    taskId: "task-cap",
    activationState: "active",
    reTriggerMode: "agent",
    schema: { schemaVersion: 1, fields: [] },
    prompt: "Which environment?",
  });
  await db.insert(schema.taskClarifications).values({
    id: "clarification-cap-1",
    taskId: "task-cap",
    seq: 1,
    sourceHitlRequestId: "hitl-cap-1",
    originRunId: "run-11",
    originAgentId: "core:triager",
    originKind: "agent_run",
    question: "Which environment?",
    questionSchema: { schemaVersion: 1, fields: [] },
    reTriggerMode: "agent",
    status: "answered",
    answer: { environment: "production" },
    answeredByUserId: "u-1",
    answeredAt: new Date("2026-07-13T10:00:00.000Z"),
  });

  ({ getTaskDetail } = await import("@/lib/queries/task-detail"));
}, 180_000);

afterAll(async () => {
  await testDatabase?.stop();
});

describe("getTaskDetail — runs-history cap + true totals (ADR-119, integration)", () => {
  it("returns the 10 newest run rows while totals reflect all runs", async () => {
    const read = async () => {
      const trace = vi.spyOn(Client.prototype, "query");

      try {
        const detail = await getTaskDetail("proj-cap", 42, "u-1");
        const statements = trace.mock.calls.map(
          ([command]: [string | { text: string }, ...unknown[]]) =>
            typeof command === "string" ? command : command.text,
        );
        const costs = statements.filter((query) =>
          /run_cost_rollups|execution_event_consumers/i.test(query),
        );

        return { detail, costs };
      } finally {
        trace.mockRestore();
      }
    };
    const cold = await read();
    const warm = await read();

    expect({ cold: cold.costs.length, warm: warm.costs.length }).toEqual({
      cold: 1,
      warm: 1,
    });
    expect(cold.costs.concat(warm.costs).join("\n")).not.toMatch(
      /\b(?:insert\s+into|update|delete\s+from|for\s+update)\b/i,
    );
    const detail = cold.detail;

    expect(warm.detail?.totals).toEqual(detail?.totals);

    expect(detail).not.toBeNull();
    if (!detail) return;

    // Display rows capped to the 10 NEWEST.
    expect(detail.runs).toHaveLength(10);
    // Newest first (i=11 has the largest startedAt).
    expect(detail.runs[0].id).toBe("run-11");
    expect(detail.runs[9].id).toBe("run-02");
    // The oldest two (run-00, run-01) are NOT in the display set.
    expect(detail.runs.map((r) => r.id)).not.toContain("run-00");
    expect(detail.runs.map((r) => r.id)).not.toContain("run-01");

    // Totals over ALL 12 runs (the chip keeps the true total).
    expect(detail.totals.runCount).toBe(RUN_COUNT);
    expect(detail.totals.inputTokens).toBe(PER_RUN.input * RUN_COUNT);
    expect(detail.totals.outputTokens).toBe(PER_RUN.output * RUN_COUNT);
    expect(detail.totals.cacheReadTokens).toBe(PER_RUN.cacheRead * RUN_COUNT);
    expect(detail.totals.cacheCreationTokens).toBe(
      PER_RUN.cacheCreation * RUN_COUNT,
    );
    expect(detail.totals.tokenTotal).toBe(
      (PER_RUN.input +
        PER_RUN.output +
        PER_RUN.cacheRead +
        PER_RUN.cacheCreation) *
        RUN_COUNT,
    );
    expect(detail.task.awaitingClarification).toBe(true);
    expect(detail.task.clarifications).toEqual([
      expect.objectContaining({
        id: "clarification-cap-1",
        seq: 1,
        question: "Which environment?",
        answer: { environment: "production" },
      }),
    ]);
  });
  it("reads a leased projection and its full tail while preserving legacy, zero and missing costs", async () => {
    const { pool } = testDatabase;
    const tasks = ["task-cost-scope", "task-cost-foreign"];

    await db.insert(schema.tasks).values(
      tasks.map((id, index) => ({
        id,
        projectId: "proj-cap",
        number: 43 + index,
        title: id,
        prompt: "cost",
      })),
    );
    const flowRuns = [
      "partial",
      "legacy",
      "replaced",
      "empty",
      "nocharge",
      "zero",
    ];

    await db.insert(schema.runs).values(
      [
        ...flowRuns.map((id) => ({ id, taskId: tasks[0], runKind: "flow" })),
        { id: "foreign-task", taskId: tasks[1], runKind: "flow" },
        { id: "foreign-kind", taskId: tasks[0], runKind: "scratch" },
      ].map((run) => ({
        ...run,
        projectId: "proj-cap",
        status: "Done",
        flowVersion: "v1",
      })),
    );
    await pool.query(`
      INSERT INTO run_cost_rollups (run_id, input_tokens, output_tokens, cache_read_tokens, cache_creation_tokens, source_cursor)
      VALUES ('legacy', 50, 4, 3, 2, 'legacy-source'),
             ('replaced', 90, 90, 90, 90, 'legacy-source'),
             ('zero', 0, 0, 0, 0, NULL), ('foreign-task', 900, 0, 0, 0, NULL),
             ('foreign-kind', 800, 0, 0, 0, NULL)
    `);
    await pool.query(`
      INSERT INTO execution_events (id, source, source_key, run_id, run_sequence, event_type, payload_schema,
                                    payload, occurred_at, received_at, ingest_disposition)
      SELECT gen_random_uuid()::text, 'manager', run_id, run_id, 0, 'usage.recorded', 'maister.usage.recorded.v1',
             payload::jsonb, now(), now(), 'accepted'
      FROM (VALUES
        ('partial', '{"inputTokens":10,"outputTokens":20,"cacheReadInputTokens":30,"cacheCreationInputTokens":40}'),
        ('legacy', '{"inputTokens":1e400,"outputTokens":1e-400}'),
        ('replaced', '{"inputTokens":1,"outputTokens":2,"cacheReadInputTokens":3,"cacheCreationInputTokens":4}'),
        ('nocharge', '{"inputTokens":"999","outputTokens":-13,"cacheReadInputTokens":0.75,"cacheCreationInputTokens":true}')
      ) AS initial(run_id, payload)
    `);
    await reconcileRunCostRollups("partial");
    await pool.query(`
      INSERT INTO execution_events (id, source, source_key, run_id, run_sequence, event_type, payload_schema,
                                    payload, occurred_at, received_at, ingest_disposition)
      SELECT gen_random_uuid()::text, 'manager', 'partial:' || n, 'partial', n, 'usage.recorded', 'maister.usage.recorded.v1',
             CASE WHEN n = 102 THEN
               '{"inputTokens":4.9999999999999999999,"outputTokens":6.9,"cacheReadInputTokens":8,"cacheCreationInputTokens":9,"resumed":true}'::jsonb
             ELSE '{"inputTokens":1}'::jsonb END, now(), now(), 'accepted'
      FROM generate_series(1, 102) n
    `);
    const consumer = CANONICAL_PROJECTION_CONSUMERS.cost;

    await pool.query(
      `UPDATE execution_event_consumers SET max_available_sequence = 102,
      claim_owner = 'live-worker', claim_expires_at = now() + interval '1 hour'
      WHERE run_id = 'partial' AND consumer_name = $1`,
      [consumer],
    );
    // Unrelated poison must not block the caller's task or its displayed Flow runs.
    await pool.query(
      `INSERT INTO execution_event_consumers (run_id, consumer_name, state)
      VALUES ('foreign-task', $1, 'poisoned'), ('foreign-kind', $1, 'poisoned')`,
      [consumer],
    );

    const detail = (await getTaskDetail("proj-cap", 43, "u-1"))!;
    const expected = {
      runCount: 6,
      inputTokens: 167,
      outputTokens: 32,
      cacheReadTokens: 44,
      cacheCreationTokens: 55,
      tokenTotal: 298,
    };

    expect(detail.totals).toEqual(expected);
    expect(
      Object.fromEntries(detail.runs.map((run) => [run.id, run.tokenTotal])),
    ).toEqual({
      partial: 229,
      legacy: 59,
      replaced: 10,
      empty: null,
      nocharge: null,
      zero: 0,
    });
    expect(
      (
        await pool.query(
          `SELECT c.claim_owner, c.last_run_sequence::text, r.input_tokens
      FROM execution_event_consumers c JOIN run_cost_rollups r ON r.run_id = c.run_id
      WHERE c.run_id='partial' AND c.consumer_name=$1`,
          [consumer],
        )
      ).rows,
    ).toEqual([
      { claim_owner: "live-worker", last_run_sequence: "0", input_tokens: 10 },
    ]);

    await pool.query(
      `UPDATE execution_event_consumers SET claim_owner = NULL, claim_expires_at = NULL
      WHERE run_id = 'partial' AND consumer_name = $1`,
      [consumer],
    );
    // Drain the projector in its configured batches before comparing its persisted result.
    let billed = 1;

    while (billed < 103) {
      const { sourceEventCount } = await reconcileRunCostRollups("partial");

      expect(sourceEventCount).toBeGreaterThan(billed);
      billed = sourceEventCount;
    }
    expect(billed).toBe(103);
    await reconcileRunCostRollups("replaced");
    expect((await getTaskDetail("proj-cap", 43, "u-1"))!.totals).toEqual(
      expected,
    );
    // Older/reseeded installations can retain the canonical rollup without its consumer.
    await pool.query(
      "DELETE FROM execution_event_consumers WHERE run_id = 'partial' AND consumer_name = $1",
      [consumer],
    );
    expect((await getTaskDetail("proj-cap", 43, "u-1"))!.totals).toEqual(
      expected,
    );
    await pool.query(
      "UPDATE run_cost_rollups SET source_cursor = 'canonical-worker:v1:bad' WHERE run_id = 'partial'",
    );
    await expect(getTaskDetail("proj-cap", 43, "u-1")).rejects.toMatchObject({
      code: "CONFLICT",
      details: { reason: "cost_projection_invalid_cursor", runId: "partial" },
    });
  });

  it("preserves the cost repair conflict for a poisoned run outside the ten shown", async () => {
    await db.insert(schema.executionEventConsumers).values({
      runId: "run-00",
      consumerName: CANONICAL_PROJECTION_CONSUMERS.cost,
      state: "poisoned",
    });
    try {
      await expect(getTaskDetail("proj-cap", 42, "u-1")).rejects.toMatchObject({
        code: "CONFLICT",
        details: { reason: "cost_projection_poisoned", runId: "run-00" },
      });
    } finally {
      await testDatabase.pool.query(
        "DELETE FROM execution_event_consumers WHERE run_id = 'run-00' AND consumer_name = $1",
        [CANONICAL_PROJECTION_CONSUMERS.cost],
      );
    }
  });
});

// P-1/P-2 (D10): the task page's data model — resolving attempt from the
// completion activity, intended strategy vs actual artifact, the source chip and
// a refused automatic completion.
describe("getTaskDetail — result model (D10)", () => {
  async function seedTask(number: number, status: "InFlight" | "Done") {
    const id = `task-d10-${number}`;

    await db.insert(schema.tasks).values({
      id,
      projectId: "proj-cap",
      number,
      title: `d10 ${number}`,
      prompt: "p",
      status,
    });

    return id;
  }

  async function seedRun(
    taskId: string,
    runId: string,
    minute: number,
    opts: {
      status: string;
      strategy: string;
      workspace?: Record<string, unknown>;
      mergeCommitSha?: string;
    },
  ) {
    await db.insert(schema.runs).values({
      id: runId,
      runKind: "flow",
      projectId: "proj-cap",
      taskId,
      flowVersion: "v1.0.0",
      status: opts.status,
      startedAt: new Date(Date.UTC(2026, 10, 1, 10, minute)),
      endedAt: new Date(Date.UTC(2026, 10, 1, 11, minute)),
      mergeCommitSha: opts.mergeCommitSha ?? null,
      deliveryPolicySnapshot: {
        strategy: opts.strategy,
        push: "on_success",
        trigger: "manual",
        targetBranch: "main",
      },
    });
    await db.insert(schema.workspaces).values({
      id: `ws-${runId}`,
      runId,
      projectId: "proj-cap",
      branch: `b-${runId}`,
      worktreePath: `/tmp/${runId}`,
      parentRepoPath: "/repos/proj-cap",
      ...opts.workspace,
    });
  }

  it("P-1: a Done task's resolving attempt comes from its completion activity, not the newest Run", async () => {
    const taskId = await seedTask(501, "Done");

    await seedRun(taskId, "d10-merged", 1, {
      status: "Done",
      strategy: "pull_request",
      workspace: {
        promotionMode: "pull_request",
        promotionState: "done",
        prNumber: 5,
        prUrl: "https://github.com/a/b/pull/5",
        prState: "merged",
      },
    });
    await seedRun(taskId, "d10-later-failed", 2, {
      status: "Failed",
      strategy: "pull_request",
    });
    await db.insert(schema.taskActivity).values({
      taskId,
      projectId: "proj-cap",
      actorType: "system",
      eventKind: "task_completed",
      payload: { runId: "d10-merged", cause: "pr_merged", prNumber: 5 },
    });
    await db.insert(schema.taskExternalSources).values({
      projectId: "proj-cap",
      taskId,
      sourceKind: "github",
      sourceInstance: "github.com",
      scopeKey: "a/b",
      externalId: "I_501",
      externalKey: "#7",
      origin: "import",
      createdByActorType: "system",
    });

    const detail = (await getTaskDetail("proj-cap", 501, "u-1"))!;

    expect(detail.latestFlowRun).toMatchObject({ id: "d10-later-failed", hasDiff: true });
    expect(detail.resolvingRunId).toBe("d10-merged");
    expect(detail.task.source).toEqual({
      kind: "github",
      instance: "github.com",
      scope: "a/b",
      externalId: "I_501",
      externalKey: "#7",
      url: null,
    });
    expect(
      detail.runs.map(({ id, resolving, delivery }) => ({
        id,
        resolving,
        delivery,
      })),
    ).toEqual([
      {
        id: "d10-later-failed",
        resolving: false,
        delivery: { strategy: "pull_request", artifact: { kind: "none" } },
      },
      {
        id: "d10-merged",
        resolving: true,
        delivery: {
          strategy: "pull_request",
          artifact: {
            kind: "pr",
            number: 5,
            url: "https://github.com/a/b/pull/5",
            state: "merged",
          },
        },
      },
    ]);
  });

  it("P-1: a legacy completion without a runId leaves the resolving attempt unknown", async () => {
    const taskId = await seedTask(502, "Done");

    await seedRun(taskId, "d10-legacy", 1, {
      status: "Done",
      strategy: "merge",
    });
    await db.insert(schema.taskActivity).values({
      taskId,
      projectId: "proj-cap",
      actorType: "system",
      eventKind: "task_completed",
      payload: {},
    });

    expect(
      (await getTaskDetail("proj-cap", 502, "u-1"))!.resolvingRunId,
    ).toBeNull();
  });

  it("P-2: delivery separates the intended strategy from the actual artifact, and exposes a refused completion", async () => {
    const taskId = await seedTask(503, "InFlight");

    await seedRun(taskId, "d10-local", 1, {
      status: "Done",
      strategy: "merge",
      mergeCommitSha: "abc1234",
      workspace: { promotionMode: "local_merge", promotionState: "done" },
    });
    await seedRun(taskId, "d10-published", 2, {
      status: "Done",
      strategy: "publish_branch",
      workspace: {
        promotionState: "done",
        publishedBranch: "feature/x",
        publishedRemote: "origin",
        publishedAt: new Date(),
      },
    });
    await seedRun(taskId, "d10-partial", 3, {
      status: "Done",
      strategy: "pull_request",
      workspace: {
        promotionState: "done",
        prNumber: 9,
        prUrl: "https://github.com/a/b/pull/9",
        prState: "merged",
      },
    });
    await db.insert(schema.taskActivity).values({
      taskId,
      projectId: "proj-cap",
      actorType: "system",
      eventKind: "delivery_completion_not_applied",
      payload: { runId: "d10-partial", reason: "partial_resolution" },
    });

    const detail = (await getTaskDetail("proj-cap", 503, "u-1"))!;
    const artifacts = Object.fromEntries(
      detail.runs.map((r) => [r.id, r.delivery.artifact]),
    );

    expect(artifacts).toEqual({
      "d10-partial": {
        kind: "pr",
        number: 9,
        url: "https://github.com/a/b/pull/9",
        state: "merged",
      },
      "d10-published": { kind: "published", branch: "feature/x" },
      "d10-local": { kind: "merged", commit: "abc1234" },
    });
    expect(detail.completionRefusal).toEqual({
      runId: "d10-partial",
      reason: "partial_resolution",
    });
  });

  it("withholds latestAgentReport outcome/revision/validity and gates completionReady when evidenceAuthorized is false", async () => {
    const viewerId = "u-viewer-evidence";
    const excludedMemberId = "u-excluded-evidence";
    const restrictedProjectId = "proj-restricted-evidence";
    const contract = buildAgentTaskContract();

    await db.insert(schema.users).values([
      {
        id: viewerId,
        email: "viewer-evidence@test.com",
        role: "member",
        accountStatus: "active",
        passwordHash: "x",
      },
      {
        id: excludedMemberId,
        email: "excluded-evidence@test.com",
        role: "member",
        accountStatus: "active",
        passwordHash: "x",
      },
    ]);
    await db.insert(schema.projects).values({
      id: restrictedProjectId,
      slug: "proj-restricted-evidence",
      name: "Restricted",
      taskKey: "RES",
      repoPath: "/repos/proj-restricted-evidence",
      mainBranch: "main",
      maisterYamlPath: "/repos/proj-restricted-evidence/maister.yaml",
    });
    await db.insert(schema.projectMembers).values([
      {
        id: "pm-viewer-evidence",
        projectId: "proj-cap",
        userId: viewerId,
        role: "viewer",
      },
      {
        id: "pm-excluded-evidence",
        projectId: "proj-cap",
        userId: excludedMemberId,
        role: "member",
      },
      {
        id: "pm-u1-restricted",
        projectId: restrictedProjectId,
        userId: "u-1",
        role: "member",
      },
    ]);

    const taskId = "task-d10-504";
    const runId = "agent-report-restricted-run";
    const agentId = "pkg:dev";
    const linkId = "link-evidence-1";
    const runnerId = "runner-evidence-1";

    await db.insert(schema.platformAcpRunners).values({
      id: runnerId,
      adapter: "claude",
      capabilityAgent: "claude",
      model: "claude-sonnet-4-6",
      provider: { kind: "anthropic" },
      readinessStatus: "Ready",
    });
    await db.insert(schema.agents).values({
      id: agentId,
      packageName: "pkg",
      versionLabel: "1.0.0",
      origin: "git",
      name: "Dev",
      description: "Developer agent",
      kind: "code_delivery",
      workspace: "worktree",
      mode: "session",
      triggers: ["manual"],
      riskTier: "standard",
      sourcePath: "/packages/pkg/maister-agents/dev.md",
      enabled: true,
    });
    await db.insert(schema.agentProjectLinks).values({
      id: linkId,
      agentId,
      projectId: "proj-cap",
      enabled: true,
      taskParticipation: "manual",
    });
    await insertAssignedTask(db as any, {
      id: taskId,
      projectId: "proj-cap",
      number: 504,
      title: "d10 504",
      prompt: "p",
      status: "InFlight",
      assignedAgentLinkId: linkId,
      targetRevision: 1,
      targetSource: "explicit",
    });

    await insertDirectPrimaryAgentRun(testDatabase.pool, {
      status: "Done",
      projectId: "proj-cap",
      slug: "proj-cap",
      taskId,
      taskNumber: 504,
      targetRevision: 1,
      linkId,
      agentId,
      runnerId,
      userId: "u-1",
      workspace: "worktree",
      deliveryPolicySnapshot: {
        strategy: "merge",
        push: "never",
        trigger: "manual",
        targetBranch: "main",
        resolvesTask: true,
        deliveryObligation: "code_delivery",
      },
      contract,
      contractSha256: AGENT_TASK_CONTRACT_SHA256,
      runId,
      timestamps: {
        launch: new Date("2026-06-05T00:00:00Z"),
        start: new Date("2026-06-05T00:00:00Z"),
        end: new Date("2026-06-05T00:01:00Z"),
      },
    });
    await testDatabase.pool.query(
      `UPDATE runs SET knowledge_access = $2::jsonb WHERE id = $1`,
      [
        runId,
        JSON.stringify({
          schemaVersion: 1,
          state: "complete",
          generation: 1,
          restrictions: [
            { kind: "project_context", projectId: restrictedProjectId },
          ],
        }),
      ],
    );
    await testDatabase.pool.query(
      `UPDATE task_launch_intents
          SET state = 'settled', state_version = 4, terminal_outcome = 'Done'
        WHERE run_id = $1`,
      [runId],
    );
    await db.insert(schema.workspaces).values({
      id: `ws-${runId}`,
      runId,
      projectId: "proj-cap",
      branch: `maister/${runId}`,
      worktreePath: `/tmp/wt/${runId}`,
      parentRepoPath: "/repos/proj-cap",
      promotionMode: "local_merge",
      promotionState: "done",
    });
    const resultValue = {
      schemaVersion: 1,
      outcome: "complete",
      summary: "Sensitive report summary",
      work: { summary: "Sensitive work details", changedPaths: [] },
      verification: { reportedChecks: [] },
      limitations: ["Sensitive caveat"],
    };

    await db.insert(schema.runResults).values({
      id: `res-${runId}`,
      runId,
      revision: 3,
      validity: "valid",
      schemaRef: contract.schemaRef,
      schemaVersion: 1,
      schemaSha256: AGENT_TASK_CONTRACT_SHA256,
      value: resultValue,
      valueBytes: Buffer.byteLength(JSON.stringify(resultValue), "utf8"),
      producerKind: "agent_session",
      producerRef: agentId,
      engineVersion: "3.19.0",
    });

    // Authorized member sees full evidence and completionReady === true.
    const authorized = (await getTaskDetail("proj-cap", 504, "u-1"))!;

    expect(authorized.latestAgentReport).toMatchObject({
      runId,
      obligation: "code_delivery",
      outcome: "complete",
      summary: "Sensitive report summary",
      workSummary: "Sensitive work details",
      limitations: ["Sensitive caveat"],
      revision: 3,
      validity: "valid",
      evidenceAuthorized: true,
    });
    expect(authorized.latestFlowRun?.completionReady).toBe(true);

    // Both readBoard-only viewer (no readRepoFiles) and disclosure-excluded
    // member must receive withheld fields and completionReady === false.
    for (const unauthorizedUserId of [viewerId, excludedMemberId]) {
      const restricted = (await getTaskDetail(
        "proj-cap",
        504,
        unauthorizedUserId,
      ))!;

      expect(restricted.latestAgentReport).toEqual({
        runId,
        obligation: "code_delivery",
        outcome: null,
        summary: "",
        workSummary: null,
        limitations: [],
        revision: null,
        validity: null,
        resultSha256: "",
        targetRevision: 1,
        artifactVersion: null,
        canAcceptNonCode: false,
        evidenceAuthorized: false,
      });
      expect(restricted.latestFlowRun?.completionReady).toBe(false);
    }
  });
});
