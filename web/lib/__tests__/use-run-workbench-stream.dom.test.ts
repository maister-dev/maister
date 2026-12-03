// @vitest-environment jsdom

import type { WorkbenchStream } from "@/lib/use-run-workbench-stream";
import type { Root } from "react-dom/client";

import { NextIntlClientProvider } from "next-intl";
import { act, createElement, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { LiveRunInspector } from "@/components/runs/live-run-inspector";
import FlowGraphView from "@/components/board/flow-graph-view";
import { LazyDisclosure } from "@/components/tasks/lazy-disclosure";
import { RunShell } from "@/components/runs/run-shell";
import { RunLiveRefresh } from "@/components/runs/run-live-refresh";
import { RunWorkbenchStreamProvider } from "@/components/runs/run-workbench-stream-provider";
import { useRunWorkbenchStream } from "@/lib/use-run-workbench-stream";
import messages from "@/messages/en.json";

const router = vi.hoisted(() => ({ refresh: vi.fn() }));

vi.mock("next/navigation", () => ({
  useRouter: () => router,
  usePathname: () => "/runs/run-1",
  useSearchParams: () => new URLSearchParams(window.location.search),
}));

vi.mock("@/components/runs/context-usage-meter", () => ({
  ContextUsageMeter: () => null,
}));

vi.mock("@xyflow/react", async (importActual) => ({
  ...(await importActual<typeof import("@xyflow/react")>()),
  ReactFlow: ({ nodes }: { nodes: { data: { status: string } }[] }) =>
    createElement("output", null, nodes[0]?.data.status),
}));

class MockWorkbenchEventSource {
  static instances: MockWorkbenchEventSource[] = [];
  onmessage: ((event: MessageEvent<string>) => void) | null = null;
  onerror: (() => void) | null = null;
  close = vi.fn();

  constructor(readonly url: string) {
    MockWorkbenchEventSource.instances.push(this);
  }

  emit(payload: Record<string, unknown>): void {
    this.onmessage?.(
      new MessageEvent("message", { data: JSON.stringify(payload) }),
    );
  }
}

function setVisibilityState(state: DocumentVisibilityState): void {
  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    value: state,
  });
}

function transitionVisibility(state: DocumentVisibilityState): void {
  setVisibilityState(state);
  document.dispatchEvent(new Event("visibilitychange"));
}

let latest: WorkbenchStream | null = null;

function Harness({
  anchor,
  selected,
  onSnapshot,
}: {
  anchor: string;
  selected: string | null;
  onSnapshot: (value: WorkbenchStream) => void;
}) {
  const value = useRunWorkbenchStream(anchor, selected);

  useEffect(() => {
    onSnapshot(value);
  });

  return createElement("output", null, value.main.liveness);
}

function renderHarness(anchor: string, selected: string | null): void {
  root.render(
    createElement(Harness, {
      anchor,
      selected,
      onSnapshot: (value) => {
        latest = value;
      },
    }),
  );
}

function renderHeader(runStatus: string): void {
  const providerProps = {
    anchorRunId: "run-1",
    selectedRunId: "child-1",
    children: createElement(RunLiveRefresh, {
      runId: "run-1",
      runStatus,
      currentStepId: "intake",
      livenessLabels: {
        disconnected: "Disconnected",
        live: "Live",
        reconnect: "Reconnect",
        reconnecting: "Reconnecting",
      },
    }),
  };

  act(() =>
    root.render(createElement(RunWorkbenchStreamProvider, providerProps)),
  );
}

let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("EventSource", MockWorkbenchEventSource);
  MockWorkbenchEventSource.instances = [];
  latest = null;
  setVisibilityState("visible");
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  delete (document as { visibilityState?: DocumentVisibilityState })
    .visibilityState;
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("useRunWorkbenchStream", () => {
  it("refreshes the workbench graph on graph writes and reconnect, then keeps its terminal snapshot", async () => {
    let runStatus = "Running";
    let nodeStatus = "Running";
    const read = vi.fn(async () =>
      Response.json({
        runStatus,
        currentStepId: null,
        nodes: { plan: { status: nodeStatus } },
      }),
    );

    vi.stubGlobal("fetch", read);
    const providerProps = {
      anchorRunId: "run-1",
      selectedRunId: "child-1",
      graph: true,
      children: renderGraph("Running"),
    };

    act(() =>
      root.render(createElement(RunWorkbenchStreamProvider, providerProps)),
    );
    const [source] = MockWorkbenchEventSource.instances;

    expect(MockWorkbenchEventSource.instances).toHaveLength(1);
    expect(source.url).toBe(
      "/api/runs/run-1/peek/stream?selected=child-1&inspector=1&graph=1",
    );
    const ready = {
      type: "peek.ready",
      anchorRunId: "run-1",
      selectedRunId: "child-1",
      selectionState: "ready",
    };
    const flush = async () =>
      act(async () => vi.advanceTimersByTimeAsync(1_000));

    act(() => source.emit(ready));
    await flush();
    expect(read).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain("Running");
    for (const kind of ["execution", "transcript", "summary"]) {
      act(() => source.emit({ type: "run.changed", runId: "run-1", kind }));
      await flush();
    }
    expect(read).toHaveBeenCalledTimes(1);
    nodeStatus = "NeedsInput";
    act(() => {
      source.emit({ type: "graph.changed", runId: "run-1" });
      source.emit({ type: "graph.changed", runId: "run-1" });
    });
    await flush();
    expect(read).toHaveBeenCalledTimes(2);
    expect(container.textContent).toContain("NeedsInput");
    act(() =>
      source.emit({ type: "peek.resync", reason: "listener_reconnected" }),
    );
    await flush();
    expect(read).toHaveBeenCalledTimes(3);
    const next = MockWorkbenchEventSource.instances.at(-1)!;

    expect(next).not.toBe(source);
    nodeStatus = "Succeeded";
    runStatus = "Done";
    act(() => next.emit(ready));
    await flush();
    expect(read).toHaveBeenCalledTimes(4);
    expect(container.textContent).toContain("Succeeded");
    act(() => next.emit({ type: "graph.changed", runId: "run-1" }));
    await flush();
    expect(read).toHaveBeenCalledTimes(4);
  });

  it("opens one graph stream on Task disclosure, closes it on collapse or terminal status, and skips terminal mounts", async () => {
    let runStatus = "Running";
    const read = vi.fn(async () =>
      Response.json({ nodes: {}, currentStepId: null, runStatus }),
    );

    vi.stubGlobal("fetch", read);
    const disclosure = (status: string) => {
      const props = {
        summary: "Flow",
        testId: "task-run-graph",
        children: renderGraph(status),
      };

      return createElement(LazyDisclosure, props);
    };
    const toggle = () => act(() => container.querySelector("button")!.click());

    act(() => root.render(disclosure("Running")));
    expect(MockWorkbenchEventSource.instances).toHaveLength(0);
    toggle();
    const [first] = MockWorkbenchEventSource.instances;

    expect(first.url).toBe("/api/runs/run-1/peek/stream?graph=1");
    toggle();
    expect(first.close).toHaveBeenCalledOnce();
    toggle();
    expect(MockWorkbenchEventSource.instances).toHaveLength(2);
    const next = MockWorkbenchEventSource.instances[1];

    runStatus = "Done";
    act(() =>
      next.emit({
        type: "peek.ready",
        anchorRunId: "run-1",
        selectedRunId: null,
        selectionState: "none",
      }),
    );
    await act(async () => vi.advanceTimersByTimeAsync(1_000));
    expect(read.mock.calls).toHaveLength(1);
    expect(next.close).toHaveBeenCalledOnce();
    toggle();
    act(() => root.render(disclosure("Done")));
    toggle();
    expect(MockWorkbenchEventSource.instances).toHaveLength(2);
  });

  it("refreshes only visible inspector data affected by live events", async () => {
    const cost = {
      inputTokens: 1,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheCreationTokens: 0,
      resumeTokens: 0,
      totalTokens: 1,
      byModel: {},
    };
    const summary = { fileCount: 0, additions: 0, deletions: 0, files: [] };
    const memory = { runId: "run-1", blocks: [], agentMemoryHash: null };
    const read = vi.fn(async (url: string) => {
      if (url.includes("/memory-context")) return Response.json(memory);

      return Response.json(url.includes("/cost-summary") ? cost : summary);
    });

    vi.stubGlobal("fetch", read);
    vi.stubGlobal("matchMedia", () => ({
      matches: false,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }));

    const inspector = createElement(LiveRunInspector, {
      runId: "run-1",
      runStatus: "Running",
      changeSummary: summary,
      initialMemoryContext: memory,
      facts: [],
      actions: [],
      labels: {
        overview: "Overview",
        changes: "Changes",
        flow: "Flow",
        actions: "Actions",
        noChanges: "No changes",
        unavailable: "Unavailable",
        viewDiff: "Diff",
        viewSource: "Source",
        binary: "Binary",
        disabled: "Disabled",
        stale: "Stale",
      },
      liveCost: {
        initial: cost,
        locale: "en",
        labels: {
          tokenTotal: "Total",
          inputTokens: "Input",
          outputTokens: "Output",
          cacheReadTokens: "Read",
          cacheCreationTokens: "Create",
          resumeTax: "Resume",
        },
      },
    });

    function renderShell(query: string): void {
      window.history.replaceState(null, "", "/runs/run-1" + query);
      const shell = createElement(RunShell, {
        title: "Run",
        status: "Running",
        hasFullscreenGraph: true,
        inspector,
        labels: {
          runStatus: "Status",
          branch: "Branch",
          changes: "Changes",
          changesUnavailable: "Unavailable",
          task: "Task",
          changedFiles: "Files",
          openInspector: "Open",
          closeInspector: "Close",
          review: "Review",
        },
      });
      const intlProps = {
        locale: "en",
        messages: { run: messages.run },
        timeZone: "UTC",
        children: shell,
      };
      const providerProps = {
        anchorRunId: "run-1",
        selectedRunId: null,
        children: createElement(NextIntlClientProvider, intlProps),
      };

      act(() =>
        root.render(createElement(RunWorkbenchStreamProvider, providerProps)),
      );
    }
    async function emit(frame: Record<string, unknown>): Promise<void> {
      act(() => MockWorkbenchEventSource.instances.at(-1)!.emit(frame));
      await act(async () => vi.advanceTimersByTimeAsync(800));
    }
    const ready = {
      type: "peek.ready",
      anchorRunId: "run-1",
      selectedRunId: null,
      selectionState: "none",
    };
    const changes = "/api/runs/run-1/change-summary?scope=run";
    const disclosure = "/api/runs/run-1/memory-context";
    const usage = "/api/runs/run-1/cost-summary?scope=run";
    const urls = (): string[] => read.mock.calls.map(([url]) => url);

    renderShell("");
    await emit(ready);
    expect(urls()).toEqual([]);
    renderShell("?inspector=open");
    await emit(ready);
    expect(urls().sort()).toEqual([changes, usage, disclosure].sort());
    read.mockClear();
    for (const kind of ["transcript", "execution", "execution"]) {
      await emit({ type: "run.changed", runId: "run-1", kind });
    }
    expect(urls()).toEqual([]);
    await emit({ type: "inspector.changed", runId: "run-1", kind: "usage" });
    await emit({
      type: "inspector.changed",
      runId: "run-1",
      kind: "workspace",
    });
    expect(urls().sort()).toEqual([usage, changes, disclosure].sort());
    read.mockClear();
    renderShell("?inspector=open&flow=fullscreen");
    await emit({
      type: "inspector.changed",
      runId: "run-1",
      kind: "workspace",
    });
    expect(urls()).toEqual([]);
    renderShell("?inspector=open");
    await emit(ready);
    expect(urls().sort()).toEqual([changes, usage, disclosure].sort());
    window.history.replaceState(null, "", "/");
  });

  it("refreshes the Run header on summary, reconnect and terminal execution without reading graph history on output", async () => {
    const fetchGraph = vi.fn(async () =>
      Response.json({ runStatus: "Running", currentStepId: "intake" }),
    );

    vi.stubGlobal("fetch", fetchGraph);
    const ready = {
      type: "peek.ready",
      anchorRunId: "run-1",
      selectedRunId: "child-1",
      selectionState: "ready",
    };
    const flush = async (): Promise<void> => {
      await act(async () => vi.advanceTimersByTimeAsync(800));
    };

    renderHeader("Running");
    const [source] = MockWorkbenchEventSource.instances;

    act(() => source.emit(ready));
    await flush();
    expect(router.refresh).toHaveBeenCalledTimes(1);

    for (const kind of ["transcript", "execution", "transcript"]) {
      act(() => source.emit({ type: "run.changed", runId: "run-1", kind }));
      await flush();
    }
    act(() =>
      source.emit({ type: "run.changed", runId: "child-1", kind: "summary" }),
    );
    await flush();
    expect(fetchGraph).not.toHaveBeenCalled();
    expect(router.refresh).toHaveBeenCalledTimes(1);

    act(() => {
      source.emit({ type: "run.changed", runId: "run-1", kind: "summary" });
      source.emit({ type: "run.changed", runId: "run-1", kind: "summary" });
    });
    await flush();
    expect(router.refresh).toHaveBeenCalledTimes(2);

    renderHeader("Done");
    await flush();
    expect(router.refresh).toHaveBeenCalledTimes(2);
    act(() =>
      source.emit({ type: "run.changed", runId: "run-1", kind: "execution" }),
    );
    await flush();
    expect(router.refresh).toHaveBeenCalledTimes(3);

    act(() => source.onerror?.());
    await flush();
    expect(MockWorkbenchEventSource.instances).toHaveLength(2);
    act(() => MockWorkbenchEventSource.instances[1].emit(ready));
    await flush();
    expect(router.refresh).toHaveBeenCalledTimes(4);
    expect(fetchGraph).not.toHaveBeenCalled();
  });

  it("opens zero sockets when mounted hidden and opens one socket on show", () => {
    setVisibilityState("hidden");
    act(() => renderHarness("run-1", null));
    expect(MockWorkbenchEventSource.instances).toHaveLength(0);

    // Calling reconnect while hidden still opens zero sockets.
    act(() => latest?.main.reconnect());
    expect(MockWorkbenchEventSource.instances).toHaveLength(0);

    act(() => transitionVisibility("visible"));
    expect(MockWorkbenchEventSource.instances).toHaveLength(1);
    expect(MockWorkbenchEventSource.instances[0].url).toBe(
      "/api/runs/run-1/peek/stream?inspector=1",
    );
  });

  it("closes on hide, opens one socket on show, and treats onShow as idempotent on a live socket", () => {
    act(() => renderHarness("run-1", "child-1"));
    expect(MockWorkbenchEventSource.instances).toHaveLength(1);
    const first = MockWorkbenchEventSource.instances[0];

    act(() =>
      first.emit({
        type: "peek.ready",
        anchorRunId: "run-1",
        selectedRunId: "child-1",
        selectionState: "ready",
      }),
    );
    expect(latest?.main.liveness).toBe("live");

    // Redundant visible event must not tear down or duplicate the active socket.
    act(() => transitionVisibility("visible"));
    expect(MockWorkbenchEventSource.instances).toHaveLength(1);
    expect(first.close).not.toHaveBeenCalled();

    // Hiding closes the socket and cancels reconnect activity.
    act(() => transitionVisibility("hidden"));
    expect(first.close).toHaveBeenCalledOnce();
    act(() => vi.advanceTimersByTime(60_000));
    expect(MockWorkbenchEventSource.instances).toHaveLength(1);

    // Returning to visible opens exactly one fresh socket.
    act(() => transitionVisibility("visible"));
    expect(MockWorkbenchEventSource.instances).toHaveLength(2);
    expect(MockWorkbenchEventSource.instances[1].url).toBe(
      "/api/runs/run-1/peek/stream?selected=child-1&inspector=1",
    );
  });

  it("suppresses hidden onerror reconnects without flipping liveness to reconnecting or disconnected", () => {
    act(() => renderHarness("run-1", null));
    const first = MockWorkbenchEventSource.instances[0];

    act(() =>
      first.emit({
        type: "peek.ready",
        anchorRunId: "run-1",
        selectedRunId: null,
        selectionState: "none",
      }),
    );
    expect(latest?.main.liveness).toBe("live");

    // Document turns hidden before an error arrives on the socket.
    setVisibilityState("hidden");
    act(() => first.onerror?.());
    expect(first.close).toHaveBeenCalledOnce();
    expect(latest?.main.liveness).toBe("live");
    expect(latest?.main.error).toBeNull();

    act(() => vi.advanceTimersByTime(60_000));
    expect(MockWorkbenchEventSource.instances).toHaveLength(1);

    act(() => transitionVisibility("visible"));
    expect(MockWorkbenchEventSource.instances).toHaveLength(2);
  });

  it("resets the retry budget on peek.ready so more than 3 transient disconnects across healthy connects never stick in disconnected", () => {
    act(() => renderHarness("run-1", null));

    for (let cycle = 0; cycle < 5; cycle += 1) {
      const source = MockWorkbenchEventSource.instances.at(-1)!;

      act(() =>
        source.emit({
          type: "peek.ready",
          anchorRunId: "run-1",
          selectedRunId: null,
          selectionState: "none",
        }),
      );
      expect(latest?.main.liveness).toBe("live");

      const beforeErrorCount = MockWorkbenchEventSource.instances.length;

      act(() => source.onerror?.());
      expect(latest?.main.liveness).toBe("reconnecting");

      // Because peek.ready reset attempts to 0, each disconnect waits only 500ms.
      act(() => vi.advanceTimersByTime(499));
      expect(MockWorkbenchEventSource.instances).toHaveLength(beforeErrorCount);
      act(() => vi.advanceTimersByTime(1));
      expect(MockWorkbenchEventSource.instances).toHaveLength(
        beforeErrorCount + 1,
      );
    }

    expect(latest?.main.liveness).not.toBe("disconnected");
  });

  it("resets the retry budget when selected changes", () => {
    act(() => renderHarness("run-1", "child-1"));

    // Exhaust all 3 automatic retries on child-1 so liveness sticks in disconnected.
    act(() => MockWorkbenchEventSource.instances.at(-1)?.onerror?.());
    act(() => vi.advanceTimersByTime(500));
    act(() => MockWorkbenchEventSource.instances.at(-1)?.onerror?.());
    act(() => vi.advanceTimersByTime(1000));
    act(() => MockWorkbenchEventSource.instances.at(-1)?.onerror?.());
    act(() => vi.advanceTimersByTime(2000));
    act(() => MockWorkbenchEventSource.instances.at(-1)?.onerror?.());
    expect(latest?.main.liveness).toBe("disconnected");

    const countBeforeSwitch = MockWorkbenchEventSource.instances.length;

    // Switching selected run resets state and grants a fresh retry budget.
    act(() => renderHarness("run-1", "child-2"));
    expect(MockWorkbenchEventSource.instances).toHaveLength(
      countBeforeSwitch + 1,
    );
    expect(latest?.main.liveness).toBe("connecting");
    expect(latest?.main.error).toBeNull();

    const child2Source = MockWorkbenchEventSource.instances.at(-1)!;

    act(() => child2Source.onerror?.());
    expect(latest?.main.liveness).toBe("reconnecting");
    act(() => vi.advanceTimersByTime(500));
    expect(MockWorkbenchEventSource.instances).toHaveLength(
      countBeforeSwitch + 2,
    );
  });
});

function renderGraph(runStatus: string) {
  return createElement(FlowGraphView, {
    topology: {
      nodes: [
        {
          id: "plan",
          label: "plan",
          displayLabel: "Plan",
          nodeType: "agent",
          nodeTypeLabel: "Agent",
          nodeRole: "agent",
          declaredGateSummary: {
            total: 0,
            blocking: 0,
            advisory: 0,
            kinds: [],
          },
        },
      ],
      edges: [],
    },
    layout: {},
    labels: { title: "Flow", empty: "", currentNode: "Current", node: {} },
    runContext: {
      runId: "run-1",
      currentStepId: "plan",
      runStatus,
      initialStatuses: {},
    },
  });
}
