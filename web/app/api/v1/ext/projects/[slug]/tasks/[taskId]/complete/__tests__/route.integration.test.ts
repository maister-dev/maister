import { randomUUID } from "node:crypto";

import { and, eq } from "drizzle-orm";
import { NextRequest } from "next/server";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { issueAgentRunToken } from "@/lib/agents/tokens";
import * as schemaModule from "@/lib/db/schema";
import { issueLibrarianTurnToken } from "@/lib/librarian/authority";
import {
  AGENT_TASK_CONTRACT_SHA256,
  buildAgentTaskContract,
} from "@/lib/run-results/agent-task-schema";
import { issueToken } from "@/lib/tokens/issue";
import { insertAssignedTask } from "@/test-support/assigned-task";
import {
  startMainPostgresTestDb,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";
import { insertDirectPrimaryAgentRun } from "@/test-support/primary-task-launch";

const schema = schemaModule as unknown as Record<string, any>;

let testDatabase: StartedPostgresTestDb;
let db: StartedPostgresTestDb["db"];

vi.mock("@/lib/db/client", () => ({ getDb: () => db }));

let POST: typeof import("../route").POST;

const fx = {
  projectAId: "",
  projectASlug: "ext-complete-a",
  projectBId: "",
  projectBSlug: "ext-complete-b",
  memberId: "",
  viewerId: "",
  projectBMemberId: "",
  flowAId: "",
  agentId: "pkg-comp:writer",
  linkId: "",
};

let taskNumberCounter = 0;

function makeReq(
  slug: string,
  taskId: string,
  opts?: { token?: string; rawBody?: string; body?: unknown },
): NextRequest {
  const headers: Record<string, string> = {};

  if (opts?.token) {
    headers.authorization = `Bearer ${opts.token}`;
  }
  const payload =
    opts?.rawBody !== undefined
      ? opts.rawBody
      : opts?.body !== undefined
        ? JSON.stringify(opts.body)
        : undefined;

  if (payload !== undefined) {
    headers["content-type"] = "application/json";
  }

  return new NextRequest(
    `http://localhost/api/v1/ext/projects/${slug}/tasks/${taskId}/complete`,
    {
      method: "POST",
      headers,
      ...(payload !== undefined ? { body: payload } : {}),
    },
  );
}

beforeAll(async () => {
  testDatabase = await startMainPostgresTestDb({
    databaseName: "ext_task_complete_route_test",
  });
  db = testDatabase.db;
  ({ POST } = await import("../route"));

  fx.projectAId = randomUUID();
  fx.projectBId = randomUUID();
  fx.memberId = randomUUID();
  fx.viewerId = randomUUID();
  fx.projectBMemberId = randomUUID();
  fx.flowAId = randomUUID();
  fx.linkId = randomUUID();

  await db.insert(schema.users).values([
    {
      id: fx.memberId,
      email: "member-comp@example.test",
      role: "member",
      accountStatus: "active",
      passwordHash: "x",
    },
    {
      id: fx.viewerId,
      email: "viewer-comp@example.test",
      role: "member",
      accountStatus: "active",
      passwordHash: "x",
    },
    {
      id: fx.projectBMemberId,
      email: "member-b-only@example.test",
      role: "member",
      accountStatus: "active",
      passwordHash: "x",
    },
  ]);

  await db.insert(schema.projects).values([
    {
      id: fx.projectAId,
      slug: fx.projectASlug,
      name: "Complete Project A",
      repoPath: "/tmp/ext-complete-a",
      maisterYamlPath: "/tmp/ext-complete-a/maister.yaml",
      taskKey: "CPA",
    },
    {
      id: fx.projectBId,
      slug: fx.projectBSlug,
      name: "Complete Project B",
      repoPath: "/tmp/ext-complete-b",
      maisterYamlPath: "/tmp/ext-complete-b/maister.yaml",
      taskKey: "CPB",
    },
  ]);

  await db.insert(schema.projectMembers).values([
    { projectId: fx.projectAId, userId: fx.memberId, role: "member" },
    { projectId: fx.projectAId, userId: fx.viewerId, role: "viewer" },
    { projectId: fx.projectBId, userId: fx.projectBMemberId, role: "member" },
  ]);

  await db.insert(schema.flows).values({
    id: fx.flowAId,
    projectId: fx.projectAId,
    flowRefId: "deliver",
    source: "github.com/acme/deliver",
    version: "v1.0.0",
    installedPath: "/tmp/flows/deliver",
    manifest: {
      schemaVersion: 1,
      name: "Deliver",
      nodes: [
        {
          id: "run",
          type: "cli",
          action: { command: "true" },
          transitions: { success: "done" },
        },
      ],
    },
    schemaVersion: 1,
  });

  await db.insert(schema.agents).values({
    id: fx.agentId,
    packageName: "pkg-comp",
    versionLabel: "v1.0.0",
    origin: "git",
    name: "Writer",
    description: "Report writer",
    workspace: "none",
    kind: "code_delivery",
    mode: "session",
    triggers: ["manual"],
    riskTier: "read_only",
    sourcePath: "/tmp/writer.md",
    enabled: true,
  });

  await db.insert(schema.agentProjectLinks).values({
    id: fx.linkId,
    agentId: fx.agentId,
    projectId: fx.projectAId,
    enabled: true,
    taskParticipation: "manual",
  });
}, 180_000);

afterAll(async () => {
  await testDatabase?.stop();
});

async function seedMergedCodeTask(): Promise<{
  taskId: string;
  taskNumber: number;
  runId: string;
}> {
  const taskId = randomUUID();
  const runId = randomUUID();
  const taskNumber = ++taskNumberCounter;

  await db.insert(schema.tasks).values({
    id: taskId,
    projectId: fx.projectAId,
    number: taskNumber,
    title: `Merged task ${taskNumber}`,
    prompt: "Deliver PR",
    status: "InFlight",
    revision: 2,
    flowId: fx.flowAId,
    targetRevision: 0,
  });
  await db.insert(schema.runs).values({
    id: runId,
    projectId: fx.projectAId,
    taskId,
    flowId: fx.flowAId,
    runKind: "flow",
    flowVersion: "v1.0.0",
    status: "Done",
    mergeCommitSha: "a".repeat(40),
  });
  await db.insert(schema.workspaces).values({
    id: randomUUID(),
    runId,
    projectId: fx.projectAId,
    branch: `maister/${runId}`,
    worktreePath: `/tmp/wt-${runId}`,
    parentRepoPath: "/tmp/ext-complete-a",
    promotionMode: "local_merge",
    promotionState: "done",
  });

  return { taskId, taskNumber, runId };
}

async function seedNonCodeReportTask(): Promise<{
  taskId: string;
  taskNumber: number;
  runId: string;
}> {
  const taskId = randomUUID();
  const runId = randomUUID();
  const taskNumber = ++taskNumberCounter;
  const contract = buildAgentTaskContract();

  await insertAssignedTask(db, {
    id: taskId,
    projectId: fx.projectAId,
    number: taskNumber,
    title: `Non-code report task ${taskNumber}`,
    prompt: "Write design report",
    status: "InFlight",
    revision: 1,
    assignedAgentLinkId: fx.linkId,
    targetRevision: 1,
    targetSource: "explicit",
    qualificationInputRevision: 1,
  });
  await insertDirectPrimaryAgentRun(testDatabase.pool, {
    runId,
    status: "Done",
    projectId: fx.projectAId,
    slug: fx.projectASlug,
    taskId,
    taskNumber,
    targetRevision: 1,
    linkId: fx.linkId,
    agentId: fx.agentId,
    runnerId: "r1",
    userId: fx.memberId,
    workspace: "none",
    deliveryPolicySnapshot: {
      strategy: "merge",
      push: "never",
      trigger: "manual",
      targetBranch: "main",
      resolvesTask: true,
      deliveryObligation: "non_code_report",
    },
    contract,
    contractSha256: AGENT_TASK_CONTRACT_SHA256,
  });
  const resultValue = {
    schemaVersion: 1,
    outcome: "complete",
    summary: "Architecture report ready for review",
    work: { summary: "Documented options", changedPaths: [] },
    verification: { reportedChecks: [] },
    limitations: [],
  };

  await db.insert(schema.runResults).values({
    id: randomUUID(),
    runId,
    revision: 1,
    validity: "valid",
    schemaRef: contract.schemaRef,
    schemaSha256: AGENT_TASK_CONTRACT_SHA256,
    schemaVersion: 1,
    producerKind: "agent_session",
    producerRef: fx.agentId,
    value: resultValue,
    valueBytes: Buffer.byteLength(JSON.stringify(resultValue), "utf8"),
    engineVersion: "3.19.0",
  });

  return { taskId, taskNumber, runId };
}

describe("POST /api/v1/ext/projects/[slug]/tasks/[taskId]/complete", () => {
  it("enforces personal-only tasks:complete scope and refuses Librarian, agent, project, viewer, and cross-project tokens", async () => {
    const { taskId } = await seedMergedCodeTask();

    // Unauthenticated -> 401
    const unauth = await POST(makeReq(fx.projectASlug, taskId), {
      params: Promise.resolve({ slug: fx.projectASlug, taskId }),
    });

    expect(unauth.status).toBe(401);

    // Project token (non-personal) -> 403
    const projectTok = await issueToken(
      {
        projectId: fx.projectAId,
        name: "svc",
        scopes: ["tasks:complete"],
        tokenKind: "project",
      },
      db,
    );
    const svcRes = await POST(
      makeReq(fx.projectASlug, taskId, { token: projectTok.secret }),
      { params: Promise.resolve({ slug: fx.projectASlug, taskId }) },
    );

    expect(svcRes.status).toBe(403);

    // Librarian turn token -> 403 (allowLibrarian: false)
    const convId = randomUUID();
    const segId = randomUUID();
    const turnId = randomUUID();

    await db.insert(schema.librarianConversations).values({
      id: convId,
      userId: fx.memberId,
    });
    await db.insert(schema.librarianSegments).values({
      id: segId,
      conversationId: convId,
      ordinal: 1,
      startedAt: new Date(),
    });
    await db.insert(schema.librarianTurns).values({
      id: turnId,
      conversationId: convId,
      segmentId: segId,
      variant: "owner_message",
      status: "running",
      contextSnapshotId: randomUUID(),
    });
    const librarianTok = await issueLibrarianTurnToken(
      {
        ownerUserId: fx.memberId,
        turnId,
        scopes: ["tasks:complete"],
        expiresAt: new Date(Date.now() + 60_000),
      },
      db,
    );
    const libRes = await POST(
      makeReq(fx.projectASlug, taskId, { token: librarianTok.secret }),
      { params: Promise.resolve({ slug: fx.projectASlug, taskId }) },
    );

    expect(libRes.status).toBe(403);

    // Agent run token -> 403
    const activeAgentRunId = randomUUID();

    await db.insert(schema.runs).values({
      id: activeAgentRunId,
      projectId: fx.projectAId,
      runKind: "agent",
      agentId: fx.agentId,
      flowVersion: "agent",
      status: "Running",
    });
    const agentTok = await issueAgentRunToken({
      db,
      runId: activeAgentRunId,
      projectId: fx.projectAId,
      agentId: fx.agentId,
    });
    const agentRes = await POST(
      makeReq(fx.projectASlug, taskId, { token: agentTok.secret }),
      { params: Promise.resolve({ slug: fx.projectASlug, taskId }) },
    );

    expect(agentRes.status).toBe(403);

    // Personal token belonging to a user who is only a member of Project B -> 404 (non-enumeration of inaccessible project).
    const crossProjTok = await issueToken(
      {
        projectId: null,
        ownerUserId: fx.projectBMemberId,
        name: "other-project",
        scopes: ["tasks:complete"],
        tokenKind: "user",
      },
      db,
    );
    const crossRes = await POST(
      makeReq(fx.projectASlug, taskId, { token: crossProjTok.secret }),
      { params: Promise.resolve({ slug: fx.projectASlug, taskId }) },
    );

    expect(crossRes.status).toBe(404);

    // Project-B-scoped user token cannot enumerate or complete a Project A task -> 404.
    const wrongProjectScopedTok = await issueToken(
      {
        projectId: fx.projectBId,
        ownerUserId: fx.memberId,
        name: "wrong-project-scoped",
        scopes: ["tasks:complete"],
        tokenKind: "user",
      },
      db,
    );
    const wrongProjectRes = await POST(
      makeReq(fx.projectASlug, taskId, { token: wrongProjectScopedTok.secret }),
      { params: Promise.resolve({ slug: fx.projectASlug, taskId }) },
    );

    expect(wrongProjectRes.status).toBe(404);

    // Personal token belonging to a viewer on Project A -> 404 (ext-handler non-enumerating owner admission refusal).
    const viewerTok = await issueToken(
      {
        projectId: null,
        ownerUserId: fx.viewerId,
        name: "viewer-personal",
        scopes: ["tasks:complete"],
        tokenKind: "user",
      },
      db,
    );
    const viewerRes = await POST(
      makeReq(fx.projectASlug, taskId, { token: viewerTok.secret }),
      { params: Promise.resolve({ slug: fx.projectASlug, taskId }) },
    );

    expect(viewerRes.status).toBe(404);
  });

  it("enforces bounded JSON (413) and strict schema validation (422)", async () => {
    const { taskId } = await seedMergedCodeTask();
    const personal = await issueToken(
      {
        projectId: null,
        ownerUserId: fx.memberId,
        name: "personal-val",
        scopes: ["tasks:complete"],
        tokenKind: "user",
      },
      db,
    );

    const oversized = await POST(
      makeReq(fx.projectASlug, taskId, {
        token: personal.secret,
        body: { expectedRevision: 2, pad: "x".repeat(5000) },
      }),
      { params: Promise.resolve({ slug: fx.projectASlug, taskId }) },
    );

    expect(oversized.status).toBe(413);

    const invalid = await POST(
      makeReq(fx.projectASlug, taskId, {
        token: personal.secret,
        body: { expectedRevision: -1 },
      }),
      { params: Promise.resolve({ slug: fx.projectASlug, taskId }) },
    );

    expect(invalid.status).toBe(422);

    const extra = await POST(
      makeReq(fx.projectASlug, taskId, {
        token: personal.secret,
        body: { expectedRevision: 2, nonCodeAcceptance: {} },
      }),
      { params: Promise.resolve({ slug: fx.projectASlug, taskId }) },
    );

    expect(extra.status).toBe(422);
  });

  it("refuses non-code report acceptance over token with 409 and local reviewUrl", async () => {
    const { taskId, taskNumber } = await seedNonCodeReportTask();
    const personal = await issueToken(
      {
        projectId: null,
        ownerUserId: fx.memberId,
        name: "personal-noncode",
        scopes: ["tasks:complete"],
        tokenKind: "user",
      },
      db,
    );

    const res = await POST(
      makeReq(fx.projectASlug, taskId, {
        token: personal.secret,
        body: { expectedRevision: 1 },
      }),
      { params: Promise.resolve({ slug: fx.projectASlug, taskId }) },
    );

    expect(res.status).toBe(409);
    const body = (await res.json()) as {
      code: string;
      details?: { reason?: string; reviewUrl?: string };
    };

    expect(body.code).toBe("PRECONDITION");
    expect([
      "non_code_acceptance_required",
      "non_code_acceptance_requires_session",
    ]).toContain(body.details?.reason);
    expect(body.details?.reviewUrl).toBe(
      `/projects/${fx.projectASlug}/tasks/${taskNumber}`,
    );
  });

  it("completes an eligible merged task (200) and records a token_audit_log entry", async () => {
    const { taskId } = await seedMergedCodeTask();
    const personal = await issueToken(
      {
        projectId: null,
        ownerUserId: fx.memberId,
        name: "personal-ok",
        scopes: ["tasks:complete"],
        tokenKind: "user",
      },
      db,
    );

    const res = await POST(
      makeReq(fx.projectASlug, taskId, {
        token: personal.secret,
        body: { expectedRevision: 2 },
      }),
      { params: Promise.resolve({ slug: fx.projectASlug, taskId }) },
    );

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      taskId,
      status: "Done",
      alreadyDone: false,
    });

    const auditRows = await db
      .select()
      .from(schema.tokenAuditLog)
      .where(
        and(
          eq(schema.tokenAuditLog.token_id, personal.tokenId),
          eq(schema.tokenAuditLog.scope_used, "tasks:complete"),
          eq(schema.tokenAuditLog.result, "ok"),
        ),
      );

    expect(auditRows).toHaveLength(1);
    expect(auditRows[0]).toMatchObject({
      project_id: fx.projectAId,
      endpoint: "POST /api/v1/ext/projects/[slug]/tasks/[taskId]/complete",
      method: "POST",
      status_code: 200,
    });
  });
});
