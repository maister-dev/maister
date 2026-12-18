// T6.2 (RED): failing unit tests for
//   GET /api/runs/[runId]/artifacts/[artifactId]/payload.
//
// Contract (module not built yet — RED on the missing `../route` import):
//   GET(req, { params: Promise<{ runId, artifactId }> }) in
//     web/app/api/runs/[runId]/artifacts/[artifactId]/payload/route.ts
//   - auth: requireActiveSession() → projectId from the RUN ROW →
//     requireProjectAction(projectId, "readBoard")  (401 / 403)
//   - load the artifact by (id = artifactId AND run_id = runId); 404 on
//     mismatch (cross-run leak prevention) or absence
//   - dispatch by locator.kind:
//       inline        → 200 text/plain == locator.text
//       gate-verdict  → 200 application/json == gate_results.verdict
//       hitl-response → 200 application/json == hitl_requests.response
//       git-range     → 200 text/plain == diffRange(...) output
//       git-log       → 200 text/plain == logRange(...) output
//       file          → read UNDER the run dir (path-confined):
//                         in-dir file  → 200 contents
//                         traversal     → 404 (never read outside)
//                         deleted file  → 410 (gone)
//
// The `file` cases use REAL fs (a temp MAISTER_RUNTIME_ROOT) — NOT mocked —
// to prove path confinement for real. Everything else mocks the module
// boundary so the route's auth + dispatch is what's under test.

import type { ArtifactInstance } from "@/lib/db/schema";

import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { requireActiveSession, requireProjectAction } from "@/lib/authz";
import {
  artifactInstances as artifactInstancesTable,
  gateResults as gateResultsTable,
  hitlRequests as hitlRequestsTable,
} from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import {
  getRuntimeObjectForRun,
  openRuntimeObjectContent,
} from "@/lib/execution-host/runtime-objects";
import { getRunDetail } from "@/lib/queries/run";
import { diffRange, logRange } from "@/lib/worktree";

const RUN_ID = "run-pl-1";
const SLUG = "proj-pl";
const PROJECT_ID = "project-pl-1";
const WORKTREE_PATH = "/repos/demo/.maister/worktrees/run-pl-1";
const BRANCH = "maister/task-1-attempt-1";
// PR2/F3: git locators store an immutable head SHA distinct from the live
// branch, so the route MUST render against locator.headRef, not detail.branch.
const HEAD_SHA = "9c4e1f0a8b7d6c5e4f3a2b1c0d9e8f7a6b5c4d3e";

type Row = Record<string, unknown>;
type Tables = {
  artifact_instances: Row[];
  gate_results: Row[];
  hitl_requests: Row[];
};

const dbState: { tables: Tables } = {
  tables: { artifact_instances: [], gate_results: [], hitl_requests: [] },
};

function tableOf(t: unknown): keyof Tables {
  if (t === artifactInstancesTable) return "artifact_instances";
  if (t === gateResultsTable) return "gate_results";
  if (t === hitlRequestsTable) return "hitl_requests";
  throw new Error("unknown table");
}

// A permissive fake: `.where()` returns the full table; the route filters in
// memory (by id+run_id / gateResultId / hitlRequestId). Each test seeds only
// the rows it needs, so returning the whole (tiny) table is sufficient.
const selectChain = () => ({
  from: (table: unknown) => ({
    where: async () => dbState.tables[tableOf(table)],
  }),
});

const fakeDb = { select: selectChain, transaction: vi.fn() };

// These route fixtures represent legacy runs; native source policy is exercised with real Postgres in findings-disclosure.integration.test.ts.
vi.mock("@/lib/brain/knowledge-run-disclosure", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("@/lib/brain/knowledge-run-disclosure")
  >()),
  assertRunKnowledgeDisclosure: vi.fn(async () => undefined),
  protectRunKnowledgeStream: vi.fn(
    async (
      _db: unknown,
      _recipient: unknown,
      _runId: string,
      body: ReadableStream<Uint8Array>,
      recheck?: () => Promise<void>,
    ) => {
      if (recheck) await recheck();
      return body;
    },
  ),
}));

vi.mock("@/lib/db/client", () => ({
  getDb: () => fakeDb,
}));

vi.mock("@/lib/authz", () => ({
  requireActiveSession: vi.fn(async () => ({
    id: "user-1",
    role: "member",
    accountStatus: "active",
    mustChangePassword: false,
  })),
  requireProjectAction: vi.fn(async () => ({
    user: {
      id: "user-1",
      role: "viewer",
      accountStatus: "active",
      mustChangePassword: false,
    },
    role: "viewer",
  })),
}));

vi.mock("@/lib/queries/run", () => ({
  getRunDetail: vi.fn(async () => ({
    runId: RUN_ID,
    projectId: PROJECT_ID,
    projectSlug: SLUG,
    status: "Review",
    currentStepId: null,
    branch: BRANCH,
    worktreePath: WORKTREE_PATH,
    agent: "claude",
    pendingHitl: null,
    takeoverOwnerUserId: null,
  })),
}));

vi.mock("@/lib/worktree", () => ({
  DIFF_TRUNCATED_MARKER:
    "\n\n[maister: diff truncated — exceeded EXEC_MAX_BUFFER bound]\n",
  diffRange: vi.fn(async () => ({
    text: "diff --git a/x b/x\n+added\n",
    truncated: false,
  })),
  logRange: vi.fn(async () => "abc1234 commit one\n"),
}));

vi.mock("@/lib/execution-host/runtime-objects", () => ({
  getRuntimeObjectForRun: vi.fn(),
  openRuntimeObjectContent: vi.fn(),
}));

let runtimeRoot: string;
const ORIGINAL_RUNTIME_ROOT = process.env.MAISTER_RUNTIME_ROOT;

function runDir(): string {
  return join(runtimeRoot, ".maister", SLUG, "runs", RUN_ID);
}

function seedArtifact(
  overrides: Partial<ArtifactInstance> & {
    locator: ArtifactInstance["locator"];
  },
  runId: string = RUN_ID,
): string {
  const id = (overrides.id as string) ?? "art-1";

  dbState.tables.artifact_instances.push({
    id,
    runId,
    nodeAttemptId: null,
    nodeId: "implement",
    attempt: 1,
    artifactDefId: overrides.artifactDefId ?? null,
    kind: overrides.kind ?? "log",
    producer: "runner",
    locator: overrides.locator,
    uri: null,
    hash: null,
    sizeBytes: null,
    validity: "current",
    requiredFor: null,
    visibility: "internal",
    retention: "run",
    monotonicId: null,
    supersededById: null,
    createdAt: new Date("2026-06-01T10:00:00Z"),
  });

  return id;
}

async function invokeGet(
  artifactId: string,
  runId: string = RUN_ID,
  headers?: HeadersInit,
  query = "",
) {
  const { GET } = await import("../route");
  const req = new NextRequest(
    new Request(
      `http://localhost/api/runs/${runId}/artifacts/${artifactId}/payload${query}`,
      { method: "GET", headers },
    ),
  );

  return GET(req, { params: Promise.resolve({ runId, artifactId }) });
}

beforeEach(() => {
  dbState.tables = {
    artifact_instances: [],
    gate_results: [],
    hitl_requests: [],
  };

  runtimeRoot = mkdtempSync(join(tmpdir(), "rt-payload-"));
  process.env.MAISTER_RUNTIME_ROOT = runtimeRoot;
  mkdirSync(runDir(), { recursive: true });

  vi.mocked(requireActiveSession).mockClear();
  vi.mocked(requireActiveSession).mockResolvedValue({
    id: "user-1",
    role: "member",
    accountStatus: "active",
    mustChangePassword: false,
  } as never);

  vi.mocked(requireProjectAction).mockClear();
  vi.mocked(requireProjectAction).mockResolvedValue({
    user: {
      id: "user-1",
      role: "viewer",
      accountStatus: "active",
      mustChangePassword: false,
    },
    role: "viewer",
  } as never);

  vi.mocked(getRunDetail).mockClear();
  vi.mocked(diffRange).mockClear();
  vi.mocked(diffRange).mockResolvedValue({
    text: "diff --git a/x b/x\n+added\n",
    truncated: false,
  });
  vi.mocked(logRange).mockClear();
  vi.mocked(logRange).mockResolvedValue("abc1234 commit one\n");
  vi.mocked(getRuntimeObjectForRun).mockReset();
  vi.mocked(getRuntimeObjectForRun).mockResolvedValue(null);
  vi.mocked(openRuntimeObjectContent).mockReset();
});

afterEach(() => {
  if (ORIGINAL_RUNTIME_ROOT === undefined) {
    delete process.env.MAISTER_RUNTIME_ROOT;
  } else {
    process.env.MAISTER_RUNTIME_ROOT = ORIGINAL_RUNTIME_ROOT;
  }
});

describe("GET /api/runs/[runId]/artifacts/[artifactId]/payload", () => {
  it("returns 401 when the session is not active", async () => {
    seedArtifact({ locator: { kind: "inline", text: "hi" } });
    vi.mocked(requireActiveSession).mockRejectedValueOnce(
      new MaisterError("UNAUTHENTICATED", "Sign in required"),
    );

    const res = await invokeGet("art-1");

    expect(res.status).toBe(401);
  });

  it("returns 403 when the caller lacks readBoard on the run's project", async () => {
    seedArtifact({ locator: { kind: "inline", text: "hi" } });
    vi.mocked(requireProjectAction).mockRejectedValueOnce(
      new MaisterError("UNAUTHORIZED", "not a project member"),
    );

    const res = await invokeGet("art-1");

    expect(res.status).toBe(403);
    expect(diffRange).not.toHaveBeenCalled();
  });

  it("returns 404 when the artifact belongs to a different run (no cross-run leak)", async () => {
    // Artifact exists, but its run_id is some OTHER run.
    seedArtifact(
      { id: "art-other", locator: { kind: "inline", text: "secret" } },
      "run-OTHER",
    );

    const res = await invokeGet("art-other", RUN_ID);

    expect(res.status).toBe(404);
  });

  it("returns 404 when the artifact does not exist", async () => {
    const res = await invokeGet("ghost");

    expect(res.status).toBe(404);
  });

  it("inline locator → 200 text/plain == locator.text", async () => {
    seedArtifact({
      id: "art-inline",
      locator: { kind: "inline", text: "hello payload" },
    });

    const res = await invokeGet("art-inline");

    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/plain");
    expect(await res.text()).toBe("hello payload");
  });

  it("gate-verdict locator → 200 application/json == gate_results.verdict", async () => {
    const verdict = { verdict: "pass", confidence: 0.9, reasons: ["ok"] };

    dbState.tables.gate_results.push({
      id: "gate-1",
      runId: RUN_ID,
      verdict,
    });
    seedArtifact({
      id: "art-gate",
      kind: "ai_judgment",
      locator: { kind: "gate-verdict", gateResultId: "gate-1" },
    });

    const res = await invokeGet("art-gate");

    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("application/json");
    expect(await res.json()).toEqual(verdict);
  });

  it("hitl-response locator → 200 application/json == hitl_requests.response", async () => {
    const response = { decision: "approve", comments: "lgtm" };

    dbState.tables.hitl_requests.push({
      id: "hitl-1",
      runId: RUN_ID,
      response,
    });
    seedArtifact({
      id: "art-hitl",
      kind: "human_note",
      locator: { kind: "hitl-response", hitlRequestId: "hitl-1" },
    });

    const res = await invokeGet("art-hitl");

    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("application/json");
    expect(res.headers.get("content-disposition")).toMatch(
      /^attachment; filename="[A-Za-z0-9._-]+\.json"; filename\*=UTF-8''/,
    );
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("content-security-policy")).toBe(
      "sandbox; default-src 'none'",
    );
    expect(res.headers.get("cache-control")).toBe("private, no-store");
    expect(await res.json()).toEqual(response);
  });

  // Error taxonomy (S3.8): the payload route maps execution-object refusals
  // to the same distinct outcomes as the content route.
  it.each([
    ["runtime_object_missing", 404, "Artifact payload is missing."],
    ["runtime_object_deleted", 410, "Artifact payload is gone (file deleted)."],
    [
      "runtime_object_integrity_mismatch",
      422,
      "Artifact payload failed its integrity check.",
    ],
  ] as const)(
    "execution-object locator refused with %s → %s",
    async (reason, status, message) => {
      const objectId = "d0b23d15-a3de-49e8-a73f-5e9e96c847cb";

      vi.mocked(openRuntimeObjectContent).mockRejectedValueOnce(
        new MaisterError("PRECONDITION", "runtime object refused", {
          details: { reason },
        }),
      );
      seedArtifact({
        id: `art-object-${reason}`,
        locator: { kind: "execution-object", objectId },
      });

      const res = await invokeGet(`art-object-${reason}`);

      expect(res.status).toBe(status);
      expect(await res.json()).toEqual({ code: "PRECONDITION", message });
    },
  );

  it("cloaks a private run that becomes unavailable during object transfer", async () => {
    const id = seedArtifact({
      locator: { kind: "execution-object", objectId: "assigned-object" },
    });
    fakeDb.transaction.mockRejectedValueOnce(
      new MaisterError("PRECONDITION", "private details", {
        details: { reason: "resource_unavailable" },
      }),
    );
    vi.mocked(openRuntimeObjectContent).mockImplementationOnce(async ({ authorizeWindow }) => {
      await authorizeWindow?.();
      throw new Error("Expected transfer authorization to refuse the window");
    });

    const res = await invokeGet(id);

    expect(fakeDb.transaction).toHaveBeenCalledOnce();
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ message: "not found" });
  });

  it("returns a retryable refusal for an unavailable artifact host", async () => {
    const id = seedArtifact({
      locator: { kind: "execution-object", objectId: "assigned-object" },
    });
    vi.mocked(openRuntimeObjectContent).mockRejectedValueOnce(
      new MaisterError("EXECUTOR_UNAVAILABLE", "private supervisor locator"),
    );

    const res = await invokeGet(id, RUN_ID, undefined, "?view=preview");

    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({
      code: "EXECUTOR_UNAVAILABLE",
      message: "The artifact's execution host is unavailable.",
    });
  });

  it("execution-object locator → 200 uses the manager-authorized opaque content contract", async () => {
    const objectId = "d0b23d15-a3de-49e8-a73f-5e9e96c847cb";
    const body = new TextEncoder().encode("host-owned artifact");

    vi.mocked(openRuntimeObjectContent).mockResolvedValue({
      object: {
        id: objectId,
        logicalName: "plan.log",
        mimeType: "text/html",
        sha256: "abc",
      },
      content: {
        body: new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(body);
            controller.close();
          },
        }),
        contentLength: body.byteLength,
        contentRange: `bytes 0-${body.byteLength - 1}/${body.byteLength}`,
        contentDigest: "sha-256=:abc=:",
        reprDigest: "sha-256=:representation=:",
        etag: '"1-abc"',
      },
    } as never);
    seedArtifact({
      id: "art-object",
      locator: { kind: "execution-object", objectId },
    });

    const res = await invokeGet("art-object");

    expect(res.status).toBe(206);
    // AT-12 (D5): the object's supplied MIME was `text/html`; the payload route
    // exposes the same bytes as the content route and applies the same
    // attachment policy — the earlier inline text/plain assumption is retired.
    expect(res.headers.get("content-type")).toBe("application/octet-stream");
    expect(res.headers.get("content-disposition")).toBe(
      `attachment; filename="plan.log"; filename*=UTF-8''plan.log`,
    );
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("content-security-policy")).toBe(
      "sandbox; default-src 'none'",
    );
    expect(res.headers.get("cache-control")).toBe("private, no-store");
    expect(res.headers.get("content-range")).toBe(
      `bytes 0-${body.byteLength - 1}/${body.byteLength}`,
    );
    expect(res.headers.get("etag")).toBe('"1-abc"');
    expect(await res.text()).toBe("host-owned artifact");
    expect(openRuntimeObjectContent).toHaveBeenCalledWith({
      authorizeWindow: expect.any(Function),
      db: fakeDb,
      runId: RUN_ID,
      objectId,
      range: undefined,
      signal: expect.any(AbortSignal),
    });
  });

  it("execution-object locator requires the repository-content grant a viewer lacks", async () => {
    // AB-12 follow-up: agent output can quote any file the agent read, so the
    // payload route carries the same `readRepoFiles` grant as the direct
    // content route. Board-level (`readBoard`) access alone is not enough.
    vi.mocked(requireProjectAction).mockImplementation(
      async (_projectId, action) => {
        if (action === "readRepoFiles")
          throw new MaisterError(
            "UNAUTHORIZED",
            "repository content permission is required",
          );

        return { role: "viewer" } as never;
      },
    );
    seedArtifact({
      id: "art-object-viewer",
      locator: {
        kind: "execution-object",
        objectId: "d0b23d15-a3de-49e8-a73f-5e9e96c847cb",
      },
    });

    const res = await invokeGet("art-object-viewer");

    expect(res.status).toBe(403);
    expect(openRuntimeObjectContent).not.toHaveBeenCalled();
    expect(requireProjectAction).toHaveBeenCalledWith(
      expect.any(String),
      "readRepoFiles",
    );
  });

  it.each([
    "default:consensus-draft",
    "default:consensus-verdict",
    "default:consensus-synthesis",
  ])(
    "inline %s agent output requires the repository-content grant a viewer lacks",
    async (artifactDefId) => {
      vi.mocked(requireProjectAction).mockImplementation(
        async (_projectId, action) => {
          if (action === "readRepoFiles")
            throw new MaisterError(
              "UNAUTHORIZED",
              "repository content permission is required",
            );

          return { role: "viewer" } as never;
        },
      );
      seedArtifact({
        id: "art-consensus-viewer",
        artifactDefId,
        locator: { kind: "inline", text: "quoted repository source" },
      });

      const res = await invokeGet("art-consensus-viewer");
      const body = await res.text();

      expect(res.status).toBe(403);
      expect(body).not.toContain("quoted repository source");
      expect(requireProjectAction).toHaveBeenCalledWith(
        expect.any(String),
        "readRepoFiles",
      );
    },
  );

  it("a member with the repository-content grant reads a consensus draft", async () => {
    seedArtifact({
      id: "art-consensus-member",
      artifactDefId: "default:consensus-draft",
      locator: { kind: "inline", text: "full draft body" },
    });

    const res = await invokeGet("art-consensus-member");

    expect(res.status).toBe(200);
    expect(await res.text()).toBe("full draft body");
    expect(requireProjectAction).toHaveBeenCalledWith(
      expect.any(String),
      "readRepoFiles",
    );
  });

  it("other inline evidence stays board evidence at readBoard", async () => {
    seedArtifact({
      id: "art-round-debate",
      artifactDefId: "consensus-round-debate",
      locator: { kind: "inline", text: "{}" },
    });

    const res = await invokeGet("art-round-debate");

    expect(res.status).toBe(200);
    expect(requireProjectAction).not.toHaveBeenCalledWith(
      expect.any(String),
      "readRepoFiles",
    );
  });

  it("execution-object locator rejects an invalid range without exposing host details", async () => {
    const objectId = "d0b23d15-a3de-49e8-a73f-5e9e96c847cb";

    seedArtifact({
      id: "art-object-invalid-range",
      locator: { kind: "execution-object", objectId },
    });

    vi.mocked(getRuntimeObjectForRun).mockResolvedValueOnce({
      object: { sizeBytes: 128n },
    } as never);
    const res = await invokeGet("art-object-invalid-range", RUN_ID, {
      range: "bytes=-64",
    });

    expect(res.status).toBe(416);
    expect(res.headers.get("cache-control")).toBe("private, no-store");
    expect(res.headers.get("content-range")).toBe("bytes */128");
    expect(await res.json()).toEqual({
      code: "PRECONDITION",
      message: "artifact payload Range must be one bounded byte range",
      details: { reason: "runtime_object_range_invalid" },
    });
    expect(openRuntimeObjectContent).not.toHaveBeenCalled();
  });

  it("maps authorizeWindow resource_unavailable and source_access_revoked refusals to 404 (T14-2 / T14-11)", async () => {
    const objectId = "d0b23d15-a3de-49e8-a73f-5e9e96c847cb";
    seedArtifact({
      id: "art-object-revoked",
      locator: { kind: "execution-object", objectId },
    });

    vi.mocked(openRuntimeObjectContent).mockImplementationOnce(async (args) => {
      await args.authorizeWindow?.();
      throw new Error("should have refused inside authorizeWindow");
    });
    fakeDb.transaction.mockRejectedValueOnce(
      new MaisterError("PRECONDITION", "Attachment source is unavailable", {
        details: { reason: "resource_unavailable" },
      }),
    );

    const res1 = await invokeGet("art-object-revoked");
    expect(res1.status).toBe(404);
    expect(res1.headers.get("cache-control")).toBe("private, no-store");

    vi.mocked(openRuntimeObjectContent).mockImplementationOnce(async (args) => {
      await args.authorizeWindow?.();
      throw new Error("should have refused inside authorizeWindow");
    });
    fakeDb.transaction.mockRejectedValueOnce(
      new MaisterError("UNAUTHORIZED", "Workspace access revoked", {
        details: { reason: "source_access_revoked" },
      }),
    );

    const res2 = await invokeGet("art-object-revoked");
    expect(res2.status).toBe(404);
  });

  it.each([
    { kind: "file" as const, path: "notes.txt" },
    { kind: "git-range" as const, baseCommit: "base-sha", headRef: HEAD_SHA },
    { kind: "git-log" as const, baseRef: "base-sha", headRef: HEAD_SHA },
  ])(
    "rejects readBoard-only viewers with 403 for $kind locators (T14-11)",
    async (locator) => {
      vi.mocked(requireProjectAction).mockImplementation(
        async (_projectId, action) => {
          if (action === "readRepoFiles")
            throw new MaisterError(
              "UNAUTHORIZED",
              "repository content permission is required",
            );

          return { role: "viewer" } as never;
        },
      );
      seedArtifact({
        id: `art-${locator.kind}-viewer`,
        locator,
      });

      const res = await invokeGet(`art-${locator.kind}-viewer`);

      expect(res.status).toBe(403);
      expect(requireProjectAction).toHaveBeenCalledWith(
        PROJECT_ID,
        "readRepoFiles",
      );
      expect(diffRange).not.toHaveBeenCalled();
      expect(logRange).not.toHaveBeenCalled();
    },
  );

  it("execution-object locator forwards a single valid range to the manager contract", async () => {
    const objectId = "d0b23d15-a3de-49e8-a73f-5e9e96c847cb";
    const body = new TextEncoder().encode("owned");

    vi.mocked(openRuntimeObjectContent).mockResolvedValue({
      object: { id: objectId, logicalName: "plan.log", mimeType: "text/plain" },
      content: {
        body: new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(body);
            controller.close();
          },
        }),
        contentLength: body.byteLength,
        contentRange: "bytes 4-8/10",
        contentDigest: "sha-256=:abc=:",
        reprDigest: "sha-256=:representation=:",
        etag: '"1-abc"',
      },
    } as never);
    seedArtifact({
      id: "art-object-range",
      locator: { kind: "execution-object", objectId },
    });

    const res = await invokeGet("art-object-range", RUN_ID, {
      range: "bytes=4-8",
    });

    expect(res.status).toBe(206);
    expect(await res.text()).toBe("owned");
    expect(openRuntimeObjectContent).toHaveBeenCalledWith({
      authorizeWindow: expect.any(Function),
      db: fakeDb,
      runId: RUN_ID,
      objectId,
      range: { start: 4, end: 8 },
      signal: expect.any(AbortSignal),
    });
  });

  it("git-range locator → 200 text/plain == diffRange output, called with the stored headRef SHA", async () => {
    seedArtifact({
      id: "art-diff",
      kind: "diff",
      locator: { kind: "git-range", baseCommit: "abc1234", headRef: HEAD_SHA },
    });

    const res = await invokeGet("art-diff");

    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/plain");
    // AT-12 (D5): server-derived text keeps its passive type but is delivered
    // as a no-store attachment under nosniff + a sandboxing CSP.
    expect(res.headers.get("content-disposition")).toMatch(
      /^attachment; filename="[A-Za-z0-9._-]+\.txt"; filename\*=UTF-8''/,
    );
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("content-security-policy")).toBe(
      "sandbox; default-src 'none'",
    );
    expect(res.headers.get("cache-control")).toBe("private, no-store");
    expect(await res.text()).toContain("diff --git");
    // F3: rendered against the stored immutable headRef, NOT the live branch.
    expect(diffRange).toHaveBeenCalledWith(
      expect.objectContaining({
        worktreePath: WORKTREE_PATH,
        branch: HEAD_SHA,
        baseRef: expect.any(String),
      }),
    );
  });

  it("git-log locator → 200 text/plain == logRange output, called with the stored headRef SHA", async () => {
    seedArtifact({
      id: "art-log",
      kind: "commit_set",
      locator: { kind: "git-log", baseRef: "main", headRef: HEAD_SHA },
    });

    const res = await invokeGet("art-log");

    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/plain");
    expect(await res.text()).toContain("commit one");
    // F3: rendered against the stored immutable headRef, NOT the live branch.
    expect(logRange).toHaveBeenCalledWith(
      expect.objectContaining({
        worktreePath: WORKTREE_PATH,
        branch: HEAD_SHA,
      }),
    );
  });

  // --- file locator: REAL fs path confinement (SECURITY) ------------------

  it("file locator (in-run-dir) → 200 returns the real file contents", async () => {
    const name = "implement.log";

    writeFileSync(join(runDir(), name), "real file body\n", "utf8");
    seedArtifact({
      id: "art-file",
      kind: "log",
      locator: { kind: "file", path: name },
    });

    const res = await invokeGet("art-file");

    expect(res.status).toBe(200);
    expect(await res.text()).toBe("real file body\n");
  });

  it("file locator traversal → 404 and NEVER reads the outside file", async () => {
    // Plant a sentinel OUTSIDE the run dir; if the route ever read it, the
    // body would contain this marker.
    const outside = join(runtimeRoot, "SECRET_OUTSIDE.txt");

    writeFileSync(outside, "TOP-SECRET-OUTSIDE\n", "utf8");
    // Sanity: the sentinel is real and readable by the test itself.
    expect(readFileSync(outside, "utf8")).toContain("TOP-SECRET-OUTSIDE");

    seedArtifact({
      id: "art-escape",
      kind: "generic_file",
      locator: { kind: "file", path: "../../../../SECRET_OUTSIDE.txt" },
    });

    const res = await invokeGet("art-escape");
    const body = await res.text();

    expect(res.status).toBe(404);
    expect(body).not.toContain("TOP-SECRET-OUTSIDE");
  });

  it("file locator whose target was deleted → 410 (gone)", async () => {
    // Seed an artifact pointing at a file that does NOT exist on disk.
    seedArtifact({
      id: "art-gone",
      kind: "log",
      locator: { kind: "file", path: "vanished.log" },
    });

    const res = await invokeGet("art-gone");

    expect(res.status).toBe(410);
  });

  // --- cross-run gate/hitl confinement (defense-in-depth) -----------------
  // The artifact belongs to the requested run, but its locator points at a
  // gate_results / hitl_requests row owned by a DIFFERENT run. The lookup must
  // scope on runId too, never serving another run's verdict/response.

  it("gate-verdict locator whose gate row belongs to another run → 404", async () => {
    dbState.tables.gate_results.push({
      id: "G",
      runId: "OTHER_RUN",
      verdict: { verdict: "pass", reasons: ["leaked"] },
    });
    seedArtifact({
      id: "art-gate-x",
      kind: "ai_judgment",
      locator: { kind: "gate-verdict", gateResultId: "G" },
    });

    const res = await invokeGet("art-gate-x");
    const body = await res.text();

    expect(res.status).toBe(404);
    expect(body).not.toContain("leaked");
  });

  it("hitl-response locator whose hitl row belongs to another run → 404", async () => {
    dbState.tables.hitl_requests.push({
      id: "H",
      runId: "OTHER_RUN",
      response: { decision: "approve", comments: "leaked" },
    });
    seedArtifact({
      id: "art-hitl-x",
      kind: "human_note",
      locator: { kind: "hitl-response", hitlRequestId: "H" },
    });

    const res = await invokeGet("art-hitl-x");
    const body = await res.text();

    expect(res.status).toBe(404);
    expect(body).not.toContain("leaked");
  });

  // --- ADR-120 (P2, Codex #1): the payload API contract is preserved. The
  // 256 KiB inline-injection cap MUST NOT reach the route — a large body comes
  // back FULL and untruncated even with the inline cap env set tiny. -----------

  it("inline > 256 KiB → 200 returns the FULL untruncated body (no injection cap on the route)", async () => {
    const big = "Z".repeat(300 * 1024);

    process.env.MAISTER_ARTIFACT_INLINE_MAX_BYTES = "1024";
    seedArtifact({ id: "art-big", locator: { kind: "inline", text: big } });

    const res = await invokeGet("art-big");
    const body = await res.text();

    expect(res.status).toBe(200);
    expect(body.length).toBe(300 * 1024);
    expect(body).not.toContain("truncated");

    delete process.env.MAISTER_ARTIFACT_INLINE_MAX_BYTES;
  });

  it("file > 256 KiB → 200 returns the FULL untruncated body (no injection cap on the route)", async () => {
    const previewLimit = 64 * 1024;
    const prefix = "F".repeat(previewLimit - 1);
    const big = prefix + "🧪" + "F".repeat(256 * 1024);

    process.env.MAISTER_ARTIFACT_INLINE_MAX_BYTES = "1024";
    writeFileSync(join(runDir(), "big.log"), big, "utf8");
    seedArtifact({
      id: "art-bigfile",
      kind: "log",
      locator: { kind: "file", path: "big.log" },
    });

    const res = await invokeGet("art-bigfile");
    const body = await res.text();

    expect(res.status).toBe(200);
    expect(body).toBe(big);

    const preview = await invokeGet(
      "art-bigfile",
      RUN_ID,
      undefined,
      "?view=preview",
    );

    expect(preview.status).toBe(200);
    expect(preview.headers.get("x-artifact-preview-truncated")).toBe("true");
    expect(await preview.text()).toBe(prefix);

    const exact = prefix + "F";

    writeFileSync(join(runDir(), "big.log"), exact);
    const complete = await invokeGet(
      "art-bigfile",
      RUN_ID,
      undefined,
      "?view=preview",
    );

    expect(complete.headers.get("x-artifact-preview-truncated")).toBe("false");
    expect(await complete.text()).toBe(exact);

    delete process.env.MAISTER_ARTIFACT_INLINE_MAX_BYTES;
  });

  it("previews a verified execution-object prefix with a server-owned range", async () => {
    const size = 64 * 1024;
    const objectId = "object-preview";

    seedArtifact({
      id: "art-object-preview",
      locator: { kind: "execution-object", objectId },
    });
    vi.mocked(openRuntimeObjectContent).mockResolvedValue({
      object: { logicalName: "large.log", sizeBytes: size + 1 },
      content: {
        body: new Response(new Uint8Array(size)).body,
        contentLength: size,
        contentRange: `bytes 0-${size - 1}/${size + 1}`,
        contentDigest: "sha-256=:prefix=:",
        reprDigest: "sha-256=:whole=:",
        etag: '"1-abc"',
      },
    } as never);
    const bad = await invokeGet(
      "art-object-preview",
      RUN_ID,
      { range: "bytes=1-3" },
      "?view=preview",
    );

    expect(bad.status).toBe(400);
    expect(bad.headers.get("cache-control")).toBe("private, no-store");
    expect(openRuntimeObjectContent).not.toHaveBeenCalled();
    const preview = await invokeGet(
      "art-object-preview",
      RUN_ID,
      undefined,
      "?view=preview",
    );

    expect(openRuntimeObjectContent).toHaveBeenCalledWith(
      expect.objectContaining({
        runId: RUN_ID,
        objectId,
        range: { start: 0, end: size - 1 },
      }),
    );
    expect(preview.status).toBe(200);
    expect(preview.headers.get("x-artifact-preview-truncated")).toBe("true");
    expect(preview.headers.get("content-range")).toBeNull();
    expect(preview.headers.get("content-digest")).toBe("sha-256=:prefix=:");
    expect((await preview.arrayBuffer()).byteLength).toBe(size);
  });
});
