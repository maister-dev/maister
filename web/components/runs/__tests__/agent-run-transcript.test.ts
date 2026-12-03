import type { TranscriptMessage } from "@/components/run-transcript/transcript-view";
import type { NodeTranscriptPanelLabels } from "@/components/runs/node-transcript-panel";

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

import { AgentRunTranscript } from "@/components/runs/agent-run-transcript";

const labels: NodeTranscriptPanelLabels = {
  title: "Transcript",
  empty: "No transcript yet",
  thinking: "Thinking",
  rawEvent: "Raw",
  input: "Input",
  result: "Result",
  copy: "Copy",
  copied: "Copied",
  toolCount: "{name} ×{count}",
};

describe("AgentRunTranscript", () => {
  it("renders preloaded messages when open", () => {
    const messages: TranscriptMessage[] = [
      {
        id: "run-1:0",
        role: "assistant",
        content: "hello from the agent",
        createdAt: "",
      },
    ];
    const html = renderToStaticMarkup(
      createElement(AgentRunTranscript, {
        defaultOpen: true,
        initialMessages: messages,
        labels,
        live: false,
        runId: "run-1",
      }),
    );

    expect(html).toContain('data-testid="agent-run-transcript"');
    expect(html).toContain("hello from the agent");
    expect(html).not.toContain("No transcript yet");
  });

  it("shows the empty label when open with no messages", () => {
    const html = renderToStaticMarkup(
      createElement(AgentRunTranscript, {
        defaultOpen: true,
        initialMessages: [],
        labels,
        live: false,
        runId: "run-1",
      }),
    );

    expect(html).toContain("No transcript yet");
  });

  it("hides the transcript body when collapsed", () => {
    const html = renderToStaticMarkup(
      createElement(AgentRunTranscript, {
        defaultOpen: false,
        initialMessages: [
          {
            id: "run-1:0",
            role: "assistant",
            content: "collapsed-secret",
            createdAt: "",
          },
        ],
        labels,
        live: false,
        runId: "run-1",
      }),
    );

    expect(html).toContain("Transcript");
    expect(html).not.toContain("collapsed-secret");
  });

  it("renders InjectedMemoryDisclosure when an agent run message includes injectedMemory", () => {
    const html = renderToStaticMarkup(
      createElement(AgentRunTranscript, {
        defaultOpen: true,
        initialMessages: [
          {
            id: "run-1:0",
            role: "assistant",
            content: "agent answer",
            createdAt: "",
            injectedMemory: {
              snapshotId: "snap-agent-1",
              surface: "agent",
              nodeAttemptId: null,
              retrievalMode: "lexical-only",
              totalFacts: 1,
              renderedChars: 60,
              scopeCounts: { personal: 0, project: 1, company: 0, vault: 0 },
              items: [
                {
                  itemKey: "project:owned:rec-2",
                  scope: "project",
                  masked: false,
                  title: "Agent Fact",
                  excerpt: "Agent excerpt",
                  statusBadge: "active",
                  sourceHref: "/knowledge/rec-2",
                  recordId: "rec-2",
                  recordRevision: 1,
                  canMarkStale: false,
                  canEdit: false,
                  canForget: false,
                  canDismiss: true,
                },
              ],
            },
          },
        ],
        labels,
        live: false,
        runId: "run-1",
      }),
    );

    expect(html).toContain('data-testid="injected-memory-disclosure"');
  });
});
