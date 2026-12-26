import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { renderRunFilePane } from "@/components/runs/run-file-pane";
import { highlightToHtml } from "@/lib/highlight/shiki";

const {
  requireProjectActionMock,
  getRunDetailMock,
  assertRunKnowledgeDisclosureMock,
  authorizeProjectScratchRunMock,
  readBlobMock,
} = vi.hoisted(() => ({
  requireProjectActionMock: vi.fn(),
  getRunDetailMock: vi.fn(),
  assertRunKnowledgeDisclosureMock: vi.fn(),
  authorizeProjectScratchRunMock: vi.fn(),
  readBlobMock: vi.fn(),
}));

vi.mock("server-only", () => ({}));
vi.mock("next-intl/server", () => ({
  getTranslations: async () => (key: string) => key,
}));
vi.mock("@/lib/db/client", () => ({ getDb: () => ({}) }));
vi.mock("@/lib/highlight/shiki", () => ({
  langFromPath: () => "typescript",
  highlightToHtml: vi.fn(),
}));
vi.mock("@/lib/authz", () => ({
  requireProjectAction: requireProjectActionMock,
}));
vi.mock("@/lib/queries/run", () => ({
  getRunDetail: getRunDetailMock,
}));
vi.mock("@/lib/brain/knowledge-run-disclosure", () => ({
  assertRunKnowledgeDisclosure: assertRunKnowledgeDisclosureMock,
  isRunKnowledgeUnavailable: (err: unknown) =>
    err instanceof Error && err.message === "DISCLOSURE_UNAVAILABLE",
}));
vi.mock("@/lib/scratch-runs/visibility", () => ({
  authorizeProjectScratchRun: authorizeProjectScratchRunMock,
  isRunUnavailableError: (err: unknown) =>
    err instanceof Error && err.message === "SCRATCH_UNAVAILABLE",
}));
vi.mock("@/lib/worktree", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/worktree")>();

  return {
    ...actual,
    readBlob: readBlobMock,
  };
});

describe("Run file pane disclosure and path guards", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    requireProjectActionMock.mockResolvedValue({ user: { id: "user-1" } });
    getRunDetailMock.mockResolvedValue({
      projectId: "proj-1",
      runKind: "scratch",
      agentKind: "code_delivery",
      addressedCheckout: null,
      worktreePath: "/tmp/worktree-1",
      branch: "maister/test",
    });
    assertRunKnowledgeDisclosureMock.mockResolvedValue(undefined);
    authorizeProjectScratchRunMock.mockResolvedValue({ visibility: "project" });
    readBlobMock.mockResolvedValue({ kind: "text", content: "secret-code" });
  });

  it("checks readRepoFiles auth and rejects invalid paths BEFORE readBlob", async () => {
    const result = await renderRunFilePane({
      runId: "run-1",
      file: "../etc/passwd",
    });
    const html = renderToStaticMarkup(result);

    expect(html).toContain('data-testid="file-not-found"');
    expect(html).not.toContain("../etc/passwd");
    expect(requireProjectActionMock).toHaveBeenCalledWith(
      "proj-1",
      "readRepoFiles",
    );
    expect(readBlobMock).not.toHaveBeenCalled();
  });

  it.each(["source revoked", "scratch hidden", "still visible"] as const)(
    "checks disclosure after highlighting when %s",
    async (outcome) => {
      const started = Promise.withResolvers<void>();
      const highlight = Promise.withResolvers<string>();

      vi.mocked(highlightToHtml).mockImplementationOnce(async () => {
        started.resolve();

        return highlight.promise;
      });

      const pane = renderRunFilePane({ runId: "run-1", file: "src/index.ts" });

      await started.promise;
      expect(readBlobMock).toHaveBeenCalledOnce();
      expect(authorizeProjectScratchRunMock).toHaveBeenCalledBefore(
        readBlobMock,
      );
      expect(assertRunKnowledgeDisclosureMock).toHaveBeenCalledBefore(
        readBlobMock,
      );
      if (outcome === "source revoked") {
        assertRunKnowledgeDisclosureMock.mockRejectedValue(
          new Error("DISCLOSURE_UNAVAILABLE"),
        );
      } else if (outcome === "scratch hidden") {
        authorizeProjectScratchRunMock.mockRejectedValue(
          new Error("SCRATCH_UNAVAILABLE"),
        );
      }
      highlight.resolve("<pre>secret-code</pre>");

      if (outcome === "scratch hidden") {
        await expect(pane).rejects.toMatchObject({
          digest: "NEXT_HTTP_ERROR_FALLBACK;404",
        });

        return;
      }

      const html = renderToStaticMarkup(await pane);

      if (outcome === "source revoked") {
        expect(html).toContain("sourceUnavailableTitle");
        expect(html).not.toContain("secret-code");
        expect(html).not.toContain("src/index.ts");
        expect(html).not.toContain("file-copy-button");
      } else {
        expect(html).toContain("secret-code");
        expect(html).toContain("src/index.ts");
        expect(html).toContain("file-copy-button");
      }
    },
  );
});
