import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

import { and, desc, eq } from "drizzle-orm";
import { type NodePgDatabase } from "drizzle-orm/node-postgres";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import {
  testPlatformRunnerRow,
  testRunnerSnapshot,
} from "@/lib/__tests__/runner-fixtures";
import * as fullSchema from "@/lib/db/schema";
import { compileManifest } from "@/lib/flows/graph/compile";
import { validateReviewDecision } from "@/lib/flows/hitl-validate";
import { applyFreshAttemptContextFilter, reduceLedger } from "@/lib/flows/context";
import * as worktree from "@/lib/worktree";
import { seedMember } from "@/test-support/durable-workers-seed";
import { fakeGraphHosts } from "@/test-support/fake-execution-host";
import {
  startMainPostgresTestDb,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";

const schema = fullSchema as unknown as Record<string, any>;
const execFileAsync = promisify(execFile);

const agentCalls: Array<{
  stepId: string;
  prompt: string;
  resumeSessionId: string | undefined;
  context: Record<string, any> | undefined;
}> = [];
let agentScript: Array<{
  acpSessionId?: string;
  stdout?: string;
  writeFile?: string;
  onCall?: () => Promise<void> | void;
}> = [];

vi.mock("@/lib/flows/runner-agent", async (orig) => ({
  ...(await orig<typeof import("@/lib/flows/runner-agent")>()),
  runAgentStep: vi.fn(
    async (
      step: { id: string; prompt?: string },
      ctx: { resumeSessionId?: string; worktreePath?: string; context?: Record<string, any> },
    ) => {
      const next = agentScript.shift() ?? {};

      agentCalls.push({
        stepId: step.id,
        prompt: step.prompt ?? "",
        resumeSessionId: ctx.resumeSessionId,
        context: ctx.context,
      });
      if (next.writeFile && ctx.worktreePath) {
        await writeFile(join(ctx.worktreePath, next.writeFile), "dirty\n");
      }
      await next.onCall?.();

      return {
        ok: true,
        stdout: next.stdout ?? "done",
        vars: {},
        durationMs: 1,
        needsInput: false,
        acpSessionId: next.acpSessionId,
      };
    },
  ),
}));

let testDatabase: StartedPostgresTestDb;
let db: NodePgDatabase;
let reviewerId: string;
let runtimeRoot: string;
const createdPaths: string[] = [];

vi.mock("@/lib/db/client", () => ({ getDb: () => db }));
vi.mock("@/lib/runtime-root", () => ({ runtimeRoot: () => runtimeRoot }));
vi.mock("next-auth", () => ({ default: vi.fn(() => ({ auth: vi.fn(), handlers: {} })) }));
vi.mock("@/lib/auth", () => ({ auth: vi.fn(async () => null) }));
vi.mock("@/lib/authz", () => ({
  requireProjectActionForUser: vi.fn(async () => {}),
  requireProjectAction: vi.fn(async () => {}),
  requireActiveSession: vi.fn(async () => ({ id: reviewerId })),
  lockProjectWriteGrant: vi.fn(async () => true),
  projectRolesForActions: () => ["member", "maintainer", "owner"],
}));
vi.mock("@/lib/flows/runner", () => ({ runFlow: vi.fn(async () => {}) }));

let respondToHitl: typeof import("@/lib/services/hitl").respondToHitl;
let buildReviewFeedbackPreview: typeof import("@/lib/review-comments/feedback-packet").buildReviewFeedbackPreview;
let runGraph: typeof import("@/lib/flows/graph/runner-graph").runGraph;

async function git(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", ["-C", cwd, ...args], {
    maxBuffer: 16 * 1024 * 1024,
  });

  return stdout.trim();
}

beforeAll(async () => {
  testDatabase = await startMainPostgresTestDb({
    databaseName: "maister_test_hitl_rework_session",
  });
  db = testDatabase.db;
  reviewerId = await seedMember(db);
  runtimeRoot = await mkdtemp(join(tmpdir(), "maister-hrs-rt-"));
  createdPaths.push(runtimeRoot);
  ({ respondToHitl } = await import("@/lib/services/hitl"));
  ({ buildReviewFeedbackPreview } = await import(
    "@/lib/review-comments/feedback-packet"
  ));
  ({ runGraph } = await import("@/lib/flows/graph/runner-graph"));
}, 180_000);

afterAll(async () => {
  await testDatabase?.stop();
  for (const p of createdPaths.splice(0)) {
    await rm(p, { recursive: true, force: true });
  }
});

beforeEach(() => {
  agentCalls.splice(0);
  agentScript = [];
});

async function seedGraphAndHitl(opts: {
  engineMin?: string;
  reworkPolicy?: "resume" | "new_session";
  allowOverride?: boolean;
  workspacePolicies?: string[];
  withPlanNode?: boolean;
  withPriorImplement?: boolean;
  runStatus?: string;
}) {
  const projectId = randomUUID();
  const executorId = randomUUID();
  const flowId = randomUUID();
  const flowRevisionId = randomUUID();
  const taskId = randomUUID();
  const runId = randomUUID();
  const hitlRequestId = randomUUID();
  const projectSlug = `hrs-${projectId.slice(0, 8)}`;
  const repo = await mkdtemp(join(tmpdir(), "hrs-repo-"));
  const wtRoot = await mkdtemp(join(tmpdir(), "hrs-wt-"));

  createdPaths.push(repo, wtRoot);
  const worktree = join(wtRoot, runId);
  const branch = `maister/${runId.slice(0, 8)}`;
  await git(repo, "init", "-q", "-b", "main");
  await git(repo, "config", "user.email", "t@t.local");
  await git(repo, "config", "user.name", "T");
  await git(repo, "config", "commit.gpgsign", "false");
  await writeFile(join(repo, "base.txt"), "base\n");
  await git(repo, "add", "-A");
  await git(repo, "commit", "-q", "-m", "base");
  const baseCommit = await git(repo, "rev-parse", "HEAD");
  await git(repo, "worktree", "add", "-q", "-b", branch, worktree, "HEAD");

  const workspacePolicies = opts.workspacePolicies ?? [
    "keep",
    "rewind-to-node-checkpoint",
    "fresh-attempt",
  ];
  const manifest = {
    schemaVersion: 1,
    name: "HRS",
    compat: { engine_min: opts.engineMin ?? "3.18.0" },
    nodes: [
      ...(opts.withPlanNode
        ? [
            {
              id: "plan",
              type: "ai_coding",
              action: { prompt: "plan" },
              transitions: { success: "implement" },
            },
          ]
        : []),
      {
        id: "implement",
        type: "ai_coding",
        action: {
          prompt: opts.withPlanNode
            ? "plan={{ steps.plan.output }} comments={{ review_comments }}"
            : "comments={{ review_comments }}",
        },
        transitions: { success: "review" },
      },
      {
        id: "review",
        type: "human",
        finish: {
          human: { decisions: ["approve", "rework"], commentsVar: "review_comments" },
        },
        rework: {
          allowedTargets: ["implement"],
          workspacePolicies,
          maxLoops: 3,
          commentsVar: "review_comments",
          ...(opts.reworkPolicy ? { session_policy: opts.reworkPolicy } : {}),
          ...(opts.allowOverride ? { allow_session_override: true } : {}),
        },
        transitions: { approve: "done", rework: "implement" },
      },
    ],
  };

  await db.insert(schema.projects).values({
    id: projectId,
    taskKey: `H${projectId.slice(0, 7)}`.toUpperCase(),
    slug: projectSlug,
    name: "HRS",
    repoPath: repo,
    maisterYamlPath: join(repo, "maister.yaml"),
  });
  await db.insert(schema.projectMembers).values({
    userId: reviewerId,
    projectId,
    role: "member",
  });
  await db
    .insert(schema.platformAcpRunners)
    .values(testPlatformRunnerRow(executorId, "claude"));
  await db.insert(schema.flowRevisions).values({
    id: flowRevisionId,
    flowRefId: "hrs",
    source: "github.com/x/y",
    versionLabel: "1.0.0",
    resolvedRevision: flowRevisionId,
    manifestDigest: "a".repeat(64),
    manifest,
    schemaVersion: 1,
    installedPath: repo,
    engineMin: opts.engineMin ?? "3.18.0",
  });
  await db.insert(schema.flows).values({
    id: flowId,
    projectId,
    flowRefId: "hrs",
    source: "github.com/x/y",
    version: "1.0.0",
    installedPath: repo,
    manifest,
    schemaVersion: 1,
  });
  await db.insert(schema.tasks).values({
    id: taskId,
    number: Number.parseInt(randomUUID().slice(0, 6), 16),
    projectId,
    title: "t",
    prompt: "p",
    flowId,
  });
  await db.insert(schema.runs).values({
    id: runId,
    taskId,
    projectId,
    flowId,
    flowRevisionId,
    flowVersion: "1.0.0",
    status: opts.runStatus ?? "NeedsInput",
    runKind: "flow",
    currentStepId: opts.runStatus === "Running" ? null : "review",
    createdByUserId: reviewerId,
  });
  await db.insert(schema.runSessions).values({
    id: randomUUID(),
    runId,
    sessionName: "default",
    runnerId: executorId,
    capabilityAgent: "claude",
    runnerSnapshot: testRunnerSnapshot(executorId),
  });
  await db.insert(schema.workspaces).values({
    id: randomUUID(),
    runId,
    projectId,
    branch,
    worktreePath: worktree,
    parentRepoPath: repo,
    baseBranch: "main",
    baseCommit,
  });

  if (opts.withPriorImplement) {
    await db.insert(schema.nodeAttempts).values({
      id: randomUUID(),
      runId,
      nodeId: "implement",
      nodeType: "ai_coding",
      attempt: 1,
      status: "Succeeded",
      acpSessionId: "sess-prior-impl",
      stdout: "prior-impl-output",
      checkpointRef: baseCommit,
    });
  }

  const gateSchema = {
    review: true,
    allowedDecisions: ["approve", "rework"],
    transitions: { approve: "done", rework: "implement" },
    reworkTargets: ["implement"],
    workspacePolicies,
    commentsVar: "review_comments",
    maxLoops: 3,
    gateAttempt: 1,
  };
  if (opts.runStatus !== "Running") {
    await db.insert(schema.hitlRequests).values({
      id: hitlRequestId,
      runId,
      stepId: "review",
      kind: "human",
      prompt: "Review",
      schema: gateSchema,
    });
    await mkdir(join(runtimeRoot, ".maister", projectSlug, "runs", runId), {
      recursive: true,
    });
  }

  const loaded = {
    run: {
      id: runId,
      projectId,
      status: opts.runStatus ?? "NeedsInput",
      currentStepId: null,
      acpSessionId: null,
      flowId,
      flowRevisionId,
      taskId,
      runKind: "flow",
    },
    task: { id: taskId, title: "t", prompt: "p", attemptNumber: 1 },
    flow: { id: flowId },
    executor: {
      id: executorId,
      executorRefId: executorId,
      agent: "claude",
      model: "m",
      env: null,
      router: null,
    },
    manifest,
    runner: testRunnerSnapshot(executorId),
    sessions: new Map([
      [
        "default",
        {
          sessionName: "default",
          runner: testRunnerSnapshot(executorId),
          acpSessionId: null,
          hostSessionId: null,
          capabilityAgent: "claude",
          runnerResolutionTier: "platformDefault",
        },
      ],
    ]),
    workspace: {
      branch,
      worktreePath: worktree,
      parentRepoPath: repo,
      baseBranch: "main",
      baseCommit,
      ownershipKind: "legacy_worktree",
    },
    projectSlug,
    flowInstallPath: repo,
  };

  return { runId, hitlRequestId, projectId, projectSlug, worktree, manifest, loaded, baseCommit };
}

describe("Phase 5 T23 — HITL sessionPolicy & fresh-attempt rework", () => {
  it("IT-RWS-03 persists sessionPolicy via respondToHitl, echoes policy fields, strips confirmationFingerprint, and forwards via MCP", async () => {
    const fx = await seedGraphAndHitl({ withPriorImplement: true });
    const responsePayload = {
      decision: "rework",
      comments: "Start clean please",
      workspacePolicy: "rewind-to-node-checkpoint",
      sessionPolicy: "new_session",
    };
    const preview = await buildReviewFeedbackPreview({
      db,
      runId: fx.runId,
      hitlRequestId: fx.hitlRequestId,
      response: responsePayload,
    });
    expect(preview.confirmationFingerprint).toMatch(/^[a-f0-9]{64}$/);

    const res = await respondToHitl(
      {
        runId: fx.runId,
        hitlRequestId: fx.hitlRequestId,
        body: {
          response: {
            ...responsePayload,
            confirmationFingerprint: preview.confirmationFingerprint,
          },
          reviewSourceFingerprint: preview.reviewSource.fingerprint,
          reviewFeedbackFingerprint: preview.feedback.fingerprint,
        },
      },
      { kind: "user", userId: reviewerId, label: "Reviewer" },
      { db },
    );
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toMatchObject({
      ok: true,
      sessionPolicy: "new_session",
      workspacePolicy: "rewind-to-node-checkpoint",
    });

    const [row] = await db
      .select({
        sessionPolicy: schema.hitlRequests.sessionPolicy,
        workspacePolicy: schema.hitlRequests.workspacePolicy,
        response: schema.hitlRequests.response,
      })
      .from(schema.hitlRequests)
      .where(eq(schema.hitlRequests.id, fx.hitlRequestId));
    expect(row.sessionPolicy).toBe("new_session");
    expect(row.workspacePolicy).toBe("rewind-to-node-checkpoint");
    expect((row.response as Record<string, unknown>).confirmationFingerprint).toBeUndefined();
  });

  it("IT-RWS-04 executes fresh-attempt by filtering target prior attempts from reduceLedger, staling prior current artifacts, and forcing new_session", async () => {
    // Pure reduceLedger isolation check
    const filtered = applyFreshAttemptContextFilter(
      [
        { nodeId: "plan", attempt: 1, stdout: "PLAN", vars: {}, exitCode: 0 } as any,
        { nodeId: "implement", attempt: 1, stdout: "OLD_IMPL", vars: { a: 1 }, exitCode: 0 } as any,
      ],
      "implement",
    );
    const reduced = reduceLedger(filtered, 1024);
    expect(reduced.plan?.output).toBe("PLAN");
    expect(reduced.implement).toBeUndefined();

    const fx = await seedGraphAndHitl({
      runStatus: "Running",
      withPlanNode: true,
      workspacePolicies: ["keep", "fresh-attempt"],
    });
    const { hosts } = await fakeGraphHosts(db, fx.runId);

    agentScript = [
      { acpSessionId: "sess-plan-1", stdout: "PLAN-OUT" },
      { acpSessionId: "sess-impl-1", stdout: "IMPL-OLD" },
    ];
    await runGraph(fx.loaded as any, { db, runtimeRoot, executionHosts: hosts });

    const [implAttempt] = await db
      .select()
      .from(schema.nodeAttempts)
      .where(
        and(
          eq(schema.nodeAttempts.runId, fx.runId),
          eq(schema.nodeAttempts.nodeId, "implement"),
        ),
      );
    const reportId = randomUUID();
    await db.insert(schema.artifactInstances).values({
      id: reportId,
      runId: fx.runId,
      nodeId: "implement",
      nodeAttemptId: implAttempt.id,
      artifactDefId: "report",
      kind: "generic_file",
      producer: "runner",
      locator: "run:report",
      uri: "file:///tmp/report.md",
      validity: "current",
      visibility: "internal",
      retention: "run",
    });

    const inputPath = join(
      runtimeRoot,
      ".maister",
      fx.projectSlug,
      "runs",
      fx.runId,
      "input-review.json",
    );
    await writeFile(
      inputPath,
      JSON.stringify({
        decision: "rework",
        comments: "Redo completely",
        workspacePolicy: "fresh-attempt",
        sessionPolicy: "resume", // Must still be forced to new_session by fresh-attempt!
      }),
    );
    await db
      .update(schema.hitlRequests)
      .set({ sessionPolicy: "new_session" })
      .where(eq(schema.hitlRequests.runId, fx.runId));

    agentScript = [{ acpSessionId: "sess-impl-2", stdout: "IMPL-NEW" }];
    await runGraph(
      { ...fx.loaded, run: { ...fx.loaded.run, status: "NeedsInput", currentStepId: "review" } } as any,
      { db, runtimeRoot, executionHosts: hosts },
    );

    const implCalls = agentCalls.filter((c) => c.stepId === "implement");
    expect(implCalls).toHaveLength(2);
    expect(implCalls[1].resumeSessionId).toBeUndefined();
    expect(implCalls[1].context?.steps?.plan?.output).toBe("PLAN-OUT");
    expect(implCalls[1].context?.steps?.implement).toBeUndefined();
    expect(implCalls[1].context?.review_comments).toBe("Redo completely");

    const artifacts = await db
      .select({ validity: schema.artifactInstances.validity })
      .from(schema.artifactInstances)
      .where(eq(schema.artifactInstances.id, reportId));
    expect(artifacts[0].validity).toBe("stale");
  });

  it("IT-RWS-05 applies rewind session default 3.18.0 vs legacy <3.18.0 and downgrades to new_session with sessionFallback when eligibility is lost at runtime", async () => {
    const legacyRespond = await seedGraphAndHitl({
      engineMin: "1.4.0",
      withPriorImplement: true,
      workspacePolicies: ["rewind-to-node-checkpoint"],
    });
    const legacyPreview = await buildReviewFeedbackPreview({
      db,
      runId: legacyRespond.runId,
      hitlRequestId: legacyRespond.hitlRequestId,
      response: {
        decision: "rework",
        comments: "fix",
        workspacePolicy: "rewind-to-node-checkpoint",
      },
    });
    const legacyRes = await respondToHitl(
      {
        runId: legacyRespond.runId,
        hitlRequestId: legacyRespond.hitlRequestId,
        body: {
          response: {
            decision: "rework",
            comments: "fix",
            workspacePolicy: "rewind-to-node-checkpoint",
            confirmationFingerprint: legacyPreview.confirmationFingerprint,
          },
          reviewSourceFingerprint: legacyPreview.reviewSource.fingerprint,
          reviewFeedbackFingerprint: legacyPreview.feedback.fingerprint,
        },
      },
      { kind: "user", userId: reviewerId, label: "Reviewer" },
      { db },
    );
    expect(legacyRes.status).toBe(200);
    await expect(legacyRes.json()).resolves.toMatchObject({
      ok: true,
      sessionPolicy: null,
      workspacePolicy: "rewind-to-node-checkpoint",
    });

    const legacy = await seedGraphAndHitl({
      runStatus: "Running",
      engineMin: "1.4.0",
      workspacePolicies: ["rewind-to-node-checkpoint"],
    });
    const { hosts: legacyHosts } = await fakeGraphHosts(db, legacy.runId);
    agentScript = [{ acpSessionId: "sess-leg-1" }];
    await runGraph(legacy.loaded as any, { db, runtimeRoot, executionHosts: legacyHosts });
    await writeFile(
      join(runtimeRoot, ".maister", legacy.projectSlug, "runs", legacy.runId, "input-review.json"),
      JSON.stringify({ decision: "rework", comments: "fix", workspacePolicy: "rewind-to-node-checkpoint" }),
    );
    agentScript = [{ acpSessionId: "sess-leg-1" }];
    await runGraph(
      { ...legacy.loaded, run: { ...legacy.loaded.run, status: "NeedsInput", currentStepId: "review" } } as any,
      { db, runtimeRoot, executionHosts: legacyHosts },
    );
    expect(agentCalls.at(-1)?.resumeSessionId).toBe("sess-leg-1");

    agentCalls.splice(0);
    const modern = await seedGraphAndHitl({
      runStatus: "Running",
      engineMin: "3.18.0",
      workspacePolicies: ["rewind-to-node-checkpoint"],
    });
    const { hosts: modernHosts } = await fakeGraphHosts(db, modern.runId);
    agentScript = [{ acpSessionId: "sess-mod-1" }];
    await runGraph(modern.loaded as any, { db, runtimeRoot, executionHosts: modernHosts });
    await writeFile(
      join(runtimeRoot, ".maister", modern.projectSlug, "runs", modern.runId, "input-review.json"),
      JSON.stringify({ decision: "rework", comments: "fix", workspacePolicy: "rewind-to-node-checkpoint" }),
    );
    agentScript = [{ acpSessionId: "sess-mod-2" }];
    await runGraph(
      { ...modern.loaded, run: { ...modern.loaded.run, status: "NeedsInput", currentStepId: "review" } } as any,
      { db, runtimeRoot, executionHosts: modernHosts },
    );
    expect(agentCalls.at(-1)?.resumeSessionId).toBeUndefined();

    // Runtime downgrade: persisted resume, session marked context_exhausted before re-entry.
    agentCalls.splice(0);
    const downgrade = await seedGraphAndHitl({
      runStatus: "Running",
      engineMin: "3.18.0",
      workspacePolicies: ["keep"],
    });
    const { hosts: downgradeHosts } = await fakeGraphHosts(db, downgrade.runId);
    agentScript = [{ acpSessionId: "sess-dg-1" }];
    await runGraph(downgrade.loaded as any, { db, runtimeRoot, executionHosts: downgradeHosts });
    await db
      .update(schema.nodeAttempts)
      .set({ status: "Failed", errorCode: "ACP_PROTOCOL", errorReason: "context_exhausted" })
      .where(
        and(
          eq(schema.nodeAttempts.runId, downgrade.runId),
          eq(schema.nodeAttempts.nodeId, "implement"),
        ),
      );
    await writeFile(
      join(runtimeRoot, ".maister", downgrade.projectSlug, "runs", downgrade.runId, "input-review.json"),
      JSON.stringify({ decision: "rework", comments: "fix", workspacePolicy: "keep", sessionPolicy: "resume" }),
    );
    await db
      .update(schema.hitlRequests)
      .set({ sessionPolicy: "resume" })
      .where(eq(schema.hitlRequests.runId, downgrade.runId));
    agentScript = [{ acpSessionId: "sess-dg-2" }];
    await runGraph(
      { ...downgrade.loaded, run: { ...downgrade.loaded.run, status: "NeedsInput", currentStepId: "review" } } as any,
      { db, runtimeRoot, executionHosts: downgradeHosts },
    );
    expect(agentCalls.at(-1)?.resumeSessionId).toBeUndefined();
    const [latestImpl] = await db
      .select({ sessionFallback: schema.nodeAttempts.sessionFallback })
      .from(schema.nodeAttempts)
      .where(
        and(
          eq(schema.nodeAttempts.runId, downgrade.runId),
          eq(schema.nodeAttempts.nodeId, "implement"),
        ),
      )
      .orderBy(desc(schema.nodeAttempts.attempt))
      .limit(1);
    expect(latestImpl.sessionFallback).toBe(true);
  });

  it("IT-EDGE-RWS-04 evaluates same-payload idempotency before fingerprint checks and rejects stale fingerprint, locked policy, and changed replay with 409", async () => {
    const fx = await seedGraphAndHitl({
      withPriorImplement: true,
      reworkPolicy: "new_session",
    });
    const baseResponse = {
      decision: "rework",
      comments: "Locked check",
      workspacePolicy: "rewind-to-node-checkpoint",
    };
    const preview = await buildReviewFeedbackPreview({
      db,
      runId: fx.runId,
      hitlRequestId: fx.hitlRequestId,
      response: baseResponse,
    });

    // Locked sessionPolicy -> 409 session_policy_locked
    await expect(
      respondToHitl(
        {
          runId: fx.runId,
          hitlRequestId: fx.hitlRequestId,
          body: {
            response: {
              ...baseResponse,
              sessionPolicy: "resume",
              confirmationFingerprint: preview.confirmationFingerprint,
            },
            reviewSourceFingerprint: preview.reviewSource.fingerprint,
            reviewFeedbackFingerprint: preview.feedback.fingerprint,
          },
        },
        { kind: "user", userId: reviewerId, label: "Reviewer" },
        { db },
      ),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      details: { reason: "session_policy_locked" },
    });

    // Stale confirmationFingerprint on destructive workspacePolicy -> 409 CONFLICT
    // (stale_review_preview_fingerprint) before inspecting workspace dirtiness.
    await writeFile(join(fx.worktree, "dirty.txt"), "uncommitted\n");
    const dirtyPreview = await buildReviewFeedbackPreview({
      db,
      runId: fx.runId,
      hitlRequestId: fx.hitlRequestId,
      response: baseResponse,
    });
    const dirtinessSpy = vi.spyOn(worktree, "statusPorcelain");

    try {
      await expect(
        respondToHitl(
          {
            runId: fx.runId,
            hitlRequestId: fx.hitlRequestId,
            body: {
              response: {
                ...baseResponse,
                sessionPolicy: "new_session",
                confirmationFingerprint: "0".repeat(64),
              },
              reviewSourceFingerprint: dirtyPreview.reviewSource.fingerprint,
              reviewFeedbackFingerprint: dirtyPreview.feedback.fingerprint,
            },
          },
          { kind: "user", userId: reviewerId, label: "Reviewer" },
          { db },
        ),
      ).rejects.toMatchObject({
        code: "CONFLICT",
        details: { reason: "stale_review_preview_fingerprint" },
      });
      expect(dirtinessSpy).not.toHaveBeenCalled();
    } finally {
      dirtinessSpy.mockRestore();
    }

    // Valid first submit succeeds using the refreshed preview.
    const freshPreview = dirtyPreview;
    const validResponse = {
      ...baseResponse,
      sessionPolicy: "new_session",
      confirmationFingerprint: freshPreview.confirmationFingerprint,
    };
    const ok1 = await respondToHitl(
      {
        runId: fx.runId,
        hitlRequestId: fx.hitlRequestId,
        body: {
          response: validResponse,
          reviewSourceFingerprint: freshPreview.reviewSource.fingerprint,
          reviewFeedbackFingerprint: freshPreview.feedback.fingerprint,
        },
      },
      { kind: "user", userId: reviewerId, label: "Reviewer" },
      { db },
    );
    expect(ok1.status).toBe(200);

    const [afterFirst] = await db
      .select({
        respondedAt: schema.hitlRequests.respondedAt,
        response: schema.hitlRequests.response,
      })
      .from(schema.hitlRequests)
      .where(eq(schema.hitlRequests.id, fx.hitlRequestId));
    const attemptsBeforeReplay = await db
      .select({ id: schema.nodeAttempts.id })
      .from(schema.nodeAttempts)
      .where(eq(schema.nodeAttempts.runId, fx.runId));

    // Induce preview drift in BOTH the workspace and open review threads after authorization.
    await writeFile(join(fx.worktree, "post-auth-drift.txt"), "drifted\n");
    await db.insert(schema.reviewComments).values({
      id: randomUUID(),
      runId: fx.runId,
      hitlRequestId: fx.hitlRequestId,
      nodeId: "review",
      gateAttempt: 1,
      authorUserId: reviewerId,
      authorLabel: "Reviewer",
      filePath: "base.txt",
      side: "new",
      line: 1,
      lineContent: "base",
      body: "Post-authorization comment causing feedback drift",
      status: "open",
    });
    const driftedPreview = await buildReviewFeedbackPreview({
      db,
      runId: fx.runId,
      hitlRequestId: fx.hitlRequestId,
      response: baseResponse,
    });
    expect(driftedPreview.reviewSource.fingerprint).not.toBe(
      freshPreview.reviewSource.fingerprint,
    );
    expect(driftedPreview.feedback.fingerprint).not.toBe(
      freshPreview.feedback.fingerprint,
    );
    expect(driftedPreview.confirmationFingerprint).not.toBe(
      freshPreview.confirmationFingerprint,
    );

    // Same-payload replay WITH the original (now-stale) fingerprints returns 200 without a new effect.
    const okWithStaleFingerprints = await respondToHitl(
      {
        runId: fx.runId,
        hitlRequestId: fx.hitlRequestId,
        body: {
          response: validResponse,
          reviewSourceFingerprint: freshPreview.reviewSource.fingerprint,
          reviewFeedbackFingerprint: freshPreview.feedback.fingerprint,
        },
      },
      { kind: "user", userId: reviewerId, label: "Reviewer" },
      { db },
    );
    expect(okWithStaleFingerprints.status).toBe(200);

    // Same-payload replay WITHOUT preview fingerprints also returns 200 OK (checked before fingerprints)
    const ok2 = await respondToHitl(
      {
        runId: fx.runId,
        hitlRequestId: fx.hitlRequestId,
        body: {
          response: { ...baseResponse, sessionPolicy: "new_session" },
        },
      },
      { kind: "user", userId: reviewerId, label: "Reviewer" },
      { db },
    );
    expect(ok2.status).toBe(200);

    const [afterReplays] = await db
      .select({
        respondedAt: schema.hitlRequests.respondedAt,
        response: schema.hitlRequests.response,
      })
      .from(schema.hitlRequests)
      .where(eq(schema.hitlRequests.id, fx.hitlRequestId));
    expect(afterReplays).toEqual(afterFirst);
    const attemptsAfterReplay = await db
      .select({ id: schema.nodeAttempts.id })
      .from(schema.nodeAttempts)
      .where(eq(schema.nodeAttempts.runId, fx.runId));
    expect(attemptsAfterReplay).toEqual(attemptsBeforeReplay);

    // Changed payload on already-delivered HITL returns 409 CONFLICT
    await expect(
      respondToHitl(
        {
          runId: fx.runId,
          hitlRequestId: fx.hitlRequestId,
          body: {
            response: { ...baseResponse, comments: "Different comment", sessionPolicy: "new_session" },
          },
        },
        { kind: "user", userId: reviewerId, label: "Reviewer" },
        { db },
      ),
    ).rejects.toMatchObject({ code: "CONFLICT" });
  });

  it("IT-EDGE-RWS-06 rejects undeclared fresh-attempt and flags {{ steps.<target>.* }} on fresh-attempt targets at compile time", () => {
    const res = validateReviewDecision(
      { decision: "rework", workspacePolicy: "fresh-attempt" },
      {
        review: true,
        allowedDecisions: ["rework"],
        transitions: { rework: "implement" },
        reworkTargets: ["implement"],
        workspacePolicies: ["keep"],
      },
    );
    expect(res.ok).toBe(false);

    expect(() =>
      compileManifest({
        schemaVersion: 1,
        name: "BadFresh",
        compat: { engine_min: "3.18.0" },
        nodes: [
          {
            id: "implement",
            type: "ai_coding",
            action: { prompt: "{{ review_comments }} {{ steps.implement.output }}" },
            transitions: { success: "review" },
          },
          {
            id: "review",
            type: "human",
            finish: { human: { decisions: ["approve", "rework"], commentsVar: "review_comments" } },
            rework: {
              allowedTargets: ["implement"],
              workspacePolicies: ["keep", "fresh-attempt"],
              maxLoops: 1,
              commentsVar: "review_comments",
            },
            transitions: { approve: "done", rework: "implement" },
          },
        ],
      } as any),
    ).toThrow(/fresh-attempt/i);
  });
});
