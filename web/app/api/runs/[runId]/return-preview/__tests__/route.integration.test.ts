import { randomUUID } from "node:crypto";

import { NextRequest } from "next/server";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import * as schema from "@/lib/db/schema";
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
let fx: AssignedRunRouteFixture & {
  flowRunId: string;
  eligibleRunId: string;
  eligibleTaskId: string;
  commentId: string;
};
const sessionRef: { value: unknown } = { value: null };

vi.mock("@/auth", () => ({
  auth: vi.fn(async () => sessionRef.value),
  signIn: vi.fn(),
  signOut: vi.fn(),
  handlers: {},
}));
vi.mock("@/lib/db/client", () => ({ getDb: () => db }));

const ORIGIN = new URL(process.env.AUTH_URL || "http://localhost").origin;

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
  ({ POST } = await import("../route"));
  const base = await seedAssignedRunRouteFixture(testDatabase, {
    tempPrefix: "maister-rp-route-",
    packageName: "pkg-rp",
    projectSlug: "rp-proj",
    projectName: "Return Preview Project",
    taskKey: "RPP",
    runnerId: "runner-rp",
    agentWorkspace: "worktree",
    agentRiskTier: "standard",
    privateScratchStatus: "Done",
  });

  // Flow run (ineligible for agent return).
  const flowTaskId = randomUUID();
  const flowRunId = randomUUID();

  await db.insert(schema.tasks).values({
    id: flowTaskId,
    projectId: base.projectId,
    number: 1,
    title: "Flow task",
    prompt: "Run flow",
    status: "Done",
    revision: 1,
  });
  await db.insert(schema.runs).values({
    id: flowRunId,
    projectId: base.projectId,
    taskId: flowTaskId,
    runKind: "flow",
    flowVersion: "v1.0.0",
    status: "Done",
  });

  // Eligible Done primary agent run with delivered commit SHA + comment.
  const eligible = await seedDeliveredAgentTaskRun(testDatabase, base, {
    taskNumber: 2,
    taskRevision: 3,
    title: "Eligible return task",
    commentBody: "Please handle edge case",
    digestChar: "d",
  });

  fx = {
    ...base,
    flowRunId,
    eligibleRunId: eligible.runId,
    eligibleTaskId: eligible.taskId,
    commentId: eligible.commentId,
  };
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
