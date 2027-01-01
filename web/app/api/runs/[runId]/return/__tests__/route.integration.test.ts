import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

import { NextRequest } from "next/server";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import * as fullSchema from "@/lib/db/schema";
import {
  AGENT_TASK_CONTRACT_SHA256,
  buildAgentTaskContract,
} from "@/lib/run-results/agent-task-schema";
import { previewAgentTaskReturn } from "@/lib/tasks/return-for-corrections";
import { interactiveTaskLaunchPrincipal } from "@/lib/tasks/admission-types";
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
  agentId: "pkg-ret:dev",
  linkId: "",
  pkgInstallId: "",
  headSha: "",
  privateScratchRunId: "",
};

let taskCounter = 0;

async function callReturnSubmit(opts: {
  runId: string;
  userId?: string | null;
  origin?: string | null;
  secFetchSite?: string;
  idempotencyKey?: string | null;
  rawBody?: string;
  body?: unknown;
  contentType?: string | null;
}): Promise<{
  status: number;
  headers: Headers;
  body: Record<string, unknown>;
}> {
  sessionRef.value =
    opts.userId === null ? null : { user: { id: opts.userId ?? fx.memberAId } };
  const headers: Record<string, string> = {};

  if (opts.origin !== null) {
    headers.origin = opts.origin ?? ORIGIN;
  }
  if (opts.secFetchSite) {
    headers["sec-fetch-site"] = opts.secFetchSite;
  }
  if (opts.idempotencyKey !== null && opts.idempotencyKey !== undefined) {
    headers["idempotency-key"] = opts.idempotencyKey;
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
    new NextRequest(`${ORIGIN}/api/runs/${opts.runId}/return`, {
      method: "POST",
      headers,
      ...(payload !== undefined ? { body: payload } : {}),
    }),
    { params: Promise.resolve({ runId: opts.runId }) },
  );

  return {
    status: res.status,
    headers: res.headers,
    body: (await res.json()) as Record<string, unknown>,
  };
}

async function seedDeliveredAgentRun(): Promise<{
  taskId: string;
  runId: string;
  commentId: string;
}> {
  const taskId = randomUUID();
  const runId = randomUUID();
  const intentId = randomUUID();
  const commentId = randomUUID();
  const num = ++taskCounter;
  const digest = "e".repeat(64);
  const contract = buildAgentTaskContract();
  const deliveryPolicySnapshot = {
    strategy: "merge",
    push: "never",
    trigger: "manual",
    targetBranch: "main",
    resolvesTask: true,
    deliveryObligation: "code_delivery",
  };

  await insertAssignedTask(db, {
    id: taskId,
    projectId: fx.projectId,
    number: num,
    title: `Return submit task ${num}`,
    prompt: "Implement feature",
    status: "Done",
    revision: 2,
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
    title: `Return submit task ${num}`,
    prompt: "Implement feature",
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
    workspace: "worktree",
    baseBranch: "main",
    baseCommit: fx.headSha,
    targetBranch: "main",
    promotionMode: "local_merge",
    capabilityResolutionDigest: digest,
    resolvedCapabilitySet: null,
    taskSettingsDigest: digest,
    resolutionToken: digest,
    sessions: [
      {
        sessionName: "default",
        runnerId: "runner-ret",
        runnerSnapshot: {
          id: "runner-ret",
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
    workspace: "worktree",
    branch: `maister/${runId}`,
    parentRepoPath: fx.repoPath,
    worktreePath: path.join(fx.root, `wt-removed-${runId.slice(0, 8)}`),
    runtimePath: path.join(fx.root, `rt-removed-${runId.slice(0, 8)}`),
    resourceId: digest,
    incarnationId: randomUUID(),
    baseCommit: fx.headSha,
    inputDigest: digest,
    settingsDigest: digest,
  };

  await withTaskLaunchTransaction(testDatabase.pool, async (client) => {
    await seedBoundPrimaryAgentRun(client, {
      intentId,
      userId: fx.memberAId,
      requestKey: `rk-${runId}`,
      taskRevision: 2,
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
      packageName: "pkg-ret",
      contract,
      deliveryPolicySnapshot,
      mergeCommitSha: fx.headSha,
    });
    await client.query(`UPDATE runs SET status = 'Done', ended_at = now() WHERE id = $1`, [
      runId,
    ]);
    await client.query(
      `UPDATE task_launch_intents SET state = 'settled', state_version = 4, terminal_outcome = 'Done' WHERE id = $1`,
      [intentId],
    );
  });
  await db.insert(schema.workspaces).values({
    id: randomUUID(),
    runId,
    projectId: fx.projectId,
    branch: `maister/${runId}`,
    worktreePath: path.join(fx.root, `wt-removed-${runId.slice(0, 8)}`),
    parentRepoPath: fx.repoPath,
    baseCommit: fx.headSha,
    targetBranch: "main",
    promotionMode: "local_merge",
    promotionState: "done",
    removedAt: new Date(),
    removalKind: "retention_gc",
  });
  const resultValue = {
    schemaVersion: 1,
    outcome: "complete",
    summary: "Delivered",
    work: { summary: "Done", changedPaths: ["README.md"] },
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
  await db.insert(schema.taskComments).values({
    id: commentId,
    taskId,
    projectId: fx.projectId,
    actorType: "user",
    actorId: fx.memberAId,
    body: "Please tighten validation",
  });

  return { taskId, runId, commentId };
}

beforeAll(async () => {
  testDatabase = await startMainPostgresTestDb({
    databaseName: "return_submit_route_test",
  });
  db = testDatabase.db;
  fx.root = await mkdtempReal("maister-ret-route-");
  fx.repoPath = path.join(fx.root, "repo");
  const pkgDir = path.join(fx.root, "pkg");

  await mkdir(fx.repoPath, { recursive: true });
  await mkdir(path.join(pkgDir, "maister-agents"), { recursive: true });
  await exec("git", ["-C", fx.repoPath, "init", "-q", "-b", "main"]);
  await writeFile(path.join(fx.repoPath, "README.md"), "base\n", "utf8");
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
    "schemaVersion: 1\nname: pkg-ret\nversion: 1.0.0\n",
  );
  const agentFile = path.join(pkgDir, "maister-agents", "dev.md");

  await writeFile(
    agentFile,
    "---\nname: Dev\ndescription: Dev\nkind: code_delivery\nworkspace: worktree\nmode: session\ntriggers: [manual]\nrisk_tier: standard\nplatform_mcp: false\n---\nDeliver code.\n",
  );

  fx.projectId = randomUUID();
  fx.memberAId = randomUUID();
  fx.memberBId = randomUUID();
  fx.viewerId = randomUUID();
  fx.outsiderId = randomUUID();
  fx.pkgInstallId = randomUUID();
  fx.linkId = randomUUID();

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
    slug: "ret-proj",
    name: "Return Submit Project",
    repoPath: fx.repoPath,
    mainBranch: "main",
    maisterYamlPath: path.join(fx.repoPath, "maister.yaml"),
    taskKey: "RSP",
  });
  await db.insert(schema.projectMembers).values([
    { projectId: fx.projectId, userId: fx.memberAId, role: "member" },
    { projectId: fx.projectId, userId: fx.memberBId, role: "member" },
    { projectId: fx.projectId, userId: fx.viewerId, role: "viewer" },
  ]);
  await db.insert(schema.platformAcpRunners).values({
    id: "runner-ret",
    adapter: "claude",
    capabilityAgent: "claude",
    model: "claude-sonnet-4-6",
    provider: { kind: "anthropic" },
    readinessStatus: "Ready",
  });
  await db
    .insert(schema.platformRuntimeSettings)
    .values({ id: "singleton", defaultRunnerId: "runner-ret" })
    .onConflictDoUpdate({
      target: schema.platformRuntimeSettings.id,
      set: { defaultRunnerId: "runner-ret" },
    });
  await db.insert(schema.packageInstalls).values({
    id: fx.pkgInstallId,
    sourceUrl: `file://${pkgDir}`,
    name: "pkg-ret",
    versionLabel: "v1.0.0",
    resolvedRevision: "a".repeat(40),
    manifest: { schemaVersion: 1, name: "pkg-ret" },
    manifestDigest: "b".repeat(64),
    installedPath: pkgDir,
    packageStatus: "Installed",
    trustStatus: "trusted",
  });
  await db.insert(schema.projectPackageAttachments).values({
    id: randomUUID(),
    projectId: fx.projectId,
    packageInstallId: fx.pkgInstallId,
    packageName: "pkg-ret",
  });
  await db.insert(schema.agents).values({
    id: fx.agentId,
    packageName: "pkg-ret",
    versionLabel: "v1.0.0",
    origin: "git",
    name: "Dev",
    description: "Dev",
    workspace: "worktree",
    kind: "code_delivery",
    mode: "session",
    triggers: ["manual"],
    riskTier: "standard",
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

  // Private scratch run owned by memberA.
  fx.privateScratchRunId = randomUUID();
  await db.insert(schema.runs).values({
    id: fx.privateScratchRunId,
    projectId: fx.projectId,
    runKind: "scratch",
    flowVersion: "scratch",
    status: "Done",
    createdByUserId: fx.memberAId,
  });
  await db.insert(schema.scratchRuns).values({
    runId: fx.privateScratchRunId,
    projectId: fx.projectId,
    name: "Private scratch",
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

describe("POST /api/runs/[runId]/return", () => {
  it("enforces authn (401) and CSRF Origin (403) before lookup, header, or body checks", async () => {
    const unauth = await callReturnSubmit({
      runId: "missing",
      userId: null,
      rawBody: "{",
    });

    expect(unauth.status).toBe(401);

    for (const bad of [
      { origin: null },
      { origin: "https://evil.example" },
      { origin: ORIGIN, secFetchSite: "cross-site" },
    ]) {
      const csrf = await callReturnSubmit({
        runId: randomUUID(),
        ...bad,
        rawBody: "{",
      });

      expect(csrf.status).toBe(403);
      expect(csrf.body).toMatchObject({ code: "UNAUTHORIZED" });
    }
  });

  it("hides missing, private and inaccessible runs with 404 BEFORE Idempotency-Key and body validation", async () => {
    const { runId: deliveredRunId } = await seedDeliveredAgentRun();

    for (const [runId, userId] of [
      [randomUUID(), fx.memberAId],
      [fx.privateScratchRunId, fx.memberBId],
      [fx.privateScratchRunId, fx.outsiderId],
      [deliveredRunId, fx.outsiderId],
    ] as const) {
      const res = await callReturnSubmit({
        runId,
        userId,
        idempotencyKey: null,
        rawBody: "x".repeat(140 * 1024),
      });

      expect(res.status).toBe(404);
      expect(res.headers.get("cache-control")).toBe("private, no-store");
      expect(res.body).toEqual({
        code: "PRECONDITION",
        message: "Run not found",
      });
    }
  });

  it("enforces project authorization (403) for viewers BEFORE Idempotency-Key and body checks", async () => {
    const { runId } = await seedDeliveredAgentRun();

    const res = await callReturnSubmit({
      runId,
      userId: fx.viewerId,
      idempotencyKey: null,
      rawBody: "{",
    });

    expect(res.status).toBe(403);
    expect(res.body).toMatchObject({ code: "UNAUTHORIZED" });
  });

  it("validates Idempotency-Key (422), bounded body size (413), and strict body schema (422)", async () => {
    const { runId } = await seedDeliveredAgentRun();

    for (const badKey of [null, "", "   ", "k".repeat(257)]) {
      const res = await callReturnSubmit({
        runId,
        idempotencyKey: badKey,
        body: {},
      });

      expect(res.status).toBe(422);
      expect(res.body).toMatchObject({ code: "CONFIG" });
    }

    const oversized = await callReturnSubmit({
      runId,
      idempotencyKey: randomUUID(),
      body: {
        expectedPreviewDigest: "a".repeat(64),
        expectedTaskRevision: 2,
        expectedTargetRevision: 1,
        instructions: "x".repeat(140 * 1024),
      },
    });

    expect(oversized.status).toBe(413);

    const invalidBody = await callReturnSubmit({
      runId,
      idempotencyKey: randomUUID(),
      body: { expectedPreviewDigest: "not-a-sha" },
    });

    expect(invalidBody.status).toBe(422);
  });

  it("refuses missing reopen confirmation / stale digest (409), creates and replays (201/200), and rejects instruction mismatch on key reuse (409)", async () => {
    const { runId, commentId } = await seedDeliveredAgentRun();

    sessionRef.value = { user: { id: fx.memberAId } };
    const principal = await interactiveTaskLaunchPrincipal();
    const preview = await previewAgentTaskReturn(db, principal, {
      runId,
      feedbackCommentIds: [commentId],
      instructions: "Initial draft",
    });

    // Missing reopenCompletedTask -> 409
    const noReopen = await callReturnSubmit({
      runId,
      idempotencyKey: randomUUID(),
      body: {
        expectedPreviewDigest: preview.previewDigest,
        expectedTaskRevision: preview.taskRevision,
        expectedTargetRevision: preview.targetRevision,
        feedbackCommentIds: [commentId],
        instructions: "Final instructions",
      },
    });

    expect(noReopen.status).toBe(409);
    expect(noReopen.body).toMatchObject({
      code: "PRECONDITION",
      details: { reason: "reopen_confirmation_required" },
    });

    // Stale previewDigest -> 409 with redacted details
    const stale = await callReturnSubmit({
      runId,
      idempotencyKey: randomUUID(),
      body: {
        expectedPreviewDigest: "0".repeat(64),
        expectedTaskRevision: preview.taskRevision,
        expectedTargetRevision: preview.targetRevision,
        feedbackCommentIds: [commentId],
        instructions: "Final instructions",
        reopenCompletedTask: true,
      },
    });

    expect(stale.status).toBe(409);
    expect(stale.body).toMatchObject({
      code: "CONFLICT",
      details: { reason: "return_preview_changed" },
    });
    expect(JSON.stringify(stale.body)).not.toContain(fx.repoPath);

    // Valid submission succeeds even when instructions changed after preview (Decision A3)!
    const key = randomUUID();
    const submitBody = {
      expectedPreviewDigest: preview.previewDigest,
      expectedTaskRevision: preview.taskRevision,
      expectedTargetRevision: preview.targetRevision,
      feedbackCommentIds: [commentId],
      instructions: "Final submitted instructions",
      reopenCompletedTask: true,
    };
    const created = await callReturnSubmit({
      runId,
      idempotencyKey: key,
      body: submitBody,
    });

    expect(created.status).toBe(201);
    expect(created.headers.get("cache-control")).toBe("private, no-store");
    expect(created.body).toMatchObject({
      kind: "transferred",
    });
    expect(created.body.receipt).toBeTruthy();

    // Exact replay returns 200.
    const replayed = await callReturnSubmit({
      runId,
      idempotencyKey: key,
      body: submitBody,
    });

    expect(replayed.status).toBe(200);
    expect(replayed.body).toMatchObject({
      kind: "replayed",
      receipt: created.body.receipt,
    });

    // Reusing the same Idempotency-Key with different instructions conflicts (submissionDigest includes instructions!).
    const mismatch = await callReturnSubmit({
      runId,
      idempotencyKey: key,
      body: {
        ...submitBody,
        instructions: "Different instructions under same key",
      },
    });

    expect(mismatch.status).toBe(409);
  });
});
