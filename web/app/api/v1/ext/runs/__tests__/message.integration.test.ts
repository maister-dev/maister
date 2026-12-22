// M37 Phase 8 (ADR-099): the run_message ext surface — re-message resolution +
// scoping + respawn, persistent uniqueness, and persistent-requires-key. The
// supervisor seam is mocked (createSession spy + an immediately-ending stream)
// so the parked-child respawn fires startAgentSession against the mock without a
// real adapter.

import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { type NodePgDatabase } from "drizzle-orm/node-postgres";
import { NextRequest } from "next/server";
import { Pool } from "pg";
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
  delegationCoordinator,
  insertDelegationMember,
} from "@/test-support/delegation-tree";
import { bindQueuedDelegationResponse } from "@/test-support/queued-delegation";
import { testPlatformRunnerRow } from "@/lib/__tests__/runner-fixtures";
import * as schemaModule from "@/lib/db/schema";
import {
  createFakeExecutionHost,
  fakeExecutionHosts,
  type FakeExecutionHost,
} from "@/test-support/fake-execution-host";
import {
  startMainPostgresTestDb,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";

const schema = schemaModule as unknown as Record<string, any>;

let testDatabase: StartedPostgresTestDb;
let pool: Pool;
let db: NodePgDatabase;
let agentsRoot: string;

vi.mock("@/lib/db/client", () => ({ getDb: () => db }));
// Newly delegated children queue here. The messaging cases explicitly drive their parked or live sessions.
vi.mock(
  import("@/lib/scheduler/start-allocated-run"),
  () => import("@/test-support/queued-allocated-run"),
);

// Supervisor seam: createSession returns a fake handle (spied so test 2 can
// assert the resumeSessionId), sendPrompt is a no-op, and streamSession yields
// nothing then ends so consumeAgentSession detaches without a terminal flip.
const createSessionSpy = vi.fn(
  async (input: { runId: string; resumeSessionId?: string }) => ({
    sessionId: `sup-${input.runId}`,
    pid: 1,
    acpSessionId: input.resumeSessionId ?? `acp-${input.runId}`,
  }),
);

vi.mock("@/lib/supervisor-client", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/lib/supervisor-client")>();

  return {
    ...actual,
    createSession: (input: unknown) => createSessionSpy(input as never),
    sendPrompt: vi.fn(async () => ({ stopReason: "end_turn" as const })),

    streamSession: async function* () {
      return;
    },
    listSessions: vi.fn(async () => []),
  };
});

let issueOrchestratorRunToken: typeof import("@/lib/agents/tokens").issueOrchestratorRunToken;
let messagePost: typeof import("@/app/api/v1/ext/runs/message/route").POST;
let delegatePost: typeof import("@/app/api/v1/ext/runs/delegate/route").POST;
let sendAgentMessage: typeof import("@/lib/agents/launch").sendAgentMessage;

// ADR-166: the fake local host every launch/re-message rides; its wire is
// spy-backed so the existing createSession assertions keep their shape.
let fake: FakeExecutionHost;
let hosts: import("@/lib/execution-host").ExecutionHosts;

beforeAll(async () => {
  agentsRoot = await mkdtemp(path.join(os.tmpdir(), "maister-msg-"));

  testDatabase = await startMainPostgresTestDb({
    databaseName: "ext_message_test",
  });

  pool = testDatabase.pool;
  db = testDatabase.db;
  fake = createFakeExecutionHost();
  // The agent consumer detaches immediately (no session events scripted).
  Object.assign(fake.transport, {
    streamSession: async function* () {
      return;
    },
  });
  ({ hosts } = await fakeExecutionHosts(db, { fake }));

  ({ issueOrchestratorRunToken } = await import("@/lib/agents/tokens"));
  ({ POST: messagePost } = await import("@/app/api/v1/ext/runs/message/route"));
  const delegatePostEndpoint = (
    await import("@/app/api/v1/ext/runs/delegate/route")
  ).POST;

  delegatePost = async (request, context) =>
    bindQueuedDelegationResponse(
      db as unknown as import("@/lib/execution-host/db").Db,
      await delegatePostEndpoint(request, context),
    );
  ({ sendAgentMessage } = await import("@/lib/agents/launch"));
}, 180_000);

afterAll(async () => {
  await testDatabase?.stop();
});

let projectId: string;
let executorId: string;

beforeEach(async () => {
  createSessionSpy.mockClear();
  fake.calls.length = 0;
  fake.sessions.clear();
  fake.setPromptBehavior(async () => ({ stopReason: "end_turn", meta: null }));

  await pool.query(`DELETE FROM "agent_turns"`);
  await pool.query(`DELETE FROM "execution_commands"`);
  await pool.query(`DELETE FROM "runs"`);
  await pool.query(`DELETE FROM "task_relations"`);
  await pool.query(`DELETE FROM "tasks"`);
  await pool.query(`DELETE FROM "project_tokens"`);
  await pool.query(`DELETE FROM "agent_project_links"`);
  await pool.query(`DELETE FROM "agents"`);
  await pool.query(`DELETE FROM "project_package_attachments"`);
  await pool.query(`DELETE FROM "package_installs"`);
  await pool.query(`DELETE FROM "flows"`);
  await pool.query(`DELETE FROM "flow_revisions"`);
  await pool.query(`DELETE FROM "projects"`);

  projectId = randomUUID();
  executorId = randomUUID();

  await pool.query(
    `INSERT INTO "projects" ("id", "slug", "name", "repo_path", "main_branch", "branch_prefix", "maister_yaml_path", "task_key", "next_task_number")
     VALUES ($1, $2, 'P', $3, 'main', 'maister/', '/tmp/maister.yaml', $4, 1)`,
    [
      projectId,
      `p-${projectId.slice(0, 8)}`,
      `/repos/${projectId}`,
      `K${projectId
        .replace(/[^0-9A-Za-z]/g, "")
        .slice(0, 7)
        .toUpperCase()}`,
    ],
  );

  await (db as any)
    .insert(schema.platformAcpRunners)
    .values(testPlatformRunnerRow(executorId, "claude"));
  await pool.query(
    `INSERT INTO "platform_runtime_settings" ("id", "default_runner_id")
     VALUES ('singleton', $1)
     ON CONFLICT (id) DO UPDATE SET "default_runner_id" = $1`,
    [executorId],
  );

  const revisionId = randomUUID();

  await pool.query(
    `INSERT INTO "flow_revisions"
       ("id", "flow_ref_id", "source", "version_label", "resolved_revision",
        "manifest_digest", "manifest", "schema_version", "installed_path", "package_status")
     VALUES ($1, 'test-pkg', 'github.com/acme/test-pkg', 'v1.0.0', 'rev-1',
             'digest', '{}'::jsonb, 1, $2, 'Installed')`,
    [revisionId, agentsRoot],
  );
  await pool.query(
    `INSERT INTO "flows"
       ("id", "project_id", "flow_ref_id", "source", "version", "installed_path",
        "manifest", "schema_version", "enabled_revision_id", "enablement_state",
        "trust_status", "version_binding")
     VALUES ($1, $2, 'test-pkg', 'github.com/acme/test-pkg', 'v1.0.0', $3,
             '{}'::jsonb, 1, $4, 'Enabled', 'trusted', 'pinned')`,
    [randomUUID(), projectId, agentsRoot, revisionId],
  );

  // (ADR-106) The package-anchored chain the effective-definition resolver
  // walks: an attached, trusted, Installed package_install at the agent .md root.
  const packageInstallId = randomUUID();

  await pool.query(
    `INSERT INTO "package_installs"
       ("id", "source_url", "name", "version_label", "resolved_revision",
        "manifest", "manifest_digest", "installed_path", "package_status", "trust_status")
     VALUES ($1, 'github.com/acme/test-pkg', 'test-pkg', 'v1.0.0', 'rev-pkg-1',
             '{}'::jsonb, 'digest', $2, 'Installed', 'trusted')`,
    [packageInstallId, agentsRoot],
  );
  await pool.query(
    `INSERT INTO "project_package_attachments"
       ("id", "project_id", "package_install_id", "package_name")
     VALUES ($1, $2, $3, 'test-pkg')`,
    [randomUUID(), projectId, packageInstallId],
  );
});

afterEach(async () => {
  await fake.waitForCanonicalEvents();
  vi.clearAllMocks();
});

async function seedAgent(id: string): Promise<string> {
  const qualifiedId = `test-pkg:${id}`;

  await mkdir(path.join(agentsRoot, "maister-agents"), { recursive: true });
  await writeFile(
    path.join(agentsRoot, "maister-agents", `${id}.md`),
    `---
name: ${id}
description: d
workspace: none
mode: session
triggers:
  - manual
risk_tier: read_only
---
Do the thing.
`,
    "utf8",
  );

  await pool.query(
    `INSERT INTO "agents" ("id", "package_name", "version_label", "origin", "name", "description", "workspace", "mode", "triggers", "risk_tier", "source_path", "enabled")
     VALUES ($1, 'test-pkg', 'v1.0.0', 'git', $2, 'd', 'none', 'session', '["manual"]'::jsonb, 'read_only', $3, true)`,
    [qualifiedId, id, path.join(agentsRoot, "maister-agents", `${id}.md`)],
  );
  await pool.query(
    `INSERT INTO "agent_project_links" ("id", "agent_id", "project_id") VALUES ($1, $2, $3)`,
    [randomUUID(), qualifiedId, projectId],
  );

  return qualifiedId;
}

// Flow coordinator (its own tree root) + run-bound token.
async function seedOrchestratorRun(
  _orchestratorAgentId: string,
): Promise<{ runId: string; secret: string }> {
  const runId = randomUUID();

  await insertDelegationMember(
    db,
    delegationCoordinator({
      id: runId,
      projectId,
      taskId: null,
      parentRunId: null,
      rootRunId: runId,
    }),
  );

  await pool.query(
    `INSERT INTO "run_sessions" ("id", "run_id", "session_name", "runner_snapshot", "runner_id")
     VALUES ($1, $2, 'default', '{"capabilityAgent":"claude"}'::jsonb, $3)`,
    [randomUUID(), runId, executorId],
  );

  const { secret } = await issueOrchestratorRunToken({ projectId, runId, db });

  return { runId, secret };
}

// A parked persistent child (NeedsInputIdle) with a retained acp handle.
async function seedParkedChild(args: {
  agentId: string;
  rootRunId: string;
  parentRunId: string;
  addressableKey: string;
  acpSessionId?: string;
}): Promise<string> {
  const childRunId = randomUUID();

  await pool.query(
    `INSERT INTO "runs" ("id", "run_kind", "agent_id", "project_id",
       "status", "flow_version", "flow_revision", "parent_run_id", "root_run_id",
       "persistent", "addressable_key", "checkpoint_at",
       "agent_workspace")
     VALUES ($1, 'agent', $2, $3, 'NeedsInputIdle', 'agent', 'manual', $4, $5,
             true, $6, now(), 'none')`,
    [
      childRunId,
      args.agentId,
      projectId,
      args.parentRunId,
      args.rootRunId,
      args.addressableKey,
    ],
  );

  await pool.query(
    `INSERT INTO "run_sessions" ("id", "run_id", "session_name", "acp_session_id", "runner_snapshot", "runner_id")
     VALUES ($1, $2, 'default', $3, '{"capabilityAgent":"claude"}'::jsonb, $4)`,
    [
      randomUUID(),
      childRunId,
      args.acpSessionId ?? `acp-${childRunId}`,
      executorId,
    ],
  );

  return childRunId;
}

// A LIVE persistent child (Running) — exercises sendAgentMessage's live-delivery
// branch (acp_session_id may be null to hit the "no live handle" precondition).
async function seedRunningChild(args: {
  agentId: string;
  parentRunId: string;
  rootRunId: string;
  addressableKey: string;
  acpSessionId: string | null;
}): Promise<string> {
  const childRunId = randomUUID();

  await pool.query(
    `INSERT INTO "runs" ("id", "run_kind", "agent_id", "project_id",
       "status", "flow_version", "flow_revision", "parent_run_id", "root_run_id",
       "persistent", "addressable_key", "agent_workspace")
     VALUES ($1, 'agent', $2, $3, 'Running', 'agent', 'manual', $4, $5,
             true, $6, 'none')`,
    [
      childRunId,
      args.agentId,
      projectId,
      args.parentRunId,
      args.rootRunId,
      args.addressableKey,
    ],
  );

  await pool.query(
    `INSERT INTO "run_sessions" ("id", "run_id", "session_name", "acp_session_id", "runner_snapshot", "runner_id")
     VALUES ($1, $2, 'default', $3, '{"capabilityAgent":"claude"}'::jsonb, $4)`,
    [randomUUID(), childRunId, args.acpSessionId, executorId],
  );

  return childRunId;
}

// The prompts the fake host received: `[sessionId, payload]` per turn.
function promptsSent(): Array<[string, unknown]> {
  return fake
    .callsOf("sendPrompt")
    .map((call) => [call.args[0] as string, call.envelope?.payload]);
}

async function seedLive(runId: string, acpSessionId: string): Promise<string> {
  const installed = await fakeExecutionHosts(db, { fake, runId });
  const client = await installed.hosts.forRun(runId);
  const session = await client.createSession({
    stepId: "agent",
    executor: { agent: "claude", model: "mock" },
    resumeSessionId: acpSessionId,
  });

  return session.hostSessionId;
}

function jsonReq(
  url: string,
  secret: string | null,
  body: unknown,
): NextRequest {
  const req = new NextRequest(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });

  if (secret) req.headers.set("authorization", `Bearer ${secret}`);

  return req;
}

const MSG_URL = "http://localhost/api/v1/ext/runs/message";
const DEL_URL = "http://localhost/api/v1/ext/runs/delegate";

describe("POST /api/v1/ext/runs/message (M37 Phase 8)", () => {
  it("(2) re-messages a parked child by key → Running during the resumed turn, acknowledgment with park", async () => {
    const orchestrator = await seedAgent("orchestrator");
    const worker = await seedAgent("reviewer-agent");
    const { runId: rootRunId, secret } =
      await seedOrchestratorRun(orchestrator);
    const childRunId = await seedParkedChild({
      agentId: worker,
      rootRunId,
      parentRunId: rootRunId,
      addressableKey: "reviewer",
      acpSessionId: "acp-reviewer-1",
    });

    let completeTurn!: () => void;
    const turn = new Promise<void>((resolve) => {
      completeTurn = resolve;
    });

    // The fake records a call BEFORE it runs the prompt behaviour
    // (`runCommand` awaits `record()`, then `execute()`), so by the time this
    // body runs the sendPrompt call is already in `fake.calls`. Signal from
    // here instead of polling for the side effect: `expect.poll`'s default
    // budget is 1 s, which is ample on an idle machine and too tight under
    // contention. `beforeEach` reinstalls the default behaviour, so this
    // deferred cannot leak into another test the way an `onCall` hook would.
    let promptArrived!: () => void;
    const promptRecorded = new Promise<void>((resolve) => {
      promptArrived = resolve;
    });

    fake.setPromptBehavior(async () => {
      promptArrived();
      await turn;

      return { stopReason: "end_turn", meta: null };
    });
    const response = messagePost(
      jsonReq(MSG_URL, secret, {
        addressableKey: "reviewer",
        prompt: "re-review the latest diff",
      }),
      {},
    );

    try {
      await promptRecorded;

      expect(promptsSent()).toHaveLength(1);
      // The child holds its resumed slot until this admitted turn completes.
      const row = await pool.query(
        `SELECT "status" FROM "runs" WHERE "id" = $1`,
        [childRunId],
      );

      expect(row.rows[0].status).toBe("Running");

      // Respawn fired with the retained acp handle as resumeSessionId — a
      // handle-form create fenced by the child's assignment.
      const creates = fake.callsOf("createSession");

      expect(creates).toHaveLength(1);
      expect(creates[0].envelope?.payload).toMatchObject({
        resumeSessionId: "acp-reviewer-1",
      });
      expect(creates[0].envelope?.fence).toMatchObject({
        runId: childRunId,
        assignmentEpoch: 1,
      });
      // ADR-166 (N2): the idle re-message is a NEW driver generation minted as
      // `resume` inside the claim.
      const assignments = await pool.query(
        `SELECT "epoch", "state", "placement_reason" FROM "execution_assignments"
        WHERE "run_id" = $1 ORDER BY "epoch"`,
        [childRunId],
      );

      expect(assignments.rows).toEqual([
        { epoch: 1, state: "active", placement_reason: "resume" },
      ]);
    } finally {
      completeTurn();
      await response;
    }
    const res = await response;
    const turns = await pool.query<{ id: string }>(
      `SELECT id FROM agent_turns WHERE run_id = $1`,
      [childRunId],
    );

    expect(turns.rows).toHaveLength(1);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      childRunId,
      messageId: turns.rows[0].id,
      messageState: "applied",
      status: "NeedsInputIdle",
      delivery: "queued",
    });
  });

  // ADR-182 D-C7: `mode: "steer"` reaches a RUNNING turn when the session
  // advertised steering; a parked child has none, so the message queues and
  // resumes the child exactly as `queue` would — the caller learns only how
  // it was delivered.
  it("(2c) mode steer on a parked child → queued delivery, no steer command", async () => {
    const orchestrator = await seedAgent("orchestrator");
    const worker = await seedAgent("reviewer-agent");
    const { runId: rootRunId, secret } =
      await seedOrchestratorRun(orchestrator);
    const childRunId = await seedParkedChild({
      agentId: worker,
      rootRunId,
      parentRunId: rootRunId,
      addressableKey: "reviewer",
      acpSessionId: "acp-reviewer-steer",
    });
    const res = await messagePost(
      jsonReq(MSG_URL, secret, {
        addressableKey: "reviewer",
        prompt: "also check the migration",
        mode: "steer",
      }),
      {},
    );
    const turns = await pool.query<{ id: string; variant: string }>(
      `SELECT id, variant FROM agent_turns WHERE run_id = $1`,
      [childRunId],
    );

    expect(res.status).toBe(200);
    expect(turns.rows).toEqual([
      { id: turns.rows[0].id, variant: "persistent_message" },
    ]);
    expect(await res.json()).toEqual({
      childRunId,
      messageId: turns.rows[0].id,
      messageState: "applied",
      status: "NeedsInputIdle",
      delivery: "queued",
    });
    expect(fake.callsOf("steer")).toEqual([]);
    expect(promptsSent()).toHaveLength(1);
  });

  // ADR-182 D-C7: the positive path — a running child whose session
  // advertised steering gets the message injected into its running turn.
  it("(2e) mode steer on a child whose turn is running → steered, one steer, no new prompt", async () => {
    let finishTurn: () => void = () => {};
    const turnHeld = new Promise<void>((resolve) => {
      finishTurn = resolve;
    });

    fake.setSteering(true);
    fake.setPromptBehavior(async () => {
      await turnHeld;

      return { stopReason: "end_turn", meta: null };
    });
    try {
      const orchestrator = await seedAgent("orchestrator");
      const worker = await seedAgent("reviewer-agent");
      const { runId: rootRunId, secret } =
        await seedOrchestratorRun(orchestrator);
      const childRunId = await seedRunningChild({
        agentId: worker,
        parentRunId: rootRunId,
        rootRunId,
        addressableKey: "steerable",
        acpSessionId: "acp-steerable",
      });

      await seedLive(childRunId, "acp-steerable");
      const running = sendAgentMessage(childRunId, "start the review", {
        db,
        executionHosts: hosts,
      });

      await expect
        .poll(
          async () =>
            (
              await pool.query<{ state: string }>(
                `SELECT state FROM execution_commands WHERE run_id = $1 AND kind = 'session.prompt'`,
                [childRunId],
              )
            ).rows.map((row) => row.state),
          { timeout: 15_000, interval: 25 },
        )
        .toEqual(["accepted"]);
      const res = await messagePost(
        jsonReq(MSG_URL, secret, {
          addressableKey: "steerable",
          prompt: "also check the migration",
          mode: "steer",
        }),
        {},
      );
      const turns = await pool.query<{ id: string; variant: string }>(
        `SELECT id, variant FROM agent_turns WHERE run_id = $1 ORDER BY ordinal`,
        [childRunId],
      );

      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({
        childRunId,
        messageId: turns.rows[1].id,
        messageState: "applied",
        status: "Running",
        delivery: "steered",
      });
      expect(turns.rows.map((row) => row.variant)).toEqual([
        "live_message",
        "steer",
      ]);
      expect(fake.callsOf("steer")).toHaveLength(1);
      expect(promptsSent()).toHaveLength(1);
      finishTurn();
      await running;
    } finally {
      finishTurn();
      fake.setSteering(false);
    }
  });

  it("(2d) an unknown delivery mode is refused before any acceptance", async () => {
    const orchestrator = await seedAgent("orchestrator");
    const worker = await seedAgent("reviewer-agent");
    const { runId: rootRunId, secret } =
      await seedOrchestratorRun(orchestrator);
    const childRunId = await seedParkedChild({
      agentId: worker,
      rootRunId,
      parentRunId: rootRunId,
      addressableKey: "reviewer",
    });
    const res = await messagePost(
      jsonReq(MSG_URL, secret, {
        addressableKey: "reviewer",
        prompt: "x",
        mode: "interrupt",
      }),
      {},
    );
    const turns = await pool.query(
      `SELECT id FROM agent_turns WHERE run_id = $1`,
      [childRunId],
    );

    expect(res.status).toBe(422);
    expect(((await res.json()) as { code: string }).code).toBe("CONFIG");
    expect(turns.rows).toEqual([]);
  });

  it("(2b) a key in ANOTHER tree → PRECONDITION, no delivery", async () => {
    const orchestrator = await seedAgent("orchestrator");
    const worker = await seedAgent("reviewer-agent");

    // The caller's own tree.
    const { secret } = await seedOrchestratorRun(orchestrator);

    // A DIFFERENT tree with a persistent child keyed 'reviewer'.
    const { runId: otherRoot } = await seedOrchestratorRun(orchestrator);

    await seedParkedChild({
      agentId: worker,
      rootRunId: otherRoot,
      parentRunId: otherRoot,
      addressableKey: "reviewer",
    });

    const res = await messagePost(
      jsonReq(MSG_URL, secret, {
        addressableKey: "reviewer",
        prompt: "should not reach the other tree",
      }),
      {},
    );

    expect(res.status).toBe(409);
    expect(((await res.json()) as { code: string }).code).toBe("PRECONDITION");
    expect(fake.callsOf("createSession")).toEqual([]);
  });

  // Exactly one identifier, as on the delegate target (ADR-163 D4): when the
  // key and the id name different children, honouring either one sends the
  // prompt to a child the caller may not have meant.
  it("(2f) addressableKey AND childRunId naming different children → CONFIG, nothing accepted", async () => {
    const orchestrator = await seedAgent("orchestrator");
    const worker = await seedAgent("reviewer-agent");
    const { runId: rootRunId, secret } =
      await seedOrchestratorRun(orchestrator);
    const keyed = await seedRunningChild({
      agentId: worker,
      parentRunId: rootRunId,
      rootRunId,
      addressableKey: "reviewer",
      acpSessionId: null,
    });
    const other = await seedRunningChild({
      agentId: worker,
      parentRunId: rootRunId,
      rootRunId,
      addressableKey: "writer",
      acpSessionId: null,
    });

    const res = await messagePost(
      jsonReq(MSG_URL, secret, {
        addressableKey: "reviewer",
        childRunId: other,
        prompt: "which child is this for?",
      }),
      {},
    );

    expect(res.status).toBe(422);
    expect(((await res.json()) as { code: string }).code).toBe("CONFIG");

    const turns = await pool.query(
      `SELECT count(*)::int AS n FROM "agent_turns" WHERE "run_id" = ANY($1)`,
      [[keyed, other]],
    );

    expect(turns.rows[0].n).toBe(0);
  });

  it("(3) two persistent delegations with the same key in one tree → 2nd is CONFLICT", async () => {
    const orchestrator = await seedAgent("orchestrator");
    const worker = await seedAgent("reviewer-agent");
    const { secret } = await seedOrchestratorRun(orchestrator);

    const first = await delegatePost(
      jsonReq(DEL_URL, secret, {
        target: { agentId: worker },
        mode: "run",
        prompt: "first persistent child",
        persistent: true,
        addressableKey: "reviewer",
      }),
      {},
    );

    expect(first.status).toBe(202);

    const second = await delegatePost(
      jsonReq(DEL_URL, secret, {
        target: { agentId: worker },
        mode: "run",
        prompt: "duplicate key",
        persistent: true,
        addressableKey: "reviewer",
      }),
      {},
    );

    expect(second.status).toBe(409);
    expect(((await second.json()) as { code: string }).code).toBe("CONFLICT");

    // Exactly one persistent child with that key in the tree.
    const cnt = await pool.query(
      `SELECT count(*)::int AS n FROM "runs" WHERE "persistent" = true AND "addressable_key" = 'reviewer'`,
    );

    expect(cnt.rows[0].n).toBe(1);
  });

  it("(3b) the same key in DIFFERENT trees → both ok", async () => {
    const orchestrator = await seedAgent("orchestrator");
    const worker = await seedAgent("reviewer-agent");
    const { runId: rootA, secret: secretA } =
      await seedOrchestratorRun(orchestrator);
    const { runId: rootB, secret: secretB } =
      await seedOrchestratorRun(orchestrator);

    const a = await delegatePost(
      jsonReq(DEL_URL, secretA, {
        target: { agentId: worker },
        mode: "run",
        prompt: "tree A child",
        persistent: true,
        addressableKey: "reviewer",
      }),
      {},
    );
    const b = await delegatePost(
      jsonReq(DEL_URL, secretB, {
        target: { agentId: worker },
        mode: "run",
        prompt: "tree B child",
        persistent: true,
        addressableKey: "reviewer",
      }),
      {},
    );

    expect(a.status).toBe(202);
    expect(b.status).toBe(202);
    const children = await pool.query<{ root_run_id: string; status: string }>(
      `SELECT root_run_id, status FROM runs
       WHERE root_run_id = ANY($1) AND addressable_key = 'reviewer' AND persistent
       ORDER BY root_run_id`,
      [[rootA, rootB]],
    );

    expect(children.rows).toEqual(
      [rootA, rootB]
        .sort()
        .map((root) => ({ root_run_id: root, status: "Pending" })),
    );
  });

  it("(4) delegate persistent=true with no addressableKey → CONFIG, no child", async () => {
    const orchestrator = await seedAgent("orchestrator");
    const worker = await seedAgent("reviewer-agent");
    const { runId, secret } = await seedOrchestratorRun(orchestrator);

    const res = await delegatePost(
      jsonReq(DEL_URL, secret, {
        target: { agentId: worker },
        mode: "run",
        prompt: "persistent without a key",
        persistent: true,
      }),
      {},
    );

    expect(res.status).toBe(422);
    expect(((await res.json()) as { code: string }).code).toBe("CONFIG");

    const children = await pool.query(
      `SELECT id FROM runs WHERE parent_run_id = $1`,
      [runId],
    );

    expect(children.rows).toEqual([]);
  });

  // sendAgentMessage's LIVE branch: a Running child gets the prompt delivered to
  // its already-attached supervisor session. Driven directly (the route does not
  // inject listSessions/api) so the delivery is observable.
  it("(5) re-messages a LIVE (Running) child → delivers the prompt to its session", async () => {
    const orchestrator = await seedAgent("orchestrator");
    const worker = await seedAgent("reviewer-agent");
    const { runId: rootRunId } = await seedOrchestratorRun(orchestrator);
    const childRunId = await seedRunningChild({
      agentId: worker,
      parentRunId: rootRunId,
      rootRunId,
      addressableKey: "live",
      acpSessionId: "acp-live-child",
    });

    const sessionId = await seedLive(childRunId, "acp-live-child");

    const result = await sendAgentMessage(childRunId, "keep going", {
      db,
      executionHosts: hosts,
    });

    const turns = await pool.query<{ id: string }>(
      `SELECT id FROM agent_turns WHERE run_id = $1`,
      [childRunId],
    );

    expect(turns.rows).toHaveLength(1);
    expect(result).toEqual({
      childRunId,
      messageId: turns.rows[0].id,
      messageState: "applied",
      status: "NeedsInputIdle",
      delivery: "queued",
    });
    expect(fake.callsOf("createSession")).toHaveLength(1);
    expect(promptsSent()).toHaveLength(1);
    expect(promptsSent()[0][0]).toBe(sessionId);
    expect(promptsSent()[0][1]).toEqual({
      stepId: "agent",
      prompt: "keep going",
    });
  });

  it("queues input for a Running child with no ACP handle without premature delivery", async () => {
    const orchestrator = await seedAgent("orchestrator");
    const worker = await seedAgent("reviewer-agent");
    const { runId: rootRunId } = await seedOrchestratorRun(orchestrator);
    const childRunId = await seedRunningChild({
      agentId: worker,
      parentRunId: rootRunId,
      rootRunId,
      addressableKey: "live",
      acpSessionId: null,
    });

    const result = await sendAgentMessage(childRunId, "x", {
      db,
      executionHosts: hosts,
    });
    const turns = await pool.query<{ id: string; state: string }>(
      `SELECT id, state FROM agent_turns WHERE run_id = $1`,
      [childRunId],
    );

    expect(turns.rows).toEqual([{ id: result.messageId, state: "queued" }]);
    expect(result).toEqual({
      childRunId,
      messageId: turns.rows[0].id,
      messageState: "queued",
      status: "Running",
      delivery: "queued",
    });
    expect(promptsSent()).toEqual([]);
  });

  it("queues input for an unbound retained ACP handle without inventing a live session", async () => {
    const orchestrator = await seedAgent("orchestrator");
    const worker = await seedAgent("reviewer-agent");
    const { runId: rootRunId } = await seedOrchestratorRun(orchestrator);
    const childRunId = await seedRunningChild({
      agentId: worker,
      parentRunId: rootRunId,
      rootRunId,
      addressableKey: "live",
      acpSessionId: "acp-gone",
    });

    // No session matches acp-gone → no live supervisor session.
    const result = await sendAgentMessage(childRunId, "x", {
      db,
      executionHosts: hosts,
    });
    const turns = await pool.query<{ id: string; state: string }>(
      `SELECT id, state FROM agent_turns WHERE run_id = $1`,
      [childRunId],
    );

    expect(turns.rows).toEqual([{ id: result.messageId, state: "queued" }]);
    expect(result).toEqual({
      childRunId,
      messageId: turns.rows[0].id,
      messageState: "queued",
      status: "Running",
      delivery: "queued",
    });
    expect(promptsSent()).toEqual([]);
  });
});
