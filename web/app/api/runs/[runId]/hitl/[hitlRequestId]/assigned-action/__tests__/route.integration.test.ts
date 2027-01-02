import type { Db } from "@/lib/execution-host/db";

import { randomUUID } from "node:crypto";
import path from "node:path";

import { eq } from "drizzle-orm";
import { NextRequest } from "next/server";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import * as schema from "@/lib/db/schema";
import {
  assertAssignedQuestionOwnsCurrentParkedTurn,
  confirmAssignedQuestionSuccessorTransfer,
  endPausedAssignedQuestion,
  resumePausedAssignedQuestion,
} from "@/lib/services/hitl/assigned-question-actions";
import { interactiveTaskLaunchPrincipal } from "@/lib/tasks/admission-types";
import {
  startMainPostgresTestDb,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";

import {
  seedAssignedRunRouteFixture,
  seedPausedAssignedCheckpointRun,
  type AssignedRunRouteFixture,
} from "../../../../__tests__/helpers/assigned-run-route-fixture";

let testDatabase: StartedPostgresTestDb;
let db: StartedPostgresTestDb["db"];
let POST: typeof import("../route").POST;
let respondPost: typeof import("../../respond/route").POST;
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

function seedPausedAssignedCheckpoint(opts?: {
  status?: "NeedsInputIdle" | "Running";
  continuationOutcome?:
    | "skipped"
    | "pending"
    | "queued"
    | "continued"
    | "terminal";
  chosenDisposition?: "record_only" | "new_attempt";
  responded?: boolean;
}) {
  return seedPausedAssignedCheckpointRun(testDatabase, fx, {
    taskNumber: ++taskCounter,
    ...opts,
  });
}

beforeAll(async () => {
  testDatabase = await startMainPostgresTestDb({
    databaseName: "assigned_action_route_test",
  });
  db = testDatabase.db;
  ({ POST } = await import("../route"));
  ({ POST: respondPost } = await import("../../respond/route"));
  fx = await seedAssignedRunRouteFixture(testDatabase, {
    tempPrefix: "maister-aa-route-",
    packageName: "pkg-aa",
    projectSlug: "aa-proj",
    projectName: "Assigned Action Project",
    taskKey: "AAP",
    runnerId: "runner-aa",
    agentWorkspace: "none",
    agentRiskTier: "read_only",
    privateScratchStatus: "NeedsInputIdle",
    withExecutionHost: true,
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

  it("binds parked checkpoint ownership to the latest non-superseded question and assignment generation in Postgres (F12)", async () => {
    const client: Db = db;
    const cp = await seedPausedAssignedCheckpoint();
    const [runRow] = await db
      .select()
      .from(schema.runs)
      .where(eq(schema.runs.id, cp.runId));
    const [hitlRow] = await db
      .select()
      .from(schema.hitlRequests)
      .where(eq(schema.hitlRequests.id, cp.hitlRequestId));

    // Current checkpoint owner succeeds even when a refused pre-create resume
    // attempt (placementReason='resume', releasedReason='resume_blocked') has a higher epoch.
    await db.insert(schema.executionAssignments).values({
      id: randomUUID(),
      runId: cp.runId,
      executionHostId: fx.hostId,
      epoch: 2,
      state: "released",
      placementReason: "resume",
      releasedReason: "resume_blocked",
      endedAt: new Date(),
    });
    await expect(
      client.transaction((tx) =>
        assertAssignedQuestionOwnsCurrentParkedTurn(
          tx,
          runRow,
          hitlRow,
          fx.projectId,
          cp.runId,
        ),
      ),
    ).resolves.toBeUndefined();

    // A newer checkpointed assignment generation renders the earlier question stale.
    await db.insert(schema.executionAssignments).values({
      id: randomUUID(),
      runId: cp.runId,
      executionHostId: fx.hostId,
      epoch: 3,
      state: "released",
      placementReason: "resume",
      releasedReason: "checkpointed",
      endedAt: new Date(),
    });
    await expect(
      client.transaction((tx) =>
        assertAssignedQuestionOwnsCurrentParkedTurn(
          tx,
          runRow,
          hitlRow,
          fx.projectId,
          cp.runId,
        ),
      ),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      details: { reason: "stale_checkpoint_question" },
    });

    // A newer non-superseded question with a higher turn ordinal also renders Question A stale.
    const cp2 = await seedPausedAssignedCheckpoint();
    const [run2] = await db
      .select()
      .from(schema.runs)
      .where(eq(schema.runs.id, cp2.runId));
    const [hitlA] = await db
      .select()
      .from(schema.hitlRequests)
      .where(eq(schema.hitlRequests.id, cp2.hitlRequestId));

    await db.insert(schema.hitlRequests).values({
      id: randomUUID(),
      runId: cp2.runId,
      stepId: "assigned-question-2",
      taskId: cp2.taskId,
      kind: "agent_question",
      prompt: "Follow-up question?",
      schema: hitlA.schema,
      activationState: "active",
      reTriggerMode: "agent",
      assignedQuestionVersion: 1,
      assignedQuestionTurnOrdinal: 1,
      assignedQuestionRequestKey: `aq-${randomUUID()}`,
      assignedQuestionPayloadDigest: "e".repeat(64),
      requestedDisposition: "human_choice",
      chosenDisposition: "record_only",
      continuationOutcome: "skipped",
      acceptedId: randomUUID(),
      answerAcceptedAt: new Date(),
      respondedAt: new Date(),
      response: { answers: { q1: "yes" } },
    });

    await expect(
      client.transaction((tx) =>
        assertAssignedQuestionOwnsCurrentParkedTurn(
          tx,
          run2,
          hitlA,
          fx.projectId,
          cp2.runId,
        ),
      ),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      details: { reason: "stale_checkpoint_question" },
    });
  });

  it("enforces Run knowledge disclosure for browser HITL respond and assigned-action mutations", async () => {
    const restrictedProjectId = randomUUID();

    await db.insert(schema.projects).values({
      id: restrictedProjectId,
      slug: `restricted-${restrictedProjectId.slice(0, 8)}`,
      name: "Restricted Disclosure Source",
      repoPath: path.join(
        fx.root,
        `restricted-${restrictedProjectId.slice(0, 8)}`,
      ),
      mainBranch: "main",
      maisterYamlPath: path.join(fx.root, "restricted-maister.yaml"),
      taskKey: `R${restrictedProjectId.replace(/[^a-z0-9]/gi, "").slice(0, 6).toUpperCase()}`,
    });
    // Only memberA has access to the restricted source project; memberB is a
    // full member of fx.projectId but excluded from restrictedProjectId.
    await db.insert(schema.projectMembers).values({
      projectId: restrictedProjectId,
      userId: fx.memberAId,
      role: "member",
    });

    const cp = await seedPausedAssignedCheckpoint({
      chosenDisposition: "new_attempt",
    });
    const openCp = await seedPausedAssignedCheckpoint({
      responded: false,
    });

    const restriction = {
      schemaVersion: 1,
      state: "complete",
      generation: 1,
      restrictions: [
        { kind: "project_context", projectId: restrictedProjectId },
      ],
    };

    for (const restrictedRunId of [cp.runId, openCp.runId]) {
      await testDatabase.pool.query(
        `UPDATE runs SET knowledge_access = $2::jsonb WHERE id = $1`,
        [restrictedRunId, JSON.stringify(restriction)],
      );
    }

    // 1. Browser HITL respond route denies excluded project member BEFORE
    // body/HITL validation (409 PRECONDITION with redacted details).
    sessionRef.value = { user: { id: fx.memberBId } };
    const deniedRespond = await respondPost(
      new NextRequest(
        `${ORIGIN}/api/runs/${openCp.runId}/hitl/${openCp.hitlRequestId}/respond`,
        {
          method: "POST",
          headers: {
            origin: ORIGIN,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            response: { q1: "unauthorized" },
            chosenDisposition: "record_only",
          }),
        },
      ),
      {
        params: Promise.resolve({
          runId: openCp.runId,
          hitlRequestId: openCp.hitlRequestId,
        }),
      },
    );
    const deniedRespondBody = (await deniedRespond.json()) as Record<
      string,
      unknown
    >;

    expect(deniedRespond.status).toBe(409);
    expect(deniedRespondBody).toMatchObject({ code: "PRECONDITION" });
    expect(deniedRespondBody.details).toBeUndefined();

    const [stillOpen] = await db
      .select({ respondedAt: schema.hitlRequests.respondedAt })
      .from(schema.hitlRequests)
      .where(eq(schema.hitlRequests.id, openCp.hitlRequestId));

    expect(stillOpen.respondedAt).toBeNull();

    // 2. assigned-action route denies excluded member BEFORE body parsing / HITL lookup.
    const deniedMalformed = await callAssignedAction({
      runId: cp.runId,
      hitlRequestId: randomUUID(),
      userId: fx.memberBId,
      rawBody: "x".repeat(5000),
    });

    expect(deniedMalformed.status).toBe(409);
    expect(deniedMalformed.body).toMatchObject({ code: "PRECONDITION" });
    expect(deniedMalformed.body.details).toBeUndefined();

    for (const action of ["resume", "end", "new_attempt"] as const) {
      const deniedAction = await callAssignedAction({
        runId: cp.runId,
        hitlRequestId: cp.hitlRequestId,
        userId: fx.memberBId,
        body: { action },
      });

      expect(deniedAction.status).toBe(409);
      expect(deniedAction.body).toMatchObject({ code: "PRECONDITION" });
      expect(deniedAction.body.details).toBeUndefined();
    }

    // 3. Transactional service entrypoints enforce disclosure directly too.
    await expect(
      resumePausedAssignedQuestion(db, {
        projectId: fx.projectId,
        runId: cp.runId,
        hitlRequestId: cp.hitlRequestId,
        actorUserId: fx.memberBId,
      }),
    ).rejects.toMatchObject({
      code: "PRECONDITION",
      details: { reason: "knowledge_reference_unavailable" },
    });
    await expect(
      endPausedAssignedQuestion(db, {
        projectId: fx.projectId,
        runId: cp.runId,
        hitlRequestId: cp.hitlRequestId,
        actorUserId: fx.memberBId,
      }),
    ).rejects.toMatchObject({
      code: "PRECONDITION",
      details: { reason: "knowledge_reference_unavailable" },
    });
    sessionRef.value = { user: { id: fx.memberBId } };
    const memberBPrincipal = await interactiveTaskLaunchPrincipal();

    await expect(
      confirmAssignedQuestionSuccessorTransfer(db, {
        projectId: fx.projectId,
        runId: cp.runId,
        hitlRequestId: cp.hitlRequestId,
        principal: memberBPrincipal,
        requestKey: `denied-transfer-${randomUUID()}`,
      }),
    ).rejects.toMatchObject({
      code: "PRECONDITION",
      details: { reason: "knowledge_reference_unavailable" },
    });

    // 4. Positive control: memberA (authorized for restrictedProjectId) can end the Run.
    const allowedEnd = await callAssignedAction({
      runId: cp.runId,
      hitlRequestId: cp.hitlRequestId,
      userId: fx.memberAId,
      body: { action: "end" },
    });

    expect(allowedEnd.status).toBe(200);
    expect(allowedEnd.body).toMatchObject({
      runId: cp.runId,
      runStatus: "Abandoned",
    });
  });
});
