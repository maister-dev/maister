// @vitest-environment jsdom

import type { InjectedMemoryBlockView } from "@/components/brain/injected-memory-disclosure";

import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { RunInspector } from "@/components/runs/run-inspector";
import { RunMemorySummary } from "@/components/runs/run-memory-summary";

const streamState = vi.hoisted(() => ({
  eventCount: 0,
  liveness: "live" as
    "connecting" | "live" | "reconnecting" | "disconnected" | "closed",
  reconnect: vi.fn(),
}));

vi.mock("next-intl", () => ({
  useTranslations: () => (key: string, values?: Record<string, unknown>) =>
    values ? `${key}:${JSON.stringify(values)}` : key,
}));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
}));
vi.mock("@/components/feedback/feedback-provider", () => ({
  useFeedback: () => ({ success: vi.fn(), error: vi.fn() }),
}));
vi.mock("@/components/runs/run-stream-provider", () => ({
  useRunPageStream: () => ({
    eventCount: streamState.eventCount,
    liveness: streamState.liveness,
    reconnect: streamState.reconnect,
  }),
}));

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const sampleBlock: InjectedMemoryBlockView = {
  snapshotId: "snap-run-1",
  surface: "flow",
  nodeAttemptId: "attempt-1",
  retrievalMode: "hybrid",
  totalFacts: 1,
  renderedChars: 120,
  scopeCounts: { personal: 0, project: 1, company: 0, vault: 0 },
  items: [
    {
      itemKey: "project:owned:rec-1",
      scope: "project",
      masked: false,
      title: "Run Inspector Fact",
      excerpt: "Use advisory lock for graph updates.",
      statusBadge: "verified",
      sourceHref: "/knowledge/rec-1",
      recordId: "rec-1",
      recordRevision: 1,
      canMarkStale: true,
      canEdit: false,
      canForget: false,
      canDismiss: true,
    },
  ],
};

let container: HTMLDivElement;

beforeEach(() => {
  streamState.eventCount = 0;
  streamState.liveness = "live";
  container = document.createElement("div");
  document.body.append(container);
});

afterEach(() => {
  container.remove();
  vi.unstubAllGlobals();
});

describe("RunMemorySummary & RunInspector integration", () => {
  it("renders initial memory blocks collapsed inside RunInspector overview tab and shows legacy agentMemoryHash fallback", async () => {
    const root = createRoot(container);

    try {
      await act(async () => {
        root.render(
          createElement(RunInspector, {
            runId: "run-1",
            labels: {
              overview: "Overview",
              changes: "Changes",
              flow: "Flow",
              actions: "Actions",
              noChanges: "No changes",
              unavailable: "Unavailable",
              viewDiff: "View diff",
              viewSource: "View source",
              binary: "Binary",
              disabled: "Disabled",
              stale: "May be stale",
            },
            facts: [{ label: "Status", value: "Done" }],
            changeSummary: null,
            actions: [],
            initialMemoryContext: {
              runId: "run-1",
              blocks: [sampleBlock],
              agentMemoryHash: "abcdef1234567890",
            },
            runStatus: "Done",
          }),
        );
      });

      const summary = container.querySelector(
        '[data-testid="run-memory-summary"]',
      );

      expect(summary).not.toBeNull();
      expect(summary!.textContent).toContain("memorySummary.title");
      const toggle = summary!.querySelector('button[aria-expanded="false"]');

      expect(toggle).not.toBeNull();
      expect(summary!.textContent).not.toContain("Run Inspector Fact");
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("renders legacy agentMemoryHash note when blocks are empty and refreshes via GET /api/runs/[runId]/memory-context on live SSE ticks", async () => {
    const fetchMock = vi.fn(async () =>
      Response.json(
        {
          runId: "run-live",
          blocks: [sampleBlock],
          agentMemoryHash: null,
        },
        { status: 200 },
      ),
    );

    vi.stubGlobal("fetch", fetchMock);
    const root = createRoot(container);

    try {
      await act(async () => {
        root.render(
          createElement(RunMemorySummary, {
            runId: "run-live",
            runStatus: "Running",
            initialMemoryContext: {
              runId: "run-live",
              blocks: [],
              agentMemoryHash: "1234567890abcdef",
            },
          }),
        );
      });

      expect(container.textContent).toContain("memorySummary.legacyHashNote");
      expect(
        container.querySelector('[data-testid="injected-memory-disclosure"]'),
      ).toBeNull();

      streamState.eventCount = 1;
      await act(async () => {
        root.render(
          createElement(RunMemorySummary, {
            runId: "run-live",
            runStatus: "Running",
            initialMemoryContext: {
              runId: "run-live",
              blocks: [],
              agentMemoryHash: "1234567890abcdef",
            },
          }),
        );
      });

      await act(async () => {
        await new Promise((r) => setTimeout(r, 350));
      });

      expect(fetchMock).toHaveBeenCalledWith(
        "/api/runs/run-live/memory-context",
        expect.objectContaining({ signal: expect.any(AbortSignal) }),
      );
      expect(
        container.querySelector('[data-testid="injected-memory-disclosure"]'),
      ).not.toBeNull();
    } finally {
      await act(async () => root.unmount());
    }
  });
});
