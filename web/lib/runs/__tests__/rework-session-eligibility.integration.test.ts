import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

import { eq } from "drizzle-orm";
import { type NodePgDatabase } from "drizzle-orm/node-postgres";
import { NextRequest } from "next/server";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import {
  testPlatformRunnerRow,
  testRunnerSnapshot,
} from "@/lib/__tests__/runner-fixtures";
import * as fullSchema from "@/lib/db/schema";
import {
  attemptCheckpointKey,
} from "@/lib/execution-host/workspace-checkpoint";
import { seedMember } from "@/test-support/durable-workers-seed";
import { seedLocalHost } from "@/test-support/execution-host-seed";
import {
  startMainPostgresTestDb,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";
import {
  deterministicRuntimeObjectId,
} from "@/lib/execution-host/runtime-objects";
import { issueToken } from "@/lib/tokens/issue";
import {
  WORKSPACE_GIT_CHECKPOINT_PREFIX,
  workspaceEvidenceDigest,
} from "../../../../runtime/workspace-prepare";

const schema = fullSchema as unknown as Record<string, any>;
const execFileAsync = promisify(execFile);

let testDatabase: StartedPostgresTestDb;
let db: NodePgDatabase;
let reviewerId: string;
let sharedLocalHostId: string;
const createdPaths: string[] = [];

const addressedFingerprintSpy = vi.fn<
  (db: unknown, workspace: unknown, base: string) => Promise<{ sha256: string }>
>();
const diffWorkingTreeSpy = vi.fn();

vi.mock("@/lib/db/client", () => ({ getDb: () => db }));
vi.mock("next/server", async (orig) => ({
  ...(await orig<typeof import("next/server")>()),
  after: vi.fn(),
}));
vi.mock("@/lib/authz", async (orig) => ({
  ...(await orig<typeof import("@/lib/authz")>()),
  requireActiveSession: vi.fn(async () => ({ id: reviewerId })),
  requireProjectAction: vi.fn(async () => {}),
}));
vi.mock("@/lib/execution-host/workspace-preparation", async (orig) => ({
  ...(await orig<typeof import("@/lib/execution-host/workspace-preparation")>()),
  readAddressedWorkspaceReviewFingerprint: (...args: unknown[]) =>
    addressedFingerprintSpy(args[0], args[1], args[2] as string),
}));
vi.mock("@/lib/worktree", async (orig) => {
  const actual = await orig<typeof import("@/lib/worktree")>();

  return {
    ...actual,
    diffWorkingTree: (...args: Parameters<typeof actual.diffWorkingTree>) => {
      diffWorkingTreeSpy(...args);

      return actual.diffWorkingTree(...args);
    },
  };
});

let webPreviewRoute: typeof import("@/app/api/runs/[runId]/hitl/[hitlRequestId]/review-feedback-preview/route");
let extPreviewRoute: typeof import("@/app/api/v1/ext/runs/[runId]/hitl/[hitlRequestId]/review-feedback-preview/route");
let extRespondRoute: typeof import("@/app/api/v1/ext/runs/[runId]/hitl/[hitlRequestId]/respond/route");
let eligibilityMod: typeof import("@/lib/runs/rework-session-eligibility");

async function git(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", ["-C", cwd, ...args], {
    maxBuffer: 16 * 1024 * 1024,
  });

  return stdout.trim();
}

beforeAll(async () => {
  testDatabase = await startMainPostgresTestDb({
    databaseName: "maister_test_rework_eligibility",
  });
  db = testDatabase.db;
  reviewerId = await seedMember(db);
  sharedLocalHostId = (await seedLocalHost(db)).id;
  webPreviewRoute = await import(
    "@/app/api/runs/[runId]/hitl/[hitlRequestId]/review-feedback-preview/route"
  );
  extPreviewRoute = await import(
    "@/app/api/v1/ext/runs/[runId]/hitl/[hitlRequestId]/review-feedback-preview/route"
  );
  extRespondRoute = await import(
    "@/app/api/v1/ext/runs/[runId]/hitl/[hitlRequestId]/respond/route"
  );
  eligibilityMod = await import("@/lib/runs/rework-session-eligibility");
}, 180_000);

afterAll(async () => {
  await testDatabase?.stop();
  for (const p of createdPaths.splice(0)) {
    await rm(p, { recursive: true, force: true });
  }
});

beforeEach(() => {
  addressedFingerprintSpy.mockReset();
  addressedFingerprintSpy.mockResolvedValue({ sha256: "b".repeat(64) });
  diffWorkingTreeSpy.mockReset();
});

async function seedFixture(opts: {
  manifest: Record<string, unknown>;
  adapter?: "claude" | "codex" | "gemini";
  hostOwned?: boolean;
  workspacePolicies?: string[];
  allowedTargets?: string[];
  withVerifiedCheckpointFor?: string;
  withMember?: boolean;
  namedSessions?: Array<{
    name: string;
    adapter?: "claude" | "codex" | "gemini";
    acpSessionId?: string | null;
  }>;
}) {
  const projectId = randomUUID();
  const runId = randomUUID();
  const hitlRequestId = randomUUID();
  const flowId = randomUUID();
  const flowRevisionId = randomUUID();
  const runnerId = randomUUID();
  const adapter = opts.adapter ?? "claude";
  const repo = await mkdtemp(join(tmpdir(), "rws-elig-"));

  createdPaths.push(repo);
  await git(repo, "init", "-q", "-b", "main");
  await git(repo, "config", "user.email", "t@t.local");
  await git(repo, "config", "user.name", "T");
  await writeFile(join(repo, "a.ts"), "export const x = 1;\n");
  await git(repo, "add", "a.ts");
  await git(repo, "commit", "-q", "-m", "base");
  const baseCommit = await git(repo, "rev-parse", "HEAD");
  await writeFile(join(repo, "a.ts"), "export const x = 2;\n");

  await db.insert(schema.projects).values({
    id: projectId,
    taskKey: `R${projectId.slice(0, 7)}`.toUpperCase(),
    slug: `rws-${projectId.slice(0, 8)}`,
    name: "RWS",
    repoPath: repo,
    maisterYamlPath: join(repo, "maister.yaml"),
  });
  if (opts.withMember !== false) {
    await db.insert(schema.projectMembers).values({
      userId: reviewerId,
      projectId,
      role: "member",
    });
  }
  await db
    .insert(schema.platformAcpRunners)
    .values(testPlatformRunnerRow(runnerId, adapter));
  await db.insert(schema.flowRevisions).values({
    id: flowRevisionId,
    flowRefId: "rws-flow",
    source: "github.com/x/y",
    versionLabel: "1.0.0",
    resolvedRevision: flowRevisionId,
    manifestDigest: "a".repeat(64),
    manifest: opts.manifest,
    schemaVersion: 1,
    installedPath: repo,
    engineMin: (opts.manifest.compat as { engine_min?: string } | undefined)
      ?.engine_min ?? "3.18.0",
  });
  await db.insert(schema.flows).values({
    id: flowId,
    projectId,
    flowRefId: "rws-flow",
    source: "github.com/x/y",
    version: "1.0.0",
    installedPath: repo,
    manifest: opts.manifest,
    schemaVersion: 1,
  });

  await db.insert(schema.runs).values({
    id: runId,
    projectId,
    flowId,
    flowRevisionId,
    flowVersion: "1.0.0",
    status: "NeedsInput",
    runKind: "flow",
    currentStepId: "review",
    createdByUserId: reviewerId,
  });

  const defaultSessionId = randomUUID();
  const snap = {
    ...testRunnerSnapshot(runnerId),
    adapter,
    capabilityAgent: adapter,
  };
  await db.insert(schema.runSessions).values({
    id: defaultSessionId,
    runId,
    sessionName: "default",
    runnerId,
    capabilityAgent: adapter,
    runnerSnapshot: snap,
  });
  for (const ns of opts.namedSessions ?? []) {
    const nsRunnerId = randomUUID();
    const nsAdapter = ns.adapter ?? "claude";
    await db
      .insert(schema.platformAcpRunners)
      .values(testPlatformRunnerRow(nsRunnerId, nsAdapter));
    await db.insert(schema.runSessions).values({
      id: randomUUID(),
      runId,
      sessionName: ns.name,
      runnerId: nsRunnerId,
      capabilityAgent: nsAdapter,
      runnerSnapshot: {
        ...testRunnerSnapshot(nsRunnerId),
        adapter: nsAdapter,
        capabilityAgent: nsAdapter,
      },
      acpSessionId: ns.acpSessionId ?? null,
    });
  }

  let hostId: string | null = null;
  let assignmentId: string | null = null;
  const workspaceId = randomUUID();
  const execWsId = `ws_${workspaceId.replace(/-/g, "")}`;

  if (opts.hostOwned) {
    hostId = sharedLocalHostId;
    assignmentId = randomUUID();
    await db.insert(schema.executionAssignments).values({
      id: assignmentId,
      runId,
      executionHostId: hostId,
      epoch: 1,
      placementReason: "launch",
      state: "active",
      executionWorkspaceId: execWsId,
    });
    await db
      .update(schema.runs)
      .set({ executionAssignmentId: assignmentId })
      .where(eq(schema.runs.id, runId));
    await db.insert(schema.workspaces).values({
      id: workspaceId,
      projectId,
      runId,
      branch: "main",
      baseBranch: "main",
      baseCommit,
      ownershipKind: "host_owned",
      worktreePath: null,
      parentRepoPath: null,
      executionHostId: hostId,
      preparationAssignmentId: assignmentId,
      executionWorkspaceId: execWsId,
      workspaceGeneration: 1,
      workspaceMaterializationGeneration: 1,
      workspaceInputDigest: "c".repeat(64),
    });
  } else {
    await db.insert(schema.workspaces).values({
      id: workspaceId,
      projectId,
      runId,
      branch: "main",
      baseBranch: "main",
      baseCommit,
      worktreePath: repo,
      parentRepoPath: repo,
    });
  }

  let checkpointRef: string | null = null;
  if (opts.withVerifiedCheckpointFor && opts.hostOwned && hostId && assignmentId) {
    const attemptId = randomUUID();
    const ckId = deterministicRuntimeObjectId({
      runId,
      sourceKey: `workspace-git:${assignmentId}:${attemptCheckpointKey(attemptId)}`,
      sha256: workspaceEvidenceDigest("workspace-git-v1"),
    });
    checkpointRef = WORKSPACE_GIT_CHECKPOINT_PREFIX + ckId;
    await db.insert(schema.nodeAttempts).values({
      id: attemptId,
      runId,
      nodeId: opts.withVerifiedCheckpointFor,
      nodeType: "ai_coding",
      attempt: 1,
      status: "Succeeded",
      acpSessionId: "secret-acp-session-token-xyz",
      executionAssignmentId: assignmentId,
      checkpointRef,
    });
    await db.insert(schema.executionCommands).values({
      id: ckId,
      runId,
      executionHostId: hostId,
      executionAssignmentId: assignmentId,
      assignmentEpoch: 1,
      kind: "workspace.checkpoint",
      targetSessionId: execWsId,
      state: "succeeded",
      maxAttempts: 1,
      completedAt: new Date(),
      payload: { generation: 1 },
      result: { checkpointId: ckId, generation: 1 },
      requestDigest: "d".repeat(64),
    });
  }

  const allowedTargets = opts.allowedTargets ?? ["implement"];
  const workspacePolicies = opts.workspacePolicies ?? [
    "keep",
    "rewind-to-node-checkpoint",
    "fresh-attempt",
  ];
  const gateSchema = {
    review: true,
    allowedDecisions: ["approve", "rework"],
    transitions: { approve: "done", rework: allowedTargets[0] },
    reworkTargets: allowedTargets,
    workspacePolicies,
    commentsVar: "review_comments",
    maxLoops: 3,
    gateAttempt: 1,
  };
  await db.insert(schema.hitlRequests).values({
    id: hitlRequestId,
    runId,
    stepId: "review",
    kind: "human",
    prompt: "Please review",
    schema: gateSchema,
  });

  return {
    projectId,
    runId,
    hitlRequestId,
    workspaceId,
    runnerId,
    defaultSessionId,
    hostId,
    assignmentId,
    checkpointRef,
    gateSchema,
    repo,
  };
}

function baseManifest(opts: {
  reworkPolicy?: "resume" | "new_session";
  nodePolicy?: "resume" | "new_session";
  flowDefault?: "resume" | "new_session";
  allowOverride?: boolean;
  allowedTargets?: string[];
  workspacePolicies?: string[];
  sessions?: Record<string, unknown>;
  fixSession?: string;
  planSession?: string;
} = {}) {
  return {
    schemaVersion: 1,
    name: "RWS",
    compat: { engine_min: "3.18.0" },
    ...(opts.flowDefault ? { defaults: { session_policy: opts.flowDefault } } : {}),
    ...(opts.sessions ? { sessions: opts.sessions } : {}),
    nodes: [
      ...(opts.planSession
        ? [
            {
              id: "plan",
              type: "ai_coding",
              session: opts.planSession,
              action: { prompt: "plan" },
              transitions: { success: "implement" },
            },
          ]
        : []),
      {
        id: "implement",
        type: "ai_coding",
        ...(opts.nodePolicy ? { session_policy: opts.nodePolicy } : {}),
        action: { prompt: "impl" },
        transitions: { success: "review" },
      },
      {
        id: "fix",
        type: "ai_coding",
        ...(opts.fixSession ? { session: opts.fixSession } : {}),
        action: { prompt: "fix" },
        transitions: { success: "review" },
      },
      {
        id: "review",
        type: "human",
        finish: {
          human: {
            decisions: ["approve", "rework"],
            commentsVar: "review_comments",
          },
        },
        rework: {
          allowedTargets: opts.allowedTargets ?? ["implement"],
          workspacePolicies: opts.workspacePolicies ?? [
            "keep",
            "rewind-to-node-checkpoint",
            "fresh-attempt",
          ],
          maxLoops: 3,
          commentsVar: "review_comments",
          ...(opts.reworkPolicy ? { session_policy: opts.reworkPolicy } : {}),
          ...(opts.allowOverride ? { allow_session_override: true } : {}),
        },
        transitions: {
          approve: "done",
          rework: (opts.allowedTargets ?? ["implement"])[0],
        },
      },
    ],
  };
}

describe("Phase 5 T22 — rework session eligibility & review-feedback-preview", () => {
  it("IT-RWS-01 preserves 4-level precedence, locks explicit new_session unless override allowed, and locks fresh-attempt", async () => {
    const locked = await seedFixture({
      manifest: baseManifest({
        reworkPolicy: "new_session",
        nodePolicy: "resume",
        flowDefault: "resume",
      }),
    });
    await db.insert(schema.nodeAttempts).values({
      id: randomUUID(),
      runId: locked.runId,
      nodeId: "implement",
      nodeType: "ai_coding",
      attempt: 1,
      status: "Succeeded",
      acpSessionId: "sess-impl-1",
    });

    const resLocked = await eligibilityMod.resolveReworkTargetsForHitl(db, {
      runId: locked.runId,
      hitlRequestId: locked.hitlRequestId,
      gateStepId: "review",
      gateSchema: locked.gateSchema,
      selectedWorkspacePolicy: "keep",
    });
    expect(resLocked.reworkTargets[0]).toMatchObject({
      targetNodeId: "implement",
      resolvedSessionPolicy: "new_session",
      policySource: "rework-transition",
      sessionLocked: true,
      allowSessionOverride: false,
      defaultSessionPolicyByWorkspace: {
        keep: "new_session",
        "rewind-to-node-checkpoint": "new_session",
        "fresh-attempt": "new_session",
      },
      eligibility: { eligible: true, reason: "ok", sourceNodeId: "implement" },
    });

    const overridable = await seedFixture({
      manifest: baseManifest({
        nodePolicy: "new_session",
        allowOverride: true,
      }),
    });
    await db.insert(schema.nodeAttempts).values({
      id: randomUUID(),
      runId: overridable.runId,
      nodeId: "implement",
      nodeType: "ai_coding",
      attempt: 1,
      status: "Succeeded",
      acpSessionId: "sess-impl-2",
    });
    const resKeep = await eligibilityMod.resolveReworkTargetsForHitl(db, {
      runId: overridable.runId,
      hitlRequestId: overridable.hitlRequestId,
      gateStepId: "review",
      gateSchema: overridable.gateSchema,
      selectedWorkspacePolicy: "keep",
    });
    expect(resKeep.reworkTargets[0]).toMatchObject({
      policySource: "node",
      resolvedSessionPolicy: "new_session",
      sessionLocked: false,
      allowSessionOverride: true,
    });
    const resFresh = await eligibilityMod.resolveReworkTargetsForHitl(db, {
      runId: overridable.runId,
      hitlRequestId: overridable.hitlRequestId,
      gateStepId: "review",
      gateSchema: overridable.gateSchema,
      selectedWorkspacePolicy: "fresh-attempt",
    });
    expect(resFresh.reworkTargets[0].sessionLocked).toBe(true);
  });

  it("IT-RWS-02 serves POST-only preview with host_owned fingerprint (zero Web Git), no secret leakage, and enforces RBAC", async () => {
    expect("GET" in webPreviewRoute).toBe(false);
    expect("GET" in extPreviewRoute).toBe(false);

    const fx = await seedFixture({
      manifest: baseManifest(),
      hostOwned: true,
      withVerifiedCheckpointFor: "implement",
    });

    const req = new NextRequest("http://localhost/api/preview", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        response: {
          decision: "rework",
          comments: "Fix edge case",
          workspacePolicy: "rewind-to-node-checkpoint",
          sessionPolicy: "new_session",
        },
      }),
    });
    const res = await webPreviewRoute.POST(req, {
      params: Promise.resolve({ runId: fx.runId, hitlRequestId: fx.hitlRequestId }),
    });
    expect(res.status).toBe(200);
    const rawText = await res.text();
    expect(rawText).not.toContain("secret-acp-session-token-xyz");
    const body = JSON.parse(rawText);
    expect(body.confirmationFingerprint).toMatch(/^[a-f0-9]{64}$/);
    expect(body.reworkTargets).toHaveLength(1);
    expect(body.reworkTargets[0]).toMatchObject({
      targetNodeId: "implement",
      hasVerifiedCheckpoint: true,
      resolvedSessionPolicy: "resume",
      policySource: "engine-default",
      defaultSessionPolicyByWorkspace: {
        keep: "resume",
        "rewind-to-node-checkpoint": "new_session",
        "fresh-attempt": "new_session",
      },
    });
    expect(diffWorkingTreeSpy).not.toHaveBeenCalled();
    expect(addressedFingerprintSpy).toHaveBeenCalledTimes(1);

    // Changing workspacePolicy changes confirmationFingerprint.
    const resKeep = await webPreviewRoute.POST(
      new NextRequest("http://localhost/api/preview", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          response: {
            decision: "rework",
            comments: "Fix edge case",
            workspacePolicy: "keep",
          },
        }),
      }),
      { params: Promise.resolve({ runId: fx.runId, hitlRequestId: fx.hitlRequestId }) },
    );
    const keepBody = await resKeep.json();
    expect(keepBody.confirmationFingerprint).not.toBe(body.confirmationFingerprint);

    // Caller cannot supply non-response locator fields.
    const bad = await webPreviewRoute.POST(
      new NextRequest("http://localhost/api/preview", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          response: { decision: "rework", comments: "hi", workspacePolicy: "keep" },
          workspacePolicy: "keep",
        }),
      }),
      { params: Promise.resolve({ runId: fx.runId, hitlRequestId: fx.hitlRequestId }) },
    );
    expect(bad.status).toBe(400);

    // Unauthorized caller receives 403 without disclosing session/fingerprint.
    await db
      .delete(schema.projectMembers)
      .where(eq(schema.projectMembers.projectId, fx.projectId));
    const denied = await webPreviewRoute.POST(
      new NextRequest("http://localhost/api/preview", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          response: { decision: "rework", comments: "hi", workspacePolicy: "keep" },
        }),
      }),
      { params: Promise.resolve({ runId: fx.runId, hitlRequestId: fx.hitlRequestId }) },
    );
    expect(denied.status).toBe(403);
    expect(await denied.text()).not.toContain(body.confirmationFingerprint);
  });

  it("IT-EDGE-RWS-01 isolates first-visit fix from implement/reviewer/Gate Chat while honoring shared named planning session", async () => {
    const fx = await seedFixture({
      manifest: baseManifest({ allowedTargets: ["fix", "implement"] }),
      allowedTargets: ["fix", "implement"],
      hostOwned: true,
    });
    await db.insert(schema.nodeAttempts).values([
      {
        id: randomUUID(),
        runId: fx.runId,
        nodeId: "implement",
        nodeType: "ai_coding",
        attempt: 1,
        status: "Succeeded",
        acpSessionId: "sess-impl",
      },
      {
        id: randomUUID(),
        runId: fx.runId,
        nodeId: "review",
        nodeType: "human",
        attempt: 1,
        status: "NeedsInput",
        acpSessionId: "sess-gate-chat",
      },
    ]);
    await db.insert(schema.runSessions).values({
      id: randomUUID(),
      runId: fx.runId,
      sessionName: `gate-chat:${fx.hitlRequestId}`,
      runnerId: fx.runnerId,
      capabilityAgent: "claude",
      runnerSnapshot: testRunnerSnapshot(fx.runnerId),
      acpSessionId: "sess-gate-chat-host",
    });

    const fixElig = await eligibilityMod.resolveReworkTargetsForHitl(db, {
      runId: fx.runId,
      hitlRequestId: fx.hitlRequestId,
      gateStepId: "review",
      gateSchema: fx.gateSchema,
    });
    expect(fixElig.reworkTargets[0].eligibility).toEqual({
      eligible: false,
      reason: "no_prior_session",
    });
    expect(fixElig.reworkTargets[0].sessionLocked).toBe(true);

    // Shared named session `planning` allows first-visit `fix` to inherit `plan`'s session.
    const shared = await seedFixture({
      manifest: baseManifest({
        allowedTargets: ["fix"],
        sessions: { planning: { runner: "claude" } },
        planSession: "planning",
        fixSession: "planning",
      }),
      allowedTargets: ["fix"],
      namedSessions: [{ name: "planning", acpSessionId: "sess-planning-1" }],
    });
    await db.insert(schema.nodeAttempts).values({
      id: randomUUID(),
      runId: shared.runId,
      nodeId: "plan",
      nodeType: "ai_coding",
      attempt: 1,
      status: "Succeeded",
      acpSessionId: "sess-planning-1",
    });
    const sharedRes = await eligibilityMod.resolveReworkTargetsForHitl(db, {
      runId: shared.runId,
      hitlRequestId: shared.hitlRequestId,
      gateStepId: "review",
      gateSchema: shared.gateSchema,
    });
    expect(sharedRes.reworkTargets[0].eligibility).toEqual({
      eligible: true,
      reason: "ok",
      sourceNodeId: "plan",
      sourceSessionName: "planning",
    });
  });

  it("IT-EDGE-RWS-02 blocks context_exhausted sessions and keeps max_output_tokens eligible with hint", async () => {
    const exh = await seedFixture({ manifest: baseManifest() });
    await db.insert(schema.nodeAttempts).values({
      id: randomUUID(),
      runId: exh.runId,
      nodeId: "implement",
      nodeType: "ai_coding",
      attempt: 1,
      status: "Failed",
      errorCode: "ACP_PROTOCOL",
      errorReason: "context_exhausted",
      acpSessionId: "sess-exh",
    });
    const exhRes = await eligibilityMod.resolveReworkTargetsForHitl(db, {
      runId: exh.runId,
      hitlRequestId: exh.hitlRequestId,
      gateStepId: "review",
      gateSchema: exh.gateSchema,
    });
    expect(exhRes.reworkTargets[0].eligibility).toEqual({
      eligible: false,
      reason: "context_exhausted",
      sourceNodeId: "implement",
    });

    const mot = await seedFixture({ manifest: baseManifest() });
    await db.insert(schema.nodeAttempts).values({
      id: randomUUID(),
      runId: mot.runId,
      nodeId: "implement",
      nodeType: "ai_coding",
      attempt: 1,
      status: "Failed",
      errorCode: "ACP_PROTOCOL",
      errorReason: "max_output_tokens",
      acpSessionId: "sess-mot",
    });
    const motRes = await eligibilityMod.resolveReworkTargetsForHitl(db, {
      runId: mot.runId,
      hitlRequestId: mot.hitlRequestId,
      gateStepId: "review",
      gateSchema: mot.gateSchema,
    });
    expect(motRes.reworkTargets[0].eligibility).toEqual({
      eligible: true,
      reason: "ok",
      hint: "previous_turn_hit_output_token_limit",
      sourceNodeId: "implement",
    });
  });

  it("IT-EDGE-RWS-03 flags gemini adapter_unsupported and runner_incompatible on mismatched runner snapshots", async () => {
    const gem = await seedFixture({ manifest: baseManifest(), adapter: "gemini" });
    await db.insert(schema.nodeAttempts).values({
      id: randomUUID(),
      runId: gem.runId,
      nodeId: "implement",
      nodeType: "ai_coding",
      attempt: 1,
      status: "Succeeded",
      acpSessionId: "sess-gem",
    });
    const gemRes = await eligibilityMod.resolveReworkTargetsForHitl(db, {
      runId: gem.runId,
      hitlRequestId: gem.hitlRequestId,
      gateStepId: "review",
      gateSchema: gem.gateSchema,
    });
    expect(gemRes.reworkTargets[0].eligibility).toEqual({
      eligible: false,
      reason: "adapter_unsupported",
      sourceNodeId: "implement",
    });

    const mismatch = await seedFixture({ manifest: baseManifest(), adapter: "claude" });
    const otherRunnerId = randomUUID();
    const otherSessionId = randomUUID();
    await db
      .insert(schema.platformAcpRunners)
      .values(testPlatformRunnerRow(otherRunnerId, "codex"));
    await db.insert(schema.runSessions).values({
      id: otherSessionId,
      runId: mismatch.runId,
      sessionName: "other",
      runnerId: otherRunnerId,
      capabilityAgent: "codex",
      runnerSnapshot: {
        ...testRunnerSnapshot(otherRunnerId),
        adapter: "codex",
        capabilityAgent: "codex",
      },
      acpSessionId: "sess-codex",
    });
    await db.insert(schema.runSessionIncarnations).values({
      id: randomUUID(),
      runSessionId: otherSessionId,
      runId: mismatch.runId,
      executionHostId: sharedLocalHostId,
      hostSessionId: "hs-1",
      acpSessionId: "sess-codex",
      state: "exited",
      origin: "native",
    });
    await db.insert(schema.nodeAttempts).values({
      id: randomUUID(),
      runId: mismatch.runId,
      nodeId: "implement",
      nodeType: "ai_coding",
      attempt: 1,
      status: "Succeeded",
      acpSessionId: "sess-codex",
    });
    const misRes = await eligibilityMod.resolveReworkTargetsForHitl(db, {
      runId: mismatch.runId,
      hitlRequestId: mismatch.hitlRequestId,
      gateStepId: "review",
      gateSchema: mismatch.gateSchema,
    });
    expect(misRes.reworkTargets[0].eligibility).toEqual({
      eligible: false,
      reason: "runner_incompatible",
      sourceNodeId: "implement",
    });
  });

  it("IT-EDGE-RWS-05 rejects pending gitRecoveryClaim and missing host_owned verifiedAttemptCheckpoint with 409", async () => {
    const claimFx = await seedFixture({
      manifest: baseManifest(),
      hostOwned: true,
      withVerifiedCheckpointFor: "implement",
    });
    await db
      .update(schema.workspaces)
      .set({
        gitRecoveryClaim: {
          commandId: randomUUID(),
          attemptId: randomUUID(),
          recovery: { action: "gate_chat_rollback", claimId: claimFx.hitlRequestId },
        },
      })
      .where(eq(schema.workspaces.id, claimFx.workspaceId));

    const claimRes = await webPreviewRoute.POST(
      new NextRequest("http://localhost/api/preview", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          response: { decision: "rework", comments: "hi", workspacePolicy: "keep" },
        }),
      }),
      {
        params: Promise.resolve({
          runId: claimFx.runId,
          hitlRequestId: claimFx.hitlRequestId,
        }),
      },
    );
    expect(claimRes.status).toBe(409);

    const noCk = await seedFixture({
      manifest: baseManifest(),
      hostOwned: true,
    });
    const noCkRes = await webPreviewRoute.POST(
      new NextRequest("http://localhost/api/preview", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          response: {
            decision: "rework",
            comments: "rewind me",
            workspacePolicy: "rewind-to-node-checkpoint",
          },
        }),
      }),
      {
        params: Promise.resolve({
          runId: noCk.runId,
          hitlRequestId: noCk.hitlRequestId,
        }),
      },
    );
    expect(noCkRes.status).toBe(409);
    await expect(noCkRes.json()).resolves.toMatchObject({
      details: { reason: "workspace_checkpoint_unknown" },
    });
  });

  it("IT-RWS-03 exercises external HTTP review-feedback-preview and respond routes with reworkTargets, nullable sessionPolicy, 409 lock, and stale fingerprint reasons", async () => {
    const fx = await seedFixture({
      manifest: baseManifest({ reworkPolicy: "new_session" }),
      hostOwned: true,
      withVerifiedCheckpointFor: "implement",
    });
    await db
      .update(schema.hitlRequests)
      .set({ dirtyResolution: "proceed" })
      .where(eq(schema.hitlRequests.id, fx.hitlRequestId));
    const issued = await issueToken(
      {
        projectId: null as unknown as string,
        name: "Ext Review Rework Token",
        tokenKind: "user",
        ownerUserId: reviewerId,
        scopes: ["hitl:respond:human"],
      },
      db,
    );
    const authHeader = {
      authorization: `Bearer ${issued.secret}`,
      "content-type": "application/json",
    };

    // 1. External preview returns reworkTargets + confirmationFingerprint.
    const extPrevRes = await extPreviewRoute.POST(
      new NextRequest("http://localhost/api/v1/ext/preview", {
        method: "POST",
        headers: authHeader,
        body: JSON.stringify({
          response: {
            decision: "rework",
            comments: "External rework comment",
            workspacePolicy: "rewind-to-node-checkpoint",
          },
        }),
      }),
      {
        params: Promise.resolve({
          runId: fx.runId,
          hitlRequestId: fx.hitlRequestId,
        }),
      },
    );
    expect(extPrevRes.status).toBe(200);
    const prevBody = await extPrevRes.json();
    expect(prevBody.confirmationFingerprint).toMatch(/^[a-f0-9]{64}$/);
    expect(prevBody.reworkTargets).toHaveLength(1);
    expect(prevBody.reworkTargets[0]).toMatchObject({
      targetNodeId: "implement",
      resolvedSessionPolicy: "new_session",
      sessionLocked: true,
    });

    // 2. Requesting resume when locked -> 409 session_policy_locked.
    const lockedRes = await extRespondRoute.POST(
      new NextRequest("http://localhost/api/v1/ext/respond", {
        method: "POST",
        headers: authHeader,
        body: JSON.stringify({
          response: {
            decision: "rework",
            comments: "External rework comment",
            workspacePolicy: "rewind-to-node-checkpoint",
            sessionPolicy: "resume",
            confirmationFingerprint: prevBody.confirmationFingerprint,
          },
          reviewSourceFingerprint: prevBody.reviewSourceFingerprint,
          reviewFeedbackFingerprint: prevBody.reviewFeedbackFingerprint,
        }),
      }),
      {
        params: Promise.resolve({
          runId: fx.runId,
          hitlRequestId: fx.hitlRequestId,
        }),
      },
    );
    expect(lockedRes.status).toBe(409);
    await expect(lockedRes.json()).resolves.toMatchObject({
      details: { reason: "session_policy_locked" },
    });

    // 3. Stale reviewSourceFingerprint -> 409 with explicit stale_review_preview_fingerprint reason.
    const staleSrcRes = await extRespondRoute.POST(
      new NextRequest("http://localhost/api/v1/ext/respond", {
        method: "POST",
        headers: authHeader,
        body: JSON.stringify({
          response: {
            decision: "rework",
            comments: "External rework comment",
            workspacePolicy: "rewind-to-node-checkpoint",
            confirmationFingerprint: prevBody.confirmationFingerprint,
          },
          reviewSourceFingerprint: `sha256:${"0".repeat(64)}`,
          reviewFeedbackFingerprint: prevBody.reviewFeedbackFingerprint,
        }),
      }),
      {
        params: Promise.resolve({
          runId: fx.runId,
          hitlRequestId: fx.hitlRequestId,
        }),
      },
    );
    expect(staleSrcRes.status).toBe(409);
    await expect(staleSrcRes.json()).resolves.toMatchObject({
      details: { reason: "stale_review_preview_fingerprint" },
    });

    // 4. Valid respond omitting sessionPolicy returns 200 with sessionPolicy: null & workspacePolicy.
    const okRes = await extRespondRoute.POST(
      new NextRequest("http://localhost/api/v1/ext/respond", {
        method: "POST",
        headers: authHeader,
        body: JSON.stringify({
          response: {
            decision: "rework",
            comments: "External rework comment",
            workspacePolicy: "rewind-to-node-checkpoint",
            confirmationFingerprint: prevBody.confirmationFingerprint,
          },
          reviewSourceFingerprint: prevBody.reviewSourceFingerprint,
          reviewFeedbackFingerprint: prevBody.reviewFeedbackFingerprint,
        }),
      }),
      {
        params: Promise.resolve({
          runId: fx.runId,
          hitlRequestId: fx.hitlRequestId,
        }),
      },
    );
    expect(okRes.status).toBe(200);
    await expect(okRes.json()).resolves.toMatchObject({
      ok: true,
      sessionPolicy: null,
      workspacePolicy: "rewind-to-node-checkpoint",
    });
  });

  it("IT-RWS-07 validates readTranscriptPage attemptId ownership and rejects scope=run combined with attemptId", async () => {
    const { readTranscriptPage } = await import("@/lib/runs/transcript-page");
    const fxA = await seedFixture({ manifest: baseManifest() });
    const fxB = await seedFixture({ manifest: baseManifest() });
    const attemptAId = randomUUID();
    const attemptBId = randomUUID();

    await db.insert(schema.nodeAttempts).values([
      {
        id: attemptAId,
        runId: fxA.runId,
        nodeId: "implement",
        nodeType: "ai_coding",
        attempt: 1,
        status: "Succeeded",
        outputRepair: {
          schemaVersion: 1,
          status: "repaired",
          maxTurns: 2,
          usedTurns: 1,
          originalFailure: {
            recordedAt: "2026-12-20T10:00:00.000Z",
            errorCode: "OUTPUT_VALIDATION",
            summary: "Missing required field summary",
            deficiencies: [
              {
                code: "structured_field_missing",
                recoverable: true,
                summary: "Field summary is required",
                fieldPath: "summary",
              },
            ],
          },
          rounds: [
            {
              round: 1,
              promptOrdinal: 1,
              authorizedAt: "2026-12-20T10:00:05.000Z",
              completedAt: "2026-12-20T10:00:15.000Z",
              sessionMode: "live_reuse",
              workspacePreserved: true,
              deficiencies: [
                {
                  code: "structured_field_missing",
                  recoverable: true,
                  summary: "Field summary is required",
                  fieldPath: "summary",
                },
              ],
              outcome: "repaired",
            },
          ],
          disposition: "repaired",
        },
      },
      {
        id: attemptBId,
        runId: fxB.runId,
        nodeId: "implement",
        nodeType: "ai_coding",
        attempt: 1,
        status: "Succeeded",
      },
    ]);
    await db.insert(schema.runMessages).values([
      {
        id: randomUUID(),
        runId: fxA.runId,
        nodeAttemptId: attemptAId,
        role: "user",
        content: "Initial prompt",
        sequence: 1,
        supervisorEventId: "1",
        promptDispatchKey: `dispatch:flow_node_attempt:node:${attemptAId}:0`,
      },
      {
        id: randomUUID(),
        runId: fxA.runId,
        nodeAttemptId: attemptAId,
        role: "user",
        content: "Corrective repair prompt",
        sequence: 2,
        supervisorEventId: "2",
        promptDispatchKey: `dispatch:flow_node_attempt:node:${attemptAId}:1`,
      },
    ]);

    // Valid attemptId belonging to fxA resolves that attempt cleanly and attaches
    // outputRepairTurn only on corrective prompts (ordinal >= 1).
    const page = await readTranscriptPage(reviewerId, fxA.runId, {
      attemptId: attemptAId,
    });
    expect(page.attemptId).toBe(attemptAId);
    const turn0Msg = page.messages.find((m) => m.content === "Initial prompt");
    const repairMsg = page.messages.find(
      (m) => m.content === "Corrective repair prompt",
    );
    expect(turn0Msg?.outputRepairTurn).toBeUndefined();
    expect(repairMsg?.outputRepairTurn).toEqual({
      round: 1,
      maxTurns: 2,
      sessionMode: "live_reuse",
    });

    // Foreign-run attemptId is rejected with invalid_attempt.
    await expect(
      readTranscriptPage(reviewerId, fxA.runId, { attemptId: attemptBId }),
    ).rejects.toMatchObject({
      details: { reason: "invalid_attempt" },
    });

    // Combining scope=run with attemptId is rejected with invalid_transcript_scope.
    await expect(
      readTranscriptPage(reviewerId, fxA.runId, {
        scope: "run",
        attemptId: attemptAId,
      }),
    ).rejects.toMatchObject({
      details: { reason: "invalid_transcript_scope" },
    });
  });
});
