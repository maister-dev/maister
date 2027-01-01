import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

import { eq } from "drizzle-orm";
import { NextRequest } from "next/server";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import * as fullSchema from "@/lib/db/schema";
import { insertAssignedTask } from "@/test-support/assigned-task";
import {
  startMainPostgresTestDb,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";
import {
  seedBoundPrimaryAgentRun,
  withTaskLaunchTransaction,
} from "@/test-support/primary-task-launch";
import { mkdtempReal } from "@/test-support/worktree-test-root";
import {
  AGENT_TASK_CONTRACT_SHA256,
  buildAgentTaskContract,
} from "@/lib/run-results/agent-task-schema";

const exec = promisify(execFile);
const schema = fullSchema as unknown as Record<string, any>;

let testDatabase: StartedPostgresTestDb;
let db: StartedPostgresTestDb["db"];
const sessionRef: { value: unknown } = { value: null };

vi.mock("@/auth", () => ({
  auth: vi.fn(async () => sessionRef.value),
  signIn: vi.fn(),
  signOut: vi.fn(),
  handlers: {},
}));
vi.mock("@/lib/db/client", () => ({ getDb: () => db }));
vi.mock("next/server", async (original) => ({
  ...(await original<typeof import("next/server")>()),
  after: vi.fn(),
}));

const ORIGIN = new URL(process.env.AUTH_URL || "http://localhost").origin;

const fx = {
  root: "",
  repoPath: "",
  projectId: "",
  memberAId: "",
  memberBId: "",
  viewerId: "",
  outsiderId: "",
  agentId: "",
  linkId: "",
  pkgInstallId: "",
  hostId: "",
  privateScratchRunId: "",
  headSha: "",
};

let taskCounter = 0;

async function callAssignedAction(opts: {
  runId: string;
  hitlRequestId: string;
  userId?: string | null;
  origin?: string | null;
  secFetchSite?: string;
  rawBody?: string;
  body?: unknown;
  contentType?: string | null;
}): Promise<{ status: number; body: Record<string, unknown> }> {
  sessionRef.value =
    opts.userId === null ? null : { user: { id: opts.userId ?? fx.memberAId } };
  const headers: Record<string, string> = {};

  if (opts.origin !== null) {
    headers.origin = opts.origin ?? ORIGIN;
  }
  if (opts.secFetchSite) {
    headers["sec-fetch-site"] = opts.secFetchSite;
  }
  if (opts.contentType !== null) {
    headers["content-type"] = opts.contentType ?? "application/json";
  }
  const payload =
    opts.rawBody !== undefined
      ? opts.rawBody
      : opts.body !== undefined
        ? JSON.stringify(opts.body)
        : undefined;

  const { POST } = await import("../route");
  const res = await POST(
    new NextRequest(
      `${ORIGIN}/api/runs/${opts.runId}/hitl/${opts.hitlRequestId}/assigned-action`,
      {
        method: "POST",
        headers,
        ...(payload !== undefined ? { body: payload } : {}),
      },
    ),
    {
      params: Promise.resolve({
        runId: opts.runId,
        hitlRequestId: opts.hitlRequestId,
      }),
    },
  );

  return {
    status: res.status,
    body: (await res.json()) as Record<string, unknown>,
  };
}

async function seedPausedAssignedCheckpoint(opts?: {
  status?: "NeedsInputIdle" | "Running";
  continuationOutcome?: "skipped" | "pending" | "queued" | "continued" | "terminal";
  chosenDisposition?: "record_only" | "new_attempt";
}): Promise<{ taskId: string; runId: string; hitlRequestId: string }> {
  const taskId = randomUUID();
  const runId = randomUUID();
  const intentId = randomUUID();
  const hitlRequestId = randomUUID();
  const assignmentId = randomUUID();
  const num = ++taskCounter;
  const digest = "c".repeat(64);
  const contract = buildAgentTaskContract();
  const deliveryPolicySnapshot = {
    strategy: "merge",
    push: "never",
    trigger: "manual",
    targetBranch: "main",
    resolvesTask: true,
    deliveryObligation: "non_code_report",
  };

  await insertAssignedTask(db, {
    id: taskId,
    projectId: fx.projectId,
    number: num,
    title: `Assigned action task ${num}`,
    prompt: "Implement change",
    status: "InFlight",
    revision: 1,
    assignedAgentLinkId: fx.linkId,
    targetRevision: 1,
    targetSource: "explicit",
    qualificationInputRevision: 1,
  });

  const inputSnapshot = {
    version: 2,
    projectId: fx.projectId,
    taskId,
    number: num,
    title: `Assigned action task ${num}`,
    prompt: "Implement change",
    statementRevision: null,
    sourceVersion: null,
    target: "main",
    deliveryTarget: "main",
    clarifications: [],
  };
  const settingsSnapshot = {
    version: 2,
    kind: "agent",
    flowId: null,
    flowRefId: null,
    flowRevisionId: null,
    packageInstallId: fx.pkgInstallId,
    agentId: fx.agentId,
    definitionSha256: digest,
    workspace: "none",
    baseBranch: "main",
    baseCommit: null,
    targetBranch: "main",
    promotionMode: "local_merge",
    capabilityResolutionDigest: digest,
    resolvedCapabilitySet: null,
    taskSettingsDigest: digest,
    resolutionToken: digest,
    sessions: [
      {
        sessionName: "default",
        runnerId: "runner-aa",
        runnerSnapshot: {
          id: "runner-aa",
          adapter: "claude",
          capabilityAgent: "claude",
          model: "claude-sonnet-4-6",
        },
        runnerConfigDigest: digest,
      },
    ],
    autoPromote: false,
    executionPolicy: { preset: "supervised" },
    deliveryPolicy: deliveryPolicySnapshot,
  };
  const preparationIdentity = {
    version: 2,
    kind: "agent",
    runId,
    taskAttemptNumber: 1,
    workspace: "none",
    branch: null,
    parentRepoPath: null,
    worktreePath: path.join(fx.root, `wt-aa-${runId.slice(0, 8)}`),
    runtimePath: path.join(fx.root, `rt-aa-${runId.slice(0, 8)}`),
    resourceId: digest,
    incarnationId: randomUUID(),
    baseCommit: null,
    inputDigest: digest,
    settingsDigest: digest,
  };

  await withTaskLaunchTransaction(testDatabase.pool, async (client) => {
    await seedBoundPrimaryAgentRun(client, {
      intentId,
      userId: fx.memberAId,
      requestKey: `rk-${runId}`,
      taskRevision: 1,
      digest,
      inputSnapshot,
      settingsSnapshot,
      witness: {
        version: 1,
        role: "primary",
        targetKind: "agent",
        flowId: null,
        attachmentId: fx.linkId,
        targetRevision: 1,
        inputRevision: 1,
        attachmentDigest: digest,
        resultContractSha256: AGENT_TASK_CONTRACT_SHA256,
        predecessorRunId: null,
      } as { attachmentId: string | null; inputRevision: number },
      preparationIdentity,
      packageName: "pkg-aa",
      contract,
      deliveryPolicySnapshot,
    });
    await client.query(`UPDATE runs SET status = $2 WHERE id = $1`, [
      runId,
      opts?.status ?? "NeedsInputIdle",
    ]);
  });

  await db.insert(schema.executionAssignments).values({
    id: assignmentId,
    runId,
    executionHostId: fx.hostId,
    epoch: 1,
    state: "released",
    placementReason: "launch",
    releasedReason: "checkpointed",
    endedAt: new Date(),
  });

  await db.insert(schema.hitlRequests).values({
    id: hitlRequestId,
    runId,
    stepId: "assigned-question-1",
    taskId,
    kind: "agent_question",
    prompt: "Should I proceed?",
    schema: {
      kind: "structured_ask",
      version: 1,
      sections: [
        {
          id: "s1",
          questions: [
            { id: "q1", type: "text", label: "Choice", required: true },
          ],
        },
      ],
      agentPrompt: {
        version: 1,
        assignmentId,
        executionHostId: fx.hostId,
        incarnationId: randomUUID(),
        sessionId: "sess-aa",
        promptId: "prompt-aa",
      },
    },
    activationState: "active",
    reTriggerMode: "agent",
    assignedQuestionVersion: 1,
    assignedQuestionTurnOrdinal: 0,
    assignedQuestionRequestKey: `aq-${hitlRequestId}`,
    assignedQuestionPayloadDigest: "d".repeat(64),
    requestedDisposition: "human_choice",
    chosenDisposition: opts?.chosenDisposition ?? "record_only",
    continuationOutcome: opts?.continuationOutcome ?? "skipped",
    acceptedId: randomUUID(),
    answerAcceptedAt: new Date(),
    respondedAt: new Date(),
    response: { answers: { q1: "yes" } },
  });

  return { taskId, runId, hitlRequestId };
}

beforeAll(async () => {
  testDatabase = await startMainPostgresTestDb({
    databaseName: "assigned_action_route_test",
  });
  db = testDatabase.db;
  fx.root = await mkdtempReal("maister-aa-route-");
  fx.repoPath = path.join(fx.root, "repo");
  const pkgDir = path.join(fx.root, "pkg");

  await mkdir(fx.repoPath, { recursive: true });
  await mkdir(path.join(pkgDir, "maister-agents"), { recursive: true });
  await exec("git", ["-C", fx.repoPath, "init", "-q", "-b", "main"]);
  await writeFile(path.join(fx.repoPath, "README.md"), "hello\n", "utf8");
  await exec("git", ["-C", fx.repoPath, "add", "README.md"]);
  await exec("git", [
    "-C",
    fx.repoPath,
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.com",
    "commit",
    "-qm",
    "init",
  ]);
  fx.headSha = (
    await exec("git", ["-C", fx.repoPath, "rev-parse", "HEAD"])
  ).stdout.trim();

  await writeFile(
    path.join(pkgDir, "maister-package.yaml"),
    "schemaVersion: 1\nname: pkg-aa\nversion: 1.0.0\n",
  );
  const agentFile = path.join(pkgDir, "maister-agents", "dev.md");

  await writeFile(
    agentFile,
    "---\nname: Dev\ndescription: Dev agent\nkind: code_delivery\nworkspace: none\nmode: session\ntriggers: [manual]\nrisk_tier: read_only\nplatform_mcp: false\n---\nWork.\n",
  );

  fx.projectId = randomUUID();
  fx.memberAId = randomUUID();
  fx.memberBId = randomUUID();
  fx.viewerId = randomUUID();
  fx.outsiderId = randomUUID();
  fx.pkgInstallId = randomUUID();
  fx.hostId = randomUUID();
  fx.agentId = "pkg-aa:dev";
  fx.linkId = randomUUID();

  await db.insert(schema.executionHosts).values({
    id: fx.hostId,
    hostKey: `eh_local_${fx.hostId.slice(0, 8)}`,
    kind: "local_direct",
    displayName: "Local AA Host",
    transport: { kind: "local_direct" },
    readiness: "ready",
  });

  await db.insert(schema.users).values(
    [fx.memberAId, fx.memberBId, fx.viewerId, fx.outsiderId].map((id) => ({
      id,
      email: `${id.slice(0, 8)}@example.test`,
      role: "member",
      accountStatus: "active",
      passwordHash: "x",
    })),
  );
  await db.insert(schema.projects).values({
    id: fx.projectId,
    slug: "aa-proj",
    name: "Assigned Action Project",
    repoPath: fx.repoPath,
    mainBranch: "main",
    maisterYamlPath: path.join(fx.repoPath, "maister.yaml"),
    taskKey: "AAP",
  });
  await db.insert(schema.projectMembers).values([
    { projectId: fx.projectId, userId: fx.memberAId, role: "member" },
    { projectId: fx.projectId, userId: fx.memberBId, role: "member" },
    { projectId: fx.projectId, userId: fx.viewerId, role: "viewer" },
  ]);
  await db.insert(schema.platformAcpRunners).values({
    id: "runner-aa",
    adapter: "claude",
    capabilityAgent: "claude",
    model: "claude-sonnet-4-6",
    provider: { kind: "anthropic" },
    readinessStatus: "Ready",
  });
  await db
    .insert(schema.platformRuntimeSettings)
    .values({ id: "singleton", defaultRunnerId: "runner-aa" })
    .onConflictDoUpdate({
      target: schema.platformRuntimeSettings.id,
      set: { defaultRunnerId: "runner-aa" },
    });
  await db.insert(schema.packageInstalls).values({
    id: fx.pkgInstallId,
    sourceUrl: `file://${pkgDir}`,
    name: "pkg-aa",
    versionLabel: "v1.0.0",
    resolvedRevision: "a".repeat(40),
    manifest: { schemaVersion: 1, name: "pkg-aa" },
    manifestDigest: "b".repeat(64),
    installedPath: pkgDir,
    packageStatus: "Installed",
    trustStatus: "trusted",
  });
  await db.insert(schema.projectPackageAttachments).values({
    id: randomUUID(),
    projectId: fx.projectId,
    packageInstallId: fx.pkgInstallId,
    packageName: "pkg-aa",
  });
  await db.insert(schema.agents).values({
    id: fx.agentId,
    packageName: "pkg-aa",
    versionLabel: "v1.0.0",
    origin: "git",
    name: "Dev",
    description: "Dev agent",
    workspace: "none",
    kind: "code_delivery",
    mode: "session",
    triggers: ["manual"],
    riskTier: "read_only",
    sourcePath: agentFile,
    enabled: true,
  });
  await db.insert(schema.agentProjectLinks).values({
    id: fx.linkId,
    agentId: fx.agentId,
    projectId: fx.projectId,
    enabled: true,
    taskParticipation: "manual",
  });

  // Seed a private scratch run owned by memberA to test same-project non-enumeration.
  fx.privateScratchRunId = randomUUID();
  await db.insert(schema.runs).values({
    id: fx.privateScratchRunId,
    projectId: fx.projectId,
    runKind: "scratch",
    flowVersion: "scratch",
    status: "NeedsInputIdle",
    createdByUserId: fx.memberAId,
  });
  await db.insert(schema.scratchRuns).values({
    runId: fx.privateScratchRunId,
    projectId: fx.projectId,
    name: "Secret scratch",
    initialPrompt: "Secret prompt",
    baseBranch: "main",
    baseCommit: fx.headSha,
    createdByUserId: fx.memberAId,
    visibility: "private",
  });
}, 180_000);

afterAll(async () => {
  await testDatabase?.stop();
});

describe("POST /api/runs/[runId]/hitl/[hitlRequestId]/assigned-action", () => {
  it("enforces authentication (401) and same-origin CSRF checks (403) before run lookup or parsing", async () => {
    const unauth = await callAssignedAction({
      runId: "missing-run",
      hitlRequestId: "missing-hitl",
      userId: null,
      rawBody: "{",
    });

    expect(unauth.status).toBe(401);
    expect(unauth.body).toMatchObject({ code: "UNAUTHENTICATED" });

    for (const bad of [
      { origin: null },
      { origin: "https://evil.example" },
      { origin: ORIGIN, secFetchSite: "cross-site" },
    ]) {
      const csrf = await callAssignedAction({
        runId: "missing-run",
        hitlRequestId: "missing-hitl",
        ...bad,
        rawBody: "{",
      });

      expect(csrf.status).toBe(403);
      expect(csrf.body).toMatchObject({ code: "UNAUTHORIZED" });
    }
  });

  it("hides unknown runs and other users' private scratch runs with 404 BEFORE body parsing", async () => {
    const hugeMalformed = "x".repeat(5000);

    for (const [runId, userId] of [
      [randomUUID(), fx.memberAId],
      [fx.privateScratchRunId, fx.memberBId],
      [fx.privateScratchRunId, fx.outsiderId],
    ] as const) {
      const res = await callAssignedAction({
        runId,
        hitlRequestId: randomUUID(),
        userId,
        rawBody: hugeMalformed,
      });

      expect(res.status).toBe(404);
      expect(res.body).toMatchObject({
        code: "PRECONDITION",
        details: { reason: "run_unavailable" },
      });
    }
  });

  it("enforces project membership before body parsing and action-specific RBAC for viewers", async () => {
    const cp = await seedPausedAssignedCheckpoint();

    // Non-member receives 403 even with an invalid/oversized payload.
    const outsiderRes = await callAssignedAction({
      runId: cp.runId,
      hitlRequestId: cp.hitlRequestId,
      userId: fx.outsiderId,
      rawBody: "x".repeat(5000),
    });

    expect(outsiderRes.status).toBe(403);
    expect(outsiderRes.body).toMatchObject({ code: "UNAUTHORIZED" });

    // Viewer cannot execute resume, end, or new_attempt.
    for (const action of ["resume", "end", "new_attempt"] as const) {
      const viewerRes = await callAssignedAction({
        runId: cp.runId,
        hitlRequestId: cp.hitlRequestId,
        userId: fx.viewerId,
        body: { action },
      });

      expect(viewerRes.status).toBe(403);
      expect(viewerRes.body).toMatchObject({ code: "UNAUTHORIZED" });
    }
  });

  it("validates bounded JSON (413), trims requestKey (400), and redacts conflict details (409)", async () => {
    const cp = await seedPausedAssignedCheckpoint();

    const oversized = await callAssignedAction({
      runId: cp.runId,
      hitlRequestId: cp.hitlRequestId,
      body: { action: "end", padding: "a".repeat(5000) },
    });

    expect(oversized.status).toBe(413);

    for (const badBody of [
      { action: "invalid" },
      { action: "new_attempt", requestKey: "   " },
      { action: "end", extraField: true },
    ]) {
      const bad = await callAssignedAction({
        runId: cp.runId,
        hitlRequestId: cp.hitlRequestId,
        body: badBody,
      });

      expect(bad.status).toBe(400);
      expect(bad.body).toMatchObject({ code: "CONFIG" });
    }

    const wrongHitl = await callAssignedAction({
      runId: cp.runId,
      hitlRequestId: randomUUID(),
      body: { action: "end" },
    });

    expect(wrongHitl.status).toBe(409);
    expect(wrongHitl.body).toMatchObject({ code: "PRECONDITION" });
    expect(JSON.stringify(wrongHitl.body)).not.toContain(fx.repoPath);
  });

  it("settles paused checkpoints on end (200) and refuses repeated end (409)", async () => {
    const cp = await seedPausedAssignedCheckpoint();

    const ended = await callAssignedAction({
      runId: cp.runId,
      hitlRequestId: cp.hitlRequestId,
      body: { action: "end" },
    });

    expect(ended.status).toBe(200);
    expect(ended.body).toMatchObject({
      runId: cp.runId,
      runStatus: "Abandoned",
    });

    const [runAfter] = await db
      .select({ status: schema.runs.status })
      .from(schema.runs)
      .where(eq(schema.runs.id, cp.runId));

    expect(runAfter.status).toBe("Abandoned");

    const repeated = await callAssignedAction({
      runId: cp.runId,
      hitlRequestId: cp.hitlRequestId,
      body: { action: "end" },
    });

    expect(repeated.status).toBe(409);
  });

  it("creates and replays a new_attempt transfer (201 then 200) with trimmed requestKey", async () => {
    const cp = await seedPausedAssignedCheckpoint({
      chosenDisposition: "new_attempt",
    });
    const rawKey = `new-attempt-${randomUUID()}`;

    const created = await callAssignedAction({
      runId: cp.runId,
      hitlRequestId: cp.hitlRequestId,
      body: { action: "new_attempt", requestKey: `  ${rawKey}  ` },
    });

    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({
      kind: "transferred",
    });

    const replayed = await callAssignedAction({
      runId: cp.runId,
      hitlRequestId: cp.hitlRequestId,
      body: { action: "new_attempt", requestKey: rawKey },
    });

    expect(replayed.status).toBe(200);
    expect(replayed.body).toMatchObject({
      kind: "replayed",
      receipt: created.body.receipt,
    });
  });
});
