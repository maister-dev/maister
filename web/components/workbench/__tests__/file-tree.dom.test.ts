// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const routerMock = vi.hoisted(() => ({
  push: vi.fn(),
}));

vi.mock("next/navigation", () => ({
  useRouter: () => routerMock,
  usePathname: () => "/projects/demo",
  useSearchParams: () => new URLSearchParams(),
}));

import FileTree from "@/components/workbench/file-tree";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;

const labels = {
  empty: "No files",
  loadError: "Could not load files",
  treeLabel: "Repository file tree",
  retry: "Retry",
};

beforeEach(() => {
  vi.clearAllMocks();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

describe("FileTree", () => {
  it("forwards gitRef and gitCommit, keeps root tree on subdir failure, and retries only the failed subdir", async () => {
    let failSrc = true;
    const urls: string[] = [];
    const fetchMock = vi.fn(async (url: string) => {
      urls.push(url);
      const parsed = new URL(url, "http://localhost");
      const dir = parsed.searchParams.get("path");
      if (dir === "") {
        return Response.json({
          entries: [
            { name: "src", type: "dir" },
            { name: "README.md", type: "file" },
          ],
        });
      }
      if (dir === "src") {
        if (failSrc) return new Response(null, { status: 503 });
        return Response.json({
          entries: [{ name: "index.ts", type: "file" }],
        });
      }
      return new Response(null, { status: 404 });
    });
    vi.stubGlobal("fetch", fetchMock);

    await act(async () => {
      root.render(
        createElement(FileTree, {
          filesApiBase: "/api/projects/demo/files",
          gitRef: "main",
          gitCommit: "a".repeat(40),
          labels,
        }),
      );
    });

    expect(urls[0]).toContain("ref=main");
    expect(urls[0]).toContain(`commit=${"a".repeat(40)}`);
    expect(host.textContent).toContain("README.md");

    // Expanding src fails -> shows inline dir error without wiping README.md!
    const srcRow = [...host.querySelectorAll('[data-testid="file-tree-entry"]')].find(
      (el) => el.textContent?.includes("src"),
    ) as HTMLButtonElement;
    await act(async () => srcRow.click());

    expect(host.querySelector('[data-testid="file-tree-error"]')).toBeNull();
    expect(host.querySelector('[data-testid="file-tree-dir-error"]')).not.toBeNull();
    expect(host.textContent).toContain("README.md");

    // Clicking the inline Retry reloads only src.
    failSrc = false;
    const retryBtn = host.querySelector<HTMLButtonElement>(
      '[data-testid="file-tree-dir-error"] button',
    )!;
    const countBeforeRetry = urls.length;
    await act(async () => retryBtn.click());

    expect(urls.slice(countBeforeRetry)).toEqual([
      `/api/projects/demo/files?path=src&ref=main&commit=${"a".repeat(40)}`,
    ]);
    expect(host.querySelector('[data-testid="file-tree-dir-error"]')).toBeNull();
    expect(host.textContent).toContain("index.ts");
  });

  it("resets cached subdirectories and aborts in-flight subdir fetches when gitCommit changes", async () => {
    const signals: AbortSignal[] = [];
    const pendingSubdir = Promise.withResolvers<Response>();
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.signal) signals.push(init.signal);
      const parsed = new URL(url, "http://localhost");
      const dir = parsed.searchParams.get("path");
      const commit = parsed.searchParams.get("commit");
      if (dir === "") {
        return Response.json({
          entries: [{ name: "src", type: "dir" }],
        });
      }
      if (commit === "1".repeat(40)) {
        return pendingSubdir.promise;
      }
      return Response.json({
        entries: [{ name: "new-file.ts", type: "file" }],
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    await act(async () => {
      root.render(
        createElement(FileTree, {
          filesApiBase: "/api/projects/demo/files",
          gitRef: "main",
          gitCommit: "1".repeat(40),
          labels,
        }),
      );
    });

    const srcRow = host.querySelector<HTMLButtonElement>(
      '[data-testid="file-tree-entry"]',
    )!;
    await act(async () => srcRow.click());
    const subdirSignal = signals.at(-1)!;
    expect(subdirSignal.aborted).toBe(false);

    // Changing gitCommit aborts the stale subdir fetch and clears expanded state.
    await act(async () => {
      root.render(
        createElement(FileTree, {
          filesApiBase: "/api/projects/demo/files",
          gitRef: "main",
          gitCommit: "2".repeat(40),
          labels,
        }),
      );
    });
    expect(subdirSignal.aborted).toBe(true);
    pendingSubdir.resolve(
      Response.json({ entries: [{ name: "stale-file.ts", type: "file" }] }),
    );
    await act(async () => {});
    expect(host.textContent).not.toContain("stale-file.ts");
  });
});
