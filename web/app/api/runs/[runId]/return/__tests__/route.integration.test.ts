import { randomUUID } from "node:crypto";

import { NextRequest } from "next/server";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { previewAgentTaskReturn } from "@/lib/tasks/return-for-corrections";
import { interactiveTaskLaunchPrincipal } from "@/lib/tasks/admission-types";
import {
  startMainPostgresTestDb,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";

import {
  seedAssignedRunRouteFixture,
  seedDeliveredAgentTaskRun,
  type AssignedRunRouteFixture,
} from "../../__tests__/helpers/assigned-run-route-fixture";

let testDatabase: StartedPostgresTestDb;
let db: StartedPostgresTestDb["db"];
let POST: typeof import("../route").POST;
let fx: AssignedRunRouteFixture;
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

function seedDeliveredAgentRun() {
  const num = ++taskCounter;

  return seedDeliveredAgentTaskRun(testDatabase, fx, {
    taskNumber: num,
    taskRevision: 2,
    title: `Return submit task ${num}`,
    commentBody: "Please tighten validation",
    digestChar: "e",
  });
}

beforeAll(async () => {
  testDatabase = await startMainPostgresTestDb({
    databaseName: "return_submit_route_test",
  });
  db = testDatabase.db;
  ({ POST } = await import("../route"));
  fx = await seedAssignedRunRouteFixture(testDatabase, {
    tempPrefix: "maister-ret-route-",
    packageName: "pkg-ret",
    projectSlug: "ret-proj",
    projectName: "Return Submit Project",
    taskKey: "RSP",
    runnerId: "runner-ret",
    agentWorkspace: "worktree",
    agentRiskTier: "standard",
    privateScratchStatus: "Done",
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
