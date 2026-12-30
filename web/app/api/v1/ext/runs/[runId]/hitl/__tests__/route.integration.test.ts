import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import Ajv, { type AnySchemaObject } from "ajv";
import { parse } from "yaml";
import { eq } from "drizzle-orm";
import { type NodePgDatabase } from "drizzle-orm/node-postgres";
import { NextRequest } from "next/server";
import { Pool } from "pg";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

import { issueToken } from "@/lib/tokens/issue";
import { operationalContractFixture } from "@/test-support/operational-agent";
import * as schemaModule from "@/lib/db/schema";
import {
  testPlatformRunnerRow,
  testRunnerSnapshot,
} from "@/lib/__tests__/runner-fixtures";
import { MaisterError } from "@/lib/errors";
import {
  startMainPostgresTestDb,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";
import { fakeExecutionHosts } from "@/test-support/fake-execution-host";
import { git, initRepoWithWorktree } from "@/test-support/git-fixture";
import { rolloutAnswers, rolloutAsk } from "@/test-support/structured-ask-fixture";

const schema = schemaModule as unknown as Record<string, any>;
const browserResponder = vi.hoisted(() => ({ id: "" }));
const auditMockState = vi.hoisted(() => ({
  failSuccessScopes: new Set<string>(),
}));
const sourceCheck = vi.hoisted(() => ({ unavailableRun: "" }));
const supervisorMocks = vi.hoisted(() => ({
  checkSupervisorHealth: vi.fn(async () => ({ kind: "available" })),
  createSession: vi.fn(async (..._args: unknown[]) => ({
    sessionId: "resume-session",
    acpSessionId: "resume-acp",
  })),
  deliverPermission: vi.fn(async (..._args: unknown[]) => ({ ok: true })),
}));
const resumeDriverMocks = vi.hoisted(() => ({
  scheduleResumedSessionDrive: vi.fn(() => "resume-drive"),
}));

let testDatabase: StartedPostgresTestDb;
let pool: Pool;
let db: NodePgDatabase;

vi.mock("@/lib/db/client", () => ({ getDb: () => db }));
vi.mock("@/lib/brain/knowledge-run-disclosure", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/brain/knowledge-run-disclosure")>();

  return {
    ...actual,
    authorizeRunKnowledgeDisclosure: async (
      ...args: Parameters<typeof actual.authorizeRunKnowledgeDisclosure>
    ) => {
      if (args[1].kind === "token" && args[2] === sourceCheck.unavailableRun)
        throw new MaisterError("PRECONDITION", "Current source is unavailable", {
          details: { reason: "knowledge_reference_unavailable" },
        });

      return actual.authorizeRunKnowledgeDisclosure(...args);
    },
  };
});
vi.mock("@/lib/tokens/audit", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/tokens/audit")>();

  return {
    ...actual,
    recordTokenAudit: vi.fn(
      async (
        input: Parameters<typeof actual.recordTokenAudit>[0],
        d?: Parameters<typeof actual.recordTokenAudit>[1],
      ) => {
        if (
          input.result === "ok" &&
          auditMockState.failSuccessScopes.has(input.scopeUsed)
        ) {
          throw new Error("forced audit failure (atomicity test)");
        }

        return actual.recordTokenAudit(input, d);
      },
    ),
  };
});
vi.mock("@/lib/supervisor-client", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/lib/supervisor-client")>();

  return { ...actual, ...supervisorMocks };
});
vi.mock("@/lib/runs/resume-driver", () => resumeDriverMocks);
// ADR-166: the permission delivery rides a `session.input` command through the
// client bound to the run's assignment; route the wire call to the existing
// `deliverPermission` mock so every case keeps its supervisor-level assertions.
vi.mock("@/lib/execution-host", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/execution-host")>();

  return {
    ...actual,
    // The idle branch resolves the (fake, registered) local host before its
    // resume claim and creates the resumed session through the bound client.
    createExecutionHosts: () => ({
      // No transport override: host resolution rides the registered fake.
      transport: undefined,
      forRun: async (runId: string) => ({
        assignment: { id: `assignment-${runId}`, runId, epoch: 1 },
        createSession: (payload: unknown) =>
          supervisorMocks.createSession(payload),
        async prepareInput(
          _tx: unknown,
          sessionId: string,
          payload: { requestId: string; optionId?: string },
        ) {
          return {
            commandId: `cmd-${randomUUID()}`,
            payload,
            deliver: async (opts?: {
              onAck?: (
                tx: unknown,
                result: { ok: true; replayed: boolean },
              ) => Promise<void>;
            }) => {
              await supervisorMocks.deliverPermission(
                sessionId,
                payload.requestId,
                payload.optionId ?? "",
              );
              const result = { ok: true as const, replayed: false };

              await (db as any).transaction((tx: unknown) =>
                opts?.onAck?.(tx, result),
              );

              return result;
            },
          };
        },
        deliverInput: async () => ({ ok: true, replayed: false }),
        checkpoint: async (sessionId: string) => ({
          alreadyCheckpointed: false,
          sessionId,
          monotonicId: 1,
        }),
      }),
      forAssignment: vi.fn(),
      local: vi.fn(),
    }),
  };
});
vi.mock("@/lib/authz", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/authz")>()),
  requireActiveSession: vi.fn(async () => ({ id: browserResponder.id })),
  requireProjectAction: vi.fn(async () => {}),
  requireProjectActionForUser: vi.fn(async () => {}),
}));
vi.mock("@/auth", () => ({
  auth: vi.fn(async () => null),
}));
vi.mock(import("@/lib/worktree"), async (importOriginal) => ({
  ...(await importOriginal()),
  addWorktree: vi.fn(async () => {}),
  removeWorktree: vi.fn(async () => {}),
  listBranches: vi.fn(async () => ["main"]),
  resolveBaseCommit: vi.fn(
    async () => "0000000000000000000000000000000000000000",
  ),
}));
vi.mock("@/lib/scheduler", () => ({
  tryStartRun: vi.fn(async () => ({ started: false, queuePosition: 1 })),
  // ADR-121 (T14): the idle-resume cap-gate (resumeRun + agent hitl path) reads
  // these from the scheduler. Defaults model a free slot so the resume proceeds to
  // the claim exactly as before the cap-gate landed.
  takeSchedulerLock: vi.fn(async () => {}),
  countLiveRuns: vi.fn(async () => 0),
  effectivePoolCap: vi.fn(async () => ({
    cap: 6,
    fence: null,
    pressuredSince: null,
  })),
}));
vi.mock("@/lib/flows/runner", () => ({
  runFlow: vi.fn(async () => {}),
}));

let sessionRespond: typeof import("@/app/api/runs/[runId]/hitl/[hitlRequestId]/respond/route").POST;
let GET: typeof import("@/app/api/v1/ext/runs/[runId]/hitl/route").GET;
let POST: typeof import("@/app/api/v1/ext/runs/[runId]/hitl/[hitlRequestId]/respond/route").POST;

beforeAll(async () => {
  testDatabase = await startMainPostgresTestDb({
    databaseName: "ext_hitl_route_test",
  });

  pool = testDatabase.pool;
  db = testDatabase.db;
  // ADR-166: the resume claim mints on the local host — register a fake one.
  await fakeExecutionHosts(db);
}, 180_000);

afterAll(async () => {
  await testDatabase?.stop();
});

beforeAll(async () => {
  const hitlModule = await import("@/app/api/v1/ext/runs/[runId]/hitl/route");
  const respondModule =
    await import("@/app/api/v1/ext/runs/[runId]/hitl/[hitlRequestId]/respond/route");

  sessionRespond = (
    await import("@/app/api/runs/[runId]/hitl/[hitlRequestId]/respond/route")
  ).POST;
  GET = hitlModule.GET;
  POST = respondModule.POST;
});

async function seedProject(slug: string) {
  const projectId = randomUUID();
  const flowId = randomUUID();
  const executorId = randomUUID();
  const revisionId = randomUUID();

  await (db as any).insert(schema.projects).values({
    taskKey: `T${crypto.randomUUID().slice(0, 8)}`.toUpperCase(),
    id: projectId,
    slug,
    name: `Project ${slug}`,
    repoPath: `/tmp/${slug}`,
    maisterYamlPath: `/tmp/${slug}/maister.yaml`,
  });

  await (db as any)
    .insert(schema.platformAcpRunners)
    .values(testPlatformRunnerRow(executorId, "claude"));

  await (db as any).insert(schema.flowRevisions).values({
    id: revisionId,
    flowRefId: "bugfix",
    source: "github.com/x/y",
    versionLabel: "v1.0.0",
    resolvedRevision: `abc-${revisionId}`,
    manifestDigest: `sha256-${revisionId}`,
    installedPath: "/tmp/flows/bugfix",
    manifest: {
      schemaVersion: 1,
      name: "Bugfix",
      nodes: [
        {
          id: "run",
          type: "cli",
          action: { command: "echo ok" },
          transitions: { success: "done" },
        },
      ],
    },
    schemaVersion: 1,
    packageStatus: "Installed",
    setupStatus: "done",
  });

  await (db as any).insert(schema.flows).values({
    id: flowId,
    projectId,
    flowRefId: "bugfix",
    source: "github.com/x/y",
    version: "v1.0.0",
    installedPath: "/tmp/flows/bugfix",
    manifest: {
      schemaVersion: 1,
      name: "Bugfix",
      nodes: [
        {
          id: "run",
          type: "cli",
          action: { command: "echo ok" },
          transitions: { success: "done" },
        },
      ],
    },
    schemaVersion: 1,
    enabledRevisionId: revisionId,
    enablementState: "Enabled",
    trustStatus: "trusted",
  });

  return { slug, projectId, flowId, executorId };
}

async function seedUser(emailPrefix: string): Promise<string> {
  const userId = randomUUID();

  await (db as any).insert(schema.users).values({
    id: userId,
    email: `${emailPrefix}-${userId.slice(0, 8)}@example.test`,
    role: "member",
    accountStatus: "active",
    passwordHash: "x",
  });

  return userId;
}

async function seedProjectMember(
  projectId: string,
  userId: string,
): Promise<void> {
  await (db as any).insert(schema.projectMembers).values({
    projectId,
    userId,
    role: "member",
  });
}

async function issueGlobalUserToken(
  ownerUserId: string,
  scopes: Parameters<typeof issueToken>[0]["scopes"],
) {
  return issueToken(
    {
      projectId: null as unknown as string,
      name: "Global HITL Token",
      tokenKind: "user",
      ownerUserId,
      scopes,
    },
    db,
  );
}

async function seedRun(
  projectId: string,
  flowId: string,
  status: string = "Running",
  runKind: "agent" | "flow" = "flow",
  agentKind: "code_delivery" | "operational" = "code_delivery",
) {
  const runId = randomUUID();
  const taskId = randomUUID();
  const workspaceId = randomUUID();
  const runnerId = randomUUID();

  await (db as any)
    .insert(schema.platformAcpRunners)
    .values(testPlatformRunnerRow(runnerId, "claude"));

  await (db as any).insert(schema.tasks).values({
    number: Math.trunc(Math.random() * 1e9) + 1,
    id: taskId,
    projectId,
    title: "Test Task",
    prompt: "Do something",
    flowId,
    status: "InFlight",
    stage: "InFlight",
    attemptNumber: 1,
  });

  // Insert run before workspace (workspaces.run_id FK references runs.id).
  await (db as any).insert(schema.runs).values({
    id: runId,
    projectId,
    taskId,
    flowId,
    runKind,
    agentKind,
    agentWorkspace: agentKind === "operational" ? "worktree" : null,
    resultContract:
      agentKind === "operational" ? operationalContractFixture() : null,
    status,
    flowVersion: "v1.0.0",
    currentStepId: "step-1",
  });

  await (db as any).insert(schema.runSessions).values({
    id: randomUUID(),
    runId,
    sessionName: "default",
    runnerId,
    capabilityAgent: "claude",
    runnerSnapshot: testRunnerSnapshot(runnerId),
  });

  await (db as any).insert(schema.workspaces).values({
    id: workspaceId,
    projectId,
    runId,
    branch: "feature/test",
    worktreePath: `/tmp/maister/${projectId}/runs/${runId}`,
    parentRepoPath: `/tmp/maister/${projectId}`,
  });

  return { runId, taskId, workspaceId };
}

async function seedHitlRequest(
  runId: string,
  kind: "permission" | "form" | "human",
) {
  const hitlRequestId = randomUUID();
  let schema_: unknown;

  if (kind === "permission") {
    // Production shape written by runner-agent — carries supervisor-internal
    // handles the ext DTO MUST scrub (schema → null for permission). Options
    // match the optionIds the respond tests POST ("approve"/"reject").
    schema_ = {
      requestId: "req-1",
      options: [
        { optionId: "approve", label: "Approve" },
        { optionId: "reject", label: "Reject" },
      ],
      toolCall: { name: "bash", input: { command: "rm -rf /" } },
      supervisorSessionId: "sup-sess-SECRET",
    };
  } else if (kind === "form") {
    // Minimal valid form schema with one optional field so any object passes.
    schema_ = { schemaVersion: 1, fields: [{ name: "field", type: "string" }] };
  } else {
    schema_ = { schemaVersion: 1, fields: [] };
  }

  await (db as any).insert(schema.hitlRequests).values({
    id: hitlRequestId,
    runId,
    stepId: "step-1",
    kind,
    prompt: "Do you want to proceed?",
    schema: schema_,
  });

  return hitlRequestId;
}

async function seedPlanReviewDecisionRequest(runId: string): Promise<string> {
  const artifactId = randomUUID();
  const parentHitlRequestId = randomUUID();
  const hitlRequestId = randomUUID();

  await (db as any).insert(schema.artifactInstances).values({
    id: artifactId,
    runId,
    artifactDefId: "plan-review",
    nodeId: "improve",
    attempt: 1,
    kind: "plan",
    producer: "runner",
    locator: { kind: "file", path: "artifacts/plan-review.json" },
    validity: "current",
  });
  await (db as any).insert(schema.hitlRequests).values({
    id: parentHitlRequestId,
    runId,
    stepId: "step-1",
    kind: "human",
    prompt: "Review the plan",
    schema: { planReview: { answersVar: "plan_answers" } },
  });
  await (db as any).insert(schema.hitlRequests).values({
    id: hitlRequestId,
    runId,
    stepId: "step-1",
    kind: "decision_request",
    prompt: "Choose a database",
    schema: {
      version: 1,
      sourceArtifactId: artifactId,
      decisionId: "database",
      question: "Choose a database",
      options: [
        { id: "postgres", label: "Postgres", consequences: "Transactional" },
      ],
    },
    parentHitlRequestId,
    sourceArtifactId: artifactId,
    decisionId: "database",
  });

  return hitlRequestId;
}

async function seedHitlAssignment(args: {
  projectId: string;
  runId: string;
  hitlRequestId: string;
  actionKind: "permission" | "form" | "agent_question";
}): Promise<string> {
  const assignmentId = randomUUID();

  await (db as any).insert(schema.assignments).values({
    id: assignmentId,
    projectId: args.projectId,
    runId: args.runId,
    hitlRequestId: args.hitlRequestId,
    actionKind: args.actionKind,
    status: "open",
    roleRefs: [],
    title: "Answer HITL request",
  });

  return assignmentId;
}

async function seedAgentQuestion(args: {
  projectId: string;
  taskId: string;
  runId: string;
  sourceAgentId: string;
}): Promise<string> {
  const hitlRequestId = randomUUID();
  const questionSchema = {
    schemaVersion: 1,
    fields: [
      {
        name: "target",
        type: "enum",
        required: true,
        options: ["staging", "production"],
      },
    ],
  };

  await (db as any)
    .update(schema.runs)
    .set({ runKind: "agent" })
    .where(eq(schema.runs.id, args.runId));

  await (db as any).insert(schema.hitlRequests).values({
    id: hitlRequestId,
    runId: args.runId,
    stepId: "agent",
    kind: "agent_question",
    taskId: args.taskId,
    activationState: "active",
    reTriggerMode: "agent",
    prompt: "Which target should receive this deployment?",
    schema: questionSchema,
  });
  await (db as any).insert(schema.taskClarifications).values({
    id: randomUUID(),
    taskId: args.taskId,
    seq: 1,
    sourceHitlRequestId: hitlRequestId,
    originRunId: args.runId,
    originAgentId: args.sourceAgentId,
    originKind: "agent_run",
    question: "Which target should receive this deployment?",
    questionSchema,
    reTriggerMode: "agent",
  });
  await seedHitlAssignment({
    projectId: args.projectId,
    runId: args.runId,
    hitlRequestId,
    actionKind: "agent_question",
  });

  return hitlRequestId;
}

async function readAssignmentStatus(assignmentId: string): Promise<string> {
  const rows = await (db as any)
    .select({ status: schema.assignments.status })
    .from(schema.assignments)
    .where(eq(schema.assignments.id, assignmentId));

  return rows[0].status;
}

function makeGetRequest(runId: string, token: string): NextRequest {
  return new NextRequest(`http://localhost/api/v1/ext/runs/${runId}/hitl`, {
    method: "GET",
    headers: { authorization: `Bearer ${token}` },
  });
}

function makePostRequest(
  runId: string,
  hitlRequestId: string,
  token: string,
  body?: unknown,
): NextRequest {
  return new NextRequest(
    `http://localhost/api/v1/ext/runs/${runId}/hitl/${hitlRequestId}/respond`,
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${token}`,
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    },
  );
}

beforeEach(async () => {
  auditMockState.failSuccessScopes.clear();
  supervisorMocks.checkSupervisorHealth.mockReset();
  supervisorMocks.checkSupervisorHealth.mockResolvedValue({
    kind: "available",
  });
  supervisorMocks.createSession.mockReset();
  supervisorMocks.createSession.mockResolvedValue({
    sessionId: `resume-session-${randomUUID()}`,
    acpSessionId: `resume-acp-${randomUUID()}`,
  });
  supervisorMocks.deliverPermission.mockReset();
  supervisorMocks.deliverPermission.mockResolvedValue({ ok: true });
  resumeDriverMocks.scheduleResumedSessionDrive.mockReset();
  resumeDriverMocks.scheduleResumedSessionDrive.mockReturnValue("resume-drive");
  await db.delete(schema.tokenAuditLog as any);
});

describe("GET /api/v1/ext/runs/[runId]/hitl", () => {
  it("IT-EXTH-01 projects a v2 correction field through personal Run HITL", async () => {
    const { projectId, flowId } = await seedProject("external-v2-field");
    const owner = await seedUser("external-v2-owner");
    await seedProjectMember(projectId, owner);
    const token = await issueGlobalUserToken(owner, ["hitl:read", "hitl:inbox:read", "tasks:read"]);
    const { runId } = await seedRun(projectId, flowId, "NeedsInput");
    const id = await seedHitlRequest(runId, "form");
    const field = { id: "correction", type: "image", label: "Correction", required: false };
    const structuredAsk = {
      kind: "structured_ask", version: 2,
      sections: [{ title: "Review", questions: [field, {
        id: "task", type: "lookup", label: "Task", required: false, mode: "single",
        source: { kind: "server", catalog: "tasks" },
      }] }],
    };
    await db.update(schema.hitlRequests).set({ schema: { structuredAsk } })
      .where(eq(schema.hitlRequests.id, id));
    const response = await GET(makeGetRequest(runId, token.secret), {
      params: Promise.resolve({ runId }),
    });
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.hitl).toContainEqual(expect.objectContaining({ hitlRequestId: id }));
    expect(body.hitl).toContainEqual(expect.objectContaining({
      hitlRequestId: id, structuredAsk: expect.objectContaining({
        version: 2, sections: [expect.objectContaining({
          questions: expect.arrayContaining([expect.objectContaining({ id: "correction" })]),
        })],
      }),
    }));
    const request = (path: string) => new NextRequest("http://localhost/api/v1/ext" + path, {
      headers: { authorization: "Bearer " + token.secret },
    });
    const { GET: inbox } = await import("@/app/api/v1/ext/hitl/route");
    const page = await inbox(request("/hitl"));
    expect(page.status).toBe(200);
    expect((await page.json()).items).toContainEqual(expect.objectContaining({
      hitlRequestId: id, structuredAsk: expect.objectContaining({ version: 2 }),
    }));
    const path = "/runs/" + runId + "/hitl";
    const chunks = await GET(request(path + "?schemaRequestId=" + id), { params: Promise.resolve({ runId }) });
    expect(chunks.status).toBe(200);
    expect(Buffer.from((await chunks.json()).schemaChunk.chunk, "base64").toString()).toContain("correction");
    const { GET: lookup } = await import("@/app/api/v1/ext/runs/[runId]/hitl/[hitlRequestId]/lookup/[questionId]/route");
    const options = await lookup(request(path + "/" + id + "/lookup/task"), {
      params: Promise.resolve({ runId, hitlRequestId: id, questionId: "task" }),
    });
    expect(options.status, await options.clone().text()).toBe(200);
    const limited = await issueGlobalUserToken(owner, ["hitl:read"]);
    const lookupURL = path + "/" + id + "/lookup/task";
    const selectors = { runId, hitlRequestId: id, questionId: "task" };
    const missing = await lookup(new NextRequest("http://localhost/api/v1/ext" + lookupURL, {
      headers: { authorization: "Bearer " + limited.secret },
    }), { params: Promise.resolve(selectors) });
    expect(missing.status).toBe(403);
    await db.delete(schema.projectMembers).where(eq(schema.projectMembers.userId, owner));
    const authz = await import("@/lib/authz");
    const actual = await vi.importActual<typeof authz>("@/lib/authz");
    await vi.mocked(authz.requireProjectActionForUser).withImplementation(
      actual.requireProjectActionForUser,
      async () => {
        const revoked = await GET(request(path), { params: Promise.resolve({ runId }) });
        expect(revoked.status).toBe(404);
        const after = await inbox(request("/hitl"));
        expect(after.status).toBe(200);
        expect(await after.text()).not.toContain(id);
      },
    );
  });

  it("IT-EDGE-EXTH-01 conceals stored media and lookup identifiers, including invalid declarations", async () => {
    const { projectId, flowId } = await seedProject("external-v2-hidden");
    const owner = await seedUser("external-hidden-owner");
    await seedProjectMember(projectId, owner);
    const token = await issueGlobalUserToken(owner, ["hitl:read"]);
    const { runId } = await seedRun(projectId, flowId, "NeedsInput");
    const id = await seedHitlRequest(runId, "form");
    const fields = [
      { id: "photo", type: "image", label: "Correction", required: false },
      { id: "task", type: "lookup", label: "Task", required: false, mode: "single",
        source: { kind: "server", catalog: "tasks" } },
    ];
    const response = { answers: { photo: { attachmentId: "private-file" }, task: "private-task" } };
    for (const version of [2, 99]) {
      const structuredAsk = { kind: "structured_ask", version, sections: [{ title: "Review", questions: fields }] };
      await db.update(schema.hitlRequests).set({ schema: { structuredAsk }, response })
        .where(eq(schema.hitlRequests.id, id));
      const reply = await GET(makeGetRequest(runId, token.secret), {
        params: Promise.resolve({ runId }),
      });
      expect(reply.status).toBe(200);
      const body = await reply.json();
      expect(body.hitl).toContainEqual(expect.objectContaining({ hitlRequestId: id, storedResponse: null }));
      expect(JSON.stringify(body)).not.toMatch(/private-file|private-task/);
    }
  });

  it("lists pending HITL requests for a run with hitl:read token", async () => {
    const { projectId, flowId } = await seedProject(
      `ext-hitl-get-${randomUUID().slice(0, 8)}`,
    );
    const { runId } = await seedRun(projectId, flowId, "NeedsInput");
    const hitlId = await seedHitlRequest(runId, "permission");

    const token = await issueToken(
      { projectId, name: "test-token", createdByUserId: null },
      db,
    );

    const req = makeGetRequest(runId, token.secret);
    const res = await GET(req, { params: Promise.resolve({ runId }) });

    expect(res.status).toBe(200);
    const body = await res.json();

    expect(body).toHaveProperty("hitl");
    expect(Array.isArray(body.hitl)).toBe(true);
    expect(body.hitl).toContainEqual(
      expect.objectContaining({
        hitlRequestId: hitlId,
        kind: "permission",
      }),
    );

    // Contract: options are {optionId,label} objects (NOT bare strings) and an
    // array (never null) — matches docs/api/external ExtHitlRequestDTO.
    const permItem = body.hitl.find(
      (h: { hitlRequestId: string }) => h.hitlRequestId === hitlId,
    );

    expect(Array.isArray(permItem.options)).toBe(true);
    for (const opt of permItem.options) {
      expect(typeof opt).toBe("object");
      expect(typeof opt.optionId).toBe("string");
      expect(typeof opt.label).toBe("string");
    }

    // Trust boundary: permission `schema` is scrubbed to null — the
    // supervisor-internal handles (supervisorSessionId/requestId/toolCall) must
    // NEVER cross to an external token holder (matches the OpenAPI contract).
    expect(permItem.schema).toBeNull();
    expect(JSON.stringify(body)).not.toContain("sup-sess-SECRET");

    // Verify audit row written
    const auditRows = await db
      .select()
      .from(schema.tokenAuditLog as any)
      .execute();

    expect(auditRows.length).toBeGreaterThan(0);
    expect(auditRows[auditRows.length - 1]).toMatchObject({
      result: "ok",
      status_code: 200,
    });
  });

  it("shows a claimed Running permission with only its public replay answer", async () => {
    const { projectId, flowId } = await seedProject(
      `ext-hitl-stored-${randomUUID().slice(0, 8)}`,
    );
    const { runId } = await seedRun(projectId, flowId, "Running");
    const hitlRequestId = await seedHitlRequest(runId, "permission");

    await db
      .update(schema.hitlRequests)
      .set({
        response: {
          optionId: "approve",
          _delivery: { commandId: "private-command" },
          _agentResume: { assignmentId: "private-assignment" },
        },
      })
      .where(eq(schema.hitlRequests.id, hitlRequestId));
    const token = await issueToken(
      { projectId, name: "stored-read", createdByUserId: null },
      db,
    );
    const res = await GET(makeGetRequest(runId, token.secret), {
      params: Promise.resolve({ runId }),
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    const item = body.hitl.find(
      (row: { hitlRequestId: string }) => row.hitlRequestId === hitlRequestId,
    );

    expect(item).toMatchObject({
      answerState: "answer_stored",
      storedResponse: { optionId: "approve" },
    });
    expect(JSON.stringify(item)).not.toContain("private-command");
    expect(JSON.stringify(item)).not.toContain("private-assignment");
  });

  it("lists an active agent question after its source run has completed", async () => {
    const { projectId, flowId } = await seedProject(
      `ext-hitl-agent-question-get-${randomUUID().slice(0, 8)}`,
    );
    const { runId, taskId } = await seedRun(projectId, flowId, "Done", "agent");
    const hitlId = await seedAgentQuestion({
      projectId,
      taskId,
      runId,
      sourceAgentId: "test:agent-question",
    });
    const token = await issueToken(
      { projectId, name: "agent-question-reader", createdByUserId: null },
      db,
    );

    const res = await GET(makeGetRequest(runId, token.secret), {
      params: Promise.resolve({ runId }),
    });

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      hitl: [
        {
          hitlRequestId: hitlId,
          kind: "agent_question",
          prompt: "Which target should receive this deployment?",
          schema: {
            schemaVersion: 1,
            fields: [expect.objectContaining({ name: "target" })],
          },
        },
      ],
    });
  });

  it("does NOT list an unresponded HITL for a run that is not awaiting input (status filter)", async () => {
    // Regression for the stale-HITL leak: a Running (non-pending) run with an
    // unanswered HITL row must return an EMPTY list — only NeedsInput/
    // NeedsInputIdle runs are pending.
    const { projectId, flowId } = await seedProject(
      `ext-hitl-stale-${randomUUID().slice(0, 8)}`,
    );
    const { runId } = await seedRun(projectId, flowId, "Running");

    await seedHitlRequest(runId, "permission");

    const token = await issueToken(
      { projectId, name: "test-token", createdByUserId: null },
      db,
    );

    const req = makeGetRequest(runId, token.secret);
    const res = await GET(req, { params: Promise.resolve({ runId }) });

    expect(res.status).toBe(200);
    const body = await res.json();

    expect(body.hitl).toEqual([]);
  });

  it("returns 404 (existence-hide) for cross-project runId", async () => {
    const { projectId: proj1, flowId: flow1 } = await seedProject(
      `ext-hitl-cross1-${randomUUID().slice(0, 8)}`,
    );
    const { projectId: proj2 } = await seedProject(
      `ext-hitl-cross2-${randomUUID().slice(0, 8)}`,
    );
    const { runId } = await seedRun(proj1, flow1);

    const token = await issueToken(
      { projectId: proj2, name: "test-token", createdByUserId: null },
      db,
    );

    const req = makeGetRequest(runId, token.secret);
    const res = await GET(req, { params: Promise.resolve({ runId }) });

    expect(res.status).toBe(404);

    // Verify audit row written for the error
    const auditRows = await db
      .select()
      .from(schema.tokenAuditLog as any)
      .execute();

    expect(auditRows.length).toBeGreaterThan(0);
    expect(auditRows[0]).toMatchObject({
      result: "error",
      status_code: 404,
    });
  });

  it("returns 403 when token lacks hitl:read scope", async () => {
    const { projectId, flowId } = await seedProject(
      `ext-hitl-scope-${randomUUID().slice(0, 8)}`,
    );
    const { runId } = await seedRun(projectId, flowId);

    // Issue token with custom scopes that exclude hitl:read
    const token = await issueToken(
      { projectId, name: "limited-token", createdByUserId: null },
      db,
    );

    // Update token scopes to ["other:scope"] (normally done at issue time)
    await (db as any)
      .update(schema.projectTokens)
      .set({ scopes: ["other:scope"] })
      .where(eq(schema.projectTokens.id, token.tokenId));

    const req = makeGetRequest(runId, token.secret);
    const res = await GET(req, { params: Promise.resolve({ runId }) });

    expect(res.status).toBe(403);
    const body = await res.json();

    expect(body.code).toBe("UNAUTHORIZED");
    // Verify scope is not leaked
    expect(body.message).not.toContain("other:scope");

    // Verify audit row written
    const auditRows = await db
      .select()
      .from(schema.tokenAuditLog as any)
      .execute();

    expect(auditRows.length).toBeGreaterThan(0);
    expect(auditRows[0]).toMatchObject({
      result: "error",
      status_code: 403,
    });
  });

  it("returns 200 when token has wildcard scope", async () => {
    const { projectId, flowId } = await seedProject(
      `ext-hitl-wildcard-${randomUUID().slice(0, 8)}`,
    );
    const { runId } = await seedRun(projectId, flowId);

    await seedHitlRequest(runId, "permission");

    const token = await issueToken(
      { projectId, name: "wildcard-token", createdByUserId: null },
      db,
    );

    const req = makeGetRequest(runId, token.secret);
    const res = await GET(req, { params: Promise.resolve({ runId }) });

    expect(res.status).toBe(200);
  });
});

describe("POST /api/v1/ext/runs/[runId]/hitl/[hitlRequestId]/respond", () => {
  it.each(["permission", "form"] as const)("IT-EXTH-03 reconciles a lost %s response across P, U and S", async (kind) => {
    const { projectId, flowId } = await seedProject("receipt-" + kind);
    const owner = await seedUser("receipt-" + kind);
    await seedProjectMember(projectId, owner);
    const reader = await issueGlobalUserToken(owner, ["hitl:read", "hitl:respond"]);
    const projectUser = await issueToken({
      name: "Project responder", tokenKind: "user", projectId, ownerUserId: owner, scopes: ["hitl:respond"],
    }, db);
    const service = await issueToken({ name: "Service responder", projectId, scopes: ["hitl:respond"] }, db);
    for (const [credential, token] of [["P", reader], ["U", projectUser], ["S", service]] as const) {
      const { runId } = await seedRun(projectId, flowId, "NeedsInput");
      const hitlRequestId = await seedHitlRequest(runId, kind);
      const params = { params: Promise.resolve({ runId, hitlRequestId }) };
      const body = kind === "permission" ? { optionId: "approve" } : { response: { field: "private-input" } };
      const result = await POST(makePostRequest(runId, hitlRequestId, token.secret, body), params);
      expect(result.status, await result.clone().text()).toBe(200);
      const { rows } = await pool.query(
        `SELECT h.accepted_id, h.answer_accepted_at, h.answer_attribution, r.token_id,
          r.credential_class, r.owner_user_id, r.answer_digest
         FROM hitl_requests h JOIN hitl_api_answer_receipts r ON r.hitl_request_id = h.id WHERE h.id = $1`,
        [hitlRequestId],
      );
      expect(rows).toEqual([expect.objectContaining({
        accepted_id: expect.any(String), answer_accepted_at: expect.any(Date), answer_attribution: null,
        token_id: token.tokenId, credential_class: credential,
        owner_user_id: credential === "S" ? null : owner, answer_digest: expect.stringMatching(/^[a-f0-9]{64}$/),
      })]);
      const receipt = await readReceipt(runId, hitlRequestId, reader.secret);
      expect(receipt.status).toBe(200);
      const data = await receipt.json();
      expect(data).toMatchObject({
        acceptedId: rows[0].accepted_id, channel: "api", state: "accepted", delivery: "delivered",
        sameCredential: credential === "P", retryAllowed: false, fileDelivery: "unneeded",
      });
      expect(JSON.stringify(data)).not.toContain("private-input");
      expect(JSON.stringify(data)).not.toContain(token.tokenId);
      expect((await readReceipt(runId, hitlRequestId, service.secret)).status).toBe(403);
    }
  });

  it("IT-EDGE-EXTH-03 withholds legacy delivery without evidence and rejects a revoked reader", async () => {
    const { projectId, flowId } = await seedProject("legacy-receipt");
    const owner = await seedUser("legacy-receipt");
    await seedProjectMember(projectId, owner);
    const reader = await issueGlobalUserToken(owner, ["hitl:read"]);
    const { runId } = await seedRun(projectId, flowId, "NeedsInput");
    const id = await seedHitlRequest(runId, "permission");
    await db.update(schema.hitlRequests).set({ respondedAt: new Date(), response: { optionId: "approve" } })
      .where(eq(schema.hitlRequests.id, id));
    expect(await (await readReceipt(runId, id, reader.secret)).json()).toEqual({
      state: "unknown", retryAllowed: false, nextAction: "open_web",
    });
    const { projectHitlAnswer } = await import("@/lib/hitl-answer-view");
    expect(projectHitlAnswer({ kind: "permission", response: { optionId: "approve" },
      responseIsNotNull: true, respondedAt: new Date() })).toEqual({ answerState: "closed", storedResponse: null });
    await db.delete(schema.projectMembers).where(eq(schema.projectMembers.userId, owner));
    const authz = await import("@/lib/authz");
    const actual = await vi.importActual<typeof authz>("@/lib/authz");
    await vi.mocked(authz.requireProjectActionForUser).withImplementation(actual.requireProjectActionForUser, async () => {
      expect((await readReceipt(runId, id, reader.secret)).status).toBe(404);
    });
  });

  async function readReceipt(runId: string, hitlRequestId: string, secret: string) {
    const route = await import("../[hitlRequestId]/answer/route");
    return route.GET(new NextRequest(`http://localhost/api/v1/ext/runs/${runId}/hitl/${hitlRequestId}/answer`, {
      headers: { authorization: "Bearer " + secret },
    }), { params: Promise.resolve({ runId, hitlRequestId }) });
  }

  it("answers a permission HITL with hitl:respond token → 200", async () => {
    const { projectId, flowId } = await seedProject(
      `ext-hitl-post-perm-${randomUUID().slice(0, 8)}`,
    );
    // A pending permission HITL always sits at NeedsInput (runner-agent.ts sets
    // it on permission_request); "Running" is never an answerable permission state.
    const { runId } = await seedRun(projectId, flowId, "NeedsInput");
    const hitlId = await seedHitlRequest(runId, "permission");

    const token = await issueToken(
      { projectId, name: "responder-token", createdByUserId: null },
      db,
    );

    // Update token scopes to ["hitl:respond"]
    await (db as any)
      .update(schema.projectTokens)
      .set({ scopes: ["hitl:respond"] })
      .where(eq(schema.projectTokens.id, token.tokenId));

    const req = makePostRequest(runId, hitlId, token.secret, {
      optionId: "approve",
    });
    const res = await POST(req, {
      params: Promise.resolve({ runId, hitlRequestId: hitlId }),
    });

    expect(res.status).toBe(200);

    // Verify audit row written
    const auditRows = await db
      .select()
      .from(schema.tokenAuditLog as any)
      .execute();

    expect(auditRows.length).toBeGreaterThan(0);
    expect(auditRows[0]).toMatchObject({
      result: "ok",
    });
  });

  it("rejects a plan-review decision even when the token has hitl:respond", async () => {
    const { projectId, flowId } = await seedProject(
      `ext-hitl-plan-review-${randomUUID().slice(0, 8)}`,
    );
    const { runId } = await seedRun(projectId, flowId, "NeedsInput");
    const hitlRequestId = await seedPlanReviewDecisionRequest(runId);
    const token = await issueToken(
      { projectId, name: "plan-review-token", createdByUserId: null },
      db,
    );

    await (db as any)
      .update(schema.projectTokens)
      .set({ scopes: ["hitl:respond"] })
      .where(eq(schema.projectTokens.id, token.tokenId));

    const res = await POST(
      makePostRequest(runId, hitlRequestId, token.secret, {
        optionId: "postgres",
      }),
      { params: Promise.resolve({ runId, hitlRequestId }) },
    );

    expect(res.status).toBe(403);
    await expect(res.json()).resolves.toMatchObject({
      code: "UNAUTHORIZED",
    });
    const [decision] = await (db as any)
      .select()
      .from(schema.hitlRequests)
      .where(eq(schema.hitlRequests.id, hitlRequestId));

    expect(decision.respondedAt).toBeNull();
  });

  it("answers a form HITL with hitl:respond token → 200", async () => {
    const { projectId, flowId } = await seedProject(
      `ext-hitl-post-form-${randomUUID().slice(0, 8)}`,
    );
    // Form HITL requires the run to be in NeedsInput state
    const { runId } = await seedRun(projectId, flowId, "NeedsInput");
    const hitlId = await seedHitlRequest(runId, "form");

    const token = await issueToken(
      { projectId, name: "responder-token", createdByUserId: null },
      db,
    );

    // Update token scopes to ["hitl:respond"]
    await (db as any)
      .update(schema.projectTokens)
      .set({ scopes: ["hitl:respond"] })
      .where(eq(schema.projectTokens.id, token.tokenId));

    const req = makePostRequest(runId, hitlId, token.secret, {
      response: { field: "value" },
    });
    const res = await POST(req, {
      params: Promise.resolve({ runId, hitlRequestId: hitlId }),
    });

    expect(res.status).toBe(200);

    // Verify audit row written
    const auditRows = await db
      .select()
      .from(schema.tokenAuditLog as any)
      .execute();

    expect(auditRows.length).toBeGreaterThan(0);
    expect(auditRows[0]).toMatchObject({
      result: "ok",
    });
  });

  it("forced success-audit failure rolls back the HITL delivered marker", async () => {
    const { projectId, flowId } = await seedProject(
      `ext-hitl-audit-rb-${randomUUID().slice(0, 8)}`,
    );
    const { runId } = await seedRun(projectId, flowId, "NeedsInput");
    const hitlId = await seedHitlRequest(runId, "form");

    const token = await issueToken(
      { projectId, name: "responder-token", createdByUserId: null },
      db,
    );

    await (db as any)
      .update(schema.projectTokens)
      .set({ scopes: ["hitl:respond"] })
      .where(eq(schema.projectTokens.id, token.tokenId));

    auditMockState.failSuccessScopes.add("hitl:respond");

    const req = makePostRequest(runId, hitlId, token.secret, {
      response: { field: "value" },
    });

    await expect(
      POST(req, {
        params: Promise.resolve({ runId, hitlRequestId: hitlId }),
      }),
    ).rejects.toThrow("forced audit failure");

    const hitlRows = await (db as any)
      .select()
      .from(schema.hitlRequests)
      .where(eq(schema.hitlRequests.id, hitlId))
      .execute();

    expect(hitlRows[0].respondedAt).toBeNull();

    const auditRows = await db
      .select()
      .from(schema.tokenAuditLog as any)
      .execute();

    expect(auditRows).toHaveLength(0);
  });

  it("forced success-audit failure keeps idle permission resume state unclaimed", async () => {
    const { projectId, flowId } = await seedProject(
      `ext-hitl-idle-audit-rb-${randomUUID().slice(0, 8)}`,
    );
    const { runId } = await seedRun(projectId, flowId, "NeedsInputIdle");
    const hitlId = await seedHitlRequest(runId, "permission");

    await (db as any)
      .update(schema.runs)
      .set({
        checkpointAt: new Date(Date.now() - 60_000),
      })
      .where(eq(schema.runs.id, runId));

    await (db as any)
      .update(schema.runSessions)
      .set({ acpSessionId: "existing-acp-session" })
      .where(eq(schema.runSessions.runId, runId));

    const token = await issueToken(
      { projectId, name: "responder-token", createdByUserId: null },
      db,
    );

    await (db as any)
      .update(schema.projectTokens)
      .set({ scopes: ["hitl:respond"] })
      .where(eq(schema.projectTokens.id, token.tokenId));

    auditMockState.failSuccessScopes.add("hitl:respond");

    const req = makePostRequest(runId, hitlId, token.secret, {
      optionId: "approve",
    });

    await expect(
      POST(req, {
        params: Promise.resolve({ runId, hitlRequestId: hitlId }),
      }),
    ).rejects.toThrow("forced audit failure");

    const runRows = await (db as any)
      .select({ status: schema.runs.status })
      .from(schema.runs)
      .where(eq(schema.runs.id, runId));

    expect(runRows[0].status).toBe("NeedsInputIdle");
    expect(supervisorMocks.createSession).not.toHaveBeenCalled();
    expect(
      resumeDriverMocks.scheduleResumedSessionDrive,
    ).not.toHaveBeenCalled();

    const auditRows = await db
      .select()
      .from(schema.tokenAuditLog as any)
      .execute();

    expect(auditRows).toHaveLength(0);
  });

  it("forced success-audit failure rolls back already-delivered form assignment completion", async () => {
    const { projectId, flowId } = await seedProject(
      `ext-hitl-form-idem-audit-rb-${randomUUID().slice(0, 8)}`,
    );
    const { runId } = await seedRun(projectId, flowId, "NeedsInput");
    const hitlId = await seedHitlRequest(runId, "form");
    const assignmentId = await seedHitlAssignment({
      projectId,
      runId,
      hitlRequestId: hitlId,
      actionKind: "form",
    });

    await (db as any)
      .update(schema.hitlRequests)
      .set({ response: { field: "value" }, respondedAt: new Date() })
      .where(eq(schema.hitlRequests.id, hitlId));

    const token = await issueToken(
      { projectId, name: "responder-token", createdByUserId: null },
      db,
    );

    await (db as any)
      .update(schema.projectTokens)
      .set({ scopes: ["hitl:respond"] })
      .where(eq(schema.projectTokens.id, token.tokenId));

    auditMockState.failSuccessScopes.add("hitl:respond");

    const req = makePostRequest(runId, hitlId, token.secret, {
      response: { field: "value" },
    });

    await expect(
      POST(req, {
        params: Promise.resolve({ runId, hitlRequestId: hitlId }),
      }),
    ).rejects.toThrow("forced audit failure");

    expect(await readAssignmentStatus(assignmentId)).toBe("claimed");

    const auditRows = await db
      .select()
      .from(schema.tokenAuditLog as any)
      .execute();

    expect(auditRows).toHaveLength(0);
  });

  it("forced success-audit failure rolls back permission concurrent-winner assignment completion", async () => {
    const { projectId, flowId } = await seedProject(
      `ext-hitl-perm-race-audit-rb-${randomUUID().slice(0, 8)}`,
    );
    const { runId } = await seedRun(projectId, flowId, "NeedsInput");
    const hitlId = await seedHitlRequest(runId, "permission");
    const assignmentId = await seedHitlAssignment({
      projectId,
      runId,
      hitlRequestId: hitlId,
      actionKind: "permission",
    });

    supervisorMocks.deliverPermission.mockImplementationOnce(async () => {
      await (db as any)
        .update(schema.hitlRequests)
        .set({ respondedAt: new Date() })
        .where(eq(schema.hitlRequests.id, hitlId));

      throw new MaisterError("HITL_TIMEOUT", "forced concurrent winner");
    });

    const token = await issueToken(
      { projectId, name: "responder-token", createdByUserId: null },
      db,
    );

    await (db as any)
      .update(schema.projectTokens)
      .set({ scopes: ["hitl:respond"] })
      .where(eq(schema.projectTokens.id, token.tokenId));

    auditMockState.failSuccessScopes.add("hitl:respond");

    const req = makePostRequest(runId, hitlId, token.secret, {
      optionId: "approve",
    });

    await expect(
      POST(req, {
        params: Promise.resolve({ runId, hitlRequestId: hitlId }),
      }),
    ).rejects.toThrow("forced audit failure");

    expect(await readAssignmentStatus(assignmentId)).toBe("claimed");

    const auditRows = await db
      .select()
      .from(schema.tokenAuditLog as any)
      .execute();

    expect(auditRows).toHaveLength(0);
  });

  it("returns 404 (existence-hide) when hitlRequestId not found", async () => {
    const { projectId, flowId } = await seedProject(
      `ext-hitl-post-notfound-${randomUUID().slice(0, 8)}`,
    );
    const { runId } = await seedRun(projectId, flowId);

    const token = await issueToken(
      { projectId, name: "responder-token", createdByUserId: null },
      db,
    );

    await (db as any)
      .update(schema.projectTokens)
      .set({ scopes: ["hitl:respond"] })
      .where(eq(schema.projectTokens.id, token.tokenId));

    const fakeHitlId = randomUUID();
    const req = makePostRequest(runId, fakeHitlId, token.secret, {
      optionId: "approve",
    });
    const res = await POST(req, {
      params: Promise.resolve({ runId, hitlRequestId: fakeHitlId }),
    });

    expect(res.status).toBe(404);

    // Verify audit row written
    const auditRows = await db
      .select()
      .from(schema.tokenAuditLog as any)
      .execute();

    expect(auditRows.length).toBeGreaterThan(0);
    expect(auditRows[0]).toMatchObject({
      result: "error",
      status_code: 404,
    });
  });

  it("returns 409 on idempotent retry with conflicting payload", async () => {
    const { projectId, flowId } = await seedProject(
      `ext-hitl-post-409-${randomUUID().slice(0, 8)}`,
    );
    // A pending permission HITL always sits at NeedsInput (runner-agent.ts sets
    // it on permission_request); "Running" is never an answerable permission state.
    const { runId } = await seedRun(projectId, flowId, "NeedsInput");
    const hitlId = await seedHitlRequest(runId, "permission");

    const token = await issueToken(
      { projectId, name: "responder-token", createdByUserId: null },
      db,
    );

    await (db as any)
      .update(schema.projectTokens)
      .set({ scopes: ["hitl:respond"] })
      .where(eq(schema.projectTokens.id, token.tokenId));

    // First response
    const req1 = makePostRequest(runId, hitlId, token.secret, {
      optionId: "approve",
    });
    const res1 = await POST(req1, {
      params: Promise.resolve({ runId, hitlRequestId: hitlId }),
    });

    expect(res1.status).toBe(200);

    // Conflicting retry
    const req2 = makePostRequest(runId, hitlId, token.secret, {
      optionId: "reject",
    });
    const res2 = await POST(req2, {
      params: Promise.resolve({ runId, hitlRequestId: hitlId }),
    });

    expect(res2.status).toBe(409);
    const refusal = await res2.json();

    expect(Object.keys(refusal).sort()).toEqual(["code", "details", "message"]);
    expect(refusal.code).toBe("CONFLICT");
    expect(refusal.details).toEqual({ reason: "already_delivered" });
  });

  it("carries the resume-owned refusal reason through the external route", async () => {
    const { projectId, flowId } = await seedProject(
      `ext-hitl-resume-${randomUUID().slice(0, 8)}`,
    );
    const { runId } = await seedRun(projectId, flowId, "NeedsInput");
    const hitlRequestId = await seedHitlRequest(runId, "permission");

    await fakeExecutionHosts(db, { runId });
    const [run] = await (db as any)
      .select()
      .from(schema.runs)
      .where(eq(schema.runs.id, runId));

    expect(run.executionAssignmentId).toEqual(expect.any(String));
    await (db as any).insert(schema.nodeAttempts).values({
      id: randomUUID(),
      runId,
      nodeId: "step-1",
      nodeType: "ai_coding",
      attempt: 1,
      status: "Running",
      startedAt: new Date(),
      executionAssignmentId: run.executionAssignmentId,
      actionPromptOrdinal: 1,
      actionResume: {
        version: 1,
        kind: "permission",
        sourceCommandId: randomUUID(),
        sourceAssignmentId: randomUUID(),
        assignmentId: run.executionAssignmentId,
        promptOrdinal: 1,
        resumeSessionId: "acp-1",
        hitlRequestId,
        sourceRequestId: "req-1",
        optionId: "approve",
      },
    });
    const token = await issueToken(
      { projectId, name: "responder-token", createdByUserId: null },
      db,
    );

    await (db as any)
      .update(schema.projectTokens)
      .set({ scopes: ["hitl:respond"] })
      .where(eq(schema.projectTokens.id, token.tokenId));
    const response = await POST(
      makePostRequest(runId, hitlRequestId, token.secret, {
        optionId: "approve",
      }),
      {
        params: Promise.resolve({ runId, hitlRequestId }),
      },
    );

    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({
      code: "CONFLICT",
      details: { reason: "permission_resume_in_flight" },
    });
  });

  it("returns 422 (bad response) for invalid payload", async () => {
    const { projectId, flowId } = await seedProject(
      `ext-hitl-post-422-${randomUUID().slice(0, 8)}`,
    );
    const { runId } = await seedRun(projectId, flowId);
    const hitlId = await seedHitlRequest(runId, "permission");

    const token = await issueToken(
      { projectId, name: "responder-token", createdByUserId: null },
      db,
    );

    await (db as any)
      .update(schema.projectTokens)
      .set({ scopes: ["hitl:respond"] })
      .where(eq(schema.projectTokens.id, token.tokenId));

    // Missing optionId for permission
    const req = makePostRequest(runId, hitlId, token.secret, {});
    const res = await POST(req, {
      params: Promise.resolve({ runId, hitlRequestId: hitlId }),
    });

    expect(res.status).toBe(422);
  });

  it("D7: returns 403 when token answers a human-kind HITL", async () => {
    const { projectId, flowId } = await seedProject(
      `ext-hitl-d7-${randomUUID().slice(0, 8)}`,
    );
    const { runId } = await seedRun(projectId, flowId);
    const hitlId = await seedHitlRequest(runId, "human");

    const token = await issueToken(
      { projectId, name: "responder-token", createdByUserId: null },
      db,
    );

    await (db as any)
      .update(schema.projectTokens)
      .set({ scopes: ["hitl:respond"] })
      .where(eq(schema.projectTokens.id, token.tokenId));

    const req = makePostRequest(runId, hitlId, token.secret, {
      response: { decision: "approved" },
    });
    const res = await POST(req, {
      params: Promise.resolve({ runId, hitlRequestId: hitlId }),
    });

    expect(res.status).toBe(403);
    const body = await res.json();

    expect(body.code).toBe("UNAUTHORIZED");
  });

  it("R1-01 persists and delivers the same canonical answer through an actual Human form", async () => {
    const { projectId, flowId } = await seedProject("r1-rollout-" + randomUUID().slice(0, 8));
    const ownerUserId = await seedUser("rollout-owner");
    await seedProjectMember(projectId, ownerUserId);
    const { runId, taskId } = await seedRun(projectId, flowId, "NeedsInput");
    const hitlRequestId = await seedHitlRequest(runId, "form");
    await db.update(schema.hitlRequests).set({ schema: { structuredAsk: rolloutAsk } })
      .where(eq(schema.hitlRequests.id, hitlRequestId));
    const token = await issueGlobalUserToken(ownerUserId, ["hitl:respond:human", "tasks:read"]);
    const additionalNote = "Keep the readback within the selected rollout.";
    const response = { answers: { ...rolloutAnswers, tasks: [taskId] } };
    const expected = {
      answers: {
        ...rolloutAnswers,
        tasks: [taskId],
        deadline: "2028-02-29T12:00:00Z",
        checks: [{ value: "full" }, { value: "smoke" }],
      },
    };
    const root = await mkdtemp(join(tmpdir(), "r1-composite-answer-"));
    vi.stubEnv("MAISTER_RUNTIME_ROOT", root);
    try {
      const result = await POST(makePostRequest(runId, hitlRequestId, token.secret, { response, additionalNote }), {
        params: Promise.resolve({ runId, hitlRequestId }),
      });
      expect(result.status, await result.clone().text()).toBe(200);
      const [row] = await db.select().from(schema.hitlRequests).where(eq(schema.hitlRequests.id, hitlRequestId));
      expect(row).toMatchObject({ response: expected, respondedAt: expect.any(Date), additionalNote });
      const [project] = await db.select({ slug: schema.projects.slug }).from(schema.projects).where(eq(schema.projects.id, projectId));
      const delivered = await readFile(join(root, ".maister", project.slug, "runs", runId, "input-step-1.json"), "utf8");
      expect(JSON.parse(delivered)).toEqual({ ...expected, additionalNote });
    } finally {
      vi.unstubAllEnvs();
      await rm(root, { recursive: true, force: true });
    }
  });

  it("applies the same UTF-8 budget to both R1 transports and preserves legacy bodies", async () => {
    const { projectId, flowId } = await seedProject("r1-body-budget");
    const owner = await seedUser("budget-owner");

    await seedProjectMember(projectId, owner);
    browserResponder.id = owner;
    const token = await issueGlobalUserToken(owner, [
      "hitl:respond:human",
      "hitl:respond",
    ]);
    const form = { response: { answers: { value: "é" } } };
    const atLimit = JSON.stringify(form).padEnd(32768 - 1, " ");

    expect(Buffer.byteLength(atLimit, "utf8")).toBe(32768);
    const post = (
      runId: string,
      id: string,
      body: string,
      viaToken: boolean,
    ) => {
      const request = new NextRequest("http://localhost/respond", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(viaToken ? { authorization: `Bearer ${token.secret}` } : { origin: "http://localhost" }),
        },
        body,
      });

      return (viaToken ? POST : sessionRespond)(request, {
        params: Promise.resolve({ runId, hitlRequestId: id }),
      });
    };

    for (const viaToken of [false, true]) {
      const { runId } = await seedRun(projectId, flowId, "NeedsInput");
      const taggedId = await seedHitlRequest(runId, "form");

      await db
        .update(schema.hitlRequests)
        .set({
          schema: {
            structuredAsk: {
              kind: "structured_ask",
              version: 1,
              sections: [
                {
                  title: "Budget",
                  questions: [
                    {
                      id: "value",
                      type: "text",
                      label: "Value",
                      required: true,
                    },
                  ],
                },
              ],
            },
          },
        })
        .where(eq(schema.hitlRequests.id, taggedId));
      const oversized = await post(runId, taggedId, atLimit + " ", viaToken);

      expect(oversized.status).toBe(413);
      expect(await oversized.json()).toMatchObject({
        code: "CONFIG",
        details: { reason: "json_body_too_large" },
      });
      expect(
        (
          await post(
            runId,
            taggedId,
            JSON.stringify({ ...form, unknown: true }),
            viaToken,
          )
        ).status,
      ).toBe(400);
      const accepted = await post(runId, taggedId, atLimit, viaToken);

      expect(accepted.status, await accepted.text()).toBe(200);
    }
    const { runId } = await seedRun(projectId, flowId, "NeedsInput");
    const hitlRequestId = await seedHitlRequest(runId, "form");
    const oversizedLegacy = await post(
      runId,
      hitlRequestId,
      JSON.stringify({ response: { field: "é".repeat(32768) } }),
      true,
    );

    expect(oversizedLegacy.status, await oversizedLegacy.text()).toBe(413);
    const legacy = await post(
      runId,
      hitlRequestId,
      JSON.stringify({ response: { field: "é".repeat(17000) } }),
      true,
    );

    expect(legacy.status, await legacy.text()).toBe(200);
  });

  it("IT-EXTH-05 commits an idle Flow wake in the delivery transaction", async () => {
    const { projectId, flowId } = await seedProject("idle-recovery");
    const owner = await seedUser("idle-owner");
    await seedProjectMember(projectId, owner);
    const { runId, taskId } = await seedRun(projectId, flowId, "NeedsInputIdle");
    const id = await seedHitlRequest(runId, "form");
    await db.update(schema.hitlRequests).set({ schema: { structuredAsk: rolloutAsk } })
      .where(eq(schema.hitlRequests.id, id));
    const token = await issueGlobalUserToken(owner, ["hitl:respond:human", "hitl:read", "tasks:read"]);
    await pool.query(`CREATE FUNCTION check_idle_delivery() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.id = '${id}' AND NEW.responded_at IS NOT NULL AND EXISTS (
          SELECT 1 FROM runs WHERE id = NEW.run_id AND status = 'NeedsInputIdle' AND resume_requested_at IS NULL
        ) THEN RAISE EXCEPTION 'idle delivery lost its wake'; END IF;
        RETURN NEW;
      END; $$;
      CREATE CONSTRAINT TRIGGER check_idle_delivery AFTER UPDATE ON hitl_requests DEFERRABLE INITIALLY DEFERRED
        FOR EACH ROW EXECUTE FUNCTION check_idle_delivery()`);
    try {
      const result = await POST(makePostRequest(runId, id, token.secret, {
        response: { answers: { ...rolloutAnswers, tasks: [taskId] } },
      }), { params: Promise.resolve({ runId, hitlRequestId: id }) });
      expect(result.ok, await result.clone().text()).toBe(true);
    } finally {
      await pool.query("DROP TRIGGER check_idle_delivery ON hitl_requests; DROP FUNCTION check_idle_delivery()");
    }
  });

  it("IT-EXTH-05 recovers the locked winner across clients without a second decision", async () => {
    const { projectId, flowId } = await seedProject("recovery-receipt");
    const owner = await seedUser("recovery-owner");
    await seedProjectMember(projectId, owner);
    const { runId, taskId } = await seedRun(projectId, flowId, "NeedsInput");
    const hitlRequestId = await seedHitlRequest(runId, "form");
    await db.update(schema.hitlRequests).set({ schema: { structuredAsk: rolloutAsk } })
      .where(eq(schema.hitlRequests.id, hitlRequestId));
    const scopes = ["hitl:respond:human", "hitl:read", "tasks:read"] as const;
    const token = await issueGlobalUserToken(owner, [...scopes]);
    const other = await issueGlobalUserToken(owner, [...scopes]);
    const params = { params: Promise.resolve({ runId, hitlRequestId }) };
    const response = { answers: { ...rolloutAnswers, tasks: [taskId] } };
    const root = await mkdtemp(join(tmpdir(), "r1-token-retry-"));
    const blocked = join(root, "blocked");
    await writeFile(blocked, "");
    vi.stubEnv("MAISTER_RUNTIME_ROOT", blocked);
    try {
      expect((await POST(makePostRequest(runId, hitlRequestId, token.secret, {
        response, additionalNote: "Accepted",
      }), params)).status).toBe(503);
      const saved = await (await readReceipt(runId, hitlRequestId, token.secret)).json();
      expect(saved).toMatchObject({ delivery: "failed", retryAllowed: true, nextAction: "retry_delivery" });
      const { POST: retry } = await import("../[hitlRequestId]/answer/retry-delivery/route");
      const { acceptedId } = saved;
      const [winner] = await db.select().from(schema.hitlRequests)
        .where(eq(schema.hitlRequests.id, hitlRequestId));
      const send = (secret = token.secret, body: object = { acceptedId }) =>
        retry(makePostRequest(runId, hitlRequestId, secret, body), params);
      expect((await send(token.secret, { acceptedId, response })).status).toBe(422);
      expect((await send(token.secret, { acceptedId: randomUUID() })).status).toBe(409);
      expect((await send(other.secret)).status).toBe(403);
      expect((await POST(makePostRequest(runId, hitlRequestId, other.secret, {
        response, additionalNote: "Accepted",
      }), params)).status).toBe(403);
      vi.stubEnv("MAISTER_HUMAN_HITL_SESSION_ONLY", "true");
      expect((await send()).status).toBe(403);
      vi.stubEnv("MAISTER_HUMAN_HITL_SESSION_ONLY", "false");
      sourceCheck.unavailableRun = runId;
      expect((await send()).status).toBe(404);
      sourceCheck.unavailableRun = "";
      vi.stubEnv("MAISTER_RUNTIME_ROOT", root);
      const client = await pool.connect();
      let pending: Promise<Response> | undefined;
      try {
        await client.query("BEGIN");
        await client.query("SELECT id FROM hitl_requests WHERE id=$1 FOR UPDATE", [hitlRequestId]);
        pending = send();
        await expect.poll(async () => (await pool.query(
          "SELECT count(*)::int n FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock'",
        )).rows[0].n).toBeGreaterThan(0);
        await expect(client.query("UPDATE hitl_requests SET additional_note='Changed' WHERE id=$1", [hitlRequestId]))
          .rejects.toMatchObject({ code: "23514" });
        await client.query("ROLLBACK");
        expect((await pending).status).toBe(200);
      } finally {
        await client.query("ROLLBACK");
        client.release();
        await pending;
      }
      await expect(pool.query("UPDATE hitl_requests SET response='{}' WHERE id=$1", [hitlRequestId]))
        .rejects.toMatchObject({ code: "23514" });
      expect((await send()).status).toBe(200);
      expect(await (await send()).json()).toMatchObject({
        acceptedId, delivery: "delivered", retryAllowed: false, attempts: 2,
      });
      const file = join(root, ".maister", "recovery-receipt", "runs", runId, "input-step-1.json");
      expect(JSON.parse(await readFile(file, "utf8"))).toEqual({
        ...winner.response as object, additionalNote: "Accepted",
      });
    } finally {
      sourceCheck.unavailableRun = "";
      vi.unstubAllEnvs();
      await rm(root, { recursive: true, force: true });
    }
  });

  it("serializes a competing session and personal answer, then retries the stored lookup after a delivery failure", async () => {
    const { projectId, flowId } = await seedProject("r1-lookup-delivery");
    const owner = await seedUser("lookup-owner");

    await seedProjectMember(projectId, owner);
    browserResponder.id = owner;
    const { runId, taskId } = await seedRun(projectId, flowId, "NeedsInput");
    const hitlRequestId = await seedHitlRequest(runId, "form");

    await db
      .update(schema.hitlRequests)
      .set({ schema: { structuredAsk: rolloutAsk } })
      .where(eq(schema.hitlRequests.id, hitlRequestId));
    const token = await issueGlobalUserToken(owner, [
      "hitl:respond:human",
      "tasks:read",
    ]);
    const params = { params: Promise.resolve({ runId, hitlRequestId }) };
    const response = { answers: { ...rolloutAnswers, tasks: [taskId] } };
    const root = await mkdtemp(join(tmpdir(), "r1-delivery-retry-"));
    const unavailableRoot = join(root, "blocked");

    await writeFile(unavailableRoot, "");
    vi.stubEnv("MAISTER_RUNTIME_ROOT", unavailableRoot);
    const sendSession = (body: object) =>
      sessionRespond(
        new NextRequest("http://localhost/respond", {
          method: "POST",
          headers: { "content-type": "application/json", origin: "http://localhost" },
          body: JSON.stringify(body),
        }),
        params,
      );

    try {
      expect((await sendSession({ retryDelivery: true })).status).toBe(409);
      const [personal, browser] = await Promise.all([
        POST(
          makePostRequest(runId, hitlRequestId, token.secret, {
            response,
            additionalNote: "Personal",
          }),
          params,
        ),
        sendSession({ response, additionalNote: "Browser" }),
      ]);

      expect([personal.status, browser.status].sort()).toEqual([409, 503]);
      const statusReader = await issueGlobalUserToken(owner, ["hitl:read"]);
      const receipt = await readReceipt(runId, hitlRequestId, statusReader.secret);
      expect(await receipt.json()).toMatchObject({
        acceptedId: expect.any(String), state: "accepted", delivery: "failed", retryAllowed: false,
        channel: personal.status === 503 ? "personal" : "session", sameCredential: false,
      });
      const [stored] = await db
        .select()
        .from(schema.hitlRequests)
        .where(eq(schema.hitlRequests.id, hitlRequestId));

      expect(stored.respondedAt).toBeNull();
      expect(stored.additionalNote).toBe(
        personal.status === 503 ? "Personal" : "Browser",
      );
      const audits = (
        await pool.query(
          "select result,status_code,human_answer_target_id from token_audit_log where token_id=$1",
          [token.tokenId],
        )
      ).rows;

      expect(audits).toEqual([
        personal.status === 503
          ? {
              result: "ok",
              status_code: 202,
              human_answer_target_id: hitlRequestId,
            }
          : { result: "error", status_code: 409, human_answer_target_id: null },
      ]);
      const tokenOnlyId = await seedHitlRequest(runId, "form");

      await db
        .update(schema.hitlRequests)
        .set({ schema: { structuredAsk: rolloutAsk } })
        .where(eq(schema.hitlRequests.id, tokenOnlyId));
      const auditToken = await issueGlobalUserToken(owner, [
        "hitl:read",
        "hitl:respond:human",
        "tasks:read",
      ]);
      const tokenOnly = () =>
        POST(
          makePostRequest(runId, tokenOnlyId, auditToken.secret, { response }),
          {
            params: Promise.resolve({ runId, hitlRequestId: tokenOnlyId }),
          },
        );

      auditMockState.failSuccessScopes.add("hitl:respond:human");
      await expect(tokenOnly()).rejects.toThrow("forced audit failure");
      expect(
        (
          await db
            .select()
            .from(schema.hitlRequests)
            .where(eq(schema.hitlRequests.id, tokenOnlyId))
        )[0],
      ).toMatchObject({
        response: null,
        additionalNote: null,
        answerAttribution: null,
      });
      auditMockState.failSuccessScopes.delete("hitl:respond:human");
      expect((await tokenOnly()).status).toBe(503);
      expect((await tokenOnly()).status).toBe(503);
      expect(
        (
          await pool.query(
            "select status_code,human_answer_target_id from token_audit_log where token_id=$1 order by status_code",
            [auditToken.tokenId],
          )
        ).rows,
      ).toEqual([
        { status_code: 202, human_answer_target_id: tokenOnlyId },
        { status_code: 503, human_answer_target_id: null },
      ]);
      const readTokenAnswer = async () => (
        await db.select().from(schema.hitlRequests)
          .where(eq(schema.hitlRequests.id, tokenOnlyId))
      )[0];
      const accepted = await readTokenAnswer();

      sourceCheck.unavailableRun = runId;
      const unavailableSource = await tokenOnly();
      expect(unavailableSource.status).toBe(409);
      expect(await unavailableSource.json()).toMatchObject({ code: "PRECONDITION" });
      expect(accepted.respondedAt).toBeNull();
      expect(await readTokenAnswer()).toEqual(accepted);
      sourceCheck.unavailableRun = "";
      vi.stubEnv("MAISTER_RUNTIME_ROOT", root);
      expect((await sendSession({ retryDelivery: true })).status).toBe(200);
      const delivered = await readFile(
        join(
          root,
          ".maister",
          "r1-lookup-delivery",
          "runs",
          runId,
          "input-step-1.json",
        ),
        "utf8",
      );

      expect(JSON.parse(delivered)).toEqual({
        ...stored.response,
        additionalNote: stored.additionalNote,
      });
      const [settled] = await db
        .select()
        .from(schema.hitlRequests)
        .where(eq(schema.hitlRequests.id, hitlRequestId));

      expect(settled).toMatchObject({
        respondedAt: expect.any(Date),
        answerAttribution: stored.answerAttribution,
      });
    } finally {
      sourceCheck.unavailableRun = "";
      vi.unstubAllEnvs();
      await rm(root, { recursive: true, force: true });
    }
  });

  it("R1-07 requires both fresh preview witnesses before a personal rework claim", async () => {
    const { projectId, flowId } = await seedProject(
      `ext-hitl-review-refusal-${randomUUID().slice(0, 8)}`,
    );
    const ownerUserId = await seedUser("hitl-review-owner");

    await seedProjectMember(projectId, ownerUserId);

    const { runId } = await seedRun(projectId, flowId, "NeedsInput");
    const hitlId = await seedHitlRequest(runId, "human");

    await (db as any)
      .update(schema.hitlRequests)
      .set({
        schema: {
          review: true,
          allowedDecisions: ["approve", "rework"],
          transitions: { approve: "done", rework: "implement" },
          reworkTargets: ["implement"],
          workspacePolicies: ["keep"],
          commentsVar: "comments",
        },
      })
      .where(eq(schema.hitlRequests.id, hitlId));
    const token = await issueGlobalUserToken(ownerUserId, [
      "hitl:respond:human",
    ]);

    const res = await POST(
      makePostRequest(runId, hitlId, token.secret, {
        response: { decision: "rework", comments: "Fix the parser." },
      }),
      { params: Promise.resolve({ runId, hitlRequestId: hitlId }) },
    );

    expect(res.status).toBe(409);
    await expect(res.json()).resolves.toMatchObject({
      code: "PRECONDITION",
      message: expect.stringContaining("preview fingerprints"),
    });

    const rows = await (db as any)
      .select({
        response: schema.hitlRequests.response,
        respondedAt: schema.hitlRequests.respondedAt,
      })
      .from(schema.hitlRequests)
      .where(eq(schema.hitlRequests.id, hitlId));

    expect(rows[0]).toEqual({ response: null, respondedAt: null });

    const root = await mkdtemp(join(tmpdir(), "r1-personal-review-"));
    try {
      const { repoPath, worktreePath, branch } = await initRepoWithWorktree(root);
      const baseCommit = await git(repoPath, "rev-parse", "HEAD");
      await db.update(schema.workspaces).set({ parentRepoPath: repoPath, worktreePath, branch, baseCommit })
        .where(eq(schema.workspaces.runId, runId));
      // The browser already elected to proceed with the retained workspace.
      await db.update(schema.hitlRequests).set({ dirtyResolution: "proceed" })
        .where(eq(schema.hitlRequests.id, hitlId));
      const { POST: preview } = await import("@/app/api/v1/ext/runs/[runId]/hitl/[hitlRequestId]/review-feedback-preview/route");
      const response = { decision: "rework", comments: "Fix the parser." };
      const params = { params: Promise.resolve({ runId, hitlRequestId: hitlId }) };
      const load = () => preview(makePostRequest(runId, hitlId, token.secret, { response }), params);
      const first = await load();
      expect(first.status).toBe(200);
      const stale = await first.json();
      expect(stale).toMatchObject({
        reviewSourceFingerprint: expect.stringMatching(/^sha256:[a-f0-9]{64}$/),
        reviewFeedbackFingerprint: expect.stringMatching(/^sha256:[a-f0-9]{64}$/),
        reworkTargets: [expect.objectContaining({ targetNodeId: "implement" })],
        confirmationFingerprint: expect.stringMatching(/^[a-f0-9]{64}$/),
      });
      await writeFile(join(worktreePath, "parser.txt"), "Changed review source\n");
      await git(worktreePath, "add", "parser.txt");
      expect(
        (
          await POST(
            makePostRequest(runId, hitlId, token.secret, {
              response,
              reviewSourceFingerprint: stale.reviewSourceFingerprint,
              reviewFeedbackFingerprint: stale.reviewFeedbackFingerprint,
            }),
            params,
          )
        ).status,
      ).toBe(409);
      const current = await load();
      expect(current.status).toBe(200);
      const witnesses = await current.json();
      expect(witnesses.reviewSourceFingerprint).not.toBe(stale.reviewSourceFingerprint);
      const submitted = await POST(
        makePostRequest(runId, hitlId, token.secret, {
          response,
          reviewSourceFingerprint: witnesses.reviewSourceFingerprint,
          reviewFeedbackFingerprint: witnesses.reviewFeedbackFingerprint,
        }),
        params,
      );
      expect(submitted.status, await submitted.clone().text()).toBe(200);
      const [accepted] = await db.select().from(schema.hitlRequests).where(eq(schema.hitlRequests.id, hitlId));
      expect(accepted).toMatchObject({
        decision: "rework", respondedAt: expect.any(Date),
        answerAttribution: { answeredVia: "personal_token", ownerUserId },
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("R1-05/R1-06 exact personal token answer retains first channel, owner and note", async () => {
    const { projectId, flowId } = await seedProject(
      `ext-hitl-human-global-${randomUUID().slice(0, 8)}`,
    );
    const ownerUserId = await seedUser("hitl-human-owner");

    await seedProjectMember(projectId, ownerUserId);

    const { runId } = await seedRun(projectId, flowId, "NeedsInput");
    const hitlId = await seedHitlRequest(runId, "human");
    const token = await issueGlobalUserToken(ownerUserId, [
      "hitl:respond:human",
    ]);

    const req = makePostRequest(runId, hitlId, token.secret, {
      response: { decision: "approved" },
      confidence: 0.9,
      additionalNote: "Proceed with the canary.",
    });
    const res = await POST(req, {
      params: Promise.resolve({ runId, hitlRequestId: hitlId }),
    });

    expect(res.status).toBe(200);

    const hitlRows = await (db as any)
      .select()
      .from(schema.hitlRequests)
      .where(eq(schema.hitlRequests.id, hitlId));

    expect(hitlRows[0].respondedAt).toBeInstanceOf(Date);
    expect(hitlRows[0].response).toEqual({
      decision: "approved",
      confidence: 0.9,
    });
    expect(hitlRows[0].humanConfidence).toBe(0.9);
    expect(hitlRows[0].additionalNote).toBe("Proceed with the canary.");
    expect(hitlRows[0].answerAttribution).toEqual({
      version: 1,
      answeredVia: "personal_token",
      ownerUserId,
      tokenId: token.tokenId,
      tokenLabel: "Global HITL Token",
    });

    const auditRows = await db
      .select()
      .from(schema.tokenAuditLog as any)
      .execute();

    expect(auditRows).toHaveLength(1);
    expect(auditRows[0]).toMatchObject({
      token_id: token.tokenId,
      project_id: projectId,
      human_answer_target_kind: "hitl",
      human_answer_target_id: hitlId,
      human_answer_owner_user_id: ownerUserId,
      result: "ok",
      status_code: 202,
      scope_used: "hitl:respond:human",
    });

    const waiting = await seedHitlRequest(runId, "human");
    vi.stubEnv("MAISTER_HUMAN_HITL_SESSION_ONLY", "true");
    try {
      const refused = await POST(makePostRequest(runId, waiting, token.secret, {
        response: { decision: "approved" },
      }), { params: Promise.resolve({ runId, hitlRequestId: waiting }) });
      expect(refused.status).toBe(403);
      expect(await refused.json()).toMatchObject({ details: { reason: "human_hitl_session_only" } });
      const retry = await POST(makePostRequest(runId, hitlId, token.secret, {
        response: { decision: "approved" }, confidence: 0.9, additionalNote: "Proceed with the canary.",
      }), { params: Promise.resolve({ runId, hitlRequestId: hitlId }) });
      expect(retry.status).toBe(200);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("global user token with exact hitl:respond:human answers an agent-question HITL", async () => {
    const { projectId, flowId } = await seedProject(
      `ext-hitl-agent-question-global-${randomUUID().slice(0, 8)}`,
    );
    const ownerUserId = await seedUser("hitl-agent-question-owner");

    await seedProjectMember(projectId, ownerUserId);

    const { runId, taskId } = await seedRun(projectId, flowId, "Done", "agent");
    const hitlId = await seedAgentQuestion({
      projectId,
      taskId,
      runId,
      sourceAgentId: "test:agent-question",
    });
    const token = await issueGlobalUserToken(ownerUserId, [
      "hitl:respond:human",
    ]);

    const req = makePostRequest(runId, hitlId, token.secret, {
      response: { target: "staging" },
    });
    const res = await POST(req, {
      params: Promise.resolve({ runId, hitlRequestId: hitlId }),
    });

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, runStatus: "Done" });

    const hitlRows = await (db as any)
      .select()
      .from(schema.hitlRequests)
      .where(eq(schema.hitlRequests.id, hitlId));
    const auditRows = await db
      .select()
      .from(schema.tokenAuditLog as any)
      .execute();

    expect(hitlRows[0]).toMatchObject({
      response: { target: "staging" },
      respondedAt: expect.any(Date),
    });
    expect(auditRows).toHaveLength(1);
    expect(auditRows[0]).toMatchObject({
      token_id: token.tokenId,
      project_id: projectId,
      result: "ok",
      status_code: 200,
      scope_used: "hitl:respond:human",
    });
  });

  it("operational human answers return the published queued-resume contract and replay safely", async () => {
    const { projectId, flowId } = await seedProject(
      `ext-hitl-operational-${randomUUID().slice(0, 8)}`,
    );
    const ownerUserId = await seedUser("operational-question-owner");

    await seedProjectMember(projectId, ownerUserId);
    const { runId, taskId } = await seedRun(
      projectId,
      flowId,
      "NeedsInputIdle",
      "agent",
      "operational",
    );
    const hitlId = await seedAgentQuestion({
      projectId,
      taskId,
      runId,
      sourceAgentId: "test:agent-question",
    });
    const token = await issueGlobalUserToken(ownerUserId, [
      "hitl:respond:human",
    ]);
    const answer = { response: { target: "staging" } };
    const res = await POST(
      makePostRequest(runId, hitlId, token.secret, answer),
      {
        params: Promise.resolve({ runId, hitlRequestId: hitlId }),
      },
    );
    const body: unknown = await res.json();
    const webContract: {
      paths: Record<
        string,
        {
          post: {
            responses: Record<
              string,
              {
                content: { "application/json": { schema: AnySchemaObject } };
              }
            >;
          };
        }
      >;
    } = parse(
      await readFile(
        new URL(
          "../../../../../../../../../docs/api/web.openapi.yaml",
          import.meta.url,
        ),
        "utf8",
      ),
    );
    const externalContract: {
      components: {
        schemas: {
          ExtHitlRespondAccepted: AnySchemaObject;
          ExtHitlRespondResponse: AnySchemaObject;
        };
      };
    } = parse(
      await readFile(
        new URL(
          "../../../../../../../../../docs/api/external/operations.openapi.yaml",
          import.meta.url,
        ),
        "utf8",
      ),
    );
    const ajv = new Ajv({ strict: false });
    const validateWeb = ajv.compile(
      webContract.paths["/api/runs/{runId}/hitl/{hitlRequestId}/respond"].post
        .responses["202"].content["application/json"].schema,
    );
    const validateExternal = ajv.compile({
      ...externalContract.components.schemas.ExtHitlRespondAccepted,
      components: {
        schemas: {
          ExtHitlRespondResponse:
            externalContract.components.schemas.ExtHitlRespondResponse,
        },
      },
    });

    expect(res.status).toBe(202);
    expect(validateWeb(body), JSON.stringify(validateWeb.errors)).toBe(true);
    expect(
      validateExternal(body),
      JSON.stringify(validateExternal.errors),
    ).toBe(true);
    expect(body).toEqual({
      ok: true,
      runStatus: "NeedsInputIdle",
      state: "resume-queued",
    });
    const replay = await POST(
      makePostRequest(runId, hitlId, token.secret, answer),
      {
        params: Promise.resolve({ runId, hitlRequestId: hitlId }),
      },
    );

    expect(replay.status).toBe(200);
    expect(await replay.json()).toEqual({
      ok: true,
      runStatus: "NeedsInputIdle",
      idempotent: true,
    });
    const [source] = await db
      .select()
      .from(schemaModule.runs)
      .where(eq(schemaModule.runs.id, runId));

    expect(source.status).toBe("NeedsInputIdle");
    expect(source.operationalTerminal).toBeNull();
  });

  it("D8: returns 403 when token lacks hitl:respond scope", async () => {
    const { projectId, flowId } = await seedProject(
      `ext-hitl-d8-${randomUUID().slice(0, 8)}`,
    );
    const { runId } = await seedRun(projectId, flowId);
    const hitlId = await seedHitlRequest(runId, "permission");

    const token = await issueToken(
      { projectId, name: "limited-token", createdByUserId: null },
      db,
    );

    // Set scopes to ["hitl:read"] only (not hitl:respond)
    await (db as any)
      .update(schema.projectTokens)
      .set({ scopes: ["hitl:read"] })
      .where(eq(schema.projectTokens.id, token.tokenId));

    const req = makePostRequest(runId, hitlId, token.secret, {
      optionId: "approve",
    });
    const res = await POST(req, {
      params: Promise.resolve({ runId, hitlRequestId: hitlId }),
    });

    expect(res.status).toBe(403);
    const body = await res.json();

    expect(body.code).toBe("UNAUTHORIZED");
    expect(body.message).not.toContain("hitl:read");
  });

  it("D8: wildcard token satisfies default scope enforcement", async () => {
    // Scope enforcement is default-on across /api/v1/ext. The ["*"] wildcard is
    // the compatibility path for broad project automation.
    const { projectId, flowId } = await seedProject(
      `ext-hitl-binary-${randomUUID().slice(0, 8)}`,
    );
    const { runId } = await seedRun(projectId, flowId);
    const hitlId = await seedHitlRequest(runId, "permission");

    const token = await issueToken(
      { projectId, name: "wildcard-token", createdByUserId: null },
      db,
    );
    // Issued tokens default to the ["*"] wildcard scope.
    const tokRows = await (db as any)
      .select()
      .from(schema.projectTokens)
      .where(eq(schema.projectTokens.id, token.tokenId));

    expect(tokRows[0].scopes).toEqual(["*"]);

    const req = makePostRequest(runId, hitlId, token.secret, {
      optionId: "approve",
    });
    const res = await POST(req, {
      params: Promise.resolve({ runId, hitlRequestId: hitlId }),
    });

    expect(res.status).not.toBe(403);
  });

  it("(b) ensureApiTokenActor upserts on (projectId, tokenId) — same token twice → one actor row", async () => {
    const { projectId } = await seedProject(
      `ext-hitl-actor-${randomUUID().slice(0, 8)}`,
    );

    const token = await issueToken(
      { projectId, name: "responder-token", createdByUserId: null },
      db,
    );

    // ensureApiTokenActor is the attribution chokepoint used by the token
    // respond path. Call it directly twice with the same (projectId, tokenId):
    // the partial unique (0025) makes the second an UPSERT, not a duplicate.
    const { ensureApiTokenActor } = await import("@/lib/assignments/service");
    const a1 = await ensureApiTokenActor({
      db: db as any,
      projectId,
      tokenId: token.tokenId,
      label: "tok-a",
    });
    const a2 = await ensureApiTokenActor({
      db: db as any,
      projectId,
      tokenId: token.tokenId,
      label: "tok-b",
    });

    expect(a2.id).toBe(a1.id); // upsert → same row
    expect(a2.label).toBe("tok-b"); // label updated on conflict

    const actorRows = await db
      .select()
      .from(schema.actorIdentities as any)
      .where(eq(schema.actorIdentities.kind as any, "api_token"));

    const apiTokenActors = actorRows.filter(
      (row: any) =>
        row.projectId === projectId && row.tokenId === token.tokenId,
    );

    expect(apiTokenActors).toHaveLength(1);
  });

  it("user-owned token actor can coexist with the owner human actor", async () => {
    const { projectId } = await seedProject(
      `ext-hitl-owner-human-${randomUUID().slice(0, 8)}`,
    );
    const ownerUserId = await seedUser("hitl-owner-human");
    const { ensureApiTokenActor, ensureUserActor } =
      await import("@/lib/assignments/service");

    const humanActor = await ensureUserActor({
      db: db as any,
      projectId,
      userId: ownerUserId,
      label: "Owner Human",
    });
    const token = await issueToken(
      {
        projectId,
        name: "owner-webhook",
        tokenKind: "user",
        ownerUserId,
        scopes: ["hitl:respond"],
      },
      db,
    );
    const tokenActor = await ensureApiTokenActor({
      db: db as any,
      projectId,
      tokenId: token.tokenId,
      ownerUserId,
      label: "token:owner-webhook",
    });

    expect(tokenActor.id).not.toBe(humanActor.id);
    expect(tokenActor.userId).toBe(ownerUserId);

    const ownerActors = await db
      .select()
      .from(schema.actorIdentities as any)
      .where(eq(schema.actorIdentities.userId as any, ownerUserId));
    const ownerActorsInProject = ownerActors.filter(
      (row: any) => row.projectId === projectId,
    );

    expect(ownerActorsInProject.map((row: any) => row.kind).sort()).toEqual([
      "api_token",
      "user",
    ]);
  });

  it("distinct user-owned tokens for the same owner get distinct token actors", async () => {
    const { projectId } = await seedProject(
      `ext-hitl-owner-tokens-${randomUUID().slice(0, 8)}`,
    );
    const ownerUserId = await seedUser("hitl-owner-tokens");
    const { ensureApiTokenActor } = await import("@/lib/assignments/service");

    const firstToken = await issueToken(
      {
        projectId,
        name: "owner-webhook-a",
        tokenKind: "user",
        ownerUserId,
        scopes: ["hitl:respond"],
      },
      db,
    );
    const secondToken = await issueToken(
      {
        projectId,
        name: "owner-webhook-b",
        tokenKind: "user",
        ownerUserId,
        scopes: ["hitl:respond"],
      },
      db,
    );
    const firstActor = await ensureApiTokenActor({
      db: db as any,
      projectId,
      tokenId: firstToken.tokenId,
      ownerUserId,
      label: "token:owner-webhook-a",
    });
    const secondActor = await ensureApiTokenActor({
      db: db as any,
      projectId,
      tokenId: secondToken.tokenId,
      ownerUserId,
      label: "token:owner-webhook-b",
    });

    expect(secondActor.id).not.toBe(firstActor.id);
    expect([firstActor.userId, secondActor.userId]).toEqual([
      ownerUserId,
      ownerUserId,
    ]);

    const ownerTokenActors = await db
      .select()
      .from(schema.actorIdentities as any)
      .where(eq(schema.actorIdentities.userId as any, ownerUserId));
    const apiTokenActors = ownerTokenActors.filter(
      (row: any) => row.projectId === projectId && row.kind === "api_token",
    );

    expect(apiTokenActors).toHaveLength(2);
    expect(apiTokenActors.map((row: any) => row.tokenId).sort()).toEqual(
      [firstToken.tokenId, secondToken.tokenId].sort(),
    );
  });

  it("partial actor uniqueness indexes exist for user and api-token actors", async () => {
    const result = await pool.query(`
      SELECT indexname, indexdef FROM pg_indexes
      WHERE tablename = 'actor_identities'
      AND indexname IN (
        'actor_identities_project_user_uq',
        'actor_identities_project_token_uq'
      )
    `);
    const constraints = await pool.query(`
      SELECT conname FROM pg_constraint
      WHERE conname = 'actor_identities_project_user_uq'
    `);
    const indexDefs = Object.fromEntries(
      result.rows.map((row: any) => [row.indexname, row.indexdef]),
    );

    expect(result.rows).toHaveLength(2);
    expect(indexDefs.actor_identities_project_user_uq).toMatch(
      /WHERE .*kind.*user/,
    );
    expect(indexDefs.actor_identities_project_token_uq).toMatch(
      /WHERE .*kind.*api_token/,
    );
    expect(constraints.rows).toHaveLength(0);
  });
});
