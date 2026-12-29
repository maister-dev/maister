import type { DomainEventRow } from "@/lib/db/schema";

import { randomUUID } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";

import { type NodePgDatabase } from "drizzle-orm/node-postgres";
import { NextRequest } from "next/server";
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
import { eq } from "drizzle-orm";

import {
  bindQueuedDelegationResponse,
  commitDelegatedDispatchForRunChecks,
} from "@/test-support/queued-delegation";
import {
  countRows,
  delegateRequest,
  enrollNativeDelegationParent,
  type DelegationSeedCtx,
  startGitDelegationCase,
  seedAgent,
  seedChildRun,
  seedFlow,
  seedOrchestratorRun,
  seedTask,
} from "@/test-support/delegation-seed";
import {
  createFakeExecutionHost,
  fakeExecutionHosts,
  memoryExecutionHosts,
} from "@/test-support/fake-execution-host";
import {
  startMainPostgresTestDbTemplate,
  type PostgresTestDbTemplate,
} from "@/test-support/pg-container";
import { runs } from "@/lib/db/schema";
import { resolveEffectiveAgentDefinition } from "@/lib/agents/effective";
import { buildAgentPrompt, launchAgentRun } from "@/lib/agents/launch";

let template: PostgresTestDbTemplate;
let pool: Pool;
let db: NodePgDatabase;
let ctx: DelegationSeedCtx;

vi.mock("@/lib/db/client", () => ({ getDb: () => db }));
vi.mock(
  import("@/lib/scheduler/start-allocated-run"),
  () => import("@/test-support/queued-allocated-run"),
);
// ADR-166 (strict): the wire client no longer exports a bare `deleteSession`;
// the fake host's `session.delete` is routed to this spy instead.
const deleteSessionSpy = vi.hoisted(() =>
  vi.fn(async (_sessionId: string) => undefined),
);

vi.mock("@/lib/supervisor-client", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/lib/supervisor-client")>();

  return {
    ...actual,
    checkSupervisorHealth: vi.fn(async () => ({ kind: "available" as const })),
    listSessions: vi.fn(async () => []),
  };
});

let issueOrchestratorRunToken: typeof import("@/lib/agents/tokens").issueOrchestratorRunToken;
let delegatePost: typeof import("@/app/api/v1/ext/runs/delegate/route").POST;
let reworkPost: typeof import("@/app/api/v1/ext/runs/rework/route").POST;
let cancelPost: typeof import("@/app/api/v1/ext/runs/cancel/route").POST;
let collectPost: typeof import("@/app/api/v1/ext/runs/collect/route").POST;
let messagePost: typeof import("@/app/api/v1/ext/runs/message/route").POST;
let promotePost: typeof import("@/app/api/v1/ext/runs/promote/route").POST;

beforeAll(async () => {
  template = await startMainPostgresTestDbTemplate({
    databaseName: "ext_delegate_flow_arm_test",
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
  ({ POST: reworkPost } = await import("@/app/api/v1/ext/runs/rework/route"));
  ({ POST: cancelPost } = await import("@/app/api/v1/ext/runs/cancel/route"));
  ({ POST: collectPost } = await import("@/app/api/v1/ext/runs/collect/route"));
  ({ POST: messagePost } = await import("@/app/api/v1/ext/runs/message/route"));
  ({ POST: promotePost } = await import("@/app/api/v1/ext/runs/promote/route"));
}, 180_000);

afterAll(async () => {
  await template?.stop();
});

let orchestratorTaskId: string;
let parentRunId: string;
let secret: string;
let flowId: string;

beforeEach(async () => {
  // Observe the same scheduler exports as the cascade, including circular imports.
  const scheduler = await import("@/lib/scheduler");

  vi.spyOn(scheduler, "tryStartRun").mockResolvedValue({
    started: false,
    queuePosition: 1,
  });
  vi.spyOn(scheduler, "promoteNextPending").mockResolvedValue({
    promotedRunId: null,
  });
  ctx = await startGitDelegationCase(template);
  db = ctx.db;
  pool = ctx.pool;
  // ADR-166: every launch places the run on the local execution host; the
  // fake host's session listing + teardown ride this suite's supervisor spies
  // so the wire-level assertions keep their shape.
  const supervisor = await import("@/lib/supervisor-client");
  const fake = createFakeExecutionHost();

  Object.assign(fake.transport, {
    listSessions: () => supervisor.listSessions(),
    deleteSession: async (sessionId: string) => {
      await deleteSessionSpy(sessionId);

      return { outcome: "terminated" as const };
    },
  });
  await fakeExecutionHosts(db, { fake });
  onTestFinished(() => fake.waitForCanonicalEvents());

  ({ flowId } = await seedFlow(ctx, { flowRefId: "delegated-flow" }));

  const orchestrator = await seedAgent(ctx, { id: "orchestrator" });
  const task = await seedTask(ctx);

  orchestratorTaskId = task.id;
  ({ runId: parentRunId, secret } = await seedOrchestratorRun(ctx, {
    orchestratorAgentId: orchestrator,
    taskId: task.id,
    issueToken: issueOrchestratorRunToken,
  }));
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

async function seedFacadeFlow(localId: string): ReturnType<typeof seedFlow> {
  const memberPath = `flows/${localId}`;
  const source = path.join(ctx.agentsRoot, memberPath);
  const seeded = await seedFlow(ctx, {
    flowRefId: localId,
    installedPath: source,
    resolvedRevision: "rev-pkg-1",
  });
  const ref = `test-pkg-f-${localId}`;

  await pool.query("UPDATE package_installs SET manifest=$1 WHERE name='test-pkg'", [
    JSON.stringify({ spec: { flows: [{ id: localId, path: memberPath }] } }),
  ]);
  await pool.query("UPDATE flow_revisions SET source=$1, flow_ref_id=$2 WHERE id=$3", [
    source, ref, seeded.revisionId,
  ]);
  await pool.query(
    `UPDATE flows SET source=$1, flow_ref_id=$2,
      package_install_id=(SELECT id FROM package_installs WHERE name='test-pkg')
      WHERE id=$3`,
    [source, ref, seeded.flowId],
  );

  return seeded;
}

function flowDelegation(overrides: Record<string, unknown> = {}) {
  return {
    target: { flowId: "delegated-flow" },
    mode: "run",
    prompt: "Fix the failing collect endpoint",
    ...overrides,
  };
}

/** The one task the fixture did not seed: the carrier a delegation minted. */
async function carrierTask(): Promise<{ id: string; status: string }> {
  const rows = await pool.query(
    `SELECT "id", "status" FROM "tasks" WHERE "project_id" = $1 AND "id" <> $2`,
    [ctx.projectId, orchestratorTaskId],
  );

  expect(rows.rows).toHaveLength(1);

  return rows.rows[0];
}

async function childRun(runId: string) {
  return (
    await pool.query(
      `SELECT "run_kind", "task_id", "flow_id", "flow_revision_id", "status",
              "parent_run_id", "root_run_id", "launch_mode", "delegation_snapshot"
         FROM "runs" WHERE "id" = $1`,
      [runId],
    )
  ).rows[0];
}

it.each(["message", "rework"] as const)(
  "IT-CBE-06 native %s admits newly consumed sources only to a currently authorized child role",
  async (action) => {
    await enrollNativeDelegationParent(
      ctx,
      parentRunId,
      "test-pkg:orchestrator",
    );
    const agentId = await seedAgent(ctx, { id: `input-${action}` });
    const delegated = await delegatePost(
      delegateRequest(secret, {
        target: { agentId },
        mode: "run",
        prompt: "Original bounded objective",
        ...(action === "message"
          ? { persistent: true, addressableKey: `native-${action}` }
          : { workspace: "worktree" }),
      }),
      {},
    );

    expect(delegated.status).toBe(202);
    const { childRunId } = await delegated.json();

    expect((await childRun(childRunId)).status).toBe("Pending");
    const launch = await import("@/lib/agents/launch");

    if (action === "rework") {
      await pool.query(
        "UPDATE runs SET status='Running',started_at=now() WHERE id=$1",
        [childRunId],
      );
      expect(
        await launch.finalizeAgentRun(childRunId, "Done", { db }),
      ).toMatchObject({ finalized: true, status: "Review" });
    }
    const companyId = (
      await pool.query<{ id: string }>("SELECT id FROM companies")
    ).rows[0]!.id;
    const submittingUser = randomUUID();
    const parentAgent = (
      await pool.query<{ source_agent_id: string }>(
        "SELECT source_agent_id FROM runs WHERE id=$1",
        [parentRunId],
      )
    ).rows[0]!.source_agent_id;

    await pool.query(
      "INSERT INTO users(id,email,role,account_status) VALUES($1,$2,'admin','active')",
      [submittingUser, `${submittingUser}@example.test`],
    );
    await pool.query(
      "INSERT INTO company_grants(company_id,principal_type,principal_id,action,created_by) VALUES($1,'agent',$2,'knowledge:read',$3) ON CONFLICT DO NOTHING",
      [companyId, parentAgent, submittingUser],
    );
    await pool.query(
      "UPDATE agent_project_links SET can_read_brain=true WHERE project_id=$1 AND agent_id=$2",
      [ctx.projectId, agentId],
    );
    await pool.query(
      "UPDATE runs SET knowledge_access=jsonb_set(jsonb_set(knowledge_access,'{restrictions}',(knowledge_access->'restrictions') || $2::jsonb),'{generation}','2') WHERE id=$1",
      [parentRunId, JSON.stringify([{ kind: "company", companyId }])],
    );
    const captures: unknown[] = [];
    const observe = async (): Promise<void> => {
      captures.push(
        (
          await pool.query("SELECT knowledge_access FROM runs WHERE id=$1", [
            childRunId,
          ])
        ).rows[0]!.knowledge_access,
      );
    };
    const message = vi
      .spyOn(launch, "sendAgentMessage")
      .mockImplementation(async () => {
        await observe();

        return {
          childRunId,
          messageId: randomUUID(),
          status: "Pending",
          messageState: "queued",
          delivery: "queued",
        };
      });
    const rework = vi
      .spyOn(launch, "reworkChildRun")
      .mockImplementation(async () => {
        await observe();

        return { childRunId, status: "Running" };
      });
    const route = action === "message" ? messagePost : reworkPost;
    const request = (): NextRequest =>
      new NextRequest(`http://localhost/api/v1/ext/runs/${action}`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${secret}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          childRunId,
          prompt: "Private input based on the newly consumed company source.",
        }),
      });

    try {
      const before = (
        await pool.query("SELECT knowledge_access FROM runs WHERE id=$1", [
          childRunId,
        ])
      ).rows[0]!.knowledge_access;
      const denied = await route(request(), {});

      expect(denied.status).toBe(409);
      expect(captures).toHaveLength(0);
      expect(
        (
          await pool.query("SELECT knowledge_access FROM runs WHERE id=$1", [
            childRunId,
          ])
        ).rows[0]!.knowledge_access,
      ).toEqual(before);
      await pool.query(
        "INSERT INTO company_grants(company_id,principal_type,principal_id,action,created_by) VALUES($1,'agent',$2,'knowledge:read',$3)",
        [companyId, agentId, submittingUser],
      );
      expect((await route(request(), {})).status).toBe(200);
      expect(captures).toEqual([
        expect.objectContaining({
          state: "complete",
          restrictions: expect.arrayContaining([
            { kind: "company", companyId },
          ]),
        }),
      ]);
      await pool.query(
        "UPDATE company_grants SET revoked_at=now() WHERE company_id=$1 AND principal_type='agent' AND principal_id=$2 AND action='knowledge:read'",
        [companyId, agentId],
      );
      expect((await route(request(), {})).status).toBe(409);
      expect(captures).toHaveLength(1);
      await pool.query(
        "INSERT INTO company_grants(company_id,principal_type,principal_id,action,created_by) VALUES($1,'agent',$2,'knowledge:read',$3)",
        [companyId, agentId, submittingUser],
      );
      await pool.query("UPDATE runs SET knowledge_access=NULL WHERE id=$1", [
        childRunId,
      ]);
      const historical = await route(request(), {});

      expect(historical.status).toBe(409);
      expect(await historical.json()).toMatchObject({
        details: { reason: "knowledge_capture_profile_required" },
      });
      expect(
        (
          await pool.query("SELECT knowledge_access FROM runs WHERE id=$1", [
            childRunId,
          ])
        ).rows[0]!.knowledge_access,
      ).toBeNull();
      await pool.query(
        "UPDATE runs SET knowledge_access=$2::jsonb WHERE id=$1",
        [
          childRunId,
          JSON.stringify({
            schemaVersion: 1,
            state: "unknown",
            generation: 1,
            restrictions: [],
          }),
        ],
      );
      const unknown = await route(request(), {});

      expect(unknown.status).toBe(409);
      expect(await unknown.json()).toMatchObject({
        details: { reason: "knowledge_capture_profile_required" },
      });
      expect(captures).toHaveLength(1);
    } finally {
      message.mockRestore();
      rework.mockRestore();
    }
  },
);

it.each(["task", "run"] as const)(
  "IT-CBE-06 native agent mode:%s preserves its private objective through canonical prompt composition",
  async (mode) => {
    await enrollNativeDelegationParent(
      ctx,
      parentRunId,
      "test-pkg:orchestrator",
    );
    const agentId = await seedAgent(ctx, { id: "diagnostic" });
    const privatePrompt = `Inspect a restricted source ${randomUUID()}`;
    const response = await delegatePost(
      delegateRequest(secret, {
        target: { agentId },
        mode,
        prompt: privatePrompt,
        ...(mode === "task" ? { title: "Private objective" } : {}),
      }),
      {},
    );

    expect(response.status).toBe(202);
    const result = await response.json();
    const [run] = await db
      .select()
      .from(runs)
      .where(eq(runs.id, result.childRunId));

    expect(run!.delegationSnapshot).toMatchObject({
      nativeInput: { sourceRunId: parentRunId, prompt: privatePrompt },
    });
    const effective = await resolveEffectiveAgentDefinition(
      { agentId, projectId: ctx.projectId },
      db,
    );

    expect(await buildAgentPrompt(db, effective.parsed, run!)).toContain(
      privatePrompt,
    );
    if (result.childTaskId) {
      const task = (
        await pool.query("SELECT title,prompt FROM tasks WHERE id=$1", [
          result.childTaskId,
        ])
      ).rows[0]!;

      expect(JSON.stringify(task)).not.toContain(privatePrompt);
      await expect(
        launchAgentRun({
          agentId,
          projectId: ctx.projectId,
          taskId: result.childTaskId,
          trigger: { source: "manual" },
          db,
        }),
      ).rejects.toMatchObject({
        code: "PRECONDITION",
        details: { reason: "native_delegation_input_binding_required" },
      });
    }
  },
);

it.each(["task", "run"] as const)(
  "IT-CBE-06 a native Flow-driving specialist mode:%s retains its delegated input and actual parent binding",
  async (mode) => {
    await enrollNativeDelegationParent(
      ctx,
      parentRunId,
      "test-pkg:orchestrator",
    );
    const agentId = await seedAgent(ctx, { id: "driver" });

    await seedFacadeFlow("native-driver-flow");
    const sourcePath = path.join(ctx.agentsRoot, "maister-agents", "driver.md");

    await writeFile(
      sourcePath,
      (await readFile(sourcePath, "utf8")).replace(
        "risk_tier:",
        "flow: native-driver-flow\nrisk_tier:",
      ),
      "utf8",
    );
    const prompt = "Private diagnostic request for a Flow-driving role";
    const response = await delegatePost(
      delegateRequest(secret, { target: { agentId }, mode, prompt }),
      {},
    );

    if (mode === "run") {
      expect(response.status).toBe(422);
      expect(await response.json()).toMatchObject({
        code: "CONFIG",
        details: { reason: "delegation_facade_requires_task" },
      });
      expect(
        (
          await pool.query("SELECT id FROM runs WHERE parent_run_id=$1", [
            parentRunId,
          ])
        ).rows,
      ).toHaveLength(0);
      expect(
        (
          await pool.query("SELECT id FROM tasks WHERE id<>$1", [
            orchestratorTaskId,
          ])
        ).rows,
      ).toHaveLength(0);

      return;
    }
    expect(response.status).toBe(202);
    const result = await response.json();
    const child = await childRun(result.childRunId);

    expect(child.run_kind).toBe("flow");
    expect(child.parent_run_id).toBe(parentRunId);
    expect(child.delegation_snapshot.nativeInput.target).toEqual({
      kind: "agent",
      id: agentId,
    });
    const { loadProjectRun: loadRun } =
      await import("@/lib/flows/graph/runner-core");

    expect((await loadRun(db, result.childRunId)).task.prompt).toBe(prompt);
  },
);

it("IT-CBE-06 native shared-workspace delegation refuses before creating a carrier or child", async () => {
  await enrollNativeDelegationParent(ctx, parentRunId, "test-pkg:orchestrator");
  const agentId = await seedAgent(ctx, { id: "shared-diagnostic" });
  const response = await delegatePost(
    delegateRequest(secret, {
      target: { agentId },
      mode: "task",
      prompt: "Private diagnostic request",
      workspaceMode: "shared",
    }),
    {},
  );

  expect(response.status).toBe(409);
  expect(await response.json()).toMatchObject({
    code: "PRECONDITION",
    details: { reason: "native_shared_workspace_unsupported" },
  });
  expect(
    (
      await pool.query("SELECT id FROM tasks WHERE project_id=$1", [
        ctx.projectId,
      ])
    ).rows,
  ).toHaveLength(1);
  expect(
    (
      await pool.query("SELECT id FROM runs WHERE project_id=$1", [
        ctx.projectId,
      ])
    ).rows,
  ).toHaveLength(1);
});

it.each(["unknown_capture", "oversized_input", "revoked_origin"] as const)(
  "IT-CBE-06 native delegation refuses %s before creating a shared carrier",
  async (failure) => {
    await enrollNativeDelegationParent(
      ctx,
      parentRunId,
      "test-pkg:orchestrator",
    );
    if (failure === "unknown_capture")
      await pool.query(
        "UPDATE runs SET knowledge_access=jsonb_set(knowledge_access,'{state}','\"unknown\"') WHERE id=$1",
        [parentRunId],
      );
    if (failure === "revoked_origin")
      await pool.query(
        "UPDATE agents SET enabled=false WHERE id=(SELECT source_agent_id FROM runs WHERE id=$1)",
        [parentRunId],
      );
    const response = await delegatePost(
      delegateRequest(
        secret,
        flowDelegation({
          prompt:
            failure === "oversized_input"
              ? "x".repeat(32001)
              : "Restricted diagnostic request",
        }),
      ),
      {},
    );

    const expected = {
      unknown_capture: { status: 409, code: "PRECONDITION" },
      oversized_input: { status: 422, code: "CONFIG" },
      revoked_origin: { status: 403, code: "UNAUTHORIZED" },
    }[failure];

    expect(response.status).toBe(expected.status);
    expect(await response.json()).toMatchObject({ code: expected.code });
    expect(
      (
        await pool.query("SELECT id FROM tasks WHERE project_id=$1", [
          ctx.projectId,
        ])
      ).rows,
    ).toHaveLength(1);
    expect(
      (
        await pool.query("SELECT id FROM runs WHERE project_id=$1", [
          ctx.projectId,
        ])
      ).rows,
    ).toHaveLength(1);
  },
);

it("IT-CBE-06 native Flow delegation keeps original input out of shared carrier text and preserves its private launch snapshot", async () => {
  await enrollNativeDelegationParent(ctx, parentRunId, "test-pkg:orchestrator");
  const privatePrompt = `Source-controlled diagnostic request ${randomUUID()}`;
  const privateTitle = `Private finding ${randomUUID()}`;
  const response = await delegatePost(
    delegateRequest(
      secret,
      flowDelegation({ prompt: privatePrompt, title: privateTitle }),
    ),
    {},
  );

  expect(response.status).toBe(202);
  const result = await response.json();
  const carrier = (
    await pool.query(
      "SELECT title,prompt,delegation_spec FROM tasks WHERE id=$1",
      [result.childTaskId],
    )
  ).rows[0]!;

  expect(carrier.title).not.toContain(privateTitle);
  expect(carrier.prompt).not.toContain(privatePrompt);
  const { getTaskDTO } = await import("@/lib/services/tasks");
  const publicTask = await getTaskDTO(result.childTaskId, ctx.projectId, db);

  expect(JSON.stringify(publicTask)).not.toContain(privatePrompt);
  expect(JSON.stringify(publicTask)).not.toContain(privateTitle);
  expect(carrier.delegation_spec).toMatchObject({
    nativeInput: {
      schemaVersion: 1,
      sourceRunId: parentRunId,
      prompt: privatePrompt,
      title: privateTitle,
    },
  });
  const child = await childRun(result.childRunId);

  expect(child.delegation_snapshot).toMatchObject({
    nativeInput: { prompt: privatePrompt, title: privateTitle },
  });
  const { loadProjectRun: loadRun } =
    await import("@/lib/flows/graph/runner-core");
  const loaded = await loadRun(db, result.childRunId);

  expect(loaded.task.prompt).toBe(privatePrompt);
  expect(loaded.task.title).toBe(privateTitle);
  await pool.query(
    "UPDATE runs SET status='Failed',ended_at=now() WHERE id=$1",
    [result.childRunId],
  );
  await pool.query(
    "UPDATE tasks SET status='Backlog',stage='Backlog' WHERE id=$1",
    [result.childTaskId],
  );
  const { launchRun } = await import("@/lib/services/runs");

  await expect(
    launchRun(
      {
        taskId: result.childTaskId,
        flowId,
        parentRunId,
        delegationSnapshot: {
          ...child.delegation_snapshot,
          nativeInput: {
            ...child.delegation_snapshot.nativeInput,
            prompt: "Changed private objective",
          },
        },
      },
      { actorUserId: null, authorize: async () => {} },
      db,
    ),
  ).rejects.toMatchObject({
    code: "PRECONDITION",
    details: { reason: "task_launch_intent_required" },
  });

  await expect(
    launchRun(
      { taskId: result.childTaskId, flowId },
      { actorUserId: null, authorize: async () => {} },
      db,
    ),
  ).rejects.toMatchObject({
    code: "PRECONDITION",
    details: { reason: "task_launch_intent_required" },
  });
  expect(
    (
      await pool.query("SELECT id FROM runs WHERE task_id=$1", [
        result.childTaskId,
      ])
    ).rows,
  ).toHaveLength(1);
});

describe("run_delegate flow arm (ADR-163 REQ-07..REQ-13)", () => {
  it("refuses agent session options for a Flow facade and preserves its governed source on ordinary launch", async () => {
    const facadeAgentId = await seedAgent(ctx, { id: "facade" });

    await writeFile(
      path.join(ctx.agentsRoot, "maister-agents", "facade.md"),
      "---\nname: Facade\ndescription: governed Flow facade\nkind: code_delivery\nworkspace: worktree\nmode: session\ntriggers: [manual]\nrisk_tier: read_only\nflow: facade-flow\n---\nFollow the exact delegated task.\n",
      "utf8",
    );
    await pool.query("UPDATE agents SET workspace = 'worktree' WHERE id = $1", [
      facadeAgentId,
    ]);
    await pool.query(
      `UPDATE agent_project_links SET execution_policy_override = '{"autoApply":"permissions"}', branch_base = 'main' WHERE agent_id = $1 AND project_id = $2`,
      [facadeAgentId, ctx.projectId],
    );
    const packageInstallId = (
      await pool.query(
        "SELECT id FROM package_installs WHERE name = 'test-pkg'",
      )
    ).rows[0].id as string;
    const facadeFlow = await seedFacadeFlow("facade-flow");
    const rawEndpoint = (await import("@/app/api/v1/ext/runs/delegate/route"))
      .POST;
    const request = {
      target: { agentId: facadeAgentId },
      mode: "task",
      prompt: "Use the pinned governed Flow",
    };
    const taskless = await rawEndpoint(
      delegateRequest(secret, { ...request, mode: "run" }),
      {},
    );

    expect(taskless.status).toBe(422);
    expect(await taskless.json()).toMatchObject({
      code: "CONFIG",
      details: { reason: "delegation_facade_requires_task" },
    });
    const refused = await rawEndpoint(
      delegateRequest(secret, {
        ...request,
        persistent: true,
        addressableKey: "session",
      }),
      {},
    );

    expect(refused.status).toBe(422);
    expect(await refused.json()).toMatchObject({
      code: "CONFIG",
      message: expect.stringContaining("persistent"),
    });
    expect(await countRows(ctx, "tasks")).toBe(1);
    expect(
      (await pool.query("SELECT count(*)::int AS n FROM task_launch_intents"))
        .rows[0].n,
    ).toBe(0);

    const response = await rawEndpoint(delegateRequest(secret, request), {});

    expect(response.status).toBe(202);
    const receipt = await response.json();

    expect(receipt).toMatchObject({
      accepted: true,
      runId: null,
      childRunId: null,
    });
    const intent = (
      await pool.query(
        "SELECT settings_snapshot, basis FROM task_launch_intents WHERE id = $1",
        [receipt.intentId],
      )
    ).rows[0];

    expect(intent.basis).toMatchObject({
      kind: "execution_child",
      parent: { parentRunId },
    });
    expect(intent.settings_snapshot).toMatchObject({
      kind: "flow",
      flowId: facadeFlow.flowId,
      baseBranch: "main",
      serverExecution: {
        kind: "delegated_child",
        branchBase: "main",
        execution: {
          agentId: facadeAgentId,
          agentActivity: { agentId: facadeAgentId },
          agentPolicyOverlay: { autoApply: "permissions" },
          packagePin: { packageInstallId },
          parentRunId,
        },
      },
    });
    const { prepareTaskLaunchIntent } =
      await import("@/lib/tasks/launch-dispatch");
    const prepared = await prepareTaskLaunchIntent(
      db as unknown as import("@/lib/execution-host/db").Db,
      receipt.intentId,
    );

    if (!prepared.runId)
      throw new Error(`Facade child did not bind: ${prepared.reason}`);
    const bound = (
      await pool.query(
        "SELECT flow_id, flow_revision_id, parent_run_id, agent_activity_snapshot, execution_policy FROM runs WHERE id = $1",
        [prepared.runId],
      )
    ).rows[0];

    expect(bound).toMatchObject({
      flow_id: facadeFlow.flowId,
      flow_revision_id: facadeFlow.revisionId,
      parent_run_id: parentRunId,
      agent_activity_snapshot: { agentId: facadeAgentId },
      execution_policy: {
        preset: "supervised",
        overrides: { permissions: "auto_approve", humanGate: "stop" },
      },
    });
  });

  it.each(["task", "run"] as const)(
    "mode:%s → a carrier task, a parent_of edge, and a governed flow child",
    async (mode) => {
      const rawEndpoint = (await import("@/app/api/v1/ext/runs/delegate/route"))
        .POST;
      const res = await rawEndpoint(
        delegateRequest(secret, flowDelegation({ mode, title: "Fix collect" })),
        {},
      );

      expect(res.status).toBe(202);
      const json = (await res.json()) as {
        childRunId: string | null;
        childTaskId?: string;
        intentId: string;
        accepted: boolean;
      };

      expect(json).toMatchObject({ accepted: true, childRunId: null });
      const { prepareTaskLaunchIntent } =
        await import("@/lib/tasks/launch-dispatch");
      const prepared = await prepareTaskLaunchIntent(
        db as unknown as import("@/lib/execution-host/db").Db,
        json.intentId,
      );

      if (!prepared.runId)
        throw new Error(`Child intent did not bind: ${prepared.reason}`);

      // D1: BOTH modes mint and link a carrier task, and `childTaskId` is
      // always returned for a flow target — `mode` is not a board switch here.
      expect(json.childTaskId).toBeTruthy();

      const carrier = (
        await pool.query(
          `SELECT "title", "prompt", "flow_id", "launch_mode", "status"
             FROM "tasks" WHERE "id" = $1`,
          [json.childTaskId],
        )
      ).rows[0];

      // REQ-11: the carrier task carries the SELECTED flow, never the
      // orchestrator's (which is NULL in this fixture — an inherited value
      // would show up as null and the assertion would catch it).
      expect(carrier.flow_id).toBe(flowId);
      expect(carrier.title).toBe("Fix collect");
      expect(carrier.prompt).toBe("Fix the failing collect endpoint");
      expect(carrier.launch_mode).toBe("manual");

      const rel = (
        await pool.query(
          `SELECT "kind", "to_task_id" FROM "task_relations" WHERE "from_task_id" = $1`,
          [orchestratorTaskId],
        )
      ).rows;

      expect(rel).toHaveLength(1);
      expect(rel[0].kind).toBe("parent_of");
      expect(rel[0].to_task_id).toBe(json.childTaskId);

      const child = await childRun(prepared.runId);

      expect(child.run_kind).toBe("flow");
      expect(child.task_id).toBe(json.childTaskId);
      expect(child.flow_id).toBe(flowId);
      expect(child.flow_revision_id).toBeTruthy();
      expect(child.parent_run_id).toBe(parentRunId);
      expect(child.root_run_id).toBe(parentRunId);
      expect(child.launch_mode).toBe("manual");
      expect(child.delegation_snapshot).toMatchObject({
        kind: "flow",
        flowId,
        flowRefId: "delegated-flow",
        // Codex review F4: the launcher's own pin, never the route's resolve.
        flowRevisionId: child.flow_revision_id,
        carrierTaskId: json.childTaskId,
        mode,
        runnerOverride: null,
        baseBranch: "main",
        targetBranch: "main",
      });
    },
  );

  it("defaults the carrier title to the prompt's first line", async () => {
    const res = await delegatePost(
      delegateRequest(
        secret,
        flowDelegation({ prompt: "First line\nsecond line" }),
      ),
      {},
    );

    expect(res.status).toBe(202);
    const { childTaskId } = (await res.json()) as { childTaskId: string };

    const title = (
      await pool.query(`SELECT "title" FROM "tasks" WHERE "id" = $1`, [
        childTaskId,
      ])
    ).rows[0].title;

    expect(title).toBe("First line");
  });

  // REQ-13: `runnerOverride` reaches the FLOW executor-resolution chain, so an
  // unknown runner surfaces THAT chain's own error rather than a bespoke one —
  // and, being a launch-time failure, it triggers the carrier compensation,
  // which ABANDONS the carrier (the task model's terminal exit) rather than
  // deleting a row whose FKs cascade into runs and the fact log.
  it("an unknown runnerOverride surfaces the flow runner chain's own refusal and leaves the carrier task Abandoned", async () => {
    const tasksBefore = await countRows(ctx, "tasks");

    const res = await delegatePost(
      delegateRequest(
        secret,
        flowDelegation({ runnerOverride: "no-such-runner" }),
      ),
      {},
    );

    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ code: "EXECUTOR_UNAVAILABLE" });
    expect(await countRows(ctx, "runs")).toBe(1); // the orchestrator only
    expect(await countRows(ctx, "tasks")).toBe(tasksBefore + 1);
    expect((await carrierTask()).status).toBe("Abandoned");
  });

  it("REQ-17: a flow child draws the FLOW pool while an agent sibling draws the AGENT pool", async () => {
    const { poolForRunKind } = await import("@/lib/scheduler");

    expect(poolForRunKind("flow")).toBe("flow");
    expect(poolForRunKind("agent")).toBe("agent");

    const res = await delegatePost(
      delegateRequest(secret, flowDelegation()),
      {},
    );

    expect(res.status).toBe(202);
    const { childRunId } = (await res.json()) as { childRunId: string };

    // tryStartRun is stubbed to refuse the slot, so the child parks Pending —
    // the state W4's recovery path (promoteNextPending on the flow pool) picks
    // up. The point here is that the row is a `flow` run, so it is the FLOW
    // budget it will be admitted against.
    const child = await childRun(childRunId);

    expect(child.status).toBe("Pending");
    expect(child.run_kind).toBe("flow");
  });
});

describe("run_delegate flow arm — failure and crash windows (ADR-163 REQ-21)", () => {
  // W2: the carrier transaction committed, then the launch threw. The
  // compensation must cover the ENTIRE fallible remainder, not a tail — and it
  // ABANDONS the carrier rather than deleting it: `runs.task_id` and
  // `domain_events.task_id` cascade on delete, so a hard delete could erase a
  // concurrently inserted run and always erased the committed `task.created`
  // fact. The `parent_of` relation stays as provenance.
  it("W2: a launch failure after the carrier transaction abandons the carrier task, keeps its relation and its fact-log row", async () => {
    // Point the project at a path that is not a git repo, so `launchRunStaged`
    // throws AFTER the carrier task committed. This is a real failure mode
    // (a moved/deleted checkout), not an injected stub.
    await pool.query(`UPDATE "projects" SET "repo_path" = $2 WHERE "id" = $1`, [
      ctx.projectId,
      `/nonexistent/${randomUUID()}`,
    ]);

    const tasksBefore = await countRows(ctx, "tasks");
    const relationsBefore = await countRows(ctx, "task_relations");

    const res = await delegatePost(
      delegateRequest(secret, flowDelegation()),
      {},
    );

    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: "CONFLICT" });
    expect(await countRows(ctx, "tasks")).toBe(tasksBefore + 1);
    expect(await countRows(ctx, "task_relations")).toBe(relationsBefore + 1);

    const carrier = await carrierTask();

    expect(carrier.status).toBe("Abandoned");
    expect(await countRows(ctx, "runs")).toBe(1); // the orchestrator only

    const created = await pool.query(
      `SELECT 1 FROM "domain_events" WHERE "task_id" = $1 AND "kind" = 'task.created'`,
      [carrier.id],
    );

    expect(created.rowCount).toBe(1);
  });

  // W6: the orchestrator terminalized between the pre-flight check and the
  // committed child. Its own cascade already ran, so nothing else would ever
  // reach this child.
  it("W6: terminalizing the parent after queued acceptance prevents child binding and model execution", async () => {
    const { POST: endpoint } =
      await import("@/app/api/v1/ext/runs/delegate/route");
    const { prepareTaskLaunchIntent } =
      await import("@/lib/tasks/launch-dispatch");
    const response = await endpoint(
      delegateRequest(secret, flowDelegation()),
      {},
    );
    const accepted = await response.json();

    expect(response.status).toBe(202);
    expect(accepted).toMatchObject({
      accepted: true,
      childRunId: null,
      runId: null,
    });
    await pool.query(`UPDATE "runs" SET "status"='Abandoned' WHERE "id"=$1`, [
      parentRunId,
    ]);
    const held = await prepareTaskLaunchIntent(
      db as unknown as import("@/lib/execution-host/db").Db,
      accepted.intentId,
    );

    expect(held.state).toBe("held");
    expect(held.runId).toBeNull();
    expect(
      (
        await pool.query("SELECT id FROM runs WHERE parent_run_id=$1", [
          parentRunId,
        ])
      ).rows,
    ).toEqual([]);
    expect(
      (
        await pool.query(
          "SELECT count(*)::int n FROM execution_commands WHERE run_id=(SELECT preparation_identity->>'runId' FROM task_launch_intents WHERE id=$1)",
          [accepted.intentId],
        )
      ).rows[0].n,
    ).toBe(0);
  });

  // W3: process death BETWEEN the carrier transaction and the run transaction.
  // Nothing compensates (the process is gone), so the residual is a visible
  // Backlog card — and the claim that makes it harmless is that NO discovery
  // query selects it. That claim is what this pins.
  it("W3: an orphaned carrier task is a harmless Backlog card no automation claims", async () => {
    // Reproduce the exact row the carrier transaction commits, then stop —
    // as if the process died before launchRunStaged ran.
    const carrier = await seedTask(ctx, {
      title: "orphaned carrier",
      status: "Backlog",
      flowId,
    });

    await pool.query(
      `UPDATE "tasks" SET "launch_mode" = 'manual', "delegation_spec" = $2::jsonb WHERE "id" = $1`,
      [carrier.id, JSON.stringify({ kind: "flow", flowId })],
    );

    const { addTaskRelation } = await import("@/lib/social/relations");

    await addTaskRelation(
      {
        projectId: ctx.projectId,
        fromTaskId: orchestratorTaskId,
        kind: "parent_of",
        toTaskId: carrier.id,
        actor: { type: "system", id: null },
      },
      db,
    );

    // The as-plan auto-launcher is the ONE automation that launches a task
    // nobody clicked. Drive it with a settled sibling event — the shape that
    // makes it look for unblocked dependents.
    const { emitDomainEvent } = await import("@/lib/domain-events/outbox");
    const { buildAutoLaunchRunPlanConsumer } =
      await import("@/lib/domain-events/auto-launch");
    const siblingRunId = await seedChildRun(ctx, {
      parentRunId,
      runKind: "agent",
      status: "Done",
    });

    await emitDomainEvent({
      db,
      kind: "run.done",
      projectId: ctx.projectId,
      runId: siblingRunId,
      actor: { type: "system", id: null },
      parentRunId,
      payload: { runKind: "agent", status: "Done" },
    });

    const events = (
      await pool.query(`SELECT * FROM "domain_events" WHERE "run_id" = $1`, [
        siblingRunId,
      ])
    ).rows;
    const runsBefore = await countRows(ctx, "runs");

    await buildAutoLaunchRunPlanConsumer({ db }).handle(events);

    // `launch_mode='manual'` excludes it from the as-plan discovery query, so
    // no run appeared and the card is still sitting in Backlog for a human.
    expect(await countRows(ctx, "runs")).toBe(runsBefore);

    const still = (
      await pool.query(
        `SELECT "status", "launch_mode" FROM "tasks" WHERE "id" = $1`,
        [carrier.id],
      )
    ).rows[0];

    expect(still.status).toBe("Backlog");
    expect(still.launch_mode).toBe("manual");
  }, 60_000);

  // W5: the child's background `runFlow` died (process death, session spawn
  // failure). The recovery is the EXISTING reconcile classifier, and this pins
  // the whole chain: flow arm reached -> Crashed -> run.crashed carrying
  // parentRunId -> the parked parent wakes. Without the parentRunId on the emit
  // the parent would sit in WaitingOnChildren forever.
  it("W5: a Running flow child with no live session reconciles to Crashed and wakes the parent", async () => {
    const res = await delegatePost(
      delegateRequest(secret, flowDelegation()),
      {},
    );
    const { childRunId } = (await res.json()) as { childRunId: string };

    await commitDelegatedDispatchForRunChecks(
      db as unknown as import("@/lib/execution-host/db").Db,
      childRunId,
    );
    await pool.query(
      `UPDATE "runs" SET "status" = 'Running', "started_at" = now() - interval '1 hour' WHERE "id" = $1`,
      [childRunId],
    );
    // Park the orchestrator the way the graph runner does: a FLOW run at an
    // `orchestrator` node with a ledger row — `orchestrator_resume` branches on
    // the PARENT's kind and reads the coordinator node type before it wakes
    // anything, so both are part of the fixture, not incidental.
    await pool.query(
      `UPDATE "runs" SET "run_kind" = 'flow', "flow_id" = $2, "agent_id" = NULL,
                         "status" = 'WaitingOnChildren', "current_step_id" = 'coordinate'
        WHERE "id" = $1`,
      [parentRunId, flowId],
    );
    await pool.query(
      `INSERT INTO "node_attempts" ("id", "run_id", "node_id", "node_type", "attempt", "status")
       VALUES ($1, $2, 'coordinate', 'orchestrator', 1, 'NeedsInput')`,
      [randomUUID(), parentRunId],
    );

    const { runReconcileSweep } = await import("@/lib/reconcile");

    await runReconcileSweep({
      db,
      executionHosts: memoryExecutionHosts(createFakeExecutionHost()),
      listWorktrees: async () => [],
      runFlow: async () => undefined,
    });

    expect((await childRun(childRunId)).status).toBe("Crashed");

    const crashed = (
      await pool.query(
        `SELECT "payload" FROM "domain_events" WHERE "run_id" = $1 AND "kind" = 'run.crashed'`,
        [childRunId],
      )
    ).rows;

    expect(crashed).toHaveLength(1);
    expect((crashed[0].payload as { parentRunId: string }).parentRunId).toBe(
      parentRunId,
    );

    const { buildOrchestratorResumeConsumer } =
      await import("@/lib/domain-events/orchestrator-resume");
    // Read through DRIZZLE: a raw pg row is snake_case, so a consumer reading
    // `event.runId` / `event.taskId` would silently see `undefined`.
    const { schema } = await import("@/test-support/graph-run-seed");
    const { and, eq } = await import("drizzle-orm");
    const [event] = await db
      .select()
      .from(schema.domainEvents)
      .where(
        and(
          eq(schema.domainEvents.runId, childRunId),
          eq(schema.domainEvents.kind, "run.crashed"),
        ),
      );
    const resumed: string[] = [];

    await buildOrchestratorResumeConsumer({
      db,
      resumeFlow: async (runId: string) => {
        resumed.push(runId);
      },
    }).handle([event as unknown as DomainEventRow]);

    expect(resumed).toEqual([parentRunId]);
    expect((await childRun(parentRunId)).status).toBe("Running");
  }, 60_000);

  // W7: at-least-once MCP redelivery. Accepted residual (D6) — two children,
  // both visible, bounded by the shared cap. Pinned so a future change that
  // silently dedups (or silently stops bounding) fails loudly.
  it("W7: a duplicate delegation produces a SECOND governed child, and the cap still bites", async () => {
    vi.stubEnv("MAISTER_MAX_ORCHESTRATOR_FANOUT", "2");

    const first = await delegatePost(
      delegateRequest(secret, flowDelegation()),
      {},
    );
    const second = await delegatePost(
      delegateRequest(secret, flowDelegation()),
      {},
    );

    expect(first.status).toBe(202);
    expect(second.status).toBe(202);

    const children = (
      await pool.query(`SELECT "id" FROM "runs" WHERE "parent_run_id" = $1`, [
        parentRunId,
      ])
    ).rows;

    expect(children).toHaveLength(2);

    // At the bound the third is refused — the residual is bounded, not open.
    const third = await delegatePost(
      delegateRequest(secret, flowDelegation()),
      {},
    );

    expect(third.status).toBe(422);
    expect(((await third.json()) as { code: string }).code).toBe("CONFIG");
    expect(
      (
        await pool.query(
          `SELECT count(*)::int AS n FROM "runs" WHERE "parent_run_id" = $1`,
          [parentRunId],
        )
      ).rows[0].n,
    ).toBe(2);
  });

  // W11: after the orchestrator is abandoned, its carrier TASKS survive their
  // abandoned RUNS and read as launchable. Accepted because no automation can
  // fire them — this pins BOTH halves so a change to either is loud.
  it("W11: an abandoned orchestrator leaves carrier tasks launchable, and no automation claims them", async () => {
    const res = await delegatePost(
      delegateRequest(secret, flowDelegation()),
      {},
    );

    expect(res.status).toBe(202);
    const { childTaskId, childRunId } = (await res.json()) as {
      childTaskId: string;
      childRunId: string;
    };

    const { cascadeAbandonRunTree } =
      await import("@/lib/orchestrator/cascade");

    await cascadeAbandonRunTree(
      parentRunId,
      orchestratorTaskId,
      "user_stopped",
      { db },
    );

    const child = await childRun(childRunId);

    expect(child.status).toBe("Abandoned");

    const carrier = (
      await pool.query(
        `SELECT "status", "launch_mode" FROM "tasks" WHERE "id" = $1`,
        [childTaskId],
      )
    ).rows[0];

    // The cascade abandons RUNS; a carrier task is `manual` AND has a run, so
    // `getUnlaunchedAutoChildTaskIds` (auto + no run) never selects it.
    expect(carrier.status).not.toBe("Abandoned");
    expect(carrier.launch_mode).toBe("manual");

    const { getUnlaunchedAutoChildTaskIds } = await import("@/lib/queries/run");
    const claimable = await getUnlaunchedAutoChildTaskIds(
      orchestratorTaskId,
      db as never,
    );

    expect(claimable).not.toContain(childTaskId);

    const { classifyManualTaskLaunchability } =
      await import("@/lib/runs/launchability");

    expect(
      classifyManualTaskLaunchability(
        { status: carrier.status, triageStatus: null },
        { status: "Abandoned" },
        undefined,
        { openBlocking: 0 },
      ),
    ).toBe("launchable");
  });

  // W12: an orchestrator that exits NORMALLY does not cascade, so an
  // un-promoted flow child parks in Review holding its worktree.
  it("W12: a Review child of a normally-finished orchestrator is not reclaimed", async () => {
    const res = await delegatePost(
      delegateRequest(secret, flowDelegation()),
      {},
    );

    expect(res.status).toBe(202);
    const { childRunId } = (await res.json()) as { childRunId: string };

    await pool.query(`UPDATE "runs" SET "status" = 'Review' WHERE "id" = $1`, [
      childRunId,
    ]);
    // The orchestrator's NORMAL exit: terminal, no cascade.
    await pool.query(`UPDATE "runs" SET "status" = 'Done' WHERE "id" = $1`, [
      parentRunId,
    ]);

    const child = await childRun(childRunId);

    expect(child.status).toBe("Review");

    const { isDisposableWorkspaceRunStatus } =
      await import("@/lib/runs/run-status-sets");

    // GC only collects Done/Abandoned, so the worktree is retained...
    expect(isDisposableWorkspaceRunStatus("Review")).toBe(false);

    const workspace = (
      await pool.query(
        `SELECT "removed_at" FROM "workspaces" WHERE "run_id" = $1`,
        [childRunId],
      )
    ).rows[0];

    expect(workspace.removed_at).toBeNull();

    // ...while holding no scheduler slot (countLiveRuns excludes Review).
    const { countLiveRuns } = await import("@/lib/scheduler");

    expect(await countLiveRuns(db as never, "flow")).toBe(0);
  });

  // W10 / REQ-19: the parent's cancellation cascade must reach BOTH child kinds
  // in one transaction, emit a routable terminal for each, release each
  // workspace, and reclaim a slot from EACH pool the tree was drawing on.
  it("W10: the cancel cascade abandons an agent child AND a flow child, per-pool", async () => {
    const scheduler = await import("@/lib/scheduler");

    vi.mocked(scheduler.promoteNextPending).mockClear();

    const flowRes = await delegatePost(
      delegateRequest(secret, flowDelegation()),
      {},
    );
    const { childRunId: flowChildId } = (await flowRes.json()) as {
      childRunId: string;
    };

    await pool.query(`UPDATE "runs" SET "status" = 'Review' WHERE "id" = $1`, [
      flowChildId,
    ]);

    const worker = await seedAgent(ctx, { id: "worker" });
    const agentRes = await delegatePost(
      delegateRequest(secret, {
        target: { agentId: worker },
        mode: "run",
        prompt: "agent sibling",
      }),
      {},
    );
    const { childRunId: agentChildId } = (await agentRes.json()) as {
      childRunId: string;
    };

    await pool.query(`UPDATE "runs" SET "status" = 'Running' WHERE "id" = $1`, [
      agentChildId,
    ]);

    const { cascadeAbandonRunTree } =
      await import("@/lib/orchestrator/cascade");
    const result = await cascadeAbandonRunTree(
      parentRunId,
      orchestratorTaskId,
      "user_stopped",
      { db },
    );

    expect(result.cascadedRunIds.sort()).toEqual(
      [agentChildId, flowChildId].sort(),
    );
    expect((await childRun(flowChildId)).status).toBe("Abandoned");
    expect((await childRun(agentChildId)).status).toBe("Abandoned");

    // A routable terminal for EACH — without parentRunId a grandparent would
    // never learn the sub-tree collapsed.
    for (const runId of [flowChildId, agentChildId]) {
      const events = (
        await pool.query(
          `SELECT "payload" FROM "domain_events" WHERE "run_id" = $1 AND "kind" = 'run.abandoned'`,
          [runId],
        )
      ).rows;

      expect(events).toHaveLength(1);
      expect((events[0].payload as { parentRunId: string }).parentRunId).toBe(
        parentRunId,
      );
    }

    // The flow child provisioned a worktree, so its workspace is scheduled for
    // removal; the agent child's `workspace: none` provisions none.
    const flowWorkspace = (
      await pool.query(
        `SELECT "scheduled_removal_at" FROM "workspaces" WHERE "run_id" = $1`,
        [flowChildId],
      )
    ).rows[0];

    expect(flowWorkspace.scheduled_removal_at).not.toBeNull();

    // Once per pool the tree actually held — a single global call would starve
    // whichever pool it did not name.
    const pools = vi
      .mocked(scheduler.promoteNextPending)
      .mock.calls.map(([options]) => options?.pool)
      .sort();

    expect(pools).toEqual(["agent", "flow"]);
  }, 60_000);
});

describe("run_delegate — the admission cap is shared across kinds at the route (ADR-163 D3)", () => {
  it("an AGENT delegation is refused once the orchestrator's live FLOW children fill the cap", async () => {
    vi.stubEnv("MAISTER_MAX_ORCHESTRATOR_FANOUT", "1");

    await seedChildRun(ctx, {
      parentRunId,
      runKind: "flow",
      status: "Running",
      flowId,
    });

    const worker = await seedAgent(ctx, { id: "worker" });
    const runsBefore = await countRows(ctx, "runs");

    const res = await delegatePost(
      delegateRequest(secret, {
        target: { agentId: worker },
        mode: "run",
        prompt: "one too many",
      }),
      {},
    );

    expect(res.status).toBe(422);
    const json = (await res.json()) as { code: string; message: string };

    expect(json.code).toBe("CONFIG");
    expect(json.message).toContain("fan-out limit reached");
    expect(await countRows(ctx, "runs")).toBe(runsBefore);
  });
});

describe("tool support by child kind (ADR-163 D2 / REQ-14)", () => {
  function extRequest(routePath: string, body: unknown) {
    const req = new NextRequest(`http://localhost${routePath}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });

    req.headers.set("authorization", `Bearer ${secret}`);

    return req;
  }

  async function reviewFlowChild(): Promise<string> {
    const res = await delegatePost(
      delegateRequest(secret, flowDelegation()),
      {},
    );
    const { childRunId } = (await res.json()) as { childRunId: string };

    await pool.query(`UPDATE "runs" SET "status" = 'Review' WHERE "id" = $1`, [
      childRunId,
    ]);

    return childRunId;
  }

  it("run_rework on a flow child → PRECONDITION, and the child is UNTOUCHED", async () => {
    const childRunId = await reviewFlowChild();
    const before = await childRun(childRunId);

    const res = await reworkPost(
      extRequest("/api/v1/ext/runs/rework", {
        childRunId,
        prompt: "try again",
      }),
      {},
    );

    expect(res.status).toBe(409);
    const json = (await res.json()) as { code: string; message: string };

    expect(json.code).toBe("PRECONDITION");
    expect(json.message).toContain("run_rework is not supported for flow");

    // A refusal is a ROUTING decision, not a state mutation: the child is still
    // exactly where it was, and its promotion state is untouched.
    const after = await childRun(childRunId);

    expect(after.status).toBe("Review");
    expect(after).toEqual(before);

    const promotionState = (
      await pool.query(
        `SELECT "promotion_state" FROM "workspaces" WHERE "run_id" = $1`,
        [childRunId],
      )
    ).rows[0];

    // `none` is the at-launch default; the point is that the refusal did not
    // advance it (to `claiming`/`done`).
    expect(promotionState.promotion_state).toBe("none");
  }, 60_000);

  it("run_message on a flow child → PRECONDITION naming the actual reason", async () => {
    const childRunId = await reviewFlowChild();

    const res = await messagePost(
      extRequest("/api/v1/ext/runs/message", {
        childRunId,
        prompt: "hello?",
      }),
      {},
    );

    expect(res.status).toBe(409);
    const json = (await res.json()) as { code: string; message: string };

    expect(json.code).toBe("PRECONDITION");
    // Not the old blanket "no persistent child …", which was false: the child
    // exists, it just has no addressable agent session.
    expect(json.message).toContain("run_message is not supported for flow");
  }, 60_000);

  it("run_promote on the SAME child still reaches the promote service — the refusals are routing, not a block on the child", async () => {
    const childRunId = await reviewFlowChild();

    const res = await promotePost(
      extRequest("/api/v1/ext/runs/promote", { childRunId }),
      {},
    );

    // The child has no real merge base in this fixture, so the outcome is the
    // promote service's OWN result — the point is that `run_promote` is not
    // refused for being a flow child the way rework/message are.
    const json = (await res.json()) as { code?: string; message?: string };

    expect(json.code ?? "").not.toBe("PRECONDITION");
    expect(json.message ?? "").not.toContain("not supported for flow");
  }, 60_000);

  // ADR-163 review Q1-A: the coordinator's `run_cancel` ENDS a delegated flow
  // child — it is not the operator's stop-to-Review. An interrupted child is not
  // reviewable work, and a child parked in Review would still count as LIVE for
  // the shared fan-out cap while D2 refuses rework/message, leaving the
  // coordinator no way to reclaim capacity except promoting a half-done diff.
  // The human stop path (UI / node-interrupt) keeps Review and emits run.review
  // (step 1); only the token path abandons.
  it("run_cancel ABANDONS a flow child: run.abandoned carries parentRunId and the fan-out slot is freed", async () => {
    vi.stubEnv("MAISTER_MAX_ORCHESTRATOR_FANOUT", "1");

    const res = await delegatePost(
      delegateRequest(secret, flowDelegation()),
      {},
    );
    const { childRunId } = (await res.json()) as { childRunId: string };

    await commitDelegatedDispatchForRunChecks(
      db as unknown as import("@/lib/execution-host/db").Db,
      childRunId,
    );
    await pool.query(`UPDATE "runs" SET "status" = 'Running' WHERE "id" = $1`, [
      childRunId,
    ]);

    const { admitDelegatedChild } =
      await import("@/lib/orchestrator/admission");

    await expect(
      admitDelegatedChild(db, { parentRunId }),
    ).rejects.toMatchObject({ code: "CONFIG" });

    const cancelled = await cancelPost(
      extRequest("/api/v1/ext/runs/cancel", { childRunId }),
      {},
    );

    expect(cancelled.status).toBe(200);
    expect(await cancelled.json()).toEqual({
      childRunId,
      status: "Abandoned",
    });
    expect((await childRun(childRunId)).status).toBe("Abandoned");

    const events = await pool.query(
      `SELECT "payload" FROM "domain_events" WHERE "run_id" = $1 AND "kind" = 'run.abandoned'`,
      [childRunId],
    );

    expect(events.rows).toHaveLength(1);
    expect(events.rows[0].payload).toMatchObject({
      parentRunId,
      runKind: "flow",
    });

    // The slot is back: one more child fits under a cap of 1.
    await expect(
      admitDelegatedChild(db, { parentRunId }),
    ).resolves.toBeUndefined();
  }, 60_000);

  it("run_collect projects a flow child alongside its agent siblings", async () => {
    const flowRes = await delegatePost(
      delegateRequest(secret, flowDelegation()),
      {},
    );
    const { childRunId: flowChildId } = (await flowRes.json()) as {
      childRunId: string;
    };

    const worker = await seedAgent(ctx, { id: "worker" });
    const agentRes = await delegatePost(
      delegateRequest(secret, {
        target: { agentId: worker },
        mode: "run",
        prompt: "sibling",
      }),
      {},
    );
    const { childRunId: agentChildId } = (await agentRes.json()) as {
      childRunId: string;
    };

    const collected = await collectPost(
      extRequest("/api/v1/ext/runs/collect", { all: true }),
      {},
    );

    expect(collected.status).toBe(200);
    const results = (await collected.json()) as { childRunId: string }[];

    expect(results.map((c) => c.childRunId).sort()).toEqual(
      [agentChildId, flowChildId].sort(),
    );
  }, 60_000);
});

it("IT-UX-19 refuses a parent that requires qualification before creating a delegate carrier", async () => {
  await pool.query(
    "UPDATE tasks SET qualification_mode='required',qualification_input_revision=qualification_input_revision+1 WHERE id=$1",
    [orchestratorTaskId],
  );
  const before = (
    await pool.query(
      "SELECT count(*)::int total FROM tasks WHERE project_id=$1",
      [ctx.projectId],
    )
  ).rows[0].total;
  const response = await delegatePost(
    delegateRequest(secret, flowDelegation()),
    {},
  );

  expect(response.status).toBe(409);
  expect(
    (
      await pool.query(
        "SELECT count(*)::int total FROM tasks WHERE project_id=$1",
        [ctx.projectId],
      )
    ).rows[0].total,
  ).toBe(before);
  expect(
    (
      await pool.query("SELECT id FROM runs WHERE parent_run_id=$1", [
        parentRunId,
      ])
    ).rows,
  ).toEqual([]);
});

it("queues one immutable delegated intent for competing same-key requests, replays after target drift and refuses changed payloads", async () => {
  const { POST: endpoint } =
    await import("@/app/api/v1/ext/runs/delegate/route");
  const body = flowDelegation();
  const key = randomUUID();
  const before = await countRows(ctx, "tasks");
  const responses = await Promise.all([
    endpoint(delegateRequest(secret, body, key), {}),
    endpoint(delegateRequest(secret, body, key), {}),
  ]);
  const receipts = await Promise.all(
    responses.map((response) => response.json()),
  );

  expect(responses.map((response) => response.status)).toEqual([202, 202]);
  expect(receipts[0]).toMatchObject({
    accepted: true,
    runId: null,
    childRunId: null,
    status: "Queued",
  });
  expect(receipts[1].intentId).toBe(receipts[0].intentId);
  expect(await countRows(ctx, "tasks")).toBe(before + 1);
  const [intent] = (
    await pool.query(
      "SELECT basis,launch_source,settings_snapshot FROM task_launch_intents WHERE id=$1",
      [receipts[0].intentId],
    )
  ).rows;

  expect(intent).toMatchObject({
    basis: { kind: "execution_child", parent: { parentRunId } },
    launch_source: "execution_child",
    settings_snapshot: { serverExecution: { kind: "delegated_child" } },
  });
  const conflict = await endpoint(
    delegateRequest(secret, { ...body, prompt: "A different request" }, key),
    {},
  );

  expect(conflict.status).toBe(409);
  expect(await conflict.json()).toMatchObject({
    details: { reason: "delegation_launch_key_conflict" },
  });
  await pool.query("UPDATE flows SET enablement_state='Disabled' WHERE id=$1", [
    flowId,
  ]);
  const replay = await endpoint(delegateRequest(secret, body, key), {});

  expect(replay.status).toBe(202);
  expect(await replay.json()).toEqual(receipts[0]);
  expect(await countRows(ctx, "tasks")).toBe(before + 1);
  expect(
    (
      await pool.query(
        "SELECT count(*)::int n FROM runs WHERE parent_run_id=$1",
        [parentRunId],
      )
    ).rows[0].n,
  ).toBe(0);
});

it("rolls back delegated intent admission when its required token audit fails", async () => {
  const { POST: endpoint } =
    await import("@/app/api/v1/ext/runs/delegate/route");

  await pool.query(
    "CREATE FUNCTION reject_delegation_accept_audit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.endpoint='POST /api/v1/ext/runs/delegate' AND NEW.result='ok' THEN RAISE EXCEPTION 'fixture required audit failure'; END IF; RETURN NEW; END $$",
  );
  await pool.query(
    "CREATE TRIGGER reject_delegation_accept_audit BEFORE INSERT ON token_audit_log FOR EACH ROW EXECUTE FUNCTION reject_delegation_accept_audit()",
  );
  try {
    await expect(
      endpoint(delegateRequest(secret, flowDelegation()), {}),
    ).rejects.toMatchObject({
      cause: { message: "fixture required audit failure" },
    });
    expect(
      (
        await pool.query(
          "SELECT count(*)::int n FROM task_launch_intents WHERE project_id=$1",
          [ctx.projectId],
        )
      ).rows[0].n,
    ).toBe(0);
    expect(
      (
        await pool.query(
          "SELECT count(*)::int n FROM runs WHERE parent_run_id=$1",
          [parentRunId],
        )
      ).rows[0].n,
    ).toBe(0);
  } finally {
    await pool.query(
      "DROP TRIGGER reject_delegation_accept_audit ON token_audit_log",
    );
    await pool.query("DROP FUNCTION reject_delegation_accept_audit()");
  }
});
