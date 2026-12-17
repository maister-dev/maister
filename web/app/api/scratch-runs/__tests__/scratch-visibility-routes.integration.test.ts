import type { Db } from "@/lib/execution-host/db";
import type { ExecutionHosts } from "@/lib/execution-host";
import type { ScratchLaunchInput } from "@/lib/scratch-runs/types";

import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

import { and, eq, sql } from "drizzle-orm";
import { NextRequest } from "next/server";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { WORKSPACE_CAPTURE_OBJECT_NAME } from "../../../../../runtime/workspace-change-preview";

import { testPlatformRunnerRow } from "@/lib/__tests__/runner-fixtures";
import { createHitlAssignmentForRun } from "@/lib/assignments/service";
import * as schema from "@/lib/db/schema";
import {
  releaseAssignmentForRun,
  setDefaultTransportForTests,
} from "@/lib/execution-host";
import { resetResolverForTests } from "@/lib/execution-host/resolver";
import { createHitlRequest } from "@/lib/runs/hitl-create";
import {
  launchScratchRunStaged,
  type ScratchRunResponse,
} from "@/lib/scratch-runs/service";
import { POST as branchPost } from "@/app/api/scratch-runs/[runId]/messages/[messageId]/branch/route";
import { lockScratchRunRows } from "@/lib/scratch-runs/turn-completion";
import { updateScratchRunVisibility } from "@/lib/scratch-runs/visibility-service";
import { seedProjectRow, seedRun, seedWorkspace } from "@/test-support/execution-host-seed";
import {
  createFakeExecutionHost,
  fakeExecutionHosts,
  type FakeExecutionHost,
} from "@/test-support/fake-execution-host";
import {
  startMainPostgresTestDb,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";

const execFileAsync = promisify(execFile);

const sessionState = vi.hoisted(() => ({
  userId: null as string | null,
  beforeContext: undefined as (() => Promise<void>) | undefined,
  afterActiveSession: undefined as (() => Promise<void>) | undefined,
}));

vi.mock("@/lib/runs/active-run-session", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/lib/runs/active-run-session")>();

  return {
    ...actual,
    async loadActiveRunSession(
      ...args: Parameters<typeof actual.loadActiveRunSession>
    ): ReturnType<typeof actual.loadActiveRunSession> {
      const session = await actual.loadActiveRunSession(...args);

      await sessionState.afterActiveSession?.();

      return session;
    },
  };
});

vi.mock("@/auth", () => ({
  auth: async () =>
    sessionState.userId ? { user: { id: sessionState.userId } } : null,
}));

vi.mock("@/lib/db/client", () => ({
  getDb: () => db,
  closeDb: async () => {},
}));

vi.mock("@/lib/runs/context-reader", async (importOriginal) => {
  const original =
    await importOriginal<typeof import("@/lib/runs/context-reader")>();

  return {
    ...original,
    readContextSnapshot: async (
      ...args: Parameters<typeof original.readContextSnapshot>
    ) => {
      await sessionState.beforeContext?.();

      return original.readContextSnapshot(...args);
    },
  };
});

let testDatabase: StartedPostgresTestDb;
let db: StartedPostgresTestDb["db"];
let fake: FakeExecutionHost;
let hosts: ExecutionHosts;
let tmpRoot: string;
let repoPath: string;
let projectId: string;
let otherProjectId: string;
const savedEnv: Record<string, string | undefined> = {};

const authorId = randomUUID();
const teammateId = randomUUID();
const viewerId = randomUUID();
const globalAdminId = randomUUID();
const outsiderId = randomUUID();

type Routes = {
  launchPost: typeof import("@/app/api/scratch-runs/route").POST;
  detailGet: typeof import("@/app/api/scratch-runs/[runId]/route").GET;
  detailPatch: typeof import("@/app/api/scratch-runs/[runId]/route").PATCH;
  hitlPost: typeof import("@/app/api/runs/[runId]/hitl/[hitlRequestId]/respond/route").POST;
  visibilityPatch: typeof import("@/app/api/scratch-runs/[runId]/visibility/route").PATCH;
  linkTaskPost: typeof import("@/app/api/scratch-runs/[runId]/link-task/route").POST;
  messagesPost: typeof import("@/app/api/scratch-runs/[runId]/messages/route").POST;
  commandsGet: typeof import("@/app/api/scratch-runs/[runId]/commands/route").GET;
  stopPost: typeof import("@/app/api/scratch-runs/[runId]/stop/route").POST;
  interruptPost: typeof import("@/app/api/scratch-runs/[runId]/interrupt/route").POST;
  discardPost: typeof import("@/app/api/scratch-runs/[runId]/discard/route").POST;
  recoverPost: typeof import("@/app/api/scratch-runs/[runId]/recover/route").POST;
  adminStopPost: typeof import("@/app/api/admin/execution-host/slots/[runId]/stop/route").POST;
};

let routes: Routes;

async function git(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", ["-C", cwd, ...args]);

  return stdout;
}

function jsonReq(url: string, method: string, body?: unknown): NextRequest {
  return new NextRequest(`http://localhost${url}`, {
    method,
    headers: { "content-type": "application/json", origin: "http://localhost" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

function runCtx(runId: string) {
  return { params: Promise.resolve({ runId }) };
}

async function capturedObjectReader(runId: string, sha256: string) {
  const { GET } = await import("@/app/api/runs/[runId]/runtime-objects/[objectId]/route");
  const [assignment] = await db.select({ hostId: schema.executionAssignments.executionHostId })
    .from(schema.runs)
    .innerJoin(schema.executionAssignments, eq(schema.executionAssignments.id, schema.runs.executionAssignmentId))
    .where(eq(schema.runs.id, runId));
  expect(assignment).toBeDefined();
  const objectId = randomUUID();
  await db.insert(schema.executionRuntimeObjects).values({
    id: objectId, runId, executionHostId: assignment.hostId,
    kind: "attachment", logicalName: WORKSPACE_CAPTURE_OBJECT_NAME,
    mimeType: "image/png", sizeBytes: 42n, sha256, generation: 1,
    state: "available", retentionClass: "run", sealedAt: new Date(),
  });
  return {
    objectId,
    readMetadata: () => GET(
      jsonReq(`/api/runs/${runId}/runtime-objects/${objectId}`, "GET"),
      { params: Promise.resolve({ runId, objectId }) },
    ),
  };
}

async function runStagedLaunch(
  body: ScratchLaunchInput,
  userId: string,
): Promise<ScratchRunResponse> {
  const gen = launchScratchRunStaged(
    { body, userId },
    { executionHosts: hosts },
  );
  let step = await gen.next();

  while (!step.done) {
    step = await gen.next();
  }

  return step.value;
}

async function launchPrivateScratch(opts?: {
  name?: string;
  prompt?: string;
  attachments?: ScratchLaunchInput["attachments"];
  userId?: string;
}): Promise<string> {
  const uid = opts?.userId ?? authorId;

  sessionState.userId = uid;
  const res = await runStagedLaunch(
    {
      projectId,
      baseBranch: "main",
      name: opts?.name ?? "Confidential Scratch Title",
      prompt: opts?.prompt ?? "",
      reasoningEffort: "high",
      attachments: opts?.attachments ?? [],
    },
    uid,
  );

  return res.runId;
}

async function expectUnavailable404(
  res: Response,
  forbiddenStrings: string[] = [],
) {
  expect(res.status).toBe(404);
  const text = await res.text();
  const body = JSON.parse(text) as {
    code?: string;
    details?: { reason?: string };
  };

  expect(body.code).toBe("PRECONDITION");
  expect(body.details).toEqual({ reason: "run_unavailable" });
  for (const secret of forbiddenStrings) {
    expect(text).not.toContain(secret);
  }
}

beforeAll(async () => {
  testDatabase = await startMainPostgresTestDb({
    databaseName: "scratch_visibility_routes",
  });
  db = testDatabase.db;

  tmpRoot = await mkdtemp(join(tmpdir(), "scratch-vis-routes-"));
  for (const key of [
    "DB_URL",
    "MAISTER_RUNTIME_ROOT",
    "MAISTER_WORKTREES_ROOT",
    "MAISTER_MAX_CONCURRENT_RUNS",
  ]) {
    savedEnv[key] = process.env[key];
  }
  process.env.DB_URL = testDatabase.container.getConnectionUri();
  process.env.MAISTER_RUNTIME_ROOT = join(tmpRoot, "runtime");
  process.env.MAISTER_WORKTREES_ROOT = join(tmpRoot, "worktrees");
  process.env.MAISTER_MAX_CONCURRENT_RUNS = "64";

  repoPath = join(tmpRoot, "repo");
  await execFileAsync("git", ["init", "-q", "-b", "main", repoPath]);
  await git(repoPath, "config", "user.email", "vis-routes@test.local");
  await git(repoPath, "config", "user.name", "Vis Routes");
  await git(repoPath, "config", "commit.gpgsign", "false");
  await writeFile(join(repoPath, "README.md"), "# vis-routes\n");
  await git(repoPath, "add", "-A");
  await git(repoPath, "commit", "-q", "-m", "init");

  const p1 = await seedProjectRow(db, {
    slug: "vis-routes-proj",
    repoPath,
  });
  const p2 = await seedProjectRow(db, {
    slug: "vis-routes-other",
  });

  projectId = p1.id;
  otherProjectId = p2.id;

  await db.insert(schema.users).values([
    {
      id: authorId,
      email: `author-${authorId}@example.test`,
      name: "Alice Author",
      role: "member",
      accountStatus: "active",
      mustChangePassword: false,
    },
    {
      id: teammateId,
      email: `teammate-${teammateId}@example.test`,
      name: "Bob Teammate",
      role: "member",
      accountStatus: "active",
      mustChangePassword: false,
    },
    {
      id: viewerId,
      email: `viewer-${viewerId}@example.test`,
      name: "Vera Viewer",
      role: "member",
      accountStatus: "active",
      mustChangePassword: false,
    },
    {
      id: globalAdminId,
      email: `admin-${globalAdminId}@example.test`,
      name: "Global Admin",
      role: "admin",
      accountStatus: "active",
      mustChangePassword: false,
    },
    {
      id: outsiderId,
      email: `outsider-${outsiderId}@example.test`,
      name: "Oscar Outsider",
      role: "member",
      accountStatus: "active",
      mustChangePassword: false,
    },
  ]);

  await db.insert(schema.projectMembers).values([
    { projectId, userId: authorId, role: "member" },
    { projectId, userId: teammateId, role: "member" },
    { projectId, userId: viewerId, role: "viewer" },
    { projectId: otherProjectId, userId: authorId, role: "member" },
  ]);

  const runnerId = randomUUID();

  await db
    .insert(schema.platformAcpRunners)
    .values(
      testPlatformRunnerRow(
        runnerId,
        "claude",
      ) as typeof schema.platformAcpRunners.$inferInsert,
    );
  await db.insert(schema.platformRuntimeSettings).values({
    id: "singleton",
    defaultRunnerId: runnerId,
  });

  resetResolverForTests();
  fake = createFakeExecutionHost();
  fake.setPromptBehavior(async () => ({ stopReason: "end_turn", meta: null }));
  ({ hosts } = await fakeExecutionHosts(db as unknown as Db, { fake }));

  const [
    launchMod,
    detailMod,
    hitlMod,
    visibilityMod,
    linkTaskMod,
    messagesMod,
    commandsMod,
    stopMod,
    interruptMod,
    discardMod,
    recoverMod,
    adminStopMod,
  ] = await Promise.all([
    import("@/app/api/scratch-runs/route"),
    import("@/app/api/scratch-runs/[runId]/route"),
    import("@/app/api/runs/[runId]/hitl/[hitlRequestId]/respond/route"),
    import("@/app/api/scratch-runs/[runId]/visibility/route"),
    import("@/app/api/scratch-runs/[runId]/link-task/route"),
    import("@/app/api/scratch-runs/[runId]/messages/route"),
    import("@/app/api/scratch-runs/[runId]/commands/route"),
    import("@/app/api/scratch-runs/[runId]/stop/route"),
    import("@/app/api/scratch-runs/[runId]/interrupt/route"),
    import("@/app/api/scratch-runs/[runId]/discard/route"),
    import("@/app/api/scratch-runs/[runId]/recover/route"),
    import("@/app/api/admin/execution-host/slots/[runId]/stop/route"),
  ]);

  routes = {
    launchPost: launchMod.POST,
    detailGet: detailMod.GET,
    detailPatch: detailMod.PATCH,
    hitlPost: hitlMod.POST,
    visibilityPatch: visibilityMod.PATCH,
    linkTaskPost: linkTaskMod.POST,
    messagesPost: messagesMod.POST,
    commandsGet: commandsMod.GET,
    stopPost: stopMod.POST,
    interruptPost: interruptMod.POST,
    discardPost: discardMod.POST,
    recoverPost: recoverMod.POST,
    adminStopPost: adminStopMod.POST,
  };
}, 180_000);

afterAll(async () => {
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  await testDatabase?.stop();
  if (tmpRoot) {
    await rm(tmpRoot, { recursive: true, force: true }).catch(() => undefined);
  }
});

describe("Scratch run visibility routes integration (Suites A-E)", () => {
  it("resends a retained request once and applies current source visibility to its child", async () => {
    const runId = await launchPrivateScratch({
      prompt: "original question",
      attachments: [
        { kind: "text_note", value: "retained evidence" },
        { kind: "text_note", value: "removed evidence" },
      ],
    });
    const [source] = await db.select({ id: schema.runMessages.id })
      .from(schema.runMessages).where(and(eq(schema.runMessages.runId, runId), eq(schema.runMessages.role, "user")));
    expect(source).toBeDefined();
    const [retained] = await db.select({ id: schema.scratchAttachments.id }).from(schema.scratchAttachments)
      .where(and(eq(schema.scratchAttachments.messageId, source.id), eq(schema.scratchAttachments.value, "retained evidence")));
    const body = { requestId: randomUUID(), content: "edited question", attachmentIds: [retained.id] };
    const send = (messageId: string, data: unknown = body) => branchPost(
      jsonReq(`/api/scratch-runs/${runId}/messages/${messageId}/branch`, "POST", data),
      { params: Promise.resolve({ runId, messageId }) },
    );
    const detail = (id: string) => routes.detailGet(jsonReq(`/api/scratch-runs/${id}`, "GET"), runCtx(id));
    const visibility = (value: "private" | "project") => routes.visibilityPatch(
      jsonReq(`/api/scratch-runs/${runId}/visibility`, "PATCH", { visibility: value }), runCtx(runId),
    );
    expect(await (await detail(runId)).json()).toMatchObject({
      messages: expect.arrayContaining([expect.objectContaining({ id: source.id, canBranch: true })]),
    });
    expect((await send(source.id, { ...body, content: "  ", attachmentIds: [] })).status).toBe(400);
    expect((await send(source.id, { ...body, projectId })).status).toBe(400);
    expect(await (await send(randomUUID())).json()).toMatchObject({ details: { reason: "scratch_checkpoint_unavailable" } });
    expect(await (await send(source.id, { ...body, attachmentIds: [randomUUID()] })).json())
      .toMatchObject({ details: { reason: "scratch_branch_attachment_unavailable" } });
    expect((await visibility("project")).status).toBe(200);
    sessionState.userId = viewerId;
    expect((await send(source.id)).status).toBe(403);
    const viewerDetail = await (await detail(runId)).json();
    expect(viewerDetail.messages.find((message: { id: string }) => message.id === source.id)).not.toHaveProperty("canBranch");
    sessionState.userId = teammateId;
    const entered = Promise.withResolvers<void>();
    const bothAdmitted = Promise.withResolvers<void>();
    let enteredOnce = false;
    sessionState.afterActiveSession = async () => {
      if (!enteredOnce) {
        enteredOnce = true;
        entered.resolve();
        await bothAdmitted.promise;
      } else {
        sessionState.afterActiveSession = undefined;
        bothAdmitted.resolve();
      }
    };
    const first = send(source.id);
    await entered.promise;
    const [submitted, duplicate] = await Promise.all([first, send(source.id)]);
    expect([submitted.status, duplicate.status]).toEqual([202, 202]);
    const { runId: childId } = await submitted.json();
    expect(childId).toEqual(expect.any(String));
    expect(childId).not.toBe(runId);
    expect(await duplicate.json()).toEqual({ runId: childId });
    expect(await db.select({ id: schema.scratchRuns.runId }).from(schema.scratchRuns)
      .where(eq(schema.scratchRuns.branchSourceRunId, runId))).toEqual([{ id: childId }]);
    expect(await db.select({ value: schema.scratchAttachments.value }).from(schema.scratchAttachments)
      .where(eq(schema.scratchAttachments.runId, childId))).toEqual([{ value: "retained evidence" }]);
    expect(await (await send(source.id)).json()).toEqual({ runId: childId });
    expect((await send(source.id, { ...body, content: "different edit" })).status).toBe(409);
    expect((await detail(childId)).status).toBe(200);
    await vi.waitFor(async () => {
      const [row] = await db.select({ status: schema.scratchRuns.dialogStatus }).from(schema.scratchRuns)
        .where(eq(schema.scratchRuns.runId, childId));
      expect(row.status).toBe("WaitingForUser");
    }, { timeout: 15_000 });
    sessionState.userId = authorId;
    expect((await visibility("private")).status).toBe(200);
    sessionState.userId = teammateId;
    await expectUnavailable404(await send(source.id), [childId]);
    await expectUnavailable404(await detail(childId), ["original question", "edited question"]);
    sessionState.userId = authorId;
    expect((await detail(childId)).status).toBe(200);
    expect((await visibility("project")).status).toBe(200);
    const discarded = await routes.discardPost(jsonReq(`/api/scratch-runs/${runId}/discard`, "POST"), runCtx(runId));
    expect(discarded.status).toBe(200);
    sessionState.userId = teammateId;
    expect(await (await send(source.id)).json()).toEqual({ runId: childId });
    const expired = await send(source.id, { ...body, requestId: randomUUID() });
    expect(expired.status).toBe(409);
    expect(await expired.json()).toMatchObject({ details: { reason: "scratch_checkpoint_unavailable" } });
    const expiredDetail = await (await detail(runId)).json();
    expect(expiredDetail.messages.find((message: { id: string }) => message.id === source.id)).not.toHaveProperty("canBranch");
  });

  it("refuses a pending interrupt if hiding wins command admission", async () => {
    const runId = await launchPrivateScratch();
    const setVisibility = (visibility: "private" | "project") =>
      updateScratchRunVisibility({
        db,
        runId,
        viewerUserId: authorId,
        visibility,
      });
    const interrupt = () =>
      routes.interruptPost(
        jsonReq(`/api/scratch-runs/${runId}/interrupt`, "POST"),
        runCtx(runId),
      );
    const calls = () =>
      fake
        .callsOf("cancelPrompt")
        .filter((call) => call.envelope?.fence.runId === runId);

    await setVisibility("project");
    sessionState.userId = teammateId;
    sessionState.afterActiveSession = async () => {
      sessionState.afterActiveSession = undefined;
      await setVisibility("private");
    };
    try {
      const refused = await interrupt();

      expect(sessionState.afterActiveSession).toBeUndefined();
      await expectUnavailable404(refused);
      expect(calls()).toHaveLength(0);
      const commands = await testDatabase.pool.query(
        "SELECT id FROM execution_commands WHERE run_id = $1 AND kind = 'session.cancel'",
        [runId],
      );

      expect(commands.rows).toHaveLength(0);
      await setVisibility("project");
      const stopObserving = fake.onCall("cancelPrompt", async (call) => {
        if (call.envelope?.fence.runId !== runId) return;
        const issued = await testDatabase.pool.query(
          "SELECT id FROM execution_commands WHERE run_id = $1 AND kind = 'session.cancel'",
          [runId],
        );

        expect(issued.rows).toHaveLength(1);
        await setVisibility("private");
      });

      try {
        expect((await interrupt()).status).toBe(200);
        expect(calls()).toHaveLength(1);
      } finally {
        stopObserving();
      }
    } finally {
      sessionState.afterActiveSession = undefined;
    }
  });

  it.each(["recovery", "permission"] as const)(
    "leaves no %s claim when hiding wins the Run lock",
    async (operation) => {
      const runId = await launchPrivateScratch();
      const recovering = operation === "recovery";
      const hitlRequestId = randomUUID();
      const status = recovering ? "Crashed" : "NeedsInput";
      const [session] = await db
        .select({ id: schema.runSessions.hostSessionId })
        .from(schema.runSessions)
        .where(eq(schema.runSessions.runId, runId));

      if (!session?.id) throw new Error("Missing the Scratch host session");
      await db
        .update(schema.runs)
        .set({ status })
        .where(eq(schema.runs.id, runId));
      await db
        .update(schema.scratchRuns)
        .set({ dialogStatus: status })
        .where(eq(schema.scratchRuns.runId, runId));
      if (recovering) {
        await releaseAssignmentForRun(db, runId, "crash");
        fake.sessions.delete(session.id);
      } else {
        await db.transaction((tx) =>
          createHitlRequest(tx, {
            id: hitlRequestId,
            runId,
            stepId: "scratch",
            kind: "permission",
            prompt: "Approve test permission?",
            schema: {
              requestId: "permission-race",
              supervisorSessionId: session.id,
              options: [{ optionId: "allow" }],
            },
          }),
        );
        await createHitlAssignmentForRun({
          db,
          runId,
          hitlRequestId,
          actionKind: "permission",
          title: "Approve test permission?",
        });
      }
      await updateScratchRunVisibility({
        db,
        runId,
        viewerUserId: authorId,
        visibility: "project",
      });
      sessionState.userId = teammateId;
      let pending: Promise<Response> | undefined;

      try {
        await (db as unknown as Db).transaction(async (tx) => {
          await lockScratchRunRows(tx, runId);
          const [holder] = (
            await tx.execute<{ pid: number }>(
              sql`SELECT pg_backend_pid() AS pid`,
            )
          ).rows;

          pending = recovering
            ? routes.recoverPost(
                jsonReq(`/api/scratch-runs/${runId}/recover`, "POST", {
                  prompt: "Resume diagnosis",
                }),
                runCtx(runId),
              )
            : routes.hitlPost(
                jsonReq(
                  `/api/runs/${runId}/hitl/${hitlRequestId}/respond`,
                  "POST",
                  { optionId: "allow" },
                ),
                {
                  params: Promise.resolve({ runId, hitlRequestId }),
                },
              );
          await expect
            .poll(
              async () => {
                const [row] = (
                  await testDatabase.pool.query<{ blocked: boolean }>(
                    "SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))) AS blocked",
                    [holder.pid],
                  )
                ).rows;

                return row.blocked;
              },
              { timeout: 5_000 },
            )
            .toBe(true);
          await updateScratchRunVisibility({
            db: tx,
            runId,
            viewerUserId: authorId,
            visibility: "private",
          });
        });
      } finally {
        await pending;
      }
      if (!pending) throw new Error("Missing the contested Scratch request");
      await expectUnavailable404(await pending);
      const [run] = await db
        .select({ status: schema.runs.status })
        .from(schema.runs)
        .where(eq(schema.runs.id, runId));

      expect(run.status).toBe(status);
      if (recovering) {
        const placements = await db
          .select({ id: schema.executionAssignments.id })
          .from(schema.executionAssignments)
          .where(
            and(
              eq(schema.executionAssignments.runId, runId),
              eq(
                schema.executionAssignments.placementReason,
                "scratch_recover",
              ),
            ),
          );

        expect(placements).toHaveLength(0);
      } else {
        const [answer] = await db
          .select({ response: schema.hitlRequests.response })
          .from(schema.hitlRequests)
          .where(eq(schema.hitlRequests.id, hitlRequestId));
        const [assignment] = await db
          .select({ status: schema.assignments.status })
          .from(schema.assignments)
          .where(eq(schema.assignments.hitlRequestId, hitlRequestId));

        expect(answer.response).toBeNull();
        expect(assignment.status).toBe("open");
      }
    },
  );

  it.each(["reading", "renaming"] as const)(
    "refuses a teammate whose detail request is still %s when the author hides it",
    async (operation) => {
      const name = "Visibility race detail";
      const runId = await launchPrivateScratch({ name });
      const setVisibility = (visibility: "private" | "project") =>
        updateScratchRunVisibility({
          db,
          runId,
          viewerUserId: authorId,
          visibility,
        });

      await setVisibility("project");
      sessionState.userId = teammateId;
      const reached = Promise.withResolvers<void>();
      const resume = Promise.withResolvers<void>();
      const pause = async () => {
        reached.resolve();
        await resume.promise;
      };
      const url = `/api/scratch-runs/${runId}`;
      const request = operation === "reading"
        ? jsonReq(url, "GET")
        : new NextRequest(`http://localhost${url}`, {
            method: "PATCH",
            headers: { "content-type": "application/json", origin: "http://localhost" },
            duplex: "half",
            // Delay the bounded reader after initial authorization, without prefetching.
            body: new ReadableStream<Uint8Array>({
              async pull(controller) {
                await pause();
                controller.enqueue(new TextEncoder().encode(JSON.stringify({ name: "Late rename" })));
                controller.close();
              },
            }, { highWaterMark: 0 }),
          });

      if (operation === "reading") sessionState.beforeContext = pause;
      const pending =
        operation === "reading"
          ? routes.detailGet(request, runCtx(runId))
          : routes.detailPatch(request, runCtx(runId));

      try {
        await Promise.race([
          reached.promise,
          pending.then(async (response) => {
            throw new Error(
              `Request finished before the gate (${response.status})`,
            );
          }),
        ]);
        await setVisibility("private");
      } finally {
        resume.resolve();
        sessionState.beforeContext = undefined;
      }

      await expectUnavailable404(await pending, [name]);
      const [scratch] = await db
        .select({ name: schema.scratchRuns.name })
        .from(schema.scratchRuns)
        .where(eq(schema.scratchRuns.runId, runId));

      expect(scratch?.name).toBe(name);
    },
  );

  it("Suite A (VIS-04, VIS-05, EDGE-VIS-01, EDGE-VIS-12): allows author on private scratch, returns 404 run_unavailable for non-authors/globalAdmin/outsider/missing/flow across all 10 endpoints", async () => {
    const secretTitle = "TopSecretPrivateTitle";
    const runId = await launchPrivateScratch({ name: secretTitle });
    const dummyTaskId = randomUUID();

    await db.insert(schema.tasks).values({
      id: dummyTaskId,
      projectId,
      number: 5001,
      title: "Dummy Task",
      prompt: "Dummy",
    });

    // Author reads and operates own private scratch.
    sessionState.userId = authorId;
    const getRes = await routes.detailGet(
      jsonReq(`/api/scratch-runs/${runId}`, "GET"),
      runCtx(runId),
    );

    expect(getRes.status).toBe(200);
    const getBody = (await getRes.json()) as {
      run: {
        isOwn?: boolean;
        authorName?: string | null;
        authorInitials?: string | null;
      };
      scratch: {
        visibility?: string;
        visibilityChangedAt?: string | null;
        visibilityChangedBy?: string | null;
      };
    };

    expect(getBody.run.isOwn).toBe(true);
    expect(getBody.run.authorName).toBe("Alice Author");
    expect(getBody.run.authorInitials).toBe("AA");
    expect(getBody.scratch.visibility).toBe("private");
    expect(getBody.scratch.visibilityChangedAt).toBeNull();
    expect(getBody.scratch.visibilityChangedBy).toBeNull();

    const patchRes = await routes.detailPatch(
      jsonReq(`/api/scratch-runs/${runId}`, "PATCH", { name: secretTitle }),
      runCtx(runId),
    );

    expect(patchRes.status).toBe(200);

    const cmdRes = await routes.commandsGet(
      jsonReq(`/api/scratch-runs/${runId}/commands`, "GET"),
      runCtx(runId),
    );

    expect(cmdRes.status).toBe(200);

    // Put dialog into Running so POST /messages queues cleanly without waiting on a turn.
    await db
      .update(schema.scratchRuns)
      .set({ dialogStatus: "Running" })
      .where(eq(schema.scratchRuns.runId, runId));

    const msgRes = await routes.messagesPost(
      jsonReq(`/api/scratch-runs/${runId}/messages`, "POST", {
        content: "Private author follow-up",
        attachments: [],
      }),
      runCtx(runId),
    );

    expect(msgRes.status).toBe(202);

    const intRes = await routes.interruptPost(
      jsonReq(`/api/scratch-runs/${runId}/interrupt`, "POST"),
      runCtx(runId),
    );

    expect(intRes.status).toBe(200);

    // Non-author teammate, global admin, and outsider get 404 run_unavailable on ALL 10 endpoints.
    for (const actorId of [teammateId, globalAdminId, outsiderId]) {
      sessionState.userId = actorId;
      await expectUnavailable404(
        await routes.detailGet(
          jsonReq(`/api/scratch-runs/${runId}`, "GET"),
          runCtx(runId),
        ),
        [secretTitle],
      );
      await expectUnavailable404(
        await routes.detailPatch(
          jsonReq(`/api/scratch-runs/${runId}`, "PATCH", { name: "Hijack" }),
          runCtx(runId),
        ),
        [secretTitle],
      );
      await expectUnavailable404(
        await routes.visibilityPatch(
          jsonReq(`/api/scratch-runs/${runId}/visibility`, "PATCH", {
            visibility: "project",
          }),
          runCtx(runId),
        ),
      );
      await expectUnavailable404(
        await routes.linkTaskPost(
          jsonReq(`/api/scratch-runs/${runId}/link-task`, "POST", {
            taskId: dummyTaskId,
          }),
          runCtx(runId),
        ),
      );
      await expectUnavailable404(
        await routes.messagesPost(
          jsonReq(`/api/scratch-runs/${runId}/messages`, "POST", {
            content: "Hijack msg",
            attachments: [],
          }),
          runCtx(runId),
        ),
      );
      await expectUnavailable404(
        await routes.commandsGet(
          jsonReq(`/api/scratch-runs/${runId}/commands`, "GET"),
          runCtx(runId),
        ),
      );
      await expectUnavailable404(
        await routes.stopPost(
          jsonReq(`/api/scratch-runs/${runId}/stop`, "POST"),
          runCtx(runId),
        ),
      );
      await expectUnavailable404(
        await routes.interruptPost(
          jsonReq(`/api/scratch-runs/${runId}/interrupt`, "POST"),
          runCtx(runId),
        ),
      );
      await expectUnavailable404(
        await routes.discardPost(
          jsonReq(`/api/scratch-runs/${runId}/discard`, "POST"),
          runCtx(runId),
        ),
      );
      await expectUnavailable404(
        await routes.recoverPost(
          jsonReq(`/api/scratch-runs/${runId}/recover`, "POST", {
            prompt: "Hijack recover",
          }),
          runCtx(runId),
        ),
      );
    }

    // Author stops the private scratch -> 200.
    sessionState.userId = authorId;
    const stopRes = await routes.stopPost(
      jsonReq(`/api/scratch-runs/${runId}/stop`, "POST"),
      runCtx(runId),
    );

    expect(stopRes.status).toBe(200);

    // Author recovers a Crashed private scratch -> 202.
    const crashRunId = await launchPrivateScratch({ name: "CrashPrivate" });

    await db
      .update(schema.runs)
      .set({ status: "Crashed", currentStepId: null })
      .where(eq(schema.runs.id, crashRunId));
    await db
      .update(schema.scratchRuns)
      .set({ dialogStatus: "Crashed" })
      .where(eq(schema.scratchRuns.runId, crashRunId));
    await releaseAssignmentForRun(db as unknown as Db, crashRunId, "crash");
    fake.sessions.clear();

    sessionState.userId = authorId;
    const recoverRes = await routes.recoverPost(
      jsonReq(`/api/scratch-runs/${crashRunId}/recover`, "POST", {
        prompt: "Author recover",
      }),
      runCtx(crashRunId),
    );

    expect(recoverRes.status).toBe(202);

    // Author discards the private scratch (real worktree cleanup via stopThenDrop) -> 200.
    const discardRes = await routes.discardPost(
      jsonReq(`/api/scratch-runs/${runId}/discard`, "POST"),
      runCtx(runId),
    );

    expect(discardRes.status).toBe(200);

    // Missing runId, flow runId, and orphan scratch (missing scratch_runs row) -> 404 run_unavailable (EDGE-VIS-12).
    const missingRunId = randomUUID();
    const flowRunId = await seedRun(db, {
      projectId,
      runKind: "flow",
      status: "Running",
      createdByUserId: authorId,
    });
    const orphanScratchId = await seedRun(db, {
      projectId,
      runKind: "scratch",
      status: "Running",
      createdByUserId: authorId,
    });

    sessionState.userId = authorId;
    for (const badId of [missingRunId, flowRunId, orphanScratchId]) {
      await expectUnavailable404(
        await routes.detailGet(
          jsonReq(`/api/scratch-runs/${badId}`, "GET"),
          runCtx(badId),
        ),
      );
      await expectUnavailable404(
        await routes.commandsGet(
          jsonReq(`/api/scratch-runs/${badId}/commands`, "GET"),
          runCtx(badId),
        ),
      );
      await expectUnavailable404(
        await routes.stopPost(
          jsonReq(`/api/scratch-runs/${badId}/stop`, "POST"),
          runCtx(badId),
        ),
      );
      await expectUnavailable404(
        await routes.interruptPost(
          jsonReq(`/api/scratch-runs/${badId}/interrupt`, "POST"),
          runCtx(badId),
        ),
      );
      await expectUnavailable404(
        await routes.discardPost(
          jsonReq(`/api/scratch-runs/${badId}/discard`, "POST"),
          runCtx(badId),
        ),
      );
      await expectUnavailable404(
        await routes.recoverPost(
          jsonReq(`/api/scratch-runs/${badId}/recover`, "POST", {
            prompt: "nope",
          }),
          runCtx(badId),
        ),
      );
    }
  });

  it("a project peer only sees retained Scratch media while both conversation and repository access hold", async () => {
    const runId = await launchPrivateScratch();
    const { authorizeLivePreviewRun } = await import("@/lib/execution-host/live-preview-leases");
    const sha256 = "a".repeat(64);
    const { objectId, readMetadata } = await capturedObjectReader(runId, sha256);
    const captureId = randomUUID();
    const viewport = { width: 800, height: 600 };
    await db.insert(schema.scratchAttachments).values({
      id: captureId, runId, kind: "uploaded_file", value: objectId,
      fileName: "retained-frame.png", mimeType: "image/png", sha256,
      sourceProvenance: {
        kind: "live_preview_frame", leaseId: randomUUID(), sessionId: randomUUID(),
        frameId: randomUUID(), viewport, sha256,
      },
    });
    const readDetail = () => routes.detailGet(
      jsonReq(`/api/scratch-runs/${runId}`, "GET"), runCtx(runId),
    );
    const readLiveApplication = (userId: string) =>
      (db as unknown as Db).transaction((tx) => authorizeLivePreviewRun(tx, runId, userId));
    const setVisibility = async (visibility: "project" | "private") => {
      sessionState.userId = authorId;
      const response = await routes.visibilityPatch(
        jsonReq(`/api/scratch-runs/${runId}/visibility`, "PATCH", { visibility }),
        runCtx(runId),
      );
      expect(response.status).toBe(200);
      sessionState.userId = teammateId;
    };

    expect((await readMetadata()).status).toBe(200);
    sessionState.userId = teammateId;
    expect((await readMetadata()).status).toBe(404);
    await setVisibility("project");
    expect(await (await readDetail()).json()).toMatchObject({
      attachments: [{ id: captureId, livePreviewCapture: { viewport } }],
    });
    expect(await (await readMetadata()).json()).toMatchObject({ objectId, sha256 });
    await expect(readLiveApplication(teammateId))
      .resolves.toMatchObject({ id: runId });

    await setVisibility("private");
    await expectUnavailable404(await readDetail());
    expect((await readMetadata()).status).toBe(404);
    await setVisibility("project");
    sessionState.userId = viewerId;
    const boardOnly = await readDetail();
    expect(boardOnly.status).toBe(200);
    expect(await boardOnly.json()).toMatchObject({ attachments: [] });
    expect((await readMetadata()).status).toBe(404);
    await expect(readLiveApplication(viewerId))
      .rejects.toMatchObject({ details: { reason: "resource_unavailable" } });
  });

  it("compares witnessed files in the Changes tab of a legacy Scratch worktree", async () => {
    const runId = await launchPrivateScratch();
    const [{ GET: readDiff }, { GET: readMedia }] = await Promise.all([
      import("@/app/api/runs/[runId]/diff/route"),
      import("@/app/api/runs/[runId]/changes/media/route"),
    ]);
    const [workspace] = await db.select().from(schema.workspaces)
      .where(eq(schema.workspaces.runId, runId));
    if (workspace?.ownershipKind !== "legacy_path" || !workspace.worktreePath || !workspace.parentRepoPath)
      throw new Error("Fixture needs a legacy Scratch worktree");
    const worktree = await realpath(workspace.worktreePath);
    await db.update(schema.workspaces).set({
      worktreePath: worktree, parentRepoPath: await realpath(workspace.parentRepoPath),
    }).where(eq(schema.workspaces.id, workspace.id));
    const path = "README.md";
    await writeFile(join(worktree, path), "# legacy Scratch media\n");
    const read = (query: Record<string, string> = {}) => readMedia(
      jsonReq(`/api/runs/${runId}/changes/media?${new URLSearchParams({ path, ...query })}`, "GET"),
      runCtx(runId),
    );
    const openChanges = () => readDiff(jsonReq(`/api/runs/${runId}/diff`, "GET"), runCtx(runId));
    const diff = await openChanges();
    expect(diff.status).toBe(200);
    expect(await diff.json()).toMatchObject({ workspaceMedia: true, files: [{ path }] });
    const manifest = await read();
    expect(manifest.status).toBe(200);
    const selector = await manifest.json() as { workspaceId: string; witness: string };
    expect(selector).toMatchObject({ workspaceId: workspace.id, before: path, after: path });
    const witness = { workspaceId: selector.workspaceId, witness: selector.witness };
    const before = await read({ ...witness, side: "base" });
    expect(before.status).toBe(200);
    expect(await before.text()).toBe("# vis-routes\n");
    const after = await read({ ...witness, side: "worktree" });
    expect(after.status).toBe(200);
    expect(await after.text()).toBe("# legacy Scratch media\n");

    await writeFile(join(worktree, path), "# changed after preview\n");
    expect((await read({ ...witness, side: "worktree" })).status).toBe(409);

    sessionState.userId = teammateId;
    expect((await read()).status).toBe(404);
    await updateScratchRunVisibility({ db, runId, viewerUserId: authorId, visibility: "project" });
    expect((await read()).status).toBe(200);
    sessionState.userId = viewerId;
    const boardOnly = await openChanges();
    expect(boardOnly.status).toBe(200);
    expect(await boardOnly.json()).not.toHaveProperty("workspaceMedia");
    expect((await read()).status).toBe(404);
  });

  it("keeps a legacy Flow media comparison on its committed Run branch with a dirty checkout", async () => {
    const [{ GET: readDiff }, { GET: readMedia }] = await Promise.all([
      import("@/app/api/runs/[runId]/diff/route"),
      import("@/app/api/runs/[runId]/changes/media/route"),
    ]);
    const runId = await seedRun(db, { projectId, runKind: "flow", status: "NeedsInput" });
    const repo = await realpath(repoPath);
    const checkout = join(await realpath(tmpRoot), runId);
    const branch = `maister/review/${runId}`;
    const base = (await git(repo, "rev-parse", "main")).trim();
    await git(repo, "worktree", "add", "-q", "-b", branch, checkout, base);
    const workspaceId = await seedWorkspace(db, {
      projectId, runId, parentRepoPath: repo, worktreePath: checkout, branch, baseCommit: base,
    });
    const path = "README.md";
    const file = join(checkout, path);
    await writeFile(file, "# committed Flow media\n");
    await writeFile(join(checkout, ".gitignore"), "draft-only.txt\n");
    await git(checkout, "add", "--", path, ".gitignore");
    await git(checkout, "commit", "-q", "-m", "Update reviewed media");
    await writeFile(file, "# dirty Flow draft\n");
    await writeFile(join(checkout, "draft-only.txt"), "An ignored draft\n");

    sessionState.userId = authorId;
    const diff = await readDiff(jsonReq(`/api/runs/${runId}/diff?raw=1`, "GET"), runCtx(runId));
    expect(diff.status).toBe(200);
    expect(await diff.json()).toMatchObject({ workspaceMedia: true, diff: expect.stringContaining("+# committed Flow media") });
    const read = (query: Record<string, string> = {}) => readMedia(
      jsonReq(`/api/runs/${runId}/changes/media?${new URLSearchParams({ path, ...query })}`, "GET"),
      runCtx(runId),
    );
    const manifest = await read();
    expect(manifest.status).toBe(200);
    const { witness } = await manifest.json() as { witness: string };
    const after = await read({ workspaceId, witness, side: "worktree" });
    expect(after.status).toBe(200);
    expect(await after.text()).toBe("# committed Flow media\n");
    expect((await read({ path: "draft-only.txt" })).status).toBe(404);

    await git(checkout, "add", "--", path);
    await git(checkout, "commit", "-q", "-m", "Advance the reviewed branch");
    expect((await read({ workspaceId, witness, side: "worktree" })).status).toBe(409);
  });

  it("Suite B (EDGE-VIS-02, EDGE-VIS-03): demoted private author gets 200 read / 403 mutate; removed private author gets 404 run_unavailable", async () => {
    const tempAuthorId = randomUUID();

    await db.insert(schema.users).values({
      id: tempAuthorId,
      email: `temp-${tempAuthorId}@example.test`,
      name: "Temp Author",
      role: "member",
      accountStatus: "active",
      mustChangePassword: false,
    });
    await db.insert(schema.projectMembers).values({
      projectId,
      userId: tempAuthorId,
      role: "member",
    });

    const runId = await launchPrivateScratch({
      userId: tempAuthorId,
      name: "Temp Private Scratch",
    });
    const captureId = randomUUID();
    const viewport = { width: 800, height: 600 };
    const sha256 = "a".repeat(64);
    const { objectId, readMetadata } = await capturedObjectReader(runId, sha256);
    await db.insert(schema.scratchAttachments).values({
      id: captureId,
      runId,
      kind: "uploaded_file",
      value: objectId,
      fileName: "layout.png",
      mimeType: "image/png",
      sha256,
      sourceProvenance: {
        kind: "live_preview_frame",
        leaseId: randomUUID(),
        sessionId: randomUUID(),
        frameId: randomUUID(),
        viewport,
        sha256,
      },
    });
    const readDetail = () => routes.detailGet(
      jsonReq(`/api/scratch-runs/${runId}`, "GET"), runCtx(runId),
    );
    const beforeDemotion = await readDetail();
    expect(beforeDemotion.status).toBe(200);
    expect(await beforeDemotion.json()).toMatchObject({
      attachments: [{ id: captureId, livePreviewCapture: { viewport } }],
    });
    expect(await (await readMetadata()).json()).toMatchObject({ objectId, sha256 });

    // Demote to viewer -> EDGE-VIS-03
    await db
      .update(schema.projectMembers)
      .set({ role: "viewer" })
      .where(
        and(
          eq(schema.projectMembers.projectId, projectId),
          eq(schema.projectMembers.userId, tempAuthorId),
        ),
      );

    sessionState.userId = tempAuthorId;
    const afterDemotion = await readDetail();
    expect(afterDemotion.status).toBe(200);
    expect(await afterDemotion.json()).toMatchObject({ attachments: [] });
    expect((await readMetadata()).status).toBe(404);
    expect(
      (
        await routes.commandsGet(
          jsonReq(`/api/scratch-runs/${runId}/commands`, "GET"),
          runCtx(runId),
        )
      ).status,
    ).toBe(200);

    for (const res of [
      await routes.detailPatch(
        jsonReq(`/api/scratch-runs/${runId}`, "PATCH", { name: "New" }),
        runCtx(runId),
      ),
      await routes.visibilityPatch(
        jsonReq(`/api/scratch-runs/${runId}/visibility`, "PATCH", {
          visibility: "project",
        }),
        runCtx(runId),
      ),
      await routes.messagesPost(
        jsonReq(`/api/scratch-runs/${runId}/messages`, "POST", {
          content: "hi",
          attachments: [],
        }),
        runCtx(runId),
      ),
      await routes.interruptPost(
        jsonReq(`/api/scratch-runs/${runId}/interrupt`, "POST"),
        runCtx(runId),
      ),
      await routes.stopPost(
        jsonReq(`/api/scratch-runs/${runId}/stop`, "POST"),
        runCtx(runId),
      ),
      await routes.discardPost(
        jsonReq(`/api/scratch-runs/${runId}/discard`, "POST"),
        runCtx(runId),
      ),
      await routes.recoverPost(
        jsonReq(`/api/scratch-runs/${runId}/recover`, "POST", {
          prompt: "recover",
        }),
        runCtx(runId),
      ),
    ]) {
      expect(res.status).toBe(403);
      expect(((await res.json()) as { code?: string }).code).toBe(
        "UNAUTHORIZED",
      );
    }

    // Remove from project_members -> EDGE-VIS-02 (all routes return 404 run_unavailable)
    await db
      .delete(schema.projectMembers)
      .where(
        and(
          eq(schema.projectMembers.projectId, projectId),
          eq(schema.projectMembers.userId, tempAuthorId),
        ),
      );

    await expectUnavailable404(
      await routes.detailGet(
        jsonReq(`/api/scratch-runs/${runId}`, "GET"),
        runCtx(runId),
      ),
    );
    await expectUnavailable404(
      await routes.commandsGet(
        jsonReq(`/api/scratch-runs/${runId}/commands`, "GET"),
        runCtx(runId),
      ),
    );
    await expectUnavailable404(
      await routes.visibilityPatch(
        jsonReq(`/api/scratch-runs/${runId}/visibility`, "PATCH", {
          visibility: "project",
        }),
        runCtx(runId),
      ),
    );
    await expectUnavailable404(
      await routes.stopPost(
        jsonReq(`/api/scratch-runs/${runId}/stop`, "POST"),
        runCtx(runId),
      ),
    );
  });

  it("requires same-origin authority before changing visibility or linking a task", async () => {
    const runId = await launchPrivateScratch();
    const taskId = randomUUID();

    await db.insert(schema.tasks).values({
      id: taskId,
      projectId,
      number: 901,
      title: "Same-origin task",
      prompt: "Review",
    });

    for (const [handler, route, method, payload] of [
      [
        routes.visibilityPatch,
        "visibility",
        "PATCH",
        { visibility: "project" },
      ],
      [routes.linkTaskPost, "link-task", "POST", { taskId }],
    ] as const) {
      const res = await handler(
        new NextRequest(`http://localhost/api/scratch-runs/${runId}/${route}`, {
          method,
          headers: {
            "content-type": "application/json",
            origin: "https://foreign.example",
          },
          body: JSON.stringify(payload),
        }),
        runCtx(runId),
      );

      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({
        code: "UNAUTHORIZED",
        details: { reason: "launch_interactive_origin_required" },
      });
    }
    const row = await testDatabase.pool.query(
      "SELECT visibility, linked_task_id FROM scratch_runs WHERE run_id = $1",
      [runId],
    );

    expect(row.rows).toEqual([{ visibility: "private", linked_task_id: null }]);
  });

  it("admin stops an assigned private Scratch session and releases its execution assignment", async () => {
    const runId = await launchPrivateScratch();
    const before = fake.callsOf("deleteSession").length;

    sessionState.userId = globalAdminId;
    setDefaultTransportForTests(hosts.transport);
    try {
      const stopped = await routes.adminStopPost(
        jsonReq(`/api/admin/execution-host/slots/${runId}/stop`, "POST"),
        runCtx(runId),
      );

      expect(stopped.status, await stopped.clone().text()).toBe(200);
      expect(await stopped.json()).toEqual({
        ok: true,
        runId,
        runStatus: "Review",
        supervisorStopped: true,
      });
      expect(fake.callsOf("deleteSession")).toHaveLength(before + 1);
      const claims = await testDatabase.pool.query<{ state: string }>(
        "SELECT state FROM execution_assignments WHERE run_id = $1",
        [runId],
      );

      expect(claims.rows).toEqual([{ state: "released" }]);
    } finally {
      setDefaultTransportForTests(null);
    }
  });

  it("Suite C (VIS-03, VIS-13, VIS-14, EDGE-VIS-06, EDGE-VIS-07): PATCH /visibility shares, denies non-author, hides, and blocks linked/material scratches", async () => {
    const runId = await launchPrivateScratch({ name: "Shared Transition" });

    // Author shares private -> project
    sessionState.userId = authorId;
    const shareRes = await routes.visibilityPatch(
      jsonReq(`/api/scratch-runs/${runId}/visibility`, "PATCH", {
        visibility: "project",
      }),
      runCtx(runId),
    );

    expect(shareRes.status).toBe(200);
    const shareBody = (await shareRes.json()) as {
      ok: boolean;
      runId: string;
      visibility: string;
      visibilityChangedAt: string | null;
      visibilityChangedBy: string | null;
    };

    expect(shareBody).toMatchObject({
      ok: true,
      runId,
      visibility: "project",
      visibilityChangedBy: authorId,
    });
    expect(shareBody.visibilityChangedAt).toBeTruthy();

    // Teammate immediately reads and posts to project scratch.
    sessionState.userId = teammateId;
    const teamGet = await routes.detailGet(
      jsonReq(`/api/scratch-runs/${runId}`, "GET"),
      runCtx(runId),
    );

    expect(teamGet.status).toBe(200);
    const teamGetBody = (await teamGet.json()) as {
      run: { isOwn?: boolean };
      scratch: { visibility?: string };
    };

    expect(teamGetBody.run.isOwn).toBe(false);
    expect(teamGetBody.scratch.visibility).toBe("project");

    expect(
      (
        await routes.commandsGet(
          jsonReq(`/api/scratch-runs/${runId}/commands`, "GET"),
          runCtx(runId),
        )
      ).status,
    ).toBe(200);

    await db
      .update(schema.scratchRuns)
      .set({ dialogStatus: "Running" })
      .where(eq(schema.scratchRuns.runId, runId));
    expect(
      (
        await routes.messagesPost(
          jsonReq(`/api/scratch-runs/${runId}/messages`, "POST", {
            content: "Teammate input",
            attachments: [],
          }),
          runCtx(runId),
        )
      ).status,
    ).toBe(202);

    // Non-author teammate AND globalAdmin on project scratch -> 403 scratch_visibility_author_only
    for (const actorId of [teammateId, globalAdminId]) {
      sessionState.userId = actorId;
      const denyRes = await routes.visibilityPatch(
        jsonReq(`/api/scratch-runs/${runId}/visibility`, "PATCH", {
          visibility: "private",
        }),
        runCtx(runId),
      );

      expect(denyRes.status).toBe(403);
      expect(await denyRes.json()).toMatchObject({
        code: "UNAUTHORIZED",
        details: { reason: "scratch_visibility_author_only" },
      });
    }

    // Author hides project -> private; teammate & globalAdmin immediately get 404.
    sessionState.userId = authorId;
    const hideRes = await routes.visibilityPatch(
      jsonReq(`/api/scratch-runs/${runId}/visibility`, "PATCH", {
        visibility: "private",
      }),
      runCtx(runId),
    );

    expect(hideRes.status).toBe(200);

    for (const actorId of [teammateId, globalAdminId]) {
      sessionState.userId = actorId;
      await expectUnavailable404(
        await routes.detailGet(
          jsonReq(`/api/scratch-runs/${runId}`, "GET"),
          runCtx(runId),
        ),
      );
    }

    // Invalid payload -> 400 CONFIG
    sessionState.userId = authorId;
    const badRes = await routes.visibilityPatch(
      jsonReq(`/api/scratch-runs/${runId}/visibility`, "PATCH", {
        visibility: "public",
      }),
      runCtx(runId),
    );

    expect(badRes.status).toBe(400);
    expect(((await badRes.json()) as { code?: string }).code).toBe("CONFIG");

    // Linked scratch and material-referenced scratch refuse project -> private with 409 scratch_linked_to_task
    const taskId = randomUUID();

    await db.insert(schema.tasks).values({
      id: taskId,
      projectId,
      number: 5002,
      title: "Linked Task",
      prompt: "Body",
    });

    await db
      .update(schema.scratchRuns)
      .set({ visibility: "project", linkedTaskId: taskId })
      .where(eq(schema.scratchRuns.runId, runId));

    const linkedDeny = await routes.visibilityPatch(
      jsonReq(`/api/scratch-runs/${runId}/visibility`, "PATCH", {
        visibility: "private",
      }),
      runCtx(runId),
    );

    expect(linkedDeny.status).toBe(409);
    expect(await linkedDeny.json()).toMatchObject({
      code: "CONFLICT",
      details: { reason: "scratch_linked_to_task" },
    });

    const materialRunId = await launchPrivateScratch({ name: "Material Run" });

    await db
      .update(schema.scratchRuns)
      .set({ visibility: "project" })
      .where(eq(schema.scratchRuns.runId, materialRunId));
    await db.insert(schema.productTaskMaterials).values({
      id: randomUUID(),
      taskId,
      runId: materialRunId,
      kind: "discussion",
      fingerprint: "b".repeat(64),
      discussion: [{ id: "m1", role: "user", content: "note" }],
    });

    const materialDeny = await routes.visibilityPatch(
      jsonReq(`/api/scratch-runs/${materialRunId}/visibility`, "PATCH", {
        visibility: "private",
      }),
      runCtx(materialRunId),
    );

    expect(materialDeny.status).toBe(409);
    expect(await materialDeny.json()).toMatchObject({
      code: "CONFLICT",
      details: { reason: "scratch_linked_to_task" },
    });
  });

  it("Suite D (VIS-15, EDGE-VIS-08): POST /link-task promotes private->project atomically, handles idempotency, different-task 409, cross-project 409, and 400 CONFIG", async () => {
    const taskA = randomUUID();
    const taskB = randomUUID();
    const foreignTask = randomUUID();

    await db.insert(schema.tasks).values([
      { id: taskA, projectId, number: 5003, title: "Task A", prompt: "A" },
      { id: taskB, projectId, number: 5004, title: "Task B", prompt: "B" },
      {
        id: foreignTask,
        projectId: otherProjectId,
        number: 1,
        title: "Foreign Task",
        prompt: "F",
      },
    ]);

    const runId = await launchPrivateScratch({ name: "Link Target" });

    sessionState.userId = authorId;

    // Cross-project task fails 409 PRECONDITION and leaves visibility private.
    const foreignRes = await routes.linkTaskPost(
      jsonReq(`/api/scratch-runs/${runId}/link-task`, "POST", {
        taskId: foreignTask,
      }),
      runCtx(runId),
    );

    expect(foreignRes.status).toBe(409);
    expect(((await foreignRes.json()) as { code?: string }).code).toBe(
      "PRECONDITION",
    );

    sessionState.userId = teammateId;
    await expectUnavailable404(
      await routes.detailGet(
        jsonReq(`/api/scratch-runs/${runId}`, "GET"),
        runCtx(runId),
      ),
    );
    await expectUnavailable404(
      await routes.linkTaskPost(
        jsonReq(`/api/scratch-runs/${runId}/link-task`, "POST", {
          taskId: taskA,
          confirmShare: true,
        }),
        runCtx(runId),
      ),
    );

    // Invalid payload -> 400 CONFIG
    sessionState.userId = authorId;
    const badRes = await routes.linkTaskPost(
      jsonReq(`/api/scratch-runs/${runId}/link-task`, "POST", {
        taskId: "not-a-uuid",
      }),
      runCtx(runId),
    );

    expect(badRes.status).toBe(400);
    expect(((await badRes.json()) as { code?: string }).code).toBe("CONFIG");

    const unconfirmed = await routes.linkTaskPost(
      jsonReq(`/api/scratch-runs/${runId}/link-task`, "POST", {
        taskId: taskA,
      }),
      runCtx(runId),
    );

    expect(unconfirmed.status).toBe(409);
    expect(await unconfirmed.json()).toMatchObject({
      code: "CONFLICT",
      details: { reason: "scratch_share_confirmation_required" },
    });

    // Author links private scratch to taskA -> 200 + promotes visibility.
    const linkRes = await routes.linkTaskPost(
      jsonReq(`/api/scratch-runs/${runId}/link-task`, "POST", {
        taskId: taskA,
        confirmShare: true,
      }),
      runCtx(runId),
    );

    expect(linkRes.status).toBe(200);
    expect(await linkRes.json()).toEqual({
      ok: true,
      runId,
      linkedTaskId: taskA,
      alreadyLinked: false,
      promotedVisibility: true,
      visibility: "project",
    });
    const [linked] = await db
      .select({
        visibility: schema.scratchRuns.visibility,
        linkedTaskId: schema.scratchRuns.linkedTaskId,
        changedBy: schema.scratchRuns.visibilityChangedBy,
        changedAt: schema.scratchRuns.visibilityChangedAt,
      })
      .from(schema.scratchRuns)
      .where(eq(schema.scratchRuns.runId, runId));

    expect(linked).toEqual({
      visibility: "project",
      linkedTaskId: taskA,
      changedBy: authorId,
      changedAt: expect.any(Date),
    });

    // Teammate now has 200 access.
    sessionState.userId = teammateId;
    expect(
      (
        await routes.detailGet(
          jsonReq(`/api/scratch-runs/${runId}`, "GET"),
          runCtx(runId),
        )
      ).status,
    ).toBe(200);

    // Re-linking taskA -> 200 idempotent.
    const replayRes = await routes.linkTaskPost(
      jsonReq(`/api/scratch-runs/${runId}/link-task`, "POST", {
        taskId: taskA,
      }),
      runCtx(runId),
    );

    expect(replayRes.status).toBe(200);
    expect(await replayRes.json()).toEqual({
      ok: true,
      runId,
      linkedTaskId: taskA,
      alreadyLinked: true,
      promotedVisibility: false,
      visibility: "project",
    });

    // Linking different taskB -> 409 scratch_already_linked.
    sessionState.userId = authorId;
    const conflictRes = await routes.linkTaskPost(
      jsonReq(`/api/scratch-runs/${runId}/link-task`, "POST", {
        taskId: taskB,
      }),
      runCtx(runId),
    );

    expect(conflictRes.status).toBe(409);
    expect(await conflictRes.json()).toMatchObject({
      code: "CONFLICT",
      details: { reason: "scratch_already_linked" },
    });
  });

  it("Suite E (EDGE-VIS-04): POST /api/scratch-runs rejects { visibility: 'private', linkedTaskId } with 409 PRECONDITION and details.reason", async () => {
    const taskId = randomUUID();

    await db.insert(schema.tasks).values({
      id: taskId,
      projectId,
      number: 5005,
      title: "Launch Conflict Task",
      prompt: "Body",
    });

    sessionState.userId = authorId;
    const res = await routes.launchPost(
      jsonReq("/api/scratch-runs", "POST", {
        projectId,
        baseBranch: "main",
        visibility: "private",
        linkedTaskId: taskId,
      }),
    );

    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({
      code: "PRECONDITION",
      details: { reason: "linked_task_requires_project_visibility" },
    });
  });
});
