// @vitest-environment jsdom

import type { ComponentType } from "react";
import type { Node } from "@xyflow/react";
import type { EvidenceGraphLabels } from "@/components/board/evidence-graph";

import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";

import EvidenceGraph from "@/components/board/evidence-graph";

vi.mock("next-intl", () => ({ useTranslations: () => (key: string) => key }));
vi.mock("next/navigation", () => ({
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock("@/lib/theme", () => ({ useTheme: () => ({ theme: "light" }) }));
vi.mock("@/components/graphs/graph-viewport-controls", () => ({
  GRAPH_MIN_ZOOM: 0.1,
  GraphViewportControls: () => null,
  useGraphViewportLabels: () => ({}),
}));
vi.mock("@xyflow/react", () => ({
  Background: () => null,
  Handle: () => null,
  Position: { Left: "left", Right: "right" },
  ReactFlow: ({
    nodes,
    nodeTypes,
  }: {
    nodes: Node[];
    nodeTypes: Record<string, ComponentType<{ data: Node["data"] }>>;
  }) =>
    nodes.map((node) =>
      createElement(nodeTypes[node.type ?? "evidence"]!, {
        key: node.id,
        data: node.data,
      }),
    ),
}));
vi.mock("@/components/workbench/artifact-result-preview", () => ({
  ResultPayload: () =>
    createElement("input", { "aria-label": "Artifact payload" }),
}));

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const labels: EvidenceGraphLabels = {
  title: "Evidence",
  empty: "No evidence",
  noMatches: "No matches",
  clearFilters: "Clear filters",
  openPayload: "Open payload",
  close: "Close",
  filterNode: "Node",
  filterKind: "Kind",
  filterState: "State",
  filterAny: "Any",
  filterItem: "Item",
  stateCurrent: "Current",
  stateStale: "Stale",
  stateSuperseded: "Superseded",
  stateFailed: "Failed",
  stateSkipped: "Skipped",
  kindTaskInput: "Task",
  kindNodeAttempt: "Attempt",
  kindArtifact: "Artifact",
  kindGate: "Gate",
  kindDecision: "Decision",
  artifactKindMutationReport: "Mutation report",
  artifactKindPlan: "Plan",
};

it("UT-UIB-17 restores the artifact node after Escape from the shared payload dialog", async () => {
  const host = document.createElement("div");
  const root = createRoot(host);

  document.body.append(host);
  try {
    act(() =>
      root.render(
        createElement(EvidenceGraph, {
          runId: "run-1",
          labels,
          results: { current: [], checks: [], previous: [] },
          graph: {
            nodes: [
              {
                id: "artifact-1",
                kind: "artifact",
                state: "current",
                label: "plan",
                meta: { artifactId: "artifact-1" },
              },
            ],
            edges: [],
          },
        }),
      ),
    );
    const opener = host.querySelector<HTMLElement>(
      '[data-testid="evidence-node"]',
    )!;

    opener.focus();
    await act(async () =>
      opener.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Enter",
          bubbles: true,
          cancelable: true,
        }),
      ),
    );
    const dialog = document.querySelector<HTMLElement>(
      '[data-slot="modal-dialog"]',
    );

    expect(dialog).not.toBeNull();
    const payload = dialog!.querySelector("input")!;

    act(() => payload.focus());
    expect(document.activeElement).toBe(payload);
    await act(async () =>
      payload.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Escape",
          bubbles: true,
          cancelable: true,
        }),
      ),
    );
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(document.activeElement).toBe(opener);
  } finally {
    act(() => root.unmount());
    host.remove();
  }
});
