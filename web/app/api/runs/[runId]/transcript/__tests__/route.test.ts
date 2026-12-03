// Unit tests for the per-node transcript route (T-B3).
//
// Contract:
//   GET /api/runs/[runId]/transcript?node={nodeId}
//   requireActiveSession()
//   detail = getRunDetail(runId); !detail → bare 404 {message}
//   requireProjectAction(detail.projectId, "readRepoFiles")   (MEMBER, not viewer)
//   node missing → 200 whole-run agent transcript (getAgentRunTranscript)
//   node not in compiled graph → 409 {code:"PRECONDITION"}
//   else projectRunTranscript(runId) + getRunNodeTranscript(runId, node)
//        → 200 {messages, usage}, no internal handles leaked.

import { NextRequest } from "next/server";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { requireActiveSession, requireProjectAction } from "@/lib/authz";
import { MaisterError } from "@/lib/errors";
import { compileManifest } from "@/lib/flows/graph/compile";
import { getRunDetail } from "@/lib/queries/run";
import { loadRunManifest } from "@/lib/queries/run-manifest";
import {
  getAgentRunTranscript,
  getRunNodeTranscript,
  projectRunTranscript,
} from "@/lib/runs/run-transcript-projector";

const RUN_ID = "run-1";
const PROJECT_ID = "project-1";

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
    ) => body,
  ),
}));

vi.mock("@/lib/db/client", () => ({
  getDb: () => ({
    transaction: <T>(read: (tx: object) => Promise<T>) => read({}),
  }),
}));

vi.mock("@/lib/authz", () => ({
  requireActiveSession: vi.fn(),
  requireProjectAction: vi.fn(),
}));

vi.mock("@/lib/queries/run", () => ({ getRunDetail: vi.fn() }));
vi.mock("@/lib/queries/run-manifest", () => ({ loadRunManifest: vi.fn() }));
vi.mock("@/lib/flows/graph/compile", () => ({ compileManifest: vi.fn() }));
vi.mock("@/lib/runs/run-transcript-projector", async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import("@/lib/runs/run-transcript-projector")
    >();

  return {
    ...actual,
    projectRunTranscript: vi.fn(),
    getRunNodeTranscript: vi.fn(),
    getAgentRunTranscript: vi.fn(),
  };
});
vi.mock("@/lib/runs/peek-read-model", () => ({
  authorizePeekRun: vi.fn(),
}));
vi.mock("@/lib/brain/injected-memory-read", () => ({
  loadTranscriptMemoryForViewer: vi.fn(async () => new Map()),
}));

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(requireActiveSession).mockResolvedValue({
    id: "user-1",
    role: "member",
    accountStatus: "active",
    mustChangePassword: false,
  } as unknown as Awaited<ReturnType<typeof requireActiveSession>>);
  vi.mocked(requireProjectAction).mockResolvedValue(
    {} as unknown as Awaited<ReturnType<typeof requireProjectAction>>,
  );
  vi.mocked(getRunDetail).mockResolvedValue({
    runId: RUN_ID,
    projectId: PROJECT_ID,
  } as unknown as Awaited<ReturnType<typeof getRunDetail>>);
  vi.mocked(loadRunManifest).mockResolvedValue({
    compatible: true,
    incompatibility: null,
    manifest: {},
  } as unknown as Awaited<ReturnType<typeof loadRunManifest>>);
  vi.mocked(compileManifest).mockReturnValue({
    nodes: new Map([["implement", {}]]),
  } as unknown as ReturnType<typeof compileManifest>);
  vi.mocked(projectRunTranscript).mockResolvedValue({
    status: "projected",
    nodeAttempts: 1,
    rowsUpserted: 1,
    throughSequence: null,
  });
  vi.mocked(getRunNodeTranscript).mockResolvedValue({
    messages: [
      {
        id: "m1",
        role: "assistant",
        content: "done",
        createdAt: "2026-06-29T00:00:00.000Z",
      },
    ],
    usage: { used: 100, size: 200000 },
  });
  vi.mocked(getAgentRunTranscript).mockResolvedValue({
    messages: [
      { id: "a1", role: "assistant", content: "agent said hi", createdAt: "" },
    ],
    usage: null,
  });
});

let getRoute: typeof import("../route").GET;

beforeAll(async () => {
  ({ GET: getRoute } = await import("../route"));
});

async function invoke(runId: string, node?: string) {
  const url =
    node === undefined
      ? `http://localhost/api/runs/${runId}/transcript`
      : `http://localhost/api/runs/${runId}/transcript?node=${encodeURIComponent(node)}`;
  const req = new NextRequest(new Request(url, { method: "GET" }));

  return getRoute(req, { params: Promise.resolve({ runId }) });
}

describe("GET /api/runs/[runId]/transcript", () => {
  it("returns 200 {messages, usage} for a valid node and reconciles first", async () => {
    const res = await invoke(RUN_ID, "implement");
    const body = (await res.json()) as {
      messages: { role: string; content: string }[];
      usage: { used: number } | null;
    };

    expect(res.status).toBe(200);
    expect(projectRunTranscript).toHaveBeenCalledWith(RUN_ID);
    expect(getRunNodeTranscript).toHaveBeenCalledWith(RUN_ID, "implement");
    expect(body).toMatchObject({ compatible: true, incompatibility: null });
    expect(body.messages).toHaveLength(1);
    expect(body.usage).toMatchObject({ used: 100 });
  });

  it("authorizes with (detail.projectId, 'readRepoFiles') — not a viewer gate", async () => {
    await invoke(RUN_ID, "implement");

    expect(requireProjectAction).toHaveBeenCalledWith(
      PROJECT_ID,
      "readRepoFiles",
    );
  });

  // CT-TRC-11: prompt text recorded as a `user` row is served by this route and
  // by nothing weaker. The two tests above assert the gate is CALLED; this one
  // asserts what the gate actually protects — the prompt bytes themselves never
  // reach a caller the gate rejected, and reach one it admitted verbatim.
  it("CT-TRC-11: rechecks current content access for prompt text and a compaction summary", async () => {
    const prompt = "/aif-plan implement the widget";
    const summary = "private synthetic compaction sentinel";

    vi.mocked(getRunNodeTranscript).mockResolvedValue({
      messages: [
        {
          id: "m0",
          role: "user",
          content: prompt,
          createdAt: "2026-06-29T00:00:00.000Z",
        },
        {
          id: "m1",
          role: "assistant",
          content: "done",
          createdAt: "2026-06-29T00:00:01.000Z",
        },
        {
          id: "m2",
          role: "system",
          content: JSON.stringify({
            v: 1,
            kind: "compaction",
            status: "completed",
            summary,
          }),
          createdAt: "2026-06-29T00:00:02.000Z",
        },
      ],
      usage: null,
    });

    const admitted = await invoke(RUN_ID, "implement");
    const body = (await admitted.json()) as {
      messages: { role: string; content: string }[];
    };

    expect(admitted.status).toBe(200);
    expect(body.messages.map((m) => m.role)).toEqual([
      "user",
      "assistant",
      "system",
    ]);
    expect(body.messages[0]?.content).toBe(prompt);
    expect(body.messages[2]?.content).toContain(summary);

    vi.mocked(requireProjectAction).mockRejectedValue(
      new MaisterError("UNAUTHORIZED", "not a member"),
    );

    const refused = await invoke(RUN_ID, "implement");

    expect(refused.status).toBe(403);
    const deniedBody = await refused.text();

    expect(deniedBody).not.toContain(prompt);
    expect(deniedBody).not.toContain(summary);
    expect(getRunNodeTranscript).toHaveBeenCalledTimes(1);
  });

  it("returns 404 when the run does not exist", async () => {
    vi.mocked(getRunDetail).mockResolvedValue(
      null as unknown as Awaited<ReturnType<typeof getRunDetail>>,
    );

    const res = await invoke(RUN_ID, "implement");

    expect(res.status).toBe(404);
    expect(projectRunTranscript).not.toHaveBeenCalled();
  });

  it("returns 403 when requireProjectAction rejects (viewer/non-member)", async () => {
    vi.mocked(requireProjectAction).mockRejectedValue(
      new MaisterError("UNAUTHORIZED", "not a member"),
    );

    const res = await invoke(RUN_ID, "implement");

    expect(res.status).toBe(403);
    expect(projectRunTranscript).not.toHaveBeenCalled();
  });

  it("without ?node returns 200 with the whole-run agent transcript", async () => {
    const res = await invoke(RUN_ID);
    const body = (await res.json()) as {
      messages: { role: string; content: string }[];
    };

    expect(res.status).toBe(200);
    expect(getAgentRunTranscript).toHaveBeenCalledWith(RUN_ID);
    expect(getRunNodeTranscript).not.toHaveBeenCalled();
    expect(body.messages).toHaveLength(1);
  });

  it("returns 409 PRECONDITION for a node not in the compiled graph", async () => {
    const res = await invoke(RUN_ID, "bogus-node");
    const body = (await res.json()) as { code?: string };

    expect(res.status).toBe(409);
    expect(body.code).toBe("PRECONDITION");
    expect(projectRunTranscript).not.toHaveBeenCalled();
  });

  it("returns the typed incompatible branch without projecting a transcript", async () => {
    vi.mocked(loadRunManifest).mockResolvedValueOnce({
      compatible: false,
      manifest: null,
      incompatibility: {
        kind: "legacy_steps",
        message: "republish with nodes[]",
      },
    } as unknown as Awaited<ReturnType<typeof loadRunManifest>>);

    const res = await invoke(RUN_ID, "implement");

    await expect(res.json()).resolves.toEqual({
      compatible: false,
      incompatibility: {
        kind: "legacy_steps",
        message: "republish with nodes[]",
      },
      messages: [],
      usage: null,
    });
    expect(projectRunTranscript).not.toHaveBeenCalled();
  });

  it("preserves an engine-incompatible reason without projecting a transcript", async () => {
    vi.mocked(loadRunManifest).mockResolvedValueOnce({
      compatible: false,
      manifest: null,
      incompatibility: {
        kind: "engine_incompatible",
        message: "engine 3.0.0 > engine_max 2.2.0",
      },
    } as unknown as Awaited<ReturnType<typeof loadRunManifest>>);

    const res = await invoke(RUN_ID, "implement");

    await expect(res.json()).resolves.toEqual({
      compatible: false,
      incompatibility: {
        kind: "engine_incompatible",
        message: "engine 3.0.0 > engine_max 2.2.0",
      },
      messages: [],
      usage: null,
    });
    expect(projectRunTranscript).not.toHaveBeenCalled();
  });

  it("does not leak internal handles in the payload", async () => {
    vi.mocked(getRunNodeTranscript).mockResolvedValue({
      messages: [
        {
          id: "m1",
          role: "tool",
          content: JSON.stringify({ v: 1, kind: "tool", name: "read" }),
          createdAt: "2026-06-29T00:00:00.000Z",
        },
      ],
      usage: null,
    });

    const res = await invoke(RUN_ID, "implement");
    const text = await res.text();

    expect(text).not.toContain("acpSessionId");
    expect(text).not.toContain("acp_session_id");
  });

  it("authorizes company runs (projectId === null) via authorizePeekRun instead of crashing at requireProjectAction", async () => {
    const { authorizePeekRun } = await import("@/lib/runs/peek-read-model");
    const { loadTranscriptMemoryForViewer } =
      await import("@/lib/brain/injected-memory-read");

    vi.mocked(getRunDetail).mockResolvedValueOnce({
      runId: RUN_ID,
      projectId: null,
      companyId: "company-1",
    } as unknown as Awaited<ReturnType<typeof getRunDetail>>);
    vi.mocked(authorizePeekRun).mockResolvedValueOnce({
      run: { id: RUN_ID, projectId: null, companyId: "company-1" },
      user: { id: "user-1", role: "member" },
      canReadTranscript: true,
    } as unknown as Awaited<ReturnType<typeof authorizePeekRun>>);
    vi.mocked(getAgentRunTranscript).mockResolvedValueOnce({
      messages: [
        {
          id: "agent-prompt",
          role: "user",
          content: "Prepared prompt",
          createdAt: "",
        },
      ],
      usage: null,
    });
    vi.mocked(loadTranscriptMemoryForViewer).mockResolvedValueOnce(
      new Map([
        [
          "agent-prompt",
          {
            injectedMemory: {
              evidenceKind: "ambient",
              snapshotId: "snap-co-1",
              surface: "company_agent",
              nodeAttemptId: null,
              retrievalMode: "hybrid",
              totalFacts: 1,
              renderedChars: 60,
              scopeCounts: { personal: 0, project: 0, company: 1, vault: 0 },
              items: [],
            },
          },
        ],
      ]),
    );

    const res = await invoke(RUN_ID);
    const body = (await res.json()) as {
      messages: Array<{ injectedMemory?: { snapshotId: string } | null }>;
    };

    expect(res.status).toBe(200);
    expect(requireProjectAction).not.toHaveBeenCalled();
    expect(authorizePeekRun).toHaveBeenCalledWith("user-1", RUN_ID);
    expect(body.messages[0]?.injectedMemory?.snapshotId).toBe("snap-co-1");
  });

  it("maps non-paged PRECONDITION reason run_unavailable to 404 while keeping knowledge_reference_unavailable at 409", async () => {
    const { authorizePeekRun } = await import("@/lib/runs/peek-read-model");
    const { assertRunKnowledgeDisclosure } =
      await import("@/lib/brain/knowledge-run-disclosure");

    vi.mocked(getRunDetail).mockResolvedValueOnce({
      runId: RUN_ID,
      projectId: null,
      companyId: "company-1",
    } as unknown as Awaited<ReturnType<typeof getRunDetail>>);
    vi.mocked(authorizePeekRun).mockRejectedValueOnce(
      new MaisterError("PRECONDITION", "Run is unavailable", {
        details: { reason: "run_unavailable" },
      }),
    );

    const unavailableRes = await invoke(RUN_ID);
    const unavailableBody = (await unavailableRes.json()) as { code?: string };

    expect(unavailableRes.status).toBe(404);
    expect(unavailableBody.code).toBe("PRECONDITION");

    vi.mocked(getRunDetail).mockResolvedValueOnce({
      runId: RUN_ID,
      projectId: PROJECT_ID,
    } as unknown as Awaited<ReturnType<typeof getRunDetail>>);
    vi.mocked(assertRunKnowledgeDisclosure).mockRejectedValueOnce(
      new MaisterError("PRECONDITION", "Knowledge reference is unavailable", {
        details: { reason: "knowledge_reference_unavailable" },
      }),
    );

    const knowledgeDeniedRes = await invoke(RUN_ID, "implement");
    const knowledgeDeniedBody = (await knowledgeDeniedRes.json()) as {
      code?: string;
    };

    expect(knowledgeDeniedRes.status).toBe(409);
    expect(knowledgeDeniedBody.code).toBe("PRECONDITION");
  });
});
