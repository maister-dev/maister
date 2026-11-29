// @vitest-environment jsdom

// ADR-132 (T18): drawer states — a CONFIG refusal (GC'd/unlinked source)
// renders the DEGRADED panel (not a generic failure), an empty divergence
// renders the clean note, and the cut picker re-queries with cutInstallId.

import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The translator identity MUST be stable per namespace, exactly as the real hook
// is: use-intl's `useTranslationsImpl` returns it from a `useMemo`.
//
// The naive `(ns) => (key) => ...` mock every other component test uses is fine
// there — those render ONCE via renderToStaticMarkup, so identity never matters.
// It is fatal here. This drawer keeps `tApiErrors` in a `useCallback` dep array
// (upstream-divergence-drawer.tsx:123) behind `useEffect(() => void load(),
// [load])`. A fresh function per render ⇒ new `load` every render ⇒ the effect
// refires ⇒ `setState({kind:"loading"})` ⇒ render ⇒ … an unbounded render loop
// that exhausted the heap before a single assertion ran (the whole file OOM'd,
// failing `test:unit` even though its 4 tests never executed).
//
// The cache lives INSIDE the factory because `vi.mock` is hoisted above any
// module-scope declaration it might otherwise close over.
vi.mock("next-intl", () => {
  const translators = new Map<string, (key: string) => string>();

  return {
    useTranslations: (namespace: string): ((key: string) => string) => {
      let translate = translators.get(namespace);

      if (!translate) {
        translate = (key: string): string => `${namespace}.${key}`;
        translators.set(namespace, translate);
      }

      return translate;
    },
  };
});
vi.mock("@/components/workbench/diff-view", () => ({
  DiffView: () => createElement("div", { "data-testid": "diff-view-stub" }),
}));

import { UpstreamDivergenceDrawer } from "@/components/studio/upstream-divergence-drawer";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const roots: Root[] = [];
const fetchMock = vi.fn();

const DIFF_LABELS = {} as never;

function render(element: string | null = null): void {
  const host = document.createElement("div");

  document.body.appendChild(host);
  const root = createRoot(host);

  roots.push(root);
  act(() => {
    root.render(
      createElement(UpstreamDivergenceDrawer, {
        packageId: "lp1",
        cuts: [{ installId: "inst-c1", versionLabel: "local-abc123def456" }],
        element,
        diffViewLabels: DIFF_LABELS,
        onClose: vi.fn(),
      }),
    );
  });
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

const CLEAN_DTO = {
  files: [],
  perFile: [],
  truncated: false,
  changedCount: 0,
  base: { installId: "inst-src", versionLabel: "pkg/v1.0.0" },
  compared: { kind: "working_dir" },
};

async function flush(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  for (const root of roots) act(() => root.unmount());
  roots.length = 0;
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
});

describe("UpstreamDivergenceDrawer", () => {
  it("renders the clean note + base label for an empty divergence", async () => {
    fetchMock.mockResolvedValue(jsonResponse(CLEAN_DTO));
    render();

    await flush();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/studio/local-packages/lp1/divergence",
    );
    expect(
      document.querySelector('[data-testid="divergence-clean"]'),
    ).not.toBeNull();
    expect(
      document.querySelector('[data-testid="divergence-base"]')?.textContent,
    ).toContain("studio.divergence.base");
  });

  it("renders the DEGRADED panel on a CONFIG refusal (source unavailable)", async () => {
    fetchMock.mockResolvedValue(
      jsonResponse(
        { code: "CONFIG", message: "source install unavailable: x" },
        422,
      ),
    );
    render();

    await flush();

    expect(
      document.querySelector('[data-testid="divergence-degraded"]'),
    ).not.toBeNull();
    expect(
      document.querySelector('[data-testid="divergence-error"]'),
    ).toBeNull();
  });

  it("renders the DiffView for a non-empty divergence and re-queries with the picked cut", async () => {
    // Fresh Response per call — a Response body is single-use.
    fetchMock.mockImplementation(() =>
      Promise.resolve(
        jsonResponse({
          ...CLEAN_DTO,
          changedCount: 1,
          files: [
            { path: "flows/a.yaml", status: "M", additions: 1, deletions: 1 },
          ],
        }),
      ),
    );
    render();

    await flush();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(
      document.querySelector('[data-testid="diff-view-stub"]'),
    ).not.toBeNull();

    const trigger = document.querySelector<HTMLButtonElement>(
      '[data-testid="divergence-source-select"] [aria-haspopup="listbox"]',
    );

    await act(async () => trigger!.click());
    const cut = document.querySelector<HTMLElement>(
      '[role="option"][data-key="v:inst-c1"]',
    );

    await act(async () => cut!.click());
    await flush();

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock).toHaveBeenLastCalledWith(
      "/api/studio/local-packages/lp1/divergence?cutInstallId=inst-c1",
    );
  });

  it("threads the element scope into the query", async () => {
    fetchMock.mockResolvedValue(jsonResponse(CLEAN_DTO));
    render("skills/my-skill");

    await flush();

    expect(fetchMock).toHaveBeenCalledWith(
      "/api/studio/local-packages/lp1/divergence?element=skills%2Fmy-skill",
    );
  });
});
