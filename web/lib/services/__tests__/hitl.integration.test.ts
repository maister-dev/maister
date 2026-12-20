import type { Db as ExecutionDb } from "@/lib/execution-host/db";

import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { eq } from "drizzle-orm";
import { type NodePgDatabase } from "drizzle-orm/node-postgres";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

import {
  testPlatformRunnerRow,
  testRunnerSnapshot,
} from "@/lib/__tests__/runner-fixtures";
import * as schemaModule from "@/lib/db/schema";
import { runFlow } from "@/lib/flows/runner";
import { getHitlInbox } from "@/lib/queries/hitl";
import {
  reconcilePlanReviewDecisionHandoffs,
  respondToHitl,
  type HitlActor,
} from "@/lib/services/hitl";
import {
  startMainPostgresTestDb,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";
import { fakeExecutionHosts } from "@/test-support/fake-execution-host";

const schema = schemaModule as unknown as Record<string, any>;

let testDatabase: StartedPostgresTestDb;
let db: NodePgDatabase;
let runtimeRoot: string;

vi.mock("@/lib/db/client", () => ({ getDb: () => db }));
vi.mock("@/lib/supervisor-client", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/lib/supervisor-client")>();

  return {
    ...actual,
    deliverPermission: vi.fn(async () => ({ ok: true })),
  };
});
vi.mock("@/lib/flows/runner", () => ({
  runFlow: vi.fn(async () => {}),
}));
vi.mock("@/lib/runs/resume-driver", () => ({
  scheduleResumedSessionDrive: vi.fn(),
}));
vi.mock("@/lib/authz", () => ({
  requireProjectAction: vi.fn(async () => {}),
  requireProjectActionForUser: vi.fn(async () => {}),
}));

beforeAll(async () => {
  testDatabase = await startMainPostgresTestDb({
    databaseName: "hitl_service_test",
  });

  db = testDatabase.db;
}, 180_000);

afterAll(async () => {
  await testDatabase?.stop();
});

beforeEach(async () => {
  runtimeRoot = await mkdtemp(join(tmpdir(), "hitl-service-int-"));
  process.env.MAISTER_RUNTIME_ROOT = runtimeRoot;
  vi.clearAllMocks();
});

afterEach(async () => {
  delete process.env.MAISTER_RUNTIME_ROOT;
  delete process.env.MAISTER_MAX_CONCURRENT_RUNS;
  await rm(runtimeRoot, { recursive: true, force: true });
});

async function seedProject(slug: string) {
  const projectId = randomUUID();

  await (db as any).insert(schema.projects).values({
    taskKey: `T${crypto.randomUUID().slice(0, 8)}`.toUpperCase(),
    id: projectId,
    slug,
    name: `Project ${slug}`,
    repoPath: `/tmp/${slug}`,
    maisterYamlPath: `/tmp/${slug}/maister.yaml`,
  });

  return projectId;
}

async function seedRunner() {
  const executorId = randomUUID();

  await (db as any)
    .insert(schema.platformAcpRunners)
    .values(testPlatformRunnerRow(executorId, "claude"));

  return executorId;
}

async function seedRun(projectId: string) {
  const runId = randomUUID();
  const executorId = await seedRunner();

  await (db as any).insert(schema.runs).values({
    id: runId,
    projectId,
    runnerId: executorId,
    capabilityAgent: "claude",
    runnerSnapshot: testRunnerSnapshot(executorId),
    status: "NeedsInput",
    flowVersion: "v1.0.0",
  });

  return runId;
}

async function seedPermissionHitl(
  runId: string,
  stepId: string = "plan",
  respondedAt?: Date,
) {
  const hitlRequestId = randomUUID();

  await (db as any).insert(schema.hitlRequests).values({
    id: hitlRequestId,
    runId,
    stepId,
    kind: "permission",
    prompt: "Allow this action?",
    schema: {
      requestId: "req-1",
      supervisorSessionId: "sup-1",
      options: [{ optionId: "allow" }, { optionId: "deny" }],
    },
    response: null,
    respondedAt: respondedAt ?? null,
  });

  return hitlRequestId;
}

async function seedFormHitl(
  runId: string,
  stepId: string = "review",
  respondedAt?: Date,
) {
  const hitlRequestId = randomUUID();

  await (db as any).insert(schema.hitlRequests).values({
    id: hitlRequestId,
    runId,
    stepId,
    kind: "form",
    prompt: "Please review",
    schema: { fields: [] },
    response: null,
    respondedAt: respondedAt ?? null,
  });

  return hitlRequestId;
}

async function seedPlanReviewHitls(runId: string): Promise<{
  parentHitlRequestId: string;
  childHitlRequestIds: [string, string];
  sourceArtifactId: string;
}> {
  const sourceArtifactId = randomUUID();
  const parentHitlRequestId = randomUUID();
  const childHitlRequestIds: [string, string] = [randomUUID(), randomUUID()];
  const decisions = [
    {
      id: "database",
      question: "Which database should store review answers?",
      options: [
        {
          id: "postgres",
          label: "Postgres",
          consequences: "Keeps review state transactional.",
        },
        {
          id: "files",
          label: "Files",
          consequences: "Requires a separate consistency protocol.",
        },
      ],
      recommendation: "postgres",
    },
    {
      id: "resume",
      question: "How should a completed review resume?",
      options: [
        {
          id: "graph",
          label: "Graph continuation",
          consequences: "Preserves the run scheduler contract.",
        },
        {
          id: "direct",
          label: "Direct node wake",
          consequences: "Would bypass graph scheduling.",
        },
      ],
      recommendation: "graph",
    },
  ];

  await (db as any)
    .update(schema.runs)
    .set({ currentStepId: "review_plan" })
    .where(eq(schema.runs.id, runId));

  await (db as any).insert(schema.artifactInstances).values({
    id: sourceArtifactId,
    runId,
    artifactDefId: "plan-review",
    nodeId: "improve",
    attempt: 1,
    kind: "plan",
    producer: "runner",
    locator: { kind: "file", path: "artifacts/improve/plan-review.json" },
    validity: "current",
  });
  await (db as any).insert(schema.hitlRequests).values({
    id: parentHitlRequestId,
    runId,
    stepId: "review_plan",
    kind: "human",
    prompt: "Review the implementation plan",
    schema: {
      review: true,
      allowedDecisions: ["approve", "rework"],
      transitions: { approve: "implement", rework: "improve" },
      reworkTargets: ["improve"],
      workspacePolicies: ["keep"],
      planReview: {
        sourceArtifactId,
        answersVar: "plan_answers",
        assumptions: [
          {
            id: "scope",
            defaultDecision: { id: "default", label: "Keep scope" },
          },
        ],
        decisions,
      },
    },
  });

  for (const [index, decision] of decisions.entries()) {
    await (db as any).insert(schema.hitlRequests).values({
      id: childHitlRequestIds[index],
      runId,
      stepId: "review_plan",
      kind: "decision_request",
      prompt: `Plan decision required: ${decision.question}`,
      schema: {
        version: 1,
        sourceArtifactId,
        decisionId: decision.id,
        question: decision.question,
        options: decision.options,
        recommendation: decision.recommendation,
      },
      parentHitlRequestId,
      sourceArtifactId,
      decisionId: decision.id,
    });
  }

  return { parentHitlRequestId, childHitlRequestIds, sourceArtifactId };
}

describe("respondToHitl integration — form response with real Postgres", () => {
  it("replays a projected claimed form envelope through the existing idempotent path", async () => {
    const projectId = await seedProject("test-form-replay");
    const runId = await seedRun(projectId);
    const hitlRequestId = await seedFormHitl(runId, "review");
    const actor: HitlActor = {
      kind: "user",
      userId: "u-1",
      label: "Test User",
    };

    await (db as any)
      .update(schema.hitlRequests)
      .set({
        response: { approved: true, confidence: 0 },
        humanConfidence: 0,
      })
      .where(eq(schema.hitlRequests.id, hitlRequestId));
    const item = (await getHitlInbox(projectId)).items.find(
      (candidate) => candidate.hitlRequestId === hitlRequestId,
    );

    expect(item).toMatchObject({
      answerState: "answer_stored",
      storedResponse: {
        response: { approved: true, confidence: 0 },
        confidence: 0,
      },
    });
    const response = await respondToHitl(
      { runId, hitlRequestId, body: item!.storedResponse! },
      actor,
      { db },
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ ok: true });
    const [row] = await (db as any)
      .select()
      .from(schema.hitlRequests)
      .where(eq(schema.hitlRequests.id, hitlRequestId));

    expect(row.response).toEqual({ approved: true, confidence: 0 });
    expect(row.respondedAt).toBeInstanceOf(Date);
    expect(
      (await getHitlInbox(projectId)).items.some(
        (candidate) => candidate.hitlRequestId === hitlRequestId,
      ),
    ).toBe(false);
  });

  it("form response → row.response set + respondedAt set + input-<stepId>.json written", async () => {
    const projectId = await seedProject("test-form");
    const runId = await seedRun(projectId);
    const hitlRequestId = await seedFormHitl(runId, "review");
    const actor: HitlActor = {
      kind: "user",
      userId: "u-1",
      label: "Test User",
    };
    const payload = { approved: true, comments: "lgtm" };

    const res = await respondToHitl(
      { runId, hitlRequestId, body: { response: payload } },
      actor,
      { db },
    );

    expect(res.status).toBe(200);

    const rows = await (db as any)
      .select()
      .from(schema.hitlRequests)
      .where(eq(schema.hitlRequests.id, hitlRequestId));
    const row = rows[0];

    expect(row.response).toEqual(payload);
    expect(row.respondedAt).toBeInstanceOf(Date);

    const artifactPath = join(
      runtimeRoot,
      ".maister",
      "test-form",
      "runs",
      runId,
      "input-review.json",
    );

    expect(existsSync(artifactPath)).toBe(true);
    const onDisk = JSON.parse(await readFile(artifactPath, "utf8"));

    expect(onDisk).toEqual(payload);
  });
});

describe("respondToHitl integration — permission response with real Postgres", () => {
  it("permission response with deliverPermission mocked → response={optionId} + respondedAt", async () => {
    const projectId = await seedProject("test-perm");
    const runId = await seedRun(projectId);
    const hitlRequestId = await seedPermissionHitl(runId, "plan");
    const actor: HitlActor = {
      kind: "user",
      userId: "u-1",
      label: "Test User",
    };

    // ADR-166: the delivery is a `session.input` command issued through the
    // client bound to the run's assignment on the (fake) execution host.
    const { hosts, fake } = await fakeExecutionHosts(db, { runId });

    fake.sessions.set("sup-1", {
      sessionId: "sup-1",
      runId,
      stepId: "plan",
      acpSessionId: "acp-1",
      executionWorkspaceId: "ws_seeded",
      assignmentEpoch: 1,
      createdByCommandId: "seeded",
      status: "live",
    });

    const res = await respondToHitl(
      { runId, hitlRequestId, body: { optionId: "allow" } },
      actor,
      { db, executionHosts: hosts },
    );

    expect(res.status).toBe(200);

    const rows = await (db as any)
      .select()
      .from(schema.hitlRequests)
      .where(eq(schema.hitlRequests.id, hitlRequestId));
    const row = rows[0];

    expect(row.response).toEqual({ optionId: "allow" });
    expect(row.respondedAt).toBeInstanceOf(Date);
    const inputs = fake.callsOf("deliverInput");

    expect(inputs).toHaveLength(1);
    expect(inputs[0].args[0]).toBe("sup-1");
    expect(inputs[0].envelope?.payload).toEqual({
      kind: "permission",
      action: "select",
      requestId: "req-1",
      optionId: "allow",
    });
  });
});

describe("respondToHitl integration — review human decision with real Postgres", () => {
  it("review approval persists the canonical decision without a preview", async () => {
    const projectId = await seedProject("test-review");
    const runId = await seedRun(projectId);
    const hitlRequestId = await seedFormHitl(runId, "approve-step");
    const actor: HitlActor = {
      kind: "user",
      userId: "u-1",
      label: "Test User",
    };

    const reviewSchema = {
      review: true,
      allowedDecisions: ["approve", "rework"],
      transitions: { approve: "done", rework: "implement" },
      reworkTargets: ["implement"],
      workspacePolicies: ["keep"],
    };

    await (db as any)
      .update(schema.hitlRequests)
      .set({ schema: reviewSchema })
      .where(eq(schema.hitlRequests.id, hitlRequestId));

    const res = await respondToHitl(
      {
        runId,
        hitlRequestId,
        body: {
          response: {
            decision: "approve",
          },
        },
      },
      actor,
      { db },
    );

    expect(res.status).toBe(200);

    const rows = await (db as any)
      .select()
      .from(schema.hitlRequests)
      .where(eq(schema.hitlRequests.id, hitlRequestId));
    const row = rows[0];

    expect(row.decision).toBe("approve");
    expect(row.workspacePolicy).toBeNull();
    expect(row.reworkTarget).toBeNull();
    expect(row.respondedAt).toBeInstanceOf(Date);
  });
});

describe("respondToHitl integration — M17 humanConfidence write with real Postgres", () => {
  it("form response with confidence writes humanConfidence column and echoes in response jsonb", async () => {
    const projectId = await seedProject("test-confidence");
    const runId = await seedRun(projectId);
    const hitlRequestId = await seedFormHitl(runId, "review");
    const actor: HitlActor = {
      kind: "user",
      userId: "u-1",
      label: "Test User",
    };

    const res = await respondToHitl(
      {
        runId,
        hitlRequestId,
        body: { response: { userComment: "looks good" }, confidence: 0.8 },
      },
      actor,
      { db },
    );

    expect(res.status).toBe(200);

    const rows = await (db as any)
      .select()
      .from(schema.hitlRequests)
      .where(eq(schema.hitlRequests.id, hitlRequestId));
    const row = rows[0];

    expect(row.humanConfidence).toBe(0.8);
    expect((row.response as any)?.confidence).toBe(0.8);
    expect((row.response as any)?.userComment).toBe("looks good");
  });
});

describe("respondToHitl integration — conflicting payload with real Postgres", () => {
  it("conflicting-payload re-submit throws CONFLICT, respondedAt unchanged", async () => {
    const projectId = await seedProject("test-conflict");
    const runId = await seedRun(projectId);
    const hitlRequestId = await seedFormHitl(runId, "review");
    const actor: HitlActor = {
      kind: "user",
      userId: "u-1",
      label: "Test User",
    };
    const firstPayload = { approved: true };
    const secondPayload = { approved: false };

    const firstRes = await respondToHitl(
      { runId, hitlRequestId, body: { response: firstPayload } },
      actor,
      { db },
    );

    expect(firstRes.status).toBe(200);

    const firstRows = await (db as any)
      .select()
      .from(schema.hitlRequests)
      .where(eq(schema.hitlRequests.id, hitlRequestId));
    const respondedAt = firstRows[0].respondedAt;

    await expect(
      respondToHitl(
        { runId, hitlRequestId, body: { response: secondPayload } },
        actor,
        { db },
      ),
    ).rejects.toMatchObject({ code: "CONFLICT" });

    const secondRows = await (db as any)
      .select()
      .from(schema.hitlRequests)
      .where(eq(schema.hitlRequests.id, hitlRequestId));
    const row = secondRows[0];

    expect(row.response).toEqual(firstPayload);
    expect(row.respondedAt).toEqual(respondedAt);
  });
});

describe("respondToHitl integration — concurrent two-racer CAS (409 contract)", () => {
  it("two simultaneous responses on the same row → exactly one 200, one typed CONFLICT (never a raw Postgres error)", async () => {
    const projectId = await seedProject("test-race");
    const runId = await seedRun(projectId);
    const hitlRequestId = await seedFormHitl(runId, "review");
    const actor: HitlActor = {
      kind: "user",
      userId: "u-1",
      label: "Test User",
    };

    const deliveryLocked = Promise.withResolvers<void>();
    const finishDelivery = Promise.withResolvers<void>();
    const first = respondToHitl(
      { runId, hitlRequestId, body: { response: { approved: true } } },
      actor,
      {
        db,
        recordSuccessAudit: async () => {
          deliveryLocked.resolve();
          await finishDelivery.promise;
        },
      },
    );

    await Promise.race([
      deliveryLocked.promise,
      first.then(() => {
        throw new Error("The delivery did not reach its audit hook");
      }),
    ]);
    const responses = Promise.allSettled([
      first,
      respondToHitl(
        { runId, hitlRequestId, body: { response: { approved: false } } },
        actor,
        { db },
      ),
    ]);

    try {
      // Make the conflicting answer contend while the winner is holding the delivery locks.
      await expect
        .poll(
          async () => {
            const {
              rows: [waiter],
            } = await testDatabase.pool.query<{ blocked: boolean }>(
              `SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE datname=current_database()
                AND cardinality(pg_blocking_pids(pid)) > 0) AS blocked`,
            );

            return waiter.blocked;
          },
          { timeout: 10_000 },
        )
        .toBe(true);
    } finally {
      finishDelivery.resolve();
      await responses;
    }
    const results = await responses;

    const fulfilled = results.filter((r) => r.status === "fulfilled");
    const rejected = results.filter((r) => r.status === "rejected");

    expect(fulfilled).toHaveLength(1);
    expect(
      (fulfilled[0] as PromiseFulfilledResult<{ status: number }>).value.status,
    ).toBe(200);
    expect(rejected).toHaveLength(1);
    // The loser MUST be a typed MaisterError CONFLICT (→ 409), not a raw pg
    // error (which the route wrapper would surface as an unmapped 500).
    expect((rejected[0] as PromiseRejectedResult).reason).toMatchObject({
      code: "CONFLICT",
    });

    // Exactly one response persisted; respondedAt set once.
    const rows = await (db as any)
      .select()
      .from(schema.hitlRequests)
      .where(eq(schema.hitlRequests.id, hitlRequestId));

    expect(rows[0].respondedAt).not.toBeNull();
    expect([{ approved: true }, { approved: false }]).toContainEqual(
      rows[0].response,
    );
  });
});

describe("respondToHitl integration — plan-review decision requests", () => {
  beforeAll(async () => {
    // A focused run must not rely on an earlier permission test registering a host.
    await fakeExecutionHosts(db);
  });

  it("serializes a plan-review parent response behind the Run before locking its HITL", async () => {
    const projectId = await seedProject("test-plan-review-create-lock");
    const runId = await seedRun(projectId);
    const { parentHitlRequestId } = await seedPlanReviewHitls(runId);
    const binding = await testDatabase.pool.connect();
    let response: Promise<unknown> | undefined;

    try {
      await binding.query("BEGIN");
      await binding.query("SET LOCAL statement_timeout='5s'");
      await binding.query("SET LOCAL deadlock_timeout='100ms'");
      const {
        rows: [{ pid }],
      } = await binding.query<{ pid: number }>(
        "SELECT pg_backend_pid() AS pid",
      );

      await binding.query("SELECT id FROM runs WHERE id=$1 FOR UPDATE", [
        runId,
      ]);
      response = respondToHitl(
        {
          runId,
          hitlRequestId: parentHitlRequestId,
          body: {
            response: {
              decision: "rework",
              comments: "Serialize the real parent response",
            },
          },
        },
        { kind: "user", userId: "u-1", label: "Test User" },
        { db },
      );
      void response.catch(() => undefined);
      await expect
        .poll(
          async () => {
            const result = await testDatabase.pool.query<{ count: number }>(
              "SELECT count(*)::int AS count FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid))",
              [pid],
            );

            return result.rows[0].count;
          },
          { timeout: 10_000 },
        )
        .toBeGreaterThan(0);
      const parentLock = await binding
        .query("SELECT id FROM hitl_requests WHERE id=$1 FOR UPDATE", [
          parentHitlRequestId,
        ])
        .then(
          () => ({ ok: true }),
          (error: unknown) => ({
            ok: false,
            sqlState:
              error !== null && typeof error === "object" && "code" in error
                ? error.code
                : null,
          }),
        );

      expect(parentLock).toEqual({ ok: true });
      await binding.query("COMMIT");
      expect(((await response) as { status: number }).status).toBe(200);
      const parent = await testDatabase.pool.query<{
        response: { comments: string };
      }>("SELECT response FROM hitl_requests WHERE id=$1", [
        parentHitlRequestId,
      ]);

      expect(parent.rows[0].response.comments).toBe(
        "Serialize the real parent response",
      );
    } finally {
      await binding.query("ROLLBACK");
      binding.release();
      await response?.catch(() => undefined);
    }
  }, 60_000);

  it.each(["parent", "last_child"] as const)(
    "keeps a pending reviewer turn when %s would close its plan-review parent",
    async (source) => {
      const projectId = await seedProject(`test-plan-review-chat-${source}`);
      const runId = await seedRun(projectId);
      const { parentHitlRequestId, childHitlRequestIds } =
        await seedPlanReviewHitls(runId);
      const actor: HitlActor = {
        kind: "user",
        userId: "u-1",
        label: "Test User",
      };

      if (source === "last_child")
        expect(
          (
            await respondToHitl(
              {
                runId,
                hitlRequestId: childHitlRequestIds[0],
                body: { optionId: "postgres" },
              },
              actor,
              { db },
            )
          ).status,
        ).toBe(200);
      const messageId = randomUUID();

      await (db as any).insert(schema.gateChatMessages).values({
        id: messageId,
        runId,
        hitlRequestId: parentHitlRequestId,
        nodeId: "review_plan",
        gateAttempt: 1,
        role: "user",
        authorLabel: "Reviewer",
        body: "Explain this plan before I decide",
        seq: 1,
      });
      await (db as any).insert(schema.gateChatTurns).values({
        id: randomUUID(),
        runId,
        hitlRequestId: parentHitlRequestId,
        nodeId: "review_plan",
        gateAttempt: 1,
        userMessageId: messageId,
        state: "pending",
        leaseExpiresAt: new Date(Date.now() + 180_000),
      });
      try {
        await expect(
          respondToHitl(
            source === "parent"
              ? {
                  runId,
                  hitlRequestId: parentHitlRequestId,
                  body: {
                    response: {
                      decision: "rework",
                      comments: "Wait for the answer",
                    },
                  },
                }
              : {
                  runId,
                  hitlRequestId: childHitlRequestIds[1],
                  body: { optionId: "graph" },
                },
            actor,
            { db },
          ),
        ).rejects.toMatchObject({ code: "PRECONDITION" });
        const parent = await testDatabase.pool.query<{
          response: unknown;
          responded_at: Date | null;
        }>("SELECT response,responded_at FROM hitl_requests WHERE id=$1", [
          parentHitlRequestId,
        ]);

        expect(parent.rows).toEqual([{ response: null, responded_at: null }]);
      } finally {
        await (db as any)
          .update(schema.runs)
          .set({ status: "Review" })
          .where(eq(schema.runs.id, runId));
      }
    },
  );

  it("serializes concurrent child answers, persists ordered parent input, and replays the final answer idempotently", async () => {
    const projectId = await seedProject("test-plan-review-decisions");
    const runId = await seedRun(projectId);
    const { parentHitlRequestId, childHitlRequestIds, sourceArtifactId } =
      await seedPlanReviewHitls(runId);
    const actor: HitlActor = {
      kind: "user",
      userId: "u-1",
      label: "Test User",
    };

    const results = await Promise.all([
      respondToHitl(
        {
          runId,
          hitlRequestId: childHitlRequestIds[0],
          body: { optionId: "postgres" },
        },
        actor,
        { db },
      ),
      respondToHitl(
        {
          runId,
          hitlRequestId: childHitlRequestIds[1],
          body: { optionId: "graph" },
        },
        actor,
        { db },
      ),
    ]);

    expect(results.map((result) => result.status).sort()).toEqual([200, 202]);

    const rows = await (db as any)
      .select()
      .from(schema.hitlRequests)
      .where(eq(schema.hitlRequests.runId, runId));
    const parent = rows.find(
      (row: { id: string }) => row.id === parentHitlRequestId,
    );
    const children = rows.filter(
      (row: { kind: string }) => row.kind === "decision_request",
    );

    expect(parent.respondedAt).toBeInstanceOf(Date);
    expect(parent.response).toMatchObject({
      decision: "rework",
      plan_answers: {
        schemaVersion: 1,
        sourceArtifactId,
        answers: [
          { decisionId: "database", optionId: "postgres" },
          { decisionId: "resume", optionId: "graph" },
        ],
      },
    });
    expect(children).toHaveLength(2);
    expect(
      children.every(
        (child: { respondedAt: Date | null }) =>
          child.respondedAt instanceof Date,
      ),
    ).toBe(true);

    const inputPath = join(
      runtimeRoot,
      ".maister",
      "test-plan-review-decisions",
      "runs",
      runId,
      "input-review_plan.json",
    );

    expect(JSON.parse(await readFile(inputPath, "utf8"))).toMatchObject(
      parent.response,
    );
    const { scheduleResumedSessionDrive } =
      await import("@/lib/runs/resume-driver");

    await vi.waitFor(() => expect(runFlow).toHaveBeenCalledWith(runId));
    expect(scheduleResumedSessionDrive).not.toHaveBeenCalled();

    const replay = await respondToHitl(
      {
        runId,
        hitlRequestId: childHitlRequestIds[1],
        body: { optionId: "graph" },
      },
      actor,
      { db },
    );

    expect(replay.status).toBe(202);
  });

  it("rejects parent approval while a decision child is unanswered", async () => {
    const projectId = await seedProject("test-plan-review-approve-blocker");
    const runId = await seedRun(projectId);
    const { parentHitlRequestId, childHitlRequestIds } =
      await seedPlanReviewHitls(runId);
    const actor: HitlActor = {
      kind: "user",
      userId: "u-1",
      label: "Test User",
    };

    await expect(
      respondToHitl(
        {
          runId,
          hitlRequestId: parentHitlRequestId,
          body: { response: { decision: "approve", comments: "Ship it" } },
        },
        actor,
        { db },
      ),
    ).rejects.toMatchObject({
      code: "PRECONDITION",
      message: "all blocking plan decisions must be answered before approval",
    });

    const rows = await (db as any)
      .select()
      .from(schema.hitlRequests)
      .where(eq(schema.hitlRequests.runId, runId));
    const parent = rows.find(
      (row: { id: string }) => row.id === parentHitlRequestId,
    );
    const children = rows.filter((row: { id: string }) =>
      childHitlRequestIds.includes(row.id),
    );

    expect(parent.response).toBeNull();
    expect(parent.respondedAt).toBeNull();
    expect(children).toHaveLength(2);
    expect(
      children.every(
        (child: { response: unknown; respondedAt: Date | null }) =>
          child.response === null && child.respondedAt === null,
      ),
    ).toBe(true);
  });

  it("commits one non-final decision response and emits a redacted event only once", async () => {
    const projectId = await seedProject("test-plan-review-nonfinal-replay");
    const runId = await seedRun(projectId);
    const { parentHitlRequestId, childHitlRequestIds, sourceArtifactId } =
      await seedPlanReviewHitls(runId);
    const actor: HitlActor = {
      kind: "user",
      userId: "u-1",
      label: "Test User",
    };

    const first = await respondToHitl(
      {
        runId,
        hitlRequestId: childHitlRequestIds[0],
        body: { optionId: "postgres" },
      },
      actor,
      { db },
    );
    const replay = await respondToHitl(
      {
        runId,
        hitlRequestId: childHitlRequestIds[0],
        body: { optionId: "postgres" },
      },
      actor,
      { db },
    );

    expect(first.status).toBe(200);
    expect(replay.status).toBe(200);

    const [child] = await (db as any)
      .select()
      .from(schema.hitlRequests)
      .where(eq(schema.hitlRequests.id, childHitlRequestIds[0]));
    const events = await (db as any)
      .select()
      .from(schema.webhookEvents)
      .where(eq(schema.webhookEvents.runId, runId));
    const childEvents = events.filter(
      (event: { type: string; data: { hitlRequestId?: string } }) =>
        event.type === "hitl.responded" &&
        event.data.hitlRequestId === childHitlRequestIds[0],
    );

    expect(child.response).toEqual({ optionId: "postgres" });
    expect(child.respondedAt).toBeInstanceOf(Date);
    expect(childEvents).toHaveLength(1);
    expect(childEvents[0].data).toEqual({
      hitlRequestId: childHitlRequestIds[0],
      kind: "decision_request",
      via: "user",
      planReview: {
        parentHitlRequestId,
        sourceArtifactId,
        decisionId: "database",
        remainingDecisionCount: 1,
        state: "awaiting-decisions",
      },
    });
    expect(JSON.stringify(childEvents[0].data)).not.toContain("postgres");
    expect(JSON.stringify(childEvents[0].data)).not.toContain(
      "Which database should store review answers?",
    );
  });

  it("replays a committed plan-review handoff after a process restart", async () => {
    const projectId = await seedProject("test-plan-review-recovery");
    const runId = await seedRun(projectId);
    const { parentHitlRequestId, childHitlRequestIds, sourceArtifactId } =
      await seedPlanReviewHitls(runId);
    const parentResponse = {
      decision: "rework",
      workspacePolicy: "keep",
      comments: "",
      plan_answers: {
        schemaVersion: 1,
        sourceArtifactId,
        answers: [
          { decisionId: "database", optionId: "postgres" },
          { decisionId: "resume", optionId: "graph" },
        ],
      },
    };

    await (db as any)
      .update(schema.hitlRequests)
      .set({
        response: parentResponse,
        decision: "rework",
        workspacePolicy: "keep",
      })
      .where(eq(schema.hitlRequests.id, parentHitlRequestId));
    await (db as any)
      .update(schema.hitlRequests)
      .set({ response: { optionId: "postgres" }, respondedAt: new Date() })
      .where(eq(schema.hitlRequests.id, childHitlRequestIds[0]));
    await (db as any)
      .update(schema.hitlRequests)
      .set({ response: { optionId: "graph" } })
      .where(eq(schema.hitlRequests.id, childHitlRequestIds[1]));

    await expect(
      reconcilePlanReviewDecisionHandoffs({ db }),
    ).resolves.toBeGreaterThanOrEqual(1);

    const rows = await (db as any)
      .select()
      .from(schema.hitlRequests)
      .where(eq(schema.hitlRequests.runId, runId));
    const parent = rows.find(
      (row: { id: string }) => row.id === parentHitlRequestId,
    );
    const finalChild = rows.find(
      (row: { id: string }) => row.id === childHitlRequestIds[1],
    );
    const inputPath = join(
      runtimeRoot,
      ".maister",
      "test-plan-review-recovery",
      "runs",
      runId,
      "input-review_plan.json",
    );

    expect(parent.respondedAt).toBeInstanceOf(Date);
    expect(finalChild.respondedAt).toBeInstanceOf(Date);
    await expect(readFile(inputPath, "utf8")).resolves.toContain(
      '"decision": "rework"',
    );
    await vi.waitFor(() => expect(runFlow).toHaveBeenCalledWith(runId));
  });

  it("skips historical answered rows when recovering a current plan-review handoff", async () => {
    const projectId = await seedProject("test-plan-review-recovery-priority");
    const runId = await seedRun(projectId);
    const { parentHitlRequestId, childHitlRequestIds, sourceArtifactId } =
      await seedPlanReviewHitls(runId);
    const parentResponse = {
      decision: "rework",
      workspacePolicy: "keep",
      comments: "",
      plan_answers: {
        schemaVersion: 1,
        sourceArtifactId,
        answers: [
          { decisionId: "database", optionId: "postgres" },
          { decisionId: "resume", optionId: "graph" },
        ],
      },
    };

    const staleArtifactIds = Array.from({ length: 25 }, () => randomUUID());

    await (db as any).insert(schema.artifactInstances).values(
      staleArtifactIds.map((id, index) => ({
        id,
        runId,
        artifactDefId: "plan-review",
        nodeId: "improve",
        attempt: index + 2,
        kind: "plan",
        producer: "runner",
        locator: { kind: "file", path: `artifacts/stale-${index}.json` },
        validity: "stale",
      })),
    );
    await (db as any).insert(schema.hitlRequests).values([
      ...Array.from({ length: 25 }, (_, index) => ({
        id: randomUUID(),
        runId,
        stepId: `historic-${index}`,
        kind: "human",
        prompt: "Historical review",
        schema: { review: true },
        response: { decision: "approve" },
        createdAt: new Date(0),
      })),
      ...staleArtifactIds.map((staleArtifactId, index) => ({
        id: randomUUID(),
        runId,
        stepId: "review_plan",
        kind: "human",
        prompt: "Historical plan review",
        schema: {
          planReview: {
            sourceArtifactId: staleArtifactId,
            answersVar: "plan_answers",
            decisions: [],
            assumptions: [],
          },
        },
        response: { decision: "rework" },
        createdAt: new Date(index),
      })),
    ]);
    await (db as any)
      .update(schema.hitlRequests)
      .set({
        response: parentResponse,
        decision: "rework",
        workspacePolicy: "keep",
      })
      .where(eq(schema.hitlRequests.id, parentHitlRequestId));
    await (db as any)
      .update(schema.hitlRequests)
      .set({ response: { optionId: "postgres" }, respondedAt: new Date() })
      .where(eq(schema.hitlRequests.id, childHitlRequestIds[0]));
    await (db as any)
      .update(schema.hitlRequests)
      .set({ response: { optionId: "graph" } })
      .where(eq(schema.hitlRequests.id, childHitlRequestIds[1]));

    await expect(
      reconcilePlanReviewDecisionHandoffs({ db }),
    ).resolves.toBeGreaterThanOrEqual(1);
    await vi.waitFor(() => expect(runFlow).toHaveBeenCalledWith(runId));
  });

  it("reclaims an already-delivered handoff after a process restart", async () => {
    const projectId = await seedProject("test-plan-review-resume-recovery");
    const runId = await seedRun(projectId);
    const { parentHitlRequestId, childHitlRequestIds, sourceArtifactId } =
      await seedPlanReviewHitls(runId);
    const parentResponse = {
      decision: "rework",
      workspacePolicy: "keep",
      comments: "",
      plan_answers: {
        schemaVersion: 1,
        sourceArtifactId,
        answers: [
          { decisionId: "database", optionId: "postgres" },
          { decisionId: "resume", optionId: "graph" },
        ],
      },
    };

    await (db as any)
      .update(schema.hitlRequests)
      .set({
        response: parentResponse,
        decision: "rework",
        workspacePolicy: "keep",
        respondedAt: new Date(),
      })
      .where(eq(schema.hitlRequests.id, parentHitlRequestId));
    await (db as any)
      .update(schema.hitlRequests)
      .set({ response: { optionId: "postgres" }, respondedAt: new Date() })
      .where(eq(schema.hitlRequests.id, childHitlRequestIds[0]));
    await (db as any)
      .update(schema.hitlRequests)
      .set({ response: { optionId: "graph" }, respondedAt: new Date() })
      .where(eq(schema.hitlRequests.id, childHitlRequestIds[1]));

    await expect(
      reconcilePlanReviewDecisionHandoffs({ db }),
    ).resolves.toBeGreaterThanOrEqual(1);
    await vi.waitFor(() => expect(runFlow).toHaveBeenCalledWith(runId));
  });

  it("queues an idle recovered handoff at the flow concurrency cap", async () => {
    process.env.MAISTER_MAX_CONCURRENT_RUNS = "1";
    const projectId = await seedProject("test-plan-review-idle-cap");
    const runId = await seedRun(projectId);

    await seedRun(projectId);
    const { parentHitlRequestId, childHitlRequestIds, sourceArtifactId } =
      await seedPlanReviewHitls(runId);
    const parentResponse = {
      decision: "rework",
      workspacePolicy: "keep",
      comments: "",
      plan_answers: {
        schemaVersion: 1,
        sourceArtifactId,
        answers: [
          { decisionId: "database", optionId: "postgres" },
          { decisionId: "resume", optionId: "graph" },
        ],
      },
    };

    await (db as any)
      .update(schema.runs)
      .set({ status: "NeedsInputIdle" })
      .where(eq(schema.runs.id, runId));
    await (db as any)
      .update(schema.hitlRequests)
      .set({
        response: parentResponse,
        decision: "rework",
        workspacePolicy: "keep",
        respondedAt: new Date(),
      })
      .where(eq(schema.hitlRequests.id, parentHitlRequestId));
    await (db as any)
      .update(schema.hitlRequests)
      .set({ response: { optionId: "postgres" }, respondedAt: new Date() })
      .where(eq(schema.hitlRequests.id, childHitlRequestIds[0]));
    await (db as any)
      .update(schema.hitlRequests)
      .set({ response: { optionId: "graph" }, respondedAt: new Date() })
      .where(eq(schema.hitlRequests.id, childHitlRequestIds[1]));

    await expect(
      reconcilePlanReviewDecisionHandoffs({ db }),
    ).resolves.toBeGreaterThanOrEqual(1);

    const [recoveredRun] = await (db as any)
      .select({
        resumeRequestedAt: schema.runs.resumeRequestedAt,
        status: schema.runs.status,
      })
      .from(schema.runs)
      .where(eq(schema.runs.id, runId));

    expect(recoveredRun.status).toBe("NeedsInputIdle");
    expect(recoveredRun.resumeRequestedAt).toBeInstanceOf(Date);
    expect(runFlow).not.toHaveBeenCalledWith(runId);

    // A second pass at the same cap keeps the run's place: the FIFO key is
    // coalesced, never re-stamped (D-M4, the flow site).
    await new Promise((resolve) => setTimeout(resolve, 20));
    await reconcilePlanReviewDecisionHandoffs({ db });
    const [requeued] = await (db as any)
      .select({ resumeRequestedAt: schema.runs.resumeRequestedAt })
      .from(schema.runs)
      .where(eq(schema.runs.id, runId));

    expect(requeued.resumeRequestedAt.getTime()).toBe(
      recoveredRun.resumeRequestedAt.getTime(),
    );
  });

  it("serializes a parent rework against a simultaneous child answer", async () => {
    const projectId = await seedProject("test-plan-review-parent-race");
    const runId = await seedRun(projectId);
    const { parentHitlRequestId, childHitlRequestIds } =
      await seedPlanReviewHitls(runId);
    const actor: HitlActor = {
      kind: "user",
      userId: "u-1",
      label: "Test User",
    };

    const outcomes = await Promise.allSettled([
      respondToHitl(
        {
          runId,
          hitlRequestId: parentHitlRequestId,
          body: { response: { decision: "rework", comments: "Start over" } },
        },
        actor,
        { db },
      ),
      respondToHitl(
        {
          runId,
          hitlRequestId: childHitlRequestIds[0],
          body: { optionId: "postgres" },
        },
        actor,
        { db },
      ),
    ]);
    const parentOutcome = outcomes[0];
    const childOutcome = outcomes[1];

    expect(parentOutcome).toMatchObject({ status: "fulfilled" });
    expect(
      childOutcome.status === "fulfilled" ||
        (childOutcome.status === "rejected" &&
          childOutcome.reason.code === "CONFLICT"),
    ).toBe(true);

    const rows = await (db as any)
      .select()
      .from(schema.hitlRequests)
      .where(eq(schema.hitlRequests.runId, runId));
    const parent = rows.find(
      (row: { id: string }) => row.id === parentHitlRequestId,
    );
    const children = rows.filter(
      (row: { kind: string }) => row.kind === "decision_request",
    );

    expect(parent.response).toMatchObject({
      decision: "rework",
      comments: "Start over",
    });
    expect(parent.respondedAt).toBeInstanceOf(Date);
    expect(
      children.every(
        (child: { respondedAt: Date | null }) =>
          child.respondedAt instanceof Date,
      ),
    ).toBe(true);
  });

  // A rework that re-asks an answered decision opens that child already
  // answered (runner-graph `carryPlanReviewAnswers`). The service treats it as
  // any other answered sibling.
  async function keepAnswer(
    childHitlRequestId: string,
    optionId: string,
  ): Promise<void> {
    const [child] = await (db as any)
      .select()
      .from(schema.hitlRequests)
      .where(eq(schema.hitlRequests.id, childHitlRequestId));

    await (db as any)
      .update(schema.hitlRequests)
      .set({
        response: { optionId },
        respondedAt: new Date(),
        schema: {
          ...child.schema,
          carriedFrom: {
            hitlRequestId: "previous-round",
            sourceArtifactId: "previous-review",
          },
        },
      })
      .where(eq(schema.hitlRequests.id, childHitlRequestId));
  }

  it("reworks with a kept answer once the one open decision is answered", async () => {
    const projectId = await seedProject("test-plan-review-kept-rework");
    const runId = await seedRun(projectId);
    const { parentHitlRequestId, childHitlRequestIds, sourceArtifactId } =
      await seedPlanReviewHitls(runId);
    const actor: HitlActor = {
      kind: "user",
      userId: "u-1",
      label: "Test User",
    };

    await keepAnswer(childHitlRequestIds[0], "postgres");

    const result = await respondToHitl(
      {
        runId,
        hitlRequestId: childHitlRequestIds[1],
        body: { optionId: "graph" },
      },
      actor,
      { db },
    );
    const [parent] = await (db as any)
      .select()
      .from(schema.hitlRequests)
      .where(eq(schema.hitlRequests.id, parentHitlRequestId));

    expect(result.status).toBe(202);
    expect(parent.response).toMatchObject({
      decision: "rework",
      plan_answers: {
        sourceArtifactId,
        answers: [
          { decisionId: "database", optionId: "postgres" },
          { decisionId: "resume", optionId: "graph" },
        ],
      },
    });
  });

  it("approves a round whose decisions all kept their answers", async () => {
    const projectId = await seedProject("test-plan-review-kept-approve");
    const runId = await seedRun(projectId);
    const { parentHitlRequestId, childHitlRequestIds } =
      await seedPlanReviewHitls(runId);
    const actor: HitlActor = {
      kind: "user",
      userId: "u-1",
      label: "Test User",
    };

    await keepAnswer(childHitlRequestIds[0], "postgres");
    await keepAnswer(childHitlRequestIds[1], "graph");

    await respondToHitl(
      {
        runId,
        hitlRequestId: parentHitlRequestId,
        body: { response: { decision: "approve", comments: "" } },
      },
      actor,
      { db },
    );
    const [parent] = await (db as any)
      .select()
      .from(schema.hitlRequests)
      .where(eq(schema.hitlRequests.id, parentHitlRequestId));

    expect(parent.respondedAt).toBeInstanceOf(Date);
    expect(parent.response).toMatchObject({
      decision: "approve",
      plan_answers: {
        answers: [
          { decisionId: "database", optionId: "postgres" },
          { decisionId: "resume", optionId: "graph" },
        ],
      },
      acceptedAssumptions: [
        {
          assumptionId: "scope",
          defaultDecision: { id: "default", label: "Keep scope" },
        },
      ],
    });
  });
});

// C2 (review 2026-09-27): `responded_at` says a permission is no longer
// pending, not that its answer reached the agent. A row closed WITHOUT
// delivery (the live session held no such request, or a boundary settled the
// run first) must refuse an identical retry with that reason — never answer
// "already delivered" and never move the dialog.
describe("respondToHitl — an answer closed without delivery is never 'already delivered'", () => {
  const actor: HitlActor = { kind: "user", userId: "u-1", label: "Test User" };

  async function seedScratchPermission(
    pending: Set<string> | undefined,
  ): Promise<{
    runId: string;
    hitlRequestId: string;
    fake: Awaited<ReturnType<typeof fakeExecutionHosts>>["fake"];
    hosts: Awaited<ReturnType<typeof fakeExecutionHosts>>["hosts"];
  }> {
    const projectId = await seedProject(`c2-${randomUUID().slice(0, 8)}`);
    const runId = randomUUID();
    const executorId = await seedRunner();
    const userId = randomUUID();

    await (db as any)
      .insert(schema.users)
      .values({ id: userId, email: `c2-${userId.slice(0, 8)}@test.local` });
    await (db as any).insert(schema.runs).values({
      id: runId,
      runKind: "scratch",
      projectId,
      runnerId: executorId,
      capabilityAgent: "claude",
      runnerSnapshot: testRunnerSnapshot(executorId),
      status: "NeedsInput",
      flowVersion: "scratch",
    });
    await (db as any).insert(schema.scratchRuns).values({
      runId,
      projectId,
      createdByUserId: userId,
      visibility: "project",
      initialPrompt: "do the thing",
      baseBranch: "main",
      baseCommit: "deadbeef",
      dialogStatus: "NeedsInput",
    });
    const hitlRequestId = await seedPermissionHitl(runId, "scratch");
    const { hosts, fake } = await fakeExecutionHosts(db, { runId });

    fake.sessions.set("sup-1", {
      sessionId: "sup-1",
      runId,
      stepId: "scratch",
      acpSessionId: "acp-1",
      executionWorkspaceId: "ws_seeded",
      assignmentEpoch: 1,
      createdByCommandId: "seeded",
      status: "live",
      pending,
    });

    return { runId, hitlRequestId, fake, hosts };
  }

  async function stateOf(runId: string, hitlRequestId: string) {
    const [run] = await (db as any)
      .select({ status: schema.runs.status })
      .from(schema.runs)
      .where(eq(schema.runs.id, runId));
    const [scratch] = await (db as any)
      .select({ dialogStatus: schema.scratchRuns.dialogStatus })
      .from(schema.scratchRuns)
      .where(eq(schema.scratchRuns.runId, runId));
    const [row] = await (db as any)
      .select()
      .from(schema.hitlRequests)
      .where(eq(schema.hitlRequests.id, hitlRequestId));

    return {
      runStatus: run.status as string,
      dialogStatus: scratch.dialogStatus as string,
      row,
    };
  }

  // The turn moved on after the close: what the scratch projector writes when
  // the turn completes.
  async function turnCompleted(runId: string) {
    await (db as any)
      .update(schema.scratchRuns)
      .set({ dialogStatus: "WaitingForUser" })
      .where(eq(schema.scratchRuns.runId, runId));
    await (db as any)
      .update(schema.runs)
      .set({ status: "Running" })
      .where(eq(schema.runs.id, runId));
  }

  function answer(
    runId: string,
    hitlRequestId: string,
    hosts: Awaited<ReturnType<typeof fakeExecutionHosts>>["hosts"],
  ) {
    return respondToHitl(
      { runId, hitlRequestId, body: { optionId: "allow" } },
      actor,
      { db, executionHosts: hosts },
    );
  }

  it("IT-EDGE-EXTH-03 an identical retry after permission_not_pending is refused the same way and leaves a finished turn's dialog alone", async () => {
    const { runId, hitlRequestId, hosts } = await seedScratchPermission(
      new Set(),
    );
    const first = await answer(runId, hitlRequestId, hosts);

    expect(first.status).toBe(410);
    const closed = await stateOf(runId, hitlRequestId);

    expect(closed.row.respondedAt).toBeInstanceOf(Date);
    expect(closed.row).toMatchObject({
      acceptedId: expect.any(String), answerAcceptedAt: expect.any(Date), closedUndeliveredAt: expect.any(Date),
      deliveryAttemptCount: 1, lastDeliveryErrorReason: "permission_not_pending",
    });
    expect(closed.row.response).toMatchObject({
      optionId: "allow",
      _closed: { reason: "permission_not_pending" },
    });
    await turnCompleted(runId);

    const retry = await answer(runId, hitlRequestId, hosts);

    expect(retry.status).toBe(410);
    await expect(retry.json()).resolves.toMatchObject({
      code: "HITL_TIMEOUT",
      details: { reason: "permission_not_pending" },
    });
    expect(await stateOf(runId, hitlRequestId)).toMatchObject({
      runStatus: "Running",
      dialogStatus: "WaitingForUser",
    });
  });

  it("a boundary that closes the row while the delivery is in flight answers session_ended, not 'delivered'", async () => {
    const { runId, hitlRequestId, hosts, fake } =
      await seedScratchPermission(undefined);
    const { closeOpenScratchPermissions } =
      await import("@/lib/scratch-runs/open-permissions");

    // The scratch crash projection lands between the claim and the host's
    // answer: it closes the row, and the host no longer holds the session.
    fake.onCall("deliverInput", async () => {
      await (db as unknown as ExecutionDb).transaction((tx) =>
        closeOpenScratchPermissions(tx, runId, new Date()),
      );
      fake.sessions.get("sup-1")!.status = "exited";
    });
    const res = await answer(runId, hitlRequestId, hosts);

    expect(res.status).toBe(409);
    await expect(res.json()).resolves.toMatchObject({
      code: "CONFLICT",
      details: { reason: "session_ended" },
    });
    expect((await stateOf(runId, hitlRequestId)).row.response).toMatchObject({
      optionId: "allow",
      _closed: { reason: "session_ended" },
    });
  });

  // The boundaries that close a row usually end the run too: the retry must
  // still answer the close reason, not the generic terminal refusal.
  it("a retry after the crash settled the run still answers session_ended", async () => {
    const { runId, hitlRequestId, hosts, fake } =
      await seedScratchPermission(undefined);
    const { closeOpenScratchPermissions } =
      await import("@/lib/scratch-runs/open-permissions");

    fake.onCall("deliverInput", async () => {
      await (db as unknown as ExecutionDb).transaction((tx) =>
        closeOpenScratchPermissions(tx, runId, new Date()),
      );
      fake.sessions.get("sup-1")!.status = "exited";
    });
    expect((await answer(runId, hitlRequestId, hosts)).status).toBe(409);
    await (db as any)
      .update(schema.runs)
      .set({ status: "Crashed" })
      .where(eq(schema.runs.id, runId));
    await (db as any)
      .update(schema.scratchRuns)
      .set({ dialogStatus: "Crashed" })
      .where(eq(schema.scratchRuns.runId, runId));

    const retry = await answer(runId, hitlRequestId, hosts);

    expect(retry.status).toBe(409);
    await expect(retry.json()).resolves.toMatchObject({
      code: "CONFLICT",
      details: { reason: "session_ended" },
    });
  });

  it("a retry of an answer the checkpointed permission rejected answers the terminal 410 on the Failed run", async () => {
    const projectId = await seedProject(`c2-${randomUUID().slice(0, 8)}`);
    const runId = await seedRun(projectId);
    const hitlRequestId = await seedPermissionHitl(runId);
    const rejectedAt = new Date();
    const { closedAnswerResponse } = await import("@/lib/hitl-closed-answer");

    await (db as any)
      .update(schema.hitlRequests)
      .set({ response: { optionId: "allow" }, respondedAt: rejectedAt })
      .where(eq(schema.hitlRequests.id, hitlRequestId));
    await (db as any)
      .update(schema.hitlRequests)
      .set({ response: closedAnswerResponse("delivery_rejected", rejectedAt) })
      .where(eq(schema.hitlRequests.id, hitlRequestId));
    await (db as any)
      .update(schema.runs)
      .set({ status: "Failed" })
      .where(eq(schema.runs.id, runId));
    // Its closer cancelled the row's assignment too: the refusal must still
    // name the close reason, not the assignment's state.
    await (db as any).insert(schema.assignments).values({
      projectId,
      runId,
      hitlRequestId,
      actionKind: "permission",
      status: "cancelled",
      title: "Allow this action?",
    });
    const { hosts } = await fakeExecutionHosts(db, { runId });

    const retry = await answer(runId, hitlRequestId, hosts);

    expect(retry.status).toBe(410);
    await expect(retry.json()).resolves.toMatchObject({
      code: "HITL_TIMEOUT",
      details: { reason: "permission_delivery_rejected" },
      terminal: true,
    });
  });

  it("a retry of a flow request closed before anyone answered it answers not_awaiting_input, not its cancelled assignment", async () => {
    const projectId = await seedProject(`c2-${randomUUID().slice(0, 8)}`);
    const runId = await seedRun(projectId);
    // A crash boundary closed it unanswered, and cancelled its assignment.
    const hitlRequestId = await seedPermissionHitl(runId, "plan", new Date());

    await (db as any)
      .update(schema.runs)
      .set({ status: "Crashed" })
      .where(eq(schema.runs.id, runId));
    await (db as any).insert(schema.assignments).values({
      projectId,
      runId,
      hitlRequestId,
      actionKind: "permission",
      status: "cancelled",
      title: "Allow this action?",
    });
    const { hosts } = await fakeExecutionHosts(db, { runId });

    await expect(answer(runId, hitlRequestId, hosts)).rejects.toMatchObject({
      code: "CONFLICT",
      details: { reason: "not_awaiting_input" },
    });
  });

  it("a stale retry of a DELIVERED answer is 200 but never moves a dialog that has moved on", async () => {
    const { runId, hitlRequestId, hosts } = await seedScratchPermission(
      new Set(["req-1"]),
    );

    expect((await answer(runId, hitlRequestId, hosts)).status).toBe(200);
    expect(await stateOf(runId, hitlRequestId)).toMatchObject({
      runStatus: "Running",
      dialogStatus: "Running",
    });
    await turnCompleted(runId);

    expect((await answer(runId, hitlRequestId, hosts)).status).toBe(200);
    expect(await stateOf(runId, hitlRequestId)).toMatchObject({
      runStatus: "Running",
      dialogStatus: "WaitingForUser",
    });
  });

  it("a stale retry of a delivered answer never unblocks the NEXT pending request's dialog", async () => {
    const { runId, hitlRequestId, hosts } = await seedScratchPermission(
      new Set(["req-1"]),
    );

    expect((await answer(runId, hitlRequestId, hosts)).status).toBe(200);
    // The turn went on and asked again: a second request is open.
    await seedPermissionHitl(runId, "scratch");
    await (db as any)
      .update(schema.scratchRuns)
      .set({ dialogStatus: "NeedsInput" })
      .where(eq(schema.scratchRuns.runId, runId));
    await (db as any)
      .update(schema.runs)
      .set({ status: "NeedsInput" })
      .where(eq(schema.runs.id, runId));

    expect((await answer(runId, hitlRequestId, hosts)).status).toBe(200);
    expect(await stateOf(runId, hitlRequestId)).toMatchObject({
      runStatus: "NeedsInput",
      dialogStatus: "NeedsInput",
    });
  });
});
