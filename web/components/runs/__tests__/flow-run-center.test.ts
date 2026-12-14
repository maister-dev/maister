import type { ComponentType, ComponentProps, ReactNode } from "react";
import type { GraphTopology } from "@/lib/queries/flow-graph-view";
import type {
  RunCostSummary,
  RunTimeline,
  TimelineEntry,
} from "@/lib/queries/run";
import type { RunNodeStatuses } from "@/lib/queries/run-node-status";
import type { BuildFlowRunResultDtoInput } from "@/lib/runs/flow-result-dto";

import { createElement } from "react";
import { NextIntlClientProvider } from "next-intl";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

import {
  FlowRunCenter,
  type FlowRunCenterLabels,
  selectFlowRunNode,
} from "@/components/runs/flow-run-center";
import { buildFlowRunResultDto } from "@/lib/runs/flow-result-dto";
import messages from "@/messages/en.json";

const TestIntlProvider = NextIntlClientProvider as ComponentType<
  Omit<ComponentProps<typeof NextIntlClientProvider>, "children"> & {
    children?: ReactNode;
  }
>;

let query = new URLSearchParams();

vi.mock("next/navigation", () => ({
  usePathname: () => "/runs/run-1",
  useSearchParams: () => query,
}));

const LABELS: FlowRunCenterLabels = {
  failure: messages.run.failure,
  title: "Flow result",
  fullscreen: "Fullscreen",
  closeFullscreen: "Close fullscreen",
  reviewChanges: "Review changes",
  nodes: "Nodes",
  selectedNode: "Selected node",
  currentNode: "Current",
  status: "Status",
  attempt: "Attempt",
  attempts: "Attempts",
  gates: "Gates",
  artifacts: "Artifacts",
  hitl: "Needs input",
  review: "Review",
  readiness: "Readiness",
  failed: "Failed",
  reworked: "Reworked",
  openThreads: "open",
  outdatedThreads: "outdated",
  options: "options",
  tokens: "Tokens",
  prompt: "Prompt",
  promptCopy: "Copy",
  noGraph: "No graph",
  noNode: "No node",
  nodeStatus: {
    Pending: "Pending",
    Running: "Running",
    Succeeded: "Succeeded",
    Failed: "Failed",
    NeedsInput: "Needs input",
    Reworked: "Reworked",
    Stale: "Stale",
    Skipped: "Skipped",
  },
  transcript: {
    title: "Agent activity",
    empty: "No agent output for this node yet.",
    thinking: "Thinking",
    rawEvent: "Raw event",
    input: "Input",
    result: "Result",
    copy: "Copy",
    copied: "Copied",
    toolCount: "{name} ×{count}",
  },
};

const cost: RunCostSummary = {
  inputTokens: 0,
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheCreationTokens: 0,
  resumeTokens: 0,
  totalTokens: 0,
  byModel: {},
};

const gateSummary = {
  total: 0,
  blockingTotal: 0,
  advisoryTotal: 0,
  worstBlockingStatus: null,
  failedBlocking: 0,
  staleBlocking: 0,
};

function topology(): GraphTopology {
  return {
    nodes: ["plan", "implement", "review"].map((id) => ({
      id,
      nodeType: "ai_coding",
      label: id,
      displayLabel: id.toUpperCase(),
      nodeTypeLabel: "Agent",
      nodeRole: "agent",
      declaredGateSummary: {
        total: id === "review" ? 1 : 0,
        blocking: id === "review" ? 1 : 0,
        advisory: 0,
        kinds: id === "review" ? ["human_review"] : [],
      },
    })),
    edges: [],
  };
}

function statuses(over: Partial<RunNodeStatuses> = {}): RunNodeStatuses {
  return {
    currentStepId: "implement",
    runStatus: "Running",
    nodes: {
      plan: {
        status: "Succeeded",
        attempt: 1,
        autoRetry: false,
        gates: [],
        rollup: "none",
        gateSummary,
      },
      implement: {
        status: "Running",
        attempt: 2,
        autoRetry: false,
        gates: [],
        rollup: "none",
        gateSummary,
      },
      review: {
        status: "Pending",
        attempt: 0,
        autoRetry: false,
        gates: [],
        rollup: "none",
        gateSummary,
      },
    },
    ...over,
  };
}

function entry(over: Partial<TimelineEntry>): TimelineEntry {
  const nodeId = over.nodeId ?? "implement";

  return {
    nodeAttemptId: `attempt-${nodeId}`,
    nodeId,
    nodeType: "ai_coding",
    attempt: 1,
    status: "Running",
    decision: null,
    reworkFromNode: null,
    resolvedPrompt: null,
    errorCode: null,
    exitCode: null,
    acpSessionId: "internal",
    autoRetry: false,
    startedAt: "2026-06-15T09:00:00.000Z",
    endedAt: null,
    durationMs: null,
    tokens: {
      input: 5,
      output: 7,
      cacheRead: 0,
      cacheCreation: 0,
      total: 12,
    },
    gates: [],
    handoff: null,
    ...over,
  };
}

function input(
  over: Partial<BuildFlowRunResultDtoInput> = {},
): BuildFlowRunResultDtoInput {
  const timeline: RunTimeline = {
    entries: [entry({ nodeId: "plan" }), entry({ nodeId: "implement" })],
    assignmentEvents: [],
  };

  return {
    run: {
      runId: "run-1",
      projectId: "project-1",
      projectSlug: "maister",
      taskNumber: 8,
      taskRef: "MAI-8",
      status: "Running",
      startedAt: "2026-06-15T09:00:00.000Z",
      endedAt: null,
      currentStepId: "implement",
      branch: "feature/run",
      agent: "codex",
      runKind: "flow",
      recoverable: false,
      takeoverOwnerUserId: null,
      ttlState: "active",
      effectiveRemovalAt: null,
      archived: false,
      pruned: false,
      baseBranch: "main",
      baseCommit: "abc1234",
      targetBranch: "main",
      prUrl: null,
      prNumber: null,
    },
    graph: {
      topology: topology(),
      layout: {},
      statuses: statuses(),
    },
    timeline,
    evidence: { nodes: [], edges: [] },
    readiness: null,
    cost,
    settings: null,
    pendingHitl: null,
    dirtySummary: null,
    review: null,
    reviewGate: {
      active: false,
      canComment: false,
      threadCounts: null,
    },
    capabilityNodes: [],
    resolvedCapabilitySet: null,
    nowMs: Date.parse("2026-06-15T10:00:00.000Z"),
    ...over,
  };
}

const ruGroupedNumber = /1[\u00A0\u202F ]521[\u00A0\u202F ]449/;

function render(
  over: Partial<BuildFlowRunResultDtoInput> = {},
  locale = "en-US",
): string {
  return renderToStaticMarkup(
    createElement(
      TestIntlProvider,
      { locale, messages, timeZone: "UTC" },
      createElement(FlowRunCenter, {
        result: buildFlowRunResultDto(input(over)),
        labels: LABELS,
        interruptControl: createElement("button", {}, "Interrupt active step"),
        locale,
        graphView: createElement(
          "div",
          { "data-testid": "graph-child" },
          "Graph",
        ),
      }),
    ),
  );
}

describe("FlowRunCenter", () => {
  it("offers the interrupt only for the selected Run cursor", () => {
    query = new URLSearchParams("node=implement");
    expect(render()).toContain("Interrupt active step");
    query = new URLSearchParams("node=review");
    expect(render()).not.toContain("Interrupt active step");
    query = new URLSearchParams("node=implement");
    expect(
      render({ run: { ...input().run, currentStepId: "missing" } }),
    ).not.toContain("Interrupt active step");
  });

  it("defaults to the current node", () => {
    query = new URLSearchParams();
    const result = buildFlowRunResultDto(input());

    expect(selectFlowRunNode(result, null)?.id).toBe("implement");
    expect(render()).toContain("IMPLEMENT");
    expect(render()).toContain("Current");
  });

  it("renders node statuses as icons with a localized accessible name, not raw words", () => {
    query = new URLSearchParams("node=implement");
    const html = render();

    // The list + selected field render the status icon (a11y name = localized
    // label) rather than the dense raw status word.
    expect(html).toContain('data-testid="node-status-icon"');
    expect(html).toContain('aria-label="Running"');
    // The selected node is "implement" (Running) — the icon carries its status.
    expect(html).toContain('data-node-status="Running"');
    // The Pending node ("review") surfaces its icon too.
    expect(html).toContain('data-node-status="Pending"');
  });

  it("renders stored failure diagnostics through the result DTO", () => {
    query = new URLSearchParams("node=implement");
    const html = render({
      timeline: {
        assignmentEvents: [],
        entries: [
          entry({
            nodeId: "implement",
            status: "Failed",
            errorCode: "ACP_PROTOCOL",
            exitCode: 1,
          }),
        ],
      },
    });

    expect(html).toContain(messages.run.failure.codes.ACP_PROTOCOL);
    expect(html).toContain("Error code");
    expect(html).toContain("ACP_PROTOCOL");
    expect(html).toContain("Process exit code");
  });

  it("uses a localized explanation when the stored failure code is unknown", () => {
    query = new URLSearchParams("node=implement");
    const html = render({
      timeline: {
        assignmentEvents: [],
        entries: [
          entry({
            nodeId: "implement",
            status: "Failed",
            errorCode: "private diagnostic",
            exitCode: null,
          }),
        ],
      },
    });

    expect(html).toContain(messages.run.failure.unknown);
    expect(html).not.toContain("private diagnostic");
  });

  it("mounts the per-node agent transcript panel for the selected node", () => {
    query = new URLSearchParams("node=implement");
    const html = render();

    expect(html).toContain('data-testid="node-transcript-panel"');
    expect(html).toContain("Agent activity");
  });

  it("formats selected-node token totals with the selected locale", () => {
    query = new URLSearchParams("node=implement");
    const html = render(
      {
        timeline: {
          assignmentEvents: [],
          entries: [
            entry({
              nodeId: "implement",
              tokens: {
                input: 1_000_000,
                output: 500_000,
                cacheRead: 20_000,
                cacheCreation: 1_449,
                total: 1_521_449,
              },
            }),
          ],
        },
      },
      "ru-RU",
    );

    expect(html).not.toContain(">1521449<");
    expect(html).toMatch(ruGroupedNumber);
  });

  it("renders the per-attempt resolved prompt disclosure for the selected node", () => {
    query = new URLSearchParams();
    const html = render({
      timeline: {
        entries: [
          entry({ nodeId: "plan" }),
          entry({
            nodeId: "implement",
            resolvedPrompt: "Run the failing test, then fix it.",
          }),
        ],
        assignmentEvents: [],
      },
    });

    expect(html).toContain('data-testid="flow-run-attempt-prompt"');
    expect(html).toContain("Run the failing test, then fix it.");
    expect(html).toContain("Prompt");
  });

  it("keeps the selected-node column shrink-safe for long agent event payloads", () => {
    query = new URLSearchParams("node=implement");
    const longEvent = `Bash ${"git-diff-".repeat(80)}`;
    const html = render({
      timeline: {
        entries: [
          entry({
            nodeId: "implement",
            resolvedPrompt: longEvent,
          }),
        ],
        assignmentEvents: [],
      },
    });

    expect(html).toContain("lg:grid-cols-[minmax(180px,240px)_minmax(0,1fr)]");
    expect(html).toContain(
      'class="min-w-0 max-w-full overflow-hidden rounded-[10px] border border-line bg-paper p-4" data-testid="flow-run-selected-node"',
    );
    expect(html).toContain(
      'class="mt-3 min-w-0 max-w-full" data-testid="node-transcript-panel"',
    );
    expect(html).toContain(longEvent);
  });

  it("omits the prompt disclosure when no resolved prompt was captured", () => {
    query = new URLSearchParams();
    const html = render({
      timeline: {
        entries: [entry({ nodeId: "implement", resolvedPrompt: null })],
        assignmentEvents: [],
      },
    });

    expect(html).not.toContain('data-testid="flow-run-attempt-prompt"');
  });

  it("selects the node from ?node=", () => {
    query = new URLSearchParams("node=review");
    const html = render();

    expect(html).toContain("REVIEW");
    expect(html).toContain('aria-current="step"');
  });

  it("falls back when ?node= is invalid", () => {
    query = new URLSearchParams("node=missing");
    const result = buildFlowRunResultDto(input());

    expect(selectFlowRunNode(result, "missing")?.id).toBe("implement");
    expect(render()).toContain("IMPLEMENT");
  });

  it("links review changes to the Diff tab while preserving node selection", () => {
    query = new URLSearchParams("node=review");
    const html = render({
      run: {
        ...input().run,
        status: "Review",
      },
    });

    expect(html).toContain('data-testid="flow-run-review-cta"');
    expect(html).toContain(
      'href="/runs/run-1?node=review&amp;wb=diff#workbench-changes"',
    );
  });

  it("renders compact result sections for the selected node", () => {
    query = new URLSearchParams("node=implement");
    const html = render({
      timeline: {
        entries: [
          entry({
            nodeAttemptId: "implement-attempt-1",
            nodeId: "implement",
            gates: [
              {
                gateId: "lint",
                kind: "command_check",
                mode: "blocking",
                status: "passed",
                verdict: null,
                stale: false,
                endedAt: "2026-06-15T09:00:04.000Z",
              },
            ],
          }),
        ],
        assignmentEvents: [],
      },
      evidence: {
        nodes: [
          {
            id: "na:implement-attempt-1",
            kind: "node-attempt",
            label: "implement",
            state: "Succeeded",
            meta: {},
          },
          {
            id: "art:patch-1",
            kind: "artifact",
            label: "Patch",
            state: "valid",
            meta: { kind: "patch" },
          },
        ],
        edges: [
          {
            id: "output:patch-1",
            source: "na:implement-attempt-1",
            target: "art:patch-1",
            kind: "output",
          },
        ],
      },
      pendingHitl: {
        hitlRequestId: "hitl-1",
        kind: "human",
        answerState: "open",
        storedResponse: null,
        assignmentId: "assignment-1",
        assignmentStatus: "open",
        assignmentActionKind: "human_review",
        assignmentRoleRefs: ["reviewer"],
        assignmentStaleEvidenceSummary: null,
        assigneeLabel: "Reviewer",
        assigneeUserId: "user-1",
        prompt: "Review changes",
        options: [{ optionId: "approve", label: "Approve" }],
        schema: null,
        criticality: "high",
        dirtyResolution: null,
      },
    });

    expect(html).toContain('data-testid="flow-run-node-attempts"');
    expect(html).toContain('data-testid="flow-run-node-gates"');
    expect(html).toContain('data-testid="flow-run-node-artifacts"');
    expect(html).toContain('data-testid="flow-run-node-hitl"');
    expect(html).toContain("lint");
    expect(html).toContain("Patch");
    expect(html).toContain("Reviewer");
  });
});
