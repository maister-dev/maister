import type { ExecutionHosts } from "@/lib/execution-host";
import type { NextRequest } from "next/server";
import type { StartedPostgresTestDb } from "@/test-support/pg-container";

import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

import {
  testPlatformRunnerRow,
  testRunnerSnapshot,
} from "@/lib/__tests__/runner-fixtures";
import * as schemaModule from "@/lib/db/schema";
import { resetResolverForTests } from "@/lib/execution-host/resolver";
import { issueToken } from "@/lib/tokens/issue";
import { loadRetainedResultForUser } from "@/lib/run-results/retained-result";
import {
  acknowledgeOperationalRoute,
  recheckOperationalContinuationRoute,
  retryOperationalRoute,
} from "@/lib/runs/operational-route";
import {
  seedProjectRow,
  seedRun,
  seedScratchRun,
} from "@/test-support/execution-host-seed";
import {
  createFakeExecutionHost,
  fakeExecutionHosts,
  type FakeExecutionHost,
} from "@/test-support/fake-execution-host";
import { startMainPostgresTestDb } from "@/test-support/pg-container";
import {
  readyExecutionHostCapabilities,
  readySupervisorHealth,
} from "@/test-support/supervisor-health-fixture";

const execFileAsync = promisify(execFile);
const schema = schemaModule as unknown as Record<string, any>;

const sessionState = vi.hoisted(() => ({
  userId: null as string | null,
}));

const supervisorMock = vi.hoisted(() => ({
  checkSupervisorHealth: vi.fn(async () => readySupervisorHealth()),
  getExecutionHostCapabilities: vi.fn(async () =>
    readyExecutionHostCapabilities(),
  ),
  createSession: vi.fn(async () => ({
    sessionId: "sup-sess-1",
    acpSessionId: "acp-sess-1",
  })),
  deliverPermission: vi.fn(async () => ({ ok: true })),
  deleteSession: vi.fn(async () => ({ ok: true })),
  cancelSession: vi.fn(async () => ({ ok: true })),
}));

vi.mock("@/auth", () => ({
  auth: async () =>
    sessionState.userId ? { user: { id: sessionState.userId } } : null,
  signIn: vi.fn(),
  signOut: vi.fn(),
  handlers: {},
}));

vi.mock("@/lib/db/client", () => ({
  getDb: () => db,
  closeDb: async () => {},
}));

vi.mock("@/lib/supervisor-client", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/lib/supervisor-client")>();

  return {
    ...actual,
    ...supervisorMock,
  };
});

let testDatabase: StartedPostgresTestDb;
let db: StartedPostgresTestDb["db"];
let fake: FakeExecutionHost;
let _hosts: ExecutionHosts;
let tmpRoot: string;
let repoPath: string;
let worktreePath: string;
const savedEnv: Record<string, string | undefined> = {};

// Route handlers loaded in beforeAll (per web/CLAUDE.md rule)
let diffGet: typeof import("@/app/api/runs/[runId]/diff/route").GET;
let filesGet: typeof import("@/app/api/runs/[runId]/files/route").GET;
let transcriptGet: typeof import("@/app/api/runs/[runId]/transcript/route").GET;
let changeSummaryGet: typeof import("@/app/api/runs/[runId]/change-summary/route").GET;
let costSummaryGet: typeof import("@/app/api/runs/[runId]/cost-summary/route").GET;
let peekGet: typeof import("@/app/api/runs/[runId]/peek/route").GET;
let childrenGet: typeof import("@/app/api/runs/[runId]/children/route").GET;
let hitlRespondPost: typeof import("@/app/api/runs/[runId]/hitl/[hitlRequestId]/respond/route").POST;
let activityPost: typeof import("@/app/api/runs/[runId]/activity/route").POST;
let reviewCommentsGet: typeof import("@/app/api/runs/[runId]/review-comments/route").GET;
let promotionHoldPut: typeof import("@/app/api/runs/[runId]/promotion-hold/route").PUT;
let gitStateGet: typeof import("@/app/api/runs/[runId]/git-state/route").GET;
let streamGet: typeof import("@/app/api/runs/[runId]/stream/route").GET;
let abandonPost: typeof import("@/app/api/runs/[runId]/abandon/route").POST;

let extRunGet: typeof import("@/app/api/v1/ext/runs/[runId]/route").GET;
let extRunActivityGet: typeof import("@/app/api/v1/ext/runs/[runId]/activity/route").GET;
let extRunHitlGet: typeof import("@/app/api/v1/ext/runs/[runId]/hitl/route").GET;
let extHitlRespondPost: typeof import("@/app/api/v1/ext/runs/[runId]/hitl/[hitlRequestId]/respond/route").POST;
let extOperatorMsgPost: typeof import("@/app/api/v1/ext/runs/[runId]/operator-message/route").POST;
let extRunStopPost: typeof import("@/app/api/v1/ext/runs/[runId]/stop/route").POST;
let extRunDiscardPost: typeof import("@/app/api/v1/ext/runs/[runId]/discard/route").POST;
let extRunRecoverPost: typeof import("@/app/api/v1/ext/runs/[runId]/recover/route").POST;
let extActivityGet: typeof import("@/app/api/v1/ext/activity/route").GET;

const authorId = randomUUID();
const memberId = randomUUID();
const viewerId = randomUUID();
const globalAdminId = randomUUID();
const runnerId = randomUUID();

let projectId: string;
let privateRunId: string;
let privateHitlId: string;
let projectScratchRunId: string;
let orphanScratchRunId: string;
let parentFlowRunId: string;
let privateChildScratchId: string;

let authorPersonalGlobalToken: string;
let authorPersonalProjectToken: string;
let memberPersonalProjectToken: string;
let adminPersonalProjectToken: string;
let projectServiceToken: string;

async function git(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", ["-C", cwd, ...args]);

  return stdout;
}

function makeJsonReq(
  url: string,
  method: "GET" | "POST" | "PUT" | "DELETE",
  opts: {
    body?: unknown;
    token?: string;
    headers?: Record<string, string>;
  } = {},
): NextRequest {
  const { NextRequest: NextRequestCtor } =
    require("next/server") as typeof import("next/server");

  const headers = new Headers(opts.headers);

  if (opts.token) {
    headers.set("authorization", `Bearer ${opts.token}`);
  }
  if (opts.body !== undefined) {
    headers.set("content-type", "application/json");
  }

  return new NextRequestCtor(url, {
    method,
    headers,
    ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
  });
}

async function expectRunUnavailable404(res: Response): Promise<void> {
  expect(res.status).toBe(404);
  const body = (await res.json()) as {
    code?: string;
    reason?: string;
    details?: { reason?: string };
  };

  expect(body.code).toBe("PRECONDITION");
  expect(body.details?.reason ?? body.reason).toBe("run_unavailable");
}

beforeAll(async () => {
  testDatabase = await startMainPostgresTestDb({
    databaseName: "runs_and_ext_visibility",
  });
  db = testDatabase.db;

  tmpRoot = await mkdtemp(join(tmpdir(), "runs-ext-vis-"));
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
  process.env.MAISTER_MAX_CONCURRENT_RUNS = "6";

  repoPath = join(tmpRoot, "repo");
  await mkdir(repoPath, { recursive: true });
  await execFileAsync("git", ["init", "-q", "-b", "main", repoPath]);
  await git(repoPath, "config", "user.email", "vis@test.local");
  await git(repoPath, "config", "user.name", "Vis Test");
  await git(repoPath, "config", "commit.gpgsign", "false");
  await writeFile(join(repoPath, "README.md"), "# vis\n");
  await git(repoPath, "add", "-A");
  await git(repoPath, "commit", "-q", "-m", "init");

  const proj = await seedProjectRow(db, {
    slug: "runs-ext-vis-proj",
    repoPath,
  });

  projectId = proj.id;

  await db.insert(schema.users).values([
    {
      id: authorId,
      email: `author-${authorId}@example.test`,
      name: "Author",
      role: "member",
      accountStatus: "active",
      mustChangePassword: false,
    },
    {
      id: memberId,
      email: `member-${memberId}@example.test`,
      name: "Member",
      role: "member",
      accountStatus: "active",
      mustChangePassword: false,
    },
    {
      id: viewerId,
      email: `viewer-${viewerId}@example.test`,
      name: "Viewer",
      role: "viewer",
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
  ]);

  await db.insert(schema.projectMembers).values([
    { projectId, userId: authorId, role: "member" },
    { projectId, userId: memberId, role: "member" },
    { projectId, userId: viewerId, role: "viewer" },
  ]);

  await db
    .insert(schema.platformAcpRunners)
    .values(testPlatformRunnerRow(runnerId, "claude"));

  resetResolverForTests();
  fake = createFakeExecutionHost();
  ({ hosts: _hosts } = await fakeExecutionHosts(db, { fake }));

  // Create real worktree for private scratch so diff/files/git-state work for author
  privateRunId = randomUUID();
  const branch = `maister/scratch-${privateRunId.slice(0, 8)}`;

  worktreePath = join(tmpRoot, "worktrees", privateRunId);
  await mkdir(join(tmpRoot, "worktrees"), { recursive: true });
  await git(repoPath, "worktree", "add", "-b", branch, worktreePath, "main");
  await writeFile(
    join(worktreePath, "secret-notes.md"),
    "TOP_SECRET_AUTHOR_FILE\n",
  );
  await git(worktreePath, "add", "-A");
  await git(worktreePath, "commit", "-q", "-m", "private change");

  await db.insert(schema.runs).values({
    id: privateRunId,
    projectId,
    runKind: "scratch",
    status: "NeedsInput",
    executionDataPlaneMode: "canonical_events_v1",
    flowVersion: "scratch",
    flowRevision: "manual",
    createdByUserId: authorId,
    runnerId,
    capabilityAgent: "claude",
    runnerSnapshot: testRunnerSnapshot(runnerId, "claude"),
  });

  await db.insert(schema.scratchRuns).values({
    runId: privateRunId,
    projectId,
    name: "PRIVATE_CANARY_TITLE",
    initialPrompt: "PRIVATE_CANARY_PROMPT",
    baseBranch: "main",
    baseCommit: (await git(repoPath, "rev-parse", "HEAD")).trim(),
    dialogStatus: "NeedsInput",
    createdByUserId: authorId,
    visibility: "private",
  });

  await db.insert(schema.workspaces).values({
    id: randomUUID(),
    runId: privateRunId,
    projectId,
    branch,
    worktreePath,
    parentRepoPath: repoPath,
  });

  await db.insert(schema.runMessages).values({
    id: randomUUID(),
    runId: privateRunId,
    sequence: 0,
    role: "user",
    content: "PRIVATE_CANARY_PROMPT",
    promptDispatchKey: null,
  });

  privateHitlId = randomUUID();
  await db.insert(schema.hitlRequests).values({
    id: privateHitlId,
    runId: privateRunId,
    stepId: "scratch",
    kind: "permission",
    prompt: "PRIVATE_PERMISSION_PROMPT",
    schema: {
      requestId: "req-priv-1",
      supervisorSessionId: "sup-sess-1",
      options: [{ optionId: "allow_once", label: "Allow once" }],
    },
  });

  await db.insert(schema.domainEvents).values({
    projectId,
    runId: privateRunId,
    kind: "run.needs_input",
    actorType: "user",
    actorId: authorId,
    payload: {
      hitlRequestId: privateHitlId,
      kind: "permission",
      stepId: "scratch",
    },
    occurredAt: new Date(),
  });

  // Seed a project-visible scratch + an orphan scratch (EDGE-VIS-12)
  const shared = await seedScratchRun(db, {
    projectId,
    createdByUserId: authorId,
    visibility: "project",
    status: "Running",
    dialogStatus: "Running",
    name: "SHARED_PROJECT_SCRATCH",
  });

  projectScratchRunId = shared.runId;

  orphanScratchRunId = await seedRun(db, {
    projectId,
    runKind: "scratch",
    createdByUserId: authorId,
    status: "Running",
  });

  // Seed a parent flow run + private child scratch run for peek/children checks
  parentFlowRunId = await seedRun(db, {
    projectId,
    runKind: "flow",
    createdByUserId: authorId,
    status: "Running",
  });

  privateChildScratchId = randomUUID();
  await db.insert(schema.runs).values({
    id: privateChildScratchId,
    projectId,
    runKind: "scratch",
    status: "Running",
    executionDataPlaneMode: "canonical_events_v1",
    flowVersion: "scratch",
    flowRevision: "manual",
    createdByUserId: authorId,
    parentRunId: parentFlowRunId,
    rootRunId: parentFlowRunId,
    runnerId,
    capabilityAgent: "claude",
    runnerSnapshot: testRunnerSnapshot(runnerId, "claude"),
  });
  await db.insert(schema.scratchRuns).values({
    runId: privateChildScratchId,
    projectId,
    name: "PRIVATE_CHILD_SCRATCH",
    initialPrompt: "PRIVATE_CHILD_PROMPT",
    baseBranch: "main",
    baseCommit: "abc1234",
    dialogStatus: "Running",
    createdByUserId: authorId,
    visibility: "private",
  });

  // Issue tokens
  const allScopes = [
    "runs:read",
    "runs:message",
    "runs:cancel",
    "runs:recover",
    "hitl:read",
    "hitl:respond",
    "hitl:respond:human",
  ] as const;

  authorPersonalGlobalToken = (
    await issueToken(
      {
        projectId: null,
        name: "author-global",
        tokenKind: "user",
        ownerUserId: authorId,
        scopes: [...allScopes],
      },
      db,
    )
  ).secret;

  authorPersonalProjectToken = (
    await issueToken(
      {
        projectId,
        name: "author-proj",
        tokenKind: "user",
        ownerUserId: authorId,
        scopes: [...allScopes],
      },
      db,
    )
  ).secret;

  memberPersonalProjectToken = (
    await issueToken(
      {
        projectId,
        name: "member-proj",
        tokenKind: "user",
        ownerUserId: memberId,
        scopes: [...allScopes],
      },
      db,
    )
  ).secret;

  adminPersonalProjectToken = (
    await issueToken(
      {
        projectId,
        name: "admin-proj",
        tokenKind: "user",
        ownerUserId: globalAdminId,
        scopes: [...allScopes],
      },
      db,
    )
  ).secret;

  projectServiceToken = (
    await issueToken(
      {
        projectId,
        name: "project-svc",
        tokenKind: "project",
        ownerUserId: null,
        scopes: [...allScopes],
      },
      db,
    )
  ).secret;

  // Load routes in beforeAll
  diffGet = (await import("@/app/api/runs/[runId]/diff/route")).GET;
  filesGet = (await import("@/app/api/runs/[runId]/files/route")).GET;
  transcriptGet = (await import("@/app/api/runs/[runId]/transcript/route")).GET;
  changeSummaryGet = (
    await import("@/app/api/runs/[runId]/change-summary/route")
  ).GET;
  costSummaryGet = (await import("@/app/api/runs/[runId]/cost-summary/route"))
    .GET;
  peekGet = (await import("@/app/api/runs/[runId]/peek/route")).GET;
  childrenGet = (await import("@/app/api/runs/[runId]/children/route")).GET;
  hitlRespondPost = (
    await import("@/app/api/runs/[runId]/hitl/[hitlRequestId]/respond/route")
  ).POST;
  activityPost = (await import("@/app/api/runs/[runId]/activity/route")).POST;
  reviewCommentsGet = (
    await import("@/app/api/runs/[runId]/review-comments/route")
  ).GET;
  promotionHoldPut = (
    await import("@/app/api/runs/[runId]/promotion-hold/route")
  ).PUT;
  gitStateGet = (await import("@/app/api/runs/[runId]/git-state/route")).GET;
  streamGet = (await import("@/app/api/runs/[runId]/stream/route")).GET;
  abandonPost = (await import("@/app/api/runs/[runId]/abandon/route")).POST;

  extRunGet = (await import("@/app/api/v1/ext/runs/[runId]/route")).GET;
  extRunActivityGet = (
    await import("@/app/api/v1/ext/runs/[runId]/activity/route")
  ).GET;
  extRunHitlGet = (await import("@/app/api/v1/ext/runs/[runId]/hitl/route"))
    .GET;
  extHitlRespondPost = (
    await import("@/app/api/v1/ext/runs/[runId]/hitl/[hitlRequestId]/respond/route")
  ).POST;
  extOperatorMsgPost = (
    await import("@/app/api/v1/ext/runs/[runId]/operator-message/route")
  ).POST;
  extRunStopPost = (await import("@/app/api/v1/ext/runs/[runId]/stop/route"))
    .POST;
  extRunDiscardPost = (
    await import("@/app/api/v1/ext/runs/[runId]/discard/route")
  ).POST;
  extRunRecoverPost = (
    await import("@/app/api/v1/ext/runs/[runId]/recover/route")
  ).POST;
  extActivityGet = (await import("@/app/api/v1/ext/activity/route")).GET;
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

beforeEach(() => {
  sessionState.userId = null;
  vi.clearAllMocks();
});

describe("Shared /api/runs/[runId]/** scratch visibility (VIS-04, VIS-05, EDGE-VIS-01, EDGE-VIS-12)", () => {
  it("allows author on own private scratch across read/diff/files/transcript/peek/git-state/stream routes", async () => {
    sessionState.userId = authorId;
    const params = Promise.resolve({ runId: privateRunId });

    expect(
      (
        await diffGet(
          makeJsonReq(`http://localhost/api/runs/${privateRunId}/diff`, "GET"),
          { params },
        )
      ).status,
    ).toBe(200);

    expect(
      (
        await filesGet(
          makeJsonReq(`http://localhost/api/runs/${privateRunId}/files`, "GET"),
          { params },
        )
      ).status,
    ).toBe(200);

    expect(
      (
        await transcriptGet(
          makeJsonReq(
            `http://localhost/api/runs/${privateRunId}/transcript`,
            "GET",
          ),
          { params },
        )
      ).status,
    ).toBe(200);

    expect(
      (
        await changeSummaryGet(
          makeJsonReq(
            `http://localhost/api/runs/${privateRunId}/change-summary`,
            "GET",
          ),
          { params },
        )
      ).status,
    ).toBe(200);

    expect(
      (
        await costSummaryGet(
          makeJsonReq(
            `http://localhost/api/runs/${privateRunId}/cost-summary`,
            "GET",
          ),
          { params },
        )
      ).status,
    ).toBe(200);

    expect(
      (
        await peekGet(
          makeJsonReq(
            `http://localhost/api/runs/${parentFlowRunId}/peek?selected=${privateChildScratchId}`,
            "GET",
          ),
          { params: Promise.resolve({ runId: parentFlowRunId }) },
        )
      ).status,
    ).toBe(200);

    const childrenRes = await childrenGet(
      makeJsonReq(
        `http://localhost/api/runs/${parentFlowRunId}/children`,
        "GET",
      ),
      { params: Promise.resolve({ runId: parentFlowRunId }) },
    );

    expect(childrenRes.status).toBe(200);
    const childrenJson = (await childrenRes.json()) as {
      items: { runId: string }[];
    };

    expect(childrenJson.items.map((c) => c.runId)).toContain(
      privateChildScratchId,
    );

    expect(
      (
        await reviewCommentsGet(
          makeJsonReq(
            `http://localhost/api/runs/${privateRunId}/review-comments`,
            "GET",
          ),
          { params },
        )
      ).status,
    ).toBe(200);

    expect(
      (
        await promotionHoldPut(
          makeJsonReq(
            `http://localhost/api/runs/${privateRunId}/promotion-hold`,
            "PUT",
            { body: { reason: "vis-check" } },
          ),
          { params },
        )
      ).status,
    ).toBe(200);

    expect(
      (
        await gitStateGet(
          makeJsonReq(
            `http://localhost/api/runs/${privateRunId}/git-state`,
            "GET",
          ),
          { params },
        )
      ).status,
    ).toBe(200);

    const streamRes = await streamGet(
      makeJsonReq(`http://localhost/api/runs/${privateRunId}/stream`, "GET"),
      { params },
    );

    expect(streamRes.status).toBe(200);
    await streamRes.body?.cancel();
  });

  it("denies teammate AND global admin with HTTP 404 PRECONDITION { reason: 'run_unavailable' } across all shared run routes", async () => {
    for (const deniedUserId of [memberId, globalAdminId]) {
      sessionState.userId = deniedUserId;
      const params = Promise.resolve({ runId: privateRunId });

      await expectRunUnavailable404(
        await diffGet(
          makeJsonReq(`http://localhost/api/runs/${privateRunId}/diff`, "GET"),
          { params },
        ),
      );

      await expectRunUnavailable404(
        await filesGet(
          makeJsonReq(`http://localhost/api/runs/${privateRunId}/files`, "GET"),
          { params },
        ),
      );

      await expectRunUnavailable404(
        await transcriptGet(
          makeJsonReq(
            `http://localhost/api/runs/${privateRunId}/transcript`,
            "GET",
          ),
          { params },
        ),
      );

      await expectRunUnavailable404(
        await transcriptGet(
          makeJsonReq(
            `http://localhost/api/runs/${privateRunId}/transcript?limit=10`,
            "GET",
          ),
          { params },
        ),
      );

      await expectRunUnavailable404(
        await changeSummaryGet(
          makeJsonReq(
            `http://localhost/api/runs/${privateRunId}/change-summary`,
            "GET",
          ),
          { params },
        ),
      );

      await expectRunUnavailable404(
        await costSummaryGet(
          makeJsonReq(
            `http://localhost/api/runs/${privateRunId}/cost-summary`,
            "GET",
          ),
          { params },
        ),
      );

      await expectRunUnavailable404(
        await peekGet(
          makeJsonReq(
            `http://localhost/api/runs/${parentFlowRunId}/peek?selected=${privateChildScratchId}`,
            "GET",
          ),
          { params: Promise.resolve({ runId: parentFlowRunId }) },
        ),
      );

      await expectRunUnavailable404(
        await childrenGet(
          makeJsonReq(
            `http://localhost/api/runs/${privateRunId}/children`,
            "GET",
          ),
          { params },
        ),
      );

      const deniedChildrenRes = await childrenGet(
        makeJsonReq(
          `http://localhost/api/runs/${parentFlowRunId}/children`,
          "GET",
        ),
        { params: Promise.resolve({ runId: parentFlowRunId }) },
      );

      expect(deniedChildrenRes.status).toBe(200);
      const deniedChildrenJson = (await deniedChildrenRes.json()) as {
        items: { runId: string }[];
      };

      expect(deniedChildrenJson.items.map((c) => c.runId)).not.toContain(
        privateChildScratchId,
      );

      await expectRunUnavailable404(
        await hitlRespondPost(
          makeJsonReq(
            `http://localhost/api/runs/${privateRunId}/hitl/${privateHitlId}/respond`,
            "POST",
            { body: { optionId: "allow_once" } },
          ),
          {
            params: Promise.resolve({
              runId: privateRunId,
              hitlRequestId: privateHitlId,
            }),
          },
        ),
      );

      await expectRunUnavailable404(
        await activityPost(
          makeJsonReq(
            `http://localhost/api/runs/${privateRunId}/activity`,
            "POST",
          ),
          { params },
        ),
      );

      await expectRunUnavailable404(
        await reviewCommentsGet(
          makeJsonReq(
            `http://localhost/api/runs/${privateRunId}/review-comments`,
            "GET",
          ),
          { params },
        ),
      );

      await expectRunUnavailable404(
        await promotionHoldPut(
          makeJsonReq(
            `http://localhost/api/runs/${privateRunId}/promotion-hold`,
            "PUT",
            { body: { reason: "vis-check" } },
          ),
          { params },
        ),
      );

      await expectRunUnavailable404(
        await gitStateGet(
          makeJsonReq(
            `http://localhost/api/runs/${privateRunId}/git-state`,
            "GET",
          ),
          { params },
        ),
      );

      await expectRunUnavailable404(
        await streamGet(
          makeJsonReq(
            `http://localhost/api/runs/${privateRunId}/stream`,
            "GET",
          ),
          { params },
        ),
      );

      await expectRunUnavailable404(
        await abandonPost(
          makeJsonReq(
            `http://localhost/api/runs/${privateRunId}/abandon`,
            "POST",
          ),
          { params },
        ),
      );
    }
  });

  it("fails closed with 404 run_unavailable on an orphan scratch run missing its scratch_runs row (EDGE-VIS-12)", async () => {
    sessionState.userId = authorId;
    const params = Promise.resolve({ runId: orphanScratchRunId });

    await expectRunUnavailable404(
      await diffGet(
        makeJsonReq(
          `http://localhost/api/runs/${orphanScratchRunId}/diff`,
          "GET",
        ),
        { params },
      ),
    );
    await expectRunUnavailable404(
      await changeSummaryGet(
        makeJsonReq(
          `http://localhost/api/runs/${orphanScratchRunId}/change-summary`,
          "GET",
        ),
        { params },
      ),
    );
    await expectRunUnavailable404(
      await costSummaryGet(
        makeJsonReq(
          `http://localhost/api/runs/${orphanScratchRunId}/cost-summary`,
          "GET",
        ),
        { params },
      ),
    );
    await expectRunUnavailable404(
      await streamGet(
        makeJsonReq(
          `http://localhost/api/runs/${orphanScratchRunId}/stream`,
          "GET",
        ),
        { params },
      ),
    );
  });
});

describe("Ext-API /api/v1/ext/** scratch visibility (VIS-06)", () => {
  it("allows author's personal token to read/act on own private scratch and see it in /ext/activity", async () => {
    const params = Promise.resolve({ runId: privateRunId });

    const runRes = await extRunGet(
      makeJsonReq(`http://localhost/api/v1/ext/runs/${privateRunId}`, "GET", {
        token: authorPersonalGlobalToken,
      }),
      { params },
    );

    expect(runRes.status).toBe(200);

    const actRes = await extRunActivityGet(
      makeJsonReq(
        `http://localhost/api/v1/ext/runs/${privateRunId}/activity`,
        "GET",
        { token: authorPersonalGlobalToken },
      ),
      { params },
    );

    expect(actRes.status).toBe(200);

    const hitlRes = await extRunHitlGet(
      makeJsonReq(
        `http://localhost/api/v1/ext/runs/${privateRunId}/hitl`,
        "GET",
        { token: authorPersonalGlobalToken },
      ),
      { params },
    );

    expect(hitlRes.status).toBe(200);
    const hitlBody = (await hitlRes.json()) as {
      hitl: { hitlRequestId: string }[];
    };

    expect(hitlBody.hitl.map((h) => h.hitlRequestId)).toContain(privateHitlId);

    const pulseRes = await extActivityGet(
      makeJsonReq("http://localhost/api/v1/ext/activity", "GET", {
        token: authorPersonalProjectToken,
      }),
    );

    expect(pulseRes.status).toBe(200);
    const pulseBody = (await pulseRes.json()) as {
      now: { runs: { runId: string }[] };
      happened: { items: { runId?: string }[] };
    };

    expect(pulseBody.now.runs.map((r) => r.runId)).toContain(privateRunId);

    // Author can post operator-message to own private scratch
    const msgScratchId = randomUUID();
    const msgBranch = `maister/msg-${msgScratchId.slice(0, 8)}`;
    const msgWtPath = join(tmpRoot, "worktrees", msgScratchId);

    await git(repoPath, "worktree", "add", "-b", msgBranch, msgWtPath, "main");
    await db.insert(schema.runs).values({
      id: msgScratchId,
      projectId,
      runKind: "scratch",
      status: "Running",
      executionDataPlaneMode: "canonical_events_v1",
      flowVersion: "scratch",
      flowRevision: "manual",
      createdByUserId: authorId,
      runnerId,
      capabilityAgent: "claude",
      runnerSnapshot: testRunnerSnapshot(runnerId, "claude"),
    });
    await db.insert(schema.scratchRuns).values({
      runId: msgScratchId,
      projectId,
      name: "PRIVATE_MSG_SCRATCH",
      initialPrompt: "PRIVATE_MSG_PROMPT",
      baseBranch: "main",
      baseCommit: (await git(repoPath, "rev-parse", "HEAD")).trim(),
      dialogStatus: "Running",
      createdByUserId: authorId,
      visibility: "private",
    });
    await db.insert(schema.workspaces).values({
      id: randomUUID(),
      runId: msgScratchId,
      projectId,
      branch: msgBranch,
      worktreePath: msgWtPath,
      parentRepoPath: repoPath,
    });
    await db.insert(schema.runSessions).values({
      id: randomUUID(),
      runId: msgScratchId,
      sessionName: "scratch",
      runnerId,
      capabilityAgent: "claude",
      runnerSnapshot: testRunnerSnapshot(runnerId, "claude"),
      hostSessionId: "sup-sess-msg",
      acpSessionId: "acp-sess-msg",
    });

    const opMsgRes = await extOperatorMsgPost(
      makeJsonReq(
        `http://localhost/api/v1/ext/runs/${msgScratchId}/operator-message`,
        "POST",
        {
          token: authorPersonalProjectToken,
          body: { message: "hello private scratch" },
          headers: { "idempotency-key": randomUUID() },
        },
      ),
      { params: Promise.resolve({ runId: msgScratchId }) },
    );

    expect(opMsgRes.status, await opMsgRes.clone().text()).toBe(202);
  });

  it("denies non-author personal token, global-admin personal token, and non-personal project token with 404 + omits private scratch from /ext/activity", async () => {
    const params = Promise.resolve({ runId: privateRunId });
    const deniedTokens = [
      memberPersonalProjectToken,
      adminPersonalProjectToken,
      projectServiceToken,
    ];

    for (const token of deniedTokens) {
      expect(
        (
          await extRunGet(
            makeJsonReq(
              `http://localhost/api/v1/ext/runs/${privateRunId}`,
              "GET",
              { token },
            ),
            { params },
          )
        ).status,
      ).toBe(404);

      expect(
        (
          await extRunActivityGet(
            makeJsonReq(
              `http://localhost/api/v1/ext/runs/${privateRunId}/activity`,
              "GET",
              { token },
            ),
            { params },
          )
        ).status,
      ).toBe(404);

      expect(
        (
          await extRunHitlGet(
            makeJsonReq(
              `http://localhost/api/v1/ext/runs/${privateRunId}/hitl`,
              "GET",
              { token },
            ),
            { params },
          )
        ).status,
      ).toBe(404);

      expect(
        (
          await extHitlRespondPost(
            makeJsonReq(
              `http://localhost/api/v1/ext/runs/${privateRunId}/hitl/${privateHitlId}/respond`,
              "POST",
              { token, body: { optionId: "allow_once" } },
            ),
            {
              params: Promise.resolve({
                runId: privateRunId,
                hitlRequestId: privateHitlId,
              }),
            },
          )
        ).status,
      ).toBe(404);

      expect(
        (
          await extOperatorMsgPost(
            makeJsonReq(
              `http://localhost/api/v1/ext/runs/${privateRunId}/operator-message`,
              "POST",
              {
                token,
                body: { message: "intrude" },
                headers: { "idempotency-key": randomUUID() },
              },
            ),
            { params },
          )
        ).status,
      ).toBe(404);

      expect(
        (
          await extRunStopPost(
            makeJsonReq(
              `http://localhost/api/v1/ext/runs/${privateRunId}/stop`,
              "POST",
              {
                token,
                body: {},
                headers: { "idempotency-key": randomUUID() },
              },
            ),
            { params },
          )
        ).status,
      ).toBe(404);

      expect(
        (
          await extRunDiscardPost(
            makeJsonReq(
              `http://localhost/api/v1/ext/runs/${privateRunId}/discard`,
              "POST",
              { token },
            ),
            { params },
          )
        ).status,
      ).toBe(404);

      expect(
        (
          await extRunRecoverPost(
            makeJsonReq(
              `http://localhost/api/v1/ext/runs/${privateRunId}/recover`,
              "POST",
              {
                token,
                headers: { "idempotency-key": randomUUID() },
              },
            ),
            { params },
          )
        ).status,
      ).toBe(404);

      const pulseRes = await extActivityGet(
        makeJsonReq("http://localhost/api/v1/ext/activity", "GET", { token }),
      );

      expect(pulseRes.status).toBe(200);
      const pulseBody = (await pulseRes.json()) as {
        now: { runs: { runId: string }[] };
        happened: { items: { runId?: string }[] };
      };

      expect(pulseBody.now.runs.map((r) => r.runId)).not.toContain(
        privateRunId,
      );
      expect(pulseBody.happened.items.map((i) => i.runId)).not.toContain(
        privateRunId,
      );
      // Shared project scratch MUST still appear
      expect(pulseBody.now.runs.map((r) => r.runId)).toContain(
        projectScratchRunId,
      );
    }
  });

  it("allows author personal token to stop and discard own private scratch via ext-API", async () => {
    const ownStopScratch = await seedScratchRun(db, {
      projectId,
      createdByUserId: authorId,
      visibility: "private",
      status: "Running",
      dialogStatus: "Running",
    });

    const stopRes = await extRunStopPost(
      makeJsonReq(
        `http://localhost/api/v1/ext/runs/${ownStopScratch.runId}/stop`,
        "POST",
        {
          token: authorPersonalProjectToken,
          body: {},
          headers: { "idempotency-key": randomUUID() },
        },
      ),
      { params: Promise.resolve({ runId: ownStopScratch.runId }) },
    );

    expect(stopRes.status).toBe(200);

    const discardRunId = randomUUID();
    const discardBranch = `maister/discard-${discardRunId.slice(0, 8)}`;
    const discardWtPath = join(tmpRoot, "worktrees", discardRunId);

    await git(
      repoPath,
      "worktree",
      "add",
      "-b",
      discardBranch,
      discardWtPath,
      "main",
    );
    await db.insert(schema.runs).values({
      id: discardRunId,
      projectId,
      runKind: "scratch",
      status: "Review",
      executionDataPlaneMode: "canonical_events_v1",
      flowVersion: "scratch",
      flowRevision: "manual",
      createdByUserId: authorId,
      runnerId,
      capabilityAgent: "claude",
      runnerSnapshot: testRunnerSnapshot(runnerId, "claude"),
    });
    await db.insert(schema.scratchRuns).values({
      runId: discardRunId,
      projectId,
      name: "PRIVATE_DISCARD_SCRATCH",
      initialPrompt: "PRIVATE_DISCARD_PROMPT",
      baseBranch: "main",
      baseCommit: (await git(repoPath, "rev-parse", "HEAD")).trim(),
      dialogStatus: "Review",
      createdByUserId: authorId,
      visibility: "private",
    });
    await db.insert(schema.workspaces).values({
      id: randomUUID(),
      runId: discardRunId,
      projectId,
      branch: discardBranch,
      worktreePath: discardWtPath,
      parentRepoPath: repoPath,
    });

    const discardRes = await extRunDiscardPost(
      makeJsonReq(
        `http://localhost/api/v1/ext/runs/${discardRunId}/discard`,
        "POST",
        { token: authorPersonalProjectToken },
      ),
      { params: Promise.resolve({ runId: discardRunId }) },
    );

    expect(discardRes.status, await discardRes.clone().text()).toBe(200);
  });
});

describe("Admin Operational Stop POST /api/admin/execution-host/slots/[runId]/stop (VIS-11)", () => {
  let adminStopPost: typeof import("@/app/api/admin/execution-host/slots/[runId]/stop/route").POST;

  beforeAll(async () => {
    ({ POST: adminStopPost } =
      await import("@/app/api/admin/execution-host/slots/[runId]/stop/route"));
  });

  it("rejects non-admins (member and viewer) with 403", async () => {
    for (const nonAdminId of [memberId, viewerId]) {
      sessionState.userId = nonAdminId;
      const res = await adminStopPost(
        makeJsonReq(
          `http://localhost/api/admin/execution-host/slots/${privateRunId}/stop`,
          "POST",
        ),
        { params: Promise.resolve({ runId: privateRunId }) },
      );

      expect(res.status).toBe(403);
    }
  });

  it("allows global admin to operationally stop an active private scratch with strictly 4 keys, releases slot, and keeps content routes 404", async () => {
    const activePrivate = await seedScratchRun(db, {
      projectId,
      createdByUserId: authorId,
      visibility: "private",
      status: "Running",
      dialogStatus: "Running",
      name: "CANARY_OP_STOP_TITLE",
      initialPrompt: "CANARY_OP_STOP_PROMPT",
    });

    sessionState.userId = globalAdminId;
    const res = await adminStopPost(
      makeJsonReq(
        `http://localhost/api/admin/execution-host/slots/${activePrivate.runId}/stop`,
        "POST",
      ),
      { params: Promise.resolve({ runId: activePrivate.runId }) },
    );

    expect(res.status).toBe(200);
    const json = (await res.json()) as Record<string, unknown>;

    expect(Object.keys(json).sort()).toEqual([
      "ok",
      "runId",
      "runStatus",
      "supervisorStopped",
    ]);
    expect(json).toMatchObject({
      ok: true,
      runId: activePrivate.runId,
    });
    expect(["Review", "Abandoned"]).toContain(json.runStatus);
    expect(typeof json.supervisorStopped).toBe("boolean");

    const wire = JSON.stringify(json);

    expect(wire).not.toContain("CANARY_OP_STOP_TITLE");
    expect(wire).not.toContain("CANARY_OP_STOP_PROMPT");

    // Admin still gets 404 run_unavailable on content routes for the same private scratch!
    await expectRunUnavailable404(
      await diffGet(
        makeJsonReq(
          `http://localhost/api/runs/${activePrivate.runId}/diff`,
          "GET",
        ),
        { params: Promise.resolve({ runId: activePrivate.runId }) },
      ),
    );
  });

  it("returns 409 CONFLICT when slot run is in a non-stoppable terminal status", async () => {
    const donePrivate = await seedScratchRun(db, {
      projectId,
      createdByUserId: authorId,
      visibility: "private",
      status: "Done",
      dialogStatus: "Done",
    });

    sessionState.userId = globalAdminId;
    const res = await adminStopPost(
      makeJsonReq(
        `http://localhost/api/admin/execution-host/slots/${donePrivate.runId}/stop`,
        "POST",
      ),
      { params: Promise.resolve({ runId: donePrivate.runId }) },
    );

    expect(res.status).toBe(409);
  });
});

describe("Iteration 2 Remediation — Oracle & 404 Parity Regression Suite", () => {
  let deliveryPolicyPatch: typeof import("@/app/api/runs/[runId]/delivery-policy/route").PATCH;
  let autoPromotionGet: typeof import("@/app/api/runs/[runId]/auto-promotion/route").GET;
  let promotionHoldDelete: typeof import("@/app/api/runs/[runId]/promotion-hold/route").DELETE;
  let reviewFeedbackPreviewPost: typeof import("@/app/api/runs/[runId]/hitl/[hitlRequestId]/review-feedback-preview/route").POST;
  let retryOptionsGet: typeof import("@/app/api/runs/[runId]/retry-options/route").GET;
  let retryPost: typeof import("@/app/api/runs/[runId]/retry/route").POST;
  let artifactsGet: typeof import("@/app/api/runs/[runId]/artifacts/route").GET;
  let recoverPost: typeof import("@/app/api/runs/[runId]/recover/route").POST;
  let runActivityRoutePost: typeof import("@/app/api/runs/[runId]/activity/route").POST;
  let inboxContextGet: typeof import("@/app/api/runs/[runId]/inbox-context/route").GET;
  let resultsRevisionGet: typeof import("@/app/api/runs/[runId]/results/[revision]/route").GET;
  let revertsPost: typeof import("@/app/api/runs/[runId]/autonomous-decisions/[decisionId]/reverts/route").POST;
  let gitLogGet: typeof import("@/app/api/runs/[runId]/git-log/route").GET;
  let hitlChatGet: typeof import("@/app/api/runs/[runId]/hitl/[hitlRequestId]/chat/route").GET;
  let hitlChatPost: typeof import("@/app/api/runs/[runId]/hitl/[hitlRequestId]/chat/route").POST;
  let dirtyResolutionPost: typeof import("@/app/api/runs/[runId]/hitl/[hitlRequestId]/dirty-resolution/route").POST;
  let reviewCommentPatch: typeof import("@/app/api/runs/[runId]/review-comments/[commentId]/route").PATCH;
  let reviewCommentDelete: typeof import("@/app/api/runs/[runId]/review-comments/[commentId]/route").DELETE;
  let runtimeObjectGet: typeof import("@/app/api/runs/[runId]/runtime-objects/[objectId]/route").GET;
  let runtimeObjectContentGet: typeof import("@/app/api/runs/[runId]/runtime-objects/[objectId]/content/route").GET;
  let dropPost: typeof import("@/app/api/runs/[runId]/drop/route").POST;
  let archivePost: typeof import("@/app/api/runs/[runId]/archive/route").POST;
  let stopPost: typeof import("@/app/api/runs/[runId]/stop/route").POST;
  let promotePost: typeof import("@/app/api/runs/[runId]/promote/route").POST;
  let opAckPost: typeof import("@/app/api/runs/[runId]/operational/acknowledge/route").POST;
  let opCleanupPost: typeof import("@/app/api/runs/[runId]/operational/cleanup/retry/route").POST;
  let opContinuationPost: typeof import("@/app/api/runs/[runId]/operational/continuation/retry/route").POST;
  let extReadinessGet: typeof import("@/app/api/v1/ext/runs/[runId]/readiness/route").GET;
  let extGateReportPost: typeof import("@/app/api/v1/ext/runs/[runId]/gates/[gateId]/report/route").POST;
  let adminStopPost: typeof import("@/app/api/admin/execution-host/slots/[runId]/stop/route").POST;

  beforeAll(async () => {
    deliveryPolicyPatch = (
      await import("@/app/api/runs/[runId]/delivery-policy/route")
    ).PATCH;
    autoPromotionGet = (
      await import("@/app/api/runs/[runId]/auto-promotion/route")
    ).GET;
    promotionHoldDelete = (
      await import("@/app/api/runs/[runId]/promotion-hold/route")
    ).DELETE;
    reviewFeedbackPreviewPost = (
      await import("@/app/api/runs/[runId]/hitl/[hitlRequestId]/review-feedback-preview/route")
    ).POST;
    retryOptionsGet = (
      await import("@/app/api/runs/[runId]/retry-options/route")
    ).GET;
    retryPost = (await import("@/app/api/runs/[runId]/retry/route")).POST;
    artifactsGet = (await import("@/app/api/runs/[runId]/artifacts/route")).GET;
    recoverPost = (await import("@/app/api/runs/[runId]/recover/route")).POST;
    runActivityRoutePost = activityPost;
    inboxContextGet = (
      await import("@/app/api/runs/[runId]/inbox-context/route")
    ).GET;
    resultsRevisionGet = (
      await import("@/app/api/runs/[runId]/results/[revision]/route")
    ).GET;
    revertsPost = (
      await import("@/app/api/runs/[runId]/autonomous-decisions/[decisionId]/reverts/route")
    ).POST;
    gitLogGet = (await import("@/app/api/runs/[runId]/git-log/route")).GET;
    hitlChatGet = (
      await import("@/app/api/runs/[runId]/hitl/[hitlRequestId]/chat/route")
    ).GET;
    hitlChatPost = (
      await import("@/app/api/runs/[runId]/hitl/[hitlRequestId]/chat/route")
    ).POST;
    dirtyResolutionPost = (
      await import("@/app/api/runs/[runId]/hitl/[hitlRequestId]/dirty-resolution/route")
    ).POST;
    reviewCommentPatch = (
      await import("@/app/api/runs/[runId]/review-comments/[commentId]/route")
    ).PATCH;
    reviewCommentDelete = (
      await import("@/app/api/runs/[runId]/review-comments/[commentId]/route")
    ).DELETE;
    runtimeObjectGet = (
      await import("@/app/api/runs/[runId]/runtime-objects/[objectId]/route")
    ).GET;
    runtimeObjectContentGet = (
      await import("@/app/api/runs/[runId]/runtime-objects/[objectId]/content/route")
    ).GET;
    dropPost = (await import("@/app/api/runs/[runId]/drop/route")).POST;
    archivePost = (await import("@/app/api/runs/[runId]/archive/route")).POST;
    stopPost = (await import("@/app/api/runs/[runId]/stop/route")).POST;
    promotePost = (await import("@/app/api/runs/[runId]/promote/route")).POST;
    opAckPost = (
      await import("@/app/api/runs/[runId]/operational/acknowledge/route")
    ).POST;
    opCleanupPost = (
      await import("@/app/api/runs/[runId]/operational/cleanup/retry/route")
    ).POST;
    opContinuationPost = (
      await import("@/app/api/runs/[runId]/operational/continuation/retry/route")
    ).POST;
    extReadinessGet = (
      await import("@/app/api/v1/ext/runs/[runId]/readiness/route")
    ).GET;
    extGateReportPost = (
      await import("@/app/api/v1/ext/runs/[runId]/gates/[gateId]/report/route")
    ).POST;
    adminStopPost = (
      await import("@/app/api/admin/execution-host/slots/[runId]/stop/route")
    ).POST;
  });

  async function expectParity404(
    missingRes: Response,
    privateRes: Response,
    expectedBody?: Record<string, unknown>,
  ): Promise<void> {
    expect(missingRes.status).toBe(404);
    expect(privateRes.status).toBe(404);
    const missingBody = (await missingRes.json()) as Record<string, unknown>;
    const privateBody = (await privateRes.json()) as Record<string, unknown>;

    expect(privateBody).toEqual(missingBody);
    if (expectedBody) {
      expect(privateBody).toMatchObject(expectedBody);
    }
  }

  it("Defect 2 & 3a: 6 former-409 routes and internal /api/runs/[runId]/** routes return identical 404 payloads for missing UUID vs foreign private scratch", async () => {
    const missingRunId = randomUUID();
    const hitlId = randomUUID();
    const commentId = randomUUID();
    const objectId = randomUUID();
    const decisionId = randomUUID();

    for (const actorUserId of [memberId, globalAdminId]) {
      sessionState.userId = actorUserId;

      const missingParams = Promise.resolve({ runId: missingRunId });
      const privateParams = Promise.resolve({ runId: privateRunId });

      // 1. delivery-policy (including invalid body!)
      await expectParity404(
        await deliveryPolicyPatch(
          makeJsonReq(
            `http://localhost/api/runs/${missingRunId}/delivery-policy`,
            "POST",
            { body: { bogus: true } },
          ),
          { params: missingParams },
        ),
        await deliveryPolicyPatch(
          makeJsonReq(
            `http://localhost/api/runs/${privateRunId}/delivery-policy`,
            "POST",
            { body: { bogus: true } },
          ),
          { params: privateParams },
        ),
        { code: "PRECONDITION", details: { reason: "run_unavailable" } },
      );

      // 2. auto-promotion
      await expectParity404(
        await autoPromotionGet(
          makeJsonReq(
            `http://localhost/api/runs/${missingRunId}/auto-promotion`,
            "GET",
          ),
          { params: missingParams },
        ),
        await autoPromotionGet(
          makeJsonReq(
            `http://localhost/api/runs/${privateRunId}/auto-promotion`,
            "GET",
          ),
          { params: privateParams },
        ),
        { code: "PRECONDITION", details: { reason: "run_unavailable" } },
      );

      // 3. promotion-hold PUT & DELETE
      await expectParity404(
        await promotionHoldPut(
          makeJsonReq(
            `http://localhost/api/runs/${missingRunId}/promotion-hold`,
            "PUT",
            { body: {} },
          ),
          { params: missingParams },
        ),
        await promotionHoldPut(
          makeJsonReq(
            `http://localhost/api/runs/${privateRunId}/promotion-hold`,
            "PUT",
            { body: {} },
          ),
          { params: privateParams },
        ),
        { code: "PRECONDITION", details: { reason: "run_unavailable" } },
      );
      await expectParity404(
        await promotionHoldDelete(
          makeJsonReq(
            `http://localhost/api/runs/${missingRunId}/promotion-hold`,
            "DELETE",
          ),
          { params: missingParams },
        ),
        await promotionHoldDelete(
          makeJsonReq(
            `http://localhost/api/runs/${privateRunId}/promotion-hold`,
            "DELETE",
          ),
          { params: privateParams },
        ),
        { code: "PRECONDITION", details: { reason: "run_unavailable" } },
      );

      // 4. review-feedback-preview (including invalid body!)
      await expectParity404(
        await reviewFeedbackPreviewPost(
          makeJsonReq(
            `http://localhost/api/runs/${missingRunId}/hitl/${hitlId}/review-feedback-preview`,
            "POST",
            { body: { bogus: true } },
          ),
          {
            params: Promise.resolve({
              runId: missingRunId,
              hitlRequestId: hitlId,
            }),
          },
        ),
        await reviewFeedbackPreviewPost(
          makeJsonReq(
            `http://localhost/api/runs/${privateRunId}/hitl/${hitlId}/review-feedback-preview`,
            "POST",
            { body: { bogus: true } },
          ),
          {
            params: Promise.resolve({
              runId: privateRunId,
              hitlRequestId: hitlId,
            }),
          },
        ),
        { code: "PRECONDITION", details: { reason: "run_unavailable" } },
      );

      // 5. retry-options
      await expectParity404(
        await retryOptionsGet(
          makeJsonReq(
            `http://localhost/api/runs/${missingRunId}/retry-options`,
            "GET",
          ),
          { params: missingParams },
        ),
        await retryOptionsGet(
          makeJsonReq(
            `http://localhost/api/runs/${privateRunId}/retry-options`,
            "GET",
          ),
          { params: privateParams },
        ),
        { code: "PRECONDITION", reason: "retry_source_unavailable" },
      );

      // 6. retry POST
      const retryBody = {
        runnerId,
        requestKey: randomUUID(),
        previewFingerprint: "a".repeat(64),
      };

      await expectParity404(
        await retryPost(
          makeJsonReq(
            `http://localhost/api/runs/${missingRunId}/retry`,
            "POST",
            {
              body: retryBody,
              headers: {
                origin: "http://localhost",
                host: "localhost",
              },
            },
          ),
          { params: missingParams },
        ),
        await retryPost(
          makeJsonReq(
            `http://localhost/api/runs/${privateRunId}/retry`,
            "POST",
            {
              body: retryBody,
              headers: {
                origin: "http://localhost",
                host: "localhost",
              },
            },
          ),
          { params: privateParams },
        ),
        { code: "PRECONDITION", reason: "retry_source_unavailable" },
      );

      // Group 1 & Group 3 parity checks
      const pairs: Array<
        [string, () => Promise<Response>, () => Promise<Response>]
      > = [
        [
          "diff",
          () =>
            diffGet(
              makeJsonReq(
                `http://localhost/api/runs/${missingRunId}/diff`,
                "GET",
              ),
              { params: missingParams },
            ),
          () =>
            diffGet(
              makeJsonReq(
                `http://localhost/api/runs/${privateRunId}/diff`,
                "GET",
              ),
              { params: privateParams },
            ),
        ],
        [
          "change-summary",
          () =>
            changeSummaryGet(
              makeJsonReq(
                `http://localhost/api/runs/${missingRunId}/change-summary`,
                "GET",
              ),
              { params: missingParams },
            ),
          () =>
            changeSummaryGet(
              makeJsonReq(
                `http://localhost/api/runs/${privateRunId}/change-summary`,
                "GET",
              ),
              { params: privateParams },
            ),
        ],
        [
          "cost-summary",
          () =>
            costSummaryGet(
              makeJsonReq(
                `http://localhost/api/runs/${missingRunId}/cost-summary`,
                "GET",
              ),
              { params: missingParams },
            ),
          () =>
            costSummaryGet(
              makeJsonReq(
                `http://localhost/api/runs/${privateRunId}/cost-summary`,
                "GET",
              ),
              { params: privateParams },
            ),
        ],
        [
          "files",
          () =>
            filesGet(
              makeJsonReq(
                `http://localhost/api/runs/${missingRunId}/files`,
                "GET",
              ),
              { params: missingParams },
            ),
          () =>
            filesGet(
              makeJsonReq(
                `http://localhost/api/runs/${privateRunId}/files`,
                "GET",
              ),
              { params: privateParams },
            ),
        ],
        [
          "transcript",
          () =>
            transcriptGet(
              makeJsonReq(
                `http://localhost/api/runs/${missingRunId}/transcript`,
                "GET",
              ),
              { params: missingParams },
            ),
          () =>
            transcriptGet(
              makeJsonReq(
                `http://localhost/api/runs/${privateRunId}/transcript`,
                "GET",
              ),
              { params: privateParams },
            ),
        ],
        [
          "review-comments",
          () =>
            reviewCommentsGet(
              makeJsonReq(
                `http://localhost/api/runs/${missingRunId}/review-comments`,
                "GET",
              ),
              { params: missingParams },
            ),
          () =>
            reviewCommentsGet(
              makeJsonReq(
                `http://localhost/api/runs/${privateRunId}/review-comments`,
                "GET",
              ),
              { params: privateParams },
            ),
        ],
        [
          "artifacts",
          () =>
            artifactsGet(
              makeJsonReq(
                `http://localhost/api/runs/${missingRunId}/artifacts`,
                "GET",
              ),
              { params: missingParams },
            ),
          () =>
            artifactsGet(
              makeJsonReq(
                `http://localhost/api/runs/${privateRunId}/artifacts`,
                "GET",
              ),
              { params: privateParams },
            ),
        ],
        [
          "stream",
          () =>
            streamGet(
              makeJsonReq(
                `http://localhost/api/runs/${missingRunId}/stream`,
                "GET",
              ),
              { params: missingParams },
            ),
          () =>
            streamGet(
              makeJsonReq(
                `http://localhost/api/runs/${privateRunId}/stream`,
                "GET",
              ),
              { params: privateParams },
            ),
        ],
        [
          "abandon",
          () =>
            abandonPost(
              makeJsonReq(
                `http://localhost/api/runs/${missingRunId}/abandon`,
                "POST",
              ),
              { params: missingParams },
            ),
          () =>
            abandonPost(
              makeJsonReq(
                `http://localhost/api/runs/${privateRunId}/abandon`,
                "POST",
              ),
              { params: privateParams },
            ),
        ],
        [
          "recover",
          () =>
            recoverPost(
              makeJsonReq(
                `http://localhost/api/runs/${missingRunId}/recover`,
                "POST",
                { headers: { origin: "http://localhost", host: "localhost" } },
              ),
              { params: missingParams },
            ),
          () =>
            recoverPost(
              makeJsonReq(
                `http://localhost/api/runs/${privateRunId}/recover`,
                "POST",
                { headers: { origin: "http://localhost", host: "localhost" } },
              ),
              { params: privateParams },
            ),
        ],
        [
          "activity",
          () =>
            runActivityRoutePost(
              makeJsonReq(
                `http://localhost/api/runs/${missingRunId}/activity`,
                "POST",
              ),
              { params: missingParams },
            ),
          () =>
            runActivityRoutePost(
              makeJsonReq(
                `http://localhost/api/runs/${privateRunId}/activity`,
                "POST",
              ),
              { params: privateParams },
            ),
        ],
        [
          "inbox-context",
          () =>
            inboxContextGet(
              makeJsonReq(
                `http://localhost/api/runs/${missingRunId}/inbox-context`,
                "GET",
              ),
              { params: missingParams },
            ),
          () =>
            inboxContextGet(
              makeJsonReq(
                `http://localhost/api/runs/${privateRunId}/inbox-context`,
                "GET",
              ),
              { params: privateParams },
            ),
        ],
        [
          "results/[revision]",
          () =>
            resultsRevisionGet(
              makeJsonReq(
                `http://localhost/api/runs/${missingRunId}/results/1`,
                "GET",
              ),
              {
                params: Promise.resolve({ runId: missingRunId, revision: "1" }),
              },
            ),
          () =>
            resultsRevisionGet(
              makeJsonReq(
                `http://localhost/api/runs/${privateRunId}/results/1`,
                "GET",
              ),
              {
                params: Promise.resolve({ runId: privateRunId, revision: "1" }),
              },
            ),
        ],
        [
          "autonomous-decisions/reverts",
          () =>
            revertsPost(
              makeJsonReq(
                `http://localhost/api/runs/${missingRunId}/autonomous-decisions/${decisionId}/reverts`,
                "POST",
                {
                  body: { revertSha: "abc" },
                  headers: { origin: "http://localhost", host: "localhost" },
                },
              ),
              { params: Promise.resolve({ runId: missingRunId, decisionId }) },
            ),
          () =>
            revertsPost(
              makeJsonReq(
                `http://localhost/api/runs/${privateRunId}/autonomous-decisions/${decisionId}/reverts`,
                "POST",
                {
                  body: { revertSha: "abc" },
                  headers: { origin: "http://localhost", host: "localhost" },
                },
              ),
              { params: Promise.resolve({ runId: privateRunId, decisionId }) },
            ),
        ],
        [
          "git-log",
          () =>
            gitLogGet(
              makeJsonReq(
                `http://localhost/api/runs/${missingRunId}/git-log`,
                "GET",
              ),
              { params: missingParams },
            ),
          () =>
            gitLogGet(
              makeJsonReq(
                `http://localhost/api/runs/${privateRunId}/git-log`,
                "GET",
              ),
              { params: privateParams },
            ),
        ],
        [
          "hitl/chat GET",
          () =>
            hitlChatGet(
              makeJsonReq(
                `http://localhost/api/runs/${missingRunId}/hitl/${hitlId}/chat`,
                "GET",
              ),
              {
                params: Promise.resolve({
                  runId: missingRunId,
                  hitlRequestId: hitlId,
                }),
              },
            ),
          () =>
            hitlChatGet(
              makeJsonReq(
                `http://localhost/api/runs/${privateRunId}/hitl/${hitlId}/chat`,
                "GET",
              ),
              {
                params: Promise.resolve({
                  runId: privateRunId,
                  hitlRequestId: hitlId,
                }),
              },
            ),
        ],
        [
          "hitl/chat POST",
          () =>
            hitlChatPost(
              makeJsonReq(
                `http://localhost/api/runs/${missingRunId}/hitl/${hitlId}/chat`,
                "POST",
                { body: { message: "hi" } },
              ),
              {
                params: Promise.resolve({
                  runId: missingRunId,
                  hitlRequestId: hitlId,
                }),
              },
            ),
          () =>
            hitlChatPost(
              makeJsonReq(
                `http://localhost/api/runs/${privateRunId}/hitl/${hitlId}/chat`,
                "POST",
                { body: { message: "hi" } },
              ),
              {
                params: Promise.resolve({
                  runId: privateRunId,
                  hitlRequestId: hitlId,
                }),
              },
            ),
        ],
        [
          "hitl/dirty-resolution",
          () =>
            dirtyResolutionPost(
              makeJsonReq(
                `http://localhost/api/runs/${missingRunId}/hitl/${hitlId}/dirty-resolution`,
                "POST",
                { body: { choice: "commit" } },
              ),
              {
                params: Promise.resolve({
                  runId: missingRunId,
                  hitlRequestId: hitlId,
                }),
              },
            ),
          () =>
            dirtyResolutionPost(
              makeJsonReq(
                `http://localhost/api/runs/${privateRunId}/hitl/${hitlId}/dirty-resolution`,
                "POST",
                { body: { choice: "commit" } },
              ),
              {
                params: Promise.resolve({
                  runId: privateRunId,
                  hitlRequestId: hitlId,
                }),
              },
            ),
        ],
        [
          "review-comments/[commentId] PATCH",
          () =>
            reviewCommentPatch(
              makeJsonReq(
                `http://localhost/api/runs/${missingRunId}/review-comments/${commentId}`,
                "POST",
                { body: { body: "x" } },
              ),
              { params: Promise.resolve({ runId: missingRunId, commentId }) },
            ),
          () =>
            reviewCommentPatch(
              makeJsonReq(
                `http://localhost/api/runs/${privateRunId}/review-comments/${commentId}`,
                "POST",
                { body: { body: "x" } },
              ),
              { params: Promise.resolve({ runId: privateRunId, commentId }) },
            ),
        ],
        [
          "review-comments/[commentId] DELETE",
          () =>
            reviewCommentDelete(
              makeJsonReq(
                `http://localhost/api/runs/${missingRunId}/review-comments/${commentId}`,
                "DELETE",
              ),
              { params: Promise.resolve({ runId: missingRunId, commentId }) },
            ),
          () =>
            reviewCommentDelete(
              makeJsonReq(
                `http://localhost/api/runs/${privateRunId}/review-comments/${commentId}`,
                "DELETE",
              ),
              { params: Promise.resolve({ runId: privateRunId, commentId }) },
            ),
        ],
        [
          "runtime-objects/[objectId]",
          () =>
            runtimeObjectGet(
              makeJsonReq(
                `http://localhost/api/runs/${missingRunId}/runtime-objects/${objectId}`,
                "GET",
              ),
              { params: Promise.resolve({ runId: missingRunId, objectId }) },
            ),
          () =>
            runtimeObjectGet(
              makeJsonReq(
                `http://localhost/api/runs/${privateRunId}/runtime-objects/${objectId}`,
                "GET",
              ),
              { params: Promise.resolve({ runId: privateRunId, objectId }) },
            ),
        ],
        [
          "runtime-objects/[objectId]/content",
          () =>
            runtimeObjectContentGet(
              makeJsonReq(
                `http://localhost/api/runs/${missingRunId}/runtime-objects/${objectId}/content`,
                "GET",
              ),
              { params: Promise.resolve({ runId: missingRunId, objectId }) },
            ),
          () =>
            runtimeObjectContentGet(
              makeJsonReq(
                `http://localhost/api/runs/${privateRunId}/runtime-objects/${objectId}/content`,
                "GET",
              ),
              { params: Promise.resolve({ runId: privateRunId, objectId }) },
            ),
        ],
        [
          "drop",
          () =>
            dropPost(
              makeJsonReq(
                `http://localhost/api/runs/${missingRunId}/drop`,
                "POST",
              ),
              { params: missingParams },
            ),
          () =>
            dropPost(
              makeJsonReq(
                `http://localhost/api/runs/${privateRunId}/drop`,
                "POST",
              ),
              { params: privateParams },
            ),
        ],
        [
          "archive",
          () =>
            archivePost(
              makeJsonReq(
                `http://localhost/api/runs/${missingRunId}/archive`,
                "POST",
              ),
              { params: missingParams },
            ),
          () =>
            archivePost(
              makeJsonReq(
                `http://localhost/api/runs/${privateRunId}/archive`,
                "POST",
              ),
              { params: privateParams },
            ),
        ],
        [
          "stop",
          () =>
            stopPost(
              makeJsonReq(
                `http://localhost/api/runs/${missingRunId}/stop`,
                "POST",
              ),
              { params: missingParams },
            ),
          () =>
            stopPost(
              makeJsonReq(
                `http://localhost/api/runs/${privateRunId}/stop`,
                "POST",
              ),
              { params: privateParams },
            ),
        ],
      ];

      for (const [_label, callMissing, callPrivate] of pairs) {
        await expectParity404(await callMissing(), await callPrivate(), {
          code: "PRECONDITION",
          details: { reason: "run_unavailable" },
        });
      }
    }
  });

  it("Defect 3a & 3b: /api/v1/ext/runs/[runId]/** returns identical 404 NOT_FOUND payloads for missing vs private scratch, and respond does not leak 403 hitl:respond:human", async () => {
    const missingRunId = randomUUID();
    const missingHitlId = randomUUID();
    const gateId = "gate-1";

    for (const token of [memberPersonalProjectToken, projectServiceToken]) {
      const missingParams = Promise.resolve({ runId: missingRunId });
      const privateParams = Promise.resolve({ runId: privateRunId });

      const extPairs: Array<
        [() => Promise<Response>, () => Promise<Response>]
      > = [
        [
          () =>
            extRunGet(
              makeJsonReq(
                `http://localhost/api/v1/ext/runs/${missingRunId}`,
                "GET",
                { token },
              ),
              { params: missingParams },
            ),
          () =>
            extRunGet(
              makeJsonReq(
                `http://localhost/api/v1/ext/runs/${privateRunId}`,
                "GET",
                { token },
              ),
              { params: privateParams },
            ),
        ],
        [
          () =>
            extRunActivityGet(
              makeJsonReq(
                `http://localhost/api/v1/ext/runs/${missingRunId}/activity`,
                "GET",
                { token },
              ),
              { params: missingParams },
            ),
          () =>
            extRunActivityGet(
              makeJsonReq(
                `http://localhost/api/v1/ext/runs/${privateRunId}/activity`,
                "GET",
                { token },
              ),
              { params: privateParams },
            ),
        ],
        [
          () =>
            extRunHitlGet(
              makeJsonReq(
                `http://localhost/api/v1/ext/runs/${missingRunId}/hitl`,
                "GET",
                { token },
              ),
              { params: missingParams },
            ),
          () =>
            extRunHitlGet(
              makeJsonReq(
                `http://localhost/api/v1/ext/runs/${privateRunId}/hitl`,
                "GET",
                { token },
              ),
              { params: privateParams },
            ),
        ],
        [
          () =>
            extHitlRespondPost(
              makeJsonReq(
                `http://localhost/api/v1/ext/runs/${missingRunId}/hitl/${missingHitlId}/respond`,
                "POST",
                { token, body: { optionId: "allow_once" } },
              ),
              {
                params: Promise.resolve({
                  runId: missingRunId,
                  hitlRequestId: missingHitlId,
                }),
              },
            ),
          () =>
            extHitlRespondPost(
              makeJsonReq(
                `http://localhost/api/v1/ext/runs/${privateRunId}/hitl/${privateHitlId}/respond`,
                "POST",
                { token, body: { optionId: "allow_once" } },
              ),
              {
                params: Promise.resolve({
                  runId: privateRunId,
                  hitlRequestId: privateHitlId,
                }),
              },
            ),
        ],
        [
          () =>
            extOperatorMsgPost(
              makeJsonReq(
                `http://localhost/api/v1/ext/runs/${missingRunId}/operator-message`,
                "POST",
                {
                  token,
                  body: { message: "x" },
                  headers: { "idempotency-key": randomUUID() },
                },
              ),
              { params: missingParams },
            ),
          () =>
            extOperatorMsgPost(
              makeJsonReq(
                `http://localhost/api/v1/ext/runs/${privateRunId}/operator-message`,
                "POST",
                {
                  token,
                  body: { message: "x" },
                  headers: { "idempotency-key": randomUUID() },
                },
              ),
              { params: privateParams },
            ),
        ],
        [
          () =>
            extRunStopPost(
              makeJsonReq(
                `http://localhost/api/v1/ext/runs/${missingRunId}/stop`,
                "POST",
                {
                  token,
                  body: {},
                  headers: { "idempotency-key": randomUUID() },
                },
              ),
              { params: missingParams },
            ),
          () =>
            extRunStopPost(
              makeJsonReq(
                `http://localhost/api/v1/ext/runs/${privateRunId}/stop`,
                "POST",
                {
                  token,
                  body: {},
                  headers: { "idempotency-key": randomUUID() },
                },
              ),
              { params: privateParams },
            ),
        ],
        [
          () =>
            extRunDiscardPost(
              makeJsonReq(
                `http://localhost/api/v1/ext/runs/${missingRunId}/discard`,
                "POST",
                { token },
              ),
              { params: missingParams },
            ),
          () =>
            extRunDiscardPost(
              makeJsonReq(
                `http://localhost/api/v1/ext/runs/${privateRunId}/discard`,
                "POST",
                { token },
              ),
              { params: privateParams },
            ),
        ],
        [
          () =>
            extReadinessGet(
              makeJsonReq(
                `http://localhost/api/v1/ext/runs/${missingRunId}/readiness`,
                "GET",
                { token },
              ),
              { params: missingParams },
            ),
          () =>
            extReadinessGet(
              makeJsonReq(
                `http://localhost/api/v1/ext/runs/${privateRunId}/readiness`,
                "GET",
                { token },
              ),
              { params: privateParams },
            ),
        ],
        [
          () =>
            extRunRecoverPost(
              makeJsonReq(
                `http://localhost/api/v1/ext/runs/${missingRunId}/recover`,
                "POST",
                { token, headers: { "idempotency-key": randomUUID() } },
              ),
              { params: missingParams },
            ),
          () =>
            extRunRecoverPost(
              makeJsonReq(
                `http://localhost/api/v1/ext/runs/${privateRunId}/recover`,
                "POST",
                { token, headers: { "idempotency-key": randomUUID() } },
              ),
              { params: privateParams },
            ),
        ],
      ];

      for (const [callMissing, callPrivate] of extPairs) {
        await expectParity404(await callMissing(), await callPrivate(), {
          code: "NOT_FOUND",
          message: "resource not found",
        });
      }
    }

    // Defect 3a: gates/[gateId]/report parity with a token holding gates:report
    const gatesToken = (
      await issueToken(
        {
          projectId,
          name: "gates-proj",
          tokenKind: "project",
          ownerUserId: null,
          scopes: ["gates:report"],
        },
        db,
      )
    ).secret;

    await expectParity404(
      await extGateReportPost(
        makeJsonReq(
          `http://localhost/api/v1/ext/runs/${missingRunId}/gates/${gateId}/report`,
          "POST",
          { token: gatesToken, body: { status: "passed" } },
        ),
        { params: Promise.resolve({ runId: missingRunId, gateId }) },
      ),
      await extGateReportPost(
        makeJsonReq(
          `http://localhost/api/v1/ext/runs/${privateRunId}/gates/${gateId}/report`,
          "POST",
          { token: gatesToken, body: { status: "passed" } },
        ),
        { params: Promise.resolve({ runId: privateRunId, gateId }) },
      ),
      { code: "NOT_FOUND", message: "resource not found" },
    );

    // Defect 3b: human HITL on private scratch with a token having hitl:respond ONLY (lacking hitl:respond:human) -> 404 (not 403!)
    const humanHitlId = randomUUID();

    await db.insert(schema.hitlRequests).values({
      id: humanHitlId,
      runId: privateRunId,
      stepId: "review",
      kind: "human",
      prompt: "PRIVATE_HUMAN_HITL",
      schema: {},
    });

    const limitedMemberToken = (
      await issueToken(
        {
          projectId,
          name: "limited-member",
          tokenKind: "user",
          ownerUserId: memberId,
          scopes: ["hitl:respond"],
        },
        db,
      )
    ).secret;

    const limitedRes = await extHitlRespondPost(
      makeJsonReq(
        `http://localhost/api/v1/ext/runs/${privateRunId}/hitl/${humanHitlId}/respond`,
        "POST",
        { token: limitedMemberToken, body: { response: "ok" } },
      ),
      {
        params: Promise.resolve({
          runId: privateRunId,
          hitlRequestId: humanHitlId,
        }),
      },
    );

    expect(limitedRes.status).toBe(404);
    expect(await limitedRes.json()).toEqual({
      code: "NOT_FOUND",
      message: "resource not found",
    });
  });

  it("Defect 3c: guardOperationalScratchRoute enforces 404 run_unavailable and 403 UNAUTHORIZED before 400 body validation", async () => {
    const missingRunId = randomUUID();

    // 1. Missing UUID + invalid body -> 404 run_unavailable (not 400)
    sessionState.userId = memberId;
    for (const [fn, path] of [
      [opAckPost, "operational/acknowledge"],
      [opCleanupPost, "operational/cleanup/retry"],
      [opContinuationPost, "operational/continuation/retry"],
    ] as const) {
      await expectParity404(
        await fn(
          makeJsonReq(
            `http://localhost/api/runs/${missingRunId}/${path}`,
            "POST",
            {
              body: { invalid: true },
            },
          ),
          { params: Promise.resolve({ runId: missingRunId }) },
        ),
        await fn(
          makeJsonReq(
            `http://localhost/api/runs/${privateRunId}/${path}`,
            "POST",
            {
              body: { invalid: true },
            },
          ),
          { params: Promise.resolve({ runId: privateRunId }) },
        ),
        { code: "PRECONDITION", details: { reason: "run_unavailable" } },
      );
    }

    // 2. Demoted viewer author on own private scratch + invalid body -> 403 UNAUTHORIZED (not 400)
    const viewerScratch = await seedScratchRun(db, {
      projectId,
      createdByUserId: viewerId,
      visibility: "private",
      status: "Failed",
      dialogStatus: "Crashed",
    });

    sessionState.userId = viewerId;
    for (const [fn, path] of [
      [opAckPost, "operational/acknowledge"],
      [opCleanupPost, "operational/cleanup/retry"],
      [opContinuationPost, "operational/continuation/retry"],
    ] as const) {
      const res = await fn(
        makeJsonReq(
          `http://localhost/api/runs/${viewerScratch.runId}/${path}`,
          "POST",
          { body: { invalid: true } },
        ),
        { params: Promise.resolve({ runId: viewerScratch.runId }) },
      );

      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({ code: "UNAUTHORIZED" });
    }
  });

  it("Defect 3d: POST /api/admin/execution-host/slots/not-a-uuid/stop returns 401/403 (not 404) for unauthenticated and non-admin callers", async () => {
    sessionState.userId = null;
    const unauthRes = await adminStopPost(
      makeJsonReq(
        "http://localhost/api/admin/execution-host/slots/not-a-uuid/stop",
        "POST",
      ),
      { params: Promise.resolve({ runId: "not-a-uuid" }) },
    );

    expect(unauthRes.status).toBe(401);

    for (const nonAdminId of [memberId, viewerId]) {
      sessionState.userId = nonAdminId;
      const res = await adminStopPost(
        makeJsonReq(
          "http://localhost/api/admin/execution-host/slots/not-a-uuid/stop",
          "POST",
        ),
        { params: Promise.resolve({ runId: "not-a-uuid" }) },
      );

      expect(res.status).toBe(403);
    }
  });

  it("Defects N1 & N2: POST /promote and POST /hitl/[hitlRequestId]/respond return identical 404 run_unavailable for missing UUID vs foreign private scratch", async () => {
    const missingRunId = randomUUID();
    const randomHitlId = randomUUID();

    for (const actorUserId of [memberId, globalAdminId]) {
      sessionState.userId = actorUserId;
      const missingParams = Promise.resolve({ runId: missingRunId });
      const privateParams = Promise.resolve({ runId: privateRunId });

      await expectParity404(
        await promotePost(
          makeJsonReq(
            `http://localhost/api/runs/${missingRunId}/promote`,
            "POST",
            { body: { mode: "pull_request" } },
          ),
          { params: missingParams },
        ),
        await promotePost(
          makeJsonReq(
            `http://localhost/api/runs/${privateRunId}/promote`,
            "POST",
            { body: { mode: "pull_request" } },
          ),
          { params: privateParams },
        ),
        {
          code: "PRECONDITION",
          message: "Run is unavailable",
          details: { reason: "run_unavailable" },
        },
      );

      await expectParity404(
        await promotePost(
          makeJsonReq(
            `http://localhost/api/runs/${missingRunId}/promote`,
            "POST",
            { body: {} },
          ),
          { params: missingParams },
        ),
        await promotePost(
          makeJsonReq(
            `http://localhost/api/runs/${privateRunId}/promote`,
            "POST",
            { body: {} },
          ),
          { params: privateParams },
        ),
        {
          code: "PRECONDITION",
          message: "Run is unavailable",
          details: { reason: "run_unavailable" },
        },
      );

      await expectParity404(
        await hitlRespondPost(
          makeJsonReq(
            `http://localhost/api/runs/${missingRunId}/hitl/${randomHitlId}/respond`,
            "POST",
            { body: { optionId: "allow_once" } },
          ),
          {
            params: Promise.resolve({
              runId: missingRunId,
              hitlRequestId: randomHitlId,
            }),
          },
        ),
        await hitlRespondPost(
          makeJsonReq(
            `http://localhost/api/runs/${privateRunId}/hitl/${privateHitlId}/respond`,
            "POST",
            { body: { optionId: "allow_once" } },
          ),
          {
            params: Promise.resolve({
              runId: privateRunId,
              hitlRequestId: privateHitlId,
            }),
          },
        ),
        {
          code: "PRECONDITION",
          message: "Run is unavailable",
          details: { reason: "run_unavailable" },
        },
      );
    }
  });

  it("Spec 1: POST /api/v1/ext/runs/[runId]/operator-message on project scratch returns 404 for teammate personal token, 403 for non-personal token, 202 for author personal token", async () => {
    const sharedMsgRunId = randomUUID();
    const sharedBranch = `maister/scratch-${sharedMsgRunId.slice(0, 8)}`;
    const sharedWtPath = join(tmpRoot, "worktrees", sharedMsgRunId);

    await git(
      repoPath,
      "worktree",
      "add",
      "-b",
      sharedBranch,
      sharedWtPath,
      "main",
    );
    await db.insert(schema.runs).values({
      id: sharedMsgRunId,
      projectId,
      runKind: "scratch",
      status: "Running",
      executionDataPlaneMode: "canonical_events_v1",
      flowVersion: "scratch",
      flowRevision: "manual",
      createdByUserId: authorId,
      runnerId,
      capabilityAgent: "claude",
      runnerSnapshot: testRunnerSnapshot(runnerId, "claude"),
    });
    await db.insert(schema.scratchRuns).values({
      runId: sharedMsgRunId,
      projectId,
      name: "SHARED_MSG_SCRATCH",
      initialPrompt: "SHARED_MSG_PROMPT",
      baseBranch: "main",
      baseCommit: (await git(repoPath, "rev-parse", "HEAD")).trim(),
      dialogStatus: "Running",
      createdByUserId: authorId,
      visibility: "project",
    });
    await db.insert(schema.workspaces).values({
      id: randomUUID(),
      runId: sharedMsgRunId,
      projectId,
      branch: sharedBranch,
      worktreePath: sharedWtPath,
      parentRepoPath: repoPath,
    });
    await db.insert(schema.runSessions).values({
      id: randomUUID(),
      runId: sharedMsgRunId,
      sessionName: "scratch",
      runnerId,
      capabilityAgent: "claude",
      runnerSnapshot: testRunnerSnapshot(runnerId, "claude"),
      hostSessionId: "sup-sess-shared-msg",
      acpSessionId: "acp-sess-shared-msg",
    });

    const teammateRes = await extOperatorMsgPost(
      makeJsonReq(
        `http://localhost/api/v1/ext/runs/${sharedMsgRunId}/operator-message`,
        "POST",
        {
          token: memberPersonalProjectToken,
          body: { message: "teammate probe" },
          headers: { "idempotency-key": randomUUID() },
        },
      ),
      { params: Promise.resolve({ runId: sharedMsgRunId }) },
    );

    expect(teammateRes.status).toBe(404);
    expect(await teammateRes.json()).toEqual({
      code: "NOT_FOUND",
      message: "resource not found",
    });

    const nonPersonalRes = await extOperatorMsgPost(
      makeJsonReq(
        `http://localhost/api/v1/ext/runs/${sharedMsgRunId}/operator-message`,
        "POST",
        {
          token: projectServiceToken,
          body: { message: "service probe" },
          headers: { "idempotency-key": randomUUID() },
        },
      ),
      { params: Promise.resolve({ runId: sharedMsgRunId }) },
    );

    expect(nonPersonalRes.status).toBe(403);

    const authorRes = await extOperatorMsgPost(
      makeJsonReq(
        `http://localhost/api/v1/ext/runs/${sharedMsgRunId}/operator-message`,
        "POST",
        {
          token: authorPersonalProjectToken,
          body: { message: "author steer" },
          headers: { "idempotency-key": randomUUID() },
        },
      ),
      { params: Promise.resolve({ runId: sharedMsgRunId }) },
    );

    expect(authorRes.status, await authorRes.clone().text()).toBe(202);
  });

  it("Spec 6: loadRetainedResultForUser returns null for teammate and global admin on private scratch and returns result for author", async () => {
    const retainedRun = await seedScratchRun(db, {
      projectId,
      createdByUserId: authorId,
      visibility: "private",
      status: "Done",
      dialogStatus: "Done",
      name: "PRIVATE_RETAINED_SCRATCH",
    });

    await db.insert(schema.runResults).values({
      id: randomUUID(),
      runId: retainedRun.runId,
      revision: 1,
      validity: "valid",
      schemaRef: "maister://test-result.v1",
      schemaSha256: "a".repeat(64),
      schemaVersion: 1,
      producerKind: "agent_session",
      producerRef: "scratch",
      value: { secret: "CANARY_RETAINED_RESULT" },
      valueBytes: 34,
      artifactManifest: [],
      engineVersion: "3.15.0",
    });

    await expect(
      loadRetainedResultForUser(db, memberId, {
        runId: retainedRun.runId,
        revision: 1,
      }),
    ).resolves.toBeNull();

    await expect(
      loadRetainedResultForUser(db, globalAdminId, {
        runId: retainedRun.runId,
        revision: 1,
      }),
    ).resolves.toBeNull();

    await expect(
      loadRetainedResultForUser(db, authorId, {
        runId: retainedRun.runId,
        revision: 1,
      }),
    ).resolves.toMatchObject({
      runId: retainedRun.runId,
      revision: 1,
      value: { secret: "CANARY_RETAINED_RESULT" },
    });
  });

  it("Spec 7: operational-route helpers fail closed with 404 on foreign private scratch for teammate and global admin", async () => {
    for (const actorUserId of [memberId, globalAdminId]) {
      sessionState.userId = actorUserId;

      const ackRes = await acknowledgeOperationalRoute(
        makeJsonReq("http://localhost/api/runs/op/acknowledge", "POST", {
          body: { reason: "operation_failure", revision: 1 },
        }),
        privateRunId,
      );
      const retryRes = await retryOperationalRoute(
        makeJsonReq("http://localhost/api/runs/op/cleanup/retry", "POST", {
          body: { expectedRevision: 1 },
        }),
        privateRunId,
      );
      const contRes = await recheckOperationalContinuationRoute(
        makeJsonReq("http://localhost/api/runs/op/continuation/retry", "POST", {
          body: { observation: "a".repeat(32) },
        }),
        privateRunId,
      );

      expect(ackRes.status).toBe(404);
      expect(retryRes.status).toBe(404);
      expect(contRes.status).toBe(404);
    }
  });
});
