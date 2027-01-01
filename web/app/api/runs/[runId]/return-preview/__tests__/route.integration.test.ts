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

const ORIGIN = new URL(process.env.AUTH_URL || "http://localhost").origin;

const fx = {
  root: "",
  repoPath: "",
  projectId: "",
  memberAId: "",
  memberBId: "",
  viewerId: "",
  outsiderId: "",
  agentId: "pkg-rp:dev",
  linkId: "",
  pkgInstallId: "",
  headSha: "",
  privateScratchRunId: "",
  flowRunId: "",
  eligibleRunId: "",
  eligibleTaskId: "",
  commentId: "",
};

async function callReturnPreview(opts: {
  runId: string;
  userId?: string | null;
  origin?: string | null;
  secFetchSite?: string;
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
    new NextRequest(`${ORIGIN}/api/runs/${opts.runId}/return-preview`, {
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

beforeAll(async () => {
  testDatabase = await startMainPostgresTestDb({
    databaseName: "return_preview_route_test",
  });
  db = testDatabase.db;
  fx.root = await mkdtempReal("maister-rp-route-");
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
    "schemaVersion: 1\nname: pkg-rp\nversion: 1.0.0\n",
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
    slug: "rp-proj",
    name: "Return Preview Project",
    repoPath: fx.repoPath,
    mainBranch: "main",
    maisterYamlPath: path.join(fx.repoPath, "maister.yaml"),
    taskKey: "RPP",
  });
  await db.insert(schema.projectMembers).values([
    { projectId: fx.projectId, userId: fx.memberAId, role: "member" },
    { projectId: fx.projectId, userId: fx.memberBId, role: "member" },
    { projectId: fx.projectId, userId: fx.viewerId, role: "viewer" },
  ]);
  await db.insert(schema.platformAcpRunners).values({
    id: "runner-rp",
    adapter: "claude",
    capabilityAgent: "claude",
    model: "claude-sonnet-4-6",
    provider: { kind: "anthropic" },
    readinessStatus: "Ready",
  });
  await db
    .insert(schema.platformRuntimeSettings)
    .values({ id: "singleton", defaultRunnerId: "runner-rp" })
    .onConflictDoUpdate({
      target: schema.platformRuntimeSettings.id,
      set: { defaultRunnerId: "runner-rp" },
    });
  await db.insert(schema.packageInstalls).values({
    id: fx.pkgInstallId,
    sourceUrl: `file://${pkgDir}`,
    name: "pkg-rp",
    versionLabel: "v1.0.0",
    resolvedRevision: "a".repeat(40),
    manifest: { schemaVersion: 1, name: "pkg-rp" },
    manifestDigest: "b".repeat(64),
    installedPath: pkgDir,
    packageStatus: "Installed",
    trustStatus: "trusted",
  });
  await db.insert(schema.projectPackageAttachments).values({
    id: randomUUID(),
    projectId: fx.projectId,
    packageInstallId: fx.pkgInstallId,
    packageName: "pkg-rp",
  });
  await db.insert(schema.agents).values({
    id: fx.agentId,
    packageName: "pkg-rp",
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

  // Flow run (ineligible for agent return).
  const flowTaskId = randomUUID();

  await db.insert(schema.tasks).values({
    id: flowTaskId,
    projectId: fx.projectId,
    number: 1,
    title: "Flow task",
    prompt: "Run flow",
    status: "Done",
    revision: 1,
  });
  fx.flowRunId = randomUUID();
  await db.insert(schema.runs).values({
    id: fx.flowRunId,
    projectId: fx.projectId,
    taskId: flowTaskId,
    runKind: "flow",
    flowVersion: "v1.0.0",
    status: "Done",
  });

  // Eligible Done primary agent run with delivered commit SHA + comment.
  fx.eligibleTaskId = randomUUID();
  fx.eligibleRunId = randomUUID();
  const intentId = randomUUID();
  const digest = "d".repeat(64);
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
    id: fx.eligibleTaskId,
    projectId: fx.projectId,
    number: 2,
    title: "Eligible return task",
    prompt: "Implement feature",
    status: "Done",
    revision: 3,
    assignedAgentLinkId: fx.linkId,
    targetRevision: 1,
    targetSource: "explicit",
    qualificationInputRevision: 1,
  });
  const inputSnapshot = {
    version: 2,
    projectId: fx.projectId,
    taskId: fx.eligibleTaskId,
    number: 2,
    title: "Eligible return task",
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
        runnerId: "runner-rp",
        runnerSnapshot: {
          id: "runner-rp",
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
    runId: fx.eligibleRunId,
    taskAttemptNumber: 1,
    workspace: "worktree",
    branch: `maister/${fx.eligibleRunId}`,
    parentRepoPath: fx.repoPath,
    worktreePath: path.join(fx.root, "wt-removed"),
    runtimePath: path.join(fx.root, "rt-removed"),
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
      requestKey: `rk-${fx.eligibleRunId}`,
      taskRevision: 3,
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
      packageName: "pkg-rp",
      contract,
      deliveryPolicySnapshot,
      mergeCommitSha: fx.headSha,
    });
    await client.query(`UPDATE runs SET status = 'Done', ended_at = now() WHERE id = $1`, [
      fx.eligibleRunId,
    ]);
    await client.query(
      `UPDATE task_launch_intents SET state = 'settled', state_version = 4, terminal_outcome = 'Done' WHERE id = $1`,
      [intentId],
    );
  });
  await db.insert(schema.workspaces).values({
    id: randomUUID(),
    runId: fx.eligibleRunId,
    projectId: fx.projectId,
    branch: `maister/${fx.eligibleRunId}`,
    worktreePath: path.join(fx.root, "wt-removed"),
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
    summary: "Delivered initial implementation",
    work: { summary: "Updated README", changedPaths: ["README.md"] },
    verification: { reportedChecks: [] },
    limitations: [],
  };

  await db.insert(schema.runResults).values({
    id: randomUUID(),
    runId: fx.eligibleRunId,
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
  fx.commentId = randomUUID();
  await db.insert(schema.taskComments).values({
    id: fx.commentId,
    taskId: fx.eligibleTaskId,
    projectId: fx.projectId,
    actorType: "user",
    actorId: fx.memberAId,
    body: "Please handle edge case",
  });
}, 180_000);

afterAll(async () => {
  await testDatabase?.stop();
});

describe("POST /api/runs/[runId]/return-preview", () => {
  it("enforces authentication (401) and same-origin CSRF (403) before lookup or parsing", async () => {
    const unauth = await callReturnPreview({
      runId: "missing",
      userId: null,
      rawBody: "{",
    });

    expect(unauth.status).toBe(401);

    for (const bad of [
      { origin: null },
      { origin: "https://attacker.example" },
      { origin: ORIGIN, secFetchSite: "cross-site" },
    ]) {
      const csrf = await callReturnPreview({
        runId: fx.eligibleRunId,
        ...bad,
        rawBody: "{",
      });

      expect(csrf.status).toBe(403);
      expect(csrf.body).toMatchObject({ code: "UNAUTHORIZED" });
    }
  });

  it("returns 404 for missing, private and inaccessible runs BEFORE body parsing", async () => {
    const hugeMalformed = "x".repeat(140 * 1024);

    for (const [runId, userId] of [
      [randomUUID(), fx.memberAId],
      [fx.privateScratchRunId, fx.memberBId],
      [fx.privateScratchRunId, fx.outsiderId],
      [fx.eligibleRunId, fx.outsiderId],
    ] as const) {
      const res = await callReturnPreview({
        runId,
        userId,
        rawBody: hugeMalformed,
      });

      expect(res.status).toBe(404);
      expect(res.headers.get("cache-control")).toBe("private, no-store");
      expect(res.body).toEqual({
        code: "PRECONDITION",
        message: "Run not found",
      });
    }
  });

  it("returns 403 for viewers BEFORE body parsing", async () => {
    const res = await callReturnPreview({
      runId: fx.eligibleRunId,
      userId: fx.viewerId,
      rawBody: "{",
    });

    expect(res.status).toBe(403);
    expect(res.body).toMatchObject({ code: "UNAUTHORIZED" });
  });

  it("enforces 128 KiB body limit (413), schema/budget validation (422), and redacts 409 errors", async () => {
    const oversized = await callReturnPreview({
      runId: fx.eligibleRunId,
      body: { instructions: "a".repeat(140 * 1024) },
    });

    expect(oversized.status).toBe(413);

    const badSchema = await callReturnPreview({
      runId: fx.eligibleRunId,
      body: { unknownKey: true },
    });

    expect(badSchema.status).toBe(422);

    const tooLargeFeedback = await callReturnPreview({
      runId: fx.eligibleRunId,
      body: {
        feedbackCommentIds: [fx.commentId],
        instructions: "я".repeat(8192),
      },
    });

    expect(tooLargeFeedback.status).toBe(422);
    expect(tooLargeFeedback.body).toMatchObject({
      code: "CONFIG",
      details: { reason: "feedback_too_large" },
    });

    const ineligibleFlow = await callReturnPreview({
      runId: fx.flowRunId,
      body: {},
    });

    expect(ineligibleFlow.status).toBe(409);
    expect(ineligibleFlow.body).toMatchObject({
      code: "PRECONDITION",
      details: { reason: "return_requires_primary_agent" },
    });
    expect(JSON.stringify(ineligibleFlow.body)).not.toContain(fx.repoPath);
  });

  it("returns private no-store preview (200) and keeps previewDigest invariant to free-form instructions", async () => {
    const first = await callReturnPreview({
      runId: fx.eligibleRunId,
      body: {
        feedbackCommentIds: [fx.commentId],
        instructions: "First wording",
      },
    });
    const second = await callReturnPreview({
      runId: fx.eligibleRunId,
      body: {
        feedbackCommentIds: [fx.commentId],
        instructions: "Updated wording with more detail",
      },
    });

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(first.headers.get("cache-control")).toBe("private, no-store");
    expect(first.body).toMatchObject({
      runId: fx.eligibleRunId,
      taskId: fx.eligibleTaskId,
      seedReady: true,
      reopenRequired: true,
      instructions: "First wording",
    });
    expect(second.body.instructions).toBe("Updated wording with more detail");
    expect(second.body.previewDigest).toBe(first.body.previewDigest);
  });
});
