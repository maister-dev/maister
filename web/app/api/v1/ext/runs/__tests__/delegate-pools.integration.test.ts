import { type NodePgDatabase } from "drizzle-orm/node-postgres";
import { Pool } from "pg";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  onTestFinished,
  describe,
  expect,
  it,
  vi,
} from "vitest";

import { bindQueuedDelegationResponse } from "@/test-support/queued-delegation";
import {
  delegateRequest,
  type DelegationSeedCtx,
  startGitDelegationCase,
  seedAgent,
  seedChildRun,
  seedFlow,
  seedOrchestratorRun,
  seedTask,
} from "@/test-support/delegation-seed";
import { fakeExecutionHosts } from "@/test-support/fake-execution-host";
import {
  startMainPostgresTestDbTemplate,
  type PostgresTestDbTemplate,
} from "@/test-support/pg-container";

// ADR-163 REQ-17: global concurrency accounting is preserved — a FLOW child
// draws MAISTER_MAX_CONCURRENT_RUNS and an AGENT child MAISTER_MAX_CONCURRENT_AGENTS.
// Two budgets, one tree. Only the per-orchestrator FAN-OUT cap is shared.
//
// The scheduler is deliberately NOT mocked here (unlike the flow-arm suite):
// the whole point is the real admission + promote path. Session spawn is stubbed
// at the session driver and via promoteNextPending's injected `runFlow`.

let template: PostgresTestDbTemplate;
let pool: Pool;
let db: NodePgDatabase;
let ctx: DelegationSeedCtx;

const dispatchAgent = vi.hoisted(() =>
  vi.fn<typeof import("@/lib/agents/session-driver").startAgentSession>(
    async () => undefined,
  ),
);

vi.mock("@/lib/db/client", () => ({ getDb: () => db }));
vi.mock("@/lib/supervisor-client", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/lib/supervisor-client")>();

  return {
    ...actual,
    checkSupervisorHealth: vi.fn(async () => ({ kind: "available" as const })),
    listSessions: vi.fn(async () => []),
    deleteSession: vi.fn(async () => undefined),
  };
});
vi.mock("@/lib/flows/runner", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/flows/runner")>();

  return { ...actual, runFlow: vi.fn(async () => undefined) };
});
vi.mock("@/lib/agents/session-driver", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/agents/session-driver")>();

  return { ...actual, startAgentSession: dispatchAgent };
});

let issueOrchestratorRunToken: typeof import("@/lib/agents/tokens").issueOrchestratorRunToken;
let delegatePost: typeof import("@/app/api/v1/ext/runs/delegate/route").POST;

beforeAll(async () => {
  template = await startMainPostgresTestDbTemplate({
    databaseName: "ext_delegate_pools_test",
  });

  ({ issueOrchestratorRunToken } = await import("@/lib/agents/tokens"));
  const delegatePostEndpoint = (
    await import("@/app/api/v1/ext/runs/delegate/route")
  ).POST;

  delegatePost = async (request, context) =>
    bindQueuedDelegationResponse(
      db as unknown as import("@/lib/execution-host/db").Db,
      await delegatePostEndpoint(request, context),
    );
}, 180_000);

afterAll(async () => {
  await template?.stop();
});

let parentRunId: string;
let secret: string;

beforeEach(async () => {
  dispatchAgent.mockClear();
  ctx = await startGitDelegationCase(template);
  db = ctx.db;
  pool = ctx.pool;
  // ADR-166: every launch places the run on the local execution host.
  const { fake } = await fakeExecutionHosts(db);

  onTestFinished(() => fake.waitForCanonicalEvents());

  await seedFlow(ctx, { flowRefId: "delegated-flow" });

  const orchestrator = await seedAgent(ctx, { id: "orchestrator" });
  const task = await seedTask(ctx);

  ({ runId: parentRunId, secret } = await seedOrchestratorRun(ctx, {
    orchestratorAgentId: orchestrator,
    taskId: task.id,
    issueToken: issueOrchestratorRunToken,
  }));
});

afterEach(() => {
  vi.unstubAllEnvs();
});

async function statusOf(runId: string): Promise<string> {
  return (
    await pool.query(`SELECT "status" FROM "runs" WHERE "id" = $1`, [runId])
  ).rows[0].status;
}

describe("delegated children draw their own pool (ADR-163 REQ-17)", () => {
  it("a saturated FLOW pool parks the child Pending; freeing a slot promotes it", async () => {
    vi.stubEnv("MAISTER_MAX_CONCURRENT_RUNS", "2");

    // The real Flow coordinator holds one slot; an unrelated Flow occupies the
    // second. The child's fanout limit is independent of this saturated pool.
    const hogTask = await seedTask(ctx, { title: "hog" });
    const hogRunId = await seedChildRun(ctx, {
      parentRunId,
      runKind: "flow",
      status: "Running",
      taskId: hogTask.id,
    });

    await pool.query(
      `UPDATE "runs" SET "parent_run_id" = NULL, "root_run_id" = NULL WHERE "id" = $1`,
      [hogRunId],
    );
    expect(
      (
        await pool.query(
          "SELECT count(*)::int AS n FROM runs WHERE run_kind='flow' AND status='Running'",
        )
      ).rows[0].n,
    ).toBe(2);

    const res = await delegatePost(
      delegateRequest(secret, {
        target: { flowId: "delegated-flow" },
        mode: "run",
        prompt: "queue behind the hog",
      }),
      {},
    );

    expect(res.status).toBe(202);
    const receipt = await res.json();

    expect(receipt).toMatchObject({
      accepted: true,
      childRunId: null,
      runId: null,
      status: "Queued",
    });
    expect(
      (
        await pool.query("SELECT count(*)::int n FROM runs WHERE task_id=$1", [
          receipt.childTaskId,
        ])
      ).rows[0].n,
    ).toBe(0);

    // Free the slot and drive the FLOW pool's queue.
    await pool.query(`UPDATE "runs" SET "status" = 'Done' WHERE "id" = $1`, [
      hogRunId,
    ]);

    const { prepareTaskLaunchIntent } =
      await import("@/lib/tasks/launch-dispatch");
    const bound = await prepareTaskLaunchIntent(
      db as unknown as import("@/lib/execution-host/db").Db,
      receipt.intentId,
    );

    if (!bound.runId)
      throw new Error(`Capacity release did not bind: ${bound.reason}`);
    const childRunId = bound.runId;

    expect(await statusOf(childRunId)).toBe("Pending");

    const { promoteNextPending } = await import("@/lib/scheduler");
    const promoted = await promoteNextPending({
      db,
      pool: "flow",
      runFlow: () => undefined,
    });

    expect(promoted.promotedRunId).toBe(childRunId);
    expect(await statusOf(childRunId)).toBe("Running");
  }, 60_000);

  it("an AGENT sibling is admitted against the AGENT pool while the FLOW pool is full", async () => {
    vi.stubEnv("MAISTER_MAX_CONCURRENT_RUNS", "1");
    vi.stubEnv("MAISTER_MAX_CONCURRENT_AGENTS", "3");

    // The Flow parent itself fills this one-slot pool; no extra over-cap Run
    // is needed to prove the independent agent pool can still admit its child.
    expect(await statusOf(parentRunId)).toBe("Running");

    const worker = await seedAgent(ctx, { id: "worker" });
    const res = await delegatePost(
      delegateRequest(secret, {
        target: { agentId: worker },
        mode: "run",
        prompt: "different budget",
      }),
      {},
    );

    expect(res.status).toBe(202);
    const { childRunId } = (await res.json()) as { childRunId: string };

    // The flow pool is full and the agent pool is not — the agent child starts.
    expect(await statusOf(childRunId)).toBe("Running");
    expect(dispatchAgent.mock.calls.map(([id]) => id)).toEqual([childRunId]);
  }, 60_000);
});
