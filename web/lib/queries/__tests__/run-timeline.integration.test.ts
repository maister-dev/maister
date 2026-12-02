import { randomUUID } from "node:crypto";

import { type NodePgDatabase } from "drizzle-orm/node-postgres";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

// FIXME(any): drizzle-orm dual peer-dep variants — runtime works, cast silences
// the type-only clash (matches ledger.integration.test.ts).
import * as fullSchema from "@/lib/db/schema";
import {
  testPlatformRunnerRow,
  testRunnerSnapshot,
} from "@/lib/__tests__/runner-fixtures";
import {
  getRunCostSummary,
  getRunTimeline,
  getRunTimelineAndCostSummary,
} from "@/lib/queries/run";
import {
  getRunNodeStatuses,
  getRunNodeStatusesFromTimeline,
} from "@/lib/queries/run-node-status";
import {
  startMainPostgresTestDb,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";

const schema = fullSchema as unknown as Record<string, any>;

let testDatabase: StartedPostgresTestDb;
let db: NodePgDatabase;

vi.mock("@/lib/db/client", () => ({ getDb: () => db }));

beforeAll(async () => {
  testDatabase = await startMainPostgresTestDb({
    databaseName: "run_timeline_test",
  });

  db = testDatabase.db;
}, 180_000);

afterAll(async () => {
  await testDatabase?.stop();
});

// Seed a real flows + users row and thread the non-null flowId, per the
// project test-hygiene rule (tasks/runs.flow_id is NOT NULL + FK since 0000).
async function seedRun(): Promise<{
  projectId: string;
  runId: string;
  taskId: string;
}> {
  const projectId = randomUUID();
  const executorId = randomUUID();
  const flowId = randomUUID();
  const taskId = randomUUID();
  const runId = randomUUID();
  const slug = `proj-${projectId.slice(0, 8)}`;

  await db.insert(schema.projects).values({
    taskKey: `T${crypto.randomUUID().slice(0, 8)}`.toUpperCase(),
    id: projectId,
    slug,
    name: "Timeline Test",
    repoPath: `/tmp/${slug}`,
    maisterYamlPath: `/tmp/${slug}/maister.yaml`,
  });
  await db
    .insert(schema.platformAcpRunners)
    .values(testPlatformRunnerRow(executorId, "claude"));
  await db.insert(schema.flows).values({
    id: flowId,
    projectId,
    flowRefId: "aif",
    source: "github.com/x/y",
    version: "v1.0.0",
    installedPath: "/tmp/flows/aif",
    manifest: { schemaVersion: 1, name: "aif", nodes: [] },
    schemaVersion: 1,
  });
  await db.insert(schema.tasks).values({
    number: Math.trunc(Math.random() * 1e9) + 1,
    id: taskId,
    projectId,
    title: "t",
    prompt: "p",
    flowId,
  });
  await db.insert(schema.runs).values({
    id: runId,
    taskId,
    projectId,
    flowId,
    runnerId: executorId,
    capabilityAgent: "claude",
    runnerSnapshot: testRunnerSnapshot(executorId),
    status: "Running",
    flowVersion: "v1.0.0",
  });

  return { projectId, runId, taskId };
}

async function seedUser(name: string | null): Promise<string> {
  const userId = randomUUID();

  await db.insert(schema.users).values({
    id: userId,
    name,
    email: `owner-${userId.slice(0, 8)}@maister.local`,
    role: "member",
  });

  return userId;
}

describe("getRunTimeline (integration)", () => {
  it("returns assignment event history for run-detail audit", async () => {
    const { projectId, runId, taskId } = await seedRun();
    const actorId = randomUUID();
    const assignmentId = randomUUID();

    await db.insert(schema.actorIdentities).values({
      id: actorId,
      projectId,
      kind: "system",
      label: "MAIster lifecycle",
      systemKey: "assignment-lifecycle",
    });
    await db.insert(schema.assignments).values({
      id: assignmentId,
      projectId,
      runId,
      taskId,
      nodeId: "review",
      actionKind: "human_review",
      status: "cancelled",
      roleRefs: ["maintainer"],
      title: "Review assignment",
    });
    await db.insert(schema.assignmentEvents).values({
      id: randomUUID(),
      assignmentId,
      projectId,
      runId,
      eventKind: "created",
      toStatus: "open",
      createdAt: new Date("2026-06-02T09:00:00.000Z"),
    });
    await db.insert(schema.assignmentEvents).values({
      id: randomUUID(),
      assignmentId,
      projectId,
      runId,
      eventKind: "system_closed",
      actorId,
      fromStatus: "claimed",
      toStatus: "cancelled",
      createdAt: new Date("2026-06-02T09:01:00.000Z"),
    });

    const timeline = await getRunTimeline(runId);

    expect(timeline.entries).toEqual([]);
    expect(timeline.assignmentEvents).toHaveLength(2);
    expect(timeline.assignmentEvents.map((event) => event.eventKind)).toEqual([
      "created",
      "system_closed",
    ]);
    expect(timeline.assignmentEvents[1]).toMatchObject({
      actionKind: "human_review",
      actorKind: "system",
      actorLabel: "MAIster lifecycle",
      fromStatus: "claimed",
      nodeId: "review",
      title: "Review assignment",
      toStatus: "cancelled",
    });
  });

  it("shares one reconciled timeline and cost summary with the graph, including stale gates and handoff evidence", async ({
    onTestFinished,
  }) => {
    const { runId } = await seedRun();
    const ownerId = await seedUser("Reviewer Rae");

    // implement (ai_coding) attempt 1 — Succeeded, gate-free.
    const implementId = randomUUID();

    await db.insert(schema.nodeAttempts).values({
      id: implementId,
      runId,
      nodeId: "implement",
      nodeType: "ai_coding",
      attempt: 1,
      status: "Succeeded",
      acpSessionId: "sess-implement-1",
      startedAt: new Date("2026-05-31T10:00:00.000Z"),
      endedAt: new Date("2026-05-31T10:05:00.000Z"),
    });

    // checks (check) attempt 1 — a STALE gate (its prior PASS was invalidated
    // by the takeover return).
    const checksStaleId = randomUUID();

    await db.insert(schema.nodeAttempts).values({
      id: checksStaleId,
      runId,
      nodeId: "checks",
      nodeType: "check",
      attempt: 1,
      status: "Stale",
      startedAt: new Date("2026-05-31T10:06:00.000Z"),
      endedAt: new Date("2026-05-31T10:07:00.000Z"),
    });
    await db.insert(schema.gateResults).values({
      id: randomUUID(),
      runId,
      nodeAttemptId: checksStaleId,
      gateId: "lint",
      kind: "command_check",
      mode: "blocking",
      status: "stale",
      verdict: { verdict: "pass" },
      createdAt: new Date("2026-05-31T10:06:30.000Z"),
    });

    // review (human) attempt 1 — the takeover handoff: owner + returned
    // commits/diff/base ref recorded on the takeover row.
    const takeoverId = randomUUID();

    await db.insert(schema.nodeAttempts).values({
      id: takeoverId,
      runId,
      nodeId: "review",
      nodeType: "human",
      attempt: 1,
      status: "NeedsInput",
      ownerUserId: ownerId,
      baseRef: "base000",
      returnedCommits: "abc123 fix the thing\ndef456 add a test",
      returnedDiff: "diff --git a/x b/x\n+changed line",
      startedAt: new Date("2026-05-31T10:08:00.000Z"),
    });

    // checks (check) attempt 2 — the RERUN over the human's commits: a CURRENT
    // (passed) gate, the fresh evidence after the return.
    const checksFreshId = randomUUID();

    await db.insert(schema.nodeAttempts).values({
      id: checksFreshId,
      runId,
      nodeId: "checks",
      nodeType: "check",
      attempt: 2,
      status: "Succeeded",
      startedAt: new Date("2026-05-31T10:10:00.000Z"),
      endedAt: new Date("2026-05-31T10:11:00.000Z"),
    });
    await db.insert(schema.gateResults).values({
      id: randomUUID(),
      runId,
      nodeAttemptId: checksFreshId,
      gateId: "lint",
      kind: "command_check",
      mode: "blocking",
      status: "passed",
      verdict: { verdict: "pass" },
      createdAt: new Date("2026-05-31T10:10:30.000Z"),
    });

    await db.insert(fullSchema.executionEvents).values({
      id: randomUUID(),
      source: "manager",
      sourceKey: `timeline-cost:${runId}`,
      runId,
      eventType: "usage.recorded",
      payloadSchema: "maister.usage.recorded.v1",
      payload: {
        sessionName: "default",
        model: "test-model",
        nodeAttemptId: implementId,
        inputTokens: 11,
        outputTokens: 5,
        cacheReadInputTokens: 3,
        cacheCreationInputTokens: 2,
        resumed: true,
      },
      occurredAt: new Date(),
      receivedAt: new Date(),
      runSequence: 0n,
      ingestDisposition: "accepted",
    });
    const observed = vi.spyOn(testDatabase.pool, "query");

    onTestFinished(() => observed.mockRestore());
    const { timeline, costSummary } = await getRunTimelineAndCostSummary(runId);
    const graph = await getRunNodeStatusesFromTimeline(runId, timeline);
    const statements = observed.mock.calls.map(
      ([query]: [string | { text: string }, ...unknown[]]) =>
        typeof query === "string" ? query : query.text,
    );

    // The timeline reads the gate ledger once. Each cost reconciliation ends
    // by reading the number of usage events incorporated in the run rollup.
    expect({
      timelineReads: statements.filter((query) =>
        query.includes('from "gate_results"'),
      ).length,
      costReconciliations: statements.filter((query) =>
        query.includes('select "source_event_count" from "run_cost_rollups"'),
      ).length,
    }).toEqual({ timelineReads: 1, costReconciliations: 1 });
    expect(costSummary).toMatchObject({
      totalTokens: 21,
      resumeTokens: 21,
      byModel: { "test-model": { inputTokens: 11, outputTokens: 5 } },
    });
    expect(timeline.entries[0].tokens).toEqual({
      input: 11,
      output: 5,
      cacheRead: 3,
      cacheCreation: 2,
      total: 21,
    });
    expect(graph.nodes.checks).toMatchObject({
      attempt: 2,
      gates: [{ blocking: true, status: "passed" }],
      rollup: "passed",
    });
    expect(await getRunTimeline(runId)).toEqual(timeline);
    expect(await getRunCostSummary(runId)).toEqual(costSummary);
    expect(await getRunNodeStatuses(runId)).toEqual(graph);

    // Ordered chronologically by (started_at, attempt): implement, checks#1,
    // review(takeover), checks#2.
    expect(timeline.entries.map((e) => e.nodeId)).toEqual([
      "implement",
      "checks",
      "review",
      "checks",
    ]);
    expect(timeline.entries.map((e) => e.attempt)).toEqual([1, 1, 1, 2]);

    // implement: checkpoint ref surfaced, no gates, no handoff.
    const implement = timeline.entries[0];

    expect(implement.nodeType).toBe("ai_coding");
    expect(implement.acpSessionId).toBe("sess-implement-1");
    expect(implement.gates).toHaveLength(0);
    expect(implement.handoff).toBeNull();

    // checks#1: the gate is flagged STALE (current=false).
    const staleEntry = timeline.entries[1];

    expect(staleEntry.gates).toHaveLength(1);
    expect(staleEntry.gates[0].status).toBe("stale");
    expect(staleEntry.gates[0].stale).toBe(true);

    // review: the takeover handoff block carries owner (name) + branch-agnostic
    // returned commits + raw diff + base ref.
    const handoffEntry = timeline.entries[2];

    expect(handoffEntry.handoff).not.toBeNull();
    expect(handoffEntry.handoff?.ownerUserId).toBe(ownerId);
    expect(handoffEntry.handoff?.ownerName).toBe("Reviewer Rae");
    expect(handoffEntry.handoff?.baseRef).toBe("base000");
    expect(handoffEntry.handoff?.returnedCommits).toContain(
      "abc123 fix the thing",
    );
    expect(handoffEntry.handoff?.returnedDiff).toContain("+changed line");
    expect(handoffEntry.decision).toBeNull();

    // checks#2: a CURRENT (non-stale) passed gate — the rerun evidence.
    const freshEntry = timeline.entries[3];

    expect(freshEntry.gates).toHaveLength(1);
    expect(freshEntry.gates[0].status).toBe("passed");
    expect(freshEntry.gates[0].stale).toBe(false);
  });

  it("falls back to owner email when the user name is null", async () => {
    const { runId } = await seedRun();
    const ownerId = await seedUser(null);

    const takeoverId = randomUUID();

    await db.insert(schema.nodeAttempts).values({
      id: takeoverId,
      runId,
      nodeId: "review",
      nodeType: "human",
      attempt: 1,
      status: "NeedsInput",
      ownerUserId: ownerId,
      baseRef: "base000",
      returnedCommits: "abc fix",
      returnedDiff: "diff",
      startedAt: new Date("2026-05-31T11:00:00.000Z"),
    });

    const timeline = await getRunTimeline(runId);
    const handoff = timeline.entries[0].handoff;

    expect(handoff?.ownerName).toBeNull();
    expect(handoff?.ownerEmail).toContain("@maister.local");
  });

  it("projects stored failure diagnostics without exposing command output or unknown codes", async () => {
    const { runId } = await seedRun();

    await db.insert(schema.nodeAttempts).values([
      {
        id: randomUUID(),
        runId,
        nodeId: "survey",
        nodeType: "ai_coding",
        attempt: 1,
        status: "Failed",
        errorCode: "ACP_PROTOCOL",
        exitCode: 1,
        stdout: "private tool output",
        startedAt: new Date("2026-09-14T10:00:00Z"),
      },
      {
        id: randomUUID(),
        runId,
        nodeId: "survey",
        nodeType: "ai_coding",
        attempt: 2,
        status: "Failed",
        errorCode: "private unexpected code",
        startedAt: new Date("2026-09-14T10:01:00Z"),
      },
    ]);
    const timeline = await getRunTimeline(runId);

    expect(timeline.entries[0]).toMatchObject({
      status: "Failed",
      errorCode: "ACP_PROTOCOL",
      exitCode: 1,
    });
    expect(timeline.entries[1]).toMatchObject({
      errorCode: null,
      exitCode: null,
    });
    expect(JSON.stringify(timeline)).not.toContain("private");
  });

  it("returns an empty timeline for a legacy linear run with no node_attempts", async () => {
    const { runId } = await seedRun();

    const timeline = await getRunTimeline(runId);

    expect(timeline.entries).toEqual([]);
  });
});
