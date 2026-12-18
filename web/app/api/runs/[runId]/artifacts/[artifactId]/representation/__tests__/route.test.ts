import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  artifactInstances as artifactInstancesTable,
  runs as runsTable,
} from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import { requireActiveSession, requireProjectAction } from "@/lib/authz";
import { assertRunKnowledgeDisclosure } from "@/lib/brain/knowledge-run-disclosure";
import { authorizeRuntimeObjectContentActor } from "@/lib/execution-host/runtime-object-access";
import {
  getRuntimeObjectForRun,
  readRuntimeObjectContent,
} from "@/lib/execution-host/runtime-objects";
import {
  authorizeProjectScratchRun,
  unavailableScratchRun,
} from "@/lib/scratch-runs/visibility";

type Row = Record<string, unknown>;

const state = vi.hoisted(() => ({
  runs: [] as Row[],
  artifacts: [] as Row[],
  artifactQueries: 0,
}));

const fakeDb = {
  select: () => ({
    from: (table: unknown) => ({
      where: async () => {
        if (table === runsTable) return state.runs;
        if (table === artifactInstancesTable) {
          state.artifactQueries += 1;
          return state.artifacts;
        }
        throw new Error("unexpected table");
      },
    }),
  }),
};

vi.mock("@/lib/db/client", () => ({
  getDb: () => fakeDb,
}));

vi.mock("@/lib/authz", () => ({
  requireActiveSession: vi.fn(),
  requireProjectAction: vi.fn(),
  httpStatusForAuthz: (code: string) =>
    code === "UNAUTHENTICATED"
      ? 401
      : code === "UNAUTHORIZED" ||
          code === "PASSWORD_CHANGE_REQUIRED" ||
          code === "ACCOUNT_INACTIVE"
        ? 403
        : null,
}));

vi.mock("@/lib/brain/knowledge-run-disclosure", () => ({
  assertRunKnowledgeDisclosure: vi.fn(async () => undefined),
}));

vi.mock("@/lib/scratch-runs/visibility", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/lib/scratch-runs/visibility")>();
  return {
    ...actual,
    authorizeProjectScratchRun: vi.fn(),
  };
});

vi.mock("@/lib/agents/company-run-read-access", () => ({
  assertCompanyRunReadAccess: vi.fn(async () => undefined),
}));

vi.mock("@/lib/scratch-runs/authorization", () => ({
  assertLocalPackageAssistantActor: vi.fn(async () => undefined),
}));

vi.mock("@/lib/execution-host/runtime-object-access", () => ({
  authorizeRuntimeObjectContentActor: vi.fn(async () => undefined),
}));

vi.mock("@/lib/execution-host/runtime-objects", () => ({
  getRuntimeObjectForRun: vi.fn(),
  readRuntimeObjectContent: vi.fn(),
}));

import { GET, HEAD } from "../route";

const RUN_ID = "run-repr-1";
const PROJECT_ID = "project-repr-1";
const ARTIFACT_ID = "art-repr-1";
const OBJECT_ID = "obj-repr-1";

function seedArtifact(id = ARTIFACT_ID, runId = RUN_ID) {
  state.artifacts.push({
    id,
    runId,
    nodeAttemptId: null,
    nodeId: "review",
    attempt: 1,
    artifactDefId: null,
    kind: "file",
    producer: "runner",
    locator: {
      kind: "execution-object",
      objectId: OBJECT_ID,
      mediaName: "notes.txt",
    },
    uri: null,
    hash: "a".repeat(64),
    sizeBytes: 5,
    validity: "current",
    requiredFor: null,
    visibility: "internal",
    retention: "run",
    monotonicId: null,
    supersededById: null,
    createdAt: new Date("2026-06-01T10:00:00Z"),
  });
}

function loadedRuntimeObject(runKind: "flow" | "scratch" = "flow") {
  return {
    object: {
      id: OBJECT_ID,
      runId: RUN_ID,
      logicalName: "notes.txt",
      kind: "artifact",
      generation: 1,
      sha256: "b".repeat(64),
      sizeBytes: 5n,
    },
    projectId: PROJECT_ID,
    companyId: null,
    localPackageId: null,
    createdByUserId: "author-1",
    runKind,
    executionHost: { id: "host-1" },
  };
}

function invoke(method: "GET" | "HEAD", artifactId: string, runId = RUN_ID) {
  const req = new Request(
    `http://localhost/api/runs/${runId}/artifacts/${artifactId}/representation`,
    { method },
  );
  const ctx = { params: Promise.resolve({ runId, artifactId }) };
  return method === "HEAD" ? HEAD(req, ctx) : GET(req, ctx);
}

beforeEach(() => {
  vi.clearAllMocks();
  state.runs = [];
  state.artifacts = [];
  state.artifactQueries = 0;

  vi.mocked(requireActiveSession).mockResolvedValue({
    id: "viewer-1",
    role: "member",
    accountStatus: "active",
    mustChangePassword: false,
  } as never);
  vi.mocked(requireProjectAction).mockResolvedValue({
    user: { id: "viewer-1", role: "member" },
    role: "member",
  } as never);
  vi.mocked(authorizeProjectScratchRun).mockResolvedValue({
    runId: RUN_ID,
  } as never);
  vi.mocked(assertRunKnowledgeDisclosure).mockResolvedValue(undefined);
  vi.mocked(authorizeRuntimeObjectContentActor).mockResolvedValue(undefined);
  vi.mocked(getRuntimeObjectForRun).mockResolvedValue(
    loadedRuntimeObject("flow") as never,
  );
  vi.mocked(readRuntimeObjectContent).mockImplementation(
    async ({ authorizeWindow }) => {
      await authorizeWindow?.();
      return {
        content: { bytes: Buffer.from("hello", "utf8") },
      } as never;
    },
  );
});

describe("GET/HEAD /api/runs/[runId]/artifacts/[artifactId]/representation", () => {
  it("cloaks private Scratch run non-author access as 404 for both existing and nonexistent artifacts on GET and HEAD", async () => {
    state.runs = [
      {
        id: RUN_ID,
        projectId: PROJECT_ID,
        companyId: null,
        localPackageId: null,
        createdByUserId: "author-1",
        runKind: "scratch",
      },
    ];
    seedArtifact(ARTIFACT_ID);
    vi.mocked(authorizeProjectScratchRun).mockRejectedValue(
      unavailableScratchRun(),
    );

    for (const method of ["GET", "HEAD"] as const) {
      const existing = await invoke(method, ARTIFACT_ID);
      const missing = await invoke(method, "nonexistent-artifact");

      expect(existing.status).toBe(404);
      expect(missing.status).toBe(404);
      expect(existing.headers.get("cache-control")).toBe("private, no-store");
      expect(missing.headers.get("cache-control")).toBe("private, no-store");
      expect(await existing.json()).toEqual({ message: "not found" });
      expect(await missing.json()).toEqual({ message: "not found" });
    }

    expect(state.artifactQueries).toBe(0);
    expect(getRuntimeObjectForRun).not.toHaveBeenCalled();
  });

  it("cloaks mid-flight run_unavailable during content authorization as 404 instead of 409", async () => {
    state.runs = [
      {
        id: RUN_ID,
        projectId: PROJECT_ID,
        companyId: null,
        localPackageId: null,
        createdByUserId: "author-1",
        runKind: "scratch",
      },
    ];
    seedArtifact(ARTIFACT_ID);
    vi.mocked(getRuntimeObjectForRun).mockResolvedValue(
      loadedRuntimeObject("scratch") as never,
    );
    vi.mocked(authorizeRuntimeObjectContentActor).mockRejectedValueOnce(
      unavailableScratchRun(),
    );

    const res = await invoke("GET", ARTIFACT_ID);

    expect(res.status).toBe(404);
    expect(res.headers.get("cache-control")).toBe("private, no-store");
    expect(await res.json()).toEqual({ message: "not found" });
  });

  it("does not leak artifact existence to non-members on a project run (GET and HEAD)", async () => {
    state.runs = [
      {
        id: RUN_ID,
        projectId: PROJECT_ID,
        companyId: null,
        localPackageId: null,
        createdByUserId: "author-1",
        runKind: "flow",
      },
    ];
    seedArtifact(ARTIFACT_ID);
    vi.mocked(requireProjectAction).mockRejectedValue(
      new MaisterError("UNAUTHORIZED", "Requires project role member"),
    );

    for (const method of ["GET", "HEAD"] as const) {
      const existing = await invoke(method, ARTIFACT_ID);
      const missing = await invoke(method, "nonexistent-artifact");

      expect(existing.status).toBe(403);
      expect(missing.status).toBe(403);
      expect(await existing.json()).toEqual(await missing.json());
    }

    expect(state.artifactQueries).toBe(0);
    expect(getRuntimeObjectForRun).not.toHaveBeenCalled();
  });

  it("returns 404 without querying artifacts when the run does not exist", async () => {
    state.runs = [];
    seedArtifact(ARTIFACT_ID);

    const res = await invoke("GET", ARTIFACT_ID);

    expect(res.status).toBe(404);
    expect(res.headers.get("cache-control")).toBe("private, no-store");
    expect(await res.json()).toEqual({ message: "not found" });
    expect(state.artifactQueries).toBe(0);
  });

  it("serves validated GET and HEAD representations to an authorized viewer", async () => {
    state.runs = [
      {
        id: RUN_ID,
        projectId: PROJECT_ID,
        companyId: null,
        localPackageId: null,
        createdByUserId: "author-1",
        runKind: "flow",
      },
    ];
    seedArtifact(ARTIFACT_ID);

    const headRes = await invoke("HEAD", ARTIFACT_ID);
    expect(headRes.status).toBe(200);
    expect(headRes.headers.get("content-type")).toBe("text/plain");
    expect(headRes.headers.get("cache-control")).toBe("private, no-store");

    const getRes = await invoke("GET", ARTIFACT_ID);
    expect(getRes.status).toBe(200);
    expect(getRes.headers.get("content-type")).toContain("text/plain");
    expect(getRes.headers.get("cache-control")).toBe("private, no-store");
    expect(await getRes.text()).toBe("hello");
    expect(requireProjectAction).toHaveBeenCalledWith(
      PROJECT_ID,
      "readRepoFiles",
    );
    expect(assertRunKnowledgeDisclosure).toHaveBeenCalledWith(
      fakeDb,
      { kind: "user", userId: "viewer-1" },
      RUN_ID,
    );
  });
});
