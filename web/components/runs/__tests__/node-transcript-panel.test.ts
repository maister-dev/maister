import type { TranscriptMessage } from "@/components/run-transcript/transcript-view";

import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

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

import {
  NodeTranscriptPanel,
  type NodeTranscriptPanelLabels,
  transcriptPanelDefaultOpen,
} from "@/components/runs/node-transcript-panel";

const labels: NodeTranscriptPanelLabels = {
  title: "Agent activity",
  empty: "No agent output yet.",
  thinking: "Thinking",
  rawEvent: "Raw event",
  input: "Input",
  result: "Result",
  copy: "Copy",
  copied: "Copied",
  toolCount: "{name} ×{count}",
};

function render(over: {
  defaultOpen: boolean;
  live: boolean;
  initialMessages?: TranscriptMessage[];
}): string {
  return renderToStaticMarkup(
    createElement(NodeTranscriptPanel, {
      runId: "run-1",
      nodeId: "implement",
      labels,
      ...over,
    }),
  );
}

describe("transcriptPanelDefaultOpen", () => {
  it("opens only for the current node of a live run", () => {
    expect(transcriptPanelDefaultOpen(true, true)).toBe(true);
    expect(transcriptPanelDefaultOpen(true, false)).toBe(false);
    expect(transcriptPanelDefaultOpen(false, true)).toBe(false);
  });
});

describe("NodeTranscriptPanel render", () => {
  it("renders TranscriptView when messages are present and open", () => {
    const html = render({
      defaultOpen: true,
      live: false,
      initialMessages: [
        {
          id: "m1",
          role: "assistant",
          content: "Implemented the fix.",
          createdAt: "2026-06-29T00:00:00.000Z",
        },
      ],
    });

    expect(html).toContain('data-testid="node-transcript-panel"');
    expect(html).toContain("Implemented the fix.");
    expect(html).toContain('aria-expanded="true"');
  });

  it("shows the empty state when open with no messages", () => {
    const html = render({
      defaultOpen: true,
      live: false,
      initialMessages: [],
    });

    expect(html).toContain("No agent output yet.");
  });

  it("collapses (no transcript body) when defaultOpen is false", () => {
    const html = render({
      defaultOpen: false,
      live: true,
      initialMessages: [
        {
          id: "m1",
          role: "assistant",
          content: "hidden until expanded",
          createdAt: "2026-06-29T00:00:00.000Z",
        },
      ],
    });

    expect(html).toContain('aria-expanded="false"');
    expect(html).not.toContain("hidden until expanded");
  });

  it("renders InjectedMemoryDisclosure when an initialMessage includes injectedMemory", () => {
    const html = render({
      defaultOpen: true,
      live: false,
      initialMessages: [
        {
          id: "m1",
          role: "assistant",
          content: "Implemented with context.",
          createdAt: "2026-06-29T00:00:00.000Z",
          injectedMemory: {
            snapshotId: "snap-node-1",
            surface: "flow",
            nodeAttemptId: "att-1",
            retrievalMode: "hybrid",
            totalFacts: 1,
            renderedChars: 80,
            scopeCounts: { personal: 0, project: 1, company: 0, vault: 0 },
            items: [
              {
                itemKey: "project:owned:rec-1",
                scope: "project",
                masked: false,
                title: "Node Fact",
                excerpt: "Node excerpt",
                statusBadge: "note",
                sourceHref: "/knowledge/rec-1",
                recordId: "rec-1",
                recordRevision: 1,
                canMarkStale: true,
                canEdit: false,
                canForget: false,
                canDismiss: true,
              },
            ],
          },
        },
      ],
    });

    expect(html).toContain('data-testid="injected-memory-disclosure"');
    expect(html).toContain('aria-expanded="false"');
  });
});
